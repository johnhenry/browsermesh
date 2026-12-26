/**
 * Values that are larger than one message may be on a link (#565): the answer to a request, and the store of `MeshKv`. The
 * link here refuses a message over 262,144 bytes, as a WebRTC data channel does.
 *
 * Run:
 *   node --import ./test/_setup-globals.mjs --test test/link-limit.test.mjs
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { IdentityWallet, MeshACL, MeshIdentityManager, MeshPeerManager, TrustGraph } from '@johnhenry/browsermesh-core'
import { MAX_LINK_MESSAGE_BYTES } from '../src/internal/link-limits.mjs'
import { createAgentSwarmService } from '../src/mesh-agent-swarm.mjs'
import { createComputeService } from '../src/mesh-compute.mjs'
import { MeshKv } from '../src/mesh-kv.mjs'
import { createMeshRpcService } from '../src/mesh-rpc.mjs'
import { attachService } from '../src/mesh-service.mjs'
import { createSwarmService } from '../src/mesh-swarm.mjs'
import { createFileShareService } from '../src/peer-files.mjs'
import { PeerRegistry } from '../src/peer-registry.mjs'
import { createTerminalService } from '../src/peer-terminal.mjs'

const LARGE = 'x'.repeat(300_000)
const settle = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))

/** Two peers. `sent` has every message that went out, as JSON; `refused` counts the ones that were too large. */
async function twoPeers() {
  const link = { sent: [], refused: 0, slowMs: 0 }
  const peers = []
  for (const label of ['alice', 'bob']) {
    const wallet = new IdentityWallet({ identityManager: new MeshIdentityManager({}) })
    const { podId } = await wallet.createIdentity(label)
    const registry = new PeerRegistry({ localPodId: podId, peerManager: new MeshPeerManager({}), trustGraph: new TrustGraph(), acl: new MeshACL({ owner: podId }) })
    peers.push({ podId, wallet, registry, listeners: new Set() })
  }
  const [alice, bob] = peers.map((peer) => ({
    podId: peer.podId,
    wallet: peer.wallet,
    registry: peer.registry,
    onIncomingData(cb) { peer.listeners.add(cb); return () => peer.listeners.delete(cb) },
    async sendTo(to, data) {
      const text = JSON.stringify(data)
      if (Buffer.byteLength(text) > MAX_LINK_MESSAGE_BYTES) { link.refused += 1; throw new Error('Message size exceeds limit') }
      if (link.slowMs) await settle(link.slowMs)
      link.sent.push({ from: peer.podId, text })
      const target = peers.find((p) => p.podId === to)
      queueMicrotask(() => { for (const cb of target.listeners) cb(peer.podId, JSON.parse(text)) })
    },
  }))
  return { alice, bob, link }
}

describe('an answer larger than one message: the peer that asked is told, and does not wait for its timeout', () => {
  const said = /could not be sent: Message size exceeds limit/

  it('mesh-rpc: status 500', async () => {
    const { alice, bob } = await twoPeers()
    attachService(bob, undefined, createMeshRpcService({ onRequest: ({ path }) => ({ body: path === '/large' ? LARGE : 'small' }) }))
    const { api } = attachService(alice, undefined, createMeshRpcService())
    const answer = await api.request(bob.podId, { path: '/large' })
    assert.equal(answer.status, 500)
    assert.match(answer.body.error, said)
    assert.equal((await api.request(bob.podId, { path: '/small' })).body, 'small')
  })

  it('files: readFile() rejects', async () => {
    const { alice, bob } = await twoPeers()
    bob.registry.grantCapabilities(alice.podId, ['files:read'])
    attachService(bob, undefined, createFileShareService({ fs: { list: async () => [], read: async () => ({ data: LARGE, size: LARGE.length }) } }))
    const { api } = attachService(alice, undefined, createFileShareService({}))
    await assert.rejects(api.readFile(bob.podId, 'large.txt'), said)
  })

  it('terminal: exit code 1, and what the command ended with', async () => {
    const { alice, bob } = await twoPeers()
    bob.registry.grantCapabilities(alice.podId, ['terminal:execute'])
    const shell = { execute: async () => ({ output: LARGE, exitCode: 0 }) }
    attachService(bob, undefined, createTerminalService({ shell, maxOutputLength: 1_000_000 }))
    const { api } = attachService(alice, undefined, createTerminalService({ shell }))
    const result = await api.execute(bob.podId, 'cat large.txt')
    assert.equal(result.exitCode, 1)
    assert.match(result.output, said)
    assert.match(result.output, /ended with exit code 0/)
  })

  it('compute and agent-swarm: an error answer', async () => {
    const { alice, bob } = await twoPeers()
    bob.registry.grantCapabilities(alice.podId, ['compute:execute', 'agent-swarm:execute'])
    attachService(bob, undefined, createComputeService({ executeFn: async () => LARGE }))
    attachService(bob, undefined, createAgentSwarmService({ agentProxy: { chat: async () => LARGE } }))
    const answers = []
    alice.onIncomingData((_from, data) => answers.push(data))
    await alice.sendTo(bob.podId, { type: 'mesh-compute', kind: 'compute-request', requestId: 'c1', job: {} })
    await alice.sendTo(bob.podId, { type: 'mesh-agent-swarm', kind: 'agent-swarm-request', requestId: 'a1', message: 'hi' })
    await settle(20)
    assert.deepEqual(answers.map((a) => a.requestId).sort(), ['a1', 'c1'])
    for (const answer of answers) { assert.match(answer.error, said); assert.equal(answer.result, undefined) }
  })

  it('swarm: a submitted task says that it was submitted; a task that does not reach its assignee is an event', async () => {
    const { alice, bob } = await twoPeers()
    bob.registry.grantCapabilities(alice.podId, ['swarm:submit-task'])
    const opts = { swimOptions: { pingIntervalMs: 10_000 }, heartbeatMs: 10_000 }
    const a = attachService(alice, undefined, createSwarmService(opts))
    const b = attachService(bob, undefined, createSwarmService(opts))
    try {
      // Just under the limit as a request, over it once it is a task.
      const input = 'x'.repeat(MAX_LINK_MESSAGE_BYTES - 300)
      await assert.rejects(a.api.requestSubmitTask(bob.podId, { description: 'large', strategy: 'redundant', input, timeoutMs: 500 }), (e) => said.test(e.message) && /was submitted/.test(e.message))
      assert.equal(b.api.listTasks().length, 1)

      const failed = []
      b.on('swarm:task-assign-failed', (e) => failed.push(e))
      b.api.join(alice.podId)
      const task = b.api.submitTask('large', 'redundant', LARGE)
      await settle(20)
      assert.deepEqual(failed, [{ podId: alice.podId, taskId: task.taskId, error: 'Message size exceeds limit' }])
    } finally {
      await a.teardown()
      await b.teardown()
    }
  })

  it('nothing hangs or throws when the link is gone', async () => {
    const { alice, bob } = await twoPeers()
    const logged = []
    let gone = false
    const sendTo = bob.sendTo
    bob.sendTo = async (...args) => { if (gone) throw new Error('no active session'); return sendTo(...args) }
    attachService(bob, undefined, createMeshRpcService({ onRequest: () => { gone = true; return { body: 1 } }, onLog: (event) => logged.push(event) }))
    const { api } = attachService(alice, undefined, createMeshRpcService())
    await assert.rejects(api.request(bob.podId, {}, { timeoutMs: 50 }), /timed out/)
    assert.deepEqual(logged, ['mesh-rpc:response-send-failed'])
  })
})

describe('MeshKv: a store larger than one message', () => {
  async function stores() {
    const peers = await twoPeers()
    const log = []
    const kvA = new MeshKv({ store: 'large', node: peers.alice, onLog: (event, data) => log.push([event, data]) })
    const kvB = new MeshKv({ store: 'large', node: peers.bob })
    await kvA.becomeAdmin()
    const pages = () => peers.link.sent.filter((m) => m.from === peers.alice.podId && JSON.parse(m.text).type === 'mesh-kv')
    const until = async (key, value) => {
      for (let i = 0; i < 300; i++) { if (await kvB.get(key) === value) return; await settle(10) }
      assert.fail(`bob has no ${key}`)
    }
    return { ...peers, kvA, kvB, log, pages, until }
  }

  it('grant() sends all of it, and later changes and deletions arrive', async () => {
    const { bob, link, kvA, kvB, pages, until } = await stores()
    for (let i = 0; i < 1000; i++) await kvA.set(`key-${i}`, 'v'.repeat(400) + i)
    await kvA.grant(bob.podId, ['read'])
    assert.equal((await kvB.keys()).length, 1000)
    assert.equal(link.refused, 0)
    assert.ok(pages().every((m) => m.text.length <= MAX_LINK_MESSAGE_BYTES / 2 + 100))
    await kvA.set('last', 'yes')
    await kvA.delete('key-7')
    await until('last', 'yes')
    await until('key-7', undefined)
    assert.equal((await kvB.keys()).length, 1000)
  })

  it('many changes in a row do not each send the store again', async () => {
    const { bob, link, kvA, pages, until } = await stores()
    for (let i = 0; i < 30; i++) await kvA.set(`key-${i}`, 'v'.repeat(20_000))
    await kvA.grant(bob.podId, ['read'])
    link.slowMs = 1
    const before = pages().length
    for (let i = 0; i < 500; i++) await kvA.set('counter', i)
    await until('counter', 499)
    await settle(50)
    const rounds = (pages().length - before) / 5
    assert.ok(rounds < 100, `${rounds} rounds for 500 changes`)
  })

  it('a value that is larger than one message does not keep the others back', async () => {
    const { bob, kvA, kvB, log, until } = await stores()
    await kvA.set('small', 1)
    await kvA.grant(bob.podId, ['read'])
    await kvA.set('large', LARGE)
    await kvA.set('after', 2)
    await until('after', 2)
    assert.equal(await kvB.get('large'), undefined)
    assert.ok(log.some(([event, data]) => event === 'mesh-kv:broadcast-failed' && /exceeds limit/.test(data.error)))
    await assert.rejects(kvA.grant(bob.podId, ['read']), /exceeds limit/)
  })

  it('revoke() stops the pages that are not out yet, and the round after them', async () => {
    const { bob, link, kvA, pages } = await stores()
    for (let i = 0; i < 100; i++) await kvA.set(`key-${i}`, 'v'.repeat(20_000))
    await kvA.grant(bob.podId, ['read'])
    link.slowMs = 20
    await kvA.set('one', 1)
    await kvA.set('two', 2)
    const before = pages().length
    await kvA.revoke(bob.podId, ['read'])
    await settle(600)
    assert.ok(pages().length - before <= 3, `${pages().length - before} pages after revoke()`)
  })
})

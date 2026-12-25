// A connected peer can answer a request with anything. Whatever it is, the
// caller must get an answer: a handler that takes the request off its list,
// stops the timer and only then throws leaves the caller waiting forever.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { attachService } from '../src/mesh-service.mjs'
import { createChunkReplicationService } from '../src/chunk-replication.mjs'
import { createTorrentService } from '../src/mesh-torrent.mjs'
import { createOrchestratorService } from '../src/mesh-orchestrator.mjs'
import { createEscrowService } from '../src/peer-escrow.mjs'
import { createPodHostClient } from '../src/pod-host-service.mjs'
import { createSwarmService } from '../src/mesh-swarm.mjs'
import { POD_HOST_RESPONSE } from '@johnhenry/browsermesh-pod'
import { FileClient } from '../src/peer-files.mjs'
import { TerminalClient } from '../src/peer-terminal.mjs'
import { AppRPC } from '../src/apps.mjs'

const PEER = 'bob'
/** What JSON can carry and `String()` cannot turn into text. */
const NO_TEXT = JSON.parse('{"toString":null}')
const NOT_BASE64 = '***'

/** A node whose only peer answers every request with `answer(request)`. */
function nodeWith(answer) {
  const listeners = new Set()
  return {
    podId: 'alice',
    registry: {
      checkAccess: () => ({ allowed: true }), isTrusted: () => true,
      listPeers: () => [{ fingerprint: PEER, pubKey: PEER, status: 'connected' }],
    },
    listPeers: () => [{ fingerprint: PEER, pubKey: PEER, status: 'connected' }],
    on() {}, off() {},
    onIncomingData(cb) { listeners.add(cb); return () => listeners.delete(cb) },
    async sendTo(_to, msg) {
      const reply = answer(msg)
      if (!reply) return
      setTimeout(() => { for (const cb of listeners) { try { cb(PEER, reply) } catch { /* as in PeerNode */ } } }, 1)
    },
  }
}

/** Run `fn` as in a browser page, where base64 is decoded with `atob()`. */
async function inPage(fn) {
  const { Buffer } = globalThis
  delete globalThis.Buffer
  try { return await fn() } finally { globalThis.Buffer = Buffer }
}

/** `promise`, or the text 'still waiting'. The timers of the services are far longer. */
function outcome(promise) {
  let timer
  return Promise.race([
    Promise.resolve(promise).then((value) => ({ value }), (error) => ({ error })),
    new Promise((resolve) => { timer = setTimeout(resolve, 300, 'still waiting') }),
  ]).finally(() => clearTimeout(timer))
}

async function assertRejects(promise, pattern) {
  const result = await outcome(promise)
  assert.notEqual(result, 'still waiting')
  assert.ok(result.error instanceof Error, `no error, but ${JSON.stringify(result)}`)
  assert.match(result.error.message, pattern)
}

describe('an answer that cannot be read ends the request with an error', () => {
  /** fetchChunk() from a peer that has the chunk and answers with `fields`. */
  const fetchChunk = (fields) => {
    const node = nodeWith((msg) => {
      if (msg.kind === 'chunk-have-query') return { ...msg, kind: 'chunk-have-response', has: true }
      return { ...msg, parts: undefined, kind: 'chunk-fetch-response', ...fields }
    })
    const backend = { setReplicationHook() {}, setChunkFetchHook() {}, hasChunkRaw: async () => false, getChunkRaw: async () => null, putChunkRaw: async () => {} }
    const { api } = attachService(node, undefined, createChunkReplicationService({ bucketId: 'b', cloudStorageBackend: backend }))
    return api.fetchChunk('cid1')
  }

  it('chunk-replication: not base64, in a page', () => inPage(() =>
    assertRejects(fetchChunk({ data: NOT_BASE64 }), /malformed/)))

  it('chunk-replication: a part that is not base64, in a page', () => inPage(() =>
    assertRejects(fetchChunk({ data: NOT_BASE64, part: 0, parts: 1 }), /malformed/)))

  it('chunk-replication: an error that is not a text', () =>
    assertRejects(fetchChunk({ error: NO_TEXT }), /fetch of cid1 from bob failed: remote error/))

  it('chunk-replication: a cid that is not a text', () =>
    assertRejects(fetchChunk({ error: 'not found', cid: NO_TEXT }), /fetch of cid1 from bob failed: not found/))

  for (const [what, bad] of [['data of something else', { data: 'AAAA' }], ['an error', { error: NO_TEXT }]]) {
    it(`chunk-replication: a peer that says first that it has the chunk, and sends ${what}, does not keep it from the caller`, async () => {
      const peers = ['bad', 'good'].map((p) => ({ fingerprint: p, pubKey: p, status: 'connected' }))
      const node = nodeWith(() => null)
      const listeners = new Set()
      node.registry.listPeers = node.listPeers = () => peers
      node.onIncomingData = (cb) => { listeners.add(cb); return () => listeners.delete(cb) }
      node.sendTo = async (to, msg) => {
        const reply = msg.kind === 'chunk-have-query'
          ? { ...msg, kind: 'chunk-have-response', has: true }
          : { ...msg, parts: undefined, kind: 'chunk-fetch-response', ...(to === 'bad' ? bad : { data: btoa('good') }) }
        setTimeout(() => { for (const cb of listeners) { try { cb(to, reply) } catch { /* as in PeerNode */ } } }, to === 'bad' ? 1 : 20)
      }
      const backend = {
        setReplicationHook() {}, hasChunkRaw: async () => false, getChunkRaw: async () => null,
        putChunkRaw: async (_cid, bytes) => { if (new TextDecoder().decode(bytes) !== 'good') throw new Error('not the chunk') },
      }
      const { api } = attachService(node, undefined, createChunkReplicationService({ bucketId: 'b', cloudStorageBackend: backend }))
      assert.deepEqual((await outcome(api.fetchChunk('cid1'))).value, new TextEncoder().encode('good'))
    })
  }

  for (const [what, answers] of [['nobody has said that it has the chunk', false], ['the chunk is on its way', true]]) {
    it(`chunk-replication: the store is closed while ${what}`, async () => {
      const node = nodeWith((msg) => (answers && msg.kind === 'chunk-have-query' ? { ...msg, kind: 'chunk-have-response', has: true } : null))
      const backend = { setReplicationHook() {}, hasChunkRaw: async () => false, getChunkRaw: async () => null, putChunkRaw: async () => {} }
      const { api, teardown } = attachService(node, undefined, createChunkReplicationService({ bucketId: 'b', cloudStorageBackend: backend }))
      const fetching = outcome(api.fetchChunk('cid1'))
      await new Promise((r) => setTimeout(r, 20))
      await teardown()
      assert.ok((await fetching).error instanceof Error)
    })
  }

  it('AppRPC', async () => {
    const rpc = new AppRPC({ appId: 'x', localPodId: 'alice' })
    const call = rpc.call(PEER, 'm')
    try { rpc.handleIncoming({ type: 'response', id: rpc._getLastOutgoing().id, error: NO_TEXT }) } catch { /* as in PeerNode */ }
    await assertRejects(call, /remote error/)
  })

  /** download() from a real seeder whose chunk answers get `fields` on the way. */
  const download = async (fields) => {
    let seederSays
    const seeder = nodeWith(() => null)
    const handlers = []
    seeder.onIncomingData = (cb) => { handlers.push(cb); return () => {} }
    seeder.sendTo = async (_to, msg) => seederSays(msg)
    const seed = attachService(seeder, undefined, createTorrentService({ chunkSize: 4 }))
    const node = nodeWith(() => null)
    const listeners = []
    node.onIncomingData = (cb) => { listeners.push(cb); return () => {} }
    node.sendTo = async (_to, msg) => { setTimeout(() => { for (const cb of handlers) cb('alice', msg) }, 1) }
    seederSays = (msg) => setTimeout(() => {
      const answer = msg.kind === 'chunk-response' ? { ...msg, ...fields } : msg
      for (const cb of listeners) { try { cb(PEER, answer) } catch { /* as in PeerNode */ } }
    }, 1)
    const { api } = attachService(node, undefined, createTorrentService({ chunkSize: 4 }))
    const { magnetURI } = await seed.api.seed(Uint8Array.of(1, 2, 3), { name: 'three' })
    return api.download(magnetURI, { peers: [PEER] })
  }

  it('mesh-torrent: an unchanged answer arrives', async () => {
    assert.deepEqual((await outcome(download({}))).value?.data, Uint8Array.of(1, 2, 3))
  })

  it('mesh-torrent: not base64, in a page', () => inPage(() => assertRejects(download({ data: NOT_BASE64 }), /./)))

  it('mesh-torrent: an error or a cid that is not a text', async () => {
    await assertRejects(download({ error: NO_TEXT }), /./)
    await assertRejects(download({ error: 'nope', cid: NO_TEXT }), /./)
  })

  it('mesh-orchestrator', () => {
    const node = nodeWith((msg) => ({ ...msg, kind: 'orchestrator-response', error: NO_TEXT }))
    const { api } = attachService(node, undefined, createOrchestratorService({}))
    return assertRejects(api.execOnPod(PEER, 'ls'), /remote error/)
  })

  it('peer-escrow and mesh-swarm', async () => {
    const node = nodeWith((msg) => ({ ...msg, kind: msg.kind === 'request' ? 'response' : msg.kind.replace('request', 'response'), ok: false, error: NO_TEXT }))
    const escrow = attachService(node, undefined, createEscrowService({ mutateLedger: async () => {} })).api
    await assertRejects(escrow.requestRelease(PEER, 'contract'), /escrow request failed/)
    const swarm = attachService(node, undefined, createSwarmService({}))
    try { await assertRejects(swarm.api.requestSubmitTask(PEER, { description: 'x' }), /remote error/) } finally { await swarm.teardown() }
  })

  it('pod-host', () => {
    const node = nodeWith((msg) => ({ type: POD_HOST_RESPONSE, requestId: msg.requestId, ok: false, error: NO_TEXT }))
    return assertRejects(createPodHostClient({ peerNode: node }).status(PEER, 'x'), /unknown error/)
  })

  it('peer-files and peer-terminal', async () => {
    const files = new FileClient({ sendRequest: (to, { requestId }) => { setTimeout(() => { try { files.handleResponse(to, { requestId, error: NO_TEXT }) } catch { /* as in PeerNode */ } }, 1) } })
    await assertRejects(files.readFile(PEER, 'a'), /remote error/)
    const terminal = new TerminalClient({ sendRequest: (to, { requestId }) => { setTimeout(() => { try { terminal.handleResponse(to, { requestId, output: NO_TEXT }) } catch { /* as in PeerNode */ } }, 1) } })
    const result = await outcome(terminal.execute(PEER, 'ls'))
    assert.equal(result.value?.output, '')
  })
})

// What happens to values that are larger than one message of a data channel (262,144 bytes), over a real connection between two
// PeerNodes (#565): the store of MeshKv goes out in pages, and a peer that asks for something too large is told so at once.
// The same cases, and more, over an in-memory link: ../link-limit.test.mjs. The set-up is that of cloud-storage.test.mjs.
import 'fake-indexeddb/auto'
import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'

if (!globalThis.crypto) globalThis.crypto = {}
if (!crypto.randomUUID) crypto.randomUUID = () => `uuid-${Math.random().toString(36).slice(2)}`

/** @type {any} */ let ndc = null
/** @type {any} */ let ndcMain = null
try {
  ndc = await import('node-datachannel/polyfill')
  ndcMain = await import('node-datachannel')
} catch {
  // Optional dependency absent -- the suite below skips.
}

if (!ndc && process.env.REQUIRE_REAL_PEER) {
  throw new Error(
    'REQUIRE_REAL_PEER is set but `node-datachannel` did not load, so the ' +
    'real-peer suite would have skipped and reported success. Install the ' +
    'devDependency, or unset REQUIRE_REAL_PEER to allow the skip.'
  )
}

if (!ndc) {
  describe('large messages against real WebRTC peers', () => {
    it('skipped: optional devDependency `node-datachannel` is not installed', () => {})
  })
}

const describeIfReal = ndc ? describe : describe.skip

/** Poll until `fn()` is truthy, or throw after `timeoutMs`. */
async function waitFor(fn, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await fn()) return
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${what}`)
}

/** Shared in-process pub/sub bus standing in for a real signaling transport (see mesh-bootstrap.test.mjs). */
function createSharedSignalingBus() {
  return new Set()
}

function createBusTransport(sharedBus) {
  let handler = null
  const receiver = (msg) => { if (handler) handler(msg) }
  sharedBus.add(receiver)
  return {
    send(msg) {
      for (const fn of sharedBus) {
        if (fn !== receiver) fn(msg)
      }
    },
    onMessage(cb) { handler = cb },
  }
}

describeIfReal('values larger than one message, over a real WebRTC connection', () => {
  /** @type {any} */ let createMeshNode
  /** @type {any} */ let ManualStrategy
  /** @type {any} */ let DiscoveryRecord
  /** @type {any} */ let apps

  /** @type {any} */ let nodeA // alice
  /** @type {any} */ let nodeB // bob

  before(async () => {
    // webrtc.mjs reads RTCPeerConnection off the global when it connects.
    Object.assign(globalThis, {
      RTCPeerConnection: ndc.RTCPeerConnection,
      RTCIceCandidate: ndc.RTCIceCandidate,
      RTCSessionDescription: ndc.RTCSessionDescription,
    })
    ;({ createMeshNode } = await import('../../src/mesh-bootstrap.mjs'))
    apps = await import('../../src/index.mjs')
    ;({ ManualStrategy, DiscoveryRecord } = await import('@johnhenry/browsermesh-discovery'))

    const signalingBus = createSharedSignalingBus()
    const discoveryA = new ManualStrategy()
    const discoveryB = new ManualStrategy()
    const runId = `${Date.now()}-${Math.random().toString(36).slice(2)}`

    nodeA = await createMeshNode({
      label: 'alice',
      discoveryStrategies: [discoveryA],
      signalingTransport: createBusTransport(signalingBus),
      iceServers: [], // host candidates only: hermetic, no STUN/TURN/network dependency
      syncDbName: `large-messages-rp-sync-alice-${runId}`,
    })
    nodeB = await createMeshNode({
      label: 'bob',
      discoveryStrategies: [discoveryB],
      signalingTransport: createBusTransport(signalingBus),
      iceServers: [],
      syncDbName: `large-messages-rp-sync-bob-${runId}`,
    })

    discoveryA.addPeer(new DiscoveryRecord({ podId: nodeB.podId, transport: 'webrtc', label: 'bob' }))
    discoveryB.addPeer(new DiscoveryRecord({ podId: nodeA.podId, transport: 'webrtc', label: 'alice' }))
    await nodeA.discover()
    await nodeB.discover()

    await nodeA.connectToPeer(
      nodeB.podId,
      { webrtc: nodeB.podId },
      { answerTimeoutMs: 15_000, openTimeoutMs: 15_000 },
    )
    await waitFor(
      () => nodeB.meshManager.getConnection(nodeA.podId)?.isOpen,
      15_000,
      "bob's side of the DataChannel to open",
    )
    assert.ok(nodeA.hasActiveSession(nodeB.podId))
    assert.ok(nodeB.hasActiveSession(nodeA.podId))
  })

  after(async () => {
    nodeA.meshManager.closeAll()
    nodeB.meshManager.closeAll()
    await nodeA.shutdown()
    await nodeB.shutdown()
    await nodeA.signaling.close()
    await nodeB.signaling.close()
    // libdatachannel holds a worker pool that would keep the process alive.
    try { ndcMain.cleanup() } catch { /* nothing to clean up */ }
  })

  it('MeshKv: a store of about 1.5 MB arrives, with later changes, and the connection goes on', { timeout: 60_000 }, async () => {
    const [kvA, kvB] = [nodeA, nodeB].map((node) => new apps.MeshKv({ store: 'large', node, founder: nodeA.podId }))
    try {
      await kvA.becomeAdmin()
      for (let i = 0; i < 1000; i++) await kvA.set(`key-${i}`, `${i}`.padEnd(1500, '.'))
      await kvA.grant(nodeB.podId, ['read'])
      await waitFor(async () => (await kvB.keys()).length === 1000, 30_000, 'the whole store')
      await kvA.set('last', 'yes')
      await kvA.delete('key-7')
      await waitFor(async () => await kvB.get('last') === 'yes' && await kvB.get('key-7') === undefined, 30_000, 'the changes')
    } finally {
      await kvA.close()
      await kvB.close()
    }
    assert.ok(nodeA.hasActiveSession(nodeB.podId))
  })

  it('mesh-rpc and files: an answer that is too large is an error that says so', { timeout: 30_000 }, async () => {
    const large = 'x'.repeat(300_000)
    nodeB.registry.grantCapabilities(nodeA.podId, ['files:read'])
    const handles = [
      apps.attachService(nodeB, undefined, apps.createMeshRpcService({ onRequest: ({ path }) => ({ body: path === '/large' ? large : 'small' }) })),
      apps.attachService(nodeB, undefined, apps.createFileShareService({ fs: { list: async () => [], read: async () => ({ data: large, size: large.length }) } })),
    ]
    const rpc = apps.attachService(nodeA, undefined, apps.createMeshRpcService())
    const files = apps.attachService(nodeA, undefined, apps.createFileShareService())
    try {
      const answer = await rpc.api.request(nodeB.podId, { path: '/large' })
      assert.equal(answer.status, 500)
      assert.match(answer.body.error, /could not be sent/)
      await assert.rejects(files.api.readFile(nodeB.podId, 'large.txt'), /could not be sent/)
      assert.equal((await rpc.api.request(nodeB.podId, { path: '/small' })).body, 'small')
    } finally {
      for (const handle of [...handles, rpc, files]) await handle.teardown()
    }
  })
})

// Real nodes (node-datachannel) that have no signalling server, only a real `bittorrent-tracker` on a loopback port (#506).
//
// Same optional `node-datachannel` guard and `REQUIRE_REAL_PEER` hard-fail as every other real-peer suite. The tracker comes with
// the devDependency `webtorrent`; the suite skips without it.
import { describe, it, after, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { loadTrackerServer, startLocalTracker } from '../helpers/tracker-rendezvous-spike.mjs'

let ndc = null
let ndcMain = null
try {
  ndc = await import('node-datachannel/polyfill')
  ndcMain = await import('node-datachannel')
} catch { /* optional dependency absent: the suite below skips */ }

const Server = await loadTrackerServer()
if ((!ndc || !Server) && process.env.REQUIRE_REAL_PEER) {
  throw new Error(`REQUIRE_REAL_PEER is set but \`${ndc ? 'bittorrent-tracker' : 'node-datachannel'}\` did not load, so the real-peer suite would have skipped and reported success. Install the devDependencies, or unset REQUIRE_REAL_PEER to allow the skip.`)
}
if (!ndc || !Server) describe('createMeshNode({ rendezvous }) over real WebRTC peers', () => { it('skipped: `node-datachannel` or `bittorrent-tracker` is not installed', () => {}) })
const describeIfReal = ndc && Server ? describe : describe.skip

async function waitFor(fn, what, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await fn()) return
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${what}`)
}

describeIfReal('createMeshNode({ rendezvous }) over real WebRTC peers', { timeout: 120_000 }, () => {
  const nodes = []
  let tracker = null
  afterEach(async () => {
    for (const n of nodes.splice(0)) { try { await n.shutdown() } catch { /* gone */ } }
    await tracker?.close()
    tracker = null
  })
  after(() => { try { ndcMain.cleanup() } catch { /* nothing to clean up */ } })

  async function node(rendezvous, options = {}) {
    Object.assign(globalThis, { RTCPeerConnection: ndc.RTCPeerConnection, RTCIceCandidate: ndc.RTCIceCandidate, RTCSessionDescription: ndc.RTCSessionDescription })
    const { createMeshNode } = await import('@johnhenry/browsermesh-apps')
    const events = []
    const made = await createMeshNode({ discoveryStrategies: [], skipDiscovery: true, iceServers: [], rendezvous: { tracker: tracker.url, onEvent: (e) => events.push(e), ...rendezvous }, ...options })
    nodes.push(made)
    const got = []
    made.onIncomingData((from, data) => got.push({ from, data }))
    await waitFor(() => events.some((e) => e.type === 'announced'), 'the first announce')
    return { made, events, got, podId: made.podId }
  }

  it('two nodes that share only a topic link, both proven, exchange messages, and go on without the tracker', async () => {
    tracker = await startLocalTracker(Server)
    const topic = crypto.randomUUID()
    const a = await node({ topic })
    const stranger = await node({ topic: crypto.randomUUID() })
    const b = await node({ topic })
    await waitFor(() => a.made.hasActiveSession(b.podId) && b.made.hasActiveSession(a.podId), 'a session on both sides')
    for (const [self, other] of [[a, b], [b, a]]) {
      const sessions = self.made.listSessions()
      assert.deepEqual(sessions.map((s) => [s.pubKey, s.transport, s.identityProven]), [[other.podId, 'webrtc', true]])
      await waitFor(() => self.made.rendezvous.status().state === 'linked', 'it leaves the tracker')
    }
    assert.deepEqual(stranger.made.listSessions(), [])
    stranger.made.rendezvous.stop() // the tracker closes only when nobody is connected
    await tracker.close()
    tracker = null
    a.made.sendTo(b.podId, { type: 'hello', from: 'a' })
    b.made.sendTo(a.podId, { type: 'hello', from: 'b' })
    await waitFor(() => a.got.length && b.got.length, 'a message each way')
    assert.deepEqual([a.got[0].from, b.got[0].from], [b.podId, a.podId])
  })

  it('nodes that offer to each other at the same moment get one session each', async () => {
    tracker = await startLocalTracker(Server)
    const topic = crypto.randomUUID()
    const all = await Promise.all([1, 2, 3].map(() => node({ topic, until: Infinity })))
    // Offers that go out while a member is alone are lost. The next arrival brings new ones, so let one more come.
    all.push(await node({ topic, until: Infinity }))
    await waitFor(() => all[3].made.rendezvous.status().links.length === 3, 'the last one has a link to each')
    for (const one of all) {
      const peers = one.made.listSessions().map((s) => s.pubKey)
      assert.equal(new Set(peers).size, peers.length)
    }
  })

  it('with link admission, a pod that met this one through the tracker is held like any other stranger', async () => {
    tracker = await startLocalTracker(Server)
    const topic = crypto.randomUUID()
    const asked = []
    const a = await node({ topic }, { admission: { handler: () => {}, decide: ({ peerKey, proven }) => { asked.push([peerKey, proven]); return 'deny' } } })
    const b = await node({ topic })
    await waitFor(() => asked.length > 0, 'the decision')
    assert.deepEqual(asked[0], [b.podId, true])
    await waitFor(() => !b.made.hasActiveSession(a.podId) && b.events.some((e) => e.type === 'lost'), 'the link is closed again')
    assert.equal(a.made.hasActiveSession(b.podId), false)
  })
})

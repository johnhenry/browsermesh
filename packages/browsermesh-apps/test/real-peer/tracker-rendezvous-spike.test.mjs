// Spike for docs/design/tracker-rendezvous.md (#506): two real WebRTC peers (node-datachannel) that share no signalling
// server link through a local `bittorrent-tracker` WebSocket tracker, and the identity binding verifies on both sides.
//
// The exchange is the tracker's two legs and nothing else: one offer, one answer, no trickle. Each side gathers its ICE
// candidates first and sends them WITH its description, sealed under a key derived from the topic and carried in the `sdp`
// field, so the tracker sees neither SDP nor candidates. Once linked both sides announce `stopped`, the tracker is shut
// down, and the link carries on.
//
// What this spike does NOT settle (the design note's first open point): the offerer here is told the answerer's pod id by the
// test. `WebRTCPeerConnection` takes `remotePodId` when it is constructed and signs and binds against it, but a tracker,
// not the offerer, picks who gets an offer, so a real member does not know its peer until the answer comes back.
//
// Same optional `node-datachannel` guard and `REQUIRE_REAL_PEER` hard-fail as every other real-peer suite. The tracker
// comes with the devDependency `webtorrent`; the suite skips without it.
import { describe, it, after } from 'node:test'
import assert from 'node:assert/strict'
import {
  loadTrackerServer, startLocalTracker, trackerSocket, topicInfoHash, topicSealKey, sealDescription, openDescription,
} from '../helpers/tracker-rendezvous-spike.mjs'

let ndc = null
let ndcMain = null
try {
  ndc = await import('node-datachannel/polyfill')
  ndcMain = await import('node-datachannel')
} catch { /* optional dependency absent: the suite below skips */ }

if (!ndc && process.env.REQUIRE_REAL_PEER) {
  throw new Error('REQUIRE_REAL_PEER is set but `node-datachannel` did not load, so the real-peer suite would have skipped and reported success. Install the devDependency, or unset REQUIRE_REAL_PEER to allow the skip.')
}
const Server = await loadTrackerServer()
const ready = ndc && Server
if (!ready) {
  describe('tracker rendezvous over real WebRTC peers', () => {
    it(`skipped: ${!ndc ? 'optional devDependency `node-datachannel` is not installed' : '`bittorrent-tracker` (through the devDependency `webtorrent`) is not installed'}`, () => {})
  })
}
const describeIfReal = ready ? describe : describe.skip

const WEBRTC_TIMEOUT_MS = 30_000
/** How long a side waits for more candidates after the last one before it calls gathering done, and the most it waits in all. */
const GATHER_QUIET_MS = 300
const GATHER_CAP_MS = 5_000

async function waitFor(fn, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await fn()) return
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${what}`)
}

/** Collect a connection's candidates; `done()` resolves with them once none has arrived for GATHER_QUIET_MS (or at the cap). */
function gatherer(conn) {
  const candidates = []
  let last = Date.now()
  conn.onIceCandidate((c) => {
    candidates.push(typeof c.toJSON === 'function' ? c.toJSON() : { candidate: c.candidate, sdpMid: c.sdpMid, sdpMLineIndex: c.sdpMLineIndex })
    last = Date.now()
  })
  return {
    async done() {
      const started = Date.now()
      while (Date.now() - started < GATHER_CAP_MS) {
        if (candidates.length > 0 && Date.now() - last >= GATHER_QUIET_MS) break
        await new Promise((r) => setTimeout(r, 20))
      }
      return [...candidates]
    },
  }
}

describeIfReal('tracker rendezvous over real WebRTC peers', () => {
  after(() => { try { ndcMain.cleanup() } catch { /* nothing to clean up */ } })

  it('two pods with no signalling server link through a local tracker with one sealed non-trickle offer and answer; the binding verifies; the link outlives the tracker', async () => {
    Object.assign(globalThis, { RTCPeerConnection: ndc.RTCPeerConnection, RTCIceCandidate: ndc.RTCIceCandidate, RTCSessionDescription: ndc.RTCSessionDescription })
    const { WebRTCPeerConnection } = await import('@johnhenry/browsermesh-transport')
    const { PodIdentity } = await import('@johnhenry/browsermesh-primitives')

    const topic = `spike-${crypto.randomUUID()}`
    const infoHash = await topicInfoHash(topic)
    const key = await topicSealKey(topic)
    const tracker = await startLocalTracker(Server)
    const ids = { alice: await PodIdentity.generate(), bob: await PodIdentity.generate() }
    const sockets = { alice: await trackerSocket(tracker.url, infoHash), bob: await trackerSocket(tracker.url, infoHash) }
    const conns = {}
    let trackerClosed = false
    try {
      // Bob is in the swarm first. An offer announced while alone would be dropped (see the unit spike), so he sends none.
      sockets.bob.announce()
      await sockets.bob.until(() => sockets.bob.received.some((m) => m.interval !== undefined), 'bob\'s announce to be acknowledged')

      // Alice arrives with one offer: description and candidates together, sealed.
      conns.alice = new WebRTCPeerConnection({ localPodId: ids.alice.podId, remotePodId: ids.bob.podId, iceServers: [], identity: ids.alice })
      const aliceGather = gatherer(conns.alice)
      const offer = await conns.alice.createOffer()
      const offerBox = await sealDescription(key, infoHash, 'offer', { v: 1, from: ids.alice.podId, ts: Date.now(), description: offer, candidates: await aliceGather.done() })
      const offerId = crypto.getRandomValues(new Uint8Array(20))
      sockets.alice.announce({ offers: [{ offerId, sdp: offerBox }] })

      // Bob opens it, learns who is offering from inside the seal, and answers the same way.
      await sockets.bob.until(() => sockets.bob.offers.length === 1, 'the offer at bob')
      const offerMessage = sockets.bob.offers[0]
      assert.equal(offerMessage.offer.sdp, offerBox, 'the tracker passed the sealed offer unchanged')
      assert.ok(!offerMessage.offer.sdp.includes('candidate'), 'the tracker saw no candidate')
      const opened = await openDescription(key, infoHash, 'offer', offerMessage.offer.sdp)
      assert.equal(opened.from, ids.alice.podId)
      assert.ok(opened.candidates.length > 0, 'the offer carried its candidates: there is no third leg to trickle them on')
      conns.bob = new WebRTCPeerConnection({ localPodId: ids.bob.podId, remotePodId: opened.from, iceServers: [], identity: ids.bob })
      const bobGather = gatherer(conns.bob)
      const answer = await conns.bob.handleOffer(opened.description)
      for (const c of opened.candidates) await conns.bob.addIceCandidate(c)
      const answerBox = await sealDescription(key, infoHash, 'answer', { v: 1, from: ids.bob.podId, to: opened.from, ts: Date.now(), description: answer, candidates: await bobGather.done() })
      sockets.bob.answer(offerMessage, answerBox)

      await sockets.alice.until(() => sockets.alice.answers.length === 1, 'the answer at alice')
      const answered = await openDescription(key, infoHash, 'answer', sockets.alice.answers[0].answer.sdp)
      assert.equal(answered.from, ids.bob.podId)
      assert.equal(answered.to, ids.alice.podId)
      await conns.alice.handleAnswer(answered.description)
      for (const c of answered.candidates) await conns.alice.addIceCandidate(c)

      await waitFor(() => conns.alice.isOpen && conns.bob.isOpen, WEBRTC_TIMEOUT_MS, 'both data channels open')
      await waitFor(() => conns.alice.bound && conns.bob.bound, WEBRTC_TIMEOUT_MS, 'each side to prove its pod key over the DTLS fingerprints')
      assert.equal(conns.alice.bindingFailure, null)
      assert.equal(conns.bob.bindingFailure, null)

      // Linked: both leave the swarm, and the tracker goes away. The link does not need it.
      sockets.alice.stop(); sockets.bob.stop()
      sockets.alice.close(); sockets.bob.close()
      await tracker.close()
      trackerClosed = true

      const got = []
      conns.bob.onMessage((m) => got.push(m))
      conns.alice.send(JSON.stringify({ type: 'hello', after: 'the tracker is gone' }))
      await waitFor(() => got.length === 1, WEBRTC_TIMEOUT_MS, 'a message after the tracker closed')
      assert.deepEqual(got[0], { type: 'hello', after: 'the tracker is gone' })
      assert.deepEqual(tracker.warnings, [])
      // A reading for the design note, not an assertion: how big the two sealed legs were.
      console.log(`tracker rendezvous: sealed offer ${offerBox.length} characters (${opened.candidates.length} candidates), sealed answer ${answerBox.length} characters (${answered.candidates.length} candidates)`)
    } finally {
      for (const c of Object.values(conns)) { try { c.close() } catch { /* gone */ } }
      for (const s of Object.values(sockets)) s.close()
      if (!trackerClosed) await tracker.close()
    }
  })
})

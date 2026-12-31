// The `sendBuffer` option (#491) against two real RTCPeerConnections: the
// unit test (test/data-channel-send-queue.test.mjs) uses a fake channel, so
// this is the check that a real data channel's `bufferedAmount` and
// `bufferedamountlow` drive the queue the same way. Same scaffolding and the
// same skip rule as webrtc.test.mjs in this directory.
//
// It also prints how long the same payload takes with the option off and on.
// That line is a reading for #491, not an assertion: the machine's load moves it.

import { describe, it as start, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { patient, watched } from './_patience.mjs'

const it = patient(start)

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
  describe('sendBuffer against real peers', () => {
    it('skipped: optional devDependency `node-datachannel` is not installed', () => {})
  })
}

const describeIfReal = ndc ? describe : describe.skip

async function waitFor(fn, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fn()) return
    await new Promise((r) => setTimeout(r, 5))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${what}`)
}

const FRAMES = 400
const FRAME_BYTES = 16 * 1024          // 6.4 MB in all
const MAX_FRAMES = 8192                // the most a burst grows to while nothing has been held yet
const HIGH = 256 * 1024
const LOW = 64 * 1024

describeIfReal('sendBuffer against real peers', () => {
  let webrtc

  before(async () => {
    Object.assign(globalThis, {
      RTCPeerConnection: watched(ndc.RTCPeerConnection),
      RTCIceCandidate: ndc.RTCIceCandidate,
      RTCSessionDescription: ndc.RTCSessionDescription,
    })
    webrtc = await import('../../src/webrtc.mjs')
  })

  after(() => {
    try { ndcMain.cleanup() } catch { /* nothing to clean up */ }
  })

  async function connected(aliceOpts = {}) {
    const alice = new webrtc.WebRTCPeerConnection({ localPodId: 'pod-alice', remotePodId: 'pod-bob', iceServers: [], ...aliceOpts })
    const bob = new webrtc.WebRTCPeerConnection({ localPodId: 'pod-bob', remotePodId: 'pod-alice', iceServers: [] })
    alice.onIceCandidate((c) => bob.addIceCandidate(c))
    bob.onIceCandidate((c) => alice.addIceCandidate(c))
    const offer = await alice.createOffer()
    const answer = await bob.handleOffer(offer)
    await alice.handleAnswer(answer)
    await waitFor(() => alice.isOpen && bob.isOpen, 15_000, 'both data channels open')
    return { alice, bob }
  }

  /**
   * Send numbered frames in one synchronous burst; resolve with what arrived and how the queue looked.
   *
   * The native stack takes frames off the buffer on its own thread while the burst is being made, and a fast machine can keep
   * up with it. So with `untilHeld` the burst goes on until a frame was held (and FRAMES more behind it), however long that takes.
   */
  async function burst(aliceOpts, { untilHeld = false } = {}) {
    const { alice, bob } = await connected(aliceOpts)
    try {
      const got = []
      bob.onMessage((m) => { got.push(typeof m === 'string' ? m : JSON.stringify(m)) })
      const pad = 'x'.repeat(FRAME_BYTES - 8)
      const started = performance.now()
      let peakHeld = 0
      let sent = 0
      for (let end = FRAMES; sent < end; sent++) {
        alice.send(String(sent).padStart(8, '0') + pad)
        const { frames } = alice.queuedSends
        if (untilHeld && peakHeld === 0) end = frames > 0 ? sent + FRAMES : Math.min(MAX_FRAMES, sent + FRAMES)
        peakHeld = Math.max(peakHeld, frames)
      }
      await waitFor(() => got.length === sent, 60_000, `${sent} frames delivered`)
      const ms = performance.now() - started
      return { got, sent, peakHeld, ms, left: alice.queuedSends }
    } finally {
      alice.close()
      bob.close()
    }
  }

  it('delivers every frame of a burst in order, holding what is above the high-water mark on this side', async () => {
    const off = await burst({})
    const on = await burst({ sendBuffer: { highWaterMark: HIGH, lowWaterMark: LOW } }, { untilHeld: true })

    for (const run of [off, on]) {
      assert.equal(run.got.length, run.sent)
      run.got.forEach((m, i) => assert.equal(m.slice(0, 8), String(i).padStart(8, '0'), `frame ${i} is in place`))
    }
    assert.equal(off.peakHeld, 0, 'nothing is held without the option')
    assert.ok(on.peakHeld > 0, 'a burst past the high-water mark is held on this side')
    assert.deepEqual(on.left, { frames: 0, bytes: 0 }, 'the queue drained')

    const took = (run) => `${((run.sent * FRAME_BYTES) / (1024 * 1024)).toFixed(1)} MiB in ${run.ms.toFixed(0)} ms`
    console.log(`# sendBuffer reading: off ${took(off)}, on ${took(on)} ` +
      `(high ${HIGH}, low ${LOW}, peak held ${on.peakHeld} frames)`)
  })
})

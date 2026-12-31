// Issue #13, against two real RTCPeerConnections in one Node process.
//
// The bug this file pins cannot be seen through MockRTCPeerConnection at all.
// The mock's createOffer() returns the string 'mock-offer-sdp' and its
// setRemoteDescription() stores whatever it is handed, so a peer answering a
// renegotiation offer with a *different connection's* ICE credentials and
// DTLS fingerprint looks exactly like a peer answering correctly. Only a real
// stack refuses it, and only a real stack can show that the fixed path keeps
// moving bytes. The measurement that opened the issue:
//
//   connected; a.isOpen = true
//   reconnect() -> offer, a.state = connecting a.isOpen = false
//   b.handleOffer(restart offer) produced an answer; b.state = connecting
//   FAILED: libdatachannel error while adding remote description:
//           Invalid ICE settings from remote SDP
//   final: a.isOpen = false b.isOpen = false
//
// Same harness shape as ./webrtc.test.mjs: `node-datachannel` is an
// optional devDependency, `iceServers: []` means host candidates on loopback
// only, and the whole signaling "server" is two function calls in pair().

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

// A skipped suite reports success. That is right for a contributor who has
// not built the native binding, and wrong for CI, where a silently-absent
// dependency would turn this whole file into decoration while the run stays
// green. REQUIRE_REAL_PEER=1 (set by the CI step) makes the absence fatal.
if (!ndc && process.env.REQUIRE_REAL_PEER) {
  throw new Error(
    'REQUIRE_REAL_PEER is set but `node-datachannel` did not load, so the ' +
    'real-peer suite would have skipped and reported success. Install the ' +
    'devDependency, or unset REQUIRE_REAL_PEER to allow the skip.'
  )
}

if (!ndc) {
  describe('WebRTC renegotiation against real peers', () => {
    it('skipped: optional devDependency `node-datachannel` is not installed', () => {})
  })
}

const describeIfReal = ndc ? describe : describe.skip

async function waitFor(fn, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fn()) return
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${what}`)
}

describeIfReal('WebRTC renegotiation against real peers', () => {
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

  /** Two peers wired to each other by direct function call. */
  function pair() {
    const alice = new webrtc.WebRTCPeerConnection({
      localPodId: 'pod-alice', remotePodId: 'pod-bob', iceServers: [],
    })
    const bob = new webrtc.WebRTCPeerConnection({
      localPodId: 'pod-bob', remotePodId: 'pod-alice', iceServers: [],
    })
    // A candidate can arrive before the remote description is set, and
    // addIceCandidate() rejects when it does. Swallow it here so a candidate
    // race cannot fail a test about renegotiation.
    const relay = (fn) => { try { const r = fn(); if (r && r.catch) r.catch(() => {}) } catch { /* ignore */ } }
    // Bob's candidates go to whoever he is currently negotiating with, which
    // is how a signaling channel behaves and is not always `alice`: the last
    // test below replaces her with a peer that restarted.
    const bobPeer = { current: alice }
    alice.onIceCandidate((c) => relay(() => bob.addIceCandidate(c)))
    bob.onIceCandidate((c) => relay(() => bobPeer.current.addIceCandidate(c)))
    return { alice, bob, bobPeer, relay }
  }

  async function connect({ alice, bob }) {
    /*
     * One retry, because the first attempt fails outright often enough to
     * dominate this suite (browsermesh#26): ICE reaches `connected` on both
     * sides and the DTLS handshake then fails, so the DataChannel never
     * opens and the wait burns its whole timeout.
     *
     * A retry is the right shape rather than a longer wait. The failure is
     * terminal -- `connectionState` goes to `failed`, which nothing recovers
     * from -- and a success takes about 700ms, so waiting longer only makes
     * the failure slower. Both peer connections are rebuilt on the way:
     * `createOffer()` assigns a fresh RTCPeerConnection, and `handleOffer()`
     * releases the old one before making its own.
     *
     * The first attempt gets a short deadline so the retry is quick; the
     * second gets the full one so a genuinely slow machine is not failed for
     * being slow.
     */
    for (let attempt = 0; ; attempt += 1) {
      const offer = await alice.createOffer()
      const answer = await bob.handleOffer(offer)
      await alice.handleAnswer(answer)
      try {
        await waitFor(
          () => alice.isOpen && bob.isOpen,
          attempt === 0 ? 5_000 : 15_000,
          'both data channels to open',
        )
        return offer
      } catch (error) {
        if (attempt >= 1) throw error
      }
    }
  }

  it('a renegotiation offer is answered on the live connection, and the connection survives', async () => {
    const peers = pair()
    try {
      await connect(peers)
      const received = []
      peers.bob.onMessage((m) => received.push(m))
      peers.alice.send({ n: 1 })
      await waitFor(() => received.length === 1, 10_000, 'the first message')

      // force: the connection is healthy, which is precisely when the old
      // code destroyed it. Everything below is what used to fail.
      const offer = await peers.alice.reconnect({ force: true })
      assert.equal(offer.renegotiation, true)
      assert.equal(peers.alice.isOpen, true, 'creating the offer must not close anything')

      const answer = await peers.bob.handleOffer(offer)
      assert.equal(answer.renegotiation, true)
      assert.equal(peers.bob.isOpen, true, 'bob answers on the connection he already has')

      // This is the line that threw `Invalid ICE settings from remote SDP`.
      await peers.alice.handleAnswer(answer)

      assert.equal(peers.alice.isOpen, true)
      assert.equal(peers.bob.isOpen, true)

      // And the channel still carries traffic afterwards, which is the only
      // proof that survives a stack that reports states optimistically.
      peers.alice.send({ n: 2 })
      await waitFor(() => received.length === 2, 10_000, 'a message after renegotiation')
      assert.deepEqual(received, [{ n: 1 }, { n: 2 }])
    } finally {
      peers.alice.close(); peers.bob.close()
    }
  })

  it('with identities, the renegotiation offer and answer are signed and verified before they are applied', async () => {
    const { PodIdentity } = await import('@johnhenry/browsermesh-primitives')
    const ia = await PodIdentity.generate()
    const ib = await PodIdentity.generate()
    const alice = new webrtc.WebRTCPeerConnection({ localPodId: ia.podId, remotePodId: ib.podId, iceServers: [], identity: ia })
    const bob = new webrtc.WebRTCPeerConnection({ localPodId: ib.podId, remotePodId: ia.podId, iceServers: [], identity: ib })
    alice.onIceCandidate((c) => { try { bob.addIceCandidate(c)?.catch?.(() => {}) } catch { /* early candidate */ } })
    bob.onIceCandidate((c) => { try { alice.addIceCandidate(c)?.catch?.(() => {}) } catch { /* early candidate */ } })
    try {
      const first = await alice.createOffer()
      assert.ok(first.auth, 'the first offer is signed')
      await alice.handleAnswer(await bob.handleOffer(first))
      await waitFor(() => alice.bound && bob.bound, 15_000, 'both sides bound')
      assert.equal(alice.descriptionVerified, true)

      const offer = await alice.reconnect({ force: true })
      assert.ok(offer.auth, 'the renegotiation offer is signed')
      // A renegotiation offer whose text was changed is refused and the live connection is untouched.
      await assert.rejects(() => bob.handleOffer({ ...offer, sdp: offer.sdp.replace(/a=ice-ufrag:.*/, 'a=ice-ufrag:evil') }), /bad-signature/)
      assert.equal(bob.isOpen, true)
      const answer = await bob.handleOffer(offer)
      assert.ok(answer.auth, 'the renegotiation answer is signed')
      await assert.rejects(() => alice.handleAnswer({ ...answer, sdp: answer.sdp.replace(/a=ice-ufrag:.*/, 'a=ice-ufrag:evil') }), /bad-signature/)
      await alice.handleAnswer(answer)
      assert.equal(alice.isOpen && bob.isOpen, true)
      assert.equal(alice.descriptionVerified && bob.descriptionVerified, true)
    } finally {
      alice.close(); bob.close()
    }
  })

  it('with identities, a renegotiation keeps the certificate: one with another certificate is refused, and the connection goes on', async () => {
    const { PodIdentity } = await import('@johnhenry/browsermesh-primitives')
    const [ia, ib] = [await PodIdentity.generate(), await PodIdentity.generate()]
    const make = (me, you) => new webrtc.WebRTCPeerConnection({ localPodId: me.podId, remotePodId: you.podId, iceServers: [], identity: me })
    // Descriptions without a signature, as an older release sends them.
    const older = ({ auth, ...rest }) => rest
    const [alice, bob] = [make(ia, ib), make(ib, ia)]
    alice.onIceCandidate((c) => { try { bob.addIceCandidate(c)?.catch?.(() => {}) } catch { /* early candidate */ } })
    bob.onIceCandidate((c) => { try { alice.addIceCandidate(c)?.catch?.(() => {}) } catch { /* early candidate */ } })
    const other = new ndc.RTCPeerConnection({ iceServers: [] })
    try {
      const received = []
      alice.onMessage((m) => received.push(m)); bob.onMessage((m) => received.push(m))
      await alice.handleAnswer(older(await bob.handleOffer(older(await alice.createOffer()))))
      await waitFor(() => alice.isOpen && bob.isOpen, 15_000, 'both sides open')
      other.createDataChannel('mesh')
      const { sdp } = await other.createOffer()
      for (const conn of [alice, bob]) await assert.rejects(() => conn.handleOffer({ type: 'offer', sdp, renegotiation: true }), /other-certificate/)
      await alice.handleAnswer(older(await bob.handleOffer(older(await alice.reconnect({ force: true })))))
      await bob.handleAnswer(older(await alice.handleOffer(older(await bob.reconnect({ force: true })))))
      assert.deepEqual([alice.bound, bob.bound, alice.isOpen, bob.isOpen], [true, true, true, true])
      alice.send({ n: 1 }); bob.send({ n: 2 })
      await waitFor(() => received.length === 2, 10_000, 'traffic after the renegotiation')
    } finally {
      alice.close(); bob.close(); other.close()
    }
  })

  /** The result, or 'pending' if there is none after `ms`. */
  const within = (promise, ms) => Promise.race([promise, new Promise((r) => { setTimeout(r, ms, 'pending') })])

  /** Both directions carry a message. */
  async function carries(peers, received, n) {
    received.length = 0
    peers.alice.send({ n, from: 'alice' }); peers.bob.send({ n, from: 'bob' })
    await waitFor(() => received.length === 2, 10_000, `traffic in round ${n}`)
  }

  function collect({ alice, bob }) {
    const received = []
    alice.onMessage((m) => received.push(m)); bob.onMessage((m) => received.push(m))
    return received
  }

  it('the side that answered can restart too (#624)', async () => {
    const peers = pair()
    try {
      await connect(peers)
      const received = collect(peers)
      for (let round = 1; round <= 3; round += 1) {
        for (const [from, to] of [[peers.bob, peers.alice], [peers.alice, peers.bob]]) {
          const offer = await within(from.reconnect({ force: true }), 5000)
          assert.equal(offer.type, 'offer')
          await from.handleAnswer(await to.handleOffer(offer))
          await carries(peers, received, round)
        }
      }
    } finally {
      peers.alice.close(); peers.bob.close()
    }
  })

  it('an offer that takes over while a restart is being made, and is given up: that restart, and those after it, still work (#715, #735)', async () => {
    const peers = pair()
    try {
      await connect(peers)
      const received = collect(peers)
      let round = 0
      for (const [from, to] of [[peers.bob, peers.alice], [peers.alice, peers.bob]]) {
        // `false`: the restart is still being made. `true`: its offer is there, and is lost.
        for (const isMade of [false, true]) {
          const cut = from.reconnect({ force: true })
          if (isMade) await within(cut, 5000)
          else cut.catch(() => {})
          await within(from.createOffer(), 5000)
          assert.equal(from.abandonOffer(), true)
          await new Promise((r) => setTimeout(r, 100))
          // An offer of the peer that cannot be used changes nothing about it (#740).
          await assert.rejects(from.handleOffer({ type: 'offer', sdp: 'v=0\r\nnot an offer', renegotiation: true, glare: 3 }))
          for (let i = 0; i < 2; i += 1) {
            const offer = await within(from.reconnect({ force: true }), 5000)
            assert.equal(offer?.type, 'offer')
            await from.handleAnswer(await to.handleOffer(offer))
          }
          const back = await within(to.reconnect({ force: true }), 5000)
          await to.handleAnswer(await from.handleOffer(back))
          await carries(peers, received, round += 1)
        }
      }
    } finally {
      peers.alice.close(); peers.bob.close()
    }
  })

  it('the offer of a restart is also kept over two offers that are given up, and when an unusable one comes while it is made (#740)', async () => {
    const peers = pair()
    try {
      await connect(peers)
      const received = collect(peers)
      let round = 0
      for (const [from, to] of [[peers.bob, peers.alice], [peers.alice, peers.bob]]) {
        const works = async (what, given = null) => {
          await new Promise((r) => setTimeout(r, 100))
          const offer = given ?? await within(from.reconnect({ force: true }), 5000)
          assert.equal(offer?.type, 'offer', what)
          await from.handleAnswer(await to.handleOffer(offer))
          await carries(peers, received, round += 1)
        }
        from.reconnect({ force: true }).catch(() => {})
        for (let i = 0; i < 2; i += 1) {
          await within(from.createOffer(), 5000)
          assert.equal(from.abandonOffer(), true)
        }
        await works('two offers given up')
        for (const turns of [0, 1, 3, 8, 20]) {
          const cut = from.reconnect({ force: true })
          for (let i = 0; i < turns; i += 1) await null
          await from.handleOffer({ type: 'offer', sdp: 'v=0\r\nnot an offer', renegotiation: true, glare: 3 }).then(() => assert.fail('it was used'), () => {})
          await works(`an unusable offer after ${turns} turns`, await cut) // `null` if it was not given out
        }
      }
    } finally {
      peers.alice.close(); peers.bob.close()
    }
  })

  it('a restart whose offer could not be signed: the next one works (#740)', async () => {
    const { PodIdentity } = await import('@johnhenry/browsermesh-primitives')
    const [a, b] = [await PodIdentity.generate(), await PodIdentity.generate()]
    let fails = false
    const signs = (identity) => ({
      podId: identity.podId, rawPublicKey: () => identity.rawPublicKey(),
      sign: async (data) => { if (fails) { fails = false; throw new Error('no key') } return identity.sign(data) },
    })
    const alice = new webrtc.WebRTCPeerConnection({ localPodId: a.podId, remotePodId: b.podId, iceServers: [], identity: signs(a) })
    const bob = new webrtc.WebRTCPeerConnection({ localPodId: b.podId, remotePodId: a.podId, iceServers: [], identity: signs(b) })
    const peers = { alice, bob }
    alice.onIceCandidate((c) => { bob.addIceCandidate(c) }); bob.onIceCandidate((c) => { alice.addIceCandidate(c) })
    try {
      await connect(peers)
      const received = collect(peers)
      for (const [round, [from, to]] of [[bob, alice], [alice, bob]].entries()) {
        fails = true
        await assert.rejects(from.reconnect({ force: true }), /no key/)
        // Also if a new dial is made and given up in between.
        await from.createOffer()
        assert.equal(from.abandonOffer(), true)
        const offer = await within(from.reconnect({ force: true }), 5000)
        assert.equal(offer?.type, 'offer')
        await from.handleAnswer(await to.handleOffer(offer))
        await carries(peers, received, round)
      }
    } finally {
      alice.close(); bob.close()
    }
  })

  it('reconnect() of both sides finishes when both restart at once (#650)', async () => {
    const peers = pair()
    try {
      await connect(peers)
      const received = collect(peers)
      for (let round = 1; round <= 3; round += 1) {
        // Both offers are there: at least one of them is used.
        const offers = await within(Promise.all([peers.alice.reconnect({ force: true }), peers.bob.reconnect({ force: true })]), 5000)
        assert.deepEqual(offers.map((o) => o?.type), ['offer', 'offer'])
        const [byBob, byAlice] = await Promise.allSettled([peers.bob.handleOffer(offers[0]), peers.alice.handleOffer(offers[1])])
        for (const { reason } of [byBob, byAlice]) assert.ok(!reason || reason.ignored, String(reason))
        assert.ok(byBob.value || byAlice.value)
        if (byBob.value) await peers.alice.handleAnswer(byBob.value)
        if (byAlice.value) await peers.bob.handleAnswer(byAlice.value)
        await carries(peers, received, round)
      }
    } finally {
      peers.alice.close(); peers.bob.close()
    }
  })

  it('reconnect() on a healthy connection changes nothing at all', async () => {
    const peers = pair()
    try {
      await connect(peers)
      const received = []
      peers.bob.onMessage((m) => received.push(m))

      assert.equal(await peers.alice.reconnect(), null)

      // The measured failure was `a.isOpen = false` on a working connection,
      // before any signaling had happened.
      assert.equal(peers.alice.isOpen, true)
      assert.equal(peers.alice.state, 'connected')
      peers.alice.send({ still: 'here' })
      await waitFor(() => received.length === 1, 10_000, 'traffic after a declined reconnect')
      assert.deepEqual(received, [{ still: 'here' }])
    } finally {
      peers.alice.close(); peers.bob.close()
    }
  })

  it('an unmarked re-offer is recognised by its SDP session id', async () => {
    // A peer running a build that predates the `renegotiation` flag. Without
    // the session-id fallback this is the original bug verbatim.
    const peers = pair()
    try {
      const original = await connect(peers)
      const received = []
      peers.bob.onMessage((m) => received.push(m))

      const { renegotiation, ...unmarked } = await peers.alice.reconnect({ force: true })
      assert.equal(renegotiation, true)
      assert.equal(unmarked.renegotiation, undefined, 'the marker really is gone from the wire')
      // What the fallback keys off: the re-offer reuses the session id of the
      // offer bob already applied (RFC 3264), so bob can tell without being told.
      assert.equal(webrtc.sdpSessionId(unmarked.sdp), webrtc.sdpSessionId(original.sdp))

      const answer = await peers.bob.handleOffer(unmarked)
      await peers.alice.handleAnswer(answer)

      assert.equal(peers.alice.isOpen, true)
      assert.equal(peers.bob.isOpen, true)
      peers.alice.send({ unmarked: true })
      await waitFor(() => received.length === 1, 10_000, 'traffic after an unmarked renegotiation')
      assert.deepEqual(received, [{ unmarked: true }])
    } finally {
      peers.alice.close(); peers.bob.close()
    }
  })

  // NOT here, deliberately: the other branch of handleOffer() -- a *fresh*
  // offer arriving on a live connection, which supersedes and releases the
  // old RTCPeerConnection. It works against real peers (verified by hand: the
  // restarted peer's offer carries a new session id, bob answers it on a new
  // connection, and the rebuilt channel carries real bytes), but the peer
  // whose connection was superseded learns of it through its DataChannel's
  // `onclose`, and on `main` that path sets the state to 'closed' without
  // releasing the RTCPeerConnection -- so a later close() returns early and
  // the connection is leaked. With a native stack a leaked connection keeps
  // the process alive, and this file would never exit.
  //
  // PR #14 fixes exactly that in close(). Running this file with PR #14's
  // close() applied locally, the superseding test passes and the process
  // exits 0 in 291ms. It belongs in the suite once #14 lands; until then the
  // supersede path is pinned at mock level in webrtc.test.mjs
  // ('releases the superseded peer connection without reporting a close').
})

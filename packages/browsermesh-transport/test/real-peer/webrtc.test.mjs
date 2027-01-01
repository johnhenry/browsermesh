// Two real RTCPeerConnections, one Node process, no server.
//
// Every other WebRTC test in this repo runs against MockRTCPeerConnection,
// whose createOffer() returns the literal string 'mock-offer-sdp'. No ICE is
// gathered, no DTLS handshake happens, no packet moves. That is fine for
// proving the state machine, and it is why 4,506 passing tests did not notice
// that connectViaToken() closed its signaling channel before a single SDP
// message crossed it (issue #4).
//
// This file is the counterweight: real SDP, real ICE, real DTLS, real SCTP,
// real bytes over a real DataChannel -- driven through this package's own
// WebRTCPeerConnection, so the code under test is ours rather than the
// library's. The signaling "server" is two lines in pair() below: offer,
// answer and ICE candidates are handed across by direct function call.
//
// `iceServers: []` throughout. Host candidates only means loopback only,
// which means no STUN, no TURN, no NAT, no network dependency and no third
// party -- as hermetic as the mocked tests, just not fictional.
//
// Requires the optional devDependency `node-datachannel` (a native binding to
// libdatachannel, ~9 MB installed). When it is absent these tests skip rather
// than fail, so `npm test` still works on a bare checkout.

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
  // Make the skip visible in the run output rather than silently absent.
  describe('WebRTC against real peers', () => {
    it('skipped: optional devDependency `node-datachannel` is not installed', () => {})
  })
}

const describeIfReal = ndc ? describe : describe.skip

/** Poll until `fn()` is truthy, or throw after `timeoutMs`. */
async function waitFor(fn, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fn()) return
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${what}`)
}

describeIfReal('WebRTC against real peers', () => {
  let webrtc

  before(async () => {
    // webrtc.mjs reads RTCPeerConnection off the global at call time, so the
    // globals must be in place before anything constructs a connection. The
    // package's _setup-globals.mjs does not define them at all, which is why
    // supportsWebRTC() is false everywhere else in this suite.
    Object.assign(globalThis, {
      RTCPeerConnection: watched(ndc.RTCPeerConnection),
      RTCIceCandidate: ndc.RTCIceCandidate,
      RTCSessionDescription: ndc.RTCSessionDescription,
    })
    webrtc = await import('../../src/webrtc.mjs')
  })

  after(() => {
    // libdatachannel holds a worker pool that would keep the process alive.
    try { ndcMain.cleanup() } catch { /* nothing to clean up */ }
  })

  /**
   * Build two WebRTCPeerConnections wired to each other by direct function
   * call. This is the whole "signaling server": no socket, no rendezvous.
   */
  function pair(opts = {}) {
    const alice = new webrtc.WebRTCPeerConnection({
      localPodId: 'pod-alice', remotePodId: 'pod-bob', iceServers: [], ...opts,
    })
    const bob = new webrtc.WebRTCPeerConnection({
      localPodId: 'pod-bob', remotePodId: 'pod-alice', iceServers: [], ...opts,
    })
    const relayed = { toBob: 0, toAlice: 0 }
    alice.onIceCandidate((c) => { relayed.toBob += 1; bob.addIceCandidate(c) })
    bob.onIceCandidate((c) => { relayed.toAlice += 1; alice.addIceCandidate(c) })
    return { alice, bob, relayed }
  }

  /** Run the offer/answer exchange and wait for both DataChannels to open. */
  async function connect({ alice, bob }) {
    /*
     * No retry here; `patient()` starts a whole test over in one known case.
     * There was a retry here until node-datachannel 0.33.4, which is the
     * first release whose prebuilt binary is built against libdatachannel
     * v0.24.5 — the release carrying #1584, the unsynchronised BIO write that
     * made roughly 1 handshake in 130 report a fatal I/O error that never
     * happened. browsermesh#26 and CLAUDE.md carry the measurement.
     *
     * The deadline stays generous rather than tight: a success takes about
     * 700ms, so 15s fails nothing that is merely slow, and a real failure is
     * terminal (`connectionState` goes to `failed`) rather than slow.
     */
    const offer = await alice.createOffer()
    const answer = await bob.handleOffer(offer)
    await alice.handleAnswer(answer)
    await waitFor(() => alice.isOpen && bob.isOpen, 15_000, 'both data channels to open')
    return { offer, answer }
  }

  it('supportsWebRTC() is true once a real RTCPeerConnection is present', () => {
    assert.equal(webrtc.supportsWebRTC(), true)
  })

  it('exchanges a real offer and answer and opens a real DataChannel', async () => {
    const peers = pair()
    try {
      const { offer, answer } = await connect(peers)

      // A real offer, not 'mock-offer-sdp': the SDP has the shape the RFCs
      // give it, and each side minted its own ICE credentials and DTLS
      // fingerprint -- none of which a string literal can fake.
      assert.equal(offer.type, 'offer')
      assert.equal(answer.type, 'answer')
      assert.match(offer.sdp, /^v=0\r?$/m)
      assert.match(offer.sdp, /^m=application /m)   // the DataChannel m-line
      assert.match(offer.sdp, /^a=ice-ufrag:/m)
      assert.match(offer.sdp, /^a=fingerprint:sha-256 /m)
      assert.match(answer.sdp, /^a=fingerprint:sha-256 /m)
      assert.notEqual(
        offer.sdp.match(/^a=ice-ufrag:(.*)$/m)[1],
        answer.sdp.match(/^a=ice-ufrag:(.*)$/m)[1],
        'each peer must generate its own ICE credentials',
      )

      assert.equal(peers.alice.state, 'connected')
      assert.equal(peers.bob.state, 'connected')
      assert.ok(peers.relayed.toBob > 0, 'alice gathered and relayed ICE candidates')
      assert.ok(peers.relayed.toAlice > 0, 'bob gathered and relayed ICE candidates')
    } finally {
      peers.alice.close(); peers.bob.close()
    }
  })

  it('one message each way, and it is not known who answers: an open offer with all its candidates (#506)', async () => {
    const { PodIdentity } = await import('@johnhenry/browsermesh-primitives')
    const [ida, idb] = [await PodIdentity.generate(), await PodIdentity.generate()]
    const alice = new webrtc.WebRTCPeerConnection({ localPodId: ida.podId, openOffer: true, iceServers: [], identity: ida })
    const bob = new webrtc.WebRTCPeerConnection({ localPodId: idb.podId, remotePodId: ida.podId, iceServers: [], identity: idb })
    try {
      const send = (message) => JSON.parse(JSON.stringify(message))
      const offer = send({ description: await alice.createOffer(), ...await alice.gatherCandidates() })
      assert.equal(offer.complete, true)
      assert.ok(offer.candidates.length > 0)
      const description = await bob.handleOffer(offer.description)
      for (const candidate of offer.candidates) bob.addIceCandidate(candidate)
      const answer = send({ from: idb.podId, description, ...await bob.gatherCandidates() })
      await alice.handleAnswer(answer.description, { from: answer.from })
      for (const candidate of answer.candidates) alice.addIceCandidate(candidate)
      await waitFor(() => alice.isOpen && bob.isOpen, 15_000, 'both data channels to open')
      assert.deepEqual([alice.remotePodId, alice.bound, bob.bound], [idb.podId, true, true])
    } finally {
      alice.close(); bob.close()
    }
  })

  it('a peer that starts over while its connection is open is back, with one message each way', async () => {
    const { PodIdentity } = await import('@johnhenry/browsermesh-primitives')
    const [ida, idb] = [await PodIdentity.generate(), await PodIdentity.generate()]
    const start = () => new webrtc.WebRTCPeerConnection({ localPodId: ida.podId, remotePodId: idb.podId, iceServers: [], identity: ida })
    const bob = new webrtc.WebRTCPeerConnection({ localPodId: idb.podId, remotePodId: ida.podId, iceServers: [], identity: idb })
    const link = async (from) => {
      const offer = await from.createOffer()
      const { candidates } = await from.gatherCandidates()
      const answer = await bob.handleOffer(offer)
      for (const candidate of candidates) bob.addIceCandidate(candidate)
      const theirs = await bob.gatherCandidates()
      await from.handleAnswer(answer)
      for (const candidate of theirs.candidates) from.addIceCandidate(candidate)
      return theirs
    }
    const ports = ({ candidates }) => candidates.map((c) => c.candidate.split(' ').slice(4, 6).join(':'))
    const [alice, again] = [start(), start()]
    const inbox = []
    bob.onMessage((message) => inbox.push(message))
    try {
      const first = await link(alice)
      await waitFor(() => alice.isOpen && bob.isOpen, 15_000, 'the first connection to open')
      const second = await link(again)
      assert.ok(ports(second).length > 0)
      assert.deepEqual(ports(second).filter((port) => ports(first).includes(port)), [], 'the candidates are of the second connection')
      await waitFor(() => again.isOpen && !alice.isOpen && bob.isOpen, 15_000, 'the second connection to take over')
      again.send({ after: 'the start' })
      await waitFor(() => inbox.length === 1, 10_000, 'the message to arrive')
      assert.deepEqual([inbox, bob.bound], [[{ after: 'the start' }], true])
    } finally {
      alice.close(); again.close(); bob.close()
    }
  })

  it('an old signed offer that is sent without end does not keep a peer from connecting, and coming back', async () => {
    const { PodIdentity } = await import('@johnhenry/browsermesh-primitives')
    const [ida, idb] = [await PodIdentity.generate(), await PodIdentity.generate()]
    const make = (me, other) => new webrtc.WebRTCPeerConnection({ localPodId: me.podId, remotePodId: other.podId, iceServers: [], identity: me })
    const all = []
    const start = () => { const conn = make(ida, idb); all.push(conn); return conn }
    const link = async (from, bob) => {
      from.onIceCandidate((c) => { try { bob.addIceCandidate(c) } catch { /* no offer yet */ } })
      bob.onIceCandidate((c) => { try { from.addIceCandidate(c) } catch { /* it is for another one */ } })
      const offer = await from.createOffer()
      await from.handleAnswer(await bob.handleOffer(offer))
      return offer
    }
    const before = make(idb, ida)
    all.push(before)
    const first = start()
    const old = await link(first, before)
    await waitFor(() => first.isOpen && before.isOpen, 15_000, 'the first connection')
    first.close(); before.close()

    const bob = make(idb, ida)
    all.push(bob)
    let [on, sent, taken] = [true, 0, 0]
    const attack = (async () => {
      while (on) {
        if (bob.isUsedOffer?.(old) ?? true) await bob.handleOffer(old).then(() => { taken += 1 }, () => {})
        sent += 1
        await new Promise((r) => { setTimeout(r, 5) })
      }
    })()
    try {
      const alice = start()
      await link(alice, bob)
      await waitFor(() => alice.isOpen && bob.isOpen, 10_000, 'a connection')
      const again = start()
      await link(again, bob)
      await waitFor(() => again.isOpen && !alice.isOpen && bob.isOpen, 10_000, 'the next one to take over')
      const inbox = []
      bob.onMessage((message) => inbox.push(message))
      again.send({ after: 'all' })
      await waitFor(() => inbox.length === 1, 10_000, 'the message')
      assert.ok(sent > 10, `sent ${sent}`)
      assert.equal(taken, 0)
    } finally {
      on = false
      await attack
      for (const conn of all) conn.close()
    }
  })

  it('either side can open a named channel, also both the same name at once (#769)', async () => {
    const both = pair()
    const { alice, bob } = both
    try {
      await connect(both)
      const got = { alice: [], bob: [] }
      alice.onMessage((message, channel) => got.alice.push([message, channel]))
      bob.onMessage((message, channel) => got.bob.push([message, channel]))
      const isOpen = (dc) => () => dc.readyState === 'open'
      await waitFor(isOpen(alice.openChannel('from-alice')), 10_000, "alice's channel")
      await waitFor(isOpen(bob.openChannel('from-bob')), 10_000, "bob's channel")
      alice.send({ n: 1 }, { channel: 'from-alice' })
      bob.send({ n: 2 }, { channel: 'from-bob' })
      await waitFor(() => got.alice.length === 1 && got.bob.length === 1, 10_000, 'a message on each')
      assert.deepEqual(got, { alice: [[{ n: 2 }, 'from-bob']], bob: [[{ n: 1 }, 'from-alice']] })
      // And back on the channel that the other side has opened.
      alice.send({ n: 3 }, { channel: 'from-bob' })
      await waitFor(() => got.bob.length === 2, 10_000, 'the way back')

      const [a, b] = [alice.openChannel('same'), bob.openChannel('same')]
      await waitFor(() => isOpen(a)() && isOpen(b)(), 10_000, 'both channels')
      await new Promise((resolve) => { setTimeout(resolve, 200) })
      alice.send({ n: 4 }, { channel: 'same' })
      bob.send({ n: 5 }, { channel: 'same' })
      await waitFor(() => got.alice.length === 2 && got.bob.length === 3, 10_000, 'a message each way')
      assert.deepEqual([got.alice[1], got.bob[2]], [[{ n: 5 }, 'same'], [{ n: 4 }, 'same']])
      assert.deepEqual([alice.isOpen, bob.isOpen], [true, true])
    } finally { alice.close(); bob.close() }
  })

  it('a named channel that the other side has closed can be opened again, by either side', async () => {
    const both = pair()
    const { alice, bob } = both
    try {
      await connect(both)
      const got = []
      alice.onMessage((message) => got.push(message))
      bob.onMessage((message) => got.push(message))
      const has = (conn) => () => conn.channels.includes('again')
      let n = 0
      for (const [opens, closes] of [[alice, bob], [bob, alice], [alice, alice]]) {
        const channel = opens.openChannel('again')
        const other = opens === alice ? bob : alice
        await waitFor(() => channel.readyState === 'open' && has(other)(), 10_000, 'the channel')
        n += 1
        opens.send({ n }, { channel: 'again' })
        await waitFor(() => got.at(-1)?.n === n, 10_000, `message ${n}`)
        assert.equal(closes.closeChannel('again'), true)
        await waitFor(() => !has(alice)() && !has(bob)(), 10_000, 'closed on both sides')
      }
    } finally { alice.close(); bob.close() }
  })

  for (const binding of [true, false]) {
    it(`many offers of a stranger who does not hang up do not leave connections behind, ${binding ? 'with' : 'without'} binding`, async () => {
      const { PodIdentity } = await import('@johnhenry/browsermesh-primitives')
      const [ida, idb] = [await PodIdentity.generate(), await PodIdentity.generate()]
      const Real = globalThis.RTCPeerConnection
      const made = [] // for bob
      const isOver = (pc) => ['disconnected', 'failed', 'closed'].includes(pc?.connectionState)
      const cutOff = new Set() // those that bob closed while the connection was not over by itself, seen from either side
      let last = null // the stranger of the last offer
      const Counted = class extends Real {
        constructor(...args) { super(...args); made.push(this) }
        close() {
          if (!isOver(this) && !isOver(last)) cutOff.add(this)
          super.close()
        }
      }
      const make = (me, other) => new webrtc.WebRTCPeerConnection({ localPodId: me.podId, remotePodId: other.podId, iceServers: [], ...(binding ? { identity: me } : {}) })
      const [alice, bob] = [make(ida, idb), make(idb, ida)]
      const plain = ({ type, sdp }) => ({ type, sdp }) // as of a peer that does not sign
      const there = () => made.filter((pc) => pc.connectionState !== 'closed').length
      const strangers = []
      /** Nothing here listens for the end of the connection. */
      const stranger = async () => {
        const pc = new Real({ iceServers: [] })
        strangers.push(pc)
        const channel = pc.createDataChannel('mesh')
        const candidates = []
        pc.onicecandidate = ({ candidate }) => { if (candidate) candidates.push(candidate) }
        await pc.setLocalDescription(await pc.createOffer())
        await waitFor(() => pc.iceGatheringState === 'complete', 10_000, 'the candidates')
        return { pc, channel, candidates, offer: plain(pc.localDescription) }
      }
      const got = []
      bob.onMessage((message) => got.push(message))
      try {
        const offer = plain(await alice.createOffer())
        const { candidates } = await alice.gatherCandidates()
        globalThis.RTCPeerConnection = Counted // from here on only bob makes connections with it
        const answer = plain(await bob.handleOffer(offer))
        for (const candidate of candidates) bob.addIceCandidate(candidate)
        const theirs = await bob.gatherCandidates()
        await alice.handleAnswer(answer)
        for (const candidate of theirs.candidates) alice.addIceCandidate(candidate)
        await waitFor(() => alice.isOpen && bob.isOpen, 15_000, 'the connection to open')

        let most = 0
        let again = 0
        for (let i = 0; i < 20 + again; i += 1) {
          const x = await stranger()
          last = x.pc
          const answered = plain(await bob.handleOffer(x.offer))
          for (const candidate of x.candidates) bob.addIceCandidate(candidate)
          const mine = await bob.gatherCandidates()
          try {
            await x.pc.setRemoteDescription(answered)
            for (const candidate of mine.candidates) await x.pc.addIceCandidate(candidate)
          } catch (err) {
            await waitFor(() => isOver(x.pc), 1000, 'the end of the connection that failed').catch(() => { throw err })
          }
          await waitFor(() => x.channel.readyState === 'open' || isOver(x.pc), 15_000, 'the stranger to connect')
          most = Math.max(most, there())
          // With node-datachannel 0.33.7 a new connection rarely closes by itself right after the answer (#570). Then there is one
          // more round. It is not that if bob has closed it. TAKE THIS OUT together with `_patience.mjs`.
          assert.equal(cutOff.has(made.at(-1)), false, 'bob closed the connection of the last offer')
          if (x.channel.readyState !== 'open' || isOver(x.pc)) {
            again += 1
            console.error(`#570: the connection of offer ${i + 1} closed by itself; there is one more round`)
          }
          assert.ok(again <= 1, `${again} connections closed by themselves`)
        }
        assert.equal(made.length, 21 + again)
        assert.ok(most <= 2, `${most} connections at once`)

        // All at once.
        const more = await Promise.all(Array.from({ length: 10 }, stranger))
        await Promise.allSettled(more.map((x) => bob.handleOffer(x.offer)))
        assert.ok(there() <= 2, `${there()} connections after ten offers at once`)

        assert.deepEqual([alice.isOpen, bob.isOpen], [true, true])
        alice.send({ still: 'here' })
        await waitFor(() => got.length === 1, 10_000, 'a message of the peer')
        assert.deepEqual(got, [{ still: 'here' }])
      } finally {
        globalThis.RTCPeerConnection = Real
        alice.close(); bob.close()
        for (const pc of strangers) pc.close()
      }
    })
  }

  it('what a peer sends without a pause while the other one dials again arrives, each message once', async () => {
    const { PodIdentity } = await import('@johnhenry/browsermesh-primitives')
    const [ida, idb] = [await PodIdentity.generate(), await PodIdentity.generate()]
    const make = (me, other) => new webrtc.WebRTCPeerConnection({ localPodId: me.podId, remotePodId: other.podId, iceServers: [], identity: me })
    const [alice, bob] = [make(ida, idb), make(idb, ida)]
    alice.onIceCandidate((c) => { bob.addIceCandidate(c) })
    bob.onIceCandidate((c) => { alice.addIceCandidate(c) })
    const dial = async () => alice.handleAnswer(await bob.handleOffer(await alice.createOffer()))
    const [got, sent] = [[], []]
    const text = 'x'.repeat(20_000)
    alice.onMessage(({ n }) => got.push(n))
    let replaced = 0
    bob.onReplaced(() => { replaced += 1 })
    let timer
    try {
      await dial()
      await waitFor(() => alice.isOpen && bob.isOpen, 15_000, 'the first connection to open')
      let n = 0
      timer = setInterval(() => {
        try { bob.send({ n, text }) } catch { return } // refused: whoever sends knows
        sent.push(n++)
      }, 1)
      for (let round = 1; round <= 3; round += 1) {
        await dial()
        await waitFor(() => alice.isOpen && replaced === round, 15_000, 'the new connection to take over')
        const before = sent.length
        await waitFor(() => sent.length > before + 20, 10_000, 'more to be sent')
      }
      clearInterval(timer)
      await waitFor(() => got.length >= sent.length, 10_000, `${sent.length} messages`).catch(() => {})
      const missing = sent.filter((m) => !got.includes(m))
      assert.deepEqual([missing, got.length], [[], sent.length])
    } finally {
      clearInterval(timer)
      alice.close(); bob.close()
    }
  })

  it('a third dial, while the proof of the peer on the second connection is still to come: the connection does not end (#772)', async () => {
    const { PodIdentity } = await import('@johnhenry/browsermesh-primitives')
    const [ida, idb] = [await PodIdentity.generate(), await PodIdentity.generate()]
    // The proof of bob on the second connection is signed late: every signature after his answer to it.
    let late = null
    const slowly = { get podId() { return idb.podId }, rawPublicKey: () => idb.rawPublicKey(), sign: async (bytes) => { await late; return idb.sign(bytes) } }
    const make = (me, other, identity) => new webrtc.WebRTCPeerConnection({ localPodId: me.podId, remotePodId: other.podId, iceServers: [], identity })
    const [alice, bob] = [make(ida, idb, ida), make(idb, ida, slowly)]
    alice.onIceCandidate((c) => { try { bob.addIceCandidate(c) } catch { /* no offer yet */ } })
    bob.onIceCandidate((c) => { alice.addIceCandidate(c) })
    let [replaced, closes, sign] = [0, 0, () => {}]
    bob.onReplaced(() => { replaced += 1 })
    for (const conn of [alice, bob]) conn.onClose(() => { closes += 1 })
    const got = []
    bob.onMessage((m) => got.push(m))
    try {
      await alice.handleAnswer(await bob.handleOffer(await alice.createOffer()))
      await waitFor(() => alice.isOpen && bob.isOpen, 15_000, 'the first connection to open')
      const answer = await bob.handleOffer(await alice.createOffer())
      late = new Promise((resolve) => { sign = resolve })
      await alice.handleAnswer(answer)
      await waitFor(() => replaced === 1, 15_000, 'bob to go over to the second')
      assert.equal(alice.isOpen, false)
      const offer = await alice.createOffer()
      await new Promise((resolve) => setTimeout(resolve, 300)) // the offer takes longer than a close
      assert.deepEqual([bob.isOpen, closes], [true, 0])
      sign()
      late = null
      await alice.handleAnswer(await bob.handleOffer(offer))
      await waitFor(() => alice.isOpen && bob.isOpen && replaced === 2, 15_000, 'the third to be in use')
      alice.send({ on: 'the third' })
      await waitFor(() => got.length === 1, 10_000, 'the message')
      assert.deepEqual([got, closes], [[{ on: 'the third' }], 0])
    } finally {
      sign()
      alice.close(); bob.close()
    }
  })

  it('of more channels than the peer may open, the last are closed and the rest carries on (#781)', async () => {
    const both = pair({ maxPeerChannels: 5 })
    const { alice, bob } = both
    try {
      await connect(both)
      const got = []
      bob.onMessage((message, channel) => got.push([message, channel]))
      const channels = Array.from({ length: 8 }, (_, i) => alice.openChannel(`n${i}`))
      await waitFor(() => channels.filter((dc) => dc.readyState === 'open').length === 5 && channels.filter((dc) => dc.readyState === 'closed').length === 3, 10_000, 'five open and three closed')
      const open = alice.channels.filter((name) => name.startsWith('n'))
      assert.equal(open.length, 5)
      for (const channel of ['control', ...open]) alice.send(channel, { channel })
      await waitFor(() => got.length === 6, 10_000, 'a message on each')
      assert.deepEqual([alice.isOpen, bob.isOpen], [true, true])
      alice.closeChannel(open[0])
      await waitFor(() => bob.channels.filter((name) => name.startsWith('n')).length === 4, 10_000, 'one is closed')
      const next = alice.openChannel('next')
      await waitFor(() => next.readyState === 'open' && bob.channels.includes('next'), 10_000, 'another one in its place')
    } finally { alice.close(); bob.close() }
  })

  it('moves real bytes in both directions and counts them', async () => {
    const peers = pair()
    try {
      await connect(peers)

      const atBob = []
      const atAlice = []
      peers.bob.onMessage((m) => atBob.push(m))
      peers.alice.onMessage((m) => atAlice.push(m))

      peers.alice.send({ hello: 'bob' })
      peers.bob.send('plain string')

      await waitFor(() => atBob.length === 1 && atAlice.length === 1, 10_000, 'both messages to arrive')

      // send() JSON-serializes objects; the receive path parses JSON back.
      assert.deepEqual(atBob[0], { hello: 'bob' })
      assert.equal(atAlice[0], 'plain string')

      // Byte counters reflect what actually crossed the wire.
      const sent = JSON.stringify({ hello: 'bob' })
      assert.equal(peers.alice.stats.messagesOut, 1)
      assert.equal(peers.alice.stats.bytesSent, sent.length)
      assert.equal(peers.bob.stats.messagesIn, 1)
      assert.equal(peers.bob.stats.bytesReceived, sent.length)
    } finally {
      peers.alice.close(); peers.bob.close()
    }
  })

  it('a malformed remote ICE candidate is rejected without killing the process', async () => {
    // The regression this pins: addIceCandidate() used to call the underlying
    // async addIceCandidate() and discard the promise. libdatachannel rejects
    // a candidate it cannot parse, and an unhandled rejection terminates a
    // Node process by default -- so one peer sending junk down the signaling
    // channel took the process down. A malformed candidate is exactly what an
    // untrusted signaling channel delivers.
    const peers = pair()
    try {
      /*
       * Hand-rolls the exchange instead of calling connect(), because the
       * malformed candidate has to arrive between handleOffer() and
       * handleAnswer(). That made it the one test in this file exposed to the
       * upstream DTLS flake while every other test rode connect()'s retry —
       * not a weaker test than the others, the only honest one about a bug
       * they were all hiding. Both retries are gone as of 0.33.4.
       */
      const offer = await peers.alice.createOffer()
      const answer = await peers.bob.handleOffer(offer)

      const accepted = await peers.bob.addIceCandidate({
        candidate: 'candidate:GARBAGE not a real candidate',
        sdpMid: '0',
        sdpMLineIndex: 0,
      })
      assert.equal(accepted, false, 'a malformed candidate is reported as rejected')

      // Give any stray rejection a turn of the loop to become fatal, then
      // show the connection still completes despite it.
      await new Promise((r) => setTimeout(r, 250))
      await peers.alice.handleAnswer(answer)
      await waitFor(
        () => peers.alice.isOpen && peers.bob.isOpen,
        15_000,
        'connection after a bad candidate',
      )
    } finally {
      peers.alice.close(); peers.bob.close()
    }
  })

  it('reports a connection the stack gave up on, instead of waiting forever', async () => {
    /*
     * A DETERMINISTIC handshake failure, which the flaky one (#26) is not.
     *
     * Flipping one hex pair of the DTLS fingerprint in the answer produces an
     * answer that cannot verify -- what a corrupted or hostile one looks like.
     * ICE still succeeds; DTLS then cannot, and libdatachannel closes both
     * peer connections about 50ms in.
     *
     * Before this was handled, that was completely silent. `onconnectionstatechange`
     * acted on `failed` and `disconnected` and let `closed` fall through, so
     * twelve seconds later `state` was still `connecting`, no error had fired,
     * and no close callback had run:
     *
     *     t=   0ms  pc0[ice=checking conn=connecting]
     *     t=  52ms  pc0[ice=closed   conn=closed]
     *     t=12013ms  state=connecting  error=none
     *
     * A caller waiting on `isOpen` waited forever, and WebRTCMeshManager --
     * which reconnects on `onError` -- never heard anything to reconnect from.
     * The DataChannel's close path cannot cover it: the channel never opened,
     * so `dc.onclose` never fires.
     *
     * This is a real-peer test because a mock cannot fail a certificate
     * check. That is the whole point: the mock suite passed throughout.
     */
    const peers = pair()
    try {
      const errors = []
      peers.alice.onError((error) => errors.push(error.message))

      const offer = await peers.alice.createOffer()
      const answer = await peers.bob.handleOffer(offer)

      const corrupted = answer.sdp.replace(
        /^(a=fingerprint:sha-256 )([0-9A-Fa-f:]+)$/m,
        (_, head, fingerprint) => {
          const bytes = fingerprint.split(':')
          bytes[0] = bytes[0] === 'AA' ? 'BB' : 'AA'
          return head + bytes.join(':')
        },
      )
      assert.notEqual(corrupted, answer.sdp, 'the fingerprint was actually corrupted')

      await peers.alice.handleAnswer({ ...answer, sdp: corrupted })

      // Promptly, not eventually. The stack gives up in about 50ms; the
      // generous deadline here is about tolerating a slow machine, not about
      // waiting for something slow to happen.
      //
      // Wait for a TERMINAL state, and accept either one, because which one
      // arrives is a property of the stack rather than of this code:
      //
      //   - a browser reports `failed` and never `closed` (measured against
      //     native WebRTC: failed at ~51ms, still failed 20s later). Per spec
      //     connectionState `closed` means the LOCAL object was closed, so a
      //     remote DTLS failure cannot produce it.
      //   - libdatachannel usually sends `closed` as well, which is why this
      //     test used to pass while asserting `closed` -- and flaked at ~9%
      //     on the runs where it behaved like a browser.
      //
      // What must hold on every stack is that the connection stops claiming
      // to be connecting and `isOpen` goes false.
      await waitFor(
        () => peers.alice.state === 'failed' || peers.alice.state === 'closed',
        8_000,
        'the connection to reach a terminal state',
      )

      assert.notEqual(peers.alice.state, 'connecting', 'a dead connection does not stay "connecting"')
      assert.equal(peers.alice.isOpen, false)
      assert.ok(errors.length > 0, 'and the caller is told, rather than left waiting on isOpen')
    } finally {
      peers.alice.close(); peers.bob.close()
    }
  })

  it('addIceCandidate still throws synchronously before there is a connection', () => {
    const conn = new webrtc.WebRTCPeerConnection({
      localPodId: 'a', remotePodId: 'b', iceServers: [],
    })
    assert.throws(() => conn.addIceCandidate({ candidate: '' }), /No peer connection/)
    conn.close()
  })

  it('close() on one side is observed by the other, and releases both peer connections', async () => {
    // The regression this pins: close() returned early when the state was
    // already 'closed', and the DataChannel's onclose set exactly that state
    // without releasing anything. So a connection torn down by the *remote*
    // peer -- the ordinary case -- leaked its RTCPeerConnection, and no later
    // close() could reclaim it. Mocks cannot show this: nothing is held.
    // With a real stack the leaked connection keeps native threads alive and
    // this test file would never exit.
    const peers = pair()
    let bobSawClose = false
    try {
      await connect(peers)
      peers.bob.onClose(() => { bobSawClose = true })

      peers.alice.close()
      await waitFor(() => bobSawClose, 15_000, 'bob to observe the close')
      assert.equal(peers.bob.isOpen, false)
      assert.equal(peers.bob.state, 'closed')

      // 'no peer connection' is how this class reports a released #pc; any
      // other outcome means the underlying connection is still held.
      await assert.rejects(peers.bob.getConnectionStats(), /no peer connection/, 'the remote-initiated close must release our own RTCPeerConnection')
      await assert.rejects(peers.alice.getConnectionStats(), /no peer connection/)
      // One that was on its way is ignored.
      assert.equal(await peers.bob.addIceCandidate({ candidate: '' }), false)
    } finally {
      peers.alice.close(); peers.bob.close()
    }
  })

  it('identity binding over real DTLS: bound, and a binding that exposes no usable certificate is reported unavailable, not mismatched', async () => {
    const { PodIdentity } = await import('@johnhenry/browsermesh-primitives')
    const ia = await PodIdentity.generate()
    const ib = await PodIdentity.generate()
    const alice = new webrtc.WebRTCPeerConnection({ localPodId: ia.podId, remotePodId: ib.podId, iceServers: [], identity: ia })
    const bob = new webrtc.WebRTCPeerConnection({ localPodId: ib.podId, remotePodId: ia.podId, iceServers: [], identity: ib })
    alice.onIceCandidate((c) => bob.addIceCandidate(c))
    bob.onIceCandidate((c) => alice.addIceCandidate(c))
    try {
      await alice.handleAnswer(await bob.handleOffer(await alice.createOffer()))
      await waitFor(() => alice.bound && bob.bound, 15_000, 'both sides to verify the other')
      // node-datachannel's getRemoteCertificates() returns an empty buffer and its getStats() has no
      // certificate entry, so nothing can be compared here; it must say so, not close the connection.
      assert.equal(alice.certificateCheck, 'unavailable')
      assert.equal(bob.certificateCheck, 'unavailable')
      assert.equal(alice.bindingFailure, null)
    } finally {
      alice.close(); bob.close()
    }
  })

  it('close() is idempotent and fires its close callbacks exactly once', async () => {
    const peers = pair()
    try {
      await connect(peers)
      let fired = 0
      peers.alice.onClose(() => { fired += 1 })
      peers.alice.close()
      peers.alice.close()
      peers.alice.close()
      assert.equal(fired, 1)
      assert.equal(peers.alice.state, 'closed')
    } finally {
      peers.alice.close(); peers.bob.close()
    }
  })
})

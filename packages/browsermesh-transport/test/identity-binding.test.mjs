// Run with: node --import ./test/_setup-globals.mjs --test test/identity-binding.test.mjs
//
// Real RTCPeerConnection is NOT used here: `FakePC` is an in-memory duplex that
// negotiates with SDP strings and carries data channel messages between two
// WebRTCPeerConnection objects. The pure functions are tested over fixed
// vectors; the connection tests drive the same code path a real connection
// uses (createOffer/handleOffer/handleAnswer, the control data channel).
// A real-browser run of this path has not been made (see issue #270).
import { describe, it, mock } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { PodIdentity } from '@johnhenry/browsermesh-primitives'

// ---------------------------------------------------------------------------
// In-memory RTCPeerConnection duplex
// ---------------------------------------------------------------------------

let fpSeq = 0
let offerSeq = 0
const offerers = new Map()

class FakeDC {
  readyState = 'connecting'
  onopen = null
  onmessage = null
  onclose = null
  onerror = null
  peer = null
  constructor(label) { this.label = label }
  send(data) {
    if (this.readyState !== 'open') throw new Error('not open')
    const p = this.peer
    queueMicrotask(() => { if (p.readyState === 'open') p.onmessage?.({ data }) })
  }
  close() {
    if (this.readyState === 'closed') return
    this.readyState = 'closed'
    this.onclose?.()
    const p = this.peer
    if (p && p.readyState !== 'closed') queueMicrotask(() => p.close())
  }
}

function sdpFor(fingerprint) {
  return [
    'v=0', 'o=- 1 2 IN IP4 127.0.0.1', 's=-', 't=0 0',
    'a=group:BUNDLE 0', 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    ...(FakePC.noFingerprint ? [] : [`a=fingerprint:${fingerprint}`]), 'a=setup:actpass', 'a=mid:0', '',
  ].join('\r\n')
}

class FakePC {
  channels = []
  ondatachannel = null
  onicecandidate = null
  onconnectionstatechange = null
  connectionState = 'new'
  constructor() {
    fpSeq++
    // A certificate (a few bytes standing in for the DER) and the fingerprint of it, as an SDP names it.
    this.cert = new Uint8Array(40).fill(fpSeq)
    const hex = createHash('sha256').update(this.cert).digest('hex').toUpperCase()
    this.fingerprint = `sha-256 ${hex.match(/../g).join(':')}`
    // A promise the stats wait for (set by a test for the one connection it wants kept busy checking the certificate).
    this.gate = FakePC.gateNext ?? null
  }
  // What the browser exposes about the certificate the connection really uses: FakePC.exposure is
  // 'none' (nothing, like a browser without it), 'dtls' (RTCDtlsTransport.getRemoteCertificates),
  // 'stats' (a certificate entry in getStats) or 'wrong' (a certificate that is not the peer's).
  get sctp() {
    if (FakePC.exposure !== 'dtls' && FakePC.exposure !== 'wrong') return null
    return { transport: { getRemoteCertificates: () => [FakePC.exposure === 'wrong' ? new Uint8Array(40).fill(250) : this.peerPc.cert] } }
  }

  createDataChannel(label) {
    const dc = new FakeDC(label)
    this.channels.push(dc)
    return dc
  }
  // The offer names its own offerer (a field that survives a signalling server rewriting `sdp`), so an answerer
  // pairs with the connection that made THE offer it was given, not with whichever one made an offer last
  // (a global would pair it with a stale connection left over from an earlier test).
  // (It travels as an SDP line, since the connection rebuilds the description it applies; a server that swaps
  // the fingerprint line leaves it alone.)
  async createOffer() {
    const id = ++offerSeq
    offerers.set(id, this)
    return { type: 'offer', sdp: `${sdpFor(this.fingerprint)}a=x-fake-offerer:${id}\r\n` }
  }
  async createAnswer() { return { type: 'answer', sdp: sdpFor(this.fingerprint) } }
  async setLocalDescription() {}
  async setRemoteDescription(desc) {
    FakePC.applied++
    if (desc.type === 'offer') {
      const offerer = offerers.get(Number(/a=x-fake-offerer:(\d+)/.exec(desc.sdp)?.[1]))
      if (this.offerer === offerer || this.peerPc === offerer) return // a renegotiation between the two: the channels stay
      this.offerer = offerer
      this.peerPc = offerer
      offerer.peerPc = this
      for (const oc of offerer.channels) {
        const mine = new FakeDC(oc.label)
        mine.peer = oc
        oc.peer = mine
        this.channels.push(mine)
        this.ondatachannel?.({ channel: mine })
      }
    } else if (this.channels.some((c) => c.readyState === 'connecting')) {
      queueMicrotask(() => {
        for (const c of this.channels) {
          c.readyState = 'open'
          c.peer.readyState = 'open'
        }
        for (const c of this.channels) { c.onopen?.(); c.peer.onopen?.() }
      })
    }
  }
  addIceCandidate() { FakePC.candidatesAdded++ }
  async getStats() {
    if (FakePC.exposure !== 'stats') return new Map()
    if (this.gate) await this.gate
    const hex = createHash('sha256').update(this.peerPc.cert).digest('hex').toUpperCase()
    return new Map([
      ['T', { type: 'transport', remoteCertificateId: 'C' }],
      ['C', { type: 'certificate', fingerprintAlgorithm: 'sha-256', fingerprint: hex.match(/../g).join(':') }],
    ])
  }
  close() { this.closed = true }
  get remoteDescription() { return null }
}
FakePC.applied = 0 // descriptions applied (setRemoteDescription calls), across all instances
FakePC.exposure = 'none'
FakePC.candidatesAdded = 0 // ICE candidates handed to a (fake) RTCPeerConnection
globalThis.RTCPeerConnection = FakePC

const {
  WebRTCPeerConnection,
} = await import('../src/webrtc.mjs')
const {
  extractDtlsFingerprints, bindingTranscript, createBindingProof, verifyBindingProof, BINDING_DOMAIN,
  DESCRIPTION_DOMAIN, descriptionTranscript, signDescription, verifyDescription,
  remoteCertificateFingerprints, certificateMatches,
} = await import('../src/identity-binding.mjs')

const dec = new TextDecoder()

// ---------------------------------------------------------------------------
// Pure functions over fixed vectors
// ---------------------------------------------------------------------------

const JWK = { kty: 'OKP', crv: 'Ed25519', d: 'nWGxne_9WmC6hEr0kuwsxERJxWl7MmkZcDusAxyuf2A', x: '11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo' }
const POD_A = 'If4x36FUomFia_hUBG_SJxt77UtqvkWqWId-9H-XIbk' // hash of JWK.x
const T = {
  offererPodId: POD_A,
  answererPodId: 'pod-answerer',
  offerFingerprints: ['sha-256 aa:bb'],
  answerFingerprints: ['sha-256 cc:dd'],
  signer: 'offerer',
}
const PROOF = {
  type: 'mesh:bind', v: 1, podId: POD_A, role: 'offerer', pk: JWK.x,
  sig: 'VzSRPF9KAibj9rmlE1MxF4hlqA_S7POaw69mfsRR11d8aa4sQzS_Ep1L5VpuOPLqsFj9i1s3p59Se39fFe1vBA',
}
const VERIFY = {
  expectedPodId: POD_A,
  peerRole: 'offerer',
  offererPodId: POD_A,
  answererPodId: 'pod-answerer',
  offerFingerprints: ['sha-256 aa:bb'],
  answerFingerprints: ['sha-256 cc:dd'],
}

describe('identity binding: pure functions', () => {
  it('extractDtlsFingerprints normalises, sorts and de-duplicates', () => {
    const sdp = [
      'v=0', 'a=fingerprint:SHA-256 AB:CD:EF', 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
      'a=fingerprint:sha-256 ab:cd:ef', 'a=fingerprint:sha-1 01:02', '',
    ].join('\r\n')
    assert.deepEqual(extractDtlsFingerprints(sdp), ['sha-1 01:02', 'sha-256 ab:cd:ef'])
    assert.deepEqual(extractDtlsFingerprints('v=0\na=fingerprint:sha-256 zz\n'), [])
    assert.deepEqual(extractDtlsFingerprints('no fingerprint here'), [])
    assert.deepEqual(extractDtlsFingerprints(undefined), [])
    // One line that cannot be read, and the description names nothing: another reader may make something of it.
    assert.deepEqual(extractDtlsFingerprints('a=fingerprint:sha-256 ab:cd\r\na=fingerprint:sha-256  ab-cd x\r\n'), [])
    assert.deepEqual(extractDtlsFingerprints('a=fingerprint:sha-256 ab:cd\r\n a = Fingerprint:sha-256 ef:01\r\n'), [])
    // Every line end counts as one.
    assert.deepEqual(extractDtlsFingerprints('a=fingerprint:sha-256 ab:cd\ra=fingerprint:sha-256 ef:01\nv=0'), ['sha-256 ab:cd', 'sha-256 ef:01'])
  })

  it('fixed vector: transcript bytes', () => {
    assert.equal(BINDING_DOMAIN, 'browsermesh/webrtc-binding/v1\n')
    assert.equal(
      dec.decode(bindingTranscript(T)),
      `browsermesh/webrtc-binding/v1\n{"answerFp":["sha-256 cc:dd"],"answerer":"pod-answerer","offerFp":["sha-256 aa:bb"],"offerer":"${POD_A}","signer":"offerer"}`,
    )
  })

  it('fixed vector: the proof is reproduced and verifies', async () => {
    const id = await PodIdentity.fromJwk(JWK, { extractable: true })
    assert.equal(id.podId, POD_A)
    assert.deepEqual(await createBindingProof(id, T), PROOF)
    assert.deepEqual(await verifyBindingProof(PROOF, VERIFY), { ok: true })
  })

  it('each input of the transcript is bound: changing any one fails verification', async () => {
    const cases = {
      'offer fingerprint': { offerFingerprints: ['sha-256 aa:bc'] },
      'answer fingerprint': { answerFingerprints: ['sha-256 cc:de'] },
      'an extra fingerprint': { answerFingerprints: ['sha-256 cc:dd', 'sha-256 ee:ff'] },
      'answerer pod id': { answererPodId: 'pod-other' },
      'offerer pod id': { offererPodId: 'pod-other', expectedPodId: POD_A },
    }
    for (const [name, change] of Object.entries(cases)) {
      const verdict = await verifyBindingProof(PROOF, { ...VERIFY, ...change })
      assert.deepEqual(verdict, { ok: false, reason: 'bad-signature' }, name)
    }
  })

  it('a proof is refused when the key does not hash to the claimed pod id', async () => {
    assert.deepEqual(await verifyBindingProof(PROOF, { ...VERIFY, expectedPodId: 'pod-somebody-else' }), { ok: false, reason: 'wrong-pod-id' })
    assert.deepEqual(await verifyBindingProof({ ...PROOF, podId: 'pod-somebody-else' }, VERIFY), { ok: false, reason: 'wrong-pod-id' })
    // A valid proof by a different key, presented for POD_A.
    const other = await PodIdentity.generate()
    const forged = await createBindingProof(other, T)
    assert.deepEqual(await verifyBindingProof({ ...forged, podId: POD_A }, VERIFY), { ok: false, reason: 'wrong-pod-id' })
  })

  it('a proof cannot be reflected: the role is part of what was signed', async () => {
    assert.deepEqual(await verifyBindingProof(PROOF, { ...VERIFY, peerRole: 'answerer' }), { ok: false, reason: 'wrong-role' })
    assert.deepEqual(await verifyBindingProof({ ...PROOF, role: 'answerer' }, { ...VERIFY, peerRole: 'answerer' }), { ok: false, reason: 'bad-signature' })
  })

  it('a proof from another connection (other fingerprints) does not verify here', async () => {
    const id = await PodIdentity.fromJwk(JWK, { extractable: true })
    const earlier = await createBindingProof(id, { ...T, offerFingerprints: ['sha-256 11:11'] })
    assert.deepEqual(await verifyBindingProof(earlier, VERIFY), { ok: false, reason: 'bad-signature' })
  })

  it('malformed proofs and missing fingerprints are refused', async () => {
    for (const bad of [null, 5, {}, { ...PROOF, v: 2 }, { ...PROOF, type: 'x' }, { ...PROOF, sig: 'AAAA' }, { ...PROOF, pk: 'AAAA' }]) {
      assert.equal((await verifyBindingProof(bad, VERIFY)).ok, false)
    }
    assert.deepEqual(await verifyBindingProof(PROOF, { ...VERIFY, offerFingerprints: [] }), { ok: false, reason: 'no-fingerprint' })
    assert.throws(() => bindingTranscript({ ...T, answerFingerprints: [] }), TypeError)
    assert.throws(() => bindingTranscript({ ...T, signer: 'both' }), TypeError)
  })
})

// ---------------------------------------------------------------------------
// WebRTCPeerConnection over the in-memory duplex
// ---------------------------------------------------------------------------

async function pair({ aOpts = {}, bOpts = {}, tamperOffer = (o) => o, tamperAnswer = (a) => a, aId, bId } = {}) {
  const ida = aId ?? await PodIdentity.generate()
  const idb = bId ?? await PodIdentity.generate()
  const a = new WebRTCPeerConnection({ localPodId: ida.podId, remotePodId: idb.podId, iceServers: [], identity: ida, ...aOpts })
  const b = new WebRTCPeerConnection({ localPodId: idb.podId, remotePodId: ida.podId, iceServers: [], identity: idb, ...bOpts })
  const events = { a: [], b: [], errA: [], errB: [], msgA: [], msgB: [] }
  a.onError((e) => events.errA.push(e.message)); b.onError((e) => events.errB.push(e.message))
  a.onMessage((m) => events.msgA.push(m)); b.onMessage((m) => events.msgB.push(m))
  const when = (conn, state) => new Promise((resolve) => {
    if (conn.state === state) resolve()
    else conn.onStateChange((s) => { if (s === state) resolve() })
  })
  const offer = await a.createOffer()
  const answer = await b.handleOffer(tamperOffer(offer))
  await a.handleAnswer(tamperAnswer(answer))
  return { a, b, ida, idb, events, when }
}

// A signalling server that swaps a description and also drops the signature that came with it (the signature is
// checked before the description is applied, see "signed session descriptions"; these tests are about the proof
// on the connection that follows).
const dropSignature = (desc) => ({ type: desc.type, sdp: desc.sdp })
const swapFingerprint = (desc) => ({ ...desc, auth: undefined, sdp: desc.sdp.replace(/a=fingerprint:.*/, `a=fingerprint:sha-256 ${Array(32).fill('EE').join(':')}`) })

describe('identity binding: WebRTCPeerConnection', () => {
  it('connects only once both sides have proved their keys, then carries messages', async () => {
    const { a, b, events, when } = await pair()
    assert.equal(a.isOpen, false)
    assert.throws(() => a.send({ early: true }), /not verified/)
    await Promise.all([when(a, 'connected'), when(b, 'connected')])
    assert.equal(a.bound, true)
    assert.equal(b.bound, true)
    a.send({ hello: 'b' })
    b.send({ hello: 'a' })
    await new Promise((r) => setImmediate(r))
    await new Promise((r) => setImmediate(r))
    assert.deepEqual(events.msgB, [{ hello: 'b' }])
    assert.deepEqual(events.msgA, [{ hello: 'a' }])
    assert.deepEqual([events.errA, events.errB], [[], []])
    a.close(); b.close()
  })

  it('a signalling server that swaps the offer is detected by both sides, which close and report', async () => {
    const { a, b, events, when } = await pair({ tamperOffer: swapFingerprint, tamperAnswer: dropSignature })
    await Promise.all([when(a, 'closed'), when(b, 'closed')])
    // Whichever side verifies first reports and closes; the other then sees the channel close.
    assert.match([...events.errA, ...events.errB].join(), /identity binding failed: bad-signature/)
    assert.ok(a.bindingFailure === 'bad-signature' || b.bindingFailure === 'bad-signature')
    assert.equal(a.bound, false)
    assert.equal(b.bound, false)
    assert.deepEqual([events.msgA, events.msgB], [[], []])
  })

  it('a signalling server that swaps the answer is detected too', async () => {
    const { a, b, events, when } = await pair({ tamperOffer: dropSignature, tamperAnswer: swapFingerprint })
    await Promise.all([when(a, 'closed'), when(b, 'closed')])
    assert.equal(a.bound, false)
    assert.equal(b.bound, false)
    assert.match([...events.errA, ...events.errB].join(), /bad-signature/)
  })

  it('a peer whose key is not the pod id claimed for it is refused', async () => {
    const ida = await PodIdentity.generate()
    const idb = await PodIdentity.generate()
    const impostor = await PodIdentity.generate()
    // b believes it is talking to `impostor`'s pod id, but a holds ida's key.
    const a = new WebRTCPeerConnection({ localPodId: ida.podId, remotePodId: idb.podId, iceServers: [], identity: ida })
    const b = new WebRTCPeerConnection({ localPodId: idb.podId, remotePodId: impostor.podId, iceServers: [], identity: idb })
    const errB = []
    // Wait for the report of the failure itself, not for "closed" (which any other path could also reach first).
    const failedB = new Promise((resolve) => b.onError((e) => { errB.push(e.message); resolve() }))
    const closedB = new Promise((resolve) => b.onStateChange((s) => s === 'closed' && resolve()))
    const offer = await a.createOffer()
    // The description layer refuses a description signed by a key that is not the claimed pod before it is applied.
    await assert.rejects(() => b.handleOffer(offer), /wrong-pod-id/)
    // This test is about the proof on the connection: an older-style, unsigned offer reaches it.
    await a.handleAnswer(dropSignature(await b.handleOffer(dropSignature(offer))))
    await failedB
    await closedB
    assert.match(errB.join(), /wrong-pod-id/)
    assert.equal(b.bindingFailure, 'wrong-pod-id')
    a.close()
  })

  it('a peer that sends no proof is closed after the timeout, and its early messages are dropped', async () => {
    mock.timers.enable({ apis: ['setTimeout'] })
    try {
      const idb = await PodIdentity.generate()
      const old = new WebRTCPeerConnection({ localPodId: 'old-peer', remotePodId: idb.podId, iceServers: [] })
      const b = new WebRTCPeerConnection({ localPodId: idb.podId, remotePodId: 'old-peer', iceServers: [], identity: idb, bindingTimeoutMs: 1000 })
      const got = []
      const errB = []
      b.onMessage((m) => got.push(m))
      b.onError((e) => errB.push(e.message))
      const opened = new Promise((resolve) => old.onStateChange((s) => s === 'connected' && resolve()))
      const offer = await old.createOffer()
      await old.handleAnswer(await b.handleOffer(offer))
      await opened
      old.send({ app: 'message before any proof' })
      await new Promise((r) => setImmediate(r))
      await new Promise((r) => setImmediate(r))
      assert.deepEqual(got, [])
      assert.equal(b.droppedUnbound, 1)
      assert.equal(b.state, 'connecting', 'not connected while unverified')
      mock.timers.tick(1000)
      assert.match(errB.join(), /identity binding failed: timeout/)
      assert.equal(b.state, 'closed')
    } finally {
      mock.timers.reset()
    }
  })

  it('what a peer sends right after its proof, while that proof is still being checked, is held and delivered in order once it verified', async () => {
    const ida = await PodIdentity.generate()
    const idb = await PodIdentity.generate()
    let release
    const gate = new Promise((resolve) => { release = resolve })
    FakePC.exposure = 'stats'
    try {
      const a = new WebRTCPeerConnection({ localPodId: ida.podId, remotePodId: idb.podId, iceServers: [], identity: ida })
      const b = new WebRTCPeerConnection({ localPodId: idb.podId, remotePodId: ida.podId, iceServers: [], identity: idb })
      const got = []
      b.onMessage((m) => got.push(m))
      const aUp = new Promise((resolve) => a.onStateChange((s) => s === 'connected' && resolve()))
      const bUp = new Promise((resolve) => b.onStateChange((s) => s === 'connected' && resolve()))
      const offer = await a.createOffer()
      FakePC.gateNext = gate // b's connection is kept busy checking the certificate in use
      const answer = await b.handleOffer(offer)
      FakePC.gateNext = null
      await a.handleAnswer(answer)
      await aUp // a verified b's proof, and is connected; b has a's proof and is not done with it
      a.send({ app: 'one' })
      a.send({ app: 'two' })
      for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r))
      assert.equal(b.bound, false)
      assert.deepEqual(got, [], 'nothing is delivered before the peer is verified')
      release()
      await bUp
      assert.deepEqual(got, [{ app: 'one' }, { app: 'two' }])
      assert.equal(b.droppedUnbound, 0, 'what was held is not counted as dropped')
      a.close(); b.close()
    } finally {
      FakePC.exposure = 'none'
      FakePC.gateNext = null
      release()
    }
  })

  it('requirePeerBinding: false accepts an older peer that sends no proof, unbound', async () => {
    const idb = await PodIdentity.generate()
    const old = new WebRTCPeerConnection({ localPodId: 'old-peer', remotePodId: idb.podId, iceServers: [] })
    const b = new WebRTCPeerConnection({ localPodId: idb.podId, remotePodId: 'old-peer', iceServers: [], identity: idb, requirePeerBinding: false })
    const got = []
    b.onMessage((m) => got.push(m))
    const connected = new Promise((resolve) => b.onStateChange((s) => s === 'connected' && resolve()))
    const offer = await old.createOffer()
    await old.handleAnswer(await b.handleOffer(offer))
    await connected
    old.send({ app: 'hello' })
    await new Promise((r) => setImmediate(r))
    await new Promise((r) => setImmediate(r))
    assert.deepEqual(got, [{ app: 'hello' }])
    assert.equal(b.bound, false)
    b.close(); old.close()
  })

  it('requirePeerBinding: false still closes on a proof that fails', async () => {
    const { a, b, when } = await pair({ aOpts: { requirePeerBinding: false }, bOpts: { requirePeerBinding: false }, tamperOffer: swapFingerprint, tamperAnswer: dropSignature })
    await Promise.all([when(a, 'closed'), when(b, 'closed')])
    assert.ok(a.bindingFailure === 'bad-signature' || b.bindingFailure === 'bad-signature')
  })

  it('without an identity nothing changes: no proof is sent and the state follows the channel', async () => {
    const a = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b', iceServers: [] })
    const b = new WebRTCPeerConnection({ localPodId: 'b', remotePodId: 'a', iceServers: [] })
    const connected = Promise.all([a, b].map((c) => new Promise((resolve) => c.onStateChange((s) => s === 'connected' && resolve()))))
    const offer = await a.createOffer()
    await a.handleAnswer(await b.handleOffer(offer))
    await connected
    assert.equal(a.bound, false)
    a.close(); b.close()
  })

  it('refuses an identity that is not the local pod', async () => {
    const id = await PodIdentity.generate()
    assert.throws(() => new WebRTCPeerConnection({ localPodId: 'someone-else', remotePodId: 'b', identity: id }), /identity.podId/)
    assert.throws(() => new WebRTCPeerConnection({ localPodId: id.podId, remotePodId: 'b', identity: { podId: id.podId } }), /sign/)
  })
})

// ---------------------------------------------------------------------------
// Signed session descriptions, verified before they are applied
// ---------------------------------------------------------------------------

describe('signed session descriptions: pure functions', () => {
  const OFFER = 'v=0\r\na=fingerprint:sha-256 AA:BB\r\na=ice-ufrag:one\r\n'
  const ANSWER = 'v=0\r\na=fingerprint:sha-256 CC:DD\r\na=ice-ufrag:two\r\n'
  let ida, idb
  const base = async () => {
    ida ??= await PodIdentity.generate()
    idb ??= await PodIdentity.generate()
    return { ida, idb }
  }
  const offerCheck = (ids, extra = {}) => ({ kind: 'offer', expectedPodId: ids.ida.podId, localPodId: ids.idb.podId, sdp: OFFER, ...extra })
  const answerCheck = (ids, extra = {}) => ({ kind: 'answer', expectedPodId: ids.idb.podId, localPodId: ids.ida.podId, sdp: ANSWER, offerSdp: OFFER, ...extra })

  it('an offer signed for its recipient verifies, and so does an answer to that offer', async () => {
    const ids = await base()
    const offerAuth = await signDescription(ids.ida, { kind: 'offer', peerPodId: ids.idb.podId, sdp: OFFER })
    assert.deepEqual(await verifyDescription(offerAuth, offerCheck(ids)), { ok: true })
    const answerAuth = await signDescription(ids.idb, { kind: 'answer', peerPodId: ids.ida.podId, sdp: ANSWER, offerSdp: OFFER })
    assert.deepEqual(await verifyDescription(answerAuth, answerCheck(ids)), { ok: true })
  })

  it('the transcript starts with its own domain, so it cannot be a connection-binding proof', async () => {
    const bytes = await descriptionTranscript({ kind: 'offer', signerPodId: 'a', peerPodId: 'b', sdp: OFFER })
    assert.ok(dec.decode(bytes).startsWith(DESCRIPTION_DOMAIN))
    assert.notEqual(DESCRIPTION_DOMAIN, BINDING_DOMAIN)
  })

  it('each input is bound: changing the text, the kind, the signer, the recipient or the offer answered fails', async () => {
    const ids = await base()
    const other = await PodIdentity.generate()
    const offerAuth = await signDescription(ids.ida, { kind: 'offer', peerPodId: ids.idb.podId, sdp: OFFER })
    const answerAuth = await signDescription(ids.idb, { kind: 'answer', peerPodId: ids.ida.podId, sdp: ANSWER, offerSdp: OFFER })
    const reason = async (auth, check) => (await verifyDescription(auth, check)).reason
    assert.equal(await reason(offerAuth, offerCheck(ids, { sdp: OFFER.replace('AA:BB', 'EE:EE') })), 'bad-signature')
    assert.equal(await reason(offerAuth, offerCheck(ids, { sdp: OFFER + 'a=candidate:x\r\n' })), 'bad-signature')
    assert.equal(await reason(offerAuth, offerCheck(ids, { localPodId: other.podId })), 'bad-signature') // re-addressed
    assert.equal(await reason(offerAuth, offerCheck(ids, { expectedPodId: other.podId })), 'wrong-pod-id') // a key that is not the claimed pod
    assert.equal(await reason(offerAuth, { ...offerCheck(ids), kind: 'answer', offerSdp: OFFER }), 'bad-signature') // an offer passed off as an answer
    assert.equal(await reason(answerAuth, answerCheck(ids, { offerSdp: OFFER.replace('one', 'other') })), 'bad-signature') // answer to another offer
    assert.equal(await reason(answerAuth, answerCheck(ids, { sdp: ANSWER.replace('CC:DD', 'EE:EE') })), 'bad-signature')
  })

  it('refuses unsigned, malformed and fingerprint-less input', async () => {
    const ids = await base()
    const auth = await signDescription(ids.ida, { kind: 'offer', peerPodId: ids.idb.podId, sdp: OFFER })
    assert.deepEqual(await verifyDescription(undefined, offerCheck(ids)), { ok: false, reason: 'unsigned' })
    assert.deepEqual(await verifyDescription(null, offerCheck(ids)), { ok: false, reason: 'unsigned' })
    for (const bad of [5, {}, { ...auth, v: 2 }, { ...auth, sig: 'AAAA' }, { ...auth, pk: 'AAAA' }, { ...auth, podId: 'x' }]) {
      assert.equal((await verifyDescription(bad, offerCheck(ids))).ok, false)
    }
    const noFp = 'v=0\r\na=ice-ufrag:one\r\n'
    assert.deepEqual(await verifyDescription(auth, offerCheck(ids, { sdp: noFp })), { ok: false, reason: 'no-fingerprint' })
    await assert.rejects(() => signDescription(ids.ida, { kind: 'offer', peerPodId: ids.idb.podId, sdp: noFp }), TypeError)
    await assert.rejects(() => signDescription(ids.idb, { kind: 'answer', peerPodId: ids.ida.podId, sdp: ANSWER }), TypeError) // no offer named
    await assert.rejects(() => signDescription(ids.ida, { kind: 'both', peerPodId: ids.idb.podId, sdp: OFFER }), TypeError)
  })
})

describe('signed session descriptions: WebRTCPeerConnection', () => {
  const swapSdp = (desc) => ({ ...desc, sdp: desc.sdp.replace(/a=fingerprint:.*/, `a=fingerprint:sha-256 ${Array(32).fill('EE').join(':')}`) })

  it('descriptions are signed and verified before they are applied, then the connection binds as before', async () => {
    const { a, b, when } = await pair()
    await Promise.all([when(a, 'connected'), when(b, 'connected')])
    assert.equal(a.descriptionVerified, true)
    assert.equal(b.descriptionVerified, true)
    assert.equal(a.bound && b.bound, true)
    a.close(); b.close()
  })

  it('a candidate that arrives while the offer is being verified is held and applied with it, not thrown away', async () => {
    const ida = await PodIdentity.generate()
    const idb = await PodIdentity.generate()
    const a = new WebRTCPeerConnection({ localPodId: ida.podId, remotePodId: idb.podId, iceServers: [], identity: ida })
    const b = new WebRTCPeerConnection({ localPodId: idb.podId, remotePodId: ida.podId, iceServers: [], identity: idb })
    const offer = await a.createOffer()
    const before = FakePC.candidatesAdded
    const answering = b.handleOffer(offer) // the signalling path hands over the next frame without waiting
    assert.equal(await b.addIceCandidate({ candidate: 'candidate:1 1 udp 1 127.0.0.1 9 typ host', sdpMid: '0' }), true)
    await answering
    assert.equal(FakePC.candidatesAdded, before + 1)
    a.close(); b.close()
  })

  it('a candidate held for an offer that is then refused is dropped', async () => {
    const ida = await PodIdentity.generate()
    const idb = await PodIdentity.generate()
    const a = new WebRTCPeerConnection({ localPodId: ida.podId, remotePodId: idb.podId, iceServers: [], identity: ida })
    const b = new WebRTCPeerConnection({ localPodId: idb.podId, remotePodId: ida.podId, iceServers: [], identity: idb })
    const offer = swapSdp(await a.createOffer())
    const before = FakePC.candidatesAdded
    const answering = b.handleOffer(offer)
    assert.equal(await b.addIceCandidate({ candidate: 'candidate:1 1 udp 1 127.0.0.1 9 typ host', sdpMid: '0' }), true)
    await assert.rejects(answering, /bad-signature/)
    assert.equal(FakePC.candidatesAdded, before)
    assert.throws(() => b.addIceCandidate({ candidate: 'x' }), /No peer connection/)
    a.close(); b.close()
  })

  it('a swapped offer is refused before it is applied: nothing reaches the RTCPeerConnection', async () => {
    const ida = await PodIdentity.generate()
    const idb = await PodIdentity.generate()
    const a = new WebRTCPeerConnection({ localPodId: ida.podId, remotePodId: idb.podId, iceServers: [], identity: ida })
    const b = new WebRTCPeerConnection({ localPodId: idb.podId, remotePodId: ida.podId, iceServers: [], identity: idb })
    const offer = swapSdp(await a.createOffer())
    const before = FakePC.applied
    await assert.rejects(() => b.handleOffer(offer), /offer .*bad-signature/)
    assert.equal(FakePC.applied, before)
    assert.equal(b.descriptionFailure, 'bad-signature')
    assert.equal(b.descriptionVerified, false)
    a.close(); b.close()
  })

  it('a swapped answer is refused before it is applied, and the offerer is not connected', async () => {
    const ida = await PodIdentity.generate()
    const idb = await PodIdentity.generate()
    const a = new WebRTCPeerConnection({ localPodId: ida.podId, remotePodId: idb.podId, iceServers: [], identity: ida })
    const b = new WebRTCPeerConnection({ localPodId: idb.podId, remotePodId: ida.podId, iceServers: [], identity: idb })
    const answer = swapSdp(await b.handleOffer(await a.createOffer()))
    const before = FakePC.applied
    await assert.rejects(() => a.handleAnswer(answer), /answer .*bad-signature/)
    assert.equal(FakePC.applied, before)
    assert.equal(a.descriptionFailure, 'bad-signature')
    assert.notEqual(a.state, 'connected')
    a.close(); b.close()
  })

  it('an answer signed for another offer is refused (it cannot be moved onto a different attempt)', async () => {
    const ida = await PodIdentity.generate()
    const idb = await PodIdentity.generate()
    const mk = () => [
      new WebRTCPeerConnection({ localPodId: ida.podId, remotePodId: idb.podId, iceServers: [], identity: ida }),
      new WebRTCPeerConnection({ localPodId: idb.podId, remotePodId: ida.podId, iceServers: [], identity: idb }),
    ]
    const [a1, b1] = mk()
    const oldAnswer = await b1.handleOffer(await a1.createOffer())
    const [a2, b2] = mk()
    await a2.createOffer()
    await assert.rejects(() => a2.handleAnswer(oldAnswer), /bad-signature/)
    a1.close(); b1.close(); a2.close(); b2.close()
  })

  it('of two offers that come together the later one is used, also when the first takes longer to check', async (t) => {
    const ida = await PodIdentity.generate()
    const idb = await PodIdentity.generate()
    const a = new WebRTCPeerConnection({ localPodId: ida.podId, remotePodId: idb.podId, iceServers: [], identity: ida })
    const b = new WebRTCPeerConnection({ localPodId: idb.podId, remotePodId: ida.podId, iceServers: [], identity: idb })
    const first = await a.createOffer()
    const second = await a.createOffer({ replace: true })
    const verify = crypto.subtle.verify.bind(crypto.subtle)
    // The check of the first offer, told by its signature: which of the two gets to verify() first is up to the thread pool.
    let release
    const answered = new Promise((resolve) => { release = resolve })
    let held = 0
    t.mock.method(crypto.subtle, 'verify', async (...args) => {
      if (Buffer.from(args[2]).toString('base64url') === first.auth.sig) { held += 1; await answered }
      return verify(...args)
    })
    const early = assert.rejects(b.handleOffer(first), { superseded: true })
    const answer = await b.handleOffer(second)
    assert.equal(held, 1)
    release()
    await early
    await a.handleAnswer(answer) // it is signed for the second offer
    a.close(); b.close()
  })

  it('an unsigned description (an older peer) is accepted by default, and reported unverified', async () => {
    const strip = (d) => ({ type: d.type, sdp: d.sdp })
    const { a, b, when } = await pair({ tamperOffer: strip, tamperAnswer: strip })
    await Promise.all([when(a, 'connected'), when(b, 'connected')])
    assert.equal(a.descriptionVerified, false)
    assert.equal(b.descriptionVerified, false)
    assert.equal(a.descriptionFailure, null)
    assert.equal(a.bound && b.bound, true) // the proof on the connection still binds both
    a.close(); b.close()
  })

  it('requireSignedDescription: true refuses an unsigned offer and an unsigned answer', async () => {
    const ida = await PodIdentity.generate()
    const idb = await PodIdentity.generate()
    const a = new WebRTCPeerConnection({ localPodId: ida.podId, remotePodId: idb.podId, iceServers: [], identity: ida, requireSignedDescription: true })
    const b = new WebRTCPeerConnection({ localPodId: idb.podId, remotePodId: ida.podId, iceServers: [], identity: idb, requireSignedDescription: true })
    const offer = await a.createOffer()
    const before = FakePC.applied
    await assert.rejects(() => b.handleOffer({ type: 'offer', sdp: offer.sdp }), /unsigned/)
    const answer = await b.handleOffer(offer)
    await assert.rejects(() => a.handleAnswer({ type: 'answer', sdp: answer.sdp }), /unsigned/)
    assert.equal(FakePC.applied, before + 1) // only the signed offer was applied
    assert.equal(a.descriptionFailure, 'unsigned')
    a.close(); b.close()
  })

  it('an older peer without identity is not sent anything it would mis-handle, and still connects', async () => {
    const ida = await PodIdentity.generate()
    const a = new WebRTCPeerConnection({ localPodId: ida.podId, remotePodId: 'old', iceServers: [], identity: ida, requirePeerBinding: false })
    const old = new WebRTCPeerConnection({ localPodId: 'old', remotePodId: ida.podId, iceServers: [] })
    const connected = Promise.all([a, old].map((c) => new Promise((resolve) => c.onStateChange((s) => s === 'connected' && resolve()))))
    const offer = await a.createOffer()
    assert.deepEqual(Object.keys(offer).sort(), ['auth', 'sdp', 'type']) // one additive field
    const answer = await old.handleOffer(offer)
    assert.deepEqual(Object.keys(answer).sort(), ['sdp', 'type']) // no identity, nothing added
    await a.handleAnswer(answer)
    await connected
    assert.equal(a.descriptionVerified, false)
    a.close(); old.close()
  })

  it('a description that names no fingerprint (a mock, or a stack that omits it) is sent unsigned, not thrown on; the binding still refuses it later', async () => {
    FakePC.noFingerprint = true
    try {
      const ida = await PodIdentity.generate()
      const idb = await PodIdentity.generate()
      const a = new WebRTCPeerConnection({ localPodId: ida.podId, remotePodId: idb.podId, iceServers: [], identity: ida })
      const b = new WebRTCPeerConnection({ localPodId: idb.podId, remotePodId: ida.podId, iceServers: [], identity: idb })
      const offer = await a.createOffer()
      assert.deepEqual(Object.keys(offer).sort(), ['sdp', 'type'])
      const answer = await b.handleOffer(offer)
      assert.deepEqual(Object.keys(answer).sort(), ['sdp', 'type'])
      const closedB = new Promise((resolve) => b.onStateChange((s) => s === 'closed' && resolve()))
      // The mock opens the channels at once, so `a` may have refused and closed before this returns.
      await a.handleAnswer(answer).catch((e) => assert.equal(e.message, 'Connection is closed'))
      await closedB
      assert.equal(b.bindingFailure, 'no-fingerprint')
      a.close(); b.close()
    } finally {
      FakePC.noFingerprint = false
    }
  })

  it('without an identity nothing is signed or checked', async () => {
    const a = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b', iceServers: [] })
    const offer = await a.createOffer()
    assert.deepEqual(Object.keys(offer).sort(), ['sdp', 'type'])
    assert.equal(a.descriptionVerified, null)
    a.close()
  })
})

// ---------------------------------------------------------------------------
// The certificate the connection actually uses
// ---------------------------------------------------------------------------

describe('certificate in use: pure functions', () => {
  const cert = new Uint8Array(40).fill(7)
  const sha256 = `sha-256 ${createHash('sha256').update(cert).digest('hex').match(/../g).join(':')}`
  const sha384 = `sha-384 ${createHash('sha384').update(cert).digest('hex').match(/../g).join(':')}`

  it('reads the certificate from the DTLS transport, in the form the SDP names it', async () => {
    const pc = { sctp: { transport: { getRemoteCertificates: () => [cert] } } }
    assert.deepEqual(await remoteCertificateFingerprints(pc, ['sha-256', 'sha-384']), [sha256, sha384])
    assert.deepEqual(await remoteCertificateFingerprints(pc), [sha256])
  })

  it('falls back to the certificate entry of getStats', async () => {
    const hex = sha256.split(' ')[1].toUpperCase()
    const pc = {
      getStats: async () => new Map([
        ['T', { type: 'transport', remoteCertificateId: 'C' }],
        ['C', { type: 'certificate', fingerprintAlgorithm: 'sha-256', fingerprint: hex }],
      ]),
    }
    assert.deepEqual(await remoteCertificateFingerprints(pc), [sha256])
  })

  it('says null, not a guess, when the browser exposes nothing', async () => {
    assert.equal(await remoteCertificateFingerprints({}), null)
    assert.equal(await remoteCertificateFingerprints({ getStats: async () => new Map() }), null)
    assert.equal(await remoteCertificateFingerprints({ sctp: { transport: { getRemoteCertificates: () => [] } }, getStats: async () => { throw new Error('x') } }), null)
  })

  it('an empty certificate (what some Node bindings return) is "not exposed", never a certificate', async () => {
    const empty = { sctp: { transport: { getRemoteCertificates: () => [new ArrayBuffer(0)] } } }
    assert.equal(await remoteCertificateFingerprints(empty), null)
    assert.equal(await remoteCertificateFingerprints({ sctp: { transport: { getRemoteCertificates: () => [new Uint8Array(0)] } } }), null)
  })

  it('matches only a certificate the signed description names', () => {
    assert.equal(certificateMatches([sha256], [sha256]), true)
    assert.equal(certificateMatches([sha256, 'sha-256 aa'], [sha256, sha384]), false) // a seen entry the description does not name
    assert.equal(certificateMatches(['sha-256 aa'], [sha256]), false)
    assert.equal(certificateMatches([], [sha256]), false)
    assert.equal(certificateMatches([sha256], []), false)
  })
})

describe('certificate in use: WebRTCPeerConnection', () => {
  const withExposure = async (mode, fn) => {
    FakePC.exposure = mode
    try { return await fn() } finally { FakePC.exposure = 'none' }
  }

  for (const mode of ['dtls', 'stats']) {
    it(`a certificate that matches the peer's description is reported matched (${mode})`, async () => {
      await withExposure(mode, async () => {
        const { a, b, when } = await pair()
        await Promise.all([when(a, 'connected'), when(b, 'connected')])
        assert.equal(a.certificateCheck, 'matched')
        assert.equal(b.certificateCheck, 'matched')
        assert.equal(a.bound && b.bound, true)
        a.close(); b.close()
      })
    })
  }

  it('a connection that uses another certificate than the one named is closed, even though the proofs would verify', async () => {
    await withExposure('wrong', async () => {
      const { a, b, events, when } = await pair()
      await Promise.all([when(a, 'closed'), when(b, 'closed')])
      // Whichever side reads its certificate first reports and closes; the other then sees the channel close.
      assert.ok(a.bindingFailure === 'certificate-mismatch' || b.bindingFailure === 'certificate-mismatch')
      assert.ok(a.certificateCheck === 'mismatch' || b.certificateCheck === 'mismatch')
      assert.equal(a.bound || b.bound, false)
      assert.match([...events.errA, ...events.errB].join(), /certificate-mismatch/)
    })
  })

  it('a browser that exposes nothing is reported unavailable and the connection still works', async () => {
    const { a, b, when } = await pair()
    await Promise.all([when(a, 'connected'), when(b, 'connected')])
    assert.equal(a.certificateCheck, 'unavailable')
    assert.equal(b.certificateCheck, 'unavailable')
    assert.equal(a.bound, true)
    a.close(); b.close()
  })

  it('requireCertificateCheck: true refuses a browser that exposes nothing', async () => {
    const { a, b, when } = await pair({ aOpts: { requireCertificateCheck: true } })
    await Promise.all([when(a, 'closed'), when(b, 'closed')])
    assert.equal(a.bindingFailure, 'certificate-unavailable')
  })

  it('checkCertificate: false turns the check off', async () => {
    await withExposure('wrong', async () => {
      const { a, b, when } = await pair({ aOpts: { checkCertificate: false }, bOpts: { checkCertificate: false } })
      await Promise.all([when(a, 'connected'), when(b, 'connected')])
      assert.equal(a.certificateCheck, null)
      a.close(); b.close()
    })
  })

  it('without an identity the check does not run', async () => {
    await withExposure('wrong', async () => {
      const a = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b', iceServers: [] })
      const b = new WebRTCPeerConnection({ localPodId: 'b', remotePodId: 'a', iceServers: [] })
      const connected = Promise.all([a, b].map((c) => new Promise((resolve) => c.onStateChange((s) => s === 'connected' && resolve()))))
      await a.handleAnswer(await b.handleOffer(await a.createOffer()))
      await connected
      assert.equal(a.certificateCheck, null)
      a.close(); b.close()
    })
  })
})

describe('signed descriptions and the certificate in use, together', () => {
  const withExposure = async (mode, fn) => {
    FakePC.exposure = mode
    try { return await fn() } finally { FakePC.exposure = 'none' }
  }
  const swapSdp = (desc) => ({ ...desc, sdp: desc.sdp.replace(/a=fingerprint:.*/, `a=fingerprint:sha-256 ${Array(32).fill('EE').join(':')}`) })

  it('both checks pass: descriptions verified before they were applied, certificate matched, then bound', async () => {
    await withExposure('dtls', async () => {
      const { a, b, when } = await pair()
      await Promise.all([when(a, 'connected'), when(b, 'connected')])
      assert.equal(a.descriptionVerified && b.descriptionVerified, true)
      assert.equal(a.certificateCheck, 'matched')
      assert.equal(b.certificateCheck, 'matched')
      assert.equal(a.descriptionFailure, null)
      assert.equal(a.bindingFailure, null)
      assert.equal(a.bound && b.bound, true)
      a.close(); b.close()
    })
  })

  it('a description that does not verify is refused with its own reason, and the certificate check never runs', async () => {
    await withExposure('dtls', async () => {
      const ida = await PodIdentity.generate()
      const idb = await PodIdentity.generate()
      const a = new WebRTCPeerConnection({ localPodId: ida.podId, remotePodId: idb.podId, iceServers: [], identity: ida })
      const b = new WebRTCPeerConnection({ localPodId: idb.podId, remotePodId: ida.podId, iceServers: [], identity: idb })
      const before = FakePC.applied
      const offer = swapSdp(await a.createOffer())
      await assert.rejects(() => b.handleOffer(offer), /bad-signature/)
      assert.equal(FakePC.applied, before)
      assert.equal(b.descriptionFailure, 'bad-signature')
      assert.equal(b.bindingFailure, null)
      assert.equal(b.certificateCheck, null)
      a.close(); b.close()
    })
  })

  it('a certificate that is not the described one closes with its own reason although every description verified', async () => {
    await withExposure('wrong', async () => {
      const { a, b, when } = await pair()
      await Promise.all([when(a, 'closed'), when(b, 'closed')])
      assert.equal(a.descriptionVerified && b.descriptionVerified, true)
      assert.equal(a.descriptionFailure, null)
      assert.equal(b.descriptionFailure, null)
      assert.ok(a.bindingFailure === 'certificate-mismatch' || b.bindingFailure === 'certificate-mismatch')
      assert.equal(a.bound || b.bound, false)
    })
  })

  it('unsigned descriptions (an older peer) do not hide a certificate mismatch', async () => {
    await withExposure('wrong', async () => {
      const { a, b, when } = await pair({ tamperOffer: dropSignature, tamperAnswer: dropSignature })
      await Promise.all([when(a, 'closed'), when(b, 'closed')])
      assert.equal(a.descriptionVerified, false)
      assert.equal(b.descriptionVerified, false)
      assert.equal(a.descriptionFailure, null)
      assert.ok(a.bindingFailure === 'certificate-mismatch' || b.bindingFailure === 'certificate-mismatch')
    })
  })
})

// ---------------------------------------------------------------------------
// What is proven, is proven of one connection
// ---------------------------------------------------------------------------

describe('identity binding: a connection that changes', () => {
  const turns = async (n = 8) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)) }
  const until = async (what) => {
    for (const end = Date.now() + 10_000; !what(); await turns(1)) if (Date.now() > end) throw new Error(`never: ${what}`)
  }
  /** Long enough for a signature to be checked, for what must not happen. */
  const aWhile = () => new Promise((r) => setTimeout(r, 60))
  /** Two bound peers. `older` sends descriptions without a signature, as a transport before signed descriptions does. */
  async function boundPair({ older = false, opts = {} } = {}) {
    const p = await pair({ aOpts: opts, bOpts: opts, ...(older ? { tamperOffer: dropSignature, tamperAnswer: dropSignature } : {}) })
    await Promise.all([p.when(p.a, 'connected'), p.when(p.b, 'connected')])
    return p
  }
  /** Another endpoint, with a certificate of its own, that opens a control channel. */
  async function another() {
    const pc = new FakePC()
    const channel = pc.createDataChannel('mesh')
    const got = []
    channel.onmessage = (e) => got.push(e.data)
    return { pc, channel, got, offer: await pc.createOffer() }
  }
  const carries = async ({ a, b, events }) => {
    const had = [events.msgA.length, events.msgB.length]
    a.send({ to: 'b' }); b.send({ to: 'a' })
    await turns()
    assert.deepEqual([events.msgA.slice(had[0]), events.msgB.slice(had[1])], [[{ to: 'a' }], [{ to: 'b' }]])
  }

  it('both sides make a new offer: what the peer still sends on the bound connection counts, and then that one is closed (#701)', async () => {
    const made = []
    const prev = globalThis.RTCPeerConnection
    globalThis.RTCPeerConnection = class extends FakePC { constructor(c) { super(c); made.push(this) } }
    const p = await boundPair()
    const { a, b, events } = p
    try {
      const offer = await a.createOffer()
      b.send({ still: 'here' })
      await turns()
      assert.deepEqual(events.msgA, [{ still: 'here' }])
      await b.createOffer()
      const answer = await b.handleOffer(offer) // the offer of a wins
      await a.handleAnswer(answer)
      await Promise.all([p.when(a, 'connected'), p.when(b, 'connected')])
      await turns()
      await carries(p)
      assert.equal(made.filter((pc) => !pc.closed).length, 2, 'one connection each')
    } finally { globalThis.RTCPeerConnection = prev; a.close(); b.close() }
  })

  it('what comes on a connection before the new one is not delivered if the peer never proved its id on it (#701)', async () => {
    const ida = await PodIdentity.generate()
    const a = new WebRTCPeerConnection({ localPodId: ida.podId, remotePodId: 'old', iceServers: [], identity: ida, requirePeerBinding: false })
    const old = new WebRTCPeerConnection({ localPodId: 'old', remotePodId: ida.podId, iceServers: [] })
    const got = []
    a.onMessage((m) => got.push(m))
    await a.handleAnswer(await old.handleOffer(await a.createOffer()))
    await turns()
    old.send({ n: 1 })
    await turns()
    assert.deepEqual(got.filter((m) => m.n), [{ n: 1 }])
    assert.equal(a.bound, false)
    await a.createOffer()
    old.send({ n: 2 })
    await turns()
    assert.deepEqual(got.filter((m) => m.n), [{ n: 1 }])
    a.close(); old.close()
  })

  it('a connection that is open, and on which the proof is still to come, is not closed for a newer offer (#701)', async () => {
    const ida = await PodIdentity.generate()
    const a = new WebRTCPeerConnection({ localPodId: ida.podId, remotePodId: 'slow', iceServers: [], identity: ida })
    const slow = new WebRTCPeerConnection({ localPodId: 'slow', remotePodId: ida.podId, iceServers: [] }) // its proof never comes
    await a.handleAnswer(await slow.handleOffer(await a.createOffer()))
    await turns()
    assert.deepEqual([slow.isOpen, a.isOpen], [true, false])
    await a.createOffer()
    const last = await a.createOffer()
    await turns()
    assert.equal(slow.state, 'connected', 'it would count itself as closed for good')
    await slow.handleOffer(last)
    a.close(); slow.close()
  })

  for (const older of [false, true]) {
    const who = older ? 'an older peer (unsigned descriptions)' : 'a peer that signs'
    it(`${who}: a renegotiation offer with another certificate is refused, and the connection stays as it was`, async () => {
      const p = await boundPair({ older })
      for (const conn of [p.a, p.b]) {
        const x = await another()
        const applied = FakePC.applied
        await assert.rejects(() => conn.handleOffer({ ...x.offer, renegotiation: true }), older ? /other-certificate/ : /unsigned/)
        assert.equal(FakePC.applied, applied, 'it was not applied')
        assert.equal(conn.descriptionFailure, older ? 'other-certificate' : 'unsigned')
        assert.deepEqual([conn.bound, conn.state], [true, 'connected'])
      }
      await carries(p)
      p.a.close(); p.b.close()
    })

    it(`${who}: a renegotiation from either side is answered and the connection stays bound`, async () => {
      const p = await boundPair({ older })
      const via = older ? dropSignature : (d) => d
      for (const [from, to] of [[p.a, p.b], [p.b, p.a], [p.b, p.a], [p.a, p.b]]) {
        const offer = await from.reconnect({ force: true })
        const answer = await to.handleOffer({ ...via(offer), renegotiation: true })
        assert.equal(answer.renegotiation, true)
        await from.handleAnswer(via(answer))
        assert.deepEqual([p.a.bound, p.b.bound], [true, true])
        await carries(p)
      }
      p.a.close(); p.b.close()
    })

    it(`${who}: the answer to a renegotiation is held to the same rule`, async () => {
      const p = await boundPair({ older })
      const via = older ? dropSignature : (d) => d
      for (const [from, to] of [[p.a, p.b], [p.b, p.a]]) {
        const offer = await from.reconnect({ force: true })
        const other = await (await another()).pc.createAnswer()
        const applied = FakePC.applied
        await assert.rejects(() => from.handleAnswer(other), older ? /other-certificate/ : /unsigned/)
        assert.equal(FakePC.applied, applied)
        await from.handleAnswer(via(await to.handleOffer({ ...via(offer), renegotiation: true })))
        await carries(p)
      }
      p.a.close(); p.b.close()
    })
  }

  it('a signed offer the peer made for an earlier connection is no renegotiation of this one', async () => {
    const ida = await PodIdentity.generate()
    const idb = await PodIdentity.generate()
    const earlier = await new WebRTCPeerConnection({ localPodId: ida.podId, remotePodId: idb.podId, iceServers: [], identity: ida }).createOffer()
    const p = await pair({ aId: ida, bId: idb })
    await Promise.all([p.when(p.a, 'connected'), p.when(p.b, 'connected')])
    await assert.rejects(() => p.b.handleOffer({ ...earlier, renegotiation: true }), /other-certificate/)
    assert.equal(p.b.descriptionVerified, true, 'the signature is fine; the certificate is not that of this connection')
    await carries(p)
    p.a.close(); p.b.close()
  })

  it('a renegotiation offer before the peer has described itself is refused', async () => {
    const [ida, idb] = [await PodIdentity.generate(), await PodIdentity.generate()]
    const a = new WebRTCPeerConnection({ localPodId: ida.podId, remotePodId: idb.podId, iceServers: [], identity: ida })
    await a.createOffer()
    await assert.rejects(async () => a.handleOffer({ ...(await another()).offer, renegotiation: true }), /no existing connection/)
    a.close()
  })

  it('once a signed description of the peer has verified, a fresh offer without a signature is refused too', async () => {
    const p = await boundPair()
    await assert.rejects(async () => p.b.handleOffer((await another()).offer), /unsigned/)
    await carries(p)
    p.a.close(); p.b.close()
  })

  it('a peer that starts over (a page loaded again) sends a fresh offer with a new certificate, and is proven again', async () => {
    for (const older of [false, true]) {
      const p = await boundPair({ older })
      const again = new WebRTCPeerConnection({ localPodId: p.ida.podId, remotePodId: p.idb.podId, iceServers: [], identity: p.ida })
      const via = older ? dropSignature : (d) => d
      const answer = await p.b.handleOffer(via(await again.createOffer()))
      assert.equal(answer.renegotiation, undefined)
      assert.equal(p.b.bound, false, 'nothing is proven of the new connection yet')
      assert.throws(() => p.b.send({ early: true }), /not verified/)
      await again.handleAnswer(via(answer))
      await until(() => again.isOpen && p.b.isOpen)
      assert.deepEqual([again.bound, p.b.bound], [true, true])
      again.send({ hello: 'again' })
      await turns()
      assert.deepEqual(p.events.msgB, [{ hello: 'again' }])
      again.close(); p.a.close(); p.b.close()
    }
  })

  // An offer that takes over while the check of the connection before it still runs. `stage` is what the check waits for.
  for (const stage of ['the signature of the proof', 'the certificate in use']) {
    it(`a check that waits for ${stage} says nothing about the connection that took over meanwhile`, async () => {
      const [ida, idb] = [await PodIdentity.generate(), await PodIdentity.generate()]
      const { verify } = crypto.subtle
      let release
      const gate = new Promise((resolve) => { release = resolve })
      const a = new WebRTCPeerConnection({ localPodId: ida.podId, remotePodId: idb.podId, iceServers: [], identity: ida })
      const b = new WebRTCPeerConnection({ localPodId: idb.podId, remotePodId: ida.podId, iceServers: [], identity: idb })
      const got = []
      b.onMessage((m) => got.push(m))
      try {
        const certificate = stage === 'the certificate in use'
        if (certificate) FakePC.exposure = 'stats'
        const offer = await a.createOffer()
        if (certificate) FakePC.gateNext = gate
        const answer = await b.handleOffer(dropSignature(offer))
        FakePC.gateNext = null
        let waiting = 0
        // Both sides check a proof at once; both wait here, and only b matters.
        if (!certificate) crypto.subtle.verify = async function (...args) { waiting++; await gate; return verify.apply(this, args) }
        await a.handleAnswer(dropSignature(answer))
        if (certificate) await until(() => a.bound).then(aWhile)
        else await until(() => waiting === 2)
        assert.equal(b.bound, false)

        const x = await another()
        const taken = await b.handleOffer(x.offer)
        FakePC.exposure = 'none'
        await x.pc.setRemoteDescription(taken)
        await turns()
        x.channel.send(JSON.stringify({ from: 'another' }))
        release()
        await aWhile()
        assert.equal(b.bound, false)
        assert.notEqual(b.state, 'connected')
        assert.equal(b.bindingFailure, null, 'and it does not fail for the one before it either')
        x.channel.send(JSON.stringify({ from: 'another' }))
        await turns()
        assert.deepEqual(got, [])
      } finally {
        crypto.subtle.verify = verify
        FakePC.exposure = 'none'
        FakePC.gateNext = null
        release()
        a.close(); b.close()
      }
    })
  }

  it('what comes in on a connection this side has replaced with an offer of its own is not delivered', async () => {
    const [ida, idb] = [await PodIdentity.generate(), await PodIdentity.generate()]
    const a = new WebRTCPeerConnection({ localPodId: ida.podId, remotePodId: idb.podId, iceServers: [], identity: ida })
    const b = new WebRTCPeerConnection({ localPodId: idb.podId, remotePodId: ida.podId, iceServers: [], identity: idb })
    const got = []
    b.onMessage((m) => got.push(m))
    const x = await another()
    await x.pc.setRemoteDescription(await b.handleOffer(x.offer))
    await turns()
    const offer = await b.createOffer()
    x.channel.send(JSON.stringify({ from: 'another' }))
    await turns()
    assert.deepEqual(got, [])
    await b.handleAnswer(await a.handleOffer(offer))
    await until(() => a.bound && b.bound)
    await turns()
    assert.equal(x.channel.readyState, 'closed') // since #701: nothing comes in on it any more
    a.send({ from: 'a' })
    await turns()
    assert.deepEqual(got, [{ from: 'a' }])
    a.close(); b.close()
  })

  it('an offer that is replaced by a newer one while it is being answered rejects, and says so', async () => {
    const [ida, idb] = [await PodIdentity.generate(), await PodIdentity.generate()]
    const mk = () => new WebRTCPeerConnection({ localPodId: ida.podId, remotePodId: idb.podId, iceServers: [], identity: ida })
    const [first, second] = [mk(), mk()]
    const b = new WebRTCPeerConnection({ localPodId: idb.podId, remotePodId: ida.podId, iceServers: [], identity: idb })
    const [one, two] = [await first.createOffer(), await second.createOffer()]
    const { createAnswer } = FakePC.prototype
    let release
    const gate = new Promise((resolve) => { release = resolve })
    let calls = 0
    FakePC.prototype.createAnswer = async function () { if (++calls === 1) await gate; return createAnswer.call(this) }
    try {
      const slow = b.handleOffer(one)
      slow.catch(() => {})
      while (!calls) await turns(1)
      const answer = await b.handleOffer(two)
      release()
      await assert.rejects(slow, (e) => e.superseded === true)
      await second.handleAnswer(answer)
      await until(() => second.isOpen && b.isOpen)
    } finally {
      FakePC.prototype.createAnswer = createAnswer
      release()
      first.close(); second.close(); b.close()
    }
  })

  for (const waits of ['setRemoteDescription', 'createAnswer', 'setLocalDescription', 'addIceCandidate']) {
    it(`the same in a browser, where ${waits}() never settles once its connection is closed`, async () => {
      const [ida, idb] = [await PodIdentity.generate(), await PodIdentity.generate()]
      const mk = () => new WebRTCPeerConnection({ localPodId: ida.podId, remotePodId: idb.podId, iceServers: [], identity: ida })
      const [first, second] = [mk(), mk()]
      const b = new WebRTCPeerConnection({ localPodId: idb.podId, remotePodId: ida.podId, iceServers: [], identity: idb })
      const [one, two] = [await first.createOffer(), await second.createOffer()]
      const real = FakePC.prototype[waits]
      let calls = 0
      FakePC.prototype[waits] = function (...args) { return ++calls === 1 ? new Promise(() => {}) : real?.apply(this, args) }
      try {
        const slow = b.handleOffer(one)
        slow.catch(() => {})
        if (waits === 'addIceCandidate') b.addIceCandidate({ candidate: 'candidate:1', sdpMid: '0' }) // held until the offer is applied
        await until(() => calls)
        const answer = await b.handleOffer(two)
        await assert.rejects(slow, (e) => e.superseded === true)
        await second.handleAnswer(answer)
        await until(() => second.isOpen && b.isOpen)

        // and when it is closed instead
        calls = 0
        const third = new WebRTCPeerConnection({ localPodId: idb.podId, remotePodId: ida.podId, iceServers: [], identity: idb })
        const closed = third.handleOffer(one)
        closed.catch(() => {})
        if (waits === 'addIceCandidate') third.addIceCandidate({ candidate: 'candidate:1', sdpMid: '0' })
        await until(() => calls)
        third.close()
        await assert.rejects(closed, /Connection is closed/)
      } finally {
        if (real) FakePC.prototype[waits] = real
        else delete FakePC.prototype[waits]
        first.close(); second.close(); b.close()
      }
    })
  }

  it('requirePeerBinding: false: what replaces a proven connection has to be proven too', async () => {
    const p = await boundPair({ older: true, opts: { requirePeerBinding: false, bindingTimeoutMs: 100 } })
    await until(() => p.a.bound && p.b.bound) // 'connected' does not wait for the proof with this option
    const x = await another()
    await x.pc.setRemoteDescription(await p.b.handleOffer(x.offer))
    await turns()
    x.channel.send(JSON.stringify({ from: 'another' }))
    await turns()
    assert.deepEqual([p.b.bound, p.b.isOpen, p.events.msgB], [false, false, []])
    assert.throws(() => p.b.send({ to: 'another' }), /not verified/)
    await until(() => p.b.state === 'closed')
    assert.equal(p.b.bindingFailure, 'timeout')
    p.a.close()
  })
})

describe('an open offer: made before it is known who answers (#506)', () => {
  const swarm = async (bOpts = {}) => {
    const [ida, idb, idc] = [await PodIdentity.generate(), await PodIdentity.generate(), await PodIdentity.generate()]
    const a = new WebRTCPeerConnection({ localPodId: ida.podId, openOffer: true, iceServers: [], identity: ida })
    const answerer = (id, opts = {}) => new WebRTCPeerConnection({ localPodId: id.podId, remotePodId: ida.podId, iceServers: [], identity: id, ...opts })
    return { a, b: answerer(idb, bOpts), answerer, ida, idb, idc }
  }
  const settled = async (check) => { for (const end = Date.now() + 5000; !check() && Date.now() < end;) await new Promise((r) => setImmediate(r)) }

  it('the answer says who the peer is, who then proves it on the connection', async () => {
    const { a, b, ida, idb } = await swarm()
    assert.equal(a.remotePodId, null)
    const offer = await a.createOffer()
    assert.deepEqual(Object.keys(offer).sort(), ['sdp', 'type'], 'no signature: it would name the peer')
    const got = []
    b.onMessage((m) => got.push(m))
    await a.handleAnswer(await b.handleOffer(offer), { from: idb.podId })
    assert.equal(a.remotePodId, idb.podId)
    assert.throws(() => a.send({ early: true }), /not verified/)
    await settled(() => a.isOpen && b.isOpen)
    assert.deepEqual([a.bound, b.bound, a.descriptionVerified, b.remotePodId], [true, true, true, ida.podId])
    a.send({ hello: 'b' })
    await settled(() => got.length > 0)
    assert.deepEqual(got, [{ hello: 'b' }])
    assert.ok((await a.createOffer()).auth, 'the next offer names the peer')
    a.close(); b.close()
  })

  it('whoever answers under the pod id of somebody else does not get through', async () => {
    for (const signed of [true, false]) {
      const { a, b, answerer, idb, idc } = await swarm()
      const offer = await a.createOffer()
      const c = answerer(idc)
      const answer = await c.handleOffer(offer)
      if (signed) {
        await assert.rejects(a.handleAnswer(answer, { from: idb.podId }), /refused/)
        assert.equal(a.remotePodId, null, 'and the offer stays open')
        await a.handleAnswer(await b.handleOffer(offer), { from: idb.podId })
        await settled(() => a.isOpen)
        assert.deepEqual([a.isOpen, a.remotePodId], [true, idb.podId])
      } else {
        await a.handleAnswer({ type: answer.type, sdp: answer.sdp }, { from: idb.podId }).catch(() => {})
        await settled(() => a.state === 'closed')
        assert.deepEqual([a.state, a.bound], ['closed', false])
        assert.match(a.bindingFailure, /wrong-pod-id|bad-signature/)
      }
      a.close(); b.close(); c.close()
    }
  })

  it('it is set once: an answer that names nobody, this pod, or another pod later is refused', async () => {
    const { a, b, ida, idb, idc } = await swarm()
    const answer = await b.handleOffer(await a.createOffer())
    for (const options of [undefined, {}, { from: '' }, { from: 7 }]) await assert.rejects(a.handleAnswer(answer, options), /names nobody/)
    await assert.rejects(a.handleAnswer(answer, { from: ida.podId }), /from this pod/)
    const first = a.handleAnswer(answer, { from: idb.podId })
    await assert.rejects(a.handleAnswer(answer, { from: idc.podId }), /another pod/)
    await first
    await assert.rejects(a.handleAnswer(answer, { from: idc.podId }), /another pod/)
    assert.equal(a.remotePodId, idb.podId)
    a.close(); b.close()
  })

  it('a connection that knows its peer refuses an answer that says it is from another pod', async () => {
    const [ida, idb] = [await PodIdentity.generate(), await PodIdentity.generate()]
    const a = new WebRTCPeerConnection({ localPodId: ida.podId, remotePodId: idb.podId, iceServers: [], identity: ida })
    const b = new WebRTCPeerConnection({ localPodId: idb.podId, remotePodId: ida.podId, iceServers: [], identity: idb })
    const answer = await b.handleOffer(await a.createOffer())
    await assert.rejects(a.handleAnswer(answer, { from: 'somebody' }), /another pod/)
    await a.handleAnswer(answer, { from: idb.podId })
    await settled(() => a.isOpen)
    assert.equal(a.isOpen, true)
    a.close(); b.close()
  })

  it('it cannot answer, needs the option, and is refused by a peer that wants every description signed', async () => {
    const { a, b, ida } = await swarm({ requireSignedDescription: true })
    await assert.rejects(a.handleOffer({ type: 'offer', sdp: sdpFor('sha-256 AA') }), /can only offer/)
    await assert.rejects(b.handleOffer(await a.createOffer()), /unsigned/)
    assert.throws(() => new WebRTCPeerConnection({ localPodId: ida.podId }), /remotePodId is required/)
    assert.throws(() => new WebRTCPeerConnection({ localPodId: ida.podId, remotePodId: 'b', openOffer: true }), /leave remotePodId out/)
    a.close(); b.close()
  })
})

describe('gatherCandidates() (#506)', () => {
  const start = async () => {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b', iceServers: [] })
    await assert.rejects(conn.gatherCandidates(), /createOffer/)
    const { RTCPeerConnection } = globalThis
    let pc
    globalThis.RTCPeerConnection = class extends RTCPeerConnection { constructor(...args) { super(...args); pc = this } }
    try { await conn.createOffer() } finally { globalThis.RTCPeerConnection = RTCPeerConnection }
    const gathering = (state) => { pc.iceGatheringState = state; pc.onicegatheringstatechange() }
    return { conn, pc, gathering, found: (n) => pc.onicecandidate({ candidate: { candidate: `candidate:${n}`, sdpMid: '0' } }) }
  }
  const candidate = (n) => ({ candidate: `candidate:${n}`, sdpMid: '0', sdpMLineIndex: null })

  it('waits for all of them, also for those that came before the call, and after an ICE restart for the new ones', async () => {
    const { conn, pc, gathering, found } = await start()
    gathering('gathering')
    found(1)
    const all = conn.gatherCandidates()
    found(2)
    pc.onicecandidate({ candidate: { candidate: '' } })
    gathering('complete')
    assert.deepEqual(await all, { candidates: [candidate(1), candidate(2)], complete: true })
    assert.deepEqual(await conn.gatherCandidates(), { candidates: [candidate(1), candidate(2)], complete: true })
    gathering('gathering')
    found(3)
    pc.onicecandidate({ candidate: null })
    assert.deepEqual(await conn.gatherCandidates(), { candidates: [candidate(3)], complete: true })
    conn.close()
  })

  it('waits for the candidates that the local description has, when the state says `complete` before their events come', async () => {
    const { conn, pc, gathering, found } = await start()
    pc.localDescription = { sdp: 'v=0\r\na=candidate:1\r\na=candidate:2\r\n' }
    gathering('complete')
    const all = conn.gatherCandidates()
    found(1)
    assert.equal(await Promise.race([all, new Promise((r) => setTimeout(r, 10, 'waits'))]), 'waits')
    found(2)
    assert.deepEqual(await all, { candidates: [candidate(1), candidate(2)], complete: true })
    conn.close()
  })

  it('gives those that are known when the time is over, and rejects when the connection is closed', async () => {
    const { conn, found } = await start()
    found(1)
    assert.deepEqual(await conn.gatherCandidates({ timeoutMs: 20 }), { candidates: [candidate(1)], complete: false })
    const waits = conn.gatherCandidates()
    conn.close()
    await assert.rejects(waits, /closed/i)
  })

  /** Connections whose descriptions have an ICE generation, and which gather for each new one once `setLocalDescription()` is done. */
  const withGenerations = async (run, { restarts = true, early = false } = {}) => {
    const { RTCPeerConnection } = globalThis
    const made = []
    globalThis.RTCPeerConnection = class extends RTCPeerConnection {
      generation = 0
      #describe(type) {
        if (restarts || this.generation === 0) this.generation += 1
        return { type, sdp: `v=0\r\na=ice-ufrag:g${this.generation}\r\n` }
      }
      constructor(...args) { super(...args); made.push(this) }
      async createOffer() { return this.#describe('offer') }
      async createAnswer() { return this.#describe('answer') }
      async setLocalDescription(description) {
        const isNew = description.sdp !== this.localDescription?.sdp && !(this.localDescription && !restarts)
        this.localDescription = description
        if (isNew && early) this.#gather()
        else if (isNew) setTimeout(() => this.#gather(), 5)
      }
      async setRemoteDescription() {}
      #gather() {
        this.iceGatheringState = 'gathering'
        this.onicegatheringstatechange?.()
        this.onicecandidate?.({ candidate: { candidate: `candidate:${this.generation}`, sdpMid: '0' } })
        this.iceGatheringState = 'complete'
        this.onicegatheringstatechange?.()
        this.onicecandidate?.({ candidate: null })
      }
    }
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b', iceServers: [] })
    try { await run(conn, made) } finally { globalThis.RTCPeerConnection = RTCPeerConnection; conn.close() }
  }
  const theirs = (n) => ({ type: 'offer', sdp: `v=0\r\na=ice-ufrag:theirs${n}\r\n`, ...(n > 1 ? { renegotiation: true } : {}) })

  for (const early of [false, true]) {
    it(`after an ICE restart, waits for the new candidates when gathering starts ${early ? 'before' : 'after'} the description is set (#766)`, async () => {
      await withGenerations(async (conn) => {
        await conn.createOffer()
        assert.deepEqual(await conn.gatherCandidates(), { candidates: [candidate(1)], complete: true })
        await conn.reconnect({ force: true })
        assert.deepEqual(await conn.gatherCandidates(), { candidates: [candidate(2)], complete: true })
      }, { early })
      await withGenerations(async (conn) => {
        for (const n of [1, 2, 3]) {
          await conn.handleOffer(theirs(n))
          assert.deepEqual(await conn.gatherCandidates(), { candidates: [candidate(n)], complete: true })
        }
      }, { early })
    })
  }

  it('does not wait after a renegotiation that keeps the ICE generation (#766)', async () => {
    await withGenerations(async (conn) => {
      await conn.handleOffer(theirs(1))
      await conn.gatherCandidates()
      await conn.handleOffer(theirs(2))
      assert.deepEqual(await conn.gatherCandidates({ timeoutMs: 50 }), { candidates: [candidate(1)], complete: true })
    }, { restarts: false })
  })

  it('gives those of the connection before again after abandonOffer() (#766)', async () => {
    const { RTCPeerConnection } = globalThis
    const made = []
    globalThis.RTCPeerConnection = class extends RTCPeerConnection { constructor(...args) { super(...args); made.push(this) } }
    const [a, b] = [['a', 'b'], ['b', 'a']].map(([localPodId, remotePodId]) => new WebRTCPeerConnection({ localPodId, remotePodId, iceServers: [] }))
    try {
      await a.handleAnswer(await b.handleOffer(await a.createOffer()))
      for (let i = 0; i < 200 && !a.isOpen; i += 1) await new Promise((r) => setTimeout(r, 5))
      assert.equal(a.isOpen, true)
      const found = (pc, n) => { pc.onicecandidate({ candidate: { candidate: `candidate:${n}`, sdpMid: '0' } }); pc.onicecandidate({ candidate: null }) }
      found(made[0], 1)
      await a.createOffer()
      found(made.at(-1), 2)
      assert.deepEqual(await a.gatherCandidates(), { candidates: [candidate(2)], complete: true })
      assert.equal(a.abandonOffer(), true)
      assert.deepEqual(await a.gatherCandidates(), { candidates: [candidate(1)], complete: true })
    } finally { globalThis.RTCPeerConnection = RTCPeerConnection; a.close(); b.close() }
  })
})

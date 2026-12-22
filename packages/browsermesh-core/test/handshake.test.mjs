// Run with: node --import ./test/_setup-globals.mjs --test test/handshake.test.mjs
import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'

// Polyfill crypto if needed (Node has it, but ensure getRandomValues + randomUUID)
if (typeof globalThis.crypto === 'undefined') {
  const { webcrypto } = await import('node:crypto')
  globalThis.crypto = webcrypto
}
if (typeof globalThis.crypto.getRandomValues !== 'function') {
  const { webcrypto } = await import('node:crypto')
  globalThis.crypto.getRandomValues = (arr) => webcrypto.getRandomValues(arr)
}
if (typeof globalThis.crypto.randomUUID !== 'function') {
  const { webcrypto } = await import('node:crypto')
  globalThis.crypto.randomUUID = () => webcrypto.randomUUID()
}

// Polyfill btoa/atob for Node if needed
if (typeof globalThis.btoa !== 'function') {
  globalThis.btoa = (str) => Buffer.from(str, 'binary').toString('base64')
}
if (typeof globalThis.atob !== 'function') {
  globalThis.atob = (b64) => Buffer.from(b64, 'base64').toString('binary')
}

import {
  SignalingClient,
  DirectInputHandshake,
  HandshakeCoordinator,
  toBase64Url,
  fromBase64Url,
  TOKEN_TTL_MS,
  DEFAULT_TIMEOUT_MS,
} from '../src/handshake.mjs'

// ---------------------------------------------------------------------------
// Mock WebSocket
// ---------------------------------------------------------------------------

class MockWebSocket {
  constructor(url) {
    this.url = url
    this.readyState = 0 // CONNECTING
    this.sent = []
    this._listeners = {}
    // Auto-open after microtask
    Promise.resolve().then(() => {
      this.readyState = 1 // OPEN
      this._fire('open', {})
    })
  }
  send(data) { this.sent.push(JSON.parse(data)) }
  close() { this.readyState = 3; this._fire('close', {}) }
  addEventListener(ev, cb) { (this._listeners[ev] ??= []).push(cb) }
  removeEventListener(ev, cb) { this._listeners[ev] = (this._listeners[ev] || []).filter(c => c !== cb) }
  _fire(ev, data) { for (const cb of this._listeners[ev] || []) cb(data) }
  _receive(data) { this._fire('message', { data: JSON.stringify(data) }) }
}
MockWebSocket.OPEN = 1
MockWebSocket.CLOSED = 3

// ---------------------------------------------------------------------------
// Mock TransportFactory
// ---------------------------------------------------------------------------

function createMockTransportFactory(overrides = {}) {
  return {
    async negotiate(localPodId, remotePodId, signaler, endpointOpts) {
      return overrides.transport || createDefaultMockTransport()
    },
    async create(type, opts) {
      const transport = overrides.transport || createDefaultMockTransport(type)
      if (overrides.handleOffer) transport.handleOffer = overrides.handleOffer
      return transport
    },
  }
}

/**
 * Shaped like the real transports negotiate()/create() hand back: created
 * but NOT yet connected, matching TransportFactory.negotiate()'s own
 * docstring. connect() is what actually flips it to connected -- a mock
 * that started life as `connected: true` would silently hide a caller that
 * never invokes connect() at all (see #167).
 */
function createDefaultMockTransport(type = 'webrtc') {
  return {
    type,
    connected: false,
    async connect() {
      this.connected = true
    },
  }
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

describe('TOKEN_TTL_MS', () => {
  it('equals 300000 (5 minutes)', () => {
    assert.equal(TOKEN_TTL_MS, 300000)
  })
})

describe('DEFAULT_TIMEOUT_MS', () => {
  it('equals 30000 (30 seconds)', () => {
    assert.equal(DEFAULT_TIMEOUT_MS, 30000)
  })
})

// ---------------------------------------------------------------------------
// toBase64Url / fromBase64Url
// ---------------------------------------------------------------------------

describe('toBase64Url / fromBase64Url', () => {
  it('round-trips arbitrary bytes', () => {
    const input = new Uint8Array([0, 1, 127, 128, 255, 42, 99])
    const encoded = toBase64Url(input)
    const decoded = fromBase64Url(encoded)
    assert.deepEqual(decoded, input)
  })

  it('round-trips empty array', () => {
    const input = new Uint8Array(0)
    const encoded = toBase64Url(input)
    const decoded = fromBase64Url(encoded)
    assert.deepEqual(decoded, input)
  })

  it('produces known values without padding or + or /', () => {
    // btoa of [251, 239] = "+/8" in standard base64 -> "-_8" in base64url
    const input = new Uint8Array([251, 239, 255])
    const encoded = toBase64Url(input)
    assert.ok(!encoded.includes('+'), 'should not contain +')
    assert.ok(!encoded.includes('/'), 'should not contain /')
    assert.ok(!encoded.includes('='), 'should not contain =')
    const decoded = fromBase64Url(encoded)
    assert.deepEqual(decoded, input)
  })
})

// ---------------------------------------------------------------------------
// SignalingClient
// ---------------------------------------------------------------------------

describe('SignalingClient', () => {
  /** @type {SignalingClient} */
  let client
  /** @type {MockWebSocket|null} */
  let lastWs

  beforeEach(() => {
    lastWs = null
    const WsCtor = function (url) {
      const ws = new MockWebSocket(url)
      lastWs = ws
      return ws
    }
    client = new SignalingClient({
      url: 'wss://signal.example.com',
      localPodId: 'pod-local',
      _WebSocket: WsCtor,
    })
  })

  it('throws if localPodId is missing', () => {
    assert.throws(
      () => new SignalingClient({ url: 'wss://x' }),
      /localPodId is required/,
    )
  })

  it('connect sends a register message', async () => {
    await client.connect()
    assert.ok(lastWs)
    assert.equal(lastWs.sent.length, 1)
    const reg = lastWs.sent[0]
    assert.equal(reg.type, 'register')
    assert.equal(reg.podId, 'pod-local')
    assert.equal(reg.from, 'pod-local')
    assert.equal(reg.target, null)
  })

  it('connected returns true after connect', async () => {
    assert.equal(client.connected, false)
    await client.connect()
    assert.equal(client.connected, true)
  })

  it('sendOffer sends correct JSON', async () => {
    await client.connect()
    client.sendOffer('pod-remote', { sdp: 'offer-sdp' })
    const msg = lastWs.sent.find(m => m.type === 'offer')
    assert.ok(msg)
    assert.equal(msg.from, 'pod-local')
    // Regression: the real deployed signaling server forwards by
    // "target", not "to" -- a `to` field is silently ignored server-side.
    assert.equal(msg.target, 'pod-remote')
    assert.deepEqual(msg.offer, { sdp: 'offer-sdp' })
  })

  it('sendAnswer sends correct JSON', async () => {
    await client.connect()
    client.sendAnswer('pod-remote', { sdp: 'answer-sdp' })
    const msg = lastWs.sent.find(m => m.type === 'answer')
    assert.ok(msg)
    assert.equal(msg.target, 'pod-remote')
    assert.deepEqual(msg.answer, { sdp: 'answer-sdp' })
  })

  it('sendIceCandidate sends correct JSON', async () => {
    await client.connect()
    client.sendIceCandidate('pod-remote', { candidate: 'c1' })
    const msg = lastWs.sent.find(m => m.type === 'ice-candidate')
    assert.ok(msg)
    assert.equal(msg.target, 'pod-remote')
    assert.deepEqual(msg.candidate, { candidate: 'c1' })
  })

  // Regression: incoming forwarded messages carry the real server's own
  // "source" field (stamped from the authenticated WebSocket connection
  // the message actually arrived on), not a self-declared "from" --
  // matches browsermesh-servers/signaling's real forwarding shape
  // (`send(targetWs, { ...payload, source: podId })`).
  it('onOffer fires when offer message received', async () => {
    await client.connect()
    const received = []
    client.onOffer((data, fromPodId) => received.push({ data, fromPodId }))
    lastWs._receive({ type: 'offer', source: 'pod-A', offer: { sdp: 'o1' } })
    assert.equal(received.length, 1)
    assert.equal(received[0].fromPodId, 'pod-A')
    assert.deepEqual(received[0].data.offer, { sdp: 'o1' })
  })

  it('onAnswer fires when answer message received', async () => {
    await client.connect()
    const received = []
    client.onAnswer((data, fromPodId) => received.push({ data, fromPodId }))
    lastWs._receive({ type: 'answer', source: 'pod-B', answer: { sdp: 'a1' } })
    assert.equal(received.length, 1)
    assert.equal(received[0].fromPodId, 'pod-B')
  })

  it('prefers the server-verified "source" field over a self-declared "from"', async () => {
    await client.connect()
    const received = []
    client.onOffer((data, fromPodId) => received.push(fromPodId))
    // A malicious/buggy peer could put anything in `from` -- the server
    // never validates it before forwarding. `source` is the server's
    // own, trustworthy attribution and must win.
    lastWs._receive({ type: 'offer', source: 'pod-real', from: 'pod-spoofed', offer: {} })
    assert.deepEqual(received, ['pod-real'])
  })

  it('onIceCandidate fires when ice-candidate message received', async () => {
    await client.connect()
    const received = []
    client.onIceCandidate((data, fromPodId) => received.push({ data, fromPodId }))
    lastWs._receive({ type: 'ice-candidate', source: 'pod-C', candidate: { c: 1 } })
    assert.equal(received.length, 1)
    assert.equal(received[0].fromPodId, 'pod-C')
  })

  it('disconnect closes WS and sets connected to false', async () => {
    await client.connect()
    assert.equal(client.connected, true)
    client.disconnect()
    assert.equal(client.connected, false)
    assert.equal(lastWs.readyState, 3) // CLOSED
  })

  it('send throws when not connected', () => {
    assert.throws(
      () => client.send('pod-x', 'test', {}),
      /not connected/,
    )
  })

  it('on/off manages event listeners', async () => {
    await client.connect()
    const calls = []
    const cb = (data) => calls.push(data)
    client.on('custom', cb)
    lastWs._receive({ type: 'custom', from: 'pod-X', value: 1 })
    assert.equal(calls.length, 1)

    client.off('custom', cb)
    lastWs._receive({ type: 'custom', from: 'pod-X', value: 2 })
    assert.equal(calls.length, 1) // no new call
  })

  it('on / onOffer / onAnswer / onIceCandidate return an unsubscribe function', async () => {
    await client.connect()
    const seen = []
    const offs = [
      client.on('custom', () => seen.push('custom')),
      client.onOffer(() => seen.push('offer')),
      client.onAnswer(() => seen.push('answer')),
      client.onIceCandidate(() => seen.push('ice')),
    ]
    for (const off of offs) assert.equal(typeof off, 'function')
    const fire = () => {
      lastWs._receive({ type: 'custom', from: 'pod-X' })
      lastWs._receive({ type: 'offer', source: 'pod-X', offer: {} })
      lastWs._receive({ type: 'answer', source: 'pod-X', answer: {} })
      lastWs._receive({ type: 'ice-candidate', source: 'pod-X', candidate: {} })
    }
    fire()
    assert.deepEqual(seen, ['custom', 'offer', 'answer', 'ice'])
    for (const off of offs) off()
    fire()
    assert.equal(seen.length, 4, 'nothing delivered after unsubscribing')
  })

  it('connect throws when no URL configured', async () => {
    const noUrl = new SignalingClient({
      localPodId: 'pod-local',
      _WebSocket: MockWebSocket,
    })
    await assert.rejects(() => noUrl.connect(), /No signaling URL/)
  })
})

// ---------------------------------------------------------------------------
// DirectInputHandshake
// ---------------------------------------------------------------------------

describe('DirectInputHandshake', () => {
  const fakePublicKey = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])
  let handshake

  beforeEach(() => {
    handshake = new DirectInputHandshake({
      localPodId: 'pod-local',
      getPublicKeyBytes: async () => fakePublicKey,
      signalingUrl: 'wss://signal.example.com',
      iceServers: [{ urls: 'stun:stun.example.com' }],
    })
  })

  it('throws if localPodId is missing', () => {
    assert.throws(
      () => new DirectInputHandshake({ getPublicKeyBytes: async () => new Uint8Array(0) }),
      /localPodId is required/,
    )
  })

  it('throws if getPublicKeyBytes is missing', () => {
    assert.throws(
      () => new DirectInputHandshake({ localPodId: 'pod-1' }),
      /getPublicKeyBytes is required/,
    )
  })

  it('generateToken produces valid structure', async () => {
    const token = await handshake.generateToken()
    assert.equal(token.podId, 'pod-local')
    assert.equal(typeof token.publicKey, 'string')
    assert.ok(token.publicKey.length > 0)
    assert.equal(typeof token.nonce, 'string')
    assert.ok(token.nonce.length > 0)
    assert.equal(typeof token.timestamp, 'number')
    assert.ok(token.timestamp <= Date.now())
    assert.equal(token.signalingUrl, 'wss://signal.example.com')
    assert.deepEqual(token.iceServers, [{ urls: 'stun:stun.example.com' }])
  })

  it('generateToken public key round-trips through base64url', async () => {
    const token = await handshake.generateToken()
    const decoded = fromBase64Url(token.publicKey)
    assert.deepEqual(decoded, fakePublicKey)
  })

  it('encodeToken / decodeToken round-trip', async () => {
    const token = await handshake.generateToken()
    const encoded = handshake.encodeToken(token)
    assert.equal(typeof encoded, 'string')
    assert.ok(encoded.length > 0)
    const decoded = DirectInputHandshake.decodeToken(encoded)
    assert.deepEqual(decoded, token)
  })

  it('validateToken accepts a valid token', async () => {
    const token = await handshake.generateToken()
    // Change podId so it's not self
    token.podId = 'pod-remote'
    const result = handshake.validateToken(token)
    assert.deepEqual(result, { valid: true })
  })

  it('validateToken rejects missing podId', () => {
    const result = handshake.validateToken({ publicKey: 'abc', nonce: 'def', timestamp: Date.now() })
    assert.equal(result.valid, false)
    assert.ok(result.error.includes('podId'))
  })

  it('validateToken rejects missing publicKey', () => {
    const result = handshake.validateToken({ podId: 'pod-remote', nonce: 'def', timestamp: Date.now() })
    assert.equal(result.valid, false)
    assert.ok(result.error.includes('publicKey'))
  })

  it('validateToken rejects expired token', () => {
    const token = {
      podId: 'pod-remote',
      publicKey: 'abc',
      nonce: 'def',
      timestamp: Date.now() - TOKEN_TTL_MS - 1000,
    }
    const result = handshake.validateToken(token)
    assert.equal(result.valid, false)
    assert.ok(result.error.includes('expired'))
  })

  it('validateToken rejects missing timestamp', () => {
    const result = handshake.validateToken({ podId: 'pod-remote', publicKey: 'abc', nonce: 'def' })
    assert.equal(result.valid, false)
    assert.ok(result.error.includes('timestamp'))
  })

  it('validateToken rejects future timestamp', () => {
    const token = {
      podId: 'pod-remote',
      publicKey: 'abc',
      nonce: 'def',
      timestamp: Date.now() + 60_000, // 60s in future, beyond 30s tolerance
    }
    const result = handshake.validateToken(token)
    assert.equal(result.valid, false)
    assert.ok(result.error.includes('future'))
  })

  it('validateToken accepts slight clock skew', () => {
    const token = {
      podId: 'pod-remote',
      publicKey: 'abc',
      nonce: 'def',
      timestamp: Date.now() + 10_000, // 10s in future, within 30s tolerance
    }
    const result = handshake.validateToken(token)
    assert.deepEqual(result, { valid: true })
  })

  it('validateToken rejects self-connection', async () => {
    const token = await handshake.generateToken()
    // token.podId === 'pod-local' which matches localPodId
    const result = handshake.validateToken(token)
    assert.equal(result.valid, false)
    assert.ok(result.error.includes('self'))
  })

  it('generateQRDataURL returns encoded string', async () => {
    const token = await handshake.generateToken()
    const qr = await handshake.generateQRDataURL(token)
    assert.equal(typeof qr, 'string')
    assert.ok(qr.length > 0)
    // Should be the same as encodeToken
    const expected = handshake.encodeToken(token)
    assert.equal(qr, expected)
  })

  it('omits signalingUrl and iceServers when not provided', async () => {
    const minimal = new DirectInputHandshake({
      localPodId: 'pod-minimal',
      getPublicKeyBytes: async () => new Uint8Array([9, 10]),
    })
    const token = await minimal.generateToken()
    assert.equal(token.signalingUrl, undefined)
    assert.equal(token.iceServers, undefined)
  })

  // -- Single-use enforcement (replay) --------------------------------------

  it('validateToken rejects a token that has already been redeemed', async () => {
    const token = await handshake.generateToken()
    token.podId = 'pod-remote'

    assert.deepEqual(handshake.validateToken(token), { valid: true })

    const second = handshake.validateToken(token)
    assert.equal(second.valid, false)
    assert.ok(second.error.includes('already used'), `unexpected error: ${second.error}`)
  })

  it('validateToken rejects a token replayed from its encoded bytes', async () => {
    // The attacker's actual capability: they hold the QR/clipboard string,
    // not the object. Re-decoding must not launder it into a fresh token.
    const token = await handshake.generateToken()
    token.podId = 'pod-remote'
    const encoded = handshake.encodeToken(token)

    const results = []
    for (let i = 0; i < 5; i++) {
      results.push(handshake.validateToken(DirectInputHandshake.decodeToken(encoded)))
    }

    assert.equal(results[0].valid, true, 'first redemption should succeed')
    for (let i = 1; i < results.length; i++) {
      assert.equal(results[i].valid, false, `redemption ${i + 1} should be rejected`)
      assert.ok(results[i].error.includes('already used'))
    }
  })

  it('validateToken with consume:false leaves the token redeemable', async () => {
    const token = await handshake.generateToken()
    token.podId = 'pod-remote'

    assert.deepEqual(handshake.validateToken(token, { consume: false }), { valid: true })
    assert.equal(handshake.consumedTokenCount, 0)
    // Still spendable, exactly once.
    assert.deepEqual(handshake.validateToken(token), { valid: true })
    assert.equal(handshake.validateToken(token).valid, false)
  })

  it('replay set is scoped per issuing pod, so distinct pods may reuse a nonce', async () => {
    const a = await handshake.generateToken()
    a.podId = 'pod-remote-a'
    const b = { ...a, podId: 'pod-remote-b' }

    assert.deepEqual(handshake.validateToken(a), { valid: true })
    assert.deepEqual(handshake.validateToken(b), { valid: true })
    assert.equal(handshake.validateToken(a).valid, false)
  })

  it('a token rejected for another reason is not recorded as consumed', async () => {
    const expired = {
      podId: 'pod-remote',
      publicKey: 'abc',
      nonce: 'nonce-expired',
      timestamp: Date.now() - TOKEN_TTL_MS - 1000,
    }
    assert.equal(handshake.validateToken(expired).valid, false)
    assert.equal(handshake.consumedTokenCount, 0)
  })

  it('consumed nonces age out once past the token TTL', async () => {
    const token = await handshake.generateToken()
    token.podId = 'pod-remote'
    assert.deepEqual(handshake.validateToken(token), { valid: true })
    assert.equal(handshake.consumedTokenCount, 1)

    // Advance past the entry's expiry without waiting five real minutes.
    const realNow = Date.now
    try {
      Date.now = () => realNow() + TOKEN_TTL_MS + 1
      assert.equal(handshake.consumedTokenCount, 0)
    } finally {
      Date.now = realNow
    }
  })

  it('replay set is bounded by maxConsumedNonces', async () => {
    const capped = new DirectInputHandshake({
      localPodId: 'pod-local',
      getPublicKeyBytes: async () => fakePublicKey,
      maxConsumedNonces: 4,
    })
    for (let i = 0; i < 50; i++) {
      const t = { podId: 'pod-remote', publicKey: 'abc', nonce: `n${i}`, timestamp: Date.now() }
      assert.equal(capped.validateToken(t).valid, true)
    }
    assert.ok(capped.consumedTokenCount <= 4, `set grew to ${capped.consumedTokenCount}`)
  })

  it('forgetConsumedTokens clears the replay set', async () => {
    const token = await handshake.generateToken()
    token.podId = 'pod-remote'
    assert.equal(handshake.validateToken(token).valid, true)
    assert.equal(handshake.validateToken(token).valid, false)
    handshake.forgetConsumedTokens()
    assert.equal(handshake.validateToken(token).valid, true)
  })
})

// ---------------------------------------------------------------------------
// HandshakeCoordinator
// ---------------------------------------------------------------------------

describe('HandshakeCoordinator', () => {
  it('throws if localPodId is missing', () => {
    assert.throws(
      () => new HandshakeCoordinator({}),
      /localPodId is required/,
    )
  })

  it('constructs with minimal args', () => {
    const coord = new HandshakeCoordinator({ localPodId: 'pod-local' })
    assert.equal(coord.connected, false)
  })

  it('connected delegates to signaling client', async () => {
    let lastWs
    const WsCtor = function (url) {
      const ws = new MockWebSocket(url)
      lastWs = ws
      return ws
    }
    const signaler = new SignalingClient({
      url: 'wss://signal.test',
      localPodId: 'pod-local',
      _WebSocket: WsCtor,
    })
    const coord = new HandshakeCoordinator({
      localPodId: 'pod-local',
      signalingClient: signaler,
    })
    assert.equal(coord.connected, false)
    await signaler.connect()
    assert.equal(coord.connected, true)
    signaler.disconnect()
    assert.equal(coord.connected, false)
  })

  it('connectToPeer with mock transport factory', async () => {
    let lastWs
    const WsCtor = function (url) {
      const ws = new MockWebSocket(url)
      lastWs = ws
      return ws
    }
    const signaler = new SignalingClient({
      url: 'wss://signal.test',
      localPodId: 'pod-local',
      _WebSocket: WsCtor,
    })
    await signaler.connect()

    // Shaped like the real WebRTCTransport negotiate() hands back: created
    // but unconnected until connect() is actually awaited (#167 -- the
    // prior version of this test used a transport that claimed
    // `connected: true` from creation, which hid connectToPeer() never
    // calling connect() at all).
    let connectCalled = false
    const mockTransport = {
      type: 'webrtc',
      connected: false,
      async connect() {
        connectCalled = true
        this.connected = true
      },
    }
    const factory = createMockTransportFactory({ transport: mockTransport })

    const coord = new HandshakeCoordinator({
      localPodId: 'pod-local',
      signalingClient: signaler,
      transportFactory: factory,
    })

    const result = await coord.connectToPeer('pod-remote')
    assert.ok(connectCalled, 'connectToPeer must await transport.connect() before adopting the session')
    assert.equal(result.transport, mockTransport)
    assert.equal(result.transport.connected, true)
    assert.equal(result.sessionInfo.localPodId, 'pod-local')
    assert.equal(result.sessionInfo.remotePodId, 'pod-remote')
    assert.equal(result.sessionInfo.transportType, 'webrtc')
    assert.equal(typeof result.sessionInfo.establishedAt, 'number')
    signaler.disconnect()
  })

  it('acceptConnection with mock transport', async () => {
    let lastWs
    const WsCtor = function (url) {
      const ws = new MockWebSocket(url)
      lastWs = ws
      return ws
    }
    const signaler = new SignalingClient({
      url: 'wss://signal.test',
      localPodId: 'pod-local',
      _WebSocket: WsCtor,
    })
    await signaler.connect()

    let handleOfferCalled = false
    const mockTransport = { type: 'webrtc', connected: true }
    const factory = createMockTransportFactory({
      transport: mockTransport,
      handleOffer: async (offer) => { handleOfferCalled = true },
    })

    const coord = new HandshakeCoordinator({
      localPodId: 'pod-local',
      signalingClient: signaler,
      transportFactory: factory,
    })

    const result = await coord.acceptConnection('pod-remote', { sdp: 'offer-sdp' })
    assert.equal(result.transport.type, 'webrtc')
    assert.equal(result.sessionInfo.remotePodId, 'pod-remote')
    assert.ok(handleOfferCalled)
    signaler.disconnect()
  })

  it('onIncomingConnection callback fires on signaling offer', async () => {
    let lastWs
    const WsCtor = function (url) {
      const ws = new MockWebSocket(url)
      lastWs = ws
      return ws
    }
    const signaler = new SignalingClient({
      url: 'wss://signal.test',
      localPodId: 'pod-local',
      _WebSocket: WsCtor,
    })
    await signaler.connect()

    const coord = new HandshakeCoordinator({
      localPodId: 'pod-local',
      signalingClient: signaler,
    })

    const incoming = []
    coord.onIncomingConnection((data) => incoming.push(data))

    // Simulate an incoming offer via the signaling WebSocket
    lastWs._receive({ type: 'offer', from: 'pod-initiator', offer: { sdp: 'remote-offer' } })

    assert.equal(incoming.length, 1)
    assert.equal(incoming[0].remotePodId, 'pod-initiator')
    assert.deepEqual(incoming[0].offer, { sdp: 'remote-offer' })
    signaler.disconnect()
  })

  it('connectViaToken uses existing signaling client', async () => {
    let lastWs
    const WsCtor = function (url) {
      const ws = new MockWebSocket(url)
      lastWs = ws
      return ws
    }
    const signaler = new SignalingClient({
      url: 'wss://signal.test',
      localPodId: 'pod-local',
      _WebSocket: WsCtor,
    })
    await signaler.connect()

    const mockTransport = { type: 'webrtc', connected: true }
    const factory = createMockTransportFactory({ transport: mockTransport })

    const coord = new HandshakeCoordinator({
      localPodId: 'pod-local',
      signalingClient: signaler,
      transportFactory: factory,
    })

    const token = {
      podId: 'pod-remote',
      publicKey: 'abc123',
      nonce: 'deadbeef',
      timestamp: Date.now(),
      iceServers: [{ urls: 'stun:stun.example.com' }],
    }

    const result = await coord.connectViaToken(token)
    assert.equal(result.transport, mockTransport)
    assert.equal(result.sessionInfo.remotePodId, 'pod-remote')
    assert.equal(result.sessionInfo.viaToken, true)
    assert.equal(result.sessionInfo.transportType, 'webrtc')
    signaler.disconnect()
  })

  // -- Signaler lifetime on the token path ----------------------------------
  //
  // connectViaToken() builds its own SignalingClient from token.signalingUrl
  // via globalThis.WebSocket, so these swap the global for the duration.

  /**
   * Run fn with globalThis.WebSocket stubbed by MockWebSocket, capturing the
   * sockets that get built. Restores the real global afterwards.
   */
  async function withMockGlobalWebSocket(fn) {
    const real = globalThis.WebSocket
    const sockets = []
    globalThis.WebSocket = function (url) {
      const ws = new MockWebSocket(url)
      sockets.push(ws)
      return ws
    }
    try {
      return await fn(sockets)
    } finally {
      globalThis.WebSocket = real
    }
  }

  /**
   * A transport shaped like the real ones: created by negotiate() but NOT yet
   * connected, so the signaling channel still has the whole offer/answer/ICE
   * exchange left to carry. connect() is where it first needs the signaler.
   */
  function createUnconnectedTransport() {
    const closeCbs = []
    return {
      type: 'webrtc',
      signalerAtConnect: null,
      signaler: null,
      onClose(cb) { closeCbs.push(cb) },
      close() { for (const cb of closeCbs) cb() },
      async connect() {
        this.signalerAtConnect = this.signaler ? this.signaler.connected : null
        this.signaler.sendOffer('pod-remote', { type: 'offer', sdp: 'v=0' })
      },
    }
  }

  it('connectViaToken keeps its signaler open until the transport closes', async () => {
    await withMockGlobalWebSocket(async () => {
      const transport = createUnconnectedTransport()
      const factory = {
        async negotiate(localPodId, remotePodId, signaler) {
          // Mirrors TransportFactory.negotiate: "returns the first
          // successfully created (but not yet connected) transport".
          transport.signaler = signaler
          return transport
        },
        async create() { return transport },
      }
      const coord = new HandshakeCoordinator({ localPodId: 'pod-local', transportFactory: factory })
      const token = {
        podId: 'pod-remote',
        publicKey: 'abc123',
        nonce: 'deadbeef',
        timestamp: Date.now(),
        signalingUrl: 'wss://signal.test',
      }

      const result = await coord.connectViaToken(token)
      assert.ok(result.signaler, 'a signaler this call created should be handed back')
      assert.equal(result.signaler.connected, true, 'signaler must still be open after negotiate()')

      // The offer is the first thing that actually needs the channel.
      await transport.connect()
      assert.equal(transport.signalerAtConnect, true, 'signaler was closed before the offer was sent')

      // And it is torn down with the transport, not before it.
      transport.close()
      assert.equal(result.signaler.connected, false, 'signaler should be disconnected on transport close')
    })
  })

  it('connectViaToken hands back the signaler when the transport has no onClose', async () => {
    await withMockGlobalWebSocket(async () => {
      const bare = { type: 'webrtc' } // no onClose hook
      const factory = { async negotiate() { return bare }, async create() { return bare } }
      const logs = []
      const coord = new HandshakeCoordinator({
        localPodId: 'pod-local',
        transportFactory: factory,
        onLog: (level, msg) => logs.push(msg),
      })
      const token = {
        podId: 'pod-remote', publicKey: 'abc', nonce: 'n1',
        timestamp: Date.now(), signalingUrl: 'wss://signal.test',
      }

      const result = await coord.connectViaToken(token)
      assert.equal(result.signaler.connected, true)
      assert.ok(logs.some(m => m.includes('no onClose')), `expected a warning, got: ${logs.join(' | ')}`)
      result.signaler.disconnect()
    })
  })

  it('connectViaToken does not disconnect a signaling client it did not create', async () => {
    const signaler = new SignalingClient({
      url: 'wss://signal.test',
      localPodId: 'pod-local',
      _WebSocket: MockWebSocket,
    })
    await signaler.connect()

    const transport = createUnconnectedTransport()
    const factory = {
      async negotiate(l, r, s) { transport.signaler = s; return transport },
      async create() { return transport },
    }
    const coord = new HandshakeCoordinator({
      localPodId: 'pod-local',
      signalingClient: signaler,
      transportFactory: factory,
    })
    const token = { podId: 'pod-remote', publicKey: 'abc', nonce: 'n2', timestamp: Date.now() }

    const result = await coord.connectViaToken(token)
    assert.equal(result.signaler, null, 'a borrowed signaler is not ours to hand back')
    assert.equal(signaler.connected, true)

    // Closing the transport must not close a channel we do not own.
    transport.close()
    assert.equal(signaler.connected, true)
    signaler.disconnect()
  })

  it('connectToPeer throws without transport factory', async () => {
    const coord = new HandshakeCoordinator({ localPodId: 'pod-local' })
    await assert.rejects(
      () => coord.connectToPeer('pod-remote'),
      /TransportFactory is required/,
    )
  })

  it('connectToPeer throws without signaling client', () => {
    const factory = createMockTransportFactory()
    const coord = new HandshakeCoordinator({
      localPodId: 'pod-local',
      transportFactory: factory,
    })
    assert.rejects(
      () => coord.connectToPeer('pod-remote'),
      /SignalingClient is required/,
    )
  })

  it('a token with no signalingUrl cannot connect — the exchange is key-only', async () => {
    // Pins what the DirectInputHandshake docstring now says: the token
    // carries identity, not an offer, so a signaling channel is still
    // required. If a future change puts SDP in the token this test should
    // fail and be rewritten, deliberately.
    const handshake = new DirectInputHandshake({
      localPodId: 'pod-local',
      getPublicKeyBytes: async () => new Uint8Array(32).fill(7),
    })
    const token = await handshake.generateToken()
    assert.deepEqual(
      Object.keys(token).sort(),
      ['nonce', 'podId', 'publicKey', 'timestamp'],
      'token gained or lost a field; the docstring describes its contents',
    )
    assert.equal(token.sdp, undefined, 'no SDP offer in the token')

    const coord = new HandshakeCoordinator({
      localPodId: 'pod-other',
      transportFactory: createMockTransportFactory(),
    })
    await assert.rejects(
      () => coord.connectViaToken(token),
      /No signaling channel available/,
    )
  })

  it('connectViaToken throws without transport factory', async () => {
    const coord = new HandshakeCoordinator({ localPodId: 'pod-local' })
    const token = { podId: 'pod-remote', publicKey: 'x', nonce: 'y', timestamp: Date.now() }
    await assert.rejects(
      () => coord.connectViaToken(token),
      /TransportFactory is required/,
    )
  })

  it('on/off manages event listeners', async () => {
    let lastWs
    const WsCtor = function (url) {
      const ws = new MockWebSocket(url)
      lastWs = ws
      return ws
    }
    const signaler = new SignalingClient({
      url: 'wss://signal.test',
      localPodId: 'pod-local',
      _WebSocket: WsCtor,
    })
    await signaler.connect()

    const mockTransport = { type: 'webrtc', connected: true }
    const factory = createMockTransportFactory({ transport: mockTransport })

    const coord = new HandshakeCoordinator({
      localPodId: 'pod-local',
      signalingClient: signaler,
      transportFactory: factory,
    })

    const events = []
    const cb = (data) => events.push(data)
    coord.on('connected', cb)

    await coord.connectToPeer('pod-remote')
    assert.equal(events.length, 1)
    assert.equal(events[0].remotePodId, 'pod-remote')

    coord.off('connected', cb)
    await coord.connectToPeer('pod-remote-2')
    assert.equal(events.length, 1) // no new event

    signaler.disconnect()
  })
})

// ---------------------------------------------------------------------------
// Glare: simultaneous bidirectional connectToPeer() (#202)
// ---------------------------------------------------------------------------

/**
 * Two `MockWebSocket`-shaped sockets wired directly to each other, so a
 * `send()` on one is actually delivered as a `message` event on the other
 * -- a real, if minimal, two-party signaling channel, not a stub that only
 * pretends to have a remote side. Mirrors the real signaling server's own
 * behavior of stamping forwarded messages with a server-verified `source`
 * (see `SignalingClient#fire`'s doc comment) rather than trusting the
 * sender's self-declared `from`.
 */
function createPairedSockets(localPodIdA, localPodIdB) {
  class PairedSocket {
    constructor(url, localPodId) {
      this.url = url
      this.localPodId = localPodId
      this.readyState = 0
      this.sent = []
      this.peer = null
      this._listeners = {}
      // No auto-open here (unlike MockWebSocket): both sockets in a pair
      // exist before either SignalingClient.connect() runs, so scheduling
      // 'open' at construction time can fire it before connect() has
      // registered its listener, losing the event forever and hanging
      // connect() -- opening is instead triggered by the _WebSocket
      // factory below, at the same point connect() would construct a
      // fresh real WebSocket.
    }
    addEventListener(ev, cb) { (this._listeners[ev] ??= []).push(cb) }
    removeEventListener(ev, cb) { this._listeners[ev] = (this._listeners[ev] || []).filter(c => c !== cb) }
    _fire(ev, data) { for (const cb of this._listeners[ev] || []) cb(data) }
    send(data) {
      this.sent.push(JSON.parse(data))
      const { target, from, ...rest } = JSON.parse(data)
      // Deliver asynchronously, like a real socket round-trip -- and like
      // a real signaling server, stamp `source` ourselves rather than
      // forwarding the sender's self-declared `from`.
      queueMicrotask(() => {
        this.peer._fire('message', { data: JSON.stringify({ ...rest, source: this.localPodId }) })
      })
    }
    close() { this.readyState = 3; this._fire('close', {}) }
  }
  const sockA = new PairedSocket('ws://mock/a', localPodIdA)
  const sockB = new PairedSocket('ws://mock/b', localPodIdB)
  sockA.peer = sockB
  sockB.peer = sockA
  return { sockA, sockB }
}

/**
 * `_WebSocket` factory for `SignalingClient`: hands back an already-built
 * `PairedSocket` but defers firing its 'open' event until this factory
 * actually runs (i.e. until `connect()` constructs it), matching when a
 * real WebSocket would fire 'open' relative to its own construction.
 */
function pairedSocketFactory(sock) {
  return function () {
    queueMicrotask(() => {
      sock.readyState = 1
      sock._fire('open', {})
    })
    return sock
  }
}

/**
 * A transport factory realistic enough to exercise HandshakeCoordinator's
 * glare dedup for real: negotiate() (offerer path) sends an actual offer
 * over the signaler when connect() runs, and create() (answerer path)
 * sends an actual answer back when handleOffer() runs -- so two
 * coordinators wired to a real paired signaling channel (createPairedSockets)
 * actually drive each other, instead of two isolated unit tests each
 * pretending to be the only side connecting. Counts calls so a test can
 * assert how many real (mock) RTCPeerConnection-equivalents got created.
 */
function createInstrumentedTransportFactory() {
  const calls = { negotiate: 0, create: 0 }
  return {
    calls,
    async negotiate(localPodId, remotePodId, signaler) {
      calls.negotiate++
      return {
        type: 'webrtc',
        connected: false,
        async connect() {
          signaler.sendOffer(remotePodId, { sdp: `offer-from-${localPodId}` })
          this.connected = true
        },
        onClose() {},
      }
    },
    async create(_type, { localPodId, remotePodId, signaler }) {
      calls.create++
      return {
        type: 'webrtc',
        connected: false,
        async handleOffer(_offer) {
          signaler.sendAnswer(remotePodId, { sdp: `answer-from-${localPodId}` })
          this.connected = true
        },
        onClose() {},
      }
    },
  }
}

describe('HandshakeCoordinator glare (simultaneous bidirectional connectToPeer)', () => {
  it('two real coordinators calling connectToPeer() on each other at the same time settle on exactly one connection, not two competing ones', async () => {
    // Lexicographic order matters here: podLo < podHi is what makes podLo
    // the deterministic tie-break winner.
    const podLo = 'pod-aaaa'
    const podHi = 'pod-bbbb'

    const { sockA: sockLo, sockB: sockHi } = createPairedSockets(podLo, podHi)

    const signalerLo = new SignalingClient({
      url: 'ws://mock/lo',
      localPodId: podLo,
      _WebSocket: pairedSocketFactory(sockLo),
    })
    const signalerHi = new SignalingClient({
      url: 'ws://mock/hi',
      localPodId: podHi,
      _WebSocket: pairedSocketFactory(sockHi),
    })
    await signalerLo.connect()
    await signalerHi.connect()

    const factoryLo = createInstrumentedTransportFactory()
    const factoryHi = createInstrumentedTransportFactory()

    const coordLo = new HandshakeCoordinator({ localPodId: podLo, signalingClient: signalerLo, transportFactory: factoryLo })
    const coordHi = new HandshakeCoordinator({ localPodId: podHi, signalingClient: signalerHi, transportFactory: factoryHi })

    // Mirror exactly how the host application's pod class wires inbound offers
    // to acceptConnection (`onIncomingConnection(async ({remotePodId, offer}) =>
    // handshakeCoordinator.acceptConnection(remotePodId, offer))`).
    coordLo.onIncomingConnection(({ remotePodId, offer }) => coordLo.acceptConnection(remotePodId, offer))
    coordHi.onIncomingConnection(({ remotePodId, offer }) => coordHi.acceptConnection(remotePodId, offer))

    // The actual bug scenario (see #202):
    // both pods discover each other via symmetric discovery and BOTH
    // independently call connectToPeer() on the other at essentially the
    // same time -- neither awaits the other first, and neither knows
    // whether the other has already started.
    const [resultLo, resultHi] = await Promise.all([
      coordLo.connectToPeer(podHi),
      coordHi.connectToPeer(podLo),
    ])

    // Exactly one real negotiation happened for this pair: the lower-ID
    // pod is the designated offerer (negotiate() exactly once, create()
    // never), and the higher-ID pod is the designated answerer (create()
    // exactly once, negotiate() never). Pre-fix, both factories would see
    // negotiate() AND create() called once each -- four RTCPeerConnections
    // total for one pair instead of one each.
    assert.equal(factoryLo.calls.negotiate, 1, 'designated offerer should negotiate exactly once')
    assert.equal(factoryLo.calls.create, 0, 'designated offerer should never also answer its own offer')
    assert.equal(factoryHi.calls.negotiate, 0, 'designated answerer should never send a competing offer')
    assert.equal(factoryHi.calls.create, 1, 'designated answerer should accept exactly once')

    // Both sides end up with a real, live session for the SAME pair -- no
    // stuck state, no hang, no unhandled rejection.
    assert.equal(resultLo.sessionInfo.remotePodId, podHi)
    assert.equal(resultHi.sessionInfo.remotePodId, podLo)
    assert.equal(resultLo.transport.connected, true)
    assert.equal(resultHi.transport.connected, true)

    // Calling connectToPeer() again for the same peer reuses the
    // established session instead of starting a second negotiation.
    const resultLoAgain = await coordLo.connectToPeer(podHi)
    const resultHiAgain = await coordHi.connectToPeer(podLo)
    assert.equal(resultLoAgain, resultLo)
    assert.equal(resultHiAgain, resultHi)
    assert.equal(factoryLo.calls.negotiate, 1)
    assert.equal(factoryHi.calls.create, 1)
  })

  it('the designated-loser side times out, and never sends its own offer, if the winner is not there (no permanent hang)', async () => {
    const podLo = 'pod-aaaa'
    const podHi = 'pod-bbbb'

    let sock
    const signalerHi = new SignalingClient({
      url: 'ws://mock/hi',
      localPodId: podHi,
      _WebSocket: function () { return (sock = new MockWebSocket('ws://mock/hi')) },
    })
    await signalerHi.connect()

    const factoryHi = createInstrumentedTransportFactory()
    const coordHi = new HandshakeCoordinator({ localPodId: podHi, signalingClient: signalerHi, transportFactory: factoryHi })

    // podLo is not online, so coordHi's request for an offer goes unanswered.
    // coordHi must not hang forever waiting; it should time out like the
    // existing "Connection timeout" behavior on the offerer path. (An online
    // podLo that only listens: handshake-request-offer.test.mjs.)
    await assert.rejects(
      coordHi.connectToPeer(podLo, { timeout: 25 }),
      /Timed out waiting for .*offer|glare/i,
    )
    assert.equal(factoryHi.calls.negotiate, 0, 'losing the tie-break never turns into an offer')
    assert.equal(sock.sent.some((m) => m.type === 'offer'), false)
  })
})

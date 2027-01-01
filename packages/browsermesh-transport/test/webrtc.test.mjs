// Run with: node --import ./test/_setup-globals.mjs --test test/webrtc.test.mjs
import { describe, it, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'

// ---------------------------------------------------------------------------
// Mock RTCPeerConnection & RTCDataChannel before importing the module
// ---------------------------------------------------------------------------

class MockRTCDataChannel {
  readyState = 'open'
  onopen = null
  onmessage = null
  onclose = null
  onerror = null
  _lastSent = null

  send(data) {
    this._lastSent = data
  }

  close() {
    this.readyState = 'closed'
    if (this.onclose) this.onclose()
  }
}

/** Tracks the most recently constructed mock PC so tests can drive its
 * event callbacks without the real class exposing private fields.
 * `_lastMockDC` specifically tracks the CONTROL ('mesh') channel, not
 * whichever channel was created most recently -- createOffer() now creates
 * two (control, then bulk), and every test written before the bulk channel
 * existed drives `_lastMockDC` expecting control-channel semantics
 * (`state`/`isOpen` follow it). `_lastMockBulkDC` is the analogous handle
 * for tests that specifically exercise the bulk channel. */
let _lastMockPC = null
let _lastMockDC = null
let _lastMockBulkDC = null

class MockRTCPeerConnection {
  #localDesc = null
  #remoteDesc = null
  onicecandidate = null
  ondatachannel = null
  onconnectionstatechange = null
  connectionState = 'new'
  signalingState = 'stable'
  closed = false
  _lastCandidate = null

  constructor(config) {
    this.config = config
    _lastMockPC = this
  }

  createDataChannel(label, opts) {
    const dc = new MockRTCDataChannel()
    dc.label = label
    if (label === 'mesh-bulk') {
      _lastMockBulkDC = dc
    } else {
      _lastMockDC = dc
    }
    return dc
  }

  lastCreateOfferOpts = null

  async createOffer(opts) {
    this.lastCreateOfferOpts = opts || null
    return { type: 'offer', sdp: opts?.iceRestart ? 'mock-restart-offer-sdp' : 'mock-offer-sdp' }
  }

  async createAnswer() {
    return { type: 'answer', sdp: 'mock-answer-sdp' }
  }

  async setLocalDescription(desc) {
    this.#localDesc = desc
  }

  async setRemoteDescription(desc) {
    this.#remoteDesc = desc
  }

  /** The real API exposes the applied descriptions; renegotiation detection
   * reads the remote one when an offer arrives without an explicit marker. */
  get remoteDescription() { return this.#remoteDesc }
  get localDescription() { return this.#localDesc }

  /** Every candidate, in order -- buffering is about which ones ARRIVE. */
  _candidates = []

  addIceCandidate(c) {
    this._lastCandidate = c
    this._candidates.push(c)
  }

  /** Test hook: set to an array of stat objects to control getStats() output. */
  _mockStatsEntries = [
    { type: 'data-channel', bytesSent: 1000, bytesReceived: 2000, messagesSent: 10, messagesReceived: 20 },
    { type: 'candidate-pair', nominated: true, currentRoundTripTime: 0.05, requestsSent: 10, responsesReceived: 9 },
  ]

  async getStats() {
    return new Map(this._mockStatsEntries.map((entry, i) => [`stat-${i}`, entry]))
  }

  close() { this.closed = true }
}

globalThis.RTCPeerConnection = MockRTCPeerConnection

// ---------------------------------------------------------------------------
// Import module under test (after globals are set up)
// ---------------------------------------------------------------------------

import {
  sdpSessionId,
  supportsWebRTC,
  WebRTCPeerConnection,
  WebRTCMeshManager,
  WebRTCTransportAdapter,
  WebRTCAdapterFactory,
  mergeIceServers,
  hasTurnServer,
  resolveIceTransportPolicy,
  DEFAULT_ICE_SERVERS,
  PUBLIC_STUN_SERVERS,
  resetNoIceServersNote,
  DEFAULT_CONNECTION_ID,
} from '../src/webrtc.mjs'

// ── supportsWebRTC ─────────────────────────────────────────────────────

describe('supportsWebRTC', () => {
  it('returns true when RTCPeerConnection is defined', () => {
    assert.equal(supportsWebRTC(), true)
  })
})

// ── WebRTCPeerConnection ───────────────────────────────────────────────

describe('WebRTCPeerConnection', () => {
  it('constructor requires localPodId', () => {
    assert.throws(
      () => new WebRTCPeerConnection({ remotePodId: 'b' }),
      /localPodId is required/,
    )
  })

  it('constructor requires remotePodId', () => {
    assert.throws(
      () => new WebRTCPeerConnection({ localPodId: 'a' }),
      /remotePodId is required/,
    )
  })

  it('starts in new state', () => {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    assert.equal(conn.state, 'new')
  })

  it('exposes localPodId and remotePodId', () => {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    assert.equal(conn.localPodId, 'a')
    assert.equal(conn.remotePodId, 'b')
  })

  it('stats starts at zero', () => {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    assert.equal(conn.stats.bytesSent, 0)
    assert.equal(conn.stats.bytesReceived, 0)
  })

  it('stats returns a copy', () => {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    const s = conn.stats
    s.bytesSent = 9999
    assert.equal(conn.stats.bytesSent, 0)
  })

  it('createOffer returns offer with sdp', async () => {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    const offer = await conn.createOffer()
    assert.equal(offer.type, 'offer')
    assert.equal(typeof offer.sdp, 'string')
    assert.ok(offer.sdp.length > 0)
    assert.equal(conn.state, 'connecting')
  })

  it('handleOffer returns answer with sdp', async () => {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    const answer = await conn.handleOffer({ type: 'offer', sdp: 'remote-offer-sdp' })
    assert.equal(answer.type, 'answer')
    assert.equal(typeof answer.sdp, 'string')
    assert.ok(answer.sdp.length > 0)
    assert.equal(conn.state, 'connecting')
  })

  it('handleOffer rejects missing sdp', async () => {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    await assert.rejects(
      () => conn.handleOffer({}),
      /Invalid offer: missing sdp/,
    )
  })

  it('handleAnswer throws without prior createOffer', async () => {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    await assert.rejects(
      () => conn.handleAnswer({ type: 'answer', sdp: 'x' }),
      /No peer connection/,
    )
  })

  it('handleAnswer applies remote description after createOffer', async () => {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    await conn.createOffer()
    // should not throw
    await conn.handleAnswer({ type: 'answer', sdp: 'remote-answer-sdp' })
  })

  it('addIceCandidate throws without peer connection', () => {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    assert.throws(
      () => conn.addIceCandidate({ candidate: 'c' }),
      /No peer connection/,
    )
  })

  it('send throws when no data channel exists', () => {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    assert.throws(
      () => conn.send('hello'),
      /No data channel/,
    )
  })

  it('send works after createOffer sets up data channel', async () => {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    await conn.createOffer()
    // DataChannel is created with readyState 'open' (mock)
    conn.send('test-message')
    assert.equal(conn.stats.bytesSent, 'test-message'.length)
  })

  it('send JSON-serializes objects', async () => {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    await conn.createOffer()
    conn.send({ type: 'ping' })
    assert.ok(conn.stats.bytesSent > 0)
  })

  it('close sets state to closed', () => {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    conn.close()
    assert.equal(conn.state, 'closed')
  })

  it('close is idempotent', async () => {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    await conn.createOffer()
    conn.close()
    conn.close() // should not throw
    assert.equal(conn.state, 'closed')
  })

  it('close fires close callbacks', () => {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    let fired = false
    conn.onClose(() => { fired = true })
    conn.close()
    assert.equal(fired, true)
  })

  it('createOffer throws after close', async () => {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    conn.close()
    await assert.rejects(
      () => conn.createOffer(),
      /Connection is closed/,
    )
  })

  it('onIceCandidate fires when ICE candidate is gathered', async () => {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    const candidates = []
    conn.onIceCandidate((c) => candidates.push(c))
    await conn.createOffer()
    // No real ICE gathering in mock, just verifying registration works
    assert.equal(candidates.length, 0)
  })

  it('onLog callback is invoked', async () => {
    const logs = []
    const conn = new WebRTCPeerConnection({
      localPodId: 'a',
      remotePodId: 'b',
      onLog: (msg) => logs.push(msg),
    })
    await conn.createOffer()
    assert.ok(logs.length > 0)
    assert.ok(logs.some(l => l.includes('offer')))
  })
})

// ── WebRTCMeshManager ──────────────────────────────────────────────────

describe('WebRTCMeshManager', () => {
  it('constructor requires localPodId', () => {
    assert.throws(
      () => new WebRTCMeshManager({}),
      /localPodId is required/,
    )
  })

  it('exposes localPodId', () => {
    const mgr = new WebRTCMeshManager({ localPodId: 'node-1' })
    assert.equal(mgr.localPodId, 'node-1')
  })

  it('starts with zero connections', () => {
    const mgr = new WebRTCMeshManager({ localPodId: 'node-1' })
    assert.equal(mgr.connectionCount, 0)
    assert.deepEqual(mgr.listConnections(), [])
  })

  it('connectToPeer creates a new connection', async () => {
    const mgr = new WebRTCMeshManager({ localPodId: 'node-1' })
    const conn = await mgr.connectToPeer('node-2')
    assert.ok(conn instanceof WebRTCPeerConnection)
    assert.equal(conn.remotePodId, 'node-2')
    assert.equal(mgr.connectionCount, 1)
  })

  it('connectToPeer returns same connection for duplicate remotePodId', async () => {
    const mgr = new WebRTCMeshManager({ localPodId: 'node-1' })
    const conn1 = await mgr.connectToPeer('node-2')
    const conn2 = await mgr.connectToPeer('node-2')
    assert.equal(conn1, conn2)
    assert.equal(mgr.connectionCount, 1)
  })

  it('getConnection returns null for unknown pod', () => {
    const mgr = new WebRTCMeshManager({ localPodId: 'node-1' })
    assert.equal(mgr.getConnection('unknown'), null)
  })

  it('getConnection returns the connection for a known pod', async () => {
    const mgr = new WebRTCMeshManager({ localPodId: 'node-1' })
    const conn = await mgr.connectToPeer('node-2')
    assert.equal(mgr.getConnection('node-2'), conn)
  })

  it('hasConnection returns false then true', async () => {
    const mgr = new WebRTCMeshManager({ localPodId: 'node-1' })
    assert.equal(mgr.hasConnection('node-2'), false)
    await mgr.connectToPeer('node-2')
    assert.equal(mgr.hasConnection('node-2'), true)
  })

  it('listConnections returns connection info', async () => {
    const mgr = new WebRTCMeshManager({ localPodId: 'node-1' })
    await mgr.connectToPeer('node-2')
    await mgr.connectToPeer('node-3')
    const list = mgr.listConnections()
    assert.equal(list.length, 2)
    const ids = list.map(c => c.remotePodId).sort()
    assert.deepEqual(ids, ['node-2', 'node-3'])
    assert.ok(list.every(c => typeof c.state === 'string'))
  })

  it('closePeer removes a specific connection', async () => {
    const mgr = new WebRTCMeshManager({ localPodId: 'node-1' })
    await mgr.connectToPeer('node-2')
    await mgr.connectToPeer('node-3')
    assert.equal(mgr.closePeer('node-2'), true)
    assert.equal(mgr.connectionCount, 1)
    assert.equal(mgr.getConnection('node-2'), null)
  })

  it('closePeer returns false for unknown pod', () => {
    const mgr = new WebRTCMeshManager({ localPodId: 'node-1' })
    assert.equal(mgr.closePeer('unknown'), false)
  })

  it('closeAll clears all connections', async () => {
    const mgr = new WebRTCMeshManager({ localPodId: 'node-1' })
    await mgr.connectToPeer('node-2')
    await mgr.connectToPeer('node-3')
    await mgr.connectToPeer('node-4')
    mgr.closeAll()
    assert.equal(mgr.connectionCount, 0)
    assert.deepEqual(mgr.listConnections(), [])
  })
})

// ── WebRTCMeshManager: multiple connections per peer (issue #116) ─────────

describe('WebRTCMeshManager multiple connections per peer (issue #116)', () => {
  it('connectToPeer with a different connectionId opens an independent connection to the same peer', async () => {
    const mgr = new WebRTCMeshManager({ localPodId: 'node-1' })
    const bulk = await mgr.connectToPeer('node-2', { connectionId: 'bulk' })
    const control = await mgr.connectToPeer('node-2', { connectionId: 'control' })
    assert.notEqual(bulk, control, 'each connectionId gets its own WebRTCPeerConnection instance')
    assert.equal(bulk.remotePodId, 'node-2')
    assert.equal(control.remotePodId, 'node-2')
    assert.equal(mgr.connectionCount, 2)
  })

  it('connectToPeer with the same connectionId returns the same instance (unchanged dedup behavior)', async () => {
    const mgr = new WebRTCMeshManager({ localPodId: 'node-1' })
    const a = await mgr.connectToPeer('node-2', { connectionId: 'bulk' })
    const b = await mgr.connectToPeer('node-2', { connectionId: 'bulk' })
    assert.equal(a, b)
    assert.equal(mgr.connectionCount, 1)
  })

  it('omitting connectionId always resolves to DEFAULT_CONNECTION_ID, same instance every time', async () => {
    const mgr = new WebRTCMeshManager({ localPodId: 'node-1' })
    const noOpts = await mgr.connectToPeer('node-2')
    const explicitDefault = await mgr.connectToPeer('node-2', { connectionId: DEFAULT_CONNECTION_ID })
    assert.equal(noOpts, explicitDefault)
  })

  it('getConnection(remotePodId, connectionId) fetches a specific connection', async () => {
    const mgr = new WebRTCMeshManager({ localPodId: 'node-1' })
    const bulk = await mgr.connectToPeer('node-2', { connectionId: 'bulk' })
    const control = await mgr.connectToPeer('node-2', { connectionId: 'control' })
    assert.equal(mgr.getConnection('node-2', 'bulk'), bulk)
    assert.equal(mgr.getConnection('node-2', 'control'), control)
    assert.equal(mgr.getConnection('node-2', 'missing'), null)
  })

  it('getConnectionsFor lists every connectionId tracked for a peer', async () => {
    const mgr = new WebRTCMeshManager({ localPodId: 'node-1' })
    await mgr.connectToPeer('node-2', { connectionId: 'bulk' })
    await mgr.connectToPeer('node-2', { connectionId: 'control' })
    const entries = mgr.getConnectionsFor('node-2').map((e) => e.connectionId).sort()
    assert.deepEqual(entries, ['bulk', 'control'])
    assert.deepEqual(mgr.getConnectionsFor('unknown-peer'), [])
  })

  it('hasConnection(remotePodId) with no connectionId means "any connection", hasConnection(remotePodId, id) is exact', async () => {
    const mgr = new WebRTCMeshManager({ localPodId: 'node-1' })
    await mgr.connectToPeer('node-2', { connectionId: 'bulk' })
    assert.equal(mgr.hasConnection('node-2'), true, 'any-connection check finds it regardless of connectionId')
    assert.equal(mgr.hasConnection('node-2', 'bulk'), true)
    assert.equal(mgr.hasConnection('node-2', 'control'), false, 'exact check does not match a different connectionId')
  })

  it('listConnections includes connectionId for every tracked connection', async () => {
    const mgr = new WebRTCMeshManager({ localPodId: 'node-1' })
    await mgr.connectToPeer('node-2', { connectionId: 'bulk' })
    await mgr.connectToPeer('node-2', { connectionId: 'control' })
    await mgr.connectToPeer('node-3')
    const list = mgr.listConnections()
    assert.equal(list.length, 3)
    const forNode2 = list.filter((c) => c.remotePodId === 'node-2').map((c) => c.connectionId).sort()
    assert.deepEqual(forNode2, ['bulk', 'control'])
    const forNode3 = list.filter((c) => c.remotePodId === 'node-3')
    assert.deepEqual(forNode3.map((c) => c.connectionId), [DEFAULT_CONNECTION_ID])
  })

  it('closePeer(remotePodId, connectionId) closes just that connection, leaving the peer\'s other connections up', async () => {
    const mgr = new WebRTCMeshManager({ localPodId: 'node-1' })
    const bulk = await mgr.connectToPeer('node-2', { connectionId: 'bulk' })
    const control = await mgr.connectToPeer('node-2', { connectionId: 'control' })
    assert.equal(mgr.closePeer('node-2', 'bulk'), true)
    assert.equal(bulk.state, 'closed')
    assert.notEqual(control.state, 'closed', 'closing "bulk" must not touch "control"')
    assert.equal(mgr.getConnection('node-2', 'bulk'), null)
    assert.equal(mgr.getConnection('node-2', 'control'), control)
    assert.equal(mgr.connectionCount, 1)
  })

  it('closePeer(remotePodId) without connectionId closes every connection to that peer', async () => {
    const mgr = new WebRTCMeshManager({ localPodId: 'node-1' })
    await mgr.connectToPeer('node-2', { connectionId: 'bulk' })
    await mgr.connectToPeer('node-2', { connectionId: 'control' })
    await mgr.connectToPeer('node-3')
    assert.equal(mgr.closePeer('node-2'), true)
    assert.equal(mgr.connectionCount, 1, 'only node-3 (untouched) remains')
    assert.deepEqual(mgr.getConnectionsFor('node-2'), [])
  })

  it('closePeer(remotePodId, connectionId) returns false for an untracked connectionId', async () => {
    const mgr = new WebRTCMeshManager({ localPodId: 'node-1' })
    await mgr.connectToPeer('node-2', { connectionId: 'bulk' })
    assert.equal(mgr.closePeer('node-2', 'control'), false)
    assert.equal(mgr.connectionCount, 1, 'the real "bulk" connection is untouched')
  })

  it('closeAll closes every connectionId for every peer', async () => {
    const mgr = new WebRTCMeshManager({ localPodId: 'node-1' })
    const bulk = await mgr.connectToPeer('node-2', { connectionId: 'bulk' })
    const control = await mgr.connectToPeer('node-2', { connectionId: 'control' })
    const other = await mgr.connectToPeer('node-3')
    mgr.closeAll()
    assert.equal(mgr.connectionCount, 0)
    assert.equal(bulk.state, 'closed')
    assert.equal(control.state, 'closed')
    assert.equal(other.state, 'closed')
  })

  it('broadcast sends once per peer, over the default connection when it is open', async () => {
    const mgr = new WebRTCMeshManager({ localPodId: 'node-1' })
    const defaultConn = await mgr.connectToPeer('node-2')
    const bulkConn = await mgr.connectToPeer('node-2', { connectionId: 'bulk' })
    let defaultSends = 0
    let bulkSends = 0
    defaultConn.send = () => { defaultSends++ }
    bulkConn.send = () => { bulkSends++ }
    Object.defineProperty(defaultConn, 'isOpen', { get: () => true })
    Object.defineProperty(bulkConn, 'isOpen', { get: () => true })

    const sent = mgr.broadcast('hi')

    assert.equal(sent, 1, 'the peer with two connections is only counted (and sent to) once')
    assert.equal(defaultSends, 1)
    assert.equal(bulkSends, 0, 'broadcast preferred the default connection, not the extra one')
  })

  it('broadcast falls back to a non-default open connection if the default one is not open', async () => {
    const mgr = new WebRTCMeshManager({ localPodId: 'node-1' })
    const defaultConn = await mgr.connectToPeer('node-2')
    const bulkConn = await mgr.connectToPeer('node-2', { connectionId: 'bulk' })
    let bulkSends = 0
    bulkConn.send = () => { bulkSends++ }
    Object.defineProperty(defaultConn, 'isOpen', { get: () => false })
    Object.defineProperty(bulkConn, 'isOpen', { get: () => true })

    const sent = mgr.broadcast('hi')

    assert.equal(sent, 1)
    assert.equal(bulkSends, 1, 'broadcast fell back to the peer\'s other open connection')
  })

  it('onMessage callbacks receive the connectionId as a third argument', async () => {
    const mgr = new WebRTCMeshManager({ localPodId: 'node-1' })
    const received = []
    mgr.onMessage((data, remotePodId, connectionId) => received.push({ data, remotePodId, connectionId }))

    const bulkConn = await mgr.connectToPeer('node-2', { connectionId: 'bulk' })
    // Bring the connection up and drive its mock DataChannel's onmessage
    // directly, the same way connectedConn() (below, for WebRTCPeerConnection
    // itself) and the renegotiation tests in this file do.
    await bulkConn.createOffer()
    _lastMockPC.connectionState = 'connected'
    _lastMockDC.onopen()
    _lastMockDC.onmessage({ data: JSON.stringify('payload') })

    assert.equal(received.length, 1)
    assert.equal(received[0].data, 'payload')
    assert.equal(received[0].remotePodId, 'node-2')
    assert.equal(received[0].connectionId, 'bulk')
  })
})

// ── mergeIceServers ──────────────────────────────────────────────────

describe('mergeIceServers', () => {
  it('appends valid user servers to the defaults', () => {
    const merged = mergeIceServers(
      [{ urls: 'turn:relay.example.com', username: 'u', credential: 'p' }],
      [{ urls: 'stun:stun.example.com' }],
    )
    assert.deepEqual(merged, [
      { urls: 'stun:stun.example.com' },
      { urls: 'turn:relay.example.com', username: 'u', credential: 'p' },
    ])
  })

  it('filters out malformed entries silently', () => {
    const merged = mergeIceServers([
      { urls: 'turn:ok.example.com' },
      { username: 'no-urls-field' },
      null,
      'not-an-object',
      { urls: '' },
    ], [])
    assert.deepEqual(merged, [{ urls: 'turn:ok.example.com' }])
  })

  it('returns just the defaults when no user servers are given', () => {
    assert.deepEqual(mergeIceServers(undefined, [{ urls: 'stun:x' }]), [{ urls: 'stun:x' }])
    assert.deepEqual(mergeIceServers(null, [{ urls: 'stun:x' }]), [{ urls: 'stun:x' }])
  })

  it('honours an explicit empty array as "no ICE servers"', () => {
    // [] is how a caller says "contact nobody". It must not be read as
    // "unspecified, use the defaults".
    assert.deepEqual(mergeIceServers([], [{ urls: 'stun:x' }]), [])
    assert.deepEqual(mergeIceServers([]), [])
  })

  it('contacts no third party by default', () => {
    assert.deepEqual(mergeIceServers(), [])
    assert.deepEqual(DEFAULT_ICE_SERVERS, [])
    const serialized = JSON.stringify(mergeIceServers())
    assert.ok(!serialized.includes('google'), `default ICE config reaches Google: ${serialized}`)
  })

  it('PUBLIC_STUN_SERVERS is available for callers who opt in', () => {
    const merged = mergeIceServers(
      [{ urls: 'turn:relay.example.com', username: 'u', credential: 'p' }],
      PUBLIC_STUN_SERVERS,
    )
    assert.deepEqual(merged, [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'turn:relay.example.com', username: 'u', credential: 'p' },
    ])
  })
})

// ── default ICE configuration reaches the connection classes ─────────

describe('default ICE configuration', () => {
  it('WebRTCPeerConnection built with no iceServers configures none', async () => {
    let seenConfig = null
    class SpyPC {
      constructor(config) { seenConfig = config }
      createDataChannel() { return { addEventListener() {}, readyState: 'connecting' } }
      addEventListener() {}
      async createOffer() { return { type: 'offer', sdp: 'x' } }
      async setLocalDescription() {}
      close() {}
    }
    const prev = globalThis.RTCPeerConnection
    globalThis.RTCPeerConnection = SpyPC
    try {
      const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
      await conn.createOffer()
    } finally {
      globalThis.RTCPeerConnection = prev
    }
    assert.ok(seenConfig, 'RTCPeerConnection was never constructed')
    assert.deepEqual(seenConfig.iceServers, [], `leaked ICE servers: ${JSON.stringify(seenConfig.iceServers)}`)
  })
})

// ── iceTransportPolicy (#190) ─────────────────────────────────────────
//
// 'relay' makes the browser gather TURN candidates only, so a pod that
// configured TURN to hide its address does not leak host/srflx candidates.
// A mock cannot gather candidates, so these assert what matters: the policy
// reaches the RTCConfiguration of every RTCPeerConnection the classes build,
// and the unusable combination (relay, no TURN) fails fast.

describe('iceTransportPolicy (#190)', () => {
  const TURN = [{ urls: 'turn:relay.example.com:3478', username: 'u', credential: 'c' }]

  /** Run `fn` with a RTCPeerConnection spy; returns every config it was built with. */
  async function withSpy(fn) {
    const configs = []
    class SpyPC extends MockRTCPeerConnection {
      constructor(config) { super(config); configs.push(config) }
    }
    const prev = globalThis.RTCPeerConnection
    globalThis.RTCPeerConnection = SpyPC
    try { await fn() } finally { globalThis.RTCPeerConnection = prev }
    return configs
  }

  it('hasTurnServer recognises turn:/turns: in string and array urls', () => {
    assert.equal(hasTurnServer(TURN), true)
    assert.equal(hasTurnServer([{ urls: ['stun:a.example', 'turns:b.example:443'] }]), true)
    assert.equal(hasTurnServer([{ urls: 'stun:a.example' }]), false)
    assert.equal(hasTurnServer([]), false)
    assert.equal(hasTurnServer(undefined), false)
  })

  it('resolveIceTransportPolicy validates and leaves the default alone', () => {
    assert.equal(resolveIceTransportPolicy(undefined, []), undefined)
    assert.equal(resolveIceTransportPolicy('all', []), 'all')
    assert.equal(resolveIceTransportPolicy('relay', TURN), 'relay')
    assert.throws(() => resolveIceTransportPolicy('relay', []), /requires at least one turn/)
    assert.throws(() => resolveIceTransportPolicy('relay', [{ urls: 'stun:x' }]), /requires at least one turn/)
    assert.throws(() => resolveIceTransportPolicy('host', TURN), TypeError)
  })

  it("offerer's RTCPeerConnection gets iceTransportPolicy 'relay' verbatim", async () => {
    const configs = await withSpy(async () => {
      const conn = new WebRTCPeerConnection({
        localPodId: 'a', remotePodId: 'b', iceServers: TURN, iceTransportPolicy: 'relay',
      })
      await conn.createOffer()
    })
    assert.equal(configs.length, 1)
    assert.equal(configs[0].iceTransportPolicy, 'relay')
    assert.deepEqual(configs[0].iceServers, TURN)
  })

  it("answerer's RTCPeerConnection gets iceTransportPolicy 'relay' too", async () => {
    const configs = await withSpy(async () => {
      const conn = new WebRTCPeerConnection({
        localPodId: 'b', remotePodId: 'a', iceServers: TURN, iceTransportPolicy: 'relay',
      })
      await conn.handleOffer({ type: 'offer', sdp: 'mock-offer-sdp' })
    })
    assert.equal(configs.length, 1)
    assert.equal(configs[0].iceTransportPolicy, 'relay')
  })

  it('negative control: with no policy the config carries no iceTransportPolicy key', async () => {
    const configs = await withSpy(async () => {
      const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b', iceServers: TURN })
      await conn.createOffer()
    })
    assert.equal('iceTransportPolicy' in configs[0], false)
  })

  it("'all' is forwarded as given", async () => {
    const configs = await withSpy(async () => {
      const conn = new WebRTCPeerConnection({
        localPodId: 'a', remotePodId: 'b', iceServers: TURN, iceTransportPolicy: 'all',
      })
      await conn.createOffer()
    })
    assert.equal(configs[0].iceTransportPolicy, 'all')
  })

  it("'relay' without a TURN server throws at construction instead of gathering nothing", () => {
    assert.throws(
      () => new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b', iceTransportPolicy: 'relay' }),
      /requires at least one turn/,
    )
    assert.throws(
      () => new WebRTCPeerConnection({
        localPodId: 'a', remotePodId: 'b', iceServers: PUBLIC_STUN_SERVERS, iceTransportPolicy: 'relay',
      }),
      /requires at least one turn/,
    )
  })

  it('WebRTCMeshManager forwards the policy to every connection it creates', async () => {
    const configs = await withSpy(async () => {
      const mgr = new WebRTCMeshManager({
        localPodId: 'node-1', iceServers: TURN, iceTransportPolicy: 'relay',
      })
      const c1 = await mgr.connectToPeer('peer-a')
      const c2 = await mgr.connectToPeer('peer-b', { connectionId: 'bulk' })
      await c1.createOffer()
      await c2.createOffer()
    })
    assert.equal(configs.length, 2)
    for (const config of configs) assert.equal(config.iceTransportPolicy, 'relay')
  })

  it("WebRTCMeshManager 'relay' without TURN fails fast", () => {
    assert.throws(
      () => new WebRTCMeshManager({ localPodId: 'node-1', iceTransportPolicy: 'relay' }),
      /requires at least one turn/,
    )
  })
})

// ── WebRTCPeerConnection.reconnect / onStateChange ─────────────────────

// ── A terminally failed connection says so (#26) ──────────────────────
//
// `failed` is the ONLY terminal signal a browser gives for a handshake that
// dies remotely. Measured against native WebRTC with a corrupted DTLS
// fingerprint in the answer: connectionState goes to `failed` at ~51ms and
// stays there -- `closed` never arrives, and per spec it never will, because
// connectionState `closed` means the LOCAL object was closed.
//
// The handler used to fire an error on `failed` and leave `state` at
// 'connecting'. A caller polling `state` or `isOpen` therefore waited forever
// on a dead connection in every browser; libdatachannel happens to also send
// `closed` most of the time, which hid it in the Node tests.

// ── Remote candidates that beat the answer ────────────────────────────
//
// addIceCandidate's docblock calls "candidates race the answer" ordinary on a
// real signaling channel, and the code then discarded every candidate that
// won that race. A peer gathers in 1-2ms while an answer crosses a signaling
// server, so on a real network that is ALL of them, leaving only
// peer-reflexive discovery -- one inferred pair rather than every signalled
// one. Measured on two real peers: 0 of 5 accepted with the answer delayed,
// 5 of 5 with it immediate.

describe('WebRTCPeerConnection early ICE candidates', () => {
  it('holds a candidate that arrives before the remote description', async () => {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    await conn.createOffer()
    const pc = _lastMockPC

    const accepted = await conn.addIceCandidate({ candidate: 'early-1' })

    assert.equal(accepted, true, 'held, not rejected')
    assert.deepEqual(pc._candidates, [], 'and not handed to the stack yet')
  })

  it('applies held candidates once the answer sets the remote description', async () => {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    await conn.createOffer()
    const pc = _lastMockPC

    await conn.addIceCandidate({ candidate: 'early-1' })
    await conn.addIceCandidate({ candidate: 'early-2' })
    assert.deepEqual(pc._candidates, [])

    await conn.handleAnswer({ type: 'answer', sdp: 'mock-answer-sdp' })

    assert.deepEqual(
      pc._candidates.map((c) => c.candidate), ['early-1', 'early-2'],
      'in arrival order, and none lost',
    )
  })

  it('does not hold one that is too large', async () => {
    const large = { candidate: 'large', sdpMid: '0', usernameFragment: 'x'.repeat(5000) }
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    await conn.createOffer()
    const pc = _lastMockPC

    assert.equal(await conn.addIceCandidate(large), false)
    assert.equal(await conn.addIceCandidate({ candidate: 'early-1', extra: large }), false)
    assert.equal(await conn.addIceCandidate({ candidate: 'early-2' }), true)
    await conn.handleAnswer({ type: 'answer', sdp: 'v=0\r\na=ice-ufrag:one\r\n' })
    assert.deepEqual(pc._candidates.map((c) => c.candidate), ['early-2'])

    // The same for one of the next generation, which waits too.
    assert.equal(await conn.addIceCandidate(large), false)
  })

  it('passes a candidate straight through once the description is set', async () => {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    await conn.createOffer()
    const pc = _lastMockPC
    await conn.handleAnswer({ type: 'answer', sdp: 'mock-answer-sdp' })

    await conn.addIceCandidate({ candidate: 'late-1' })

    assert.deepEqual(pc._candidates.map((c) => c.candidate), ['late-1'])
  })

  describe('of a renegotiation', () => {
    const sdp = (ufrag) => `v=0\r\na=ice-ufrag:${ufrag}\r\n`
    const candidate = (ufrag, name) => ({ candidate: name, sdpMid: '0', usernameFragment: ufrag })
    const applied = (pc) => pc._candidates.map((c) => c.candidate)

    async function connected() {
      const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
      await conn.createOffer()
      const pc = _lastMockPC
      await conn.handleAnswer({ type: 'answer', sdp: sdp('one') })
      return { conn, pc }
    }

    it('wait for an offer that they overtook, and are applied in order, the end of them last', async () => {
      const { conn, pc } = await connected()
      assert.equal(await conn.addIceCandidate(candidate('two', 'first')), true)
      await conn.addIceCandidate({ candidate: 'candidate:1 1 UDP 1 127.0.0.1 9 typ host ufrag two', sdpMid: '0' })
      await conn.addIceCandidate(candidate('two', ''))
      assert.deepEqual(applied(pc), [], 'the description it has is not theirs')
      await conn.handleOffer({ type: 'offer', sdp: sdp('two'), renegotiation: true })
      assert.deepEqual(applied(pc), ['first', 'candidate:1 1 UDP 1 127.0.0.1 9 typ host ufrag two', ''])
      await conn.addIceCandidate(candidate('two', 'late'))
      assert.equal(applied(pc).at(-1), 'late')
    })

    it('wait for an answer that they overtook', async () => {
      const { conn, pc } = await connected()
      await conn.addIceCandidate(candidate('two', 'first'))
      assert.deepEqual(applied(pc), [])
      await conn.handleAnswer({ type: 'answer', sdp: sdp('two') })
      assert.deepEqual(applied(pc), ['first'])
    })

    it('one that arrives while those that waited are applied comes after them', async () => {
      const { conn, pc } = await connected()
      const add = pc.addIceCandidate.bind(pc)
      pc.addIceCandidate = async (c) => {
        add(c)
        await new Promise((r) => setTimeout(r, 5))
      }
      for (const name of ['first', 'second', 'third']) await conn.addIceCandidate(candidate('two', name))
      const answered = conn.handleAnswer({ type: 'answer', sdp: sdp('two') })
      await new Promise((r) => setTimeout(r, 2))
      await conn.addIceCandidate(candidate('two', ''))
      await answered
      assert.deepEqual(applied(pc), ['first', 'second', 'third', ''])
    })

    it('are not applied with an earlier description than their own', async () => {
      const { conn, pc } = await connected()
      await conn.addIceCandidate(candidate('three', 'of three'))
      await conn.addIceCandidate(candidate('two', 'of two'))
      await conn.handleOffer({ type: 'offer', sdp: sdp('two'), renegotiation: true })
      assert.deepEqual(applied(pc), ['of two'])
      await conn.handleOffer({ type: 'offer', sdp: sdp('three'), renegotiation: true })
      assert.deepEqual(applied(pc), ['of two', 'of three'])
    })

    it('those of an offer that never came do not keep out the next ones', async () => {
      const { conn, pc } = await connected()
      for (let i = 0; i < 100; i++) assert.equal(await conn.addIceCandidate(candidate('lost', `lost-${i}`)), true)
      await conn.addIceCandidate(candidate('two', 'first'))
      await conn.addIceCandidate(candidate('two', ''))
      await conn.handleOffer({ type: 'offer', sdp: sdp('two'), renegotiation: true })
      assert.deepEqual(applied(pc), ['first', ''])
    })

    it('go straight through when their ufrag is the one of any m-line', async () => {
      const { conn, pc } = await connected()
      await conn.handleOffer({ type: 'offer', sdp: sdp('two') + 'm=audio 9\r\na=ice-ufrag:audio\r\n', renegotiation: true })
      await conn.addIceCandidate(candidate('two', 'data'))
      await conn.addIceCandidate(candidate('audio', 'audio'))
      assert.deepEqual(applied(pc), ['data', 'audio'])
    })

    it('when both sides offer at once, are used with the description that is applied', async () => {
      // This side gives way: its own offer is rolled back for the peer's.
      const polite = await connected()
      await polite.conn.reconnect({ force: true })
      await polite.conn.addIceCandidate(candidate('two', 'of the offer'))
      await polite.conn.handleOffer({ type: 'offer', sdp: 'a=mid:0\r\n' + sdp('two'), renegotiation: true, glare: 1 }) // compares lower
      assert.deepEqual(applied(polite.pc), ['of the offer'])

      // This side does not: the peer's offer is not applied, and the peer answers with another generation.
      const other = await connected()
      await other.conn.reconnect({ force: true })
      await other.conn.addIceCandidate(candidate('two', 'of the offer'))
      await other.conn.addIceCandidate(candidate('three', 'of the answer'))
      await assert.rejects(other.conn.handleOffer({ type: 'offer', sdp: sdp('two'), renegotiation: true, glare: 1 }), { ignored: true })
      await other.conn.handleAnswer({ type: 'answer', sdp: sdp('three') })
      assert.deepEqual(applied(other.pc), ['of the answer'])
    })

    it('that make no sense are left to the browser', async () => {
      const { conn, pc } = await connected()
      const odd = [{}, { candidate: { toString: 1 } }, { candidate: 1, usernameFragment: 2 }]
      for (const c of odd) assert.equal(await conn.addIceCandidate(c), true)
      assert.deepEqual(pc._candidates, odd)
    })

    it('go straight through when they name no ufrag, or the one of the description', async () => {
      const { conn, pc } = await connected()
      await conn.addIceCandidate({ candidate: 'none' })
      await conn.addIceCandidate(candidate('one', 'same'))
      assert.deepEqual(applied(pc), ['none', 'same'])
    })
  })

  it('ignores a candidate that arrives after the connection has closed', async () => {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    assert.throws(() => conn.addIceCandidate({ candidate: 'before the offer' }), /No peer connection/)
    await conn.createOffer()
    await conn.handleAnswer({ type: 'answer', sdp: 'mock-answer-sdp' })
    const pc = _lastMockPC
    _lastMockDC.onclose() // the peer closed it
    assert.equal(conn.state, 'closed')
    assert.equal(await conn.addIceCandidate({ candidate: 'late' }), false)
    conn.close()
    assert.equal(await conn.addIceCandidate({ candidate: 'later' }), false)
    assert.deepEqual(pc._candidates, [])
  })

  it('bounds the hold, so a peer that never answers cannot grow it without limit', async () => {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    await conn.createOffer()
    const pc = _lastMockPC

    const results = []
    for (let i = 0; i < 70; i++) {
      results.push(await conn.addIceCandidate({ candidate: `flood-${i}` }))
    }
    assert.equal(results.filter(Boolean).length, 64, 'held exactly the cap')
    assert.equal(results.filter((r) => r === false).length, 6, 'and refused the rest')

    await conn.handleAnswer({ type: 'answer', sdp: 'mock-answer-sdp' })
    assert.equal(pc._candidates.length, 64)
  })

  it('holds when remoteDescription is a truthy empty object, as the real binding returns', async () => {
    // The mock returns null before setRemoteDescription, which is what the
    // spec says and what browsers do. node-datachannel's polyfill returns a
    // truthy `{ sdp: '' }` instead. A `!remoteDescription` guard is therefore
    // DEAD CODE under the binding while passing every test here -- which is
    // exactly how this fix was written the first time, and the unit suite had
    // nothing to say about it. This pins the binding's shape.
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    await conn.createOffer()
    const pc = _lastMockPC
    Object.defineProperty(pc, 'remoteDescription', {
      get: () => ({ sdp: '' }), configurable: true,
    })

    const accepted = await conn.addIceCandidate({ candidate: 'early-1' })

    assert.equal(accepted, true, 'an empty sdp is not a remote description')
    assert.deepEqual(pc._candidates, [], 'so the candidate is held, not discarded')
  })

  it('does not hold a candidate the answerer receives, since it already has the offer', async () => {
    // handleOffer sets the remote description before any candidate can arrive,
    // so the answerer never buffers -- only the offerer is exposed to the race.
    const conn = new WebRTCPeerConnection({ localPodId: 'b', remotePodId: 'a' })
    await conn.handleOffer({ type: 'offer', sdp: 'mock-offer-sdp' })
    const pc = _lastMockPC

    await conn.addIceCandidate({ candidate: 'after-offer' })
    assert.deepEqual(pc._candidates.map((c) => c.candidate), ['after-offer'])
  })
})

describe('WebRTCPeerConnection failed state', () => {
  it('reports a terminally failed connection as failed, not connecting', async () => {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    await conn.createOffer()
    const pc = _lastMockPC
    const errors = []
    conn.onError((e) => errors.push(e.message))

    assert.equal(conn.state, 'connecting')
    pc.connectionState = 'failed'
    pc.onconnectionstatechange()

    assert.equal(conn.state, 'failed', 'a dead connection must not still claim "connecting"')
    assert.equal(conn.isOpen, false)
    assert.ok(errors.some((m) => /failed/.test(m)), 'and the error is still reported')
  })

  it('sets the state before firing the error, so an onError handler sees it', async () => {
    // WebRTCMeshManager reconnects from onError. A handler that inspects
    // state must not observe 'connecting' on a connection that has failed.
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    await conn.createOffer()
    const pc = _lastMockPC
    const seen = []
    conn.onError(() => seen.push(conn.state))

    pc.connectionState = 'failed'
    pc.onconnectionstatechange()

    assert.deepEqual(seen, ['failed'])
  })

  it('does not close on failure, so ICE restart can still recover it', async () => {
    // Closing on `failed` was tried and broke auto-reconnect. The connection
    // stays usable for a restart; only the reported state changes.
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    await conn.createOffer()
    const pc = _lastMockPC
    const closes = []
    conn.onClose(() => closes.push(true))

    pc.connectionState = 'failed'
    pc.onconnectionstatechange()
    assert.equal(closes.length, 0, 'failure is not a close')

    // The DataChannel coming back up is a real recovery.
    _lastMockDC.onopen()
    assert.equal(conn.state, 'connected', 'failed must not be a dead end')
  })

  it('close() on a failed connection still reaches closed', async () => {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    await conn.createOffer()
    const pc = _lastMockPC
    pc.connectionState = 'failed'
    pc.onconnectionstatechange()
    assert.equal(conn.state, 'failed')

    conn.close()
    assert.equal(conn.state, 'closed')
    assert.equal(conn.isOpen, false)
  })
})

describe('WebRTCPeerConnection reconnect', () => {
  it('reconnect() requests an ICE restart and returns a fresh offer', async () => {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    await conn.createOffer()
    const offer = await conn.reconnect()
    assert.equal(offer.type, 'offer')
    assert.equal(offer.sdp, 'mock-restart-offer-sdp')
    assert.equal(conn.state, 'connecting')
  })

  it('reconnect() throws when no underlying connection exists yet', async () => {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    await assert.rejects(() => conn.reconnect(), /call createOffer/)
  })

  it('reconnect() throws on a closed connection', async () => {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    await conn.createOffer()
    conn.close()
    await assert.rejects(() => conn.reconnect(), /closed/)
  })

  it('onStateChange fires connecting, then connected on data-channel open, then closed', async () => {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    const transitions = []
    conn.onStateChange((s) => transitions.push(s))

    await conn.createOffer()
    assert.deepEqual(transitions, ['connecting'])

    _lastMockDC.onopen() // simulate the data channel opening
    assert.deepEqual(transitions, ['connecting', 'connected'])

    conn.close()
    assert.deepEqual(transitions, ['connecting', 'connected', 'closed'])
  })

  it('onStateChange does not fire duplicate entries for a repeated state', async () => {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    const transitions = []
    conn.onStateChange((s) => transitions.push(s))
    await conn.createOffer()
    conn.close()
    conn.close() // second call is a no-op guarded before #setState — no duplicate 'closed'
    assert.deepEqual(transitions, ['connecting', 'closed'])
  })

  it('close() does not recurse when the DataChannel closes synchronously', async () => {
    // Two changes that are each correct alone: close() releases the underlying
    // objects *before* setting the state (so a remote-closed connection still
    // gets released), and dc.onclose routes back through close() (so a remote
    // hangup releases our peer connection too). Together they recursed ~2200
    // frames until the stack overflowed, and the release try/catch swallowed
    // the RangeError -- so the symptom was not a crash but an intermittently
    // missing 'closed', failing this file roughly half the time.
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    const transitions = []
    conn.onStateChange((s) => transitions.push(s))
    await conn.createOffer()

    const pc = _lastMockPC
    const dc = _lastMockDC
    let dcCloseCalls = 0
    const release = dc.close.bind(dc)
    dc.close = () => { dcCloseCalls += 1; release() }

    conn.close()

    assert.equal(dcCloseCalls, 1, 'the DataChannel is released once, not recursively')
    assert.deepEqual(transitions, ['connecting', 'closed'])
    assert.equal(pc.closed, true, 'the peer connection is still released')
  })

  it('a remote hangup releases the peer connection', async () => {
    // The reason dc.onclose goes through close() at all: before it did, a
    // connection closed by the remote peer flipped state without releasing
    // anything, leaking one RTCPeerConnection per remote disconnect.
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    const transitions = []
    conn.onStateChange((s) => transitions.push(s))
    await conn.createOffer()
    const pc = _lastMockPC

    _lastMockDC.onclose() // the remote hung up; nobody called close() locally

    assert.equal(pc.closed, true, 'the peer connection is released, not leaked')
    assert.equal(conn.state, 'closed')
    assert.deepEqual(transitions, ['connecting', 'closed'])
  })
})

// ── getConnectionStats / getAllConnectionStats (mesh health metrics) ──

describe('WebRTCPeerConnection.getConnectionStats', () => {
  it('throws when there is no underlying connection yet', async () => {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    await assert.rejects(() => conn.getConnectionStats(), /no peer connection/)
  })

  it('aggregates data-channel byte/message counters from getStats()', async () => {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    await conn.createOffer()
    const stats = await conn.getConnectionStats()
    assert.equal(stats.remotePodId, 'b')
    assert.equal(stats.state, 'connecting')
    assert.equal(stats.bytesSent, 1000)
    assert.equal(stats.bytesReceived, 2000)
    assert.equal(stats.messagesSent, 10)
    assert.equal(stats.messagesReceived, 20)
  })

  it('derives roundTripTime from the nominated candidate pair', async () => {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    await conn.createOffer()
    const stats = await conn.getConnectionStats()
    assert.equal(stats.roundTripTime, 0.05)
  })

  it('derives packetLossRatio from the STUN request/response ratio', async () => {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    await conn.createOffer()
    const stats = await conn.getConnectionStats()
    assert.ok(Math.abs(stats.packetLossRatio - 0.1) < 1e-9) // 1 - 9/10
  })

  it('reports zero loss and null RTT when no candidate-pair stat is present', async () => {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    await conn.createOffer()
    _lastMockPC._mockStatsEntries = [
      { type: 'data-channel', bytesSent: 5, bytesReceived: 5, messagesSent: 1, messagesReceived: 1 },
    ]
    const stats = await conn.getConnectionStats()
    assert.equal(stats.roundTripTime, null)
    assert.equal(stats.packetLossRatio, 0)
  })

  it('ignores a non-nominated candidate pair', async () => {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    await conn.createOffer()
    _lastMockPC._mockStatsEntries = [
      { type: 'candidate-pair', nominated: false, currentRoundTripTime: 0.9, requestsSent: 100, responsesReceived: 1 },
    ]
    const stats = await conn.getConnectionStats()
    assert.equal(stats.roundTripTime, null)
    assert.equal(stats.packetLossRatio, 0)
  })
})

describe('WebRTCMeshManager.getAllConnectionStats', () => {
  it('returns an empty array with no connections', async () => {
    const mgr = new WebRTCMeshManager({ localPodId: 'node-1' })
    assert.deepEqual(await mgr.getAllConnectionStats(), [])
  })

  it('collects stats for every tracked connection', async () => {
    const mgr = new WebRTCMeshManager({ localPodId: 'node-1' })
    const connA = await mgr.connectToPeer('node-2')
    await connA.createOffer()
    const connB = await mgr.connectToPeer('node-3')
    await connB.createOffer()

    const stats = await mgr.getAllConnectionStats()
    assert.equal(stats.length, 2)
    const podIds = stats.map(s => s.remotePodId).sort()
    assert.deepEqual(podIds, ['node-2', 'node-3'])
  })

  it('caches the result on lastStats', async () => {
    const mgr = new WebRTCMeshManager({ localPodId: 'node-1' })
    assert.deepEqual(mgr.lastStats, [])
    const conn = await mgr.connectToPeer('node-2')
    await conn.createOffer()
    const stats = await mgr.getAllConnectionStats()
    assert.deepEqual(mgr.lastStats, stats)
  })

  it('records an error entry instead of throwing when one connection fails', async () => {
    const mgr = new WebRTCMeshManager({ localPodId: 'node-1' })
    await mgr.connectToPeer('node-2') // never calls createOffer() — getConnectionStats() will throw

    const stats = await mgr.getAllConnectionStats()
    assert.equal(stats.length, 1)
    assert.equal(stats[0].remotePodId, 'node-2')
    assert.match(stats[0].error, /no peer connection/)
  })
})

// ── WebRTCMeshManager reconnect-with-backoff ───────────────────────────

describe('WebRTCMeshManager auto-reconnect', () => {
  it('reconnectPeer() manually triggers an ICE restart and notifies onReconnectOffer', async () => {
    const mgr = new WebRTCMeshManager({ localPodId: 'node-1' })
    const conn = await mgr.connectToPeer('node-2')
    await conn.createOffer()

    const offers = []
    mgr.onReconnectOffer((offer, remotePodId) => offers.push({ offer, remotePodId }))

    const offer = await mgr.reconnectPeer('node-2')
    assert.equal(offer.sdp, 'mock-restart-offer-sdp')
    assert.equal(offers.length, 1)
    assert.equal(offers[0].remotePodId, 'node-2')
  })

  it('reconnectPeer() returns null for an unknown pod', async () => {
    const mgr = new WebRTCMeshManager({ localPodId: 'node-1' })
    assert.equal(await mgr.reconnectPeer('nope'), null)
  })

  it('auto-schedules a reconnect (with an ICE-restart offer) after a connection error', async () => {
    const mgr = new WebRTCMeshManager({ localPodId: 'node-1', reconnectBaseDelayMs: 5 })
    const conn = await mgr.connectToPeer('node-2')
    await conn.createOffer()
    const pc = _lastMockPC

    const offers = []
    mgr.onReconnectOffer((offer, remotePodId) => offers.push({ offer, remotePodId }))

    // Simulate a connection failure at the RTCPeerConnection level
    pc.connectionState = 'failed'
    pc.onconnectionstatechange()

    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.ok(offers.length >= 1, 'expected at least one auto-reconnect offer')
    assert.equal(offers[0].remotePodId, 'node-2')
    assert.equal(offers[0].offer.sdp, 'mock-restart-offer-sdp')
  })

  it('gives up after maxReconnectAttempts and logs', async () => {
    const logs = []
    const mgr = new WebRTCMeshManager({
      localPodId: 'node-1', reconnectBaseDelayMs: 2, maxReconnectAttempts: 2,
      onLog: (m) => logs.push(m),
    })
    const conn = await mgr.connectToPeer('node-2')
    await conn.createOffer()
    const pc = _lastMockPC

    // Fire repeated errors faster than backoff can clear, forcing exhaustion
    for (let i = 0; i < 5; i++) {
      pc.connectionState = 'failed'
      pc.onconnectionstatechange()
      await new Promise((resolve) => setTimeout(resolve, 15))
    }

    assert.ok(logs.some(l => l.includes('Giving up reconnecting')))
  })

  it('does not schedule a second reconnect while one is already pending', async () => {
    const mgr = new WebRTCMeshManager({ localPodId: 'node-1', reconnectBaseDelayMs: 50 })
    const conn = await mgr.connectToPeer('node-2')
    await conn.createOffer()
    const pc = _lastMockPC

    const offers = []
    mgr.onReconnectOffer((offer) => offers.push(offer))

    pc.connectionState = 'failed'
    pc.onconnectionstatechange() // schedules attempt #1
    pc.onconnectionstatechange() // must be a no-op — one is already pending
    pc.onconnectionstatechange()

    await new Promise((resolve) => setTimeout(resolve, 80))
    assert.equal(offers.length, 1)
  })

  it('clears reconnect state when the peer connection closes', async () => {
    const mgr = new WebRTCMeshManager({ localPodId: 'node-1', reconnectBaseDelayMs: 5 })
    const conn = await mgr.connectToPeer('node-2')
    await conn.createOffer()
    const pc = _lastMockPC

    pc.connectionState = 'failed'
    pc.onconnectionstatechange() // schedules a reconnect

    const offers = []
    mgr.onReconnectOffer((offer) => offers.push(offer))
    conn.close() // must cancel the pending timer — no reconnect fires afterward

    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(offers.length, 0)
  })
})

// ── WebRTCAdapterFactory ───────────────────────────────────────────────

describe('WebRTCAdapterFactory', () => {
  it('canCreate returns true for webrtc', () => {
    const factory = new WebRTCAdapterFactory()
    assert.equal(factory.canCreate('webrtc'), true)
  })

  it('canCreate returns false for wsh-ws', () => {
    const factory = new WebRTCAdapterFactory()
    assert.equal(factory.canCreate('wsh-ws'), false)
  })

  it('canCreate returns false for wsh-wt', () => {
    const factory = new WebRTCAdapterFactory()
    assert.equal(factory.canCreate('wsh-wt'), false)
  })

  it('create throws without opts.connection', () => {
    const factory = new WebRTCAdapterFactory()
    assert.throws(
      () => factory.create('node-2', {}),
      /requires opts\.connection/,
    )
  })

  it('create returns a WebRTCTransportAdapter', () => {
    const factory = new WebRTCAdapterFactory()
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    const adapter = factory.create('b', { connection: conn })
    assert.ok(adapter instanceof WebRTCTransportAdapter)
  })
})

// ── WebRTCTransportAdapter ─────────────────────────────────────────────

describe('WebRTCTransportAdapter', () => {
  it('constructor sets type to webrtc', () => {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    const adapter = new WebRTCTransportAdapter(conn)
    assert.equal(adapter.type, 'webrtc')
  })

  it('constructor throws without connection', () => {
    assert.throws(
      () => new WebRTCTransportAdapter(null),
      /connection is required/,
    )
  })

  it('starts in disconnected state', () => {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    const adapter = new WebRTCTransportAdapter(conn)
    assert.equal(adapter.state, 'disconnected')
  })

  it('connect transitions to connected state', async () => {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    const adapter = new WebRTCTransportAdapter(conn)
    await adapter.connect()
    assert.equal(adapter.state, 'connected')
    assert.equal(adapter.connected, true)
  })

  it('peerConnection exposes the underlying connection', () => {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    const adapter = new WebRTCTransportAdapter(conn)
    assert.equal(adapter.peerConnection, conn)
  })

  it('close sets state to closed', async () => {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    const adapter = new WebRTCTransportAdapter(conn)
    await adapter.connect()
    adapter.close()
    assert.equal(adapter.state, 'closed')
  })

  it('close fires onClose callback', async () => {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    const adapter = new WebRTCTransportAdapter(conn)
    let closed = false
    adapter.onClose(() => { closed = true })
    adapter.close()
    assert.equal(closed, true)
  })

  it('toJSON returns transport metadata', () => {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    const adapter = new WebRTCTransportAdapter(conn)
    const json = adapter.toJSON()
    assert.equal(json.type, 'webrtc')
    assert.equal(json.state, 'disconnected')
    assert.equal(json.latency, 0)
  })
})

// ── issue #13: renegotiation, ICE restart, and transient disconnects ───
//
// The three behaviours these pin, all measured against two real peers in
// test/real-peer/renegotiation.test.mjs before being written here:
//
//   1. handleOffer() replaced the peer connection unconditionally, so the
//      answer to an ICE-restart offer carried a fresh connection's ICE
//      credentials and DTLS fingerprint and the restarting side rejected it.
//   2. reconnect() moved the state to 'connecting' as its first act, so
//      calling it on a healthy connection made isOpen false — and therefore
//      broadcast() skip the peer — before anything had gone wrong.
//   3. onError fired on 'disconnected', a transient state that usually
//      recovers, and WebRTCMeshManager wires onError to its reconnect
//      backoff. A network blip destroyed a connection that was healing.

describe('sdpSessionId', () => {
  it('reads the session id out of the SDP origin line', () => {
    assert.equal(sdpSessionId('v=0\r\no=rtc 2701644247 0 IN IP4 127.0.0.1\r\ns=-\r\n'), '2701644247')
  })

  it('returns null for SDP without an origin line', () => {
    assert.equal(sdpSessionId('mock-offer-sdp'), null)
    assert.equal(sdpSessionId(''), null)
    assert.equal(sdpSessionId(undefined), null)
  })
})

/** Bring a connection all the way to 'connected' on the mock stack. */
async function connectedConn(opts = {}) {
  const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b', ...opts })
  await conn.createOffer()
  _lastMockPC.connectionState = 'connected'
  _lastMockDC.onopen()
  return conn
}

describe('WebRTCPeerConnection reconnect on a healthy connection', () => {
  it('does nothing and reports that it did nothing', async () => {
    const conn = await connectedConn()
    assert.equal(conn.isOpen, true)

    assert.equal(await conn.reconnect(), null)

    // The regression: this used to be 'connecting' / false.
    assert.equal(conn.state, 'connected')
    assert.equal(conn.isOpen, true)
    assert.equal(_lastMockPC.lastCreateOfferOpts, null, 'no offer should have been created')
  })

  it('renegotiates a healthy connection when explicitly forced', async () => {
    const conn = await connectedConn()
    const offer = await conn.reconnect({ force: true })
    assert.equal(offer.sdp, 'mock-restart-offer-sdp')
    assert.equal(offer.renegotiation, true, 'the offer must be marked as a renegotiation')
    assert.deepEqual(_lastMockPC.lastCreateOfferOpts, { iceRestart: true })
    // Even forced, a renegotiation does not interrupt the data channel.
    assert.equal(conn.state, 'connected')
    assert.equal(conn.isOpen, true)
  })

  it('still repairs when the peer connection failed but the data channel has not noticed', async () => {
    const conn = await connectedConn()
    _lastMockPC.connectionState = 'failed'
    assert.equal(conn.isOpen, true, 'the data channel is still open in this window')
    const offer = await conn.reconnect()
    assert.ok(offer, 'a failed peer connection is not healthy, whatever the channel says')
    assert.equal(offer.renegotiation, true)
  })

  it('declines while a negotiation is already in flight', async () => {
    const conn = await connectedConn()
    _lastMockPC.connectionState = 'failed'
    _lastMockPC.signalingState = 'have-local-offer'
    assert.equal(await conn.reconnect(), null)
    assert.equal(await conn.reconnect({ force: true }), null, 'force does not stack offers either')
  })
})

describe('WebRTCPeerConnection when both sides offer to renegotiate at once', () => {
  let count = 0
  /** Follows the states of a browser: one step after the other, a remote offer rolls the own one back, and an answer needs an offer. */
  class PC extends MockRTCPeerConnection {
    name = '?'
    log = []
    /** What a step waits for, by its name. */
    gates = {}
    #last = Promise.resolve()
    #inTurn(step, run) {
      const done = this.#last.then(() => this.gates[step]).then(run)
      this.#last = done.catch(() => {})
      return done
    }
    #describe(type) { return { type, sdp: `v=0\r\no=${this.name}\r\na=ice-ufrag:${type}${count += 1}\r\n` } }
    createOffer() { return this.#inTurn('createOffer', () => this.#describe('offer')) }
    createAnswer() { return this.#inTurn('createAnswer', () => this.#describe('answer')) }
    setLocalDescription(desc) {
      return this.#inTurn('setLocalDescription', () => {
        if (desc.type === 'offer' && this.signalingState === 'have-remote-offer') throw new Error('wrong state')
        this.signalingState = desc.type === 'offer' ? 'have-local-offer' : 'stable'
        this.log.push(`local ${desc.type}`)
        return super.setLocalDescription(desc)
      })
    }
    setRemoteDescription(desc) {
      return this.#inTurn('setRemoteDescription', () => {
        if (desc.type === 'answer' && this.signalingState !== 'have-local-offer') throw new Error(`wrong state: ${this.signalingState}`)
        this.signalingState = desc.type === 'offer' ? 'have-remote-offer' : 'stable'
        this.log.push(`remote ${desc.type}`)
        return super.setRemoteDescription(desc)
      })
    }
  }
  const mock = globalThis.RTCPeerConnection
  before(() => { globalThis.RTCPeerConnection = PC })
  after(() => { globalThis.RTCPeerConnection = mock })

  /** `low` has the offer that compares lower: it is used. Both call themselves and each other the same. */
  async function pair() {
    const make = async (name, start) => {
      const conn = new WebRTCPeerConnection({ localPodId: 'me', remotePodId: 'you' })
      const description = await start(conn)
      _lastMockPC.name = name
      _lastMockPC.log = []
      return { conn, pc: _lastMockPC, description }
    }
    const low = await make('1', (conn) => conn.createOffer())
    const high = await make('2', (conn) => conn.handleOffer(low.description))
    await low.conn.handleAnswer(high.description)
    low.pc.log = []
    high.pc.log = []
    return { low, high }
  }
  const restart = ({ conn }) => conn.reconnect({ force: true })
  /** An offer or an answer as an earlier release sends it. */
  const older = ({ glare, ...rest }) => rest
  const isIgnored = { ignored: true }

  it('one offer is used, and the other one gives way', async () => {
    const { low, high } = await pair()
    for (let round = 0; round < 3; round += 1) {
      low.pc.log = []
      high.pc.log = []
      const [a, b] = await Promise.all([restart(low), restart(high)])
      const [ofHigh, ofLow] = await Promise.allSettled([high.conn.handleOffer(a), low.conn.handleOffer(b)])
      assert.equal(ofLow.reason?.ignored, true)
      await low.conn.handleAnswer(ofHigh.value)
      assert.deepEqual(low.pc.log, ['local offer', 'remote answer'])
      assert.deepEqual(high.pc.log, ['local offer', 'remote offer', 'local answer'])
    }
  })

  it('reconnect() gives null at every moment while an offer of the peer is being answered (#770)', async () => {
    for (const step of ['setRemoteDescription', 'createAnswer', 'setLocalDescription']) {
      const { low, high } = await pair()
      const offer = await restart(low)
      let go
      high.pc.gates[step] = new Promise((resolve) => { go = resolve })
      const answered = high.conn.handleOffer(offer)
      const turn = () => new Promise((resolve) => { setImmediate(resolve) })
      await turn()
      const own = restart(high)
      await turn()
      go()
      assert.equal(await own, null, step)
      await low.conn.handleAnswer(await answered)
      assert.deepEqual(high.pc.log, ['remote offer', 'local answer'], step)
      assert.equal((await restart(high)).type, 'offer', 'afterwards it works again')
    }
  })

  describe('right after a restart of the peer was answered (#663)', () => {
    /** `high` has just answered a restart of `low`. */
    const answering = async () => {
      const both = await pair()
      const answer = await both.high.conn.handleOffer(await restart(both.low))
      both.high.pc.log = []
      return { ...both, answer }
    }

    it('reconnect() makes its offer 200 ms later, and a second call meanwhile gives null', async () => {
      const { low, high, answer } = await answering()
      const start = performance.now()
      const own = restart(high)
      assert.equal(await restart(high), null)
      assert.deepEqual(high.pc.log, [])
      await low.conn.handleAnswer(answer)
      assert.equal((await own).type, 'offer')
      assert.ok(performance.now() - start > 150)
      await high.conn.handleAnswer(await low.conn.handleOffer(await own))
      const later = performance.now()
      assert.equal((await restart(high)).type, 'offer')
      assert.ok(performance.now() - later < 100)
    })

    it('it gives way to the next offer of the peer', async () => {
      const { low, high, answer } = await answering()
      const own = restart(high)
      await low.conn.handleAnswer(answer)
      await low.conn.handleAnswer(await high.conn.handleOffer(await restart(low)))
      assert.equal(await own, null)
      assert.deepEqual(high.pc.log, ['remote offer', 'local answer'])
    })

    it('it ends with the connection', async () => {
      const { high } = await answering()
      const own = restart(high)
      own.catch(() => {})
      high.conn.close()
      await assert.rejects(own)
    })
  })

  it('an offer of the peer that cannot be answered does not keep reconnect() from working', async () => {
    const { low, high } = await pair()
    const offer = await restart(low)
    const apply = high.pc.setRemoteDescription
    high.pc.setRemoteDescription = async () => { throw new Error('no') }
    await assert.rejects(high.conn.handleOffer(offer), /no/)
    high.pc.setRemoteDescription = apply
    assert.equal((await restart(high)).type, 'offer')
  })

  it('reconnect() gives null while the first offer is being answered', async () => {
    const caller = new WebRTCPeerConnection({ localPodId: 'me', remotePodId: 'you' })
    const conn = new WebRTCPeerConnection({ localPodId: 'me', remotePodId: 'you' })
    const offer = await caller.createOffer()
    let go
    const gate = new Promise((resolve) => { go = resolve })
    globalThis.RTCPeerConnection = class extends PC { gates = { setRemoteDescription: gate } }
    try {
      const answered = conn.handleOffer(offer)
      await new Promise((resolve) => { setImmediate(resolve) })
      const own = conn.reconnect({ force: true })
      go()
      assert.equal(await own, null)
      assert.equal((await answered).type, 'answer')
    } finally { globalThis.RTCPeerConnection = PC }
  })

  it('an earlier release gives way, whichever offer it has', async () => {
    const { low, high } = await pair()
    await restart(high)
    await assert.rejects(low.conn.reconnect({ force: true }).then((offer) => high.conn.handleOffer(older(offer))), isIgnored)
  })

  it('node-datachannel makes an offer on the answering side only when it is told to apply one', async () => {
    const lazy = async () => {
      const both = await pair()
      const { pc } = both.high
      let made
      const offer = new Promise((resolve) => { made = resolve })
      pc.createOffer = () => offer
      pc.getSenders = () => { throw new Error('Not implemented') }
      pc.restartIce = pc.getSenders
      const apply = pc.setLocalDescription.bind(pc)
      pc.asked = 0
      pc.setLocalDescription = async (desc) => {
        if (desc.type === 'offer' && !desc.sdp) { pc.asked += 1; setTimeout(made, 5, { type: 'offer', sdp: 'v=0\r\no=2\r\na=ice-ufrag:lazy\r\n' }); return }
        await apply(desc)
      }
      return both
    }
    const one = await lazy()
    assert.match((await restart(one.high)).sdp, /lazy/)

    // The peer's offer comes while it is made: there is nothing left to do.
    const two = await lazy()
    const own = restart(two.high)
    await two.low.conn.handleAnswer(await two.high.conn.handleOffer(await restart(two.low)))
    assert.equal(await own, null)

    const three = await lazy()
    const closed = restart(three.high)
    three.high.conn.close()
    await assert.rejects(closed, /closed/i)

    // Not on any other stack, however long its createOffer() takes.
    const browser = await lazy()
    const { pc } = browser.high
    pc.getSenders = () => []
    const slow = restart(browser.high)
    await new Promise((r) => { setTimeout(r, 300) })
    assert.equal(pc.asked, 0)
    browser.high.conn.close()
    await assert.rejects(slow, /closed/i)
  })

  it('an offer that was not given out yet gives way', async () => {
    for (const step of ['createOffer', 'setLocalDescription']) {
      const { low, high } = await pair()
      const offer = await restart(high)
      let go
      low.pc.gates[step] = new Promise((resolve) => { go = resolve })
      const own = restart(low)
      await new Promise((r) => { setTimeout(r) })
      const answered = low.conn.handleOffer(offer)
      await new Promise((r) => { setTimeout(r) })
      go()
      assert.equal((await answered).type, 'answer')
      assert.equal(await own, null)
      await high.conn.handleAnswer(await answered)
      assert.ok(await restart(low), 'and the next one is made')
    }
  })

  it('an answer that came before the offer is applied first', async () => {
    const { low, high } = await pair()
    const answer = await high.conn.handleOffer(await restart(low))
    const [, next] = await Promise.all([low.conn.handleAnswer(answer), low.conn.handleOffer(await restart(high))])
    assert.equal(next.type, 'answer')
    assert.deepEqual(low.pc.log, ['local offer', 'remote answer', 'remote offer', 'local answer'])
  })

  it('the candidates of the offer that was ignored are dropped, before and after it', async () => {
    const { low, high } = await pair()
    const [offer, other] = [await restart(low), await restart(high)]
    const of = ({ sdp }, candidate) => ({ candidate, sdpMid: '0', usernameFragment: /ufrag:(\S+)/.exec(sdp)[1] })
    assert.equal(await low.conn.addIceCandidate(of(other, 'ignored 1')), true)
    await assert.rejects(low.conn.handleOffer(other), isIgnored)
    assert.equal(await low.conn.addIceCandidate(of(other, 'ignored 2')), false)
    const answer = await high.conn.handleOffer(offer)
    assert.equal(await low.conn.addIceCandidate(of(answer, 'used')), true)
    await low.conn.handleAnswer(answer)
    assert.deepEqual(low.pc._candidates.map(({ candidate }) => candidate), ['used'])
  })

  it('an offer that does not arrive is given out again, by the manager too', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let now = 0
    t.mock.method(performance, 'now', () => now)
    const { low, high } = await pair()
    const offer = await restart(low)
    const again = []
    low.conn.onResendOffer((o) => again.push(o))
    const other = await restart(high)
    await assert.rejects(low.conn.handleOffer(other), isIgnored)
    t.mock.timers.tick(1000)
    assert.deepEqual(again, [{ ...offer, sent: 2 }])
    assert.equal(await restart(low), null)
    now = 6000
    assert.deepEqual(await restart(low), { ...offer, sent: 3 })
    // Lost, or the signalling is slow. It can be sent again, so it is still used, and goes out at once.
    await assert.rejects(low.conn.handleOffer(other), isIgnored)
    t.mock.timers.tick(0)
    assert.deepEqual(again, [{ ...offer, sent: 2 }, { ...offer, sent: 4 }])
    // Without a way to send it again, the other one is used.
    const alone = await pair()
    now = 0
    await restart(alone.low)
    now = 6000
    assert.equal((await alone.low.conn.handleOffer(await restart(alone.high))).type, 'answer')
    assert.equal(alone.low.pc.signalingState, 'stable')

    const manager = new WebRTCMeshManager({ localPodId: 'me' })
    const conn = await manager.connectToPeer('you')
    await conn.createOffer()
    _lastMockPC.name = '1'
    await conn.handleAnswer({ type: 'answer', sdp: 'v=0\r\no=2\r\n' })
    const offers = []
    manager.onReconnectOffer((o, peer) => offers.push([o, peer]))
    const first = await manager.reconnectPeer('you', { force: true })
    await assert.rejects(conn.handleOffer(other), isIgnored)
    t.mock.timers.tick(1000)
    assert.deepEqual(offers, [[first, 'you'], [{ ...first, sent: 2 }, 'you']])
    // Not when it was answered, or the connection closed.
    await conn.handleAnswer({ type: 'answer', sdp: 'v=0\r\no=2\r\n' })
    await manager.reconnectPeer('you', { force: true })
    await assert.rejects(conn.handleOffer(other), isIgnored)
    conn.close()
    t.mock.timers.tick(1000)
    assert.equal(offers.length, 3)
  })

  it('signalling that leaves `glare` out: one offer is used once they have come again and again', async () => {
    const { low, high } = await pair()
    const [offer, other] = [older(await restart(low)), older(await restart(high))]
    for (let time = 0; time < 2; time += 1) {
      await assert.rejects(low.conn.handleOffer(other), isIgnored)
      await assert.rejects(high.conn.handleOffer(offer), isIgnored)
    }
    await assert.rejects(low.conn.handleOffer(other), isIgnored)
    await low.conn.handleAnswer(await high.conn.handleOffer(offer))
    assert.deepEqual([low.pc.signalingState, high.pc.signalingState], ['stable', 'stable'])
  })

  /** `slow` answers an offer of `first` and restarts itself; that offer arrives before the answer, and is ignored. */
  async function overtaken(first, slow, pass, timers) {
    const answer = pass(await slow.conn.handleOffer(pass(await restart(first))))
    const making = restart(slow)
    timers?.tick(200) // it waits after its answer
    const offer = await making
    await assert.rejects(first.conn.handleOffer(pass(offer)), isIgnored)
    await first.conn.handleAnswer(answer)
    return offer
  }

  it('an offer that overtakes the answer before it still counts: its side can restart', async () => {
    // With the marks, the one that compares higher is ignored; without `glare`, each side ignores the other.
    for (const [first, slow, pass] of [['low', 'high', (d) => d], ['low', 'high', older], ['high', 'low', older]]) {
      const sides = await pair()
      const offer = await overtaken(sides[first], sides[slow], pass)
      await sides[slow].conn.handleAnswer(await sides[first].conn.handleOffer(pass({ ...offer, sent: 2 })))
      await sides[slow].conn.handleAnswer(await sides[first].conn.handleOffer(pass(await restart(sides[slow]))))
      assert.deepEqual([sides.low.pc.signalingState, sides.high.pc.signalingState], ['stable', 'stable'])
    }
  })

  it('the side that ignored such an offer makes the peer send it again as soon as the answer is there', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const { low, high } = await pair()
    const [fromLow, fromHigh] = [[], []]
    low.conn.onResendOffer((o) => fromLow.push(o))
    high.conn.onResendOffer((o) => fromHigh.push(o))
    const offer = await overtaken(low, high, (d) => d, t.mock.timers)
    assert.equal(fromLow.length, 1)
    assert.equal((await high.conn.handleOffer(fromLow[0])).repeated, true)
    t.mock.timers.tick(1000)
    assert.deepEqual(fromHigh, [{ ...offer, sent: 2 }])
    await high.conn.handleAnswer(await low.conn.handleOffer(fromHigh[0]))
    t.mock.timers.tick(10_000)
    assert.deepEqual([low.pc.signalingState, high.pc.signalingState, fromLow.length, fromHigh.length], ['stable', 'stable', 1, 1])
  })

  it('an offer taken for an old one counts again when the peer goes on sending it, but not for copies of it', async (t) => {
    let now = 0
    t.mock.method(performance, 'now', () => now)
    // Without `after` and `repeated`, this side cannot know that the peer still waits.
    const strip = ({ after, repeated, ...rest }) => rest
    for (const numbered of [true, false]) {
      const { low, high } = await pair()
      const { sent, ...bare } = strip(await overtaken(low, high, strip))
      const again = (n) => low.conn.handleOffer(numbered ? { ...bare, sent: n } : bare)
      await assert.rejects(again(1), isIgnored)
      for (let copy = 0; copy < 10; copy += 1) {
        if (numbered) now += 5000
        await assert.rejects(again(1), isIgnored)
      }
      now += 5000
      await assert.rejects(again(2), isIgnored)
      now += 5000
      await high.conn.handleAnswer(await again(3))
      assert.deepEqual([low.pc.signalingState, high.pc.signalingState], ['stable', 'stable'])
    }
  })

  it('an offer the peer gave up for its answer is old, also when it comes for the first time', async () => {
    const { low, high } = await pair()
    const late = await restart(high)
    await low.conn.handleAnswer(await high.conn.handleOffer(await restart(low)))
    for (const sent of [1, 1, 1, 1]) await assert.rejects(low.conn.handleOffer({ ...late, sent }), isIgnored)
    assert.equal(low.pc.signalingState, 'stable')
    await high.conn.handleAnswer(await low.conn.handleOffer(await restart(high)))
  })

  it('an old offer that counts again stays so while two offers without `glare` wait for each other', async () => {
    const { low, high } = await pair()
    const late = older(await restart(high))
    await low.conn.handleAnswer(await high.conn.handleOffer(await restart(low)))
    await restart(low)
    const refused = []
    for (let sent = 1; sent <= 6; sent += 1) {
      await low.conn.handleOffer({ ...late, sent }).catch((e) => refused.push(/an old offer/.test(e.message) ? 'old' : 'both'))
    }
    assert.deepEqual(refused, ['old', 'old', 'both', 'both', 'both', 'both'])
  })

  it('a copy with wrong fields that comes first does not shut the peer out', async () => {
    for (const sent of [Number.MAX_SAFE_INTEGER, 1, undefined]) {
      const { low, high } = await pair()
      const old = await restart(high)
      await low.conn.handleAnswer(await high.conn.handleOffer(await restart(low)))
      const offer = await restart(high)
      await assert.rejects(low.conn.handleOffer({ ...offer, after: old.after, sent }), isIgnored)
      let answer = null
      for (let n = 1; n <= 4 && !answer; n += 1) answer = await low.conn.handleOffer({ ...offer, sent: n }).catch(() => null)
      await high.conn.handleAnswer(answer)
      assert.deepEqual([low.pc.signalingState, high.pc.signalingState], ['stable', 'stable'])
    }
  })

  it('an offer that comes twice gets the same answer, and an own offer made since stays', async () => {
    const { low, high } = await pair()
    const offer = await restart(low)
    const [first, atOnce] = await Promise.all([high.conn.handleOffer(offer), high.conn.handleOffer(offer)])
    assert.deepEqual(atOnce, { ...first, repeated: true })
    const own = await restart(high)
    high.pc.log = []
    assert.deepEqual(await high.conn.handleOffer(offer), atOnce)
    assert.deepEqual(high.pc.log, [])
    // The peer had not got the answer, and ignored the own offer: it was not given up, so it is still good.
    await assert.rejects(low.conn.handleOffer(own), isIgnored)
    await low.conn.handleAnswer(atOnce)
    await high.conn.handleAnswer(await low.conn.handleOffer(own))
    assert.equal(high.pc.signalingState, 'stable')
  })

  it('an old offer is refused, whether it was answered or ignored', async () => {
    const { low, high } = await pair()
    const [answered, ignored] = [await restart(low), await restart(high)]
    await assert.rejects(low.conn.handleOffer(ignored), isIgnored)
    await low.conn.handleAnswer(await high.conn.handleOffer(answered))
    await low.conn.handleAnswer(await high.conn.handleOffer(await restart(low)))
    for (const own of [false, true]) {
      if (own) for (const side of [low, high]) await restart(side)
      for (const side of [low, high]) side.pc.log = []
      await assert.rejects(low.conn.handleOffer(ignored), isIgnored)
      await assert.rejects(high.conn.handleOffer(answered), isIgnored)
      assert.deepEqual([low.pc.log, high.pc.log], [[], []])
    }
  })

  it('an answer to an earlier offer is not taken for the one that waits, from an earlier release too', async () => {
    const earlier = ({ answers, ...rest }) => rest
    for (const as of [(answer) => answer, earlier]) {
      const { low, high } = await pair()
      const late = []
      for (let round = 0; round < 2; round += 1) {
        const answer = as(await high.conn.handleOffer(await restart(low)))
        await low.conn.handleAnswer(answer)
        late.push(answer)
      }
      const offer = await restart(low)
      for (const answer of late) await assert.rejects(low.conn.handleAnswer(answer), isIgnored)
      await low.conn.handleAnswer(as(await high.conn.handleOffer(offer)))
      assert.equal(low.pc.signalingState, 'stable')
    }
  })

  it('an offer that cannot be applied does not make the one in use an old one', async () => {
    const { low, high } = await pair()
    const good = await restart(low)
    const answer = await high.conn.handleOffer(good)
    const apply = high.pc.setRemoteDescription
    high.pc.setRemoteDescription = async () => { throw new Error('bad sdp') }
    await assert.rejects(high.conn.handleOffer({ ...good, sdp: 'a=ice-ufrag:bad\r\n' }), /bad sdp/)
    high.pc.setRemoteDescription = apply
    assert.equal((await high.conn.handleOffer(good)).sdp, answer.sdp)
    // The same with an own offer under way.
    await low.conn.handleAnswer(answer)
    const own = await restart(low)
    low.pc.setRemoteDescription = async () => { throw new Error('bad sdp') }
    await assert.rejects(low.conn.handleOffer({ ...own, sdp: 'a=ice-ufrag:bad\r\n' }), /bad sdp/)
    delete low.pc.setRemoteDescription
    await low.conn.handleAnswer(await high.conn.handleOffer(own))
    assert.equal(low.pc.signalingState, 'stable')
  })

  it('a stack that keeps its ICE generation in a restart, as libdatachannel does, can go on restarting', async () => {
    const { low, high } = await pair()
    for (const { pc } of [low, high]) {
      const generation = /ufrag:(\S+)/.exec(pc.localDescription.sdp)[1]
      const same = (make) => () => make().then(({ type, sdp }) => ({ type, sdp: sdp.replace(/ufrag:\S+/, `ufrag:${generation}`) }))
      pc.createOffer = same(pc.createOffer.bind(pc))
      pc.createAnswer = same(pc.createAnswer.bind(pc))
    }
    for (let round = 0; round < 3; round += 1) {
      // Their offers are the same as before, to the letter, and still those of a new restart.
      const [offer, other] = [await restart(low), await restart(high)]
      const answers = await Promise.allSettled([high.conn.handleOffer(offer), low.conn.handleOffer(other)])
      assert.equal(answers.filter(({ reason }) => reason?.ignored).length, 1)
      const kept = answers.findIndex(({ value }) => value)
      await [low, high][kept].conn.handleAnswer(answers[kept].value)
      assert.deepEqual([low.pc.signalingState, high.pc.signalingState], ['stable', 'stable'])
      await high.conn.handleAnswer(await low.conn.handleOffer(await restart(high)))
      assert.deepEqual([low.pc.signalingState, high.pc.signalingState], ['stable', 'stable'])
    }
  })
})

describe('WebRTCPeerConnection handleOffer renegotiation', () => {
  it('applies a renegotiation offer to the existing peer connection', async () => {
    const conn = await connectedConn()
    const pcBefore = _lastMockPC
    const dcBefore = _lastMockDC

    const answer = await conn.handleOffer({ type: 'offer', sdp: 'remote-restart-sdp', renegotiation: true })

    assert.equal(answer.type, 'answer')
    assert.equal(answer.renegotiation, true, 'the answer is marked too, for symmetry on the wire')
    assert.equal(_lastMockPC, pcBefore, 'no new RTCPeerConnection may be constructed')
    assert.equal(pcBefore.closed, false, 'the live connection must not be torn down')
    assert.equal(pcBefore.remoteDescription.sdp, 'remote-restart-sdp')
    assert.equal(_lastMockDC, dcBefore, 'the data channel survives')
  })

  it('leaves state, channel and callbacks intact across a renegotiation', async () => {
    const conn = await connectedConn()
    const received = []
    conn.onMessage((m) => received.push(m))
    let closes = 0
    conn.onClose(() => { closes += 1 })

    await conn.handleOffer({ type: 'offer', sdp: 'remote-restart-sdp', renegotiation: true })

    assert.equal(conn.state, 'connected')
    assert.equal(conn.isOpen, true)
    assert.equal(closes, 0, 'a renegotiation is not a close')
    _lastMockDC.onmessage({ data: '{"after":"renegotiation"}' })
    assert.deepEqual(received, [{ after: 'renegotiation' }])
  })

  it('refuses a renegotiation offer when there is no connection to renegotiate', async () => {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    await assert.rejects(
      () => conn.handleOffer({ type: 'offer', sdp: 'restart', renegotiation: true }),
      /no existing connection/,
    )
  })

  it('treats renegotiation: false as a fresh offer even on a live connection', async () => {
    const conn = await connectedConn()
    const pcBefore = _lastMockPC
    await conn.handleOffer({ type: 'offer', sdp: 'fresh-sdp', renegotiation: false })
    assert.notEqual(_lastMockPC, pcBefore, 'an explicit false must build a new connection')
  })

  it('keeps the open peer connection at a fresh offer, and releases it without reporting a close once it is dead', async () => {
    // Without an identity nothing shows that the offer is the peer's, so the open connection goes on until it is over.
    // Releasing it must not fire onClose, or WebRTCMeshManager deletes the connection we are in the middle of re-establishing.
    const conn = await connectedConn()
    const pcBefore = _lastMockPC
    const dcBefore = _lastMockDC
    let closes = 0
    conn.onClose(() => { closes += 1 })

    await conn.handleOffer({ type: 'offer', sdp: 'fresh-offer-sdp' })

    assert.notEqual(_lastMockPC, pcBefore)
    assert.deepEqual([pcBefore.closed, conn.state, conn.isOpen], [false, 'connected', true])

    dcBefore.onclose()
    assert.equal(pcBefore.closed, true, 'the superseded peer connection must be released')
    assert.equal(dcBefore.readyState, 'closed')
    assert.equal(closes, 0, 'releasing it is not a connection close')
    assert.equal(conn.state, 'connecting', 'we are negotiating a new session')
  })
})

describe('WebRTCPeerConnection disconnected grace period', () => {
  it('does not report a transient disconnect that recovers', async () => {
    const conn = await connectedConn({ disconnectedGraceMs: 60 })
    const errors = []
    conn.onError((e) => errors.push(e))

    _lastMockPC.connectionState = 'disconnected'
    _lastMockPC.onconnectionstatechange()
    await new Promise((r) => setTimeout(r, 20))
    _lastMockPC.connectionState = 'connected'
    _lastMockPC.onconnectionstatechange()

    await new Promise((r) => setTimeout(r, 80))
    assert.deepEqual(errors, [], 'a blip that healed is not an error')
  })

  it('reports a disconnect that outlasts the grace period', async () => {
    const conn = await connectedConn({ disconnectedGraceMs: 20 })
    const errors = []
    conn.onError((e) => errors.push(e))

    _lastMockPC.connectionState = 'disconnected'
    _lastMockPC.onconnectionstatechange()
    assert.deepEqual(errors, [], 'not immediately')

    await new Promise((r) => setTimeout(r, 70))
    assert.equal(errors.length, 1)
    assert.match(errors[0].message, /disconnected/)
  })

  it('reports failed immediately, without waiting out the grace period', async () => {
    const conn = await connectedConn({ disconnectedGraceMs: 10_000 })
    const errors = []
    conn.onError((e) => errors.push(e))
    _lastMockPC.connectionState = 'failed'
    _lastMockPC.onconnectionstatechange()
    assert.equal(errors.length, 1)
    assert.match(errors[0].message, /failed/)
  })

  it('cancels a pending disconnect report when the connection is closed', async () => {
    const conn = await connectedConn({ disconnectedGraceMs: 20 })
    const errors = []
    conn.onError((e) => errors.push(e))
    _lastMockPC.connectionState = 'disconnected'
    _lastMockPC.onconnectionstatechange()
    conn.close()
    await new Promise((r) => setTimeout(r, 70))
    assert.deepEqual(errors, [])
  })

  it('does not stack grace timers across repeated disconnected events', async () => {
    const conn = await connectedConn({ disconnectedGraceMs: 20 })
    const errors = []
    conn.onError((e) => errors.push(e))
    _lastMockPC.connectionState = 'disconnected'
    for (let i = 0; i < 5; i++) _lastMockPC.onconnectionstatechange()
    await new Promise((r) => setTimeout(r, 70))
    assert.equal(errors.length, 1)
  })
})

describe('WebRTCMeshManager and transient disconnects', () => {
  it('does not schedule a reconnect for a disconnect that recovers', async () => {
    const mgr = new WebRTCMeshManager({
      localPodId: 'node-1', reconnectBaseDelayMs: 5, disconnectedGraceMs: 60,
    })
    const conn = await mgr.connectToPeer('node-2')
    await conn.createOffer()
    const pc = _lastMockPC
    const offers = []
    mgr.onReconnectOffer((offer) => offers.push(offer))

    pc.connectionState = 'disconnected'
    pc.onconnectionstatechange()
    await new Promise((r) => setTimeout(r, 20))
    pc.connectionState = 'connected'
    pc.onconnectionstatechange()

    await new Promise((r) => setTimeout(r, 90))
    assert.deepEqual(offers, [], 'the connection was healing; leave it alone')
  })

  it('schedules one for a disconnect that persists', async () => {
    const mgr = new WebRTCMeshManager({
      localPodId: 'node-1', reconnectBaseDelayMs: 5, disconnectedGraceMs: 20,
    })
    const conn = await mgr.connectToPeer('node-2')
    await conn.createOffer()
    const pc = _lastMockPC
    const offers = []
    mgr.onReconnectOffer((offer) => offers.push(offer))

    pc.connectionState = 'disconnected'
    pc.onconnectionstatechange()

    for (let i = 0; i < 200 && offers.length === 0; i += 1) await new Promise((r) => setTimeout(r, 10))
    await new Promise((r) => setTimeout(r, 60)) // and no second one
    assert.equal(offers.length, 1)
    assert.equal(offers[0].renegotiation, true, 'the peer must be told to renegotiate, not reconnect')
  })

  it('marks every auto-reconnect offer as a renegotiation', async () => {
    const mgr = new WebRTCMeshManager({ localPodId: 'node-1', reconnectBaseDelayMs: 5 })
    const conn = await mgr.connectToPeer('node-2')
    await conn.createOffer()
    const pc = _lastMockPC
    const offers = []
    mgr.onReconnectOffer((offer) => offers.push(offer))
    pc.connectionState = 'failed'
    pc.onconnectionstatechange()
    await new Promise((r) => setTimeout(r, 30))
    assert.ok(offers.length >= 1)
    assert.equal(offers[0].renegotiation, true)
  })

  it('reconnectPeer() leaves a healthy connection alone unless forced', async () => {
    const mgr = new WebRTCMeshManager({ localPodId: 'node-1' })
    const conn = await mgr.connectToPeer('node-2')
    await conn.createOffer()
    _lastMockPC.connectionState = 'connected'
    _lastMockDC.onopen()

    const offers = []
    mgr.onReconnectOffer((offer) => offers.push(offer))

    assert.equal(await mgr.reconnectPeer('node-2'), null)
    assert.deepEqual(offers, [], 'and it notifies nobody')
    assert.equal(conn.isOpen, true)

    const forced = await mgr.reconnectPeer('node-2', { force: true })
    assert.equal(forced.renegotiation, true)
    assert.equal(offers.length, 1)
  })
})

// ── one-time note when a failure likely needs an ICE server ───────────

describe('no-ICE-server note', () => {
  async function failedConn(opts = {}) {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b', ...opts })
    await conn.createOffer()
    const pc = _lastMockPC
    pc.connectionState = 'failed'
    pc.onconnectionstatechange()
    return conn
  }

  it('logs once, with how to configure a server, when a connection with no ICE servers fails', async () => {
    resetNoIceServersNote()
    const logs = []
    await failedConn({ onLog: (m) => logs.push(m) })
    await failedConn({ onLog: (m) => logs.push(m) })
    const notes = logs.filter((m) => /no ICE servers/i.test(m))
    assert.equal(notes.length, 1, 'once per process, not once per failure')
    assert.match(notes[0], /iceServers/)
    assert.match(notes[0], /PUBLIC_STUN_SERVERS/)
  })

  it('does not log when ICE servers were supplied', async () => {
    resetNoIceServersNote()
    const logs = []
    await failedConn({ iceServers: [{ urls: 'stun:stun.example.com' }], onLog: (m) => logs.push(m) })
    assert.equal(logs.filter((m) => /no ICE servers/i.test(m)).length, 0)
  })

  it('falls back to console.warn when no onLog is given', async () => {
    resetNoIceServersNote()
    const warns = []
    const prev = console.warn
    console.warn = (m) => warns.push(String(m))
    try { await failedConn() } finally { console.warn = prev }
    assert.equal(warns.filter((m) => /no ICE servers/i.test(m)).length, 1)
  })
})

describe('an offer after an attempt that came to nothing', () => {
  it('closes the RTCPeerConnection of that attempt if it is asked to, and not one that is open', async () => {
    const made = []
    const prev = globalThis.RTCPeerConnection
    globalThis.RTCPeerConnection = class extends MockRTCPeerConnection { constructor(config) { super(config); made.push(this) } }
    try {
      const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b', iceServers: [] })
      const states = []
      conn.onStateChange((s) => states.push(s))
      await conn.createOffer()
      await conn.createOffer()
      assert.deepEqual(made.map((pc) => pc.closed), [false, false], 'the peer may still be opening it')
      await conn.createOffer({ replace: true })
      assert.deepEqual(made.map((pc) => pc.closed), [false, true, false])
      assert.equal(states.includes('closed'), false, 'the connection itself goes on')
      _lastMockDC.readyState = 'open'
      _lastMockDC.onopen()
      assert.equal(conn.isOpen, true)
      assert.deepEqual(made.map((pc) => pc.closed), [true, true, false], 'the peer is on the new one now')
      await conn.createOffer({ replace: true })
      assert.deepEqual(made.map((pc) => pc.closed), [true, true, false, false])
      conn.close()
      assert.deepEqual(made.map((pc) => pc.closed), [true, true, true, true])
    } finally { globalThis.RTCPeerConnection = prev }
  })

  it('the open connection before it is used until the new one is open, and its end says nothing about the new one (#701)', async () => {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b', iceServers: [] })
    const got = [], errors = []
    let closes = 0
    conn.onMessage((m) => got.push(m))
    conn.onError((e) => errors.push(e))
    conn.onClose(() => { closes += 1 })
    const open = async () => {
      await conn.createOffer()
      const [pc, dc] = [_lastMockPC, _lastMockDC]
      return { pc, dc, done() { dc.onopen() } }
    }
    const first = await open()
    first.done()
    const second = await open()
    first.dc.onmessage({ data: '"before the answer"' })
    assert.deepEqual(got, ['before the answer'])
    // What a browser does when the peer closes the RTCPeerConnection, as it does when it answers.
    first.dc.onerror({ error: new Error('User-Initiated Abort') })
    first.dc.onclose()
    assert.deepEqual([errors.length, closes, conn.state], [0, 0, 'connecting'])
    assert.equal(first.pc.closed, true)
    second.done()
    assert.equal(conn.isOpen, true)
    assert.equal(second.pc.closed, false)
    conn.close()
  })

  const track = async (run, PC = MockRTCPeerConnection) => {
    const made = []
    const prev = globalThis.RTCPeerConnection
    globalThis.RTCPeerConnection = class extends PC { constructor(config) { super(config); made.push(this) } }
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b', iceServers: [] })
    const got = []
    conn.onMessage((m) => got.push(m))
    try { await run(conn, made, got, () => made.map((pc) => pc.closed)) } finally { conn.close(); globalThis.RTCPeerConnection = prev }
  }

  it('abandonOffer(): the open connection before the offer is in use again (#715)', async () => {
    await track(async (conn, made, got, closed) => {
      assert.equal(conn.abandonOffer(), false, 'nothing to go back to')
      await conn.createOffer()
      assert.equal(conn.abandonOffer(), false, 'nor here')
      const dc = _lastMockDC
      await conn.handleAnswer({ type: 'answer', sdp: 'x' })
      dc.onopen()
      assert.equal(conn.abandonOffer(), false, 'it is open')
      const states = []
      conn.onStateChange((s) => states.push(s))
      await conn.createOffer()
      await conn.createOffer({ replace: true })
      assert.equal(conn.isOpen, false)
      assert.equal(conn.abandonOffer(), true)
      assert.deepEqual(states, ['connecting', 'connected'])
      assert.deepEqual(closed(), [false, true, true])
      assert.equal(conn.isOpen, true)
      dc.onmessage({ data: '"still"' })
      assert.deepEqual(got, ['still'])
      conn.send('hello')
      dc.onclose()
      assert.equal(conn.state, 'closed', 'its end counts again')
    })
  })

  it('abandonOffer(): also once the offer has its answer, as long as that one is not open; not if the connection before is closed (#715)', async () => {
    await track(async (conn) => {
      await conn.createOffer()
      const dc = _lastMockDC
      dc.onopen()
      await conn.createOffer()
      await conn.handleAnswer({ type: 'answer', sdp: 'x' })
      assert.equal(conn.abandonOffer(), true)
      assert.equal(conn.isOpen, true)
      await conn.createOffer()
      dc.onclose()
      assert.equal(conn.abandonOffer(), false)
      assert.equal(conn.state, 'connecting')
    })
  })

  it('one connection is kept, however often a new offer is made: the open one, or the last attempt (#701)', async () => {
    await track(async (conn, made, got, closed) => {
      for (let i = 0; i < 4; i++) await conn.createOffer()
      assert.deepEqual(closed(), [true, true, false, false])
      _lastMockDC.onopen()
      const open = _lastMockDC
      for (let i = 0; i < 4; i++) await conn.createOffer()
      assert.deepEqual(closed(), [true, true, true, false, true, true, true, false])
      open.onmessage({ data: '"still there"' })
      assert.deepEqual(got, ['still there'], 'also when none of the offers was answered')
      _lastMockDC.onopen()
      assert.deepEqual(closed(), [true, true, true, true, true, true, true, false])
    })
  })

  it('an attempt that opens after a newer offer was made stays until that one is open, and does not count as it (#701)', async () => {
    await track(async (conn, made, got, closed) => {
      const states = []
      conn.onStateChange((state) => states.push(state))
      await conn.createOffer()
      const late = _lastMockDC
      await conn.createOffer()
      late.onopen()
      assert.deepEqual(closed(), [false, false], 'the peer would count itself as closed for good')
      assert.deepEqual([conn.state, conn.isOpen, states], ['connecting', false, ['connecting']])
      await conn.createOffer()
      assert.deepEqual(closed(), [false, true, false], 'it is the open one from here on')
      _lastMockDC.onopen()
      assert.deepEqual(closed(), [true, true, false])
      assert.deepEqual([conn.state, conn.isOpen], ['connected', true])
    })
  })

  it('an offer that a newer one overtakes rejects and says so, also when its connection is closed for it (#701)', async () => {
    await track(async (conn, made) => {
      await conn.createOffer()
      _lastMockDC.onopen()
      const overtaken = conn.createOffer()
      made[1].setLocalDescription = () => new Promise(() => {}) // what a closed connection does in a browser
      const last = conn.createOffer()
      await assert.rejects(overtaken, { superseded: true })
      assert.equal((await last).type, 'offer')
    })
  })

  it('of those whose close is still on its way to the peer, one is there at a time (#701)', async () => {
    class Connected extends MockRTCPeerConnection {
      connectionState = 'connected'
      addEventListener() {}
      removeEventListener() {}
    }
    await track(async (conn, made, got, closed) => {
      for (let i = 0; i < 4; i++) { await conn.createOffer(); _lastMockDC.onopen() }
      assert.deepEqual(closed(), [true, true, false, false])
      conn.close()
      made.forEach((pc) => pc.close())
    }, Connected)
  })

  it('nothing of the connection before is delivered once the new one is open, so nothing comes late (#701)', async () => {
    await track(async (conn, made, got) => {
      await conn.createOffer()
      const before = _lastMockDC
      before.onopen()
      await conn.createOffer()
      before.onmessage({ data: '1' })
      _lastMockDC.onopen()
      _lastMockDC.onmessage({ data: '3' })
      before.onmessage?.({ data: '2' })
      assert.deepEqual(got, [1, 3])
    })
  })
})

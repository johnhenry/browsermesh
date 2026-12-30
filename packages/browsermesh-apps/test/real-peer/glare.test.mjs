// Two real PeerNodes (real identities, real data channels, loopback host candidates only) dial each other at the same moment:
// both dials must come back with the one connection, each side holds one session for it, and what one sends the other
// receives once. Then a peer that starts over on a connection the other side still holds is wired in once, not twice.
//
// Same optional `node-datachannel` guard and `REQUIRE_REAL_PEER` hard-fail as every other real-peer suite.
import { describe, it, afterEach, after } from 'node:test'
import assert from 'node:assert/strict'

if (!globalThis.crypto) globalThis.crypto = {}
if (!crypto.randomUUID) crypto.randomUUID = () => `uuid-${Math.random().toString(36).slice(2)}`

let ndc = null
let ndcMain = null
try {
  ndc = await import('node-datachannel/polyfill')
  ndcMain = await import('node-datachannel')
} catch { /* optional dependency absent: the suite below skips */ }

if (!ndc && process.env.REQUIRE_REAL_PEER) {
  throw new Error('REQUIRE_REAL_PEER is set but `node-datachannel` did not load, so the real-peer suite would have skipped and reported success. Install the devDependency, or unset REQUIRE_REAL_PEER to allow the skip.')
}
if (!ndc) describe('glare over real WebRTC peers', () => { it('skipped: optional devDependency `node-datachannel` is not installed', () => {}) })
const describeIfReal = ndc ? describe : describe.skip

const WEBRTC_TIMEOUT_MS = 30_000

async function waitFor(fn, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await fn()) return
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${what}`)
}

describeIfReal('two peers that dial each other at once', () => {
  const open = []
  afterEach(async () => {
    for (const n of open.splice(0)) { try { await n.shutdown() } catch { /* gone */ } try { n.meshManager.closeAll() } catch { /* gone */ } }
  })

  async function pair({ drop = () => false } = {}) {
    Object.assign(globalThis, { RTCPeerConnection: ndc.RTCPeerConnection, RTCIceCandidate: ndc.RTCIceCandidate, RTCSessionDescription: ndc.RTCSessionDescription })
    const { createMeshNode } = await import('@johnhenry/browsermesh-apps')
    const { ManualStrategy, DiscoveryRecord } = await import('@johnhenry/browsermesh-discovery')
    const bus = new Set()
    const transport = () => { let handler = null; const rx = (m) => handler?.(m); bus.add(rx); return { send(m) { if (drop(m)) return; for (const fn of bus) if (fn !== rx) fn(m) }, onMessage(cb) { handler = cb } } }
    const discovery = { a: new ManualStrategy(), b: new ManualStrategy() }
    const nodes = {}
    for (const label of ['a', 'b']) nodes[label] = await createMeshNode({ label, discoveryStrategies: [discovery[label]], signalingTransport: transport(), iceServers: [] })
    open.push(nodes.a, nodes.b)
    discovery.a.addPeer(new DiscoveryRecord({ podId: nodes.b.podId, transport: 'webrtc', label: 'b' }))
    discovery.b.addPeer(new DiscoveryRecord({ podId: nodes.a.podId, transport: 'webrtc', label: 'a' }))
    await nodes.a.discover()
    await nodes.b.discover()
    return nodes
  }

  const dial = (from, to) => from.connectToPeer(to.podId, { webrtc: to.podId }, { answerTimeoutMs: WEBRTC_TIMEOUT_MS, openTimeoutMs: WEBRTC_TIMEOUT_MS })

  it('a dial that arrives before the other node is made connects, with and without a DHT on the same transport (#699)', async () => {
    Object.assign(globalThis, { RTCPeerConnection: ndc.RTCPeerConnection, RTCIceCandidate: ndc.RTCIceCandidate, RTCSessionDescription: ndc.RTCSessionDescription })
    const { createMeshNode } = await import('@johnhenry/browsermesh-apps')
    const { WebSocketTransport } = await import('@johnhenry/browsermesh-pod')
    const { MeshIdentityManager } = await import('@johnhenry/browsermesh-core')
    const { createFakeWebSocketNetwork } = await import('../../../browsermesh-pod/test/helpers/fake-websocket.mjs')
    for (const enableDht of [false, true]) {
      const net = createFakeWebSocketNetwork()
      net.registerServer('ws://signal.test', net.createSignalingServer())
      const member = async () => {
        const identityManager = new MeshIdentityManager({})
        const { podId } = await identityManager.create('x')
        const signalingTransport = new WebSocketTransport({ url: 'ws://signal.test', podId, protocol: 'signaling', WebSocket: net.FakeWebSocket })
        await signalingTransport.open()
        const node = async () => { const n = await createMeshNode({ identityManager, identity: { podId }, signalingTransport, discoveryStrategies: [], skipDiscovery: true, enableDht, iceServers: [] }); open.push(n); return n }
        return { podId, node }
      }
      const [early, late] = [await member(), await member()]
      const a = await early.node()
      const dialled = a.connectToPeer(late.podId, { webrtc: late.podId })
      await new Promise((r) => setTimeout(r, 300))
      const b = await late.node()
      assert.ok((await dialled).transport, `DHT ${enableDht}`)
      await waitFor(() => b.hasActiveSession(a.podId), WEBRTC_TIMEOUT_MS, 'a session at the late node')
    }
  })

  it('three times over: both dials resolve, one connection each, and a message is delivered once', async () => {
    for (let round = 0; round < 3; round++) {
      const { a, b } = await pair()
      const [ra, rb] = await Promise.all([dial(a, b), dial(b, a)])
      assert.ok(ra.sessionId && rb.sessionId)
      await waitFor(() => a.hasActiveSession(b.podId) && b.hasActiveSession(a.podId), WEBRTC_TIMEOUT_MS, 'a session on each side')
      assert.equal(a.meshManager.connectionCount, 1, 'one connection at a')
      assert.equal(b.meshManager.connectionCount, 1, 'one connection at b')
      assert.equal(a.sessionsFor(b.podId).length, 1, 'one session at a')
      assert.equal(b.sessionsFor(a.podId).length, 1, 'one session at b')
      const got = []
      b.onIncomingData((from, data) => got.push([from, data]))
      await a.sendTo(b.podId, JSON.stringify({ type: 'hello', n: round }))
      await waitFor(() => got.length >= 1, WEBRTC_TIMEOUT_MS, 'the message to arrive')
      await new Promise((r) => setTimeout(r, 100)) // a duplicate would have arrived by now
      assert.equal(got.length, 1, 'delivered once')
      await a.shutdown(); a.meshManager.closeAll()
      await b.shutdown(); b.meshManager.closeAll()
    }
  })

  it('a connection that the library closes as the answer is applied: the dial makes another one (#730)', async () => {
    // The first answer that is applied gets a wrong fingerprint, so that the handshake fails, as it does by itself now and then.
    const real = ndc.RTCPeerConnection
    let times = 1
    class Failing extends real {
      setRemoteDescription(description) {
        if (description.type !== 'answer' || times-- <= 0) return super.setRemoteDescription(description)
        const sdp = description.sdp.replace(/(a=fingerprint:sha-256 )(..)/, (_, a, hex) => a + (hex === '00' ? '11' : '00'))
        return super.setRemoteDescription(new ndc.RTCSessionDescription({ type: 'answer', sdp }))
      }
    }
    for (const both of [false, true]) {
      times = 1
      const { a, b } = await pair()
      globalThis.RTCPeerConnection = Failing
      try {
        const results = await Promise.all([dial(a, b), ...(both ? [dial(b, a)] : [])])
        for (const { transport } of results) assert.equal(transport, 'webrtc')
        assert.ok(times <= 0)
        await waitFor(() => b.hasActiveSession(a.podId), WEBRTC_TIMEOUT_MS, 'a session on the other side')
        const got = []
        b.onIncomingData((from, data) => got.push(data))
        await a.sendTo(b.podId, 'hello')
        await waitFor(() => got.length === 1, WEBRTC_TIMEOUT_MS, 'the message to arrive')
      } finally { globalThis.RTCPeerConnection = real }
    }
  })

  it('connected, and both dial again: the connection before the new one is closed on both sides (#701)', async () => {
    const { a, b } = await pair()
    const made = []
    globalThis.RTCPeerConnection = class extends ndc.RTCPeerConnection { constructor(config) { super(config); made.push(this) } }
    await dial(a, b)
    await waitFor(() => b.hasActiveSession(a.podId), WEBRTC_TIMEOUT_MS, 'b to have a session')
    await Promise.all([dial(a, b), dial(b, a)])
    await waitFor(() => made.filter((pc) => pc.connectionState === 'connected').length === 2, WEBRTC_TIMEOUT_MS, 'one open connection on each side')
    const got = []
    a.onIncomingData((from, data) => got.push(data))
    b.onIncomingData((from, data) => got.push(data))
    await waitFor(() => a.hasActiveSession(b.podId) && b.hasActiveSession(a.podId), WEBRTC_TIMEOUT_MS, 'a session on each side')
    await a.sendTo(b.podId, JSON.stringify({ type: 'hello' }))
    await b.sendTo(a.podId, JSON.stringify({ type: 'hello' }))
    await waitFor(() => got.length === 2, WEBRTC_TIMEOUT_MS, 'a message each way')
  })

  it('connected, and a new dial fails: what the other side sends still arrives, and the dial after that works (#701)', async () => {
    let lost = false
    const { a, b } = await pair({ drop: (m) => lost && m.type === 'webrtc-offer' })
    await dial(a, b)
    await waitFor(() => b.hasActiveSession(a.podId), WEBRTC_TIMEOUT_MS, 'b to have a session')
    const got = []
    a.onIncomingData((from, data) => got.push(typeof data === 'string' ? data : data.data))
    lost = true
    const failed = await a.connectToPeer(b.podId, { webrtc: b.podId }, { answerTimeoutMs: 500, openTimeoutMs: 500 })
    assert.equal(failed.transport, null)
    await b.sendTo(a.podId, 'on the connection before')
    await waitFor(() => got.length === 1, WEBRTC_TIMEOUT_MS, 'the message on the connection before')
    lost = false
    await dial(a, b)
    // b has it open a moment after a.
    await waitFor(() => b.sendTo(a.podId, 'on the new one').then(() => true, () => false), WEBRTC_TIMEOUT_MS, 'b to send')
    await waitFor(() => got.length === 2, WEBRTC_TIMEOUT_MS, 'the message on the new one')
    assert.equal(a.meshManager.connectionCount, 1)
  })

  it('connected, and a new dial fails: both sides send on the connection before, and it can be restarted (#715)', async () => {
    for (const side of ['a', 'b']) { // the one that made the connection dials again, and the one that answered
      let lost = false
      const nodes = await pair({ drop: (m) => lost && m.type === 'webrtc-offer' })
      await dial(nodes.a, nodes.b)
      await waitFor(() => nodes.b.hasActiveSession(nodes.a.podId), WEBRTC_TIMEOUT_MS, 'b to have a session')
      const [x, y] = side === 'a' ? [nodes.a, nodes.b] : [nodes.b, nodes.a]
      const got = []
      x.onIncomingData((from, data) => got.push(typeof data === 'string' ? data : data.data))
      y.onIncomingData((from, data) => got.push(typeof data === 'string' ? data : data.data))
      const bothSend = async (text) => {
        got.length = 0
        await x.sendTo(y.podId, `${text} x`)
        await y.sendTo(x.podId, `${text} y`)
        await waitFor(() => got.length === 2, WEBRTC_TIMEOUT_MS, `${text}: a message each way`)
      }
      const conn = x.meshManager.getConnection(y.podId)
      for (const times of ['once', 'twice']) {
        lost = true
        const failed = await x.connectToPeer(y.podId, { webrtc: y.podId }, { answerTimeoutMs: 400, openTimeoutMs: 400 })
        assert.equal(failed.transport, null)
        await bothSend(`failed ${times}`)
      }
      assert.deepEqual([conn.isOpen, conn.bound], [true, true])
      lost = false
      const offer = await x.meshManager.reconnectPeer(y.podId, { force: true })
      assert.equal(offer.renegotiation, true)
      await conn.handleAnswer(await y.meshManager.getConnection(x.podId).handleOffer(offer))
      await bothSend('after the restart')
      assert.equal(conn.isOpen, true)
      await dial(x, y)
      await waitFor(() => y.sendTo(x.podId, 'new').then(() => true, () => false), WEBRTC_TIMEOUT_MS, 'the other side to send on the new one')
      assert.equal(conn.isOpen, true)
    }
  })

  it('after the connection closes, the node says the peer is not reachable, and a new dial works', async () => {
    const { a, b } = await pair()
    await dial(a, b)
    await waitFor(() => b.hasActiveSession(a.podId), WEBRTC_TIMEOUT_MS, 'b to have a session')
    a.meshManager.closeAll()
    await waitFor(() => !b.hasActiveSession(a.podId), WEBRTC_TIMEOUT_MS, 'b to see the connection close')
    assert.equal(b.sessionsFor(a.podId).length, 0)
    await dial(b, a)
    await waitFor(() => a.hasActiveSession(b.podId) && b.hasActiveSession(a.podId), WEBRTC_TIMEOUT_MS, 'sessions again')
  })

  it('two calls for the same peer end with one connection, whenever the second comes (#697)', async () => {
    for (const ms of [0, 5, 20, 60]) {
      const { a, b } = await pair()
      let sent = 0
      b.onIncomingData(() => { sent += 1 })
      const first = a.connectToPeer(b.podId, { webrtc: b.podId })
      await new Promise((r) => setTimeout(r, ms))
      const sessions = await Promise.all([first, a.connectToPeer(b.podId, { webrtc: b.podId })])
      for (const s of sessions) assert.ok(s.transport, `${ms} ms: a call has a transport`)
      assert.equal(sessions[0].sessionId, sessions[1].sessionId)
      assert.equal(a.meshManager.connectionCount, 1)
      await a.sendTo(b.podId, 'hello')
      await waitFor(() => sent > 0, WEBRTC_TIMEOUT_MS, 'the message to arrive')
      assert.equal(sent, 1)
    }
  })

  it('a dial outlives a reload of the other page, which only listens afterwards (#695)', async () => {
    Object.assign(globalThis, { RTCPeerConnection: ndc.RTCPeerConnection, RTCIceCandidate: ndc.RTCIceCandidate, RTCSessionDescription: ndc.RTCSessionDescription })
    const { createMeshNode } = await import('@johnhenry/browsermesh-apps')
    const { MeshIdentityManager } = await import('@johnhenry/browsermesh-core')
    const bus = new Map()
    const registered = new Map()
    const make = async (name, onSend = () => {}, known = {}) => {
      let handler = null
      bus.set(name, (m) => handler?.(m))
      const signalingTransport = { send(m) { if (onSend(m) !== false) for (const [to, fn] of [...bus]) if (to !== name) fn(m) }, onMessage(cb) { handler = cb }, onPeerRegistered(cb) { registered.set(name, cb); return () => registered.delete(name) } }
      const node = await createMeshNode({ label: name, discoveryStrategies: [], skipDiscovery: true, signalingTransport, iceServers: [], ...known })
      open.push(node)
      for (const [to, fn] of [...registered]) if (to !== name) fn(node.podId) // as the signalling server does
      return node
    }
    const identityManager = new MeshIdentityManager({})
    const { podId } = await identityManager.create('page')
    const known = { identityManager, identity: { podId } }
    const a = await make('a')
    let answered
    const gone = new Promise((resolve) => { answered = resolve })
    // The page answers and is gone: nothing of it arrives after the answer.
    let over = false
    await make('page', (m) => { if (over) return false; if (m.type === 'webrtc-answer') { over = true; bus.get('a')(m); answered() } return false }, known)
    const dialled = a.connectToPeer(podId, { webrtc: podId })
    await gone
    bus.delete('page')
    open.pop().meshManager.closeAll()
    const page = await make('page again', undefined, known)
    const session = await dialled
    assert.ok(session.transport, 'the dial has a transport')
    const got = []
    page.onIncomingData((from, data) => got.push(data))
    await a.sendTo(podId, 'hello')
    await waitFor(() => got.length >= 1, WEBRTC_TIMEOUT_MS, 'the message to arrive')
  })

  after(() => { try { ndcMain?.cleanup() } catch { /* nothing to clean up */ } })
})

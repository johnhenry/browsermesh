// Run with: node --import ./test/_setup-globals.mjs --test test/connection-closed-early.test.mjs
//
// The other node closes a WebRTC connection before it was open for the one that dials: connectToPeer() rejects, and no session
// stays that nothing would end. The node is a real one, its connections are not.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { createMeshNode } from '../src/mesh-bootstrap.mjs'
import { ManualStrategy } from '@johnhenry/browsermesh-discovery'

const PEER = 'peer'
const EARLY = { code: 'CONNECTION_CLOSED_EARLY' }

/** Just enough of a WebRTCPeerConnection. */
function fakeConnection() {
  const cbs = { state: [], close: [] }
  const conn = {
    remotePodId: PEER, isOpen: false, state: 'connecting', bindingFailure: null, bound: true,
    onIceCandidate() {}, onMessage() {}, onError() {}, send() {},
    onClose(cb) { cbs.close.push(cb) },
    onStateChange(cb) { cbs.state.push(cb) },
    async createOffer() { return { type: 'offer', sdp: 'o' } },
    async handleAnswer() {},
    open() { conn.isOpen = true; conn.state = 'connected'; for (const cb of cbs.state) cb('connected') },
    close(reason = null) {
      Object.assign(conn, { isOpen: false, state: 'closed', bindingFailure: reason })
      for (const cb of cbs.state) cb('closed')
      for (const cb of cbs.close) cb()
    },
  }
  return conn
}

/** `dial(conn)`: connect to the peer over this connection. The peer answers the offer unless `answers` is `false`. */
async function meshNode(t, options = {}) {
  const node = await createMeshNode({
    label: 'dials', signalingTransport: { send() {}, onMessage() {} }, discoveryStrategies: [new ManualStrategy()], skipDiscovery: true, ...options,
  })
  t.after(() => node.shutdown())
  let current = null
  let answers = true
  node.meshManager.connectToPeer = async () => current
  node.meshManager.getConnection = () => current
  node.signaling.onAnswer = (cb) => {
    if (answers) setImmediate(cb, PEER, { type: 'answer', sdp: 'a' }, 'default')
    return () => {}
  }
  const dial = (conn, opts = {}) => {
    current = conn
    answers = opts.answers !== false
    return node.connectToPeer(PEER, { webrtc: PEER }, { answerTimeoutMs: opts.answerTimeoutMs ?? 100, openTimeoutMs: 5000 })
  }
  return { node, dial }
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function hasNothing(node) {
  assert.equal(node.hasActiveSession(PEER), false)
  assert.deepEqual(node.listSessions(), [])
  assert.notEqual(node.registry.getPeer(PEER)?.status, 'connected')
}

describe('connectToPeer: the connection is closed before it was open', () => {
  for (const [name, options] of [['a node', {}], ['with retries', { enableHardening: true, hardeningOptions: { retry: { maxRetries: 1, baseDelayMs: 1, maxDelayMs: 2 } } }]]) {
    it(`${name}: it rejects, and no session stays`, async (t) => {
      const { node, dial } = await meshNode(t, options)
      const conn = fakeConnection()
      setTimeout(() => conn.close(), 30)
      await assert.rejects(dial(conn), { ...EARLY, bindingFailure: null, message: /closed before it opened/ })
      hasNothing(node)
    })
  }

  it('it says so when the peer did not prove its identity', async (t) => {
    const { node, dial } = await meshNode(t)
    const conn = fakeConnection()
    setTimeout(() => conn.close('timeout'), 30)
    await assert.rejects(dial(conn), { ...EARLY, bindingFailure: 'timeout' })
    hasNothing(node)
  })

  it('at once when it was closed while the answer was applied', async (t) => {
    const { node, dial } = await meshNode(t)
    const conn = fakeConnection()
    conn.handleAnswer = async () => { conn.open(); conn.close() }
    const start = performance.now()
    await assert.rejects(dial(conn), EARLY)
    assert.ok(performance.now() - start < 2000, 'not after the timeout')
    hasNothing(node)
  })

  it('at once when it closes while the dial waits for the answer', async (t) => {
    const { node, dial } = await meshNode(t)
    const conn = fakeConnection()
    setTimeout(() => conn.close(), 30)
    const start = performance.now()
    await assert.rejects(dial(conn, { answers: false, answerTimeoutMs: 5000 }), EARLY)
    assert.ok(performance.now() - start < 2000, 'not after the timeout')
    hasNothing(node)
  })

  it('it says so when the answer cannot be applied because of the close', async (t) => {
    const { node, dial } = await meshNode(t)
    const conn = fakeConnection()
    conn.handleAnswer = async () => { conn.state = 'closed'; throw new Error('InvalidStateError') }
    await assert.rejects(dial(conn), EARLY)
    hasNothing(node)
  })

  it('closed at any step after it opened: a session is there only while it is open', async (t) => {
    for (let steps = 0; steps < 30; steps += 1) {
      const { node, dial } = await meshNode(t)
      const conn = fakeConnection()
      setTimeout(async () => {
        conn.open()
        for (let i = 0; i < steps; i += 1) await null
        conn.close()
      }, 30)
      const session = await dial(conn).catch((err) => err)
      await wait(0)
      if (session instanceof Error) {
        assert.equal(session.code, EARLY.code, `${steps} steps: ${session}`)
        hasNothing(node)
      } else {
        assert.equal(session.transport, 'webrtc', `${steps} steps`)
        assert.equal(node.hasActiveSession(PEER), false, `${steps} steps`)
      }
    }
  })
})

describe('connectToPeer: a negotiation that fails for another reason', () => {
  it('still resolves with a session without a transport', async (t) => {
    const { node, dial } = await meshNode(t)
    const session = await dial(fakeConnection(), { answers: false })
    assert.equal(session.transport, null)
    assert.equal(node.hasActiveSession(PEER), true)
  })

  it('also when the answer is refused and the connection stays', async (t) => {
    const { dial } = await meshNode(t)
    const conn = fakeConnection()
    conn.handleAnswer = async () => { throw new Error('the answer was refused') }
    assert.equal((await dial(conn)).transport, null)
  })

  it('that session is replaced by the one of a connection that opens later, and ends with it', async (t) => {
    const { node, dial } = await meshNode(t)
    await dial(fakeConnection(), { answers: false })
    const conn = fakeConnection()
    setTimeout(() => conn.open(), 30)
    const session = await dial(conn)
    assert.deepEqual(node.listSessions().map(({ sessionId }) => sessionId), [session.sessionId])
    assert.equal(node.registry.getPeer(PEER).status, 'connected')
    conn.close()
    assert.equal(node.hasActiveSession(PEER), false)
  })

  it('it goes when the next connection is closed early', async (t) => {
    const { node, dial } = await meshNode(t)
    await dial(fakeConnection(), { answers: false })
    const conn = fakeConnection()
    setTimeout(() => conn.close(), 30)
    await assert.rejects(dial(conn), EARLY)
    hasNothing(node)
  })
})

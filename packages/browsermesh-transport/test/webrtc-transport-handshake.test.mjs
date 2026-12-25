// Run with: node --import ./test/_setup-globals.mjs --test test/webrtc-transport-handshake.test.mjs
//
// #543: a WebRTCTransport whose connection fails before its data channel opens says so, and no step of the handshake is lost
// when the other side is faster than the signalling call that made it answer.
import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { WebRTCTransport } from '../src/websocket.mjs'

class Target {
  l = {}
  addEventListener(e, cb) { (this.l[e] ||= []).push(cb) }
  removeEventListener(e, cb) { this.l[e] = (this.l[e] || []).filter((f) => f !== cb) }
  fire(e, ev = {}) { for (const cb of [...(this.l[e] || [])]) cb(ev) }
}
class Channel extends Target {
  readyState = 'connecting'
  constructor(label) { super(); this.label = label }
  open() { this.readyState = 'open'; this.fire('open') }
  close() { this.readyState = 'closed' }
}
/** Like a real one, it refuses a candidate that comes before the remote description. */
class PC extends Target {
  connectionState = 'new'
  iceConnectionState = 'new'
  signalingState = 'stable'
  channels = []
  candidates = []
  remote = null
  closed = false
  createDataChannel(label) { const c = new Channel(label); this.channels.push(c); return c }
  async createOffer() { return { type: 'offer', sdp: 'offer' } }
  async createAnswer() { return { type: 'answer', sdp: 'answer' } }
  async setLocalDescription() {}
  async setRemoteDescription(d) { this.remote = d }
  async addIceCandidate(c) {
    if (!this.remote) throw new Error('remote candidate without remote description')
    this.candidates.push(c.candidate)
  }
  become(state) { this.connectionState = state; this.iceConnectionState = state; this.fire('connectionstatechange') }
  close() { this.closed = true; this.become('closed') }
}

/** Two ends; `on` may replace a signalling call, and gets the usual one. */
function pair(on = {}) {
  const heard = { alice: {}, bob: {} }
  const pcs = {}
  const make = (me, peer) => {
    const send = {
      sendOffer: (offer) => heard[peer].offer?.({ offer }, me),
      sendAnswer: (answer) => heard[peer].answer?.({ answer }, me),
      sendIceCandidate: (candidate) => heard[peer].ice?.({ candidate }, me),
    }
    const signaler = {
      onOffer: (cb) => { heard[me].offer = cb },
      onAnswer: (cb) => { heard[me].answer = cb },
      onIceCandidate: (cb) => { heard[me].ice = cb },
    }
    for (const [name, usual] of Object.entries(send)) signaler[name] = async (_to, data) => (on[name] ? on[name](data, usual) : usual(data))
    const t = new WebRTCTransport({
      localPodId: me, remotePodId: peer, signaler, config: { iceServers: [] },
      _RTCPeerConnection: class extends PC { constructor() { super(); pcs[me] = this } },
    })
    t.events = []
    for (const e of ['open', 'close', 'error']) t.on(e, () => t.events.push(e))
    return t
  }
  const made = { alice: make('alice', 'bob'), bob: make('bob', 'alice'), heard, pcs }
  all.push(made.alice, made.bob)
  return made
}
const all = []
afterEach(async () => { for (const t of all.splice(0)) await t.close() })

const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)) }
/** 'pending', 'resolved', or the error. */
async function outcome(promise) {
  let is = 'pending'
  promise.then(() => { is = 'resolved' }, (e) => { is = e })
  await settle()
  return is
}

describe('WebRTCTransport: a connection that fails before the channel opens', () => {
  for (const state of ['failed', 'closed']) {
    it(`connect() rejects when the connection becomes ${state} after the answer`, async () => {
      const { alice, pcs, heard } = pair()
      const connecting = alice.connect()
      connecting.catch(() => {})
      await settle()
      heard.alice.answer({ answer: { type: 'answer', sdp: 'answer' } }, 'bob')
      await settle()
      pcs.alice.become(state)
      const e = await outcome(connecting)
      assert.ok(e instanceof Error, `got ${e}`)
      assert.match(e.message, new RegExp(`${state}.*before the data channel opened`))
      assert.equal(alice.state, 'closed')
      assert.deepEqual(alice.events, ['close'])
      if (state === 'failed') assert.equal(pcs.alice.closed, true)
    })

    it(`connect() rejects when the connection becomes ${state} while it waits for the answer`, async () => {
      const { alice, pcs } = pair()
      const connecting = alice.connect()
      connecting.catch(() => {})
      await settle()
      pcs.alice.become(state)
      assert.ok(await outcome(connecting) instanceof Error)
    })

    it(`handleOffer() rejects when the connection becomes ${state}`, async () => {
      const { bob, pcs } = pair()
      const accepting = bob.handleOffer({ type: 'offer', sdp: 'offer' })
      accepting.catch(() => {})
      await settle()
      pcs.bob.become(state)
      const e = await outcome(accepting)
      assert.ok(e instanceof Error, `got ${e}`)
      assert.equal(bob.state, 'closed')
      assert.deepEqual(bob.events, ['close'])
    })
  }

  it('close() during the handshake rejects both', async () => {
    const { alice, bob } = pair()
    const waiting = [alice.connect(), bob.handleOffer({ type: 'offer', sdp: 'offer' })]
    for (const w of waiting) w.catch(() => {})
    await settle()
    await alice.close()
    await bob.close()
    for (const w of waiting) assert.ok(await outcome(w) instanceof Error)
  })

  it('a channel that opens after that changes nothing', async () => {
    const { alice, pcs, heard } = pair()
    const connecting = alice.connect()
    connecting.catch(() => {})
    await settle()
    heard.alice.answer({ answer: { type: 'answer', sdp: 'answer' } }, 'bob')
    await settle()
    pcs.alice.become('failed')
    pcs.alice.channels[0].open()
    await settle()
    assert.equal(alice.state, 'closed')
    assert.deepEqual(alice.events, ['close'])
  })

  it('a connection that closes after it was open fires close once and rejects nothing', async () => {
    const { alice, pcs, heard } = pair()
    const connecting = alice.connect()
    await settle()
    heard.alice.answer({ answer: { type: 'answer', sdp: 'answer' } }, 'bob')
    await settle()
    pcs.alice.channels[0].open()
    await connecting
    pcs.alice.become('failed')
    await settle()
    assert.deepEqual(alice.events, ['open', 'close'])
  })
})

describe('WebRTCTransport: a peer that is faster than the signalling call', () => {
  it('the answer is heard when it arrives before sendOffer() returns', async () => {
    const { alice, pcs, heard } = pair({
      sendOffer: async () => { // such as an HTTP request that ends after the peer has answered
        heard.alice.answer?.({ answer: { type: 'answer', sdp: 'answer' } }, 'bob')
        await settle()
      },
    })
    const connecting = alice.connect()
    await settle()
    await settle()
    assert.equal(pcs.alice.remote?.sdp, 'answer')
    pcs.alice.channels[0].open()
    await connecting
  })

  it('the data channel is adopted when it arrives before sendAnswer() returns', async () => {
    const { bob, pcs } = pair({
      sendAnswer: async () => {
        const channel = new Channel('mesh')
        pcs.bob.fire('datachannel', { channel })
        channel.open()
        await settle()
      },
    })
    const accepting = bob.handleOffer({ type: 'offer', sdp: 'offer' })
    accepting.catch(() => {})
    await settle()
    assert.equal(await outcome(accepting), 'resolved')
    assert.equal(bob.connected, true)
    assert.deepEqual(bob.events, ['open'])
  })

  it('candidates that arrive before the answer are used once it is there, in order', async () => {
    const { alice, pcs, heard } = pair()
    const connecting = alice.connect()
    await settle()
    for (const candidate of ['c1', 'c2']) heard.alice.ice({ candidate: { candidate, sdpMid: '0' } }, 'bob')
    await settle()
    assert.deepEqual(pcs.alice.candidates, [])
    heard.alice.answer({ answer: { type: 'answer', sdp: 'answer' } }, 'bob')
    heard.alice.ice({ candidate: { candidate: 'c3', sdpMid: '0' } }, 'bob')
    await settle()
    assert.deepEqual(pcs.alice.candidates, ['c1', 'c2', 'c3'])
    pcs.alice.channels[0].open()
    await connecting
  })

  it('no more than 64 are held', async () => {
    const { alice, pcs, heard } = pair()
    const connecting = alice.connect()
    await settle()
    for (let i = 0; i < 1000; i++) heard.alice.ice({ candidate: { candidate: `c${i}`, sdpMid: '0' } }, 'bob')
    heard.alice.answer({ answer: { type: 'answer', sdp: 'answer' } }, 'bob')
    await settle()
    assert.equal(pcs.alice.candidates.length, 64)
    pcs.alice.channels[0].open()
    await connecting
  })
})

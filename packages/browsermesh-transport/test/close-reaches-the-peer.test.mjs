// Run with: node --import ./test/_setup-globals.mjs --test test/close-reaches-the-peer.test.mjs
//
// #594: a connection that is closed here stays below until the peer has closed too, or for 3 s. RTCPeerConnection.close() tells the
// peer one time only; the close of a data channel is sent again until it has arrived, as long as the connection is there.
import { afterEach, describe, it, mock } from 'node:test'
import assert from 'node:assert/strict'
import { WebRTCTransport } from '../src/websocket.mjs'
import { WebRTCPeerConnection } from '../src/webrtc.mjs'
import { CLOSE_LINGER_MS } from '../src/close-peer-connection.mjs'

/** An event target that also calls the `on…` property. */
class Target extends EventTarget {
  fire(type, fields = {}) {
    const ev = Object.assign(new Event(type), fields)
    this[`on${type}`]?.(ev)
    this.dispatchEvent(ev)
  }
}
class Channel extends Target {
  readyState = 'connecting'
  constructor(label) { super(); this.label = label }
  close() { this.readyState = 'closing' } // `close` comes when the peer has answered
  ended() { this.readyState = 'closed'; this.fire('close') }
}
const pcs = []
class PC extends Target {
  constructor() { super(); pcs.push(this) }
  connectionState = 'new'
  signalingState = 'stable'
  channels = []
  closed = 0
  createDataChannel(label) { const c = new Channel(label); this.channels.push(c); return c }
  async createOffer() { return { type: 'offer', sdp: 'offer' } }
  async setLocalDescription() {}
  async setRemoteDescription(d) { this.remoteDescription = d }
  async addIceCandidate() {}
  become(state) { this.connectionState = state; this.fire('connectionstatechange') }
  up() { this.become('connected'); for (const c of this.channels) { c.readyState = 'open'; c.fire('open') } }
  close() { this.closed += 1; this.connectionState = 'closed' }
}
const flush = async () => { for (let i = 0; i < 20; i++) await null }

const kinds = {
  /** @returns what both classes have in common: the fake below, what was heard, and how to close. */
  async WebRTCTransport({ up = true } = {}) {
    let pc
    let answer
    const signaler = { sendOffer() {}, sendAnswer() {}, sendIceCandidate() {}, onAnswer(cb) { answer = cb }, onIceCandidate() {} }
    const t = new WebRTCTransport({ localPodId: 'a', remotePodId: 'b', signaler, _RTCPeerConnection: class extends PC { constructor() { super(); pc = this } } })
    const seen = []
    t.on('message', (m) => seen.push(m))
    t.on('close', () => seen.push('close'))
    const dial = t.connect()
    dial.catch(() => {})
    await flush()
    answer({ answer: { type: 'answer', sdp: 'answer' } })
    await flush()
    if (up) { pc.up(); await dial }
    return { pc, seen, close: () => t.close(), state: () => t.state }
  },
  async WebRTCPeerConnection({ up = true } = {}) {
    let pc
    const before = globalThis.RTCPeerConnection
    globalThis.RTCPeerConnection = class extends PC { constructor() { super(); pc = this } }
    try {
      const c = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b', iceServers: [] })
      const seen = []
      c.onMessage((m) => seen.push(m))
      c.onClose(() => seen.push('close'))
      await c.createOffer()
      if (up) pc.up()
      return { pc, seen, close: () => c.close(), state: () => c.state }
    } finally { globalThis.RTCPeerConnection = before }
  },
}

for (const [name, make] of Object.entries(kinds)) {
  describe(`${name}: the close reaches the peer (#594)`, () => {
    afterEach(() => { for (const pc of pcs.splice(0)) pc.become('closed'); mock.timers.reset() })

    it('says at once that it is closed, and keeps the connection until the peer has closed', async () => {
      const { pc, seen, close, state } = await make()
      mock.timers.enable({ apis: ['setTimeout'] })
      close()
      assert.deepEqual([state(), seen, pc.closed], ['closed', ['close'], 0])
      assert.ok(pc.channels.length >= 2 && pc.channels.every((c) => c.readyState === 'closing'))
      mock.timers.tick(100)
      pc.become('disconnected') // may pass
      assert.equal(pc.closed, 0)
      pc.become('closed')
      assert.equal(pc.closed, 1)
      mock.timers.tick(2 * CLOSE_LINGER_MS)
      assert.deepEqual([pc.closed, seen], [1, ['close']])
    })

    it('ends after 3 s when nothing comes from the peer', async () => {
      const { pc, close } = await make()
      mock.timers.enable({ apis: ['setTimeout'] })
      close()
      mock.timers.tick(CLOSE_LINGER_MS - 1)
      assert.equal(pc.closed, 0)
      mock.timers.tick(1)
      assert.equal(pc.closed, 1)
    })

    it('the process ends before: the connection is closed then, and nothing keeps listening', async () => {
      const count = process.listenerCount('exit')
      const [one, two] = [await make(), await make()]
      mock.timers.enable({ apis: ['setTimeout'] })
      one.close()
      two.close()
      assert.equal(process.listenerCount('exit'), count + 1)
      process.listeners('exit').at(-1)()
      assert.deepEqual([one.pc.closed, two.pc.closed, process.listenerCount('exit')], [1, 1, count])
    })

    it('takes nothing from the peer any more', async () => {
      const { pc, seen, close } = await make()
      mock.timers.enable({ apis: ['setTimeout'] })
      for (const c of pc.channels) c.fire('message', { data: '"before"' })
      const before = seen.length
      assert.ok(before >= 2)
      close()
      for (const c of pc.channels) c.fire('message', { data: '"after"' })
      for (const c of pc.channels) c.ended()
      assert.deepEqual(seen.slice(before), ['close'])
    })

    it('ends at once when the peer closed first, or when it never was connected', async () => {
      const first = await make()
      first.pc.channels[0].ended()
      assert.deepEqual([first.pc.closed, first.state(), first.seen], [1, 'closed', ['close']])
      const early = await make({ up: false })
      early.close()
      assert.equal(early.pc.closed, 1)
    })
  })
}

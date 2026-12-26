// Run with: node --import ./test/_setup-globals.mjs --test test/close-reaches-the-peer.test.mjs
//
// #594: a connection that is closed here stays below until the peer has let it go, or for 3 s. RTCPeerConnection.close() tells the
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
  sent = []
  send(data) { this.sent.push(data) }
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
  /** The peer opens a channel. */
  comes(label, readyState = 'open') { const c = new Channel(label); c.readyState = readyState; this.fire('datachannel', { channel: c }); return c }
  async createOffer() { return { type: 'offer', sdp: 'offer' } }
  async createAnswer() { return { type: 'answer', sdp: 'answer' } }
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

    it('says at once that it is closed, and keeps the connection until the peer has let it go', async () => {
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

describe('WebRTCTransport: what still happens on a connection after close() (#594)', () => {
  afterEach(() => { for (const pc of pcs.splice(0)) pc.become('closed'); mock.timers.reset() })

  /** The answering side, whose channels come from the peer. */
  function answering() {
    const heard = []
    const sentIce = []
    const signaler = { sendOffer() {}, sendAnswer() {}, sendIceCandidate(_to, c) { sentIce.push(c.candidate) }, onAnswer() {}, onIceCandidate() {} }
    const t = new WebRTCTransport({ localPodId: 'a', remotePodId: 'b', signaler, _RTCPeerConnection: PC })
    for (const e of ['open', 'message', 'close', 'error', 'ice-candidate']) t.on(e, (x) => heard.push(e === 'message' ? x : e))
    /** @returns {Promise<{pc: PC, dc: Channel, bulk: Channel}>} The connection that is up now. */
    const accept = async () => {
      const done = t.handleOffer({ type: 'offer', sdp: 'offer' })
      const pc = pcs.at(-1)
      await flush()
      pc.become('connected')
      const [dc, bulk] = [pc.comes('mesh'), pc.comes('mesh-bulk')]
      await done
      return { pc, dc, bulk }
    }
    return { t, heard, sentIce, accept }
  }

  it('a channel that the peer opens after it is closed, and nothing on it is heard', async () => {
    const { t, heard, sentIce, accept } = answering()
    const { pc } = await accept()
    mock.timers.enable({ apis: ['setTimeout'] })
    await t.close()
    const before = heard.length
    for (const label of ['mesh', 'mesh-bulk', 'other']) {
      const late = pc.comes(label)
      late.fire('open')
      late.fire('message', { data: 'late' })
      assert.equal(late.readyState, 'closing', label)
    }
    pc.fire('icecandidate', { candidate: { candidate: 'late' } })
    assert.deepEqual([t.state, heard.slice(before), sentIce], ['closed', [], []])
  })

  it('the same object is connected again within the 3 s: the old connection cannot touch the new one', async () => {
    const { t, heard, sentIce, accept } = answering()
    const old = await accept()
    mock.timers.enable({ apis: ['setTimeout'] })
    await t.close()
    const next = await accept()
    const before = heard.length
    const late = [old.pc.comes('mesh'), old.pc.comes('mesh-bulk')]
    for (const c of [old.dc, old.bulk, ...late]) { c.fire('open'); c.fire('message', { data: 'late' }) }
    old.pc.fire('icecandidate', { candidate: { candidate: 'late' } })
    for (const c of [old.dc, old.bulk, ...late]) c.ended()
    old.pc.become('failed')
    t.send('control')
    t.send('bulk', { channel: 'bulk' })
    assert.deepEqual([next.dc.sent, next.bulk.sent, ...late.map((c) => c.sent)], [['control'], ['bulk'], [], []])
    assert.deepEqual([t.state, heard.slice(before), sentIce, next.pc.closed], ['connected', [], [], 0])
  })

  it('an old channel that opens while the same object waits for a new one does not count as the new one', async () => {
    const { t, heard, accept } = answering()
    const old = await accept()
    mock.timers.enable({ apis: ['setTimeout'] })
    await t.close()
    const before = heard.length
    const next = accept()
    old.dc.fire('open')
    old.dc.ended()
    assert.deepEqual([t.state, heard.slice(before)], ['connecting', []])
    await next
    assert.equal(t.state, 'connected')
  })
})

describe('WebRTCPeerConnection: what still happens on a connection after close() (#594)', () => {
  const before = globalThis.RTCPeerConnection
  afterEach(() => { globalThis.RTCPeerConnection = before; for (const pc of pcs.splice(0)) pc.become('closed'); mock.timers.reset() })

  function peer() {
    globalThis.RTCPeerConnection = PC
    const c = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b', iceServers: [] })
    const heard = []
    c.onStateChange((s) => heard.push(s))
    c.onMessage((m) => heard.push(m))
    c.onError(() => heard.push('error'))
    c.onClose(() => heard.push('close'))
    return { c, heard }
  }

  it('close() between "ICE is up" and "the channel is open": it stays closed, whatever the channels say', async () => {
    const { c, heard } = peer()
    await c.createOffer()
    const pc = pcs.at(-1)
    pc.become('connected')
    mock.timers.enable({ apis: ['setTimeout'] })
    c.close()
    assert.equal(pc.closed, 0)
    const before = heard.length
    for (const dc of pc.channels) { dc.fire('open'); dc.fire('message', { data: '1' }); dc.fire('error', { error: new Error('late') }); dc.ended() }
    pc.become('failed')
    assert.deepEqual([c.state, c.isOpen, heard.slice(before)], ['closed', false, []])
  })

  it('an error of an open channel after close() is not reported, so nobody connects again', async () => {
    const { c, heard } = peer()
    await c.createOffer()
    const pc = pcs.at(-1)
    pc.up()
    mock.timers.enable({ apis: ['setTimeout'] })
    c.close()
    const before = heard.length
    for (const dc of pc.channels) dc.fire('error', { error: new Error('User-Initiated Abort') })
    pc.comes('mesh').fire('message', { data: '1' })
    assert.deepEqual([c.state, heard.slice(before)], ['closed', []])
  })
})

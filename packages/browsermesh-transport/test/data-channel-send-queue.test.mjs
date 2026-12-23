// The `sendBuffer` option (#491): hold outgoing frames while a data channel's bufferedAmount is above a high-water
// mark and resume on `bufferedamountlow`. Covered here with a fake channel whose bufferedAmount grows on send():
// the queue itself, then both WebRTC send paths (WebRTCPeerConnection and WebRTCTransport), and that nothing changes
// without the option.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

/** A data channel whose `bufferedAmount` grows by the frame size on send() and falls when the test drains it. */
class FakeDataChannel {
  readyState = 'open'
  bufferedAmount = 0
  bufferedAmountLowThreshold = 0
  sent = []
  onopen = null
  onmessage = null
  onclose = null
  onerror = null
  #listeners = new Map()

  constructor(label = 'mesh') { this.label = label }

  addEventListener(type, cb) {
    if (!this.#listeners.has(type)) this.#listeners.set(type, [])
    this.#listeners.get(type).push(cb)
  }

  removeEventListener(type, cb) {
    this.#listeners.set(type, (this.#listeners.get(type) ?? []).filter((f) => f !== cb))
  }

  #fire(type) {
    for (const cb of this.#listeners.get(type) ?? []) cb({ type })
    const prop = this[`on${type}`]
    if (typeof prop === 'function') prop({ type })
  }

  send(data) {
    if (this.readyState !== 'open') throw new Error('InvalidStateError')
    this.sent.push(data)
    this.bufferedAmount += data.length
  }

  /** The network took `bytes` (default: everything). Fires `bufferedamountlow` on crossing the threshold, as a browser does. */
  flush(bytes = this.bufferedAmount) {
    const before = this.bufferedAmount
    this.bufferedAmount = Math.max(0, before - bytes)
    if (before > this.bufferedAmountLowThreshold && this.bufferedAmount <= this.bufferedAmountLowThreshold) {
      this.#fire('bufferedamountlow')
    }
  }

  open() { this.readyState = 'open'; this.#fire('open') }

  close() { this.readyState = 'closed'; this.#fire('close') }
}

let lastPC = null

class FakePeerConnection {
  channels = []
  connectionState = 'new'
  signalingState = 'stable'
  localDescription = null
  remoteDescription = null
  onicecandidate = null
  ondatachannel = null
  onconnectionstatechange = null

  constructor() { lastPC = this }
  addEventListener() {}
  removeEventListener() {}
  createDataChannel(label) {
    const dc = new FakeDataChannel(label)
    this.channels.push(dc)
    return dc
  }
  async createOffer() { return { type: 'offer', sdp: 'fake-offer' } }
  async createAnswer() { return { type: 'answer', sdp: 'fake-answer' } }
  async setLocalDescription(d) { this.localDescription = d }
  async setRemoteDescription(d) { this.remoteDescription = d }
  async addIceCandidate() {}
  async getStats() { return new Map() }
  close() {}
}

globalThis.RTCPeerConnection = FakePeerConnection

const { DataChannelSendQueue, resolveSendBuffer } = await import('../src/data-channel-send-queue.mjs')
const { WebRTCPeerConnection, WebRTCMeshManager } = await import('../src/webrtc.mjs')
const { WebRTCTransport } = await import('../src/websocket.mjs')

const frame = (n, size = 10) => String(n).padEnd(size, '.')

describe('resolveSendBuffer', () => {
  it('is off for undefined, null and false', () => {
    assert.equal(resolveSendBuffer(undefined), null)
    assert.equal(resolveSendBuffer(null), null)
    assert.equal(resolveSendBuffer(false), null)
  })

  it('fills the defaults', () => {
    assert.deepEqual(resolveSendBuffer({ highWaterMark: 100 }), { highWaterMark: 100, lowWaterMark: 0, maxQueuedBytes: Infinity })
  })

  it('refuses marks that cannot work', () => {
    assert.throws(() => resolveSendBuffer(true), /must be an object/)
    assert.throws(() => resolveSendBuffer({}), /highWaterMark/)
    assert.throws(() => resolveSendBuffer({ highWaterMark: -1 }), /highWaterMark/)
    assert.throws(() => resolveSendBuffer({ highWaterMark: 1.5 }), /highWaterMark/)
    assert.throws(() => resolveSendBuffer({ highWaterMark: 10, lowWaterMark: 11 }), /lowWaterMark/)
    assert.throws(() => resolveSendBuffer({ highWaterMark: 10, maxQueuedBytes: -1 }), /maxQueuedBytes/)
  })
})

describe('DataChannelSendQueue', () => {
  const marks = (o) => resolveSendBuffer(o)

  it('sets bufferedAmountLowThreshold to the low-water mark', () => {
    const dc = new FakeDataChannel()
    new DataChannelSendQueue(dc, marks({ highWaterMark: 30, lowWaterMark: 10 }))
    assert.equal(dc.bufferedAmountLowThreshold, 10)
  })

  it('stops handing frames to the channel above the high-water mark and resumes, in order, on bufferedamountlow', () => {
    const dc = new FakeDataChannel()
    const q = new DataChannelSendQueue(dc, marks({ highWaterMark: 30, lowWaterMark: 10 }))
    const results = []
    for (let i = 0; i < 10; i++) results.push(q.send(frame(i)))

    // Frames 0..3 go out: the channel is at 0, 10, 20, 30 (not above 30) when each is offered. Frame 4 finds 40.
    assert.deepEqual(results, [true, true, true, true, false, false, false, false, false, false])
    assert.equal(dc.sent.length, 4)
    assert.equal(dc.bufferedAmount, 40)
    assert.equal(q.frames, 6)
    assert.equal(q.bytes, 60)

    // Still above the low-water mark: no event, nothing more is sent.
    dc.flush(20)
    assert.equal(dc.sent.length, 4)

    // Down to the low-water mark: the queue refills the channel up to the high-water mark again.
    dc.flush(10)
    assert.equal(dc.bufferedAmount, 40)
    assert.equal(dc.sent.length, 7)
    assert.equal(q.frames, 3)

    dc.flush()
    assert.equal(dc.sent.length, 10)
    assert.equal(q.frames, 0)
    assert.equal(q.bytes, 0)
    assert.deepEqual(dc.sent, Array.from({ length: 10 }, (_, i) => frame(i)))
  })

  it('never lets a later frame overtake a held one', () => {
    const dc = new FakeDataChannel()
    const q = new DataChannelSendQueue(dc, marks({ highWaterMark: 5 }))
    q.send(frame(0))            // channel now at 10, above 5
    assert.equal(q.send(frame(1)), false)
    dc.bufferedAmount = 0       // drained, but the event has not been delivered yet
    assert.equal(q.send(frame(2)), false, 'frame 2 waits behind frame 1')
    assert.deepEqual(dc.sent, [frame(0)])
  })

  it('throws Send queue full past maxQueuedBytes, and holds nothing more', () => {
    const dc = new FakeDataChannel()
    const q = new DataChannelSendQueue(dc, marks({ highWaterMark: 5, maxQueuedBytes: 20 }))
    q.send(frame(0))
    q.send(frame(1))
    q.send(frame(2))
    assert.throws(() => q.send(frame(3)), /Send queue full/)
    assert.equal(q.frames, 2)
  })

  it('a frame sent now throws what the channel throws', () => {
    const dc = new FakeDataChannel()
    const q = new DataChannelSendQueue(dc, marks({ highWaterMark: 5 }))
    dc.readyState = 'closed'
    assert.throws(() => q.send(frame(0)), /InvalidStateError/)
  })

  it('drops held frames when the channel has closed, and reports a later send failure through onError', () => {
    const dc = new FakeDataChannel()
    const errors = []
    const q = new DataChannelSendQueue(dc, marks({ highWaterMark: 5 }), { onError: (e) => errors.push(e) })
    q.send(frame(0))
    q.send(frame(1))
    q.send(frame(2))
    dc.send = () => { throw new Error('boom') }
    dc.flush()
    assert.equal(errors.length, 2)
    assert.equal(q.frames, 0)

    const dc2 = new FakeDataChannel()
    const q2 = new DataChannelSendQueue(dc2, marks({ highWaterMark: 5 }))
    q2.send(frame(0))
    q2.send(frame(1))
    dc2.readyState = 'closed'
    dc2.flush()
    assert.equal(q2.frames, 0)
    assert.deepEqual(dc2.sent, [frame(0)])
  })

  it('works on a channel that only has on-event properties', () => {
    const dc = new FakeDataChannel()
    dc.addEventListener = undefined
    const q = new DataChannelSendQueue(dc, marks({ highWaterMark: 5 }))
    q.send(frame(0))
    q.send(frame(1))
    dc.flush()
    assert.deepEqual(dc.sent, [frame(0), frame(1)])
  })
})

describe('WebRTCPeerConnection sendBuffer', () => {
  async function connect(opts = {}) {
    const conn = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b', ...opts })
    await conn.createOffer()
    const [control, bulk] = lastPC.channels
    return { conn, control, bulk }
  }

  it('without the option every frame goes straight to the channel, whatever bufferedAmount says', async () => {
    const { conn, control } = await connect()
    for (let i = 0; i < 10; i++) conn.send(frame(i))
    assert.equal(control.sent.length, 10)
    assert.equal(control.bufferedAmountLowThreshold, 0)
    assert.deepEqual(conn.queuedSends, { frames: 0, bytes: 0 })
  })

  it('holds above the high-water mark and resumes on bufferedamountlow, in order', async () => {
    const { conn, control } = await connect({ sendBuffer: { highWaterMark: 30, lowWaterMark: 10 } })
    for (let i = 0; i < 10; i++) conn.send(frame(i))
    assert.equal(control.sent.length, 4)
    assert.deepEqual(conn.queuedSends, { frames: 6, bytes: 60 })
    assert.equal(conn.stats.messagesOut, 10, 'an accepted frame is counted when send() takes it')

    control.flush()
    control.flush()
    assert.deepEqual(control.sent, Array.from({ length: 10 }, (_, i) => frame(i)))
    assert.deepEqual(conn.queuedSends, { frames: 0, bytes: 0 })
  })

  it('queues each channel on its own: a full bulk channel does not hold the control channel', async () => {
    const { conn, control, bulk } = await connect({ sendBuffer: { highWaterMark: 5 } })
    conn.send(frame(0), { channel: 'bulk' })
    conn.send(frame(1), { channel: 'bulk' })
    conn.send(frame(2), { channel: 'bulk' })
    assert.equal(bulk.sent.length, 1)
    conn.send('ctl')
    assert.deepEqual(control.sent, ['ctl'])
    assert.deepEqual(conn.queuedSends, { frames: 2, bytes: 20 })
  })

  it('still throws when the channel is not open', async () => {
    const { conn, control } = await connect({ sendBuffer: { highWaterMark: 5 } })
    control.readyState = 'closing'
    assert.throws(() => conn.send('x'), /Data channel not open/)
  })

  it('refuses unusable marks at construction', () => {
    assert.throws(() => new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b', sendBuffer: { highWaterMark: -1 } }), /highWaterMark/)
  })

  it('WebRTCMeshManager passes the option to its connections', async () => {
    const mesh = new WebRTCMeshManager({ localPodId: 'a', sendBuffer: { highWaterMark: 30, lowWaterMark: 10 } })
    const conn = await mesh.connectToPeer('b')
    await conn.createOffer()
    const control = lastPC.channels[0]
    for (let i = 0; i < 6; i++) conn.send(frame(i))
    assert.equal(control.sent.length, 4)
    assert.equal(control.bufferedAmountLowThreshold, 10)
    mesh.closeAll?.()
  })
})

describe('WebRTCTransport sendBuffer', () => {
  async function connect(opts = {}) {
    let answer
    const signaler = {
      async sendOffer() {},
      async sendAnswer() {},
      async sendIceCandidate() {},
      onOffer() {},
      onAnswer(cb) { answer = cb },
      onIceCandidate() {},
    }
    let pc
    const rtc = new WebRTCTransport({
      localPodId: 'a', remotePodId: 'b', signaler,
      _RTCPeerConnection: class extends FakePeerConnection { constructor() { super(); pc = this } },
      ...opts,
    })
    const connecting = rtc.connect()
    while (!answer) await new Promise((r) => setImmediate(r))
    await answer({ answer: { type: 'answer', sdp: 'fake-answer' } }, 'b')
    await connecting
    const [control, bulk] = pc.channels
    return { rtc, control, bulk }
  }

  it('without the option every frame goes straight to the channel', async () => {
    const { rtc, control } = await connect()
    for (let i = 0; i < 10; i++) rtc.send(frame(i))
    assert.equal(control.sent.length, 10)
    assert.deepEqual(rtc.queuedSends, { frames: 0, bytes: 0 })
  })

  it('holds above the high-water mark and resumes on bufferedamountlow, in order', async () => {
    const { rtc, control } = await connect({ sendBuffer: { highWaterMark: 30, lowWaterMark: 10 } })
    for (let i = 0; i < 10; i++) rtc.send(frame(i))
    assert.equal(control.sent.length, 4)
    assert.deepEqual(rtc.queuedSends, { frames: 6, bytes: 60 })
    control.flush()
    control.flush()
    assert.deepEqual(control.sent, Array.from({ length: 10 }, (_, i) => frame(i)))
    assert.deepEqual(rtc.queuedSends, { frames: 0, bytes: 0 })
  })
})

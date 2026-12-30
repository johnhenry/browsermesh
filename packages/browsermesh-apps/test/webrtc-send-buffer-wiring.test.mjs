// Run with: node --import ./test/_setup-globals.mjs --test test/webrtc-send-buffer-wiring.test.mjs
//
// #491, slice 3: `webrtcSendBuffer` on createMeshNode() and createLeanMeshNode() reaches the node's WebRTCMeshManager as
// `sendBuffer`, so its connections hold frames above the high-water mark. Off unless given: without it every frame
// goes straight to the data channel, as before. The queue itself is tested in browsermesh-transport
// (test/data-channel-send-queue.test.mjs); this is only the wiring, against a fake channel whose bufferedAmount grows.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

class FakeDataChannel {
  readyState = 'open'
  bufferedAmount = 0
  bufferedAmountLowThreshold = 0
  sent = []
  onopen = null; onmessage = null; onclose = null; onerror = null
  #listeners = new Map()
  constructor(label) { this.label = label }
  addEventListener(type, cb) { this.#listeners.set(type, [...(this.#listeners.get(type) ?? []), cb]) }
  removeEventListener(type, cb) { this.#listeners.set(type, (this.#listeners.get(type) ?? []).filter((f) => f !== cb)) }
  send(data) { this.sent.push(data); this.bufferedAmount += data.length }
  /** The network took everything: fires `bufferedamountlow`, as a browser does on crossing the threshold. */
  flush() {
    this.bufferedAmount = 0
    for (const cb of this.#listeners.get('bufferedamountlow') ?? []) cb({ type: 'bufferedamountlow' })
    if (typeof this.onbufferedamountlow === 'function') this.onbufferedamountlow({ type: 'bufferedamountlow' })
  }
  close() { this.readyState = 'closed' }
}

let lastPC = null
class FakePeerConnection {
  channels = []
  connectionState = 'new'; signalingState = 'stable'
  localDescription = null; remoteDescription = null
  onicecandidate = null; ondatachannel = null; onconnectionstatechange = null
  constructor() { lastPC = this }
  addEventListener() {}
  removeEventListener() {}
  createDataChannel(label) { const dc = new FakeDataChannel(label); this.channels.push(dc); return dc }
  async createOffer() { return { type: 'offer', sdp: 'fake-offer' } }
  async createAnswer() { return { type: 'answer', sdp: 'fake-answer' } }
  async setLocalDescription(d) { this.localDescription = d }
  async setRemoteDescription(d) { this.remoteDescription = d }
  async addIceCandidate() {}
  async getStats() { return new Map() }
  close() {}
}
globalThis.RTCPeerConnection = FakePeerConnection

const { createMeshNode } = await import('../src/mesh-bootstrap.mjs')
const { createLeanMeshNode } = await import('../src/lean-node.mjs')
const { ManualStrategy } = await import('@johnhenry/browsermesh-discovery')

const silentSignaling = () => ({ send() {}, onMessage() {} })
const frame = (n) => String(n).padEnd(10, '.')
const MARKS = { highWaterMark: 30, lowWaterMark: 10 }

const builders = {
  // The binding is off so that the only frames on the channel are the test's.
  createMeshNode: (extra) => createMeshNode({
    label: 'send-buffer', signalingTransport: silentSignaling(), discoveryStrategies: [new ManualStrategy()], skipBoot: true,
    webrtcIdentityBinding: false, ...extra,
  }),
  createLeanMeshNode: (extra) => createLeanMeshNode({
    label: 'send-buffer', signalingTransport: silentSignaling(), iceServers: [], skipBoot: true,
    webrtcIdentityBinding: false, ...extra,
  }),
}

/** A connection of the node's own manager, with its control channel. */
async function connection(node) {
  const conn = await node.meshManager.connectToPeer('remote-pod')
  await conn.createOffer()
  return { conn, control: lastPC.channels[0] }
}

for (const [name, build] of Object.entries(builders)) {
  it(`${name}({ webrtcCloseOnPageHide }): on by default, and false reaches the connections (#576)`, async () => {
    const page = new EventTarget()
    const before = globalThis.addEventListener
    globalThis.addEventListener = page.addEventListener.bind(page)
    try {
      for (const [extra, state] of [[{}, 'closed'], [{ webrtcCloseOnPageHide: false }, 'open']]) {
        const node = await build(extra)
        await connection(node)
        const pc = lastPC
        let closed = 'open'
        const close = pc.close
        pc.close = function () { closed = 'closed'; return close?.call(this) }
        page.dispatchEvent(new Event('pagehide'))
        assert.equal(closed, state)
        node.meshManager.closeAll?.()
        await node.signaling.close()
      }
    } finally { if (before === undefined) delete globalThis.addEventListener; else globalThis.addEventListener = before }
  })

  describe(`${name}({ webrtcSendBuffer })`, () => {
    it('without the option every frame goes straight to the data channel', async () => {
      const node = await build()
      try {
        const { conn, control } = await connection(node)
        for (let i = 0; i < 10; i++) conn.send(frame(i))
        assert.equal(control.sent.length, 10)
        assert.equal(control.bufferedAmountLowThreshold, 0)
        assert.deepEqual(conn.queuedSends, { frames: 0, bytes: 0 })
      } finally { node.meshManager.closeAll?.(); await node.signaling.close() }
    })

    it('with the option the node\'s connections hold frames above the high-water mark and resume in order', async () => {
      const node = await build({ webrtcSendBuffer: MARKS })
      try {
        const { conn, control } = await connection(node)
        for (let i = 0; i < 10; i++) conn.send(frame(i))
        assert.equal(control.bufferedAmountLowThreshold, 10, 'the low-water mark is set on the channel')
        assert.equal(control.sent.length, 4, 'four 10-byte frames pass before bufferedAmount is above 30')
        assert.deepEqual(conn.queuedSends, { frames: 6, bytes: 60 })
        control.flush()
        assert.equal(control.sent.length, 8)
        control.flush()
        control.flush()
        assert.deepEqual(control.sent, Array.from({ length: 10 }, (_, i) => frame(i)))
        assert.deepEqual(conn.queuedSends, { frames: 0, bytes: 0 })
      } finally { node.meshManager.closeAll?.(); await node.signaling.close() }
    })

    it('null and false mean off, and marks that cannot work are refused when the node is built', async () => {
      for (const off of [null, false]) {
        const node = await build({ webrtcSendBuffer: off })
        try {
          const { conn, control } = await connection(node)
          for (let i = 0; i < 6; i++) conn.send(frame(i))
          assert.equal(control.sent.length, 6)
        } finally { node.meshManager.closeAll?.(); await node.signaling.close() }
      }
      await assert.rejects(build({ webrtcSendBuffer: { highWaterMark: -1 } }), /highWaterMark/)
      await assert.rejects(build({ webrtcSendBuffer: { highWaterMark: 10, lowWaterMark: 11 } }), /lowWaterMark/)
    })
  })
}

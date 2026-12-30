// Run with: node --import ./test/_setup-globals.mjs --test test/page-end.test.mjs
//
// The page goes away: its WebRTC connections are closed, so that the peers hear of it at once (#576). With fakes; in real browsers:
// tests/browser/page-end.spec.mjs.
import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { TransportFactory, WebRTCTransport } from '../src/websocket.mjs'
import { WebRTCMeshManager, WebRTCPeerConnection } from '../src/webrtc.mjs'

const pcs = []
class Channel extends EventTarget {
  readyState = 'connecting'
  close() { this.readyState = 'closed' }
}
class PC extends EventTarget {
  connectionState = 'new'
  signalingState = 'stable'
  closed = 0
  constructor() { super(); pcs.push(this) }
  createDataChannel() { return new Channel() }
  async createOffer() { return { type: 'offer', sdp: 'offer' } }
  async createAnswer() { return { type: 'answer', sdp: 'answer' } }
  async setLocalDescription() {}
  async setRemoteDescription() {}
  async addIceCandidate() {}
  close() { this.closed += 1; this.connectionState = 'closed' }
}
const flush = async () => { for (let i = 0; i < 20; i++) await null }
const signaler = () => ({ sendOffer() {}, sendAnswer() {}, sendIceCandidate() {}, onAnswer() {}, onIceCandidate() {} })
const quiet = (promise) => { promise.catch(() => {}) }

const kinds = {
  'WebRTCTransport, offering': (opts) => { const t = new WebRTCTransport({ localPodId: 'a', remotePodId: 'b', signaler: signaler(), ...opts }); quiet(t.connect()); return t },
  'WebRTCTransport, answering': (opts) => { const t = new WebRTCTransport({ localPodId: 'a', remotePodId: 'b', signaler: signaler(), ...opts }); quiet(t.handleOffer({ type: 'offer', sdp: 'offer' })); return t },
  'WebRTCPeerConnection, offering': (opts) => { const c = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b', ...opts }); quiet(c.createOffer()); return c },
  'WebRTCPeerConnection, answering': (opts) => { const c = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b', ...opts }); quiet(c.handleOffer({ type: 'offer', sdp: 'offer' })); return c },
}

describe('the page goes away (#576)', () => {
  let page
  const before = {}
  const hide = (persisted = false) => page.dispatchEvent(Object.assign(new Event('pagehide'), { persisted }))
  beforeEach(() => {
    pcs.length = 0
    page = new EventTarget()
    for (const name of ['addEventListener', 'removeEventListener', 'RTCPeerConnection']) before[name] = globalThis[name]
    globalThis.addEventListener = page.addEventListener.bind(page)
    globalThis.removeEventListener = page.removeEventListener.bind(page)
    globalThis.RTCPeerConnection = PC
  })
  afterEach(() => { for (const [name, value] of Object.entries(before)) if (value === undefined) delete globalThis[name]; else globalThis[name] = value })

  for (const [name, start] of Object.entries(kinds)) {
    it(`${name}: the connection is closed, and this page is not told`, async () => {
      const t = start()
      let heard = 0
      if (t.on) t.on('close', () => { heard += 1 })
      else t.onClose(() => { heard += 1 })
      await flush()
      hide()
      assert.equal(pcs[0].closed, 1)
      assert.equal(heard, 0)
      hide()
      assert.equal(pcs[0].closed, 1)
    })

    it(`${name}: not when the page may come back, and later when it goes for good`, async () => {
      start()
      await flush()
      hide(true)
      assert.equal(pcs[0].closed, 0)
      hide()
      assert.equal(pcs[0].closed, 1)
    })

    it(`${name}: closeOnPageHide: false leaves it alone`, async () => {
      start({ closeOnPageHide: false })
      await flush()
      hide()
      assert.equal(pcs[0].closed, 0)
    })
  }

  it('all connections of the page, but not one that is closed already', async () => {
    const [one, two] = [kinds['WebRTCTransport, offering'](), kinds['WebRTCPeerConnection, offering']()]
    kinds['WebRTCTransport, offering']()
    await flush()
    await one.close()
    hide()
    assert.deepEqual(pcs.map((pc) => pc.closed), [1, 1, 1])
    assert.ok(two)
  })

  it('WebRTCMeshManager and TransportFactory pass the option on', async () => {
    for (const closeOnPageHide of [undefined, false]) {
      pcs.length = 0
      const conn = await new WebRTCMeshManager({ localPodId: 'a', closeOnPageHide }).connectToPeer('b')
      quiet(conn.createOffer())
      const t = await new TransportFactory({ closeOnPageHide }).create('webrtc', { localPodId: 'a', remotePodId: 'b', signaler: signaler() })
      quiet(t.connect())
      await flush()
      hide()
      assert.deepEqual(pcs.map((pc) => pc.closed), closeOnPageHide === false ? [0, 0] : [1, 1])
    }
  })
})

// Run with: node --import ./test/_setup-globals.mjs --test test/webrtc-named-channels.test.mjs
// #115: additional named data channels over one already-negotiated connection.
import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'

class MockDC {
  constructor(label, opts) { this.label = label; this.opts = opts; this.readyState = 'open'; this.sent = [] }
  send(d) { this.sent.push(d) }
  close() { this.readyState = 'closed'; this.onclose?.() }
}
let pcs = []
class MockPC {
  constructor() { this.channels = []; pcs.push(this); this.connectionState = 'new' }
  createDataChannel(label, opts) { const dc = new MockDC(label, opts); this.channels.push(dc); return dc }
  async createOffer() { return { type: 'offer', sdp: 'o' } }
  async createAnswer() { return { type: 'answer', sdp: 'a' } }
  async setLocalDescription() {}
  async setRemoteDescription() {}
  get remoteDescription() { return null }
  addIceCandidate() {}
  close() {}
}
globalThis.RTCPeerConnection = MockPC

const { WebRTCMeshManager, WebRTCPeerConnection } = await import('../src/webrtc.mjs')

async function offerer() {
  const c = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
  await c.createOffer()
  return c
}

describe('named data channels (#115)', () => {
  beforeEach(() => { pcs = [] })

  it('openChannel creates a labelled channel on the existing RTCPeerConnection with its own options', async () => {
    const c = await offerer()
    const before = pcs.length
    c.openChannel('telemetry', { ordered: false, maxRetransmits: 0 })
    assert.equal(pcs.length, before, 'no new RTCPeerConnection')
    const dc = pcs[0].channels.find((d) => d.label === 'mesh-x:telemetry')
    assert.deepEqual(dc.opts, { ordered: false, maxRetransmits: 0 })
    assert.deepEqual(c.channels, ['control', 'bulk', 'telemetry'])
  })

  it('send({ channel }) goes to that channel only', async () => {
    const c = await offerer()
    c.openChannel('telemetry')
    c.send({ n: 1 }, { channel: 'telemetry' })
    const [control, bulk, tel] = pcs[0].channels
    assert.equal(tel.sent.length, 1)
    assert.equal(control.sent.length + bulk.sent.length, 0)
  })

  it('sending on an unopened or closed named channel throws (no silent fallback)', async () => {
    const c = await offerer()
    assert.throws(() => c.send('x', { channel: 'nope' }), /Unknown channel/)
    c.openChannel('t')
    c.closeChannel('t')
    assert.throws(() => c.send('x', { channel: 't' }), /Unknown channel/)
    assert.deepEqual(c.channels, ['control', 'bulk'])
  })

  it('validates names and refuses reserved ones and duplicates', async () => {
    const c = await offerer()
    for (const bad of ['', 'control', 'bulk', 'a b', 'x'.repeat(65), 5]) {
      assert.throws(() => c.openChannel(bad), /channel name/i, String(bad))
    }
    c.openChannel('ok')
    assert.throws(() => c.openChannel('ok'), /already open/)
  })

  it('a name can be opened again as soon as the channel is closing, and the end of the old one does not touch the new one', async () => {
    const c = await offerer()
    const old = c.openChannel('t')
    old.readyState = 'closing' // the other side has closed it; the event comes later
    const next = c.openChannel('t')
    assert.notEqual(next, old)
    old.close()
    c.send('x', { channel: 't' })
    assert.deepEqual([old.sent.length, next.sent.length], [0, 1])
    assert.deepEqual(c.channels, ['control', 'bulk', 't'])
    assert.throws(() => c.openChannel('t'), /already open/)
  })

  it('requires a peer connection', () => {
    const c = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b' })
    assert.throws(() => c.openChannel('t'), /No peer connection/)
  })

  it('messages from a named channel reach onMessage with the channel name as 2nd arg', async () => {
    const c = await offerer()
    const got = []
    c.onMessage((d, ch) => got.push([d, ch]))
    const dc = c.openChannel('telemetry')
    dc.onmessage({ data: JSON.stringify({ a: 1 }) })
    pcs[0].channels[0].onmessage({ data: 'hi' })
    assert.deepEqual(got, [[{ a: 1 }, 'telemetry'], ['hi', 'control']])
  })

  it('the answerer adopts a remote-opened named channel without disturbing control', async () => {
    const c = new WebRTCPeerConnection({ localPodId: 'b', remotePodId: 'a' })
    await c.handleOffer({ type: 'offer', sdp: 'o' })
    const pc = pcs[0]
    const control = new MockDC('mesh'); const x = new MockDC('mesh-x:telemetry')
    pc.ondatachannel({ channel: control })
    pc.ondatachannel({ channel: x })
    assert.deepEqual(c.channels, ['control', 'telemetry'])
    c.send('hi', { channel: 'telemetry' })
    assert.equal(x.sent.length, 1)
    assert.equal(control.sent.length, 0)
  })

  it('the offerer adopts a remote-opened named channel, and nothing else (#769)', async () => {
    const c = await offerer()
    const got = []
    c.onMessage((d, ch) => got.push([d, ch]))
    const [control, bulk] = pcs[0].channels
    const x = new MockDC('mesh-x:telemetry')
    pcs[0].ondatachannel({ channel: x })
    assert.deepEqual(c.channels, ['control', 'bulk', 'telemetry'])
    x.onmessage({ data: JSON.stringify({ a: 1 }) })
    assert.deepEqual(got, [[{ a: 1 }, 'telemetry']])

    const others = ['mesh', 'mesh-bulk', 'something'].map((label) => new MockDC(label))
    for (const channel of others) pcs[0].ondatachannel({ channel })
    c.send('to control')
    c.send('to bulk', { channel: 'bulk' })
    c.send('to x', { channel: 'telemetry' })
    assert.deepEqual([control, bulk, x].map((dc) => dc.sent.length), [1, 1, 1])
    assert.deepEqual(others.map((dc) => dc.sent.length), [0, 0, 0])
    for (const dc of others) dc.close()
    assert.notEqual(c.state, 'closed')
  })

  describe('what the peer may open (#781)', () => {
    /** `open(name)`: the peer opens a channel. */
    async function answerer(opts = {}) {
      const log = []
      const c = new WebRTCPeerConnection({ localPodId: 'b', remotePodId: 'a', onLog: (line) => log.push(line), ...opts })
      await c.handleOffer({ type: 'offer', sdp: 'o' })
      const open = (name) => { const channel = new MockDC(`mesh-x:${name}`); pcs[0].ondatachannel({ channel }); return channel }
      pcs[0].ondatachannel({ channel: new MockDC('mesh') })
      return { c, log, open }
    }

    it('256 channels at once; one more is closed, and the rest goes on', async () => {
      const { c, log, open } = await answerer()
      const channels = Array.from({ length: 256 }, (_, i) => open(`n${i}`))
      assert.equal(c.channels.length, 257)
      assert.equal(open('one-more').readyState, 'closed')
      assert.match(log.at(-1), /one-more of a: it has 256 open already/)
      assert.equal(c.channels.length, 257)
      assert.notEqual(c.state, 'closed')
      c.send('x', { channel: 'n255' })
      assert.equal(channels[255].sent.length, 1)
      // Those that are closed give their place back. Own ones have none.
      channels[0].close()
      c.openChannel('own')
      assert.equal(open('next').readyState, 'open')
      assert.equal(open('one-more').readyState, 'closed')
    })

    it('the same name again and again counts each time', async () => {
      const { open } = await answerer({ maxPeerChannels: 2 })
      assert.deepEqual([open('a'), open('a'), open('a')].map((dc) => dc.readyState), ['open', 'open', 'closed'])
    })

    it('a name that openChannel() would refuse is refused', async () => {
      const { c, open } = await answerer()
      for (const name of ['', 'control', 'bulk', 'a b', 'x'.repeat(65)]) assert.equal(open(name).readyState, 'closed', name)
      assert.deepEqual(c.channels, ['control'])
      assert.equal(open('x'.repeat(64)).readyState, 'open')
    })

    it('counts on the side that offered too, and maxPeerChannels says how many', async () => {
      const c = new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b', maxPeerChannels: 0 })
      await c.createOffer()
      const channel = new MockDC('mesh-x:t')
      pcs[0].ondatachannel({ channel })
      assert.equal(channel.readyState, 'closed')
      const { open } = await (pcs = [], answerer({ maxPeerChannels: Infinity }))
      for (let i = 0; i < 1000; i += 1) assert.equal(open(`n${i}`).readyState, 'open')
      for (const bad of [-1, 1.5, NaN, '3', null]) assert.throws(() => new WebRTCPeerConnection({ localPodId: 'a', remotePodId: 'b', maxPeerChannels: bad }), /maxPeerChannels/)
      assert.throws(() => new WebRTCMeshManager({ localPodId: 'a', maxPeerChannels: -1 }), /maxPeerChannels/)
      const conn = await new WebRTCMeshManager({ localPodId: 'a', maxPeerChannels: 0 }).connectToPeer('b')
      await conn.createOffer()
      const refused = new MockDC('mesh-x:t')
      pcs.at(-1).ondatachannel({ channel: refused })
      assert.equal(refused.readyState, 'closed')
    })
  })

  it('a named channel closing does not tear the connection down; close() closes them all', async () => {
    const c = await offerer()
    const dc = c.openChannel('t')
    dc.close()
    assert.notEqual(c.state, 'closed')
    assert.deepEqual(c.channels, ['control', 'bulk'])
    c.openChannel('u')
    c.close()
    assert.deepEqual(c.channels, [])
  })
})

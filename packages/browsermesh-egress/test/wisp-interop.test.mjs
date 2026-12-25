// Interoperability with an independent Wisp implementation: `@mercuryworkshop/wisp-js` (a development dependency only; its
// LGPL code is run, never copied). Its client, versions 2 and 1, talks to this provider through a loopback WebSocket whose
// server side hands each connection to `wispWebSocketClass(link)` (the stand-in a URL-only client is given), and moves 4 MiB
// each way with every byte checked. Its packet parser reads this package's frames, and this package's parser reads its frames.
import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { WebSocketServer } from 'ws'
import { client as wispClient, packet } from '@mercuryworkshop/wisp-js/client'
import { wispWebSocketClass } from '../src/index.mjs'
import { WISP_CLOSE, encodeClose, encodeConnect, encodeContinue, encodeData, encodeInfo, parseFrame } from './helpers/wisp-codec.mjs'
import { patternChunk, patternByte, PUBLIC } from './helpers/mesh.mjs'
import { wispRig, WISP_OPEN } from './helpers/wisp.mjs'

const cleanups = []
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c() })

/** A loopback WebSocket server: each connection is bridged, message for message, to a Wisp session on `link`. */
async function bridge(link) {
  const WispSocket = wispWebSocketClass(link)
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0, handleProtocols: (protocols) => (protocols.has('wisp-v2') ? 'wisp-v2' : false) })
  wss.on('connection', (ws) => {
    const session = new WispSocket('egress:wisp', ws.protocol === 'wisp-v2' ? ['wisp-v2'] : [])
    const early = []
    session.binaryType = 'arraybuffer'
    session.onopen = () => { for (const m of early.splice(0)) session.send(m) }
    session.onmessage = (e) => ws.send(new Uint8Array(e.data))
    session.onclose = () => ws.close()
    ws.on('message', (data) => { const bytes = new Uint8Array(data); if (session.readyState === 1) session.send(bytes); else early.push(bytes) })
    ws.on('close', () => session.close())
  })
  await new Promise((resolve) => wss.once('listening', resolve))
  cleanups.push(() => new Promise((resolve) => { for (const c of wss.clients) c.terminate(); wss.close(() => resolve()) }))
  return `ws://127.0.0.1:${wss.address().port}/`
}

/** A wisp-js client connection, open. */
async function connectClient(url, version) {
  const conn = new wispClient.ClientConnection(url, { wisp_version: version })
  await new Promise((resolve, reject) => { conn.onopen = resolve; conn.onerror = () => reject(new Error('the wisp-js client could not connect')) })
  cleanups.push(() => { try { conn.ws.close() } catch { /* closed */ } })
  return conn
}

const SIZE = 4 * 1024 * 1024
const CHUNK = 32 * 1024

for (const version of [2, 1]) {
  describe(`wisp-js's client, version ${version}`, () => {
    it('moves 4 MiB each way through an echo destination, every byte checked', async () => {
      const r = await wispRig(cleanups, { grants: [WISP_OPEN, 'egress:tcp:pkg.test:443:connect'] })
      const conn = await connectClient(await bridge(r.link), version)
      assert.equal(conn.wisp_version, version)
      const stream = conn.create_stream('pkg.test', 443)
      let received = 0
      let bad = -1
      const done = new Promise((resolve, reject) => {
        stream.onmessage = (data) => {
          const bytes = new Uint8Array(data)
          for (let i = 0; i < bytes.byteLength; i++) if (bytes[i] !== patternByte(received + i) && bad < 0) bad = received + i
          received += bytes.byteLength
          if (received >= SIZE) resolve()
        }
        stream.onclose = (reason) => reject(new Error(`the stream closed early: 0x${Number(reason).toString(16)}`))
      })
      for (let at = 0; at < SIZE; at += CHUNK) stream.send(patternChunk(at, CHUNK))
      await done
      assert.equal(received, SIZE)
      assert.equal(bad, -1, 'every byte came back as sent')
      assert.equal(r.audit.find((a) => a.event === 'egress-open' && a.form === 'wisp').address, PUBLIC)
      const s = r.provider.stats().wisp
      assert.equal(s.bytes.up, SIZE)
      assert.equal(s.bytes.down, SIZE)
    })

    it('a refused CONNECT reaches the client as the protocol\'s close reason (0x48 for a destination with no grant)', async () => {
      const r = await wispRig(cleanups, { grants: [WISP_OPEN, 'egress:tcp:pkg.test:443:connect'], names: { 'pkg.test': [PUBLIC], 'other.test': [PUBLIC] } })
      const conn = await connectClient(await bridge(r.link), version)
      const stream = conn.create_stream('other.test', 443)
      const reason = await new Promise((resolve) => { stream.onclose = resolve })
      assert.equal(reason, WISP_CLOSE.HostBlocked)
    })
  })
}

describe('frames: this codec and wisp-js read each other', () => {
  it('wisp-js parses every frame this package writes', () => {
    const parse = (bytes) => packet.WispPacket.parse_all(new packet.WispBuffer(bytes))
    const c = parse(encodeConnect(7, 0x01, 443, 'pkg.test'))
    assert.deepEqual([c.type, c.stream_id, c.payload.stream_type, c.payload.port, c.payload.hostname], [0x01, 7, 0x01, 443, 'pkg.test'])
    const d = parse(encodeData(7, new Uint8Array([1, 2, 3])))
    assert.deepEqual([d.type, d.stream_id, [...d.payload_bytes.bytes]], [0x02, 7, [1, 2, 3]])
    const k = parse(encodeContinue(0, 32))
    assert.deepEqual([k.type, k.stream_id, k.payload.buffer_remaining], [0x03, 0, 32])
    const x = parse(encodeClose(7, 0x48))
    assert.deepEqual([x.type, x.payload.reason], [0x04, 0x48])
    const i = parse(encodeInfo(2, 0, [{ id: 0x01 }]))
    assert.deepEqual([i.type, i.payload.major_ver, i.payload.minor_ver], [0x05, 2, 0])
    assert.equal(packet.close_reasons.HostBlocked, WISP_CLOSE.HostBlocked)
    assert.equal(packet.close_reasons.ConnThrottled, WISP_CLOSE.ConnThrottled)
    assert.equal(packet.close_reasons.InvalidInfo, WISP_CLOSE.InvalidInfo)
  })

  it('this package parses every frame wisp-js writes', () => {
    const write = (type, streamId, payload) => new packet.WispPacket({ type, stream_id: streamId, payload }).serialize().bytes
    const c = parseFrame(write(0x01, 9, new packet.ConnectPayload({ stream_type: 0x02, port: 4000, hostname: 'game.test' })))
    assert.deepEqual([c.type, c.streamId, c.streamType, c.port, c.host], [0x01, 9, 0x02, 4000, 'game.test'])
    const k = parseFrame(write(0x03, 9, new packet.ContinuePayload({ buffer_remaining: 17 })))
    assert.equal(k.remaining, 17)
    const x = parseFrame(write(0x04, 9, new packet.ClosePayload({ reason: 0x02 })))
    assert.equal(x.reason, 0x02)
  })
})

/**
 * A message that is larger than one message of the link goes in pieces (#565). Two real `PeerNode`s, over a link in memory that
 * refuses what a WebRTC data channel refuses. Over a real connection: real-peer/large-messages.test.mjs.
 *
 * Run:
 *   node --import ./test/_setup-globals.mjs --test test/large-messages.test.mjs
 */
import { afterEach, describe, it, mock } from 'node:test'
import assert from 'node:assert/strict'

import { MAX_LINK_MESSAGE_BYTES } from '../src/internal/link-limits.mjs'
import { ASK_MS, MAX_LARGE_MESSAGE_BYTES, MAX_OPEN_BYTES, PIECE_BYTES, STALL_MS, WINDOW } from '../src/internal/large-messages.mjs'
import { BrowserMeshWebSocket } from '../src/mesh-websocket.mjs'
import { PeerNode } from '../src/peer-node.mjs'

afterEach(() => mock.timers.reset())

const settle = async (turns = 50) => { for (let i = 0; i < turns; i += 1) await new Promise((resolve) => setImmediate(resolve)) }
const REFUSED = /Message size exceeds limit/

/** One end of a link. `drop(message)` keeps a message from arriving, `held` collects them until `release()`. */
class End {
  constructor(link) { this.link = link }
  onMessage(cb) { this.listener = cb }
  onClose(cb) { this.closed = cb }
  onError() {}
  send(data, opts) {
    const wire = typeof data === 'string' || data instanceof ArrayBuffer || ArrayBuffer.isView(data) ? data : JSON.stringify(data)
    if ((typeof wire === 'string' ? Buffer.byteLength(wire) : wire.byteLength) > this.link.limit) throw new Error('Message size exceeds limit')
    let arrives = wire
    if (this.link.parses) try { arrives = JSON.parse(wire) } catch { /* text or binary */ }
    const message = { from: this, frame: arrives, channel: opts?.channel }
    this.link.sent.push(message)
    if (this.link.drop?.(message)) return
    setImmediate(() => this.other.listener?.(arrives))
  }
  close() { this.state = 'closed'; this.closed?.() }
}

async function node(podId) {
  const peers = new Map()
  const n = new PeerNode({
    wallet: { getDefault: () => ({ podId }), listIdentities: () => [{ podId }], createIdentity: async () => ({ podId }) },
    registry: {
      connect: (id) => peers.set(id, {}).get(id), disconnect() {}, disconnectAll() {}, onPeerConnect() {}, onPeerDisconnect() {}, getPeer: (id) => peers.get(id) ?? null,
      listPeers: () => [...peers.values()], addPeer: (id) => peers.set(id, {}).get(id), removePeer: (id) => peers.delete(id), getStats: () => ({}), toJSON: () => [],
    },
  })
  await n.boot({ skipDiscovery: true })
  n.got = []
  n.onIncomingData((from, data) => n.got.push(data))
  return n
}

async function pair({ transport = 'webrtc', limit = MAX_LINK_MESSAGE_BYTES } = {}) {
  const link = { sent: [], limit, parses: transport === 'webrtc' }
  const [a, b] = [await node('a'), await node('b')]
  const [ea, eb] = [new End(link), new End(link)]
  ea.other = eb
  eb.other = ea
  await a.adoptIncomingSession('b', ea, transport)
  await b.adoptIncomingSession('a', eb, transport)
  const frames = (kind) => link.sent.filter((m) => m.frame?.type === 'mesh:large' && (!kind || m.frame.kind === kind))
  return { a, b, ea, eb, link, frames }
}
/** The peer is on a release without this. */
const older = (end) => { const { listener } = end; end.listener = (data) => { if (data?.type !== 'mesh:large') listener(data) } }

describe('a message that is too large for the link', () => {
  it('arrives as one, whatever is in it, and nobody else sees the pieces', async () => {
    const { a, b, frames, link } = await pair()
    const messages = [
      { type: 'x', body: 'é'.repeat(200_000), list: [1, null, { a: '\u{1F600}"\\' }] },
      `\uFEFF${'text €'.repeat(60_000)}`,
      { type: 'x', body: 'y'.repeat(MAX_LARGE_MESSAGE_BYTES - 40) },
    ]
    for (const message of messages) await a.sendTo('b', message)
    assert.deepEqual(b.got, messages)
    assert.equal(frames('ask').length, 1, 'asked once for the session')
    assert.ok(link.sent.every((m) => JSON.stringify(m.frame).length <= MAX_LINK_MESSAGE_BYTES))
    const bytes = crypto.getRandomValues(new Uint8Array(65_536))
    const binary = new Uint8Array(300_001).map((_, i) => bytes[i % 65_536])
    await a.sendTo('b', binary.subarray(1))
    assert.ok(b.got.at(-1) instanceof ArrayBuffer)
    assert.deepEqual(new Uint8Array(b.got.at(-1)), binary.slice(1))
    assert.deepEqual(a.got, [])
  })

  it('one that fits is sent as before: whole, and nothing is asked', async () => {
    const { a, b, frames } = await pair()
    const around = JSON.stringify({ body: '' }).length
    await a.sendTo('b', { body: 'x'.repeat(MAX_LINK_MESSAGE_BYTES - around) })
    await a.sendTo('b', { body: 1 })
    await settle()
    assert.equal(b.got.length, 2)
    assert.equal(frames().length, 0)
    await a.sendTo('b', { body: 'x'.repeat(MAX_LINK_MESSAGE_BYTES - around + 1) })
    assert.equal(b.got.length, 3)
    assert.equal(frames('piece').length, 3)
  })

  it('a wsh link: from 1 MiB on, and the message arrives as text, as every one does there', async () => {
    const { a, b, link } = await pair({ transport: 'wsh', limit: 1024 * 1024 - 1 })
    await a.sendTo('b', { body: 'x'.repeat(700_000) })
    await settle()
    assert.equal(link.sent.length, 1)
    await a.sendTo('b', { body: 'x'.repeat(1_500_000) })
    assert.equal(b.got[1], JSON.stringify({ body: 'x'.repeat(1_500_000) }))
  })

  it('other links are left alone: they say themselves what they take', async () => {
    const { a, link } = await pair({ transport: 'memory', limit: Infinity })
    await a.sendTo('b', { body: 'x'.repeat(2_000_000) })
    assert.equal(link.sent.length, 1)
  })

  it('more than 4 MiB is an error that says so', async () => {
    const { a, frames } = await pair()
    await assert.rejects(a.sendTo('b', { body: 'x'.repeat(MAX_LARGE_MESSAGE_BYTES) }), { code: 'MESSAGE_TOO_LARGE' })
    assert.equal(frames('piece').length, 0)
  })

  it('goes on the channel that was asked for, and the pieces may arrive in any order', async () => {
    const { a, b, eb, frames } = await pair()
    const { listener } = eb
    const waiting = []
    eb.listener = (data) => {
      if (data.kind !== 'piece') return listener(data)
      waiting.unshift(data)
      return setImmediate(() => { for (const d of waiting.splice(0)) listener(d) })
    }
    const message = { body: Array.from({ length: 90_000 }, (_, i) => i).join() }
    await a.sendTo('b', message, { channel: 'bulk' })
    assert.deepEqual(b.got, [message])
    assert.ok(frames('piece').every((m) => m.channel === 'bulk'))
  })
})

describe('a peer on an earlier release', () => {
  it('is sent no piece: the link refuses the message as before, the first time after 5 s, and then at once', async () => {
    mock.timers.enable({ apis: ['setTimeout'] })
    const { a, b, eb, frames } = await pair()
    older(eb)
    const large = { body: 'x'.repeat(300_000) }
    const first = assert.rejects(a.sendTo('b', large), REFUSED)
    await settle()
    await a.sendTo('b', { small: 1 }) // it does not wait
    await settle()
    assert.deepEqual(b.got, [{ small: 1 }])
    mock.timers.tick(ASK_MS)
    await first
    await assert.rejects(a.sendTo('b', large), REFUSED)
    assert.deepEqual([frames('ask').length, frames().length], [1, 1])
  })

  it('that is updated and starts over on the same connection is asked again', async () => {
    mock.timers.enable({ apis: ['setTimeout'] })
    const { a, b, ea, eb } = await pair()
    const { listener } = eb
    older(eb)
    const large = { body: 'x'.repeat(300_000) }
    const first = assert.rejects(a.sendTo('b', large), REFUSED)
    await settle()
    mock.timers.tick(ASK_MS)
    await first
    eb.listener = listener
    await a.adoptIncomingSession('b', ea, 'webrtc', { restarted: true })
    await a.sendTo('b', large)
    assert.deepEqual(b.got, [large])
  })

  it('a slow answer counts, too, for the next message', async () => {
    mock.timers.enable({ apis: ['setTimeout'] })
    const { a, b, ea } = await pair()
    const { listener } = ea
    let late
    ea.listener = (data) => { if (data.kind === 'yes') late = data; else listener(data) }
    const large = { body: 'x'.repeat(300_000) }
    const first = assert.rejects(a.sendTo('b', large), REFUSED)
    await settle()
    mock.timers.tick(ASK_MS)
    await first
    listener(late)
    await a.sendTo('b', large)
    assert.deepEqual(b.got, [large])
  })
})

describe('what is not complete is bounded', () => {
  it('no more than a few pieces are on their way without an answer, and small messages come in between', async () => {
    const { a, b, link, frames } = await pair()
    await a.sendTo('b', { body: 'x'.repeat(300_000) })
    b.got.length = 0
    link.sent.length = 0
    link.drop = (m) => m.frame.kind === 'got'
    const sending = a.sendTo('b', { body: 'x'.repeat(4_000_000) })
    sending.catch(() => {})
    await settle()
    assert.equal(frames('piece').length, WINDOW)
    await a.sendTo('b', { ping: 1 })
    await settle()
    assert.deepEqual(b.got, [{ ping: 1 }])
    await a.shutdown()
    await assert.rejects(sending, { code: 'LARGE_MESSAGE_LOST' })
  })

  it('a peer cannot make this side keep more than 8 MiB, over all its sessions, nor pieces that are wrong', async () => {
    const { b, ea, eb, link, frames } = await pair()
    const second = [new End(link), new End(link)]
    second[0].other = second[1]
    second[1].other = second[0]
    await b.adoptIncomingSession('a', second[1], 'webrtc', { connectionId: 'second' })
    const data = Buffer.alloc(PIECE_BYTES).toString('base64')
    const piece = (id, more) => ({ type: 'mesh:large', kind: 'piece', id, i: 0, bytes: MAX_LARGE_MESSAGE_BYTES, text: true, data, ...more })
    const answers = async (...messages) => {
      link.sent.length = 0
      for (const [end, message] of messages) end.listener(message)
      await settle()
      return frames().map((m) => m.frame.kind)
    }
    assert.equal(MAX_OPEN_BYTES, 2 * MAX_LARGE_MESSAGE_BYTES)
    assert.deepEqual(await answers([eb, piece(0)], [second[1], piece(0)], [eb, piece(1)], [second[1], piece(1)]), ['got', 'got', 'no', 'no'])
    // A gap for another one.
    assert.deepEqual(await answers([eb, { type: 'mesh:large', kind: 'stop', id: 0 }], [eb, piece(2)]), ['got'])
    ea.onMessage(() => {})
    let next = 100
    for (const wrong of [
      { bytes: MAX_LARGE_MESSAGE_BYTES + 1 }, { bytes: 1 }, { bytes: -1 }, { bytes: 1.5 }, { bytes: '9999999' }, { bytes: undefined },
    ]) assert.deepEqual(await answers([eb, piece(next += 1, wrong)]), ['no'], JSON.stringify(wrong))
    await answers([eb, { type: 'mesh:large', kind: 'stop', id: 2 }])
    for (const wrong of [
      { i: -1 }, { i: 32 }, { i: 0.5 }, { i: '0' }, { data: data.slice(4) }, { data: `${data}AAAA` }, { data: `!${data.slice(1)}` }, { data: 7 }, { i: 31, bytes: MAX_LARGE_MESSAGE_BYTES - 1 },
    ]) assert.deepEqual(await answers([eb, piece(next += 1, wrong)]), ['no'], JSON.stringify(wrong).slice(0, 60))
    // None of these has taken any of the room.
    assert.deepEqual(await answers([eb, piece(10)]), ['got'])
    assert.deepEqual(await answers([eb, piece(2)], [eb, piece(next)]), [], 'late pieces of one that is over')
    for (const id of [undefined, 'a', -1, null, {}]) assert.deepEqual(await answers([eb, piece(id)]), [])
    assert.deepEqual(b.got, [])
  })

  it('what stops halfway is dropped after 30 s, and the sender is told', async () => {
    mock.timers.enable({ apis: ['setTimeout'] })
    const { a, b, link, frames } = await pair()
    link.drop = (m) => m.frame.kind === 'piece' && m.frame.i === 2
    const sending = assert.rejects(a.sendTo('b', { body: 'x'.repeat(300_000) }), { code: 'LARGE_MESSAGE_LOST' })
    await settle()
    mock.timers.tick(STALL_MS)
    await sending
    await settle()
    assert.deepEqual([b.got, frames('piece').length], [[], 3])
    link.drop = null
    await Promise.all([1, 2].map((i) => a.sendTo('b', { i, body: 'x'.repeat(4_000_000) }))) // all the room is there again
    assert.equal(b.got.length, 2)
  })

  it('a piece that comes again is answered, but does not keep the message any longer; a new one does', async () => {
    mock.timers.enable({ apis: ['setTimeout'] })
    const { a, eb, link, frames } = await pair()
    const data = Buffer.alloc(PIECE_BYTES).toString('base64')
    const piece = (i) => { link.sent.length = 0; eb.listener({ type: 'mesh:large', kind: 'piece', id: 7, i, bytes: MAX_LARGE_MESSAGE_BYTES, text: false, data }) }
    const answers = async (ms) => { mock.timers.tick(ms); await settle(); return frames().map((m) => m.frame.kind) }
    piece(0)
    assert.deepEqual(await answers(STALL_MS - 1000), ['got'])
    piece(1)
    assert.deepEqual(await answers(STALL_MS - 1000), ['got'])
    piece(1)
    assert.deepEqual(await answers(999), ['got'])
    piece(0)
    assert.deepEqual(await answers(1), ['got', 'no'])
    await Promise.all([1, 2].map((i) => a.sendTo('b', { i, body: 'x'.repeat(4_000_000) }))) // all the room is there again
  })

  it('many at once wait for each other, and none is refused', async () => {
    const { a, b, frames } = await pair()
    await Promise.all(Array.from({ length: 9 }, (_, i) => a.sendTo('b', { i, body: 'x'.repeat(3_000_000) })))
    assert.deepEqual(b.got.map((m) => m.i).sort(), [0, 1, 2, 3, 4, 5, 6, 7, 8])
    assert.equal(frames('no').length, 0)
  })

  it('a message that is on its way when the session ends, or the peer starts over, is an error', async () => {
    for (const end of ['close', 'restart', 'disconnect', 'remove']) {
      const { a, b, ea, link } = await pair()
      link.drop = (m) => m.frame.kind === 'got'
      const sending = assert.rejects(a.sendTo('b', { body: 'x'.repeat(2_000_000) }), { code: 'LARGE_MESSAGE_LOST' }, end)
      await settle()
      if (end === 'close') ea.close()
      else if (end === 'restart') await a.adoptIncomingSession('b', ea, 'webrtc', { restarted: true })
      else if (end === 'disconnect') a.disconnectPeer('b')
      else a.removePeer('b')
      await sending
      assert.deepEqual(b.got, [])
    }
  })
})

it('BrowserMeshWebSocket: messages keep their order when one of them is large, and the close comes last', async () => {
  const { a, b } = await pair()
  const ws = new BrowserMeshWebSocket('mesh://b/x', { peerNode: a, connectionId: 'c' })
  await settle()
  await b.sendTo('a', { type: 'mesh-websocket', kind: 'ws-open-ack', connectionId: 'c' })
  await settle()
  assert.equal(ws.readyState, BrowserMeshWebSocket.OPEN)
  ws.send('first')
  ws.send('l'.repeat(600_000))
  ws.send('third')
  ws.close()
  for (let i = 0; i < 100 && b.got.at(-1)?.kind !== 'ws-close'; i += 1) await settle()
  assert.deepEqual(b.got.map((m) => m.data?.length ?? m.kind), ['ws-open', 5, 600_000, 5, 'ws-close'])
})

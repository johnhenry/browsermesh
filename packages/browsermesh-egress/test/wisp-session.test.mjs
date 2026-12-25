// The session over wsh's shared core (`serveCoreWispSession`) against the one it takes over from (`serveWispSession`), frame by
// frame over an in-memory stream pair: malformed frames, floods, backpressure, a revocation in the middle of a transfer. Every
// case states what it expects and runs on both; where they differ on purpose, the case says so.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import * as core from '@johnhenry/wsh/wisp'
import { classifyAddress } from '@johnhenry/wsh/address-guard'
import { createWispGuard } from '../src/wisp-guard.mjs'
import { framedStreamTransport, serveWispSession } from '../src/wisp-session.mjs'
import { createCoreWispGuard, createWispRules, serveCoreWispSession } from '../src/wisp-core.mjs'
import { WISP_STREAM, WISP_TYPE, createLengthPrefixedReader, encodeClose, encodeConnect, encodeContinue, encodeData, encodeInfo, encodeLengthPrefixed, parseFrame } from '../src/wisp-frames.mjs'

const PEER = `${'p'.repeat(42)}A`
const PUBLIC = '93.184.216.34'
const KINDS = ['egress', 'core']
const onBoth = (name, fn) => { for (const kind of KINDS) it(`${name} (${kind})`, () => fn(kind)) }
const settle = async (n = 8) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)) }

/** A destination: writes wait for `take()` unless `takes`; what it holds unwritten is what a flood would make it hold. */
function destination(takes) {
  const s = new EventEmitter()
  Object.assign(s, {
    written: [], waiting: [], destroyed: false, isPaused: false, takes,
    write(bytes, done) { s.written.push(bytes); if (s.takes) queueMicrotask(() => done?.()); else s.waiting.push(done); return s.takes },
    send(bytes) { s.written.push(bytes) },
    take() { s.takes = true; for (const d of s.waiting.splice(0)) d?.() },
    pause() { s.isPaused = true }, resume() { s.isPaused = false }, end() { s.ended = true },
    destroy() { s.destroyed = true }, close() { s.destroyed = true },
  })
  return s
}

function serve(kind, { rules = {}, version = 2, udp = false, handshake = true, takes = true, session = {}, frameBytes = 65536, readDown = true } = {}) {
  const policies = createWispRules({ rules: { ...rules, ...(udp ? { udp: true } : {}) }, where: 'test', core: kind === 'core' ? core : undefined })
  const events = []; const sockets = []; const frames = []; const refusals = []
  const dial = async ({ host }) => {
    if (host === '10.0.0.1') throw Object.assign(new Error('private'), { code: 'ADDRESS_REFUSED', refused: [{ address: host, class: 'private' }] })
    const socket = destination(takes); sockets.push(socket)
    return { socket, address: PUBLIC, class: 'public' }
  }
  const options = { policies, rules: policies.ceiling, dial, dialUdp: udp ? dial : undefined, classifyAddress, onEvent: (e) => { events.push(e); if (e.event === 'refused') refusals.push(e.reason) } }
  const guard = kind === 'core' ? createCoreWispGuard(core, options) : createWispGuard(options)
  const inbox = []; let wake = null; let gone = false; let stuck = !readDown; const held = []
  const reader = createLengthPrefixedReader(1 << 20)
  const up = { async read() { for (;;) { if (inbox.length) return { done: false, value: inbox.shift() }; if (gone) return { done: true }; await new Promise((r) => { wake = r }) } } }
  const down = { write(bytes) { for (const f of reader.push(bytes)) frames.push(parseFrame(f)); return stuck ? new Promise((r) => held.push(r)) : Promise.resolve() } }
  const poke = () => { const w = wake; wake = null; w?.() }
  let ended
  const over = new Promise((r) => { ended = r })
  const transport = framedStreamTransport({ down, up, client: { kind: 'key', podId: PEER }, maxMessageBytes: frameBytes, highWater: 1 << 20 })
  let running
  const connection = guard.admit(PEER, { rules: policies.forPeer(true) }).client.openConnection({ onEnd: (r) => running?.end(r) })
  const o = { transport, connection, version, udp, highWater: 1 << 20, onEnd: ended, ...session }
  running = kind === 'core' ? serveCoreWispSession(core, o) : serveWispSession(o)
  const out = {
    guard, events, sockets, frames, refusals, over, transport, session: running,
    raw(bytes) { inbox.push(bytes); poke() },
    send(...list) { for (const f of list) out.raw(encodeLengthPrefixed(f)) },
    leave() { gone = true; poke() },
    readDown() { stuck = false; held.splice(0).forEach((r) => r()) },
    of: (id, type) => frames.filter((f) => f.streamId === id && f.type === type),
    closeOf: (id) => out.of(id, WISP_TYPE.CLOSE)[0]?.reason,
    async open(id = 1, type = WISP_STREAM.TCP, host = 'a.test') { out.send(encodeConnect(id, type, 443, host)); await settle(); return sockets.at(-1) },
  }
  if (handshake && version === 2) out.send(encodeInfo(2, 0, udp ? [{ id: 1 }] : []))
  return out
}
const still = Symbol('open')
const reasonOf = async (s) => { await settle(); return Promise.race([s.over, Promise.resolve(still)]) }

describe('malformed frames', () => {
  const bytes = (...b) => new Uint8Array(b)
  const BAD = [
    ['an empty frame', bytes()], ['a frame shorter than its header', bytes(2, 1, 0, 0)], ['an unknown type', bytes(9, 1, 0, 0, 0)], ['a type of 0', bytes(0, 1, 0, 0, 0)],
    ['a CONNECT without a port', bytes(1, 1, 0, 0, 0, 1, 80)], ['a CONTINUE from the client', encodeContinue(1, 5)], ['a CONTINUE on stream 0', encodeContinue(0, 5)],
    ['a CONTINUE cut short', bytes(3, 1, 0, 0, 0, 1)], ['a CLOSE without a reason', bytes(4, 1, 0, 0, 0)], ['a second INFO', encodeInfo(2, 0, [])],
    ['an INFO extension longer than the frame', bytes(5, 0, 0, 0, 0, 2, 0, 1, 255, 0, 0, 0)], ['a CONNECT on stream 0', encodeConnect(0, 1, 443, 'a.test')],
  ]
  onBoth('each ends the session bad-frame, its streams with it, and nothing is thrown', async (kind) => {
    for (const [what, frame] of BAD) {
      const s = serve(kind)
      const socket = await s.open(7)
      assert.equal(socket.destroyed, false, what)
      s.send(frame)
      assert.equal(await reasonOf(s), 'bad-frame', what)
      assert.equal(socket.destroyed, true, what)
      assert.equal(s.guard.counters().streams.open, 0, what)
      assert.equal(s.guard.counters().connections.open, 0, what)
    }
  })

  onBoth('a second CONNECT for an open stream, and one for a stream still being opened, end the session bad-frame', async (kind) => {
    const s = serve(kind)
    await s.open(1)
    s.send(encodeConnect(1, 1, 443, 'a.test'))
    assert.equal(await reasonOf(s), 'bad-frame')
    const t = serve(kind)
    t.send(encodeConnect(1, 1, 443, 'a.test'), encodeConnect(1, 1, 443, 'a.test'))
    assert.equal(await reasonOf(t), 'bad-frame')
    await settle()
    assert.ok(t.sockets.every((x) => x.destroyed))
    assert.equal(t.guard.counters().streams.open, 0)
  })

  onBoth('a length of 0 or above the bound, or a carrier that ends inside a frame, is bad-frame; one that ends between frames is not', async (kind) => {
    for (const head of [[0, 0, 0, 0], [0, 1, 0, 1], [255, 255, 255, 255]]) { const s = serve(kind); await settle(); s.raw(bytes(...head)); assert.equal(await reasonOf(s), 'bad-frame', String(head)) }
    const cut = serve(kind); await settle(); cut.raw(bytes(0, 0, 0, 9, 2, 1)); cut.leave()
    assert.equal(await reasonOf(cut), 'bad-frame')
    const left = serve(kind); await left.open(); left.leave()
    assert.equal(await reasonOf(left), 'consumer-left')
    assert.equal(left.events.find((e) => e.event === 'end').reason, 'consumer-left')
  })

  onBoth('version 2: anything but INFO first, or nothing at all, is bad-frame', async (kind) => {
    const s = serve(kind, { handshake: false })
    s.send(encodeConnect(1, 1, 443, 'a.test'))
    assert.equal(await reasonOf(s), 'bad-frame')
    assert.deepEqual(s.sockets, [])
    const silent = serve(kind, { handshake: false, session: { handshakeTimeoutMs: 30 } })
    assert.equal(await silent.over, 'bad-frame')
  })

  onBoth('frames for a stream that is not there are ignored, and a stream type that does not exist is closed 0x41', async (kind) => {
    const s = serve(kind)
    s.send(encodeData(9, bytes(1)), encodeClose(9, 2), encodeConnect(3, 7, 443, 'a.test'))
    assert.equal(await reasonOf(s), still)
    assert.equal(s.closeOf(3), 0x41)
    assert.deepEqual(s.sockets, [])
  })

  it('where the two differ: neither lets anything through', async () => {
    const latin = encodeConnect(5, 1, 443, 'a.test'); latin[8] = 0xe9
    const runs = await Promise.all(KINDS.map(async (kind) => {
      const host = serve(kind); host.send(latin)
      const zero = serve(kind); zero.send(encodeClose(0, 2))
      const data = serve(kind); data.send(encodeData(0, new Uint8Array(1)))
      const long = serve(kind); await long.open(1); long.send(new Uint8Array([...encodeClose(1, 2), 0, 0]))
      return { host: [await reasonOf(host), host.closeOf(5), host.sockets.length], zero: await reasonOf(zero), data: await reasonOf(data), long: [await reasonOf(long), long.sockets[0].destroyed] }
    }))
    // a host that is not UTF-8: a malformed frame to the old codec, a bad host (this stream only) to the core
    assert.deepEqual(runs.map((r) => r.host), [['bad-frame', undefined, 0], [still, 0x41, 0]])
    // CLOSE on stream 0: a goodbye to the old session, a frame that has no business there to the core
    assert.deepEqual(runs.map((r) => r.zero), ['consumer-left', 'bad-frame'])
    // DATA on stream 0: ignored by the old session
    assert.deepEqual(runs.map((r) => r.data), [still, 'bad-frame'])
    // a CLOSE with bytes after its reason: malformed to the old codec, a CLOSE to the core
    assert.deepEqual(runs.map((r) => r.long), [['bad-frame', true], [still, true]])
  })

  it('500 sessions fed random frames: neither throws, neither leaves a socket or a count behind, and both reach the same destinations', async () => {
    let seed = 7
    const rnd = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n }
    let last = 0 // stream ids are new each time: a client that uses one again before it hears CLOSE has its own case above
    const made = () => {
      const id = rnd(4)
      switch (rnd(8)) {
        case 0: case 1: return encodeConnect(++last, rnd(6) ? 1 : rnd(4), [443, 443, 80, 25, 22, 0][rnd(6)], ['a.test', 'b.test', '10.0.0.1', '::1', '', 'A.test'][rnd(6)])
        case 2: case 3: return encodeData(id || 1, new Uint8Array(rnd(40)))
        case 4: return encodeClose(id || 1, rnd(256))
        case 5: return rnd(4) ? encodeData(1, new Uint8Array(rnd(3000))) : encodeContinue(id, rnd(9))
        case 6: return rnd(4) ? encodeClose(id || 1, 2) : encodeInfo(2, 0, [{ id: rnd(9), payload: new Uint8Array(rnd(9)) }])
        default: return rnd(3) ? encodeData(2, new Uint8Array(5)) : Uint8Array.from({ length: 1 + rnd(20) }, () => rnd(256)).with(0, rnd(2) ? 0 : 6 + rnd(250)) // no type there is: the malformed ones of a real type are cases above
      }
    }
    const runs = 500
    let bad = 0
    for (let i = 0; i < runs; i++) {
      last = 0
      const frames = Array.from({ length: 1 + rnd(12) }, made)
      const results = []
      for (const kind of KINDS) {
        const s = serve(kind)
        for (const f of frames) { s.send(f); await settle(3) } // one at a time: this compares answers, not timing
        const reason = await reasonOf(s)
        s.leave()
        await s.over
        await settle(2)
        const c = s.guard.counters()
        assert.deepEqual([c.streams.open, c.connections.open, s.sockets.filter((x) => !x.destroyed).length], [0, 0, 0], `${kind}, session ${i}`)
        results.push(JSON.stringify([String(String(reason) === String(still) ? 'open' : reason), s.sockets.map((x) => x.written.reduce((n, b) => n + b.byteLength, 0))]))
      }
      if (results[0].startsWith('["bad-frame"')) bad++
      const [a, b] = results.map((r) => JSON.parse(r))
      assert.equal(b[0], a[0], `session ${i} ${JSON.stringify(frames.map((f) => [...f.subarray(0, 24)]))}`)
      assert.deepEqual(b, a, `session ${i} ${JSON.stringify(frames.map((f) => [...f.subarray(0, 24)]))}`)
    }
    assert.ok(bad > runs / 10 && bad < runs * 0.9, `${bad} sessions were ended`)
  })
})

describe('floods', () => {
  onBoth('a client past its grant is closed 0x49, and never more than twice the grant waits for a destination that stopped', async (kind) => {
    const s = serve(kind, { takes: false })
    const socket = await s.open()
    s.send(...Array.from({ length: 5000 }, () => encodeData(1, new Uint8Array(1))))
    await settle(20)
    assert.equal(s.closeOf(1), 0x49)
    assert.equal(s.guard.counters().ended['grant-exceeded'], 1)
    assert.equal(socket.written.length, 1, 'one write in flight')
    assert.equal(socket.destroyed, true)
    assert.equal(await reasonOf(s), still, 'the session goes on')
  })

  onBoth('the bound is the same on a stream that has carried a thousand frames when its destination stops', async (kind) => {
    const s = serve(kind)
    const socket = await s.open()
    for (let i = 0; i < 1000; i++) { s.send(encodeData(1, new Uint8Array(1))); await settle(1) }
    assert.equal(socket.written.length, 1000)
    socket.takes = false
    // 40 frames (its grant is 32, and some may have been on the way): it stays open and none is lost
    s.send(...Array.from({ length: 40 }, () => encodeData(1, new Uint8Array(1))))
    await settle(20)
    assert.equal(s.closeOf(1), undefined)
    assert.equal(socket.written.length, 1001)
    s.send(...Array.from({ length: 60 }, () => encodeData(1, new Uint8Array(1))))
    await settle(20)
    assert.equal(s.closeOf(1), 0x49)
    assert.equal(socket.destroyed, true)
  })

  onBoth('maxQueuedBytes over all streams stops the session reading its client, until half has gone', async (kind) => {
    const s = serve(kind, { takes: false, session: { maxQueuedBytes: 100_000 } })
    const socks = [await s.open(1), await s.open(2), await s.open(3), await s.open(4)]
    for (let i = 0; i < 20; i++) for (const id of [1, 2, 3, 4]) s.send(encodeData(id, new Uint8Array(4000)))
    await settle(30)
    const up = () => s.guard.counters().bytes.up
    if (kind === 'core') assert.ok(up() <= 108_000, `${up()} bytes were read`) // the old one counted a frame when it wrote it
    assert.equal(await reasonOf(s), still)
    for (const x of socks) x.take()
    await settle(200)
    assert.equal(socks.reduce((n, x) => n + x.written.length, 0), 80, 'every frame got there')
  })

  onBoth('opening and closing in a loop: a closed stream\'s socket is closed at once, so the caps bound the sockets', async (kind) => {
    const s = serve(kind, { rules: { caps: { perClient: 2 } } })
    for (let id = 1; id <= 40; id++) {
      s.send(encodeConnect(id, 1, 443, 'a.test'))
      await settle(4)
      s.send(encodeData(id, new Uint8Array(3)), encodeClose(id, 2))
      await settle(4)
      assert.equal(s.sockets.filter((x) => !x.destroyed).length, 0, `after ${id}`)
    }
    assert.equal(s.sockets.length, 40)
  })

  onBoth('a client that does not read: the destination is paused past highWater, and resumed', async (kind) => {
    const s = serve(kind, { readDown: false })
    const socket = await s.open()
    let sent = 0
    while (!socket.isPaused && sent < 8 << 20) { socket.emit('data', new Uint8Array(32768)); sent += 32768 }
    assert.ok(sent <= (1 << 20) + 2 * 32768, `${sent} bytes`)
    const late = await s.open(2)
    assert.equal(late.isPaused, true, 'a stream opened meanwhile starts paused')
    s.readDown()
    for (let i = 0; i < 50 && socket.isPaused; i++) { s.readDown(); await settle(1) }
    assert.deepEqual([socket.isPaused, late.isPaused], [false, false])
  })

  onBoth('UDP: a datagram too large for a frame is dropped whole, and none is queued for a client that does not read', async (kind) => {
    const s = serve(kind, { udp: true, frameBytes: 2048 })
    const socket = await s.open(1, WISP_STREAM.UDP)
    socket.emit('message', new Uint8Array(3000))
    socket.emit('message', new Uint8Array(2043))
    await settle()
    assert.deepEqual(s.of(1, WISP_TYPE.DATA).map((f) => f.data.byteLength), [2043])
    const slow = serve(kind, { udp: true, readDown: false })
    const flood = await slow.open(1, WISP_STREAM.UDP)
    for (let i = 0; i < 5000; i++) flood.emit('message', new Uint8Array(1400))
    assert.ok(slow.transport.bufferedAmount <= (1 << 20) + 1500, `${slow.transport.bufferedAmount} bytes`)
  })
})

describe('an end in the middle of a transfer', () => {
  onBoth('a revoked grant: CLOSE 0x48 is the last the client hears of the stream, and the destination gets nothing more', async (kind) => {
    const s = serve(kind)
    const a = await s.open(1); const b = await s.open(2)
    a.emit('data', new Uint8Array(100))
    s.send(encodeData(1, new Uint8Array(10)))
    await settle()
    const [first] = s.guard.streams()
    s.guard.endStreams((x) => x === first, 'revoked')
    a.emit('data', new Uint8Array(100))
    s.send(encodeData(1, new Uint8Array(10)), encodeData(2, new Uint8Array(10)))
    await settle()
    assert.equal(s.closeOf(1), 0x48)
    assert.equal(s.of(1, WISP_TYPE.DATA).length, 1)
    assert.equal(s.frames.filter((f) => f.streamId === 1).at(-1).type, WISP_TYPE.CLOSE)
    assert.deepEqual([a.written.length, a.destroyed, b.written.length, b.destroyed], [1, true, 1, false])
  })

  onBoth('the destination ends or fails: what it sent is delivered, then CLOSE, and the audit reason', async (kind) => {
    for (const [event, args, reason] of [['end', [], 'closed'], ['close', [true], 'origin-error']]) {
      const s = serve(kind)
      const socket = await s.open()
      socket.emit('data', new Uint8Array(100_000))
      if (event === 'close') socket.emit('error', new Error('reset'))
      socket.emit(event, ...args)
      await settle()
      assert.equal(s.of(1, WISP_TYPE.DATA).reduce((n, f) => n + f.data.byteLength, 0), 100_000)
      assert.equal(s.closeOf(1), reason === 'closed' ? 0x02 : 0x03)
      assert.equal(s.events.find((e) => e.event === 'end').reason, reason)
    }
  })

  onBoth('the owner ends the session: the reason reaches onEnd and every stream\'s record, once', async (kind) => {
    for (const reason of ['revoked', 'shutdown', 'killed', 'up-timeout']) {
      const s = serve(kind)
      const socket = await s.open()
      s.session.end(reason); s.session.end('closed')
      assert.equal(await s.over, reason)
      assert.equal(socket.destroyed, true)
      assert.deepEqual(s.events.filter((e) => e.event === 'end').map((e) => e.reason), [reason])
    }
  })
})

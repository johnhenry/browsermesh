// The session over wsh's shared core (`serveCoreWispSession`), frame by frame over an in-memory stream pair: malformed frames,
// floods, backpressure, a revocation in the middle of a transfer.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import dgram from 'node:dgram'
import * as core from '@johnhenry/wsh/wisp'
import { classifyAddress } from '@johnhenry/wsh/address-guard'
import { framedStreamTransport } from '../src/wisp-transport.mjs'
import { EGRESS_LIMIT_DEFAULTS } from '../src/limits.mjs'
import { createCoreWispGuard, createWispRules, serveCoreWispSession } from '../src/wisp-core.mjs'
import { WISP_STREAM, WISP_TYPE, createLengthPrefixedReader, encodeClose, encodeConnect, encodeContinue, encodeData, encodeInfo, encodeLengthPrefixed, parseFrame } from './helpers/wisp-codec.mjs'

const PEER = `${'p'.repeat(42)}A`
const PUBLIC = '93.184.216.34'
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

function serve({ rules = {}, version = 2, udp = false, handshake = true, takes = true, session = {}, frameBytes = 65536, readDown = true, make = destination } = {}) {
  const policies = createWispRules({ rules: { ...rules, ...(udp ? { udp: true } : {}) }, where: 'test', core })
  const events = []; const sockets = []; const frames = []; const refusals = []
  const dial = async ({ host }) => {
    if (host === '10.0.0.1') throw Object.assign(new Error('private'), { code: 'ADDRESS_REFUSED', refused: [{ address: host, class: 'private' }] })
    const socket = await make(takes); sockets.push(socket)
    return { socket, address: PUBLIC, class: 'public' }
  }
  const guard = createCoreWispGuard(core, { policies, dial, dialUdp: udp ? dial : undefined, classifyAddress, onEvent: (e) => { events.push(e); if (e.event === 'refused') refusals.push(e.reason) } })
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
  running = serveCoreWispSession(core, { transport, connection, version, udp, onEnd: ended, ...session })
  const out = {
    guard, events, sockets, frames, refusals, over, transport, session: running,
    raw(bytes) { inbox.push(bytes); poke() },
    send(...list) { for (const f of list) out.raw(encodeLengthPrefixed(f)) },
    leave() { gone = true; poke() },
    unread: () => inbox.reduce((n, b) => n + b.byteLength, 0),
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
  it('each ends the session bad-frame, its streams with it, and nothing is thrown', async () => {
    for (const [what, frame] of BAD) {
      const s = serve()
      const socket = await s.open(7)
      assert.equal(socket.destroyed, false, what)
      s.send(frame)
      assert.equal(await reasonOf(s), 'bad-frame', what)
      assert.equal(socket.destroyed, true, what)
      assert.equal(s.guard.counters().streams.open, 0, what)
      assert.equal(s.guard.counters().connections.open, 0, what)
    }
  })

  it('a second CONNECT for an open stream, and one for a stream still being opened, end the session bad-frame', async () => {
    const s = serve()
    await s.open(1)
    s.send(encodeConnect(1, 1, 443, 'a.test'))
    assert.equal(await reasonOf(s), 'bad-frame')
    const t = serve()
    t.send(encodeConnect(1, 1, 443, 'a.test'), encodeConnect(1, 1, 443, 'a.test'))
    assert.equal(await reasonOf(t), 'bad-frame')
    await settle()
    assert.ok(t.sockets.every((x) => x.destroyed))
    assert.equal(t.guard.counters().streams.open, 0)
  })

  it('a length of 0 or above the bound, or a carrier that ends inside a frame, is bad-frame; one that ends between frames is not', async () => {
    for (const head of [[0, 0, 0, 0], [0, 1, 0, 1], [255, 255, 255, 255]]) { const s = serve(); await settle(); s.raw(bytes(...head)); assert.equal(await reasonOf(s), 'bad-frame', String(head)) }
    const cut = serve(); await settle(); cut.raw(bytes(0, 0, 0, 9, 2, 1)); cut.leave()
    assert.equal(await reasonOf(cut), 'bad-frame')
    const left = serve(); await left.open(); left.leave()
    assert.equal(await reasonOf(left), 'consumer-left')
    assert.equal(left.events.find((e) => e.event === 'end').reason, 'consumer-left')
  })

  it('version 2: anything but INFO first, or nothing at all, is bad-frame', async () => {
    const s = serve({ handshake: false })
    s.send(encodeConnect(1, 1, 443, 'a.test'))
    assert.equal(await reasonOf(s), 'bad-frame')
    assert.deepEqual(s.sockets, [])
    const silent = serve({ handshake: false, session: { handshakeTimeoutMs: 30 } })
    assert.equal(await silent.over, 'bad-frame')
  })

  it('frames for a stream that is not there are ignored, and a stream type that does not exist is closed 0x41', async () => {
    const s = serve()
    s.send(encodeData(9, bytes(1)), encodeClose(9, 2), encodeConnect(3, 7, 443, 'a.test'))
    assert.equal(await reasonOf(s), still)
    assert.equal(s.closeOf(3), 0x41)
    assert.deepEqual(s.sockets, [])
  })

  it('a host that is not UTF-8 is a bad host, for its stream only', async () => {
    const connect = encodeConnect(5, 1, 443, 'a.test'); connect[8] = 0xe9
    const s = serve()
    s.send(connect)
    assert.equal(await reasonOf(s), still)
    assert.deepEqual([s.closeOf(5), s.sockets.length], [0x41, 0])
  })

  it('CLOSE and DATA on stream 0 end the session bad-frame', async () => {
    for (const frame of [encodeClose(0, 2), encodeData(0, bytes(1))]) {
      const s = serve()
      s.send(frame)
      assert.equal(await reasonOf(s), 'bad-frame')
    }
  })

  it('500 sessions fed random frames: none throws, leaves a socket or a count behind, or is ended as anything but bad-frame', async () => {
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
      const s = serve()
      for (const f of frames) { s.send(f); if (i % 2) await settle(3) } // all at once, and one at a time
      const reason = await reasonOf(s)
      s.leave()
      await s.over
      await settle(2)
      const c = s.guard.counters()
      assert.deepEqual([c.streams.open, c.connections.open, s.sockets.filter((x) => !x.destroyed).length], [0, 0, 0], `session ${i}`)
      assert.ok(reason === still || reason === 'bad-frame', `session ${i}: ${String(reason)}`)
      if (reason === 'bad-frame') bad++
    }
    assert.ok(bad > runs / 10 && bad < runs * 0.9, `${bad} sessions were ended`)
  })
})

describe('floods', () => {
  it('a client past its grant is closed 0x49, and never more than twice the grant waits for a destination that stopped', async () => {
    const s = serve({ takes: false })
    const socket = await s.open()
    s.send(...Array.from({ length: 5000 }, () => encodeData(1, new Uint8Array(1))))
    await settle(20)
    assert.equal(s.closeOf(1), 0x49)
    assert.equal(s.guard.counters().ended['grant-exceeded'], 1)
    assert.equal(socket.written.length, 1, 'one write in flight')
    assert.equal(socket.destroyed, true)
    assert.equal(await reasonOf(s), still, 'the session goes on')
  })

  it('the bound is the same on a stream that has carried a thousand frames when its destination stops', async () => {
    const s = serve({ session: { bufferFrames: 32 } })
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

  it('a client that follows CONTINUE is never closed for it: fast destination, frames on the way, then a pause', async (t) => {
    for (const bufferFrames of [1, 2, 3, 32, 64, 128]) {
      for (const latency of [0, 1, 5, 40]) {
        const s = serve({ session: { bufferFrames } })
        t.after(() => s.leave())
        const socket = await s.open()
        const at = `${bufferFrames} frames, latency ${latency}`
        // Each round is one unit of time. The client's count is what the last CONTINUE it has heard said, less what it sent since.
        const onTheWay = [] // [round it arrives in, frame]
        let count = Math.max(bufferFrames, 2); let heard = 0; let sent = 0
        const news = [] // [round it arrives in, figure]
        for (let round = 0; round < 400; round++) {
          if (round === 200) socket.takes = false
          if (round === 300) socket.take()
          const all = s.of(1, WISP_TYPE.CONTINUE)
          for (; heard < all.length; heard++) news.push([round + latency, all[heard].remaining])
          const sendAll = () => { for (; count > 0; count--) { onTheWay.push([round + latency, encodeData(1, new Uint8Array(1))]); sent++ } }
          sendAll()
          while (news.length && news[0][0] <= round) { count = news.shift()[1]; sendAll() }
          assert.ok(sent - socket.written.length <= Math.max(2, 2 * bufferFrames), `${at}, round ${round}: ${sent - socket.written.length} frames sent and not written`)
          while (onTheWay.length && onTheWay[0][0] <= round) s.send(onTheWay.shift()[1])
          await settle(2)
          assert.equal(s.closeOf(1), undefined, `${at}, round ${round}`)
        }
        await settle(20)
        assert.equal(socket.written.length, sent - onTheWay.length, `${at}: every frame got there`)
        assert.ok(sent >= (300 / (2 * latency + 2)) * Math.max(1, bufferFrames / 2) * 0.8, `${at}: only ${sent} frames were sent`)
        s.leave()
        await s.over
      }
    }
  })

  it('maxQueuedBytes over all streams stops the session reading its client, until half has gone', async () => {
    const s = serve({ takes: false, session: { maxQueuedBytes: 100_000 } })
    const socks = [await s.open(1), await s.open(2), await s.open(3), await s.open(4)]
    for (let i = 0; i < 20; i++) for (const id of [1, 2, 3, 4]) s.send(encodeData(id, new Uint8Array(4000)))
    await settle(30)
    assert.ok(s.unread() >= 200_000, `${s.unread()} bytes were left`)
    assert.equal(await reasonOf(s), still)
    for (const x of socks) x.take()
    await settle(200)
    assert.equal(socks.reduce((n, x) => n + x.written.length, 0), 80, 'every frame got there')
  })

  it('with the default limits, 17 destinations that never take data fill the queue, and only 25 stop a session with 16 KB frames', async () => {
    const { wispBufferFrames, maxWispQueuedBytes } = EGRESS_LIMIT_DEFAULTS
    const s = serve({ takes: false, rules: { caps: { perHost: 32 } }, session: { bufferFrames: wispBufferFrames, maxQueuedBytes: maxWispQueuedBytes } })
    const reads = await s.open(100)
    reads.take()
    const frame = new Uint8Array(16_000)
    let stopped = 0
    for (let id = 1; id <= 30 && !stopped; id++) {
      await s.open(id)
      // each client sends what it was granted, and hears no CONTINUE
      s.send(...Array.from({ length: wispBufferFrames }, () => encodeData(id, frame)))
      await settle(20)
      const before = reads.written.length
      s.send(encodeData(100, new Uint8Array(1)))
      await settle(20)
      if (reads.written.length === before) stopped = id
    }
    assert.equal(stopped, 25)
    assert.equal(await reasonOf(s), still)
  })

  describe('while the queue of a session is full', () => {
    const MiB = 1 << 20
    /** Streams 1 to 3, whose destinations take nothing, with 1.2 MB sent to them: the queue (1 MiB) is full. */
    async function full(options = {}) {
      const s = serve({ takes: false, session: { maxQueuedBytes: MiB, bufferFrames: 64 }, ...options })
      const stuck = [await s.open(1), await s.open(2), await s.open(3)]
      for (let i = 0; i < 10; i++) for (const id of [1, 2, 3]) s.send(encodeData(id, new Uint8Array(40_000).fill(i)))
      await settle(20)
      return { s, stuck }
    }

    it('a client that closes its stuck streams gets the session going again', async () => {
      const { s, stuck } = await full()
      const socket = await s.open(4)
      assert.equal(s.sockets.length, 4, 'a CONNECT is answered')
      s.send(...Array.from({ length: 5 }, (_, i) => encodeData(4, Uint8Array.of(i))))
      await settle()
      assert.equal(socket.written.length, 1, 'its destination takes nothing yet, the rest waits')
      s.send(encodeClose(1, 2), encodeClose(2, 2), encodeClose(3, 2))
      await settle()
      assert.ok(stuck.every((x) => x.destroyed))
      assert.equal(s.guard.counters().streams.open, 1)
      socket.take()
      await settle(20)
      assert.deepEqual(socket.written.map((b) => b[0]), [0, 1, 2, 3, 4])
      assert.equal(await reasonOf(s), still)
    })

    it('a stream with a fast destination goes on: more than its first grant, in order, and CONTINUEs for it', async () => {
      const { s } = await full()
      const socket = await s.open(4)
      socket.take()
      await settle()
      for (let i = 0; i < 500; i++) {
        s.send(encodeData(4, new Uint8Array(4000).fill(i % 251)))
        await settle(1)
      }
      await settle(20)
      assert.equal(socket.written.length, 500)
      assert.ok(socket.written.every((b, i) => b[0] === i % 251))
      assert.ok(s.of(4, WISP_TYPE.CONTINUE).length > 5)
      assert.equal(await reasonOf(s), still)
    })

    it('what it holds has a limit: the queue, half as much again, and a frame; then nothing is read, and nothing is lost', async () => {
      const s = serve({ takes: false, rules: { caps: { perHost: 32 } }, session: { maxQueuedBytes: MiB, bufferFrames: 64 } })
      for (let id = 1; id <= 20; id++) await s.open(id)
      const bytes = 20 * 10 * 40_000
      for (let i = 0; i < 10; i++) for (let id = 1; id <= 20; id++) s.send(encodeData(id, new Uint8Array(40_000).fill(i)))
      await settle(40)
      const read = bytes - s.unread()
      assert.ok(read > 1.4 * MiB && read < 1.5 * MiB + 3 * 40_100, `${read} bytes were read`)
      for (const x of s.sockets) x.take()
      await settle(300)
      assert.equal(s.unread(), 0)
      for (const x of s.sockets) assert.deepEqual(x.written.map((b) => b[0]), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
      assert.equal(await reasonOf(s), still)
    })

    it('a client that opens, floods and closes in a loop leaves nothing behind', async () => {
      const { s } = await full()
      for (let i = 0; i < 100; i++) {
        s.send(encodeConnect(4, 1, 443, 'a.test'), ...Array.from({ length: 8 }, () => encodeData(4, new Uint8Array(40_000))), encodeClose(4, 2))
        await settle(4)
      }
      assert.equal(s.unread(), 0, 'all of it was read')
      assert.equal(s.sockets.filter((x) => !x.destroyed).length, 3)
      assert.equal(await reasonOf(s), still)
    })

    it('UDP: datagrams go out, also those sent before the socket was there', async () => {
      const { s } = await full({ udp: true })
      s.send(encodeConnect(9, WISP_STREAM.UDP, 443, 'a.test'), ...[0, 1, 2].map((i) => encodeData(9, Uint8Array.of(i))))
      await settle()
      s.send(encodeData(9, Uint8Array.of(3)))
      await settle()
      assert.deepEqual(s.sockets.at(-1).written.map((b) => b[0]), [0, 1, 2, 3])
    })

    it('a client that leaves is noticed at once', async () => {
      const { s, stuck } = await full()
      s.leave()
      await settle()
      assert.equal(await s.over, 'consumer-left')
      assert.ok(stuck.every((x) => x.destroyed))
    })

    it('destinations that stop and go at random: every stream gets its frames, all and in order', async () => {
      let seed = 553
      const random = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n) }
      for (let run = 0; run < 15; run++) {
        const s = serve({ takes: false, rules: { caps: { perHost: 32 } }, session: { maxQueuedBytes: 400_000, bufferFrames: 64 } })
        const sent = []
        for (let id = 1; id <= 8; id++) { await s.open(id); sent.push(0) }
        for (let i = 0; i < 480; i++) {
          const k = random(8)
          if (sent[k] < 64) s.send(encodeData(k + 1, new Uint8Array(1 + random(30_000)).fill(sent[k]++)))
          const x = s.sockets[random(8)]
          if (random(3) === 0) { if (x.takes) x.takes = false; else x.take() }
          if (random(4) === 0) await settle(1)
        }
        for (const x of s.sockets) x.take()
        await settle(300)
        assert.equal(s.unread(), 0, `run ${run}`)
        s.sockets.forEach((x, k) => assert.deepEqual(x.written.map((b) => b[0]), Array.from({ length: sent[k] }, (_, n) => n), `run ${run}, stream ${k + 1}`))
        assert.equal(await reasonOf(s), still, `run ${run}`)
        s.leave()
      }
    })
  })

  it('bytes count when they are written to the destination, not when they arrive', async () => {
    const s = serve({ takes: false })
    const socket = await s.open()
    s.send(...Array.from({ length: 32 }, () => encodeData(1, new Uint8Array(60_000))))
    await settle(20)
    assert.equal(s.guard.counters().bytes.up, 60_000)
    s.send(encodeClose(1, 2))
    await settle()
    assert.equal(socket.written.length, 1)
    assert.equal(s.events.find((e) => e.event === 'end').bytesUp, 60_000)
  })

  it('opening and closing in a loop: a closed stream\'s socket is closed at once, so the caps bound the sockets', async () => {
    const s = serve({ rules: { caps: { perClient: 2 } } })
    for (let id = 1; id <= 40; id++) {
      s.send(encodeConnect(id, 1, 443, 'a.test'))
      await settle(4)
      s.send(encodeData(id, new Uint8Array(3)), encodeClose(id, 2))
      await settle(4)
      assert.equal(s.sockets.filter((x) => !x.destroyed).length, 0, `after ${id}`)
    }
    assert.equal(s.sockets.length, 40)
  })

  it('a client that does not read: the destination is paused past highWater, and resumed', async () => {
    const s = serve({ readDown: false })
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

  it('UDP: a datagram too large for a frame is dropped whole, and none is queued for a client that does not read', async () => {
    const s = serve({ udp: true, frameBytes: 2048 })
    const socket = await s.open(1, WISP_STREAM.UDP)
    socket.emit('message', new Uint8Array(3000))
    socket.emit('message', new Uint8Array(2043))
    await settle()
    assert.deepEqual(s.of(1, WISP_TYPE.DATA).map((f) => f.data.byteLength), [2043])
    const slow = serve({ udp: true, readDown: false })
    const flood = await slow.open(1, WISP_STREAM.UDP)
    for (let i = 0; i < 5000; i++) flood.emit('message', new Uint8Array(1400))
    assert.ok(slow.transport.bufferedAmount <= (1 << 20) + 1500, `${slow.transport.bufferedAmount} bytes`)
  })
})

describe('an end in the middle of a transfer', () => {
  it('a revoked grant: CLOSE 0x48 is the last the client hears of the stream, and the destination gets nothing more', async () => {
    const s = serve()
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

  it('a destination that says only `error`, or only `close`, has failed: CLOSE 0x03, its socket closed and its place free', async () => {
    for (const udp of [false, true]) {
      for (const [event, ...args] of [['error', new Error('reset')], ['close', false], ['close']]) {
        const s = serve({ udp })
        const socket = await s.open(1, udp ? WISP_STREAM.UDP : WISP_STREAM.TCP)
        socket.emit(event, ...args)
        await settle()
        assert.equal(s.closeOf(1), 0x03, `${event}, udp ${udp}`)
        assert.equal(socket.destroyed, true)
        assert.equal(s.guard.counters().streams.open, 0)
        assert.equal(s.events.find((e) => e.event === 'end').reason, 'origin-error')
        socket.emit('error', new Error('again'))
        assert.equal(s.of(1, WISP_TYPE.CLOSE).length, 1)
      }
    }
  })

  it('a real UDP socket whose port nobody listens on: the stream ends 0x03 and frees its place', async (t) => {
    const free = dgram.createSocket('udp4')
    await new Promise((r) => free.bind(0, '127.0.0.1', r))
    const { port } = free.address()
    await new Promise((r) => free.close(r))
    const make = async () => { const x = dgram.createSocket('udp4'); t.after(() => { try { x.close() } catch { /* closed, as it should be */ } }); await new Promise((r) => x.connect(port, '127.0.0.1', r)); return x }
    const s = serve({ udp: true, make })
    await s.open(1, WISP_STREAM.UDP)
    for (let i = 0; i < 100 && s.closeOf(1) === undefined; i++) { s.send(encodeData(1, new Uint8Array(4))); await new Promise((r) => setTimeout(r, 20)) }
    assert.equal(s.closeOf(1), 0x03)
    assert.equal(s.guard.counters().streams.open, 0)
    s.leave()
    await s.over
  })

  it('the destination ends or fails: what it sent is delivered, then CLOSE, and the audit reason', async () => {
    for (const [event, args, reason] of [['end', [], 'closed'], ['close', [true], 'origin-error']]) {
      const s = serve()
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

  it('the owner ends the session: the reason reaches onEnd and every stream\'s record, once', async () => {
    for (const reason of ['revoked', 'shutdown', 'killed', 'up-timeout']) {
      const s = serve()
      const socket = await s.open()
      s.session.end(reason); s.session.end('closed')
      assert.equal(await s.over, reason)
      assert.equal(socket.destroyed, true)
      assert.deepEqual(s.events.filter((e) => e.event === 'end').map((e) => e.reason), [reason])
    }
  })
})

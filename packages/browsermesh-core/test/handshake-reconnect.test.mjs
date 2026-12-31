// Run with: node --import ./test/_setup-globals.mjs --test test/handshake-reconnect.test.mjs
//
// What a HandshakeCoordinator does after a connection has closed (#558) and when an answer is lost (#559). The transports are fakes that
// behave as WebRTCTransport does where it matters here: `on('close')` and no `onClose()`, `state`, and a close() that rejects a handshake
// that is under way. The same with real connections: browsermesh-transport/test/real-peer/coordinator.test.mjs.
import { describe, it, mock, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { HandshakeCoordinator } from '../src/handshake.mjs'

const LO = 'pod-aaaa'
const HI = 'pod-bbbb'
/** What the coordinator looks for in an offer; `id` makes it a different one. */
const sdpOf = (id) => ['v=0', 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', `a=ice-ufrag:u${id}`, 'a=ice-pwd:p', 'a=fingerprint:sha-256 AA', `a=x-id:${id}`, ''].join('\r\n')
const flush = async () => { for (let i = 0; i < 50; i++) await null }
afterEach(() => mock.timers.reset())

/** Two pods, and signalling that delivers at once. `drop(kind, n)` loses the n-th message of a kind. `names`: an answer names its offer. */
function world({ delay = 0, drop = () => false, twice = false, code = 'WEBRTC_TWO_ANSWERS', random, names = false } = {}) {
  const pods = {}
  const counts = {}
  const sent = []
  const deliver = (from, to, kind, data) => {
    const n = counts[kind] = (counts[kind] ?? 0) + 1
    sent.push({ from, kind, n, data })
    if (drop(kind, n)) return
    for (let i = 0; i < (twice && kind === 'offer' ? 2 : 1); i++) {
      const arrive = () => { for (const cb of [...(pods[to]?.on[kind] ?? [])]) cb(data, from) }
      if (delay) setTimeout(arrive, delay)
      else queueMicrotask(arrive)
    }
  }
  let sdp = 0

  class Transport {
    type = 'webrtc'
    state = 'disconnected'
    #close = []
    constructor(me, other, signaler) { this.me = me; this.other = other; this.signaler = signaler; pods[me].made.push(this) }
    on(event, cb) { assert.equal(event, 'close'); this.#close.push(cb) }
    #handshake(run) {
      this.state = 'connecting'
      this.link = {}
      return new Promise((resolve, reject) => {
        this.abort = reject
        run(() => { if (this.state !== 'closed') { this.state = 'connected'; resolve() } })
      })
    }
    connect() {
      return this.#handshake((opened) => {
        const offer = { type: 'offer', sdp: sdpOf(++sdp) }
        this.offeredIceUfrag = `u${sdp}`
        const onAnswer = ({ answer }) => {
          if (this.state !== 'connecting' || (answer.answers && answer.answers !== this.offeredIceUfrag)) return
          // The first answer is used. One to another offer connects nothing, and 2 s after the next one the transport gives up.
          if (!this.used) this.used = answer
          if (this.used.to !== offer.sdp) {
            if (this.used === answer) return
            setTimeout(() => {
              this.abort(Object.assign(new Error('got two different answers'), { code }))
              this.over(false)
            }, 2000)
            return
          }
          clearTimeout(timer)
          if (answer.closed?.()) { // nobody is there: ICE gives up after a while
            this.timer = setTimeout(() => { this.abort(new Error('failed')); this.over(false) }, 20_000)
            return
          }
          answer.accept?.()
          opened()
        }
        pods[this.me].on.answer.add(onAnswer)
        const timer = this.timer = setTimeout(() => { this.abort(new Error('WebRTC answer timeout')); this.close() }, 30_000)
        this.signaler.sendOffer(this.other, offer)
      })
    }
    handleOffer(offer) {
      return this.#handshake((opened) => {
        deliver(this.me, this.other, 'answer', { answer: { type: 'answer', to: offer.sdp, ...(names && { answers: /ufrag:(\S+)/.exec(offer.sdp)[1] }), accept: opened, closed: () => this.state === 'closed' } })
      })
    }
    async close() { this.over(true) }
    /** The other side closed. */
    async gone() { this.over(false) }
    over(local) {
      this.state = 'closed'
      clearTimeout(this.timer)
      this.abort?.(new Error('closed before the data channel opened'))
      for (const cb of this.#close) cb({ local })
    }
  }

  const pod = (me) => {
    pods[me] = { on: { offer: new Set(), answer: new Set(), ask: new Set(), failed: new Set(), absent: new Set(), registered: new Set(), gone: new Set() }, made: [] }
    const on = (kind) => (cb) => { pods[me].on[kind].add(cb); return () => pods[me].on[kind].delete(cb) }
    const signalingClient = { connected: true, sendOffer: (to, offer) => deliver(me, to, 'offer', { offer }), onOffer: on('offer'), onAnswer: on('answer'), onRequestOffer: on('ask'), requestOffer: (to, fields) => deliver(me, to, 'ask', { ...fields }), onPeerAbsent: on('absent'), onPeerRegistered: on('registered'), onPeerGone: on('gone'), onOfferFailed: on('failed'), sendOfferFailed: (to, iceUfrag) => deliver(me, to, 'failed', { iceUfrag }) }
    const transportFactory = {
      async negotiate(_me, other, signaler) { return new Transport(me, other, signaler) },
      async create(_type, { remotePodId }) { return new Transport(me, remotePodId) },
    }
    const coord = new HandshakeCoordinator({ localPodId: me, signalingClient, transportFactory, _random: random })
    const accepted = []
    const self = { refuse: () => false }
    coord.onIncomingConnection(({ remotePodId, offer }) => {
      if (self.refuse()) return
      const p = coord.acceptConnection(remotePodId, offer)
      accepted.push(p.then(() => 'connected', (e) => e.message))
      return p
    })
    const connected = []
    coord.on('connected', ({ transport }) => connected.push(transport))
    return Object.assign(self, { coord, signalingClient, accepted, connected, made: pods[me].made, live: () => pods[me].made.filter((t) => t.state === 'connecting' || t.state === 'connected') })
  }
  /** What the signalling server says to `me` about the other pod. */
  const say = (me, what, ...more) => { for (const cb of [...pods[me].on[what]]) cb(me === LO ? HI : LO, ...more) }
  return { lo: pod(LO), hi: pod(HI), sent, deliver, say, reload: pod }
}

const offerTo = (w, id, extra) => w.deliver(LO, HI, 'offer', { offer: { type: 'offer', sdp: sdpOf(id) }, ...extra })
const answers = (w) => w.sent.filter((m) => m.kind === 'answer').map((m) => m.data.answer.to)

describe('HandshakeCoordinator: after a connection has closed (#558)', () => {
  for (const [name, me, other] of [['the side that offers', 'lo', HI], ['the side that answers', 'hi', LO]]) {
    it(`${name} gets a new connection from the next connectToPeer()`, async () => {
      const w = world()
      const first = await w[me].coord.connectToPeer(other)
      for (const t of [...w.lo.made, ...w.hi.made]) await t.close()
      const second = await w[me].coord.connectToPeer(other)
      assert.notEqual(second.transport, first.transport)
      assert.equal(second.transport.state, 'connected')
      assert.equal(await w[me].coord.connectToPeer(other), second, 'and it is reused')
    })
  }

  it('also from a connectToPeer() in the close handler itself', async () => {
    const w = world()
    const first = await w.lo.coord.connectToPeer(HI)
    await w.hi.made[0].close()
    let next
    first.transport.on('close', () => { next = w.lo.coord.connectToPeer(HI) })
    await first.transport.close()
    assert.equal((await next).transport.state, 'connected')
    assert.notEqual((await next).transport, first.transport)
  })

  it('the close of an old transport, once or again, does not touch the new connection', async () => {
    const w = world()
    const first = await w.lo.coord.connectToPeer(HI)
    await w.hi.made[0].close()
    await first.transport.close()
    const dial = w.lo.coord.connectToPeer(HI)
    await first.transport.close() // while the new one is being set up
    const second = await dial
    await first.transport.close()
    await flush()
    assert.equal(second.transport.state, 'connected')
    assert.equal(await w.lo.coord.connectToPeer(HI), second)
    assert.equal(w.lo.made.length, 2)
  })

  it('a close before the connection opened: the dial fails, and the next one works', async () => {
    const w = world({ drop: (kind, n) => kind === 'answer' && n === 1 })
    const dial = w.lo.coord.connectToPeer(HI)
    dial.catch(() => {})
    await flush()
    await w.lo.made[0].close()
    await assert.rejects(dial, /closed before the data channel opened/)
    const { transport } = await w.lo.coord.connectToPeer(HI)
    assert.equal(transport.state, 'connected')
  })

  it('a transport that reports a drop and connects again by itself is kept', async () => {
    let closed
    const transport = { type: 'wsh-ws', state: 'connected', reconnectEnabled: true, on(_event, cb) { closed = cb } }
    const coord = new HandshakeCoordinator({ localPodId: LO, signalingClient: { onOffer() {} }, transportFactory: { async negotiate() { return transport } } })
    const first = await coord.connectToPeer(HI)
    transport.state = 'disconnected'
    closed()
    assert.equal(await coord.connectToPeer(HI), first)
    transport.state = 'closed'
    closed()
    assert.notEqual(await coord.connectToPeer(HI), first)
  })
})

describe('HandshakeCoordinator: the time of a dial (#579)', () => {
  /** A dial that got an answer to another tab's offer: the transport has its answer, so it does not time out by itself. */
  const lost = async (timeout) => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    const w = world({ drop: (kind) => kind === 'answer' })
    const ended = []
    const call = (name, ms) => w.lo.coord.connectToPeer(HI, { timeout: ms }).then(() => ended.push([name, 'connected']), (e) => ended.push([name, e.code]))
    call('first', timeout)
    await flush()
    clearTimeout(w.lo.made[0].timer)
    const run = async (ms) => { mock.timers.tick(ms); await flush() }
    return { w, call, run, ended }
  }

  it('timeout limits all of it, not only the choice of the transport; then nothing is left and the next dial is a new one', async () => {
    const { w, run, ended } = await lost(5000)
    let atOnce
    w.lo.made[0].on('close', () => { atOnce = w.lo.coord.connectToPeer(HI, { timeout: 100 }).catch((e) => e.code) })
    await run(4999)
    assert.deepEqual([ended, w.lo.live().length], [[], 1])
    await run(1)
    assert.deepEqual(ended, [['first', 'CONNECTION_TIMEOUT']])
    assert.deepEqual(w.lo.made.map((t) => t.state), ['closed', 'connecting'], 'a dial from the close handler does not join the old one')
    await run(100)
    assert.equal(await atOnce, 'CONNECTION_TIMEOUT')
    assert.deepEqual([w.lo.live().length, w.lo.connected.length], [0, 0])
  })

  it('30 s without the option', async () => {
    const { w, run, ended } = await lost(undefined)
    await run(29_999)
    assert.deepEqual(ended, [])
    await run(1)
    assert.deepEqual([ended, w.lo.live().length], [[['first', 'CONNECTION_TIMEOUT']], 0])
  })

  it('calls that share a dial each have their own time, and the dial ends with the last one', async () => {
    const { w, call, run, ended } = await lost(3000)
    call('longer', 5000)
    call('shorter', 1000)
    await flush()
    await run(1000)
    assert.deepEqual([ended, w.lo.live().length], [[['shorter', 'CONNECTION_TIMEOUT']], 1])
    await run(2000)
    assert.deepEqual([ended.at(-1), w.lo.live().length], [['first', 'CONNECTION_TIMEOUT'], 1])
    await run(2000)
    assert.deepEqual([ended.at(-1), w.lo.live().length, w.lo.made.length], [['longer', 'CONNECTION_TIMEOUT'], 0, 1])
  })

  it('a transport that connects after that is closed and not announced', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    const { promise: open, resolve } = Promise.withResolvers()
    const closed = []
    const transport = { type: 'websocket', connect: () => open, close: async () => { closed.push(Date.now()) }, on() {} }
    const coord = new HandshakeCoordinator({ localPodId: LO, signalingClient: { connected: true, onOffer() {}, onRequestOffer() {} }, transportFactory: { negotiate: async () => transport } })
    const connected = []
    coord.on('connected', (info) => connected.push(info))
    const dial = assert.rejects(coord.connectToPeer(HI, { timeout: 1000 }), { code: 'CONNECTION_TIMEOUT' })
    await flush()
    mock.timers.tick(1000)
    await dial
    resolve()
    await flush()
    assert.deepEqual([connected.length, closed.length], [0, 2])
  })

  for (const timeout of [Infinity, 2 ** 31, 1e12]) {
    it(`timeout: ${timeout} does not end at once, on either side`, { timeout: 5000 }, async () => {
      for (const [me, other] of [['lo', HI], ['hi', LO]]) {
        const w = world({ drop: (kind) => kind === (me === 'lo' ? 'offer' : 'ask') })
        const dial = w[me].coord.connectToPeer(other, { timeout })
        let error = null
        dial.catch((e) => { error = e })
        await new Promise((resolve) => setTimeout(resolve, 20))
        assert.equal(error, null)
        if (me === 'lo') await w.lo.made[0].close()
        else assert.equal((await w.lo.coord.connectToPeer(HI)).transport.state, 'connected')
        if (me === 'hi') await dial
      }
    })
  }

  it('a transport that is chosen after the time is over is closed and not used', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    const { promise: chosen, resolve } = Promise.withResolvers()
    const calls = []
    const transport = { type: 'websocket', connect: async () => { calls.push('connect') }, close: async () => { calls.push('close') }, on() {} }
    const coord = new HandshakeCoordinator({ localPodId: LO, signalingClient: { connected: true, onOffer() {}, onRequestOffer() {} }, transportFactory: { negotiate: () => chosen } })
    const dial = assert.rejects(coord.connectToPeer(HI, { timeout: 1000 }), { code: 'CONNECTION_TIMEOUT' })
    await flush()
    mock.timers.tick(1000)
    await dial
    resolve(transport)
    await flush()
    assert.deepEqual(calls, ['close'])
  })

  it('the side that waits for an offer says it with the same code', async () => {
    const w = world({ drop: (kind) => kind === 'ask' })
    await assert.rejects(w.hi.coord.connectToPeer(LO, { timeout: 20 }), { code: 'CONNECTION_TIMEOUT', message: /Timed out waiting for .* offer/ })
  })
})

describe('HandshakeCoordinator: a lost answer (#559)', () => {
  const firstAnswer = (kind, n) => kind === 'answer' && n === 1

  it('the offering side gives up after 30 s, and its next dial connects', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    const w = world({ drop: firstAnswer })
    const dial = w.lo.coord.connectToPeer(HI)
    dial.catch(() => {})
    await flush()
    mock.timers.tick(30_000)
    await assert.rejects(dial, { code: 'CONNECTION_TIMEOUT' })

    const second = await w.lo.coord.connectToPeer(HI)
    await flush()
    assert.equal(second.transport.state, 'connected')
    assert.deepEqual(w.hi.made.map((t) => t.state), ['closed', 'connected'])
    assert.deepEqual(w.hi.connected, [w.hi.made[1]], 'announced once')
    assert.deepEqual(await Promise.all(w.hi.accepted), ['connected', 'connected'], 'whoever waits gets the connection that came up')
  })

  it('without another offer the answering side gives up after 35 s', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    const w = world({ drop: firstAnswer })
    w.lo.coord.connectToPeer(HI).catch(() => {})
    await flush()
    mock.timers.tick(34_999)
    await flush()
    assert.equal(w.hi.live().length, 1)
    mock.timers.tick(1)
    assert.deepEqual(await Promise.all(w.hi.accepted), ['Connection timeout'])
    assert.equal(w.hi.live().length, 0)
  })

  it('the answering side dials again: it asks for a new offer once its answer has failed, and connects', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    const w = world({ drop: firstAnswer })
    const dial = w.hi.coord.connectToPeer(LO)
    dial.catch(() => {})
    await flush()
    mock.timers.tick(30_000)
    await assert.rejects(dial, /Timed out/)
    const again = w.hi.coord.connectToPeer(LO)
    await flush()
    mock.timers.tick(5_000)
    assert.equal((await again).transport.state, 'connected')
  })

  it('the answering side dials with less time than its answer still has: it times out on time', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    const w = world({ drop: firstAnswer })
    w.lo.coord.connectToPeer(HI).catch(() => {})
    await flush()
    const dial = w.hi.coord.connectToPeer(LO, { timeout: 1000 })
    dial.catch(() => {})
    mock.timers.tick(1000)
    await assert.rejects(dial, /timeout/)
  })

  it('an answer that comes after the offering side gave up connects nothing and breaks nothing', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    const w = world({ drop: firstAnswer })
    const dial = w.lo.coord.connectToPeer(HI)
    dial.catch(() => {})
    await flush()
    mock.timers.tick(30_000)
    await assert.rejects(dial)
    const late = w.sent.find((m) => m.kind === 'answer')
    w.deliver(HI, LO, 'answer', late.data)
    await flush()
    assert.equal(w.lo.live().length, 0)
    assert.equal((await w.lo.coord.connectToPeer(HI)).transport.state, 'connected')
  })

  it('the same offer twice is answered once', async () => {
    const w = world({ twice: true })
    await w.lo.coord.connectToPeer(HI)
    await flush()
    assert.equal(w.hi.accepted.length, 2)
    assert.equal(w.hi.made.length, 1)
    assert.equal(w.hi.made[0].state, 'connected')
  })

  it('of many offers at most three per second are answered, on one connection at a time, and the last offer counts', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    const w = world({ drop: (kind) => kind === 'answer' })
    let most = 0
    for (let i = 0; i < 200; i++) {
      offerTo(w, `flood-${i}`)
      await flush()
      most = Math.max(most, w.hi.live().length)
      mock.timers.tick(20)
      await flush()
    }
    mock.timers.tick(1000)
    await flush()
    assert.equal(most, 1)
    assert.equal(w.hi.live().length, 1)
    assert.ok(w.hi.made.length >= 9 && w.hi.made.length <= 12, `${w.hi.made.length} connections for 200 offers in 4 s`)
    assert.equal(answers(w).at(-1), sdpOf('flood-199'))
  })

  it('an offer while connected changes nothing', async () => {
    const w = world()
    await w.lo.coord.connectToPeer(HI)
    await flush()
    w.deliver(LO, HI, 'offer', { offer: { type: 'offer', sdp: sdpOf('another') } })
    await flush()
    assert.equal(w.hi.made.length, 1)
    assert.equal(w.hi.made[0].state, 'connected')
  })

  it('both dial at once: one connection each', async () => {
    const w = world()
    const [a, b] = await Promise.all([w.lo.coord.connectToPeer(HI), w.hi.coord.connectToPeer(LO)])
    assert.deepEqual([a.transport.state, b.transport.state, w.lo.made.length, w.hi.made.length], ['connected', 'connected', 1, 1])
  })
})

describe('HandshakeCoordinator: a redial that is faster than the close (#566)', () => {
  for (const [closer, stays, other, first] of [['lo', 'hi', HI, 'lo'], ['hi', 'lo', LO, 'lo'], ['lo', 'hi', HI, 'hi'], ['hi', 'lo', LO, 'hi']]) {
    it(`${closer} closes and dials, ${stays} learns of the close later (first dial from ${first})`, async () => {
      const w = world()
      await w[first].coord.connectToPeer(first === 'lo' ? HI : LO)
      await flush()
      await w[closer].made[0].close()
      const dial = w[closer].coord.connectToPeer(other)
      await flush()
      assert.equal(w[stays].made.length, 1, 'it counts as connected')
      await w[stays].made[0].gone()
      assert.equal((await dial).transport.state, 'connected')
      await flush()
      assert.deepEqual([w.lo.live().length, w.hi.live().length, w.lo.made.length, w.hi.made.length], [1, 1, 2, 2])
      assert.equal(w[stays].connected.length, 2, 'the new session is announced')
    })
  }

  it('a dial in the close handler of the side that learns of it later joins the new connection', async () => {
    const w = world()
    await w.lo.coord.connectToPeer(HI)
    await flush()
    await w.hi.made[0].close()
    const dial = w.hi.coord.connectToPeer(LO)
    await flush()
    let again
    w.lo.made[0].on('close', () => { again = w.lo.coord.connectToPeer(HI) })
    await w.lo.made[0].gone()
    await Promise.all([dial, again])
    assert.deepEqual([w.lo.made.length, w.hi.made.length], [2, 2])
  })

  it('it is remembered for 5 s, and only the newest offer', async () => {
    for (const [ms, made] of [[5000, 2], [5001, 1]]) {
      mock.timers.enable({ apis: ['setTimeout', 'Date'] })
      const w = world()
      await w.lo.coord.connectToPeer(HI)
      await flush()
      offerTo(w, 'older')
      offerTo(w, 'newest')
      await flush()
      mock.timers.tick(ms)
      await w.hi.made[0].gone()
      await flush()
      assert.equal(w.hi.made.length, made)
      if (made === 2) assert.equal(answers(w).at(-1), sdpOf('newest'))
      mock.timers.reset()
    }
  })

  it('a request that crossed the first offer is not taken for a redial', async () => {
    const w = world()
    await Promise.all([w.lo.coord.connectToPeer(HI), w.hi.coord.connectToPeer(LO)])
    assert.ok(w.sent.some((m) => m.kind === 'ask'))
    await w.hi.made[0].close()
    await w.lo.made[0].gone()
    await flush()
    assert.deepEqual([w.lo.made.length, w.hi.made.length], [1, 1])
  })

  it('it is announced as incoming, so that the application can refuse it', async () => {
    const w = world()
    await w.lo.coord.connectToPeer(HI)
    await flush()
    offerTo(w, 'redial')
    await flush()
    let asked = 0
    w.hi.refuse = () => { asked++; return true }
    await w.hi.made[0].gone()
    await flush()
    assert.equal(asked, 1)
    assert.equal(w.hi.made.length, 1)
  })

  for (const [closer, peer, message] of [['hi', LO, 'an offer'], ['lo', HI, 'a request']]) {
    it(`${message} that was remembered does not undo a close of our own`, async () => {
      const w = world()
      await w.lo.coord.connectToPeer(HI)
      await flush()
      if (closer === 'hi') offerTo(w, 'another')
      else w.deliver(HI, LO, 'ask', {})
      await flush()
      const n = w[closer].accepted.length
      await w[closer].made[0].close()
      await flush()
      assert.equal(w[closer].accepted.length, n, `nothing from ${peer} is announced`)
      assert.equal(w[closer].made.length, 1)
    })
  }

  it('no connection is made for it once signalling is closed', async () => {
    const w = world()
    await w.lo.coord.connectToPeer(HI)
    await flush()
    offerTo(w, 'another')
    await flush()
    w.hi.signalingClient.connected = false
    await w.hi.made[0].gone()
    await flush()
    assert.equal(w.hi.made.length, 1)
  })
})

describe('HandshakeCoordinator: which offer replaces another (#566)', () => {
  const pending = async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    const w = world({ drop: (kind) => kind === 'answer' })
    offerTo(w, 'good', { sourceVerified: true })
    await flush()
    return w
  }
  const later = async () => { mock.timers.tick(1000); await flush() }

  it('one without a usable SDP is refused and does not end the handshake', async () => {
    const w = await pending()
    for (const offer of [null, undefined, {}, { sdp: 7 }, { type: 'offer', sdp: 'garbage' }, { type: 'offer', sdp: 'v=0\r\n' }]) {
      await assert.rejects(w.hi.coord.acceptConnection(LO, offer), /no usable SDP/)
    }
    await later()
    assert.equal(w.hi.made.length, 1)
    assert.equal(w.hi.made[0].state, 'connecting')
  })

  it('one without a usable SDP does not end a dial that waits for the real one, before or after it', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    for (const offer of [null, { type: 'offer', sdp: 'garbage' }]) {
      const w = world()
      const bad = async () => { w.deliver(LO, HI, 'offer', { offer }); await flush(); await w.hi.live()[0]?.close(); await flush() }
      await bad()
      const dial = w.hi.coord.connectToPeer(LO)
      await bad()
      mock.timers.tick(1000)
      await flush()
      assert.equal((await dial).transport.state, 'connected')
    }
  })

  it('one that was replaced before is not answered again', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    const w = world({ drop: (kind) => kind === 'answer' })
    for (const id of ['a', 'b', 'a']) { offerTo(w, id); await flush(); await later() }
    assert.deepEqual(answers(w), [sdpOf('a'), sdpOf('b')])
    assert.equal(w.hi.made[1].state, 'connecting')
  })

  it('the handshake under way keeps its turn when another offer comes', async () => {
    const w = world({ drop: (kind) => kind === 'answer' })
    offerTo(w, 'good')
    await flush()
    offerTo(w, 'other')
    await flush()
    w.sent.find((m) => m.kind === 'answer').data.answer.accept()
    assert.deepEqual(await Promise.all(w.hi.accepted), ['connected', 'connected'])
    assert.equal(w.hi.made.length, 1)
  })

  it('a handshake whose ICE is connected has a second', async () => {
    const w = await pending()
    offerTo(w, 'next', { sourceVerified: true })
    await flush()
    w.hi.made[0].getStats = () => ({ iceState: 'connected' })
    mock.timers.tick(400)
    await flush()
    mock.timers.tick(599)
    await flush()
    assert.equal(w.hi.made.length, 1)
    mock.timers.tick(1)
    await flush()
    assert.deepEqual(answers(w), [sdpOf('good'), sdpOf('next')])
  })

  for (const [state, iceConnectedMs, turn] of [
    ['new', undefined, 400], ['connected', 20, 1000], ['completed', 300, 1800], ['connected', 390, 2340], ['connected', 5000, 3000], ['disconnected', 300, 400],
  ]) {
    it(`a handshake whose ICE is ${state} after ${iceConnectedMs} ms has ${turn} ms`, async () => {
      const w = await pending()
      offerTo(w, 'next', { sourceVerified: true })
      await flush()
      w.hi.made[0].getStats = () => ({ iceState: state, iceConnectedMs })
      mock.timers.tick(400 - 1)
      await flush()
      if (turn > 400) { mock.timers.tick(1); await flush(); mock.timers.tick(turn - 400 - 1); await flush() }
      assert.equal(w.hi.made.length, 1)
      mock.timers.tick(1)
      await flush()
      assert.deepEqual(answers(w), [sdpOf('good'), sdpOf('next')])
    })
  }

  /** An offer is answered, its ICE is connected, and `next` offers came 300 ms later. Then the server says that a page is gone. */
  const gone = async (session, next, ms = 0) => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    const w = world({ drop: (kind) => kind === 'answer' })
    offerTo(w, 'good', { sourceVerified: true, sourceSession: 'page-1' })
    await flush()
    w.hi.made[0].getStats = () => ({ iceState: 'connected', iceConnectedMs: 300 })
    mock.timers.tick(300)
    for (const [id, extra] of next) offerTo(w, id, extra)
    await flush()
    w.say(HI, 'gone', session)
    await flush()
    mock.timers.tick(ms)
    await flush()
    return w
  }
  const page2 = { sourceVerified: true, sourceSession: 'page-2' }

  it('the page of the one being answered has left the server: one of its new page takes over at once (#576)', async () => {
    const w = await gone('page-1', [['next', page2]])
    assert.deepEqual(answers(w), [sdpOf('good'), sdpOf('next')])

    const v = await (mock.timers.reset(), gone('page-1', []))
    assert.equal(v.hi.live().length, 1, 'without another offer it goes on')
    offerTo(v, 'next', page2)
    await flush()
    assert.deepEqual(answers(v), [sdpOf('good'), sdpOf('next')])
  })

  it('only then: not for word of another page, one more offer of the same page, or an offer that nobody vouches for (#576)', async () => {
    for (const [session, extra, turn] of [
      ['page-0', page2, 1800],
      ['page-1', { sourceVerified: true, sourceSession: 'page-1' }, 1800],
      ['page-1', { sourceSession: 'page-2' }, 3000],
      ['page-1', { sourceVerified: false }, 3000],
    ]) {
      mock.timers.reset()
      const w = await gone(session, [['next', extra]], 90)
      assert.equal(w.hi.made.length, 1)
      for (let ms = 390; ms < turn; ms += 10) { mock.timers.tick(10); await flush() }
      assert.deepEqual(answers(w), [sdpOf('good'), sdpOf('next')])
    }
  })

  it('word that the page is gone does not end its connection, nor the attempt that is under way (#576)', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    const w = world({ drop: (kind) => kind === 'answer' })
    offerTo(w, 'good', { sourceSession: 'page-1' })
    await flush()
    w.say(HI, 'gone', 'page-1')
    await flush()
    w.sent.find((m) => m.kind === 'answer').data.answer.accept()
    assert.deepEqual(await Promise.all(w.hi.accepted), ['connected'])
    w.say(HI, 'gone', 'page-1')
    await flush()
    assert.equal(w.hi.live().length, 1)
  })

  it('one that the signalling server does not vouch for waits 3 s for one that it does, and does not push one out', async () => {
    const w = await pending()
    offerTo(w, 'unverified')
    await flush()
    mock.timers.tick(2999)
    await flush()
    assert.equal(w.hi.made.length, 1)
    mock.timers.tick(1)
    await flush()
    assert.deepEqual(answers(w), [sdpOf('good'), sdpOf('unverified')], 'the first one has had its chance')

    const v = world({ drop: (kind) => kind === 'answer' })
    offerTo(v, 'good', { sourceVerified: true })
    offerTo(v, 'verified', { sourceVerified: true })
    offerTo(v, 'unverified', { sourceVerified: false })
    await flush()
    await later()
    assert.deepEqual(answers(v), [sdpOf('good'), sdpOf('verified')])
  })

  it('nothing is answered any more once signalling is closed', async () => {
    const w = await pending()
    offerTo(w, 'next', { sourceVerified: true })
    await flush()
    w.hi.signalingClient.connected = false
    await later()
    assert.equal(w.hi.made.length, 1)
    assert.equal(w.hi.live().length, 0)
    assert.match((await Promise.all(w.hi.accepted))[0], /not connected/)
  })

  it('offers that fail at once are limited in the same way, and a good one still gets through', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    const w = world({ drop: (kind) => kind === 'answer' })
    for (let i = 0; i < 50; i++) {
      offerTo(w, `bad-${i}`)
      await flush()
      const t = w.hi.live()[0]
      if (t) await t.close()
      await flush()
      w.deliver(LO, HI, 'offer', { offer: null })
      mock.timers.tick(100)
      await flush()
    }
    assert.ok(w.hi.made.length <= 21, `${w.hi.made.length} connections in 5 s`)
    offerTo(w, 'good')
    await flush()
    await later()
    assert.equal(answers(w).at(-1), sdpOf('good'))
  })
})

describe('HandshakeCoordinator: the first answer belongs to another offer (#574)', () => {
  const wrong = (w) => w.deliver(HI, LO, 'answer', { answer: { type: 'answer', to: 'the offer of the page before the reload' } })
  const held = async (opts = {}, dialOpts) => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    const w = world({ ...opts, drop: (kind, n) => kind === 'answer' && n === 1 })
    const dial = w.lo.coord.connectToPeer(HI, dialOpts)
    dial.catch(() => {})
    await flush()
    const first = w.sent.find((m) => m.kind === 'answer').data
    wrong(w)
    await flush()
    w.deliver(HI, LO, 'answer', first) // the right one, too late
    await flush()
    return { w, dial }
  }

  it('the same dial offers again and connects, and there is one connection', async () => {
    const { w, dial } = await held()
    mock.timers.tick(1999)
    await flush()
    assert.equal(w.lo.made.length, 1)
    const joined = w.lo.coord.connectToPeer(HI)
    mock.timers.tick(1)
    await flush()
    assert.equal(w.lo.made.length, 2)
    mock.timers.tick(1000) // the other side gives the first offer its time
    await flush()
    const { transport } = await dial
    assert.equal(transport, w.lo.made[1])
    assert.equal(transport.state, 'connected')
    assert.equal(await joined, await dial)
    assert.equal(await w.lo.coord.connectToPeer(HI), await dial)
    assert.deepEqual([w.lo.connected.length, w.lo.live().length, w.hi.live().length], [1, 1, 1])
    await transport.close()
    await w.hi.live()[0]?.close()
    assert.notEqual((await w.lo.coord.connectToPeer(HI)).transport, transport, 'a close is noticed as ever')
  })

  it('an answer that names another offer is not used: the right one connects the same dial, without another offer', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    const w = world({ names: true, drop: (kind, n) => kind === 'answer' && n === 1 })
    const dial = w.lo.coord.connectToPeer(HI)
    await flush()
    const first = w.sent.find((m) => m.kind === 'answer').data
    w.deliver(HI, LO, 'answer', { answer: { type: 'answer', to: 'the offer of the page before the reload', answers: 'before' } })
    await flush()
    w.deliver(HI, LO, 'answer', first)
    await flush()
    assert.equal((await dial).transport, w.lo.made[0])
    assert.deepEqual([w.lo.made.length, w.hi.made.length], [1, 1])
  })

  it('an answer that names another offer does not count as the answer when the peer asks for an offer', async () => {
    for (const [names, made] of [[{ answers: 'before' }, 1], [{}, 2]]) {
      mock.timers.enable({ apis: ['setTimeout', 'Date'] })
      const w = world({ drop: (kind, n) => kind === 'answer' && n === 1 })
      w.lo.coord.connectToPeer(HI).catch(() => {})
      await flush()
      w.deliver(HI, LO, 'answer', { answer: { type: 'answer', to: 'another offer', ...names } })
      await flush()
      w.deliver(HI, LO, 'ask', {})
      await flush()
      mock.timers.tick(3000) // after an answer, the request says that the peer has lost its side
      await flush()
      assert.equal(w.lo.made.length, made)
      mock.timers.reset()
    }
  })

  it('not when the time of the dial is over, signalling is closed, or the transport does not say why it gave up', async () => {
    for (const [opts, dialOpts, before, error] of [
      [{}, { timeout: 1500 }, () => {}, { code: 'CONNECTION_TIMEOUT' }],
      [{}, {}, (w) => { w.lo.signalingClient.connected = false }, /two different answers/],
      [{ code: null }, {}, () => {}, /two different answers/],
    ]) {
      const { w, dial } = await held(opts, dialOpts)
      before(w)
      mock.timers.tick(2000)
      await flush()
      await assert.rejects(dial, error)
      assert.equal(w.lo.made.length, 1)
      mock.timers.reset()
    }
  })

  it('the new offer has the time that is left: then the dial fails, and nothing stays open', async () => {
    const { w, dial } = await held({}, { timeout: 5000 })
    w.hi.refuse = () => true
    await Promise.all(w.hi.made.map((t) => t.close()))
    mock.timers.tick(2000)
    await flush()
    mock.timers.tick(3000)
    await flush()
    await assert.rejects(dial, /timeout/)
    assert.deepEqual([w.lo.made.length, w.lo.live().length], [2, 0])
  })

  /** Every offer gets two wrong answers, so that each attempt ends 2 s after it began. */
  const never = async (random, dialOpts) => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    const w = world({ drop: (kind, n) => kind === 'answer' && n < 0, random })
    w.hi.refuse = () => true
    const offers = []
    const from = Date.now()
    const answerWrongly = () => { offers.push(Date.now() - from); queueMicrotask(() => { wrong(w); wrong(w) }) }
    w.hi.signalingClient.onOffer(answerWrongly)
    const dial = w.lo.coord.connectToPeer(HI, dialOpts)
    let ended = null
    dial.catch((e) => { ended = { at: Date.now() - from, message: e.message } })
    await flush()
    const run = async (ms) => { for (let i = 0; i < ms / 50; i++) { mock.timers.tick(50); await flush() } }
    return { w, offers, run, ended: () => ended }
  }

  it('from the second new offer on there is a random pause of up to 3 s before it', async () => {
    const values = [0.5, 0.1, 0]
    const { offers, run } = await never(() => values.shift() ?? 0)
    await run(9900)
    assert.deepEqual(offers, [0, 2000, 5500, 7800, 9800])
  })

  it('two tabs that would offer in step do not, with different random values', async () => {
    const a = await never(() => 0.9)
    await a.run(6900)
    mock.timers.reset()
    const b = await never(() => 0.2)
    await b.run(6900)
    assert.deepEqual([a.offers, b.offers], [[0, 2000, 6700], [0, 2000, 4600]])
  })

  it('the pause ends with the timeout of the dial, and soon after signalling closes', async () => {
    const a = await never(() => 0.99, { timeout: 5000 })
    await a.run(6000)
    assert.deepEqual([a.offers, a.ended().at], [[0, 2000], 5000])
    assert.equal(a.ended().message, 'Connection timeout')
    mock.timers.reset()
    const b = await never(() => 0.99)
    await b.run(4500)
    assert.equal(b.ended(), null)
    b.w.lo.signalingClient.connected = false
    await b.run(100)
    assert.ok(b.ended().at <= 4600)
    await b.run(5000)
    assert.deepEqual([b.offers, b.w.lo.live().length], [[0, 2000], 0])
  })

  it('a newer dial with less time does not end the first one, and is closed when both are over', async () => {
    const { w, dial } = await held({}, { timeout: 30_000 })
    w.hi.refuse = () => true
    await Promise.all(w.hi.made.map((t) => t.close()))
    const ended = []
    dial.catch((e) => ended.push(['first', e.code]))
    w.lo.made[0].on('close', () => { w.lo.coord.connectToPeer(HI, { timeout: 500 }).catch((e) => ended.push(['newer', e.code])) })
    mock.timers.tick(2000)
    await flush()
    clearTimeout(w.lo.made[1].timer) // it got an answer that is not for it
    mock.timers.tick(500)
    await flush()
    assert.deepEqual([ended, w.lo.live().length], [[['newer', 'CONNECTION_TIMEOUT']], 1])
    mock.timers.tick(27_499)
    await flush()
    assert.equal(ended.length, 1)
    mock.timers.tick(1)
    await flush()
    assert.deepEqual([ended.at(-1), w.lo.live().length, w.lo.made.length], [['first', 'CONNECTION_TIMEOUT'], 0, 2])
  })

  it('new offers go on as long as one of the calls that share the dial has time', async () => {
    const { w, dial } = await held({}, { timeout: 1500 })
    const longer = w.lo.coord.connectToPeer(HI, { timeout: 30_000 })
    mock.timers.tick(1500)
    await assert.rejects(dial, { code: 'CONNECTION_TIMEOUT' })
    mock.timers.tick(500)
    await flush()
    mock.timers.tick(1000)
    await flush()
    assert.equal((await longer).transport, w.lo.made[1])
    assert.deepEqual([w.lo.live().length, w.lo.connected.length], [1, 1])
  })

  it('a newer dial that began when the first one gave up: both get its connection', async () => {
    const { w, dial } = await held()
    let newer
    w.lo.made[0].on('close', () => { newer = w.lo.coord.connectToPeer(HI) })
    mock.timers.tick(2000)
    await flush()
    mock.timers.tick(1000)
    await flush()
    assert.equal(await dial, await newer)
    assert.deepEqual([w.lo.made.length, w.lo.connected.length, w.lo.live().length], [2, 1, 1])
  })
})

describe('HandshakeCoordinator: a new connection closes by itself (#570)', () => {
  const early = (t) => { t.abort(Object.assign(new Error('closed'), { code: 'WEBRTC_CLOSED_EARLY' })); t.over(false) }
  /** The first `times` connections do not open, and close on `sides` when the answer is there. */
  async function dialled(dialler, sides, { times = 1, code, lostOffer, saysSo = true } = {}, dialOpts = {}) {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    let n = 0
    const w = world({ drop: (kind, nth) => {
      if (kind === 'offer' && nth === lostOffer) return true
      if (kind !== 'answer' || w.sent.at(-1).data.answer.to === 'nobody' || ++n > times) return false
      queueMicrotask(() => {
        w.deliver(HI, LO, 'answer', { answer: { type: 'answer', to: 'nobody' } }) // an answer is there, and nothing opens
        for (const side of sides) {
          const t = w[side].live()[0]
          if (code === null) { t.abort(new Error('closed')); t.over(false) } else early(t)
        }
      })
      return true
    } })
    if (!saysSo) w.hi.signalingClient.sendOfferFailed = undefined
    let result = null
    w[dialler].coord.connectToPeer(dialler === 'lo' ? HI : LO, dialOpts).then((session) => { result = { session } }, (error) => { result = { error } })
    await flush()
    const run = async (ms) => { for (let i = 0; i < ms / 50; i++) { mock.timers.tick(50); await flush() } }
    return { w, run, result: () => result }
  }

  for (const dialler of ['lo', 'hi']) {
    for (const sides of [['lo'], ['lo', 'hi']]) {
      it(`${dialler} dials, ${sides.join(' and ')} notice: the dial connects at the second attempt`, async () => {
        const { w, run, result } = await dialled(dialler, sides)
        await run(1500)
        assert.equal(result()?.session?.transport.state, 'connected')
        assert.deepEqual([w.lo.made.length, w.lo.live().length, w.hi.live().length], [2, 1, 1])
      })
    }

    // The side that offers does it at most twice for a dial. The other side asks once more, so for its dial that is twice as much.
    it(`${dialler} dials, and it happens every time: the dial fails, and nothing stays open`, async () => {
      const { w, run, result } = await dialled(dialler, ['lo', 'hi'], { times: Infinity })
      await run(5000)
      assert.equal(result()?.error?.code, 'WEBRTC_CLOSED_EARLY')
      assert.ok(w.lo.made.length >= 2 && w.lo.made.length <= (dialler === 'lo' ? 2 : 4), `${w.lo.made.length} offers`)
      assert.deepEqual([w.lo.live().length, w.hi.live().length], [0, 0])
    })

    it(`${dialler} dials, and the transport does not say that it was early: one attempt, as before`, async () => {
      const { w, run, result } = await dialled(dialler, ['lo', 'hi'], { code: null })
      await run(1500)
      assert.match(result()?.error?.message, /closed/)
      assert.equal(w.lo.made.length, 1)
    })
  }

  it('hi dials, and only hi notices, but does not say so (an earlier release): lo gives the attempt 3 s, offers again, and the dial connects', async () => {
    const { w, run, result } = await dialled('hi', ['hi'], { saysSo: false })
    await run(2950)
    assert.deepEqual([w.lo.made.length, result()], [1, null])
    await run(1000)
    assert.equal(result()?.session?.transport.state, 'connected')
    assert.deepEqual([w.lo.made.length, w.lo.live().length, w.hi.live().length], [2, 1, 1])
  })

  /** The first `times` connections of hi close before the answer is sent, or just after it; with `both`, those of lo too. */
  async function closedEarly(diallers, { times = 1, both = false, afterAnswer = false } = {}) {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    let n = 0
    const w = world({ drop: (kind) => {
      if (kind !== 'answer' || ++n > times) return false
      queueMicrotask(() => {
        const t = w.hi.live()[0]
        t.abort(Object.assign(new Error('closed'), { code: 'WEBRTC_CLOSED_EARLY' }))
        t.over(false)
        if (both) w.lo.live()[0].over(false)
      })
      return !afterAnswer
    } })
    const results = diallers.map((dialler) => {
      const r = {}
      w[dialler].coord.connectToPeer(dialler === 'lo' ? HI : LO, { timeout: 15_000 }).then((session) => { r.session = session }, (error) => { r.error = error })
      return r
    })
    await flush()
    const run = async (ms) => { for (let i = 0; i < ms / 50; i++) { mock.timers.tick(50); await flush() } }
    return { w, run, results, said: () => w.sent.filter(({ kind }) => kind === 'failed').length }
  }

  for (const diallers of [['lo'], ['hi'], ['lo', 'hi'], ['hi', 'lo'], ['hi', 'hi']]) {
    it(`${diallers.join(' and ')} dial, and hi closes before its answer is sent: lo offers again, and it connects (#662, #664)`, async () => {
      const { w, run, results } = await closedEarly(diallers)
      await run(1000)
      for (const { session } of results) assert.equal(session?.transport.state, 'connected')
      await run(10_000)
      assert.deepEqual([w.lo.made.length, w.lo.live().length, w.hi.live().length], [2, 1, 1])
      mock.timers.reset()
    })

    it(`${diallers.join(' and ')} dial, and it happens every time: the dial fails soon, and nothing stays open`, async () => {
      for (const both of [false, true]) {
        const { w, run, results } = await closedEarly(diallers, { times: Infinity, both })
        await run(5000)
        for (const { error } of results) assert.ok(error)
        const offers = w.lo.made.length
        assert.ok(offers <= 4, `${offers} offers`)
        await run(60_000)
        assert.deepEqual([w.lo.made.length, w.lo.live().length, w.hi.live().length], [offers, 0, 0])
        mock.timers.reset()
      }
    })
  }

  it('hi dials again after two failures: it gets an offer once lo has given up, and lo does not offer without a pause', async () => {
    const { w, run, results } = await closedEarly(['lo'], { times: 2 })
    await run(500)
    let session = null
    w.hi.coord.connectToPeer(LO, { timeout: 15_000 }).then((s) => { session = s }, () => {})
    await run(2000)
    assert.deepEqual([w.lo.made.length, results[0].error, session], [2, undefined, null])
    await run(1500)
    assert.ok(results[0].error)
    assert.equal(session?.transport.state, 'connected')
    assert.deepEqual([w.lo.made.length, w.lo.live().length, w.hi.live().length], [3, 1, 1])

    mock.timers.reset()
    const flood = await closedEarly([], { times: Infinity })
    for (let i = 0; i < 600; i++) { flood.w.hi.signalingClient.requestOffer(LO); await flood.run(50) }
    assert.ok(flood.w.lo.made.length <= 24, `${flood.w.lo.made.length} offers in 30 s`)
  })

  for (const diallers of [['lo'], ['hi'], ['lo', 'hi']]) {
    it(`${diallers.join(' and ')} dial, and hi closes just after its answer was sent: lo offers again at once, and it connects`, async () => {
      const { w, run, results } = await closedEarly(diallers, { afterAnswer: true })
      await run(1000)
      for (const { session } of results) assert.equal(session?.transport.state, 'connected')
      await run(30_000)
      assert.deepEqual([w.lo.made.length, w.lo.live().length, w.hi.live().length], [2, 1, 1])
    })
  }

  it('it happens every time just after the answer: the dial fails soon, and nothing stays open', async () => {
    const { w, run, results } = await closedEarly(['lo'], { times: Infinity, afterAnswer: true })
    await run(4000)
    assert.ok(results[0].error)
    await run(60_000)
    assert.deepEqual([w.lo.made.length, w.lo.live().length, w.hi.live().length], [2, 0, 0])
  })

  it('lo closes on purpose, and the connection of hi ends with it: lo does not offer again', async () => {
    const { w, run, results } = await closedEarly(['lo'], { times: 0 })
    await run(100)
    const ufrag = w.lo.made[0].offeredIceUfrag
    await results[0].session.transport.close()
    w.hi.signalingClient.sendOfferFailed(LO, ufrag)
    await run(10_000)
    assert.equal(w.lo.made.length, 1)
  })

  it('word of an earlier offer, of none, or after the answer changes nothing', async () => {
    const { w, results } = await closedEarly(['lo'])
    const say = (ufrag) => w.hi.signalingClient.sendOfferFailed(LO, ufrag)
    for (let i = 0; i < 3; i++) { say('u1'); say(undefined); say('u9') }
    await flush()
    mock.timers.tick(1000)
    await flush()
    say('u2')
    await flush()
    assert.equal(results[0].session?.transport.state, 'connected')
    assert.equal(w.lo.made.length, 2)
  })

  for (const delay of [2000, 2500, 4000, 6000]) {
    for (const second of ['hi', 'lo']) {
      it(`signalling that takes ${delay} ms, hi dials and ${second} dials 1 s later: one offer, and both connect after three ways`, async () => {
        mock.timers.enable({ apis: ['setTimeout', 'Date'] })
        const w = world({ delay })
        const done = []
        const dial = (who) => w[who].coord.connectToPeer(who === 'lo' ? HI : LO, { timeout: 30_000 }).then(() => done.push(who), (e) => done.push(e))
        const run = async (ms) => { for (let i = 0; i < ms / 50; i++) { mock.timers.tick(50); await flush() } }
        dial('hi')
        await run(1000)
        dial(second)
        await run(3 * delay)
        assert.deepEqual(done.sort(), ['hi', second].sort())
        await run(20_000)
        assert.deepEqual([w.lo.made.length, w.lo.live().length, w.hi.live().length], [1, 1, 1])
      })
    }
  }

  it('requests after the answer replace an attempt once, however many come, and none that has connected', async () => {
    const { w, run } = await dialled('lo', [], { times: Infinity })
    const ask = () => w.hi.signalingClient.requestOffer(LO)
    for (let i = 0; i < 10; i++) { ask(); await run(1000) }
    assert.equal(w.lo.made.length, 2)
    assert.equal(w.lo.live().length, 1)
    mock.timers.reset()

    const next = await dialled('lo', [], { times: 0 })
    assert.equal(next.result()?.session?.transport.state, 'connected')
    next.w.hi.signalingClient.requestOffer(LO)
    await next.run(5000)
    assert.equal(next.w.lo.made.length, 1)
  })

  it('a request that its answer has overtaken: the attempt connects within the 3 s, and stays', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    let answer = null
    const w = world({ drop: (kind) => { if (kind !== 'answer' || answer) return false; answer = w.sent.at(-1).data; return true } })
    const dial = w.lo.coord.connectToPeer(HI)
    await flush()
    w.deliver(HI, LO, 'answer', { answer: { ...answer.answer, to: sdpOf(1) } })
    w.hi.signalingClient.requestOffer(LO)
    await flush()
    const { transport } = await dial
    mock.timers.tick(5000)
    await flush()
    assert.deepEqual([w.lo.made.length, transport.state], [1, 'connected'])
  })

  it('the second attempt has the time that is left of the dial', async () => {
    const { w, run, result } = await dialled('lo', ['lo', 'hi'], { lostOffer: 2 }, { timeout: 1000 })
    await run(950)
    assert.equal(result(), null)
    await run(50)
    assert.equal(result()?.error?.code, 'CONNECTION_TIMEOUT')
    assert.deepEqual([w.lo.made.length, w.lo.live().length], [2, 0])
  })
})

describe('HandshakeCoordinator: the peer went away while its offer was being answered, and is back (#562)', () => {
  const asks = (w) => w.sent.filter((m) => m.kind === 'ask').length
  /** hi answers an offer of an earlier page of lo. The lo that is there now does not know of it. */
  const stuck = async (options) => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 })
    const w = world(options)
    offerTo(w, 'gone')
    await flush()
    const run = async (ms) => { for (let i = 0; i < ms; i += 100) { mock.timers.tick(100); await flush() } }
    return { w, run }
  }
  const outcome = (dial) => { const o = {}; dial.then((session) => { o.session = session }, (error) => { o.error = error }); return o }

  it('hi dials: 5 s after its answer it asks for a new offer, and connects', async () => {
    const { w, run } = await stuck()
    const o = outcome(w.hi.coord.connectToPeer(LO))
    await run(4900)
    assert.equal(asks(w), 0)
    await run(600)
    assert.equal(asks(w), 1)
    assert.equal(o.session?.transport.state, 'connected')
    assert.deepEqual([w.lo.live().length, w.hi.live().length], [1, 1])
    await run(60_000)
    assert.equal(asks(w), 1)
    assert.equal(o.session.transport.state, 'connected')
  })

  it('hi dials when the answer is that old already: it asks at once', async () => {
    const { w, run } = await stuck()
    await run(20_000)
    assert.equal(asks(w), 0, 'not without a dial')
    const o = outcome(w.hi.coord.connectToPeer(LO))
    await run(500)
    assert.equal(o.session?.transport.state, 'connected')
  })

  it('hi was dialling when the offer came: the same', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 })
    const w = world({ drop: (kind, n) => kind === 'ask' && n === 1 })
    const o = outcome(w.hi.coord.connectToPeer(LO))
    await flush()
    offerTo(w, 'gone')
    for (let i = 0; i < 12; i++) { await flush(); mock.timers.tick(500) }
    await flush()
    assert.equal(asks(w), 2)
    assert.equal(o.session?.transport.state, 'connected')
  })

  it('nobody is there: it asks again after 10 s, once for all dials, and not after they are over', async () => {
    const { w, run } = await stuck({ drop: (kind) => kind === 'ask' })
    const dials = [outcome(w.hi.coord.connectToPeer(LO, { timeout: 16_000 })), outcome(w.hi.coord.connectToPeer(LO, { timeout: 16_000 }))]
    await run(14_900)
    assert.equal(asks(w), 1)
    await run(1100)
    assert.equal(asks(w), 2)
    for (const o of dials) assert.equal(o.error?.code, 'CONNECTION_TIMEOUT')
    await run(60_000)
    assert.equal(asks(w), 2)
  })

  for (const [iceState, iceConnectedMs, after] of [['connected', undefined, 5000], ['connected', 50, 5000], ['completed', 1200, 7200], ['connected', 4000, 10_000], ['disconnected', 4000, 5000]]) {
    it(`ICE is ${iceState} after ${iceConnectedMs} ms: it asks after ${after} ms`, async () => {
      const { w, run } = await stuck()
      w.hi.made[0].getStats = () => ({ iceState, iceConnectedMs })
      const o = outcome(w.hi.coord.connectToPeer(LO))
      await run(after - 100)
      assert.equal(asks(w), 0)
      await run(600)
      assert.equal(asks(w), 1)
      assert.equal(o.session?.transport.state, 'connected')
    })
  }

  it('without requestOffer(), or when it cannot send, the dial ends at its timeout as before', async () => {
    for (const requestOffer of [undefined, () => { throw new Error('SignalingClient not connected') }]) {
      const { w, run } = await stuck()
      w.hi.signalingClient.requestOffer = requestOffer
      const o = outcome(w.hi.coord.connectToPeer(LO, { timeout: 8000 }))
      await run(8000)
      assert.equal(o.error?.code, 'CONNECTION_TIMEOUT')
      mock.timers.reset()
    }
  })
})

describe('HandshakeCoordinator: the server says that the peer was away and has registered again (#691)', () => {
  const count = (w, kind) => w.sent.filter((m) => m.kind === kind).length
  const outcome = (dial) => { const o = {}; dial.then((session) => { o.session = session }, (error) => { o.error = error }); return o }
  const run = async (ms) => { for (let i = 0; i < ms; i += 100) { mock.timers.tick(100); await flush() } }
  const start = (options) => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 })
    return world(options)
  }
  const isUp = (w, o) => {
    assert.equal(o.session?.transport.state, 'connected')
    assert.deepEqual([w.lo.live().length, w.hi.live().length], [1, 1])
  }

  it('lo offers, hi is reloaded before it answers: the dial, and one that joins it later, get a fresh offer and connect', async () => {
    const w = start({ drop: (kind, n) => kind === 'offer' && n === 1 })
    const first = outcome(w.lo.coord.connectToPeer(HI))
    await run(300)
    w.say(LO, 'absent')
    await run(300)
    assert.equal(count(w, 'offer'), 1, 'nothing goes out while nobody is there')
    w.say(LO, 'registered')
    const second = outcome(w.lo.coord.connectToPeer(HI))
    await run(100)
    assert.equal(count(w, 'offer'), 1)
    await run(200)
    assert.equal(count(w, 'offer'), 2)
    isUp(w, first)
    assert.equal(second.session, first.session)
    await run(60_000)
    assert.equal(count(w, 'offer'), 2)
    isUp(w, first)
  })

  it('lo dials a pod that is not there yet: it connects when that pod comes', async () => {
    const w = start({ drop: (kind, n) => kind === 'offer' && n === 1 })
    const o = outcome(w.lo.coord.connectToPeer(HI))
    await flush()
    w.say(LO, 'absent') // the message could not be delivered
    await run(10_000)
    w.say(LO, 'registered')
    await run(300)
    isUp(w, o)
  })

  it('hi has answered and is reloaded: the attempt has 3 s from the answer, then lo offers again', async () => {
    const w = start({ names: true })
    w.hi.refuse = () => true
    const o = outcome(w.lo.coord.connectToPeer(HI))
    await flush()
    // The page before the reload answers, and is gone before anything opens.
    w.deliver(HI, LO, 'answer', { answer: { type: 'answer', to: w.sent[0].data.offer.sdp, answers: w.lo.made[0].offeredIceUfrag, closed: () => true } })
    await run(100)
    w.hi.refuse = () => false
    w.say(LO, 'absent')
    w.say(LO, 'registered')
    await run(2700)
    assert.equal(count(w, 'offer'), 1)
    await run(400)
    assert.equal(count(w, 'offer'), 2)
    isUp(w, o)
  })

  it('hi has answered and lost only its signalling: the attempt connects, and stays', async () => {
    const w = start({ names: true })
    w.hi.refuse = () => true
    const o = outcome(w.lo.coord.connectToPeer(HI))
    await flush()
    let hold = true
    const answer = { type: 'answer', to: w.sent[0].data.offer.sdp, answers: w.lo.made[0].offeredIceUfrag, closed: () => hold }
    w.deliver(HI, LO, 'answer', { answer })
    await run(100)
    w.say(LO, 'absent')
    w.say(LO, 'registered')
    await run(1000)
    // The same connection comes up late: ICE and DTLS took long.
    hold = false
    clearTimeout(w.lo.made[0].timer)
    w.lo.made[0].used = undefined
    w.deliver(HI, LO, 'answer', { answer })
    await flush()
    assert.equal(o.session?.transport, w.lo.made[0])
    await run(60_000)
    assert.equal(count(w, 'offer'), 1)
    assert.equal(w.lo.made[0].state, 'connected')
  })

  it('an offer that only crossed the registration is not repeated, nor anything for a connection that is up', async () => {
    const w = start()
    w.hi.refuse = () => true // it asks a person
    const o = outcome(w.lo.coord.connectToPeer(HI, { timeout: 5000 }))
    await flush()
    w.say(LO, 'registered')
    await run(5000)
    assert.equal(count(w, 'offer'), 1)
    assert.equal(o.error?.code, 'CONNECTION_TIMEOUT')
    w.hi.refuse = () => false
    const next = outcome(w.lo.coord.connectToPeer(HI))
    await flush()
    isUp(w, next)
    for (const me of [LO, HI]) { w.say(me, 'absent'); w.say(me, 'registered') }
    await run(10_000)
    assert.equal(count(w, 'offer'), 2)
    assert.equal(count(w, 'ask'), 0)
    isUp(w, next)
  })

  it('a page that is reloaded again and again gets an offer each time, and the dial still ends on time', async () => {
    const w = start({ drop: (kind) => kind === 'offer' })
    const o = outcome(w.lo.coord.connectToPeer(HI, { timeout: 5000 }))
    await flush()
    for (let i = 0; i < 4; i++) {
      w.say(LO, 'absent')
      w.say(LO, 'registered')
      await run(1000)
    }
    await run(300) // the last one comes 2 s after the one before it
    assert.equal(count(w, 'offer'), 5)
    assert.equal(w.lo.live().length, 1)
    await run(1000)
    assert.equal(o.error?.code, 'CONNECTION_TIMEOUT')
    assert.equal(w.lo.live().length, 0)
    w.say(LO, 'absent')
    w.say(LO, 'registered')
    await run(5000)
    assert.equal(count(w, 'offer'), 5)
  })

  for (const [name, dial, other, kind] of [['lo offers', 'lo', HI, 'offer'], ['hi asks for an offer', 'hi', LO, 'ask']]) {
    it(`${name}, and the peer registers again five times a second: after two repeats there are pauses`, async () => {
      const w = start({ drop: () => true })
      const me = dial === 'lo' ? LO : HI
      const o = outcome(w[dial].coord.connectToPeer(other, { timeout: 20_000 }))
      await flush()
      const at = []
      for (let i = 0; i < 100; i++) {
        const before = count(w, kind)
        w.say(me, 'absent')
        w.say(me, 'registered')
        await run(200)
        if (count(w, kind) > before) at.push(i)
      }
      assert.ok(at.length >= 5 && at.length <= 7, `${at.length} repeats`)
      assert.ok(at[1] <= 3, 'the first two are quick')
      await run(1000)
      assert.equal(o.error?.code, 'CONNECTION_TIMEOUT')
      assert.equal(w[dial].live().length, 0)
    })
  }

  it('hi has answered, and lo loses its own signalling: the attempt goes on, and connects', async () => {
    const w = start({ names: true })
    w.hi.refuse = () => true
    const o = outcome(w.lo.coord.connectToPeer(HI))
    await flush()
    let hold = true
    const answer = { type: 'answer', to: w.sent[0].data.offer.sdp, answers: w.lo.made[0].offeredIceUfrag, closed: () => hold }
    w.deliver(HI, LO, 'answer', { answer })
    await run(100)
    w.say(LO, 'absent')
    w.say(LO, 'registered')
    w.lo.signalingClient.connected = false
    await run(6000)
    assert.equal(o.error, undefined)
    assert.equal(w.lo.made[0].state, 'connecting')
    hold = false
    clearTimeout(w.lo.made[0].timer)
    w.lo.made[0].used = undefined
    w.deliver(HI, LO, 'answer', { answer })
    await flush()
    assert.equal(o.session?.transport, w.lo.made[0])
    assert.equal(count(w, 'offer'), 1)
  })

  it('a direct endpoint does not need the server: its attempt goes on', async () => {
    const w = start({ drop: (kind) => kind === 'offer' })
    outcome(w.lo.coord.connectToPeer(HI))
    await flush()
    w.lo.made[0].type = 'websocket'
    w.say(LO, 'absent')
    w.say(LO, 'registered')
    await run(5000)
    assert.equal(w.lo.made.length, 1)
    assert.equal(w.lo.made[0].state, 'connecting')
  })

  it('hi dials, and lo is reloaded before it has offered: hi asks the new page once, for all its dials', async () => {
    let away = true
    const w = start({ drop: (kind) => kind === 'ask' && away })
    const dials = [outcome(w.hi.coord.connectToPeer(LO)), outcome(w.hi.coord.connectToPeer(LO))]
    await run(300)
    const before = count(w, 'ask')
    away = false
    w.say(HI, 'absent')
    w.say(HI, 'registered')
    await run(300)
    assert.equal(count(w, 'ask'), before + 1)
    for (const o of dials) isUp(w, o)
  })

  it('hi is answering the offer of the page before the reload: it asks at once and not after 5 s', async () => {
    const w = start()
    offerTo(w, 'gone')
    await flush()
    const o = outcome(w.hi.coord.connectToPeer(LO))
    await run(500)
    assert.equal(count(w, 'ask'), 0)
    w.say(HI, 'absent')
    w.say(HI, 'registered')
    await run(300)
    assert.equal(count(w, 'ask'), 1)
    isUp(w, o)
    await run(20_000)
    assert.equal(count(w, 'ask'), 1)
  })

  it('a new page that offers by itself is not asked, and without a dial nobody is', async () => {
    const w = start()
    offerTo(w, 'gone')
    await flush()
    w.say(HI, 'absent')
    w.say(HI, 'registered')
    await run(1000)
    assert.equal(count(w, 'ask'), 0)
    const o = outcome(w.hi.coord.connectToPeer(LO))
    await flush()
    w.say(HI, 'absent')
    w.say(HI, 'registered')
    const theirs = outcome(w.lo.coord.connectToPeer(HI))
    await run(300)
    assert.equal(count(w, 'ask'), 0)
    isUp(w, o)
    isUp(w, theirs)
  })
})

describe('HandshakeCoordinator: a connected peer was away and is back (#562)', () => {
  const count = (w, kind) => w.sent.filter((m) => m.kind === kind).length
  const outcome = (dial) => { const o = {}; dial.then((session) => { o.session = session }, (error) => { o.error = error }); return o }
  const run = async (ms) => { for (let i = 0; i < ms; i += 100) { mock.timers.tick(100); await flush() } }
  const other = { lo: HI, hi: LO }
  const id = { lo: LO, hi: HI }
  const back = (w, me) => { w.say(id[me], 'absent'); w.say(id[me], 'registered') }
  /** Both are connected. With `reload`, the page of the peer of `stays` is replaced by one that knows nothing, without a close. */
  const connected = async (stays, { reload = true, ...options } = {}) => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 })
    const w = world(options)
    const first = await w[stays].coord.connectToPeer(other[stays])
    const peer = stays === 'lo' ? 'hi' : 'lo'
    if (reload) w[peer] = w.reload(id[peer])
    return { w, first, peer }
  }

  for (const stays of ['lo', 'hi']) {
    it(`${stays} dials the new page: it gets a new connection at once, and the old one is not closed`, async () => {
      const { w, first } = await connected(stays)
      assert.equal(await w[stays].coord.connectToPeer(other[stays]), first, 'not before the server says so')
      back(w, stays)
      const dials = [outcome(w[stays].coord.connectToPeer(other[stays])), outcome(w[stays].coord.connectToPeer(other[stays]))]
      await run(300)
      const { session } = dials[0]
      assert.notEqual(session?.transport, first.transport)
      assert.equal(session.transport.state, 'connected')
      assert.equal(session.previous, first.transport)
      assert.equal(first.transport.state, 'connected')
      assert.equal(dials[1].session, session)
      assert.equal(w[stays].connected.length, 2, 'announced, so that the application can check who it is')
      await first.transport.close()
      assert.equal(await w[stays].coord.connectToPeer(other[stays]), session)
    })

    it(`the new page dials ${stays}: it connects at once, and the old connection of ${stays} is not closed`, async () => {
      const { w, first, peer } = await connected(stays)
      back(w, stays)
      const o = outcome(w[peer].coord.connectToPeer(id[stays]))
      await run(300)
      assert.equal(o.session?.transport.state, 'connected')
      assert.equal(first.transport.state, 'connected')
      const now = await w[stays].coord.connectToPeer(other[stays])
      assert.notEqual(now.transport, first.transport)
      assert.equal(now.transport.state, 'connected')
    })

    it(`${stays} dials, and the peer has only lost its signalling: 3 s once, then the connection that was there`, async () => {
      const { w, first, peer } = await connected(stays, { reload: false })
      const seen = () => [w.lo.accepted.length + w.hi.accepted.length, w[peer].connected.length]
      const before = seen()
      back(w, stays)
      const o = outcome(w[stays].coord.connectToPeer(other[stays]))
      await run(2900)
      assert.equal(o.session, undefined)
      await run(200)
      assert.equal(o.session, first)
      assert.equal(first.transport.state, 'connected')
      assert.deepEqual(seen(), before, 'the peer is not asked again')
      const next = outcome(w[stays].coord.connectToPeer(other[stays]))
      await flush()
      assert.equal(next.session, first, 'no second wait')
      await run(60_000)
      const later = outcome(w[stays].coord.connectToPeer(other[stays]))
      await flush()
      assert.equal(later.session, first)
      assert.equal(first.transport.state, 'connected')
    })

    it(`the same when both sides hear it, as after a restart of the server, and both dial (${stays} first)`, async () => {
      const { w, first, peer } = await connected(stays, { reload: false })
      back(w, 'lo'); back(w, 'hi')
      const dials = [outcome(w[stays].coord.connectToPeer(other[stays])), outcome(w[peer].coord.connectToPeer(id[stays]))]
      await run(3200)
      assert.equal(dials[0].session, first)
      assert.equal(dials[1].session?.transport, w[peer].made[0])
      assert.deepEqual([w.lo.connected.length, w.hi.connected.length], [1, 1])
    })

    it(`${stays} dials with less time than the look takes, or without signalling: the connection that was there`, async () => {
      const { w, first } = await connected(stays, { drop: (kind, n) => n > 1 })
      back(w, stays)
      const o = outcome(w[stays].coord.connectToPeer(other[stays], { timeout: 1000 }))
      await run(1100)
      assert.equal(o.session, first)
    })
  }

  it('offers under the id of a connected pod that did not leave change nothing, however many come', async () => {
    const { w, first } = await connected('hi', { reload: false })
    for (let i = 0; i < 20; i++) offerTo(w, `stranger${i}`)
    await run(5000)
    assert.equal(first.transport.state, 'connected')
    assert.equal(w.hi.made.length, 1)
    assert.equal(await w.hi.coord.connectToPeer(LO), first)
  })

  it('nor do they end the connection of a pod that left and came back', async () => {
    const { w, first } = await connected('hi', { reload: false })
    back(w, 'hi')
    for (let i = 0; i < 20; i++) { offerTo(w, `stranger${i}`); await run(300) }
    assert.equal(first.transport.state, 'connected')
    await run(60_000)
    assert.equal(first.transport.state, 'connected')
    assert.equal(w.hi.connected.length, 1)
    const o = outcome(w.hi.coord.connectToPeer(LO))
    await run(3100)
    assert.equal(o.session, first)
    assert.equal(w.hi.live().length, 1)
  })

  it('the application refuses the new page: the dial gets the connection that was there', async () => {
    const { w, first } = await connected('lo')
    w.hi.refuse = () => true
    back(w, 'lo')
    const o = outcome(w.lo.coord.connectToPeer(HI))
    await run(3200)
    assert.equal(o.session, first)
  })

  it('the old connection ends while the dial looks, and its offer was lost: the dial offers again at once, and connects', async () => {
    const { w, first } = await connected('lo', { drop: (kind, n) => kind === 'offer' && n === 2 })
    back(w, 'lo')
    const o = outcome(w.lo.coord.connectToPeer(HI))
    await run(500)
    await first.transport.gone()
    await run(300)
    assert.notEqual(o.session?.transport, first.transport)
    assert.equal(o.session?.transport.state, 'connected')
  })

  it('a peer that comes back a second time is looked at again', async () => {
    const { w, first } = await connected('lo', { reload: false })
    back(w, 'lo')
    const o = outcome(w.lo.coord.connectToPeer(HI))
    await run(3200)
    assert.equal(o.session, first)
    w.hi = w.reload(HI)
    back(w, 'lo')
    const next = outcome(w.lo.coord.connectToPeer(HI))
    await run(600)
    assert.notEqual(next.session?.transport, first.transport)
    assert.equal(next.session?.transport.state, 'connected')
  })

  // The peer had the connection too, so it ignored the offer (or the request), and closes the connection later.
  for (const looks of ['lo', 'hi']) {
    for (const wait of [500, 2000, 3500, 10_000, 25_000]) {
      for (const redials of ['lo', 'hi']) {
        it(`${looks} looks, the connection closes after ${wait} ms, and ${redials} dials again: it connects at once`, async () => {
          const { w, first, peer } = await connected(looks, { reload: false, names: true })
          back(w, looks)
          const look = outcome(w[looks].coord.connectToPeer(other[looks]))
          await run(wait)
          w[peer].connected[0].close()
          first.transport.gone()
          await run(100)
          const o = outcome(w[redials].coord.connectToPeer(other[redials]))
          await run(600)
          assert.equal(o.session?.transport.state, 'connected')
          assert.ok(look.session)
          await run(40_000)
          assert.deepEqual([w.lo.live().length, w.hi.live().length], [1, 1])
          const now = w[looks].coord.connectToPeer(other[looks])
          assert.equal((await now).transport.state, 'connected')
        })
      }
    }
  }

  // The peer closes the connection and dials while this side still looks, and its close arrives after the look, or never (#762).
  for (const closeAfter of [3000, 5000, 20_000, Infinity]) {
    for (const redialAt of [500, 1500, 2900]) {
      it(`lo looks, hi closes and dials after ${redialAt} ms, and its close takes ${closeAfter} ms: it connects once the look is over`, async () => {
        const { w, first } = await connected('lo', { reload: false, names: true })
        back(w, 'lo')
        const look = outcome(w.lo.coord.connectToPeer(HI))
        await run(redialAt)
        w.hi.connected[0].close()
        const o = outcome(w.hi.coord.connectToPeer(LO))
        await run(3500 - redialAt)
        assert.equal(look.session, first, 'the dial that looks is not held up')
        assert.equal(o.session?.transport.state, 'connected')
        if (closeAfter !== Infinity) { await run(redialAt + closeAfter - 3500); await first.transport.gone() }
        await run(40_000)
        assert.equal(o.session.transport.state, 'connected')
        assert.equal(w.hi.live().length, 1)
        assert.deepEqual(w.lo.live().filter((t) => t !== first.transport).length, 1)
        assert.equal((await w.lo.coord.connectToPeer(HI)).transport, w.lo.connected.at(-1))
        assert.equal(w.lo.accepted.length, 1, 'announced once')
      })
    }
  }

  it('hi asks while lo looks, and a new connection comes of the look: nothing more is offered', async () => {
    const { w } = await connected('lo', { names: true })
    back(w, 'lo')
    const o = outcome(w.lo.coord.connectToPeer(HI))
    w.deliver(HI, LO, 'ask', {}) // it has crossed the offer
    await run(20_000)
    assert.equal(o.session?.transport.state, 'connected')
    assert.equal(count(w, 'offer'), 2)
    assert.equal(w.lo.accepted.length, 0)
  })

  it('hi asks while lo looks, and lo has lost its signalling by the end of the look: nothing is announced', async () => {
    const { w, first } = await connected('lo', { reload: false, names: true })
    back(w, 'lo')
    const o = outcome(w.lo.coord.connectToPeer(HI))
    await run(500)
    w.hi.connected[0].close()
    outcome(w.hi.coord.connectToPeer(LO))
    await run(500)
    w.lo.signalingClient.connected = false
    await run(5000)
    assert.equal(o.session, first)
    assert.equal(w.lo.accepted.length, 0)
  })

  it('the peer has lost the connection, and this side has not noticed: a request of the peer gets an offer', async () => {
    const { w, first } = await connected('lo', { reload: false, names: true })
    back(w, 'lo')
    const look = outcome(w.lo.coord.connectToPeer(HI))
    await run(3500)
    assert.equal(look.session, first)
    w.hi.connected[0].close()
    const o = outcome(w.hi.coord.connectToPeer(LO))
    await run(600)
    assert.equal(o.session?.transport.state, 'connected')
  })

  it('somebody answers, and no connection opens: the dial returns the one that is there after 10 s, and the next ones at once', async () => {
    const { w, first } = await connected('hi', { reload: false })
    back(w, 'hi')
    offerTo(w, 'stranger')
    const o = outcome(w.hi.coord.connectToPeer(LO))
    await run(9000)
    assert.equal(o.session, undefined)
    await run(1500)
    assert.equal(o.session, first)
    const next = outcome(w.hi.coord.connectToPeer(LO))
    await flush()
    assert.equal(next.session, first)
  })

  for (const stays of ['lo', 'hi']) {
    it(`the peer is back again and again, and ${stays} closes nothing: the two oldest and the newest connection stay`, async () => {
      const { w, first, peer } = await connected(stays)
      const all = [first.transport]
      for (let i = 0; i < 6; i += 1) {
        if (i > 0) w[peer] = w.reload(id[peer])
        back(w, stays)
        const o = outcome(w[stays].coord.connectToPeer(other[stays]))
        await run(300)
        assert.equal(o.session?.transport.state, 'connected')
        assert.equal(o.session.previous, all[Math.min(i, 1)])
        all.push(o.session.transport)
      }
      assert.deepEqual(all.map((t) => t.state === 'connected'), [true, true, false, false, false, false, true])
      assert.equal(w[stays].live().length, 3)
      await all[0].close()
      await all[1].close()
      w[peer] = w.reload(id[peer])
      back(w, stays)
      const o = outcome(w[stays].coord.connectToPeer(other[stays]))
      await run(300)
      assert.equal(o.session.previous, all[6], 'those that are closed do not count')
      assert.equal(w[stays].live().length, 2)
    })
  }

  it('an offer names the connection that is still open, and only then', async () => {
    const { w } = await connected('lo')
    back(w, 'lo')
    outcome(w.lo.coord.connectToPeer(HI))
    await run(300)
    const offers = w.sent.filter((m) => m.kind === 'offer').map((m) => m.data.offer.keeps)
    assert.deepEqual(offers, [undefined, 'u1'])
    assert.equal(count(w, 'ask'), 0)
  })
})

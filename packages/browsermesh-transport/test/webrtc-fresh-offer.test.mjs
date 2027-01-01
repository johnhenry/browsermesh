// Run with: node --import ./test/_setup-globals.mjs --test test/webrtc-fresh-offer.test.mjs
//
// A fresh offer that comes for a connection that is open. Anybody who can write to the signalling may have made it, so the open
// connection goes on until the new one has proven the identity of the peer or, without an identity, until the open one is dead.
//
// No real RTCPeerConnection: `PC` below pairs two of them when each has the description of the other.
import { afterEach, describe, it, mock } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { PodIdentity } from '@johnhenry/browsermesh-primitives'

const pcs = []
const soon = (run) => setImmediate(run)

class Channel {
  readyState = 'connecting'
  constructor(pc, label) { Object.assign(this, { pc, label }) }
  get other() { return this.pc.partner?.channels.find((c) => c.label === this.label) }
  send(data) {
    if (this.readyState !== 'open') throw new Error('not open')
    soon(() => { if (this.other?.readyState === 'open') this.other.onmessage?.({ data }) })
  }
  close() {
    if (this.readyState === 'closed') return
    this.readyState = 'closed'
    const { other } = this
    if (other && !this.pc.silent) soon(() => { if (other.readyState !== 'closed') { other.readyState = 'closed'; other.onclose?.() } })
  }
}

class PC {
  connectionState = 'new'
  signalingState = 'stable'
  localDescription = null
  remoteDescription = null
  channels = []
  candidates = []
  constructor() {
    this.id = pcs.push(this)
    this.cert = new Uint8Array(40).fill(this.id)
  }
  createDataChannel(label) { const c = new Channel(this, label); this.channels.push(c); return c }
  #describe(type) {
    const fingerprint = createHash('sha256').update(this.cert).digest('hex').toUpperCase().match(/../g).join(':')
    return { type, sdp: `v=0\r\no=- ${1000 + this.id} 1 IN IP4 0.0.0.0\r\na=ice-ufrag:u${this.id}\r\na=fingerprint:sha-256 ${fingerprint}\r\n` }
  }
  async createOffer() { return this.#describe('offer') }
  async createAnswer() { return this.#describe('answer') }
  async setLocalDescription(d) {
    this.localDescription = d
    this.signalingState = d.type === 'offer' ? 'have-local-offer' : 'stable'
    soon(() => this.onicecandidate?.({ candidate: { candidate: `candidate:1 ufrag u${this.id}`, sdpMid: '0' } }))
  }
  async setRemoteDescription(d) {
    this.remoteDescription = d
    this.signalingState = d.type === 'offer' ? 'have-remote-offer' : 'stable'
    if (d.type === 'answer') this.#pair()
  }
  async addIceCandidate(c) { this.candidates.push(c.candidate) }
  #pair() {
    const of = (d) => /ufrag:u(\d+)/.exec(d?.sdp ?? '')?.[1]
    const other = pcs[of(this.remoteDescription) - 1]
    if (!other || Number(of(other.remoteDescription)) !== this.id || other.connectionState !== 'new') return
    this.partner = other
    other.partner = this
    soon(() => {
      for (const { label } of this.channels) other.ondatachannel?.({ channel: other.createDataChannel(label) })
      for (const pc of [this, other]) pc.become('connected')
      for (const c of [...this.channels, ...other.channels]) c.readyState = 'open'
      for (const c of [...this.channels, ...other.channels]) c.onopen?.()
    })
  }
  become(state) { if (this.connectionState === 'closed') return; this.connectionState = state; this.onconnectionstatechange?.() }
  close() { for (const c of this.channels) c.close(); this.connectionState = 'closed' }
  async getStats() { return new Map() }
}
globalThis.RTCPeerConnection = PC

const { WebRTCMeshManager, WebRTCPeerConnection } = await import('../src/webrtc.mjs')
const { MAX_OFFERS, isUsed, markUsed, usedOffers } = await import('../src/internal/used-offers.mjs')

afterEach(() => mock.timers.reset())

const turns = async (n = 60) => { for (let i = 0; i < n; i += 1) await new Promise((r) => setImmediate(r)) }
const until = async (check, what) => {
  for (const end = performance.now() + 10_000; performance.now() < end;) { if (check()) return; await new Promise((r) => setImmediate(r)) }
  assert.fail(`never: ${what ?? check}`)
}
const plain = ({ type, sdp }) => ({ type, sdp }) // what a release before signed descriptions sends

/**
 * Two connected pods. `modes`:
 * - `signed`: this release, with an identity
 * - `older`: the peer never signed a description, and proves its identity on the connection
 * - `unproven`: the peer cannot prove anything, and is accepted (`requirePeerBinding: false`)
 * - `off`: no identity on either side
 */
async function connected(mode, { ids, ...opts } = {}) {
  const [ida, idb] = ids ?? [await PodIdentity.generate(), await PodIdentity.generate()]
  const via = mode === 'signed' ? (d) => d : plain
  const make = (me, other, withIdentity) => new WebRTCPeerConnection({
    localPodId: me.podId, remotePodId: other.podId, iceServers: [{ urls: 'stun:none' }],
    ...(withIdentity ? { identity: me, requirePeerBinding: mode !== 'unproven' } : {}), ...opts,
  })
  const makeA = () => watch(make(ida, idb, mode === 'signed' || mode === 'older'))
  const a = makeA()
  const b = watch(make(idb, ida, mode !== 'off'))
  a.onIceCandidate((c) => { try { b.addIceCandidate(c) } catch { /* no offer yet */ } })
  const link = async (from) => {
    const offer = via(await from.createOffer())
    const answer = await b.handleOffer(offer)
    await from.handleAnswer(via(answer))
    return offer
  }
  const offer = await link(a)
  await until(() => a.isOpen && b.isOpen, 'connected')
  await turns()
  return { a, b, ida, idb, makeA, link, via, offer }
}

function watch(conn) {
  conn.got = []
  conn.states = []
  conn.closes = 0
  conn.errors = []
  // A connection without an identity hands on the proof of the peer as a message. When it comes depends on how long signing takes.
  conn.onMessage((m) => { if (m?.type !== 'mesh:bind') conn.got.push(m) })
  conn.onStateChange((s) => conn.states.push(s))
  conn.onClose(() => { conn.closes += 1 })
  conn.onError((e) => conn.errors.push(e.message))
  return conn
}

/** Both ways, on the connection of `a` and `b`. */
async function carries(a, b, what = 'still') {
  a.got.length = b.got.length = 0
  a.send({ [what]: 'to b' })
  b.send({ [what]: 'to a' })
  await turns()
  assert.deepEqual([a.got, b.got], [[{ [what]: 'to a' }], [{ [what]: 'to b' }]])
}

/** An offer of somebody who is not the peer, with what is needed to go on connecting. */
async function stranger() {
  const pc = new PC()
  const channel = pc.createDataChannel('mesh')
  const offer = await pc.createOffer()
  await pc.setLocalDescription(offer)
  return { pc, channel, offer: plain(offer), take: (answer) => pc.setRemoteDescription(plain(answer)) }
}

const MODES = ['older', 'unproven', 'off']

describe('a fresh offer that the peer did not make, for an open connection', () => {
  for (const mode of MODES) {
    it(`${mode}: an offer that nobody goes on with does not end it`, async () => {
      const { a, b } = await connected(mode)
      const before = [...b.states]
      await b.handleOffer((await stranger()).offer)
      assert.deepEqual([b.isOpen, a.isOpen], [true, true])
      await carries(a, b)
      assert.deepEqual([b.states, b.closes, a.closes], [before, 0, 0])
      a.close(); b.close()
    })

    it(`${mode}: nor does one whose maker connects, and nothing of it is delivered`, async () => {
      const { a, b } = await connected(mode, { bindingTimeoutMs: 1000 })
      const x = await stranger()
      await x.take(await b.handleOffer(x.offer))
      await until(() => x.channel.readyState === 'open', 'the stranger is connected')
      x.channel.send('{"from":"a stranger"}')
      await turns()
      await carries(a, b)
      if (mode === 'older') assert.notEqual(await b.replacing, true) // given up when no proof has come
      await carries(a, b, 'later')
      assert.deepEqual([a.closes, b.closes], [0, 0])
      if (mode === 'older') assert.equal(b.bound, true)
      a.close(); b.close()
    })
  }

  it('signed: an old offer of the peer that somebody sends again does not end it', async () => {
    const first = await connected('signed')
    const old = first.offer // the signature on it is good for ever
    first.a.close()
    await until(() => first.b.state === 'closed', 'closed')
    const { a, b } = await connected('signed', { ids: [first.ida, first.idb] })
    await assert.rejects(b.handleOffer(old), { ignored: true }) // it has come before
    await carries(a, b)
    // One that this pod has never seen is answered, beside the open connection.
    const unseen = watch(new WebRTCPeerConnection({ localPodId: first.ida.podId, remotePodId: first.idb.podId, iceServers: [], identity: first.ida }))
    assert.equal((await b.handleOffer(await unseen.createOffer())).type, 'answer')
    await carries(a, b)
    a.close(); unseen.close(); b.close()
  })

  for (const mode of ['older', 'off']) {
    it(`${mode}: many offers one after the other, each of which connects, do not add up`, async () => {
      // With this, a connection that is closed stays for 3 s, as in a browser, until the peer has let go. These do not.
      PC.prototype.addEventListener = () => {}
      try {
        const { a, b } = await connected(mode)
        const open = pcs.at(-1)
        const mine = []
        for (let i = 0; i < 30; i += 1) {
          const x = await stranger()
          const answer = await b.handleOffer(x.offer)
          mine.push(pcs.at(-1))
          await x.take(answer)
          await until(() => x.channel.readyState === 'open', 'the stranger is connected')
          if (i % 3 === 0) x.channel.send('{"type":"mesh:bind"}') // a false proof ends it, with an identity
          if (i % 3 === 0) await turns(5)
          assert.ok(mine.filter((pc) => pc.connectionState !== 'closed').length <= 1, `after ${i + 1} offers`)
        }
        assert.equal(open.connectionState, 'connected')
        await carries(a, b)
        a.close(); b.close()
        assert.equal(mine.every((pc) => pc.connectionState === 'closed'), true)
      } finally { delete PC.prototype.addEventListener }
    })
  }

  it('while this side makes an offer of its own, the open connection is in use again after it', async () => {
    const { a, b } = await connected('older', { bindingTimeoutMs: 1000 })
    await b.createOffer()
    const x = await stranger()
    await x.take(await b.handleOffer(x.offer))
    assert.notEqual(await b.replacing, true)
    await until(() => b.isOpen, 'in use again')
    await carries(a, b)
    a.close(); b.close()
  })
})

describe('a peer that starts over, on a connection that is open here', () => {
  for (const mode of ['signed', ...MODES]) {
    it(`${mode}: is connected again when the connection before it closes, and no close is reported`, async () => {
      const { a, b, makeA, via } = await connected(mode)
      const again = makeA()
      const answer = await b.handleOffer(via(await again.createOffer()))
      a.close()
      await again.handleAnswer(via(answer))
      await until(() => again.isOpen && b.isOpen, 'connected again')
      await turns()
      await carries(again, b)
      assert.equal(b.closes, 0)
      assert.deepEqual(b.states, ['connecting', 'connected', 'connecting', 'connected'])
      assert.deepEqual(b.errors, [])
      again.close(); b.close()
    })

    it(`${mode}: the same if the connection before it closes while the offer is answered`, async () => {
      for (const wait of [0, 1, 2, 3, 5]) {
        const { a, b, makeA, via } = await connected(mode)
        const again = makeA()
        const offer = via(await again.createOffer())
        const answering = b.handleOffer(offer)
        await until(() => b.replacing, 'the signature is checked') // a close before that is one, as without any offer
        await turns(wait)
        a.close()
        await turns(wait)
        await again.handleAnswer(via(await answering))
        await until(() => again.isOpen && b.isOpen, `connected again, ${wait}`)
        await turns()
        await carries(again, b)
        assert.equal(b.closes, 0)
        again.close(); b.close()
      }
    })
  }

  for (const mode of ['signed', 'older']) {
    it(`${mode}: takes over at once when it has proven its identity, though the one before looks alive`, async () => {
      const { a, b, makeA, link } = await connected(mode)
      const [oldPc] = pcs.slice(-2)
      oldPc.silent = true
      const again = makeA()
      const replaced = []
      b.onReplaced(() => replaced.push([b.got.length, b.isOpen]))
      const linking = link(again)
      again.onStateChange((s) => { if (s === 'connected') again.send({ first: 1 }) })
      await linking
      const done = b.replacing
      assert.ok(done instanceof Promise)
      b.send({ to: 'the one before' })
      assert.equal(await done, true)
      await until(() => again.isOpen, 'connected again')
      await turns()
      assert.deepEqual(b.got, [{ first: 1 }])
      assert.deepEqual(replaced, [[0, false]], 'told before anything of it is delivered')
      assert.equal(b.replacing, null)
      await carries(again, b)
      assert.equal(b.closes, 0)
      a.close(); again.close(); b.close()
    })
  }

  for (const mode of ['unproven', 'off']) {
    it(`${mode}: takes over when the one before is dead, and what it sent meanwhile is delivered then, in order`, async () => {
      for (const end of ['failed', 'disconnected']) {
        const { b, makeA, link } = await connected(mode, { disconnectedGraceMs: 1000 })
        const mine = pcs.at(-1) // of b, which answered
        const again = makeA()
        await link(again)
        await until(() => again.isOpen, 'connected at the other end')
        for (let i = 0; i < 5; i += 1) again.send({ i })
        await turns()
        assert.deepEqual([b.got, b.isOpen], [[], true])
        mine.become(end)
        if (end === 'disconnected') {
          await turns(5)
          assert.deepEqual(b.got, [], 'it may come back')
        }
        await until(() => b.got.length === 5, 'delivered')
        assert.deepEqual(b.got.map((m) => m.i), [0, 1, 2, 3, 4])
        assert.deepEqual([b.isOpen, b.closes, b.errors], [true, 0, []])
        await carries(again, b)
        again.close(); b.close()
      }
    })

    it(`${mode}: one that goes over by itself (a new offer on an open connection) is followed`, async () => {
      const { a, b, link } = await connected(mode)
      let replaced = 0
      b.onReplaced(() => { replaced += 1 })
      await link(a)
      await until(() => a.isOpen && b.isOpen && replaced === 1, 'open here, and taken over there')
      await turns()
      await carries(a, b)
      assert.deepEqual([a.closes, b.closes], [0, 0])
      a.close(); b.close()
    })
  }

  it('off: too much on a connection that waits ends that one only', async () => {
    const { a, b, makeA, link } = await connected('off')
    const again = makeA()
    await link(again)
    await until(() => again.isOpen, 'connected at the other end')
    const done = b.replacing
    for (let i = 0; i < 1001; i += 1) again.send({ i })
    assert.equal(await done, false)
    await turns()
    assert.equal(again.state, 'closed')
    await carries(a, b)
    a.close(); b.close()
  })

  it('off: one that waits is given up after 30 s', async () => {
    mock.timers.enable({ apis: ['setTimeout'] })
    const { a, b, makeA, link } = await connected('off')
    const again = makeA()
    await link(again)
    await until(() => again.isOpen, 'connected at the other end')
    mock.timers.tick(29_000)
    await turns()
    assert.notEqual(b.replacing, null)
    mock.timers.tick(1000)
    await turns()
    assert.equal(b.replacing, null)
    assert.equal(again.state, 'closed')
    await carries(a, b)
    a.close(); b.close()
  })

  it('closing the connection closes both', async () => {
    const { b, makeA, link } = await connected('off')
    const again = makeA()
    await link(again)
    await until(() => again.isOpen, 'connected at the other end')
    const done = b.replacing
    b.close()
    assert.equal(await done, false)
    await turns()
    assert.deepEqual([again.state, b.state, b.closes], ['closed', 'closed', 1])
  })

  /**
   * `a` has dialled again and uses the new connection. `b` does not yet, as the proof of `a` is kept back until `prove()`.
   * `old`: the connection before, of `a` and of `b`.
   */
  async function inBetween(opts) {
    const { a, b, ...rest } = await connected('signed', opts)
    const old = pcs.slice(-2)
    const sentOnOld = []
    for (const c of old[0].channels) { const send = c.send.bind(c); c.send = (data) => { sentOnOld.push(data); send(data) } }
    let replaced = 0
    b.onReplaced(() => { replaced += 1 })
    a.states.length = 0
    const { createDataChannel } = PC.prototype
    const kept = []
    let proving = false
    let offer
    PC.prototype.createDataChannel = function (label) {
      const c = createDataChannel.call(this, label)
      const send = c.send
      c.send = (data) => { if (proving) send.call(c, data); else kept.push(() => send.call(c, data)) } // the proof is the first
      return c
    }
    try { offer = await a.createOffer() } finally { PC.prototype.createDataChannel = createDataChannel }
    await a.handleAnswer(await b.handleOffer(offer))
    await until(() => a.isOpen && a.bound && kept.length > 0, 'open for a')
    await turns()
    assert.equal(replaced, 0)
    const prove = async () => { proving = true; for (const go of kept) go(); await until(() => replaced === 1, 'taken over'); await turns() }
    return { a, b, old, sentOnOld, prove, ...rest }
  }

  it('what the peer sends before it uses the new connection arrives, on a connection that only receives', async () => {
    const { a, b, old, sentOnOld, prove } = await inBetween()
    b.send({ sent: 'in between' })
    a.send({ sent: 'on the new one' })
    await turns()
    assert.deepEqual([a.got, b.got], [[{ sent: 'in between' }], []])
    b.send({ sent: 'at the last moment' })
    await prove()
    assert.deepEqual([a.got, b.got], [[{ sent: 'in between' }, { sent: 'at the last moment' }], [{ sent: 'on the new one' }]])
    await until(() => old.every((pc) => pc.connectionState === 'closed'), 'the connection before is closed')
    assert.deepEqual(sentOnOld, [])
    assert.deepEqual([a.states, a.closes, a.errors, b.closes, b.errors], [['connecting', 'connected'], 0, [], 0, []])
    await carries(a, b)
    a.close(); b.close()
  })

  // In Node, a message is lost if the close of its channel arrives before it was delivered.
  it('the close of the connection before does not follow the last message on it at once (#783)', async () => {
    mock.timers.enable({ apis: ['setTimeout'] })
    const { a, b, old, prove } = await inBetween()
    const states = () => old[1].channels.map((c) => c.readyState)
    b.send({ sent: 'at the last moment' })
    await prove()
    mock.timers.tick(999)
    await turns()
    assert.deepEqual([a.got, states()], [[{ sent: 'at the last moment' }], ['open', 'open']])
    mock.timers.tick(1)
    assert.deepEqual(states(), ['closed', 'closed'])
    await turns()
    assert.deepEqual(old.map((pc) => pc.connectionState), ['closed', 'closed'])
    await carries(a, b)
    a.close(); b.close()
  })

  it('it receives until all channels are closed', async () => {
    const { a, b, old } = await inBetween()
    const [control, bulk] = ['mesh', 'mesh-bulk'].map((label) => old[1].channels.find((c) => c.label === label))
    assert.ok(control && bulk)
    control.close()
    await turns()
    assert.equal(old[0].connectionState, 'connected')
    bulk.send('{"on":"the other channel"}')
    await turns()
    assert.deepEqual(a.got, [{ on: 'the other channel' }])
    bulk.close()
    await turns()
    assert.equal(old[0].connectionState, 'closed')
    a.close(); b.close()
  })

  it('it receives for 2 s at most', async () => {
    mock.timers.enable({ apis: ['setTimeout'] })
    const { a, b, old } = await inBetween()
    mock.timers.tick(1900)
    b.send({ n: 1 })
    await turns()
    assert.deepEqual([a.got, old[0].connectionState], [[{ n: 1 }], 'connected'])
    mock.timers.tick(100)
    assert.equal(old[0].connectionState, 'closed')
    await turns()
    assert.deepEqual([a.isOpen, a.closes, a.errors], [true, 0, []])
    a.close(); b.close()
  })

  it('it ends with close(), and with a third dial', async () => {
    for (const how of ['close', 'dial']) {
      const { a, b, old } = await inBetween()
      const second = pcs.slice(-2).find((pc) => pc.localDescription.type === 'offer')
      if (how === 'close') a.close()
      else await a.createOffer()
      assert.equal(old[0].connectionState, 'closed')
      if (how === 'dial') a.close()
      assert.equal(second.connectionState, 'closed')
      b.close()
    }
  })

  it('it ends when the page goes away', async () => {
    const before = globalThis.addEventListener
    const page = new EventTarget()
    globalThis.addEventListener = page.addEventListener.bind(page)
    try {
      const { a, b, old } = await inBetween()
      const second = pcs.slice(-2).find((pc) => pc.localDescription.type === 'offer')
      page.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: false }))
      assert.deepEqual([old[0].connectionState, second.connectionState], ['closed', 'closed'])
      a.close(); b.close()
    } finally {
      if (before) globalThis.addEventListener = before
      else delete globalThis.addEventListener
    }
  })

  for (const mode of ['unproven', 'off']) {
    it(`${mode}: nothing is received on the connection before once the new one is in use`, async () => {
      const { a, b, link } = await connected(mode)
      const [old] = pcs.slice(-2)
      let then
      a.onStateChange((s) => { if (s === 'connected') setImmediate(() => { then ??= old.connectionState }) })
      await link(a)
      await until(() => then, 'connected')
      assert.equal(then, 'closed')
      a.close(); b.close()
    })
  }

  it('of two fresh offers the later one counts, and the open connection stays', async () => {
    const { a, b, makeA, link } = await connected('older')
    const first = b.handleOffer((await stranger()).offer)
    first.catch(() => {})
    let replaced = false
    b.onReplaced(() => { replaced = true })
    const again = makeA()
    await link(again)
    await until(() => again.isOpen && replaced && b.isOpen, 'connected again')
    await turns()
    await carries(again, b)
    await until(() => a.state === 'closed', 'the connection before is closed')
    again.close(); b.close()
  })

  describe('a new connection that is just answering a restart of the peer', () => {
    /** `again` is connected beside the open one, and its proof is on the way until `prove()`. */
    async function beside() {
      const both = await connected('signed')
      const again = both.makeA()
      const { send } = Channel.prototype
      let prove
      Channel.prototype.send = function (data) {
        if (this.pc !== pcs.at(-1) && String(data).includes('mesh:bind')) prove = () => send.call(this, data)
        else send.call(this, data)
      }
      try {
        await both.link(again)
        await until(() => prove, 'connected')
      } finally { Channel.prototype.send = send }
      return { ...both, again, next: pcs.at(-1), prove }
    }

    // What it waits for: the signature is checked by the instance, and by the new connection of it.
    for (const step of ['the second check of the signature', 'setRemoteDescription()']) {
      it(`takes over after that, also when ${step} takes long`, async (t) => {
        const { a, b, again, next, prove } = await beside()
        let go, checks = 0, isHeld = false
        const gate = new Promise((resolve) => { go = resolve })
        const hold = async () => { isHeld = true; await gate }
        if (step === 'setRemoteDescription()') {
          const apply = next.setRemoteDescription
          next.setRemoteDescription = async (d) => { await hold(); return apply.call(next, d) }
        } else {
          const verify = crypto.subtle.verify.bind(crypto.subtle)
          t.mock.method(crypto.subtle, 'verify', async (...args) => {
            if (new TextDecoder().decode(args[3]).includes('"kind":"offer"')) checks += 1 // not the proofs
            if (checks === 2) await hold()
            return verify(...args)
          })
        }
        let replaced = 0
        b.onReplaced(() => { replaced += 1 })
        const answered = b.handleOffer(await again.reconnect({ force: true }))
        answered.catch(() => {})
        await until(() => isHeld, 'held')
        prove()
        await new Promise((resolve) => { setTimeout(resolve, 100) }) // it is checked with real cryptography
        assert.equal(replaced, 0)
        go()
        await again.handleAnswer(await answered)
        await until(() => replaced === 1 && again.isOpen && b.isOpen, 'the new one took over')
        assert.equal(next.signalingState, 'stable')
        await carries(again, b)
        a.close(); again.close(); b.close()
      })
    }

    it('is given up after 30 s if that never ends, and the open one stays', async () => {
      mock.timers.enable({ apis: ['setTimeout'] })
      const { a, b, again, next, prove } = await beside()
      let isHeld = false
      next.setRemoteDescription = () => { isHeld = true; return new Promise(() => {}) }
      const answered = b.handleOffer(await again.reconnect({ force: true }))
      answered.catch(() => {})
      await until(() => isHeld, 'held')
      prove()
      await turns()
      assert.notEqual(b.replacing, null)
      mock.timers.tick(30_000)
      await assert.rejects(answered)
      assert.equal(b.replacing, null)
      await carries(a, b)
      a.close(); again.close(); b.close()
    })
  })

  it('an own offer that is out is not given up for a connection that waits, and is given back if it comes to nothing', async () => {
    const { b, makeA, link } = await connected('off')
    const again = makeA()
    await link(again)
    await until(() => again.isOpen, 'connected at the other end')
    pcs.at(-3).become('failed') // of b, the open one
    await turns()
    await carries(again, b)
    // The same with an own offer out.
    const third = makeA()
    await link(third)
    await until(() => third.isOpen, 'connected at the other end')
    const open = pcs.at(-3)
    await b.createOffer()
    open.become('failed')
    await turns()
    assert.equal(b.isOpen, false)
    assert.equal(b.abandonOffer(), true)
    await carries(third, b)
    third.close(); again.close(); b.close()
  })

  it('the candidates of each connection reach that one, also when they come before the offer is answered', async () => {
    const { a, b, makeA, via } = await connected('older')
    const [, open] = pcs.slice(-2)
    const again = makeA()
    const theirs = `ufrag u${pcs.length + 1}`
    const offer = via(await again.createOffer())
    b.addIceCandidate({ candidate: `candidate:0 ${theirs}` })
    const answering = b.handleOffer(offer)
    b.addIceCandidate({ candidate: `candidate:1 ${theirs}` })
    const answer = await answering
    const next = pcs.at(-1)
    b.addIceCandidate({ candidate: `candidate:2 ${theirs}` })
    b.addIceCandidate({ candidate: `candidate:3 ufrag u${pcs.indexOf(open)}` })
    await turns(5)
    assert.deepEqual(next.candidates.filter((c) => !c.startsWith('candidate:1 ufrag') || c.endsWith(theirs)).map((c) => c.split(' ')[0]).sort(), ['candidate:0', 'candidate:1', 'candidate:2'])
    assert.equal(open.candidates.some((c) => c.startsWith('candidate:3')), true)
    await again.handleAnswer(via(answer))
    await until(() => again.isOpen && b.isOpen)
    a.close(); again.close(); b.close()
  })

  it('gatherCandidates() after the answer to a fresh offer gives those of the new connection, also when that one takes over meanwhile', async () => {
    const { a, b, makeA, via } = await connected('older')
    const [, open] = pcs.slice(-2)
    const found = (pc, name) => pc.onicecandidate({ candidate: name && { candidate: `candidate:${name}` } })
    const names = ({ candidates, complete }) => [candidates.map((c) => c.candidate.split(' ')[0].slice(10)), complete]
    found(open, 'open')
    found(open, null)
    assert.deepEqual(names(await b.gatherCandidates()), [['1', 'open'], true])
    const again = makeA()
    const answer = await b.handleOffer(via(await again.createOffer()))
    const next = pcs.at(-1)
    const all = b.gatherCandidates()
    const given = []
    b.onIceCandidate((c) => given.push(c.candidate.slice(10)))
    found(next, 'new')
    await again.handleAnswer(via(answer))
    await until(() => open.connectionState === 'closed' && b.isOpen, 'the new one took over')
    found(next, 'late')
    found(next, null)
    const [which, complete] = names(await all)
    assert.deepEqual([which.toSorted(), complete], [['1', 'late', 'new'], true])
    assert.deepEqual(given.filter((name) => name === 'new' || name === 'late'), ['new', 'late'])
    assert.deepEqual(await b.gatherCandidates(), await all)
    a.close(); again.close(); b.close()
  })

  it('gatherCandidates() rejects when the new connection is given up, and gives those of the open one after that', async () => {
    const { a, b } = await connected('older')
    const [, open] = pcs.slice(-2)
    open.onicecandidate({ candidate: null })
    await b.handleOffer((await stranger()).offer)
    const waits = b.gatherCandidates()
    pcs.at(-1).become('failed')
    await assert.rejects(waits, { superseded: true })
    assert.deepEqual((await b.gatherCandidates()).candidates.map((c) => c.candidate), [`candidate:1 ufrag u${open.id}`])
    await carries(a, b)
    a.close(); b.close()
  })

  it('gatherCandidates() rejects at once when the connection is closed after the new one took over', async () => {
    const { a, b, makeA, via } = await connected('older')
    const open = pcs.at(-1)
    const again = makeA()
    const answer = await b.handleOffer(via(await again.createOffer()))
    let ended
    b.gatherCandidates().catch((err) => { ended = err })
    await again.handleAnswer(via(answer))
    await until(() => open.connectionState === 'closed' && b.isOpen, 'the new one took over')
    b.close()
    await turns(5)
    assert.match(ended?.message ?? 'still waits', /closed/)
    a.close(); again.close()
  })

  it('gatherCandidates() after an own offer, or the answer to a renegotiation, is about that one, also while another connection waits', async () => {
    const { a, b } = await connected('off')
    await b.handleOffer((await stranger()).offer)
    const [open, waiting] = pcs.slice(-3).filter((pc) => pc.remoteDescription)
    const first = async () => (await b.gatherCandidates({ timeoutMs: 20 })).candidates[0].candidate
    assert.equal(await first(), `candidate:1 ufrag u${waiting.id}`)
    await b.reconnect({ force: true })
    assert.equal(await first(), `candidate:1 ufrag u${open.id}`)
    await b.createOffer()
    assert.equal(await first(), `candidate:1 ufrag u${pcs.at(-1).id}`)
    b.abandonOffer()
    assert.equal(await first(), `candidate:1 ufrag u${open.id}`)
    a.close(); b.close()
  })

  it('closeOnPageHide counts for the new connection too, before and after it takes over', async () => {
    const before = globalThis.addEventListener
    const page = new EventTarget()
    globalThis.addEventListener = page.addEventListener.bind(page)
    const hide = () => page.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: false }))
    try {
      for (const closeOnPageHide of [true, false]) {
        const { a, b, makeA, via, link } = await connected('older', { closeOnPageHide })
        const again = makeA()
        await b.handleOffer(via(await again.createOffer()))
        const waiting = pcs.at(-1)
        hide()
        assert.equal(waiting.connectionState, closeOnPageHide ? 'closed' : 'new')
        if (!closeOnPageHide) {
          let replaced = 0
          b.onReplaced(() => { replaced += 1 })
          const third = makeA()
          await link(third)
          const next = pcs.at(-1)
          await until(() => third.isOpen && replaced === 1, 'the new one took over')
          assert.equal(next.connectionState, 'connected')
          hide()
          await carries(third, b)
          third.close()
        }
        a.close(); again.close(); b.close()
      }
    } finally {
      if (before) globalThis.addEventListener = before
      else delete globalThis.addEventListener
    }
  })
})

// The second connection has opened, and the check of the peer's proof still runs, when this side dials a third time (#772). The peer
// can be on the second one already, and have closed the first.
describe('a third dial before the second connection has proven itself', () => {
  /** `b` has gone over to the second connection, and its proof on it is held back: `prove()` lets it go. `first`: the first one is still there. */
  async function unproven({ first = false } = {}) {
    const from = pcs.length
    const pair = await connected('signed')
    const { a, b } = pair
    const [one] = pcs.slice(from)
    let replaced = 0
    b.onReplaced(() => { replaced += 1 })
    const { createDataChannel } = PC.prototype
    const kept = []
    let holds = true
    const offer = await a.createOffer()
    const two = pcs.at(-1)
    PC.prototype.createDataChannel = function (label) {
      const c = createDataChannel.call(this, label)
      if (this.partner !== two) return c
      const { send } = c
      c.send = (data) => { if (holds) kept.push(() => send.call(c, data)); else send.call(c, data) }
      return c
    }
    try {
      await a.handleAnswer(await b.handleOffer(offer))
      await until(() => replaced === 1 && kept.length > 0, 'the peer has gone over')
    } finally { PC.prototype.createDataChannel = createDataChannel }
    if (!first) await until(() => one.connectionState === 'closed' || one.channels[0].readyState === 'closed', 'the first one is closed')
    assert.deepEqual([a.isOpen, a.bound, b.isOpen], [false, false, true])
    const prove = async () => { holds = false; for (const go of kept) go(); await turns() }
    return { ...pair, one, two, prove, mine: () => pcs.slice(from).filter((pc) => pc.connectionState !== 'closed' && /^offer$/.test(pc.localDescription?.type)) }
  }

  for (const first of [true, false]) {
    it(`the connection does not end, and the third takes over (${first ? 'the first is still there' : 'the first is gone'})`, async () => {
      const { a, b, mine } = await unproven({ first })
      const offer = await a.createOffer()
      await turns() // the offer takes longer than a close
      assert.deepEqual([b.isOpen, b.closes], [true, 0])
      await a.handleAnswer(await b.handleOffer(offer))
      await until(() => a.isOpen && b.isOpen && !b.replacing, 'the third is in use')
      await carries(a, b)
      assert.deepEqual([a.closes, b.closes, a.errors, b.errors], [0, 0, [], []])
      a.close(); b.close()
      assert.deepEqual(mine(), [])
    })

    for (const when of ['before', 'after']) {
      it(`the third gets no answer, and it is given up ${when} the proof: the second is in use (${first ? 'the first is still there' : 'the first is gone'})`, async () => {
        const { a, b, two, prove, mine } = await unproven({ first })
        await a.createOffer()
        await turns()
        if (when === 'after') await prove()
        a.abandonOffer()
        if (when === 'before') await prove()
        await until(() => a.isOpen && a.bound && mine().length === 1, 'the second is in use')
        assert.equal(mine()[0], two)
        await carries(a, b)
        assert.deepEqual([a.closes, b.closes, a.errors, b.errors], [0, 0, [], []])
        a.close(); b.close()
        assert.deepEqual(mine(), [])
      })
    }
  }

  it('what the peer sends on the second arrives once it has proven itself, while the third is out and after it has opened', async () => {
    const { a, b, prove } = await unproven()
    const offer = await a.createOffer()
    b.send({ n: 1 })
    await turns()
    assert.deepEqual(a.got, [])
    await prove()
    b.send({ n: 2 })
    await until(() => a.got.length >= 2, 'both have arrived') // the signature is checked first
    assert.deepEqual(a.got, [{ n: 1 }, { n: 2 }])
    const answer = await b.handleOffer(offer)
    b.send({ n: 3 })
    await a.handleAnswer(answer)
    await until(() => a.isOpen && !b.replacing, 'the third is in use')
    b.send({ n: 4 })
    await until(() => a.got.length >= 4, 'all have arrived')
    assert.deepEqual(a.got, [{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }])
    a.close(); b.close()
  })

  it('the peer dials too, while the third is out: they are connected', async () => {
    for (const proves of [true, false]) {
      const { a, b, prove, mine } = await unproven()
      await a.createOffer()
      const answer = await a.handleOffer(await b.createOffer())
      assert.deepEqual([a.state, b.closes], ['connecting', 0])
      if (proves) await prove()
      assert.equal(a.isOpen, false)
      await b.handleAnswer(answer)
      await until(() => a.isOpen && b.isOpen, 'connected')
      await carries(a, b)
      assert.deepEqual([a.closes, b.closes, a.errors, b.errors], [0, 0, [], []])
      a.close(); b.close()
      assert.deepEqual(mine(), [])
    }
  })

  it('the third is given up, and the second ends before its proof has come: the connection is closed', async () => {
    const { a, b, two, mine } = await unproven()
    await a.createOffer()
    assert.deepEqual([a.abandonOffer(), a.state], [false, 'connecting'])
    two.become('closed')
    await turns()
    assert.deepEqual([a.state, a.closes, a.errors.length, mine()], ['closed', 1, 1, []])
    b.close()
  })

  it('the second fails to prove itself: the first goes on', async () => {
    const { a, b, one, two, mine } = await unproven({ first: true })
    await a.createOffer()
    two.become('failed')
    await turns()
    assert.equal(a.abandonOffer(), true)
    assert.deepEqual([a.isOpen, mine()], [true, [one]])
    a.close(); b.close()
  })

  it('no more than three are there, however often it dials', async () => {
    const { a, b, prove, mine } = await unproven({ first: true })
    for (let i = 0; i < 10; i += 1) {
      await a.createOffer()
      await turns(5)
      assert.ok(mine().length <= 3, `${mine().length} connections`)
      if (i === 5) await prove()
    }
    a.abandonOffer()
    await carries(a, b)
    a.close(); b.close()
    assert.deepEqual(mine(), [])
  })
})

describe('a signed offer that has come before', () => {
  /** Two pods that were connected, and `old`: what somebody has recorded of that. */
  async function after() {
    const { a, b, ida, idb, offer: old } = await connected('signed')
    a.close(); b.close()
    await turns()
    const make = (me, other, opts = {}) => {
      const conn = watch(new WebRTCPeerConnection({ localPodId: me.podId, remotePodId: other.podId, iceServers: [{ urls: 'stun:none' }], identity: me, ...opts }))
      return conn
    }
    return { ida, idb, old, make }
  }
  const ignored = (err) => err.ignored === true && /used before/.test(err.message)

  it('sent again and again, does not keep the peer from connecting', async () => {
    const { ida, idb, old, make } = await after()
    const [a, b] = [make(ida, idb), make(idb, ida)]
    let sent = 0
    const again = async (n = 1) => { for (let i = 0; i < n; i += 1) { sent += 1; await assert.rejects(b.handleOffer({ ...old, ...(i % 2 ? { renegotiation: false } : {}) }), ignored) } }
    const offer = await a.createOffer()
    const taking = b.handleOffer(offer)
    await until(() => pcs.at(-1).remoteDescription, 'it is being answered')
    const mine = pcs.length
    await again(3)
    const answer = await taking
    await again(3)
    const applied = a.handleAnswer(answer)
    while (!(a.isOpen && b.isOpen)) await again()
    await applied
    await carries(a, b)
    assert.ok(sent > 6)
    assert.equal(pcs.length, mine) // none was made for them
    assert.deepEqual([a.closes, b.closes, b.errors], [0, 0, []])
    a.close(); b.close()
  })

  it('does not end an own dial', async () => {
    const { ida, idb, old, make } = await after()
    const [a, b] = [make(ida, idb), make(idb, ida)]
    const offer = await b.createOffer()
    assert.equal(b.isUsedOffer(old), true)
    await assert.rejects(b.handleOffer(old), ignored)
    await b.handleAnswer(await a.handleOffer(offer))
    await until(() => a.isOpen && b.isOpen, 'connected')
    a.close(); b.close()
  })

  it('nor the second connection beside an open one, for a peer that was loaded again', async () => {
    const { ida, idb, old, make } = await after()
    const [a, b] = [make(ida, idb), make(idb, ida)]
    const first = await a.createOffer()
    await a.handleAnswer(await b.handleOffer(first))
    await until(() => a.isOpen && b.isOpen, 'connected')
    const again = make(ida, idb)
    const answer = await b.handleOffer(await again.createOffer())
    for (const offer of [old, { ...first, renegotiation: false }, old]) {
      assert.equal(b.isUsedOffer(offer), true)
      await assert.rejects(b.handleOffer(offer), ignored)
    }
    await again.handleAnswer(answer)
    assert.equal(await b.replacing, true)
    await until(() => again.isOpen && b.isOpen, 'connected again')
    await carries(again, b)
    a.close(); again.close(); b.close()
  })

  it('a peer that sends its own offer twice gets the same answer, whenever the second one comes', async () => {
    for (const beside of [false, true]) {
      for (const flag of [{}, { renegotiation: false }]) {
        const { ida, idb, make } = await after()
        const b = make(idb, ida)
        if (beside) {
          const before = make(ida, idb)
          await before.handleAnswer(await b.handleOffer(await before.createOffer()))
          await until(() => before.isOpen && b.isOpen, 'connected')
        }
        const a = make(ida, idb)
        const offer = await a.createOffer()
        const copy = { ...offer, ...flag }
        const [one, two] = await Promise.all([b.handleOffer(offer), b.handleOffer(copy)])
        assert.equal(b.isUsedOffer(copy), false)
        const three = await b.handleOffer(copy)
        assert.deepEqual([two.sdp, three.sdp], [one.sdp, one.sdp])
        await a.handleAnswer(two)
        await until(() => a.isOpen && b.isOpen, 'connected')
        if (beside) assert.notEqual(await b.replacing, false)
        assert.equal((await b.handleOffer(copy)).sdp, one.sdp)
        await carries(a, b)
        assert.equal(b.closes, 0)
        a.close(); b.close()
      }
    }
  })

  it('is answered if there is nothing to replace', async () => {
    const { ida, idb, old, make } = await after()
    const b = make(idb, ida)
    assert.equal(b.isUsedOffer(old), false)
    assert.equal((await b.handleOffer(old)).type, 'answer')
    // And the peer takes its place.
    const a = make(ida, idb)
    await a.handleAnswer(await b.handleOffer(await a.createOffer()))
    await until(() => a.isOpen && b.isOpen, 'connected')
    a.close(); b.close()
  })

  it('once given up beside an open connection, it is not answered from memory', async () => {
    const { ida, idb, make } = await after()
    const [a, b] = [make(ida, idb), make(idb, ida)]
    await a.handleAnswer(await b.handleOffer(await a.createOffer()))
    await until(() => a.isOpen && b.isOpen, 'connected')
    const gone = await make(ida, idb).createOffer()
    await b.handleOffer(gone)
    pcs.at(-1).become('failed')
    assert.equal(await (b.replacing ?? false), false)
    await assert.rejects(b.handleOffer(gone), ignored)
    await carries(a, b)
    a.close(); b.close()
  })

  it('without a signature nothing is remembered', async () => {
    const { a, b, makeA, link } = await connected('older')
    const again = makeA()
    const offer = await link(again)
    assert.equal(b.isUsedOffer(offer), false)
    a.close(); again.close(); b.close()
  })

  it('one that somebody sent under another connection id first still counts for the right one', async () => {
    const { ida, idb, make } = await after()
    const manager = new WebRTCMeshManager({ localPodId: idb.podId, iceServers: [{ urls: 'stun:none' }], identity: idb })
    const a = make(ida, idb)
    const offer = await a.createOffer()
    const other = await manager.connectToPeer(ida.podId, { connectionId: 'other' })
    await other.handleOffer(offer)
    const b = watch(await manager.connectToPeer(ida.podId))
    await b.createOffer() // a dial that gives way to the offer of the peer
    assert.equal(b.isUsedOffer(offer), false)
    await a.handleAnswer(await b.handleOffer(offer))
    await until(() => a.isOpen && b.isOpen, 'connected')
    await carries(a, b)
    // And it is remembered there.
    const old = await make(ida, idb).createOffer()
    await other.handleOffer(old)
    await other.handleOffer(await make(ida, idb).createOffer())
    await assert.rejects(other.handleOffer(old), ignored)
    a.close(); b.close(); other.close()
  })

  it('other peers do not push it out: there is one limit for all, and what came longest ago goes first', () => {
    const identity = {}
    const sdp = (i) => `v=0\r\no=- ${i} 1 IN IP4 0.0.0.0\r\na=ice-ufrag:u${i}\r\n`
    assert.equal(markUsed(identity, 'p', 'default', sdp(0)), false)
    for (let i = 1; i < MAX_OFFERS; i += 1) markUsed(identity, `peer ${i}`, 'default', sdp(i))
    assert.equal(usedOffers(identity), MAX_OFFERS)
    assert.equal(markUsed(identity, 'p', 'default', sdp(0)), true) // that puts it at the end
    markUsed(identity, 'q', 'default', sdp(0))
    assert.equal(usedOffers(identity), MAX_OFFERS)
    assert.deepEqual([isUsed(identity, 'peer 1', 'default', sdp(1)), isUsed(identity, 'peer 2', 'default', sdp(2)), isUsed(identity, 'p', 'default', sdp(0))], [false, true, true])
    assert.deepEqual([isUsed(identity, 'p', 'other', sdp(0)), isUsed(identity, 'p', 'default', sdp(1)), isUsed({}, 'p', 'default', sdp(0))], [false, false, false])
    // Without what tells it from others, or with an id that is too long to keep, it is not remembered.
    for (const [id, text] of [['default', 'v=0\r\n'], ['x'.repeat(257), sdp(0)]]) assert.deepEqual([markUsed(identity, 'p', id, text), markUsed(identity, 'p', id, text)], [false, false])
  })
})

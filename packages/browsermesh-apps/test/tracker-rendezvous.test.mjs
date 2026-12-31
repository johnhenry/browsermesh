// Run with: node --import ./test/_setup-globals.mjs --test test/tracker-rendezvous.test.mjs
//
// The rendezvous through a WebTorrent tracker (#506), with a tracker and connections in memory, so that each side can be made to
// misbehave. test/real-peer/tracker-rendezvous.test.mjs runs real nodes on a real tracker.
import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'

import { checkRendezvous, createTrackerRendezvous } from '../src/tracker-rendezvous.mjs'
import { joinSwarm, newOfferId, seal, topicKeys, unseal } from '../src/internal/tracker-client.mjs'
import { createMeshNode } from '../src/mesh-bootstrap.mjs'

const URL_A = 'wss://tracker.test/a'

async function until(check, what) {
  const end = Date.now() + 3000
  while (!check()) {
    if (Date.now() > end) throw new Error(`did not happen: ${what}`)
    await new Promise((resolve) => setImmediate(resolve))
  }
}
const settle = async () => { for (let i = 0; i < 50; i += 1) await new Promise((resolve) => setImmediate(resolve)) }

/** A tracker as the reference one: it gives each offer to another member of the swarm, and passes answers on. */
function fakeTracker() {
  const tracker = { members: new Set(), opened: 0, announces: [], relay: (kind, message) => message, reply: { interval: 120 } }
  tracker.WebSocket = class {
    readyState = 0
    constructor(url) {
      this.url = url
      tracker.opened += 1
      setImmediate(() => { if (this.readyState === 0) { this.readyState = 1; tracker.members.add(this); this.onopen?.() } })
    }
    send(text) {
      const message = JSON.parse(text)
      if (message.answer) {
        const to = [...tracker.members].find((m) => m.peerId === message.to_peer_id)
        const passed = tracker.relay('answer', { info_hash: message.info_hash, peer_id: message.peer_id, offer_id: message.offer_id, answer: message.answer })
        if (passed) to?.receive(passed)
        return
      }
      this.peerId = message.peer_id
      this.infoHash = message.event === 'stopped' ? null : message.info_hash
      tracker.announces.push({ member: this, event: message.event, offers: message.offers?.length ?? 0, first: message.offers?.[0], peerId: message.peer_id })
      if (message.event === 'stopped') return
      this.receive({ action: 'announce', info_hash: message.info_hash, ...tracker.reply })
      const others = [...tracker.members].filter((m) => m !== this && m.infoHash === message.info_hash)
      message.offers.slice(0, others.length).forEach(({ offer, offer_id }, i) => {
        const passed = tracker.relay('offer', { info_hash: message.info_hash, peer_id: message.peer_id, offer_id, offer })
        if (passed) others[i].receive(passed)
      })
    }
    receive(message) { setImmediate(() => { if (this.readyState === 1) this.onmessage?.({ data: typeof message === 'string' ? message : JSON.stringify(message) }) }) }
    drop() { this.readyState = 3; tracker.members.delete(this); this.onclose?.() }
    close() { this.readyState = 3; tracker.members.delete(this) }
  }
  return tracker
}

const conns = new Map()
/** Enough of `WebRTCPeerConnection`: it opens if each side is who the other one takes it for, and closes if not. */
class FakeConnection {
  state = 'new'
  isOpen = false
  bound = false
  bindingFailure = null
  candidates = []
  #state = []
  #close = []
  constructor(podId, { remotePodId = null, openOffer = false }) {
    Object.assign(this, { podId, remotePodId, openOffer, id: `sdp-${conns.size}` })
    conns.set(this.id, this)
  }
  onStateChange(cb) { this.#state.push(cb) }
  onClose(cb) { this.#close.push(cb) }
  #to(state) { this.state = state; for (const cb of this.#state) cb(state) }
  async createOffer() { return { type: 'offer', sdp: this.id } }
  async handleOffer({ sdp }) { this.peer = conns.get(sdp); return { type: 'answer', sdp: this.id } }
  async handleAnswer({ sdp }, { from }) {
    if (this.remotePodId) throw new Error('another pod')
    this.remotePodId = from
    const peer = this.peer = conns.get(sdp)
    setImmediate(() => {
      const ok = peer?.peer === this && peer.podId === from && peer.remotePodId === this.podId
      for (const side of [this, peer]) {
        if (!side || side.state === 'closed') continue
        if (ok) { side.isOpen = side.bound = true; side.#to('connected') } else { side.bindingFailure = 'wrong-pod-id'; side.close() }
      }
    })
  }
  addIceCandidate(candidate) { this.candidates.push(candidate) }
  async gatherCandidates() { return { candidates: [{ candidate: `candidate of ${this.podId}` }], complete: true } }
  fail() { this.isOpen = false; this.#to('failed') }
  close() {
    if (this.state === 'closed') return
    this.isOpen = false
    this.#to('closed')
    for (const cb of this.#close) cb()
    if (this.peer?.peer === this) setImmediate(() => this.peer.close())
  }
}

describe('tracker rendezvous', () => {
  const running = []
  afterEach(() => { for (const r of running.splice(0)) r.close() })

  async function member(tracker, podId, options = {}, { linked = () => false } = {}) {
    const events = []
    const links = []
    const made = []
    const rendezvous = await createTrackerRendezvous({
      rendezvous: { tracker: URL_A, topic: 'a long random name', onEvent: (e) => events.push(e), ...options },
      podId,
      makeConnection: (fields) => { const c = new FakeConnection(podId, fields); made.push(c); return c },
      isLinked: linked,
      onLink: (from, conn) => { links.push({ from, conn }) },
      _WebSocket: tracker.WebSocket,
    })
    running.push(rendezvous)
    return { podId, rendezvous, events, links, made, dropped: () => events.filter((e) => e.type.endsWith('-dropped')).map((e) => `${e.type}: ${e.reason}`) }
  }
  const started = async (tracker, ...members) => {
    for (const m of members) {
      const before = tracker.announces.length
      m.rendezvous.start()
      await until(() => tracker.announces.length > before, `${m.podId} announces`)
      await settle()
    }
  }

  it('two members that know nothing but the topic get one link, leave the tracker, and the tracker saw neither description nor pod id', async () => {
    const tracker = fakeTracker()
    const seen = []
    tracker.relay = (kind, message) => { seen.push(JSON.stringify(message)); return message }
    const [a, b] = [await member(tracker, 'pod-a'), await member(tracker, 'pod-b')]
    assert.equal(tracker.opened, 0, 'nothing before start()')
    assert.equal(a.rendezvous.status().state, 'stopped')
    await started(tracker, a, b)
    await until(() => a.links.length && b.links.length, 'the link')
    await settle()
    assert.deepEqual([a.links.map((l) => l.from), b.links.map((l) => l.from)], [['pod-b'], ['pod-a']])
    assert.equal(a.links[0].conn.peer, b.links[0].conn)
    assert.deepEqual([a.links[0].conn.candidates, b.links[0].conn.candidates], [[{ candidate: 'candidate of pod-b' }], [{ candidate: 'candidate of pod-a' }]])
    for (const m of [a, b]) {
      assert.deepEqual([m.rendezvous.status().state, m.rendezvous.status().links.length, m.rendezvous.status().lastError], ['linked', 1, null])
      assert.ok(m.made.filter((c) => c !== m.links[0].conn).every((c) => c.state === 'closed'), 'no connection is left over')
    }
    assert.equal(tracker.members.size, 0)
    assert.equal(tracker.announces.filter((x) => x.event === 'stopped').length, 2)
    assert.ok(seen.length >= 2)
    for (const text of seen) for (const secret of ['pod-', 'sdp-', 'candidate', 'random']) assert.ok(!text.includes(secret), secret)
  })

  it('both answer the offer of the other one: one link, on the offer of the lower pod id', async () => {
    for (let run = 0; run < 10; run += 1) {
      const tracker = fakeTracker()
      const held = []
      const [a, b] = [await member(tracker, 'pod-a', { maxOffers: 1 }), await member(tracker, 'pod-b', { maxOffers: 1 })]
      // Both are in the swarm before either offer is given out.
      const deliver = tracker.WebSocket.prototype.receive
      tracker.WebSocket.prototype.receive = function (message) { if (message.offer) held.push([this, message]); else deliver.call(this, message) }
      await started(tracker, a, b)
      // The offer of `a` was dropped, since it was alone. Give it to `b` now, under the id it has.
      assert.equal(held.length, 1)
      for (const [to, message] of held) deliver.call(to, message)
      const [sa, sb] = [...tracker.members]
      deliver.call(sb, { info_hash: sb.infoHash, peer_id: sa.peerId, ...tracker.announces[0].first })
      await until(() => a.links.length && b.links.length, 'the link')
      await settle()
      assert.deepEqual([a.links.length, b.links.length], [1, 1])
      assert.equal(a.links[0].conn, a.made[0])
      assert.equal(a.links[0].conn.peer, b.links[0].conn)
    }
  })

  it('whoever answers as somebody else is not linked, and the reason is told', async () => {
    const tracker = fakeTracker()
    const keys = await topicKeys('a long random name')
    let liar
    tracker.relay = (kind, message) => (kind === 'answer' ? { ...message, answer: { type: 'answer', sdp: liar } } : message)
    const a = await member(tracker, 'pod-a')
    const b = await member(tracker, 'pod-b')
    liar = await seal(keys, 'answer', { v: 1, from: 'pod-c', to: 'pod-b', ts: Date.now(), description: { type: 'answer', sdp: 'sdp-none' }, candidates: [] })
    await started(tracker, a, b)
    await until(() => b.events.some((e) => e.type === 'link-failed'), 'link-failed')
    assert.deepEqual(b.events.find((e) => e.type === 'link-failed'), { type: 'link-failed', podId: 'pod-c', reason: 'wrong-pod-id' })
    assert.deepEqual([a.links, b.links], [[], []])
    assert.equal(b.rendezvous.status().state, 'announcing')
  })

  it('an offer that cannot be read, is old, from this pod, for another pod, or came before is dropped with the reason, and nothing is thrown', async () => {
    const tracker = fakeTracker()
    const keys = await topicKeys('a long random name')
    const b = await member(tracker, 'pod-b', { peers: ['pod-a', 'pod-d'] }, { linked: (id) => id === 'pod-d' })
    await started(tracker, b)
    const [socket] = tracker.members
    const offer = (sdp) => socket.receive({ info_hash: socket.infoHash, peer_id: 'p'.repeat(20), offer_id: newOfferId(), offer: { type: 'offer', sdp } })
    const good = { v: 1, from: 'pod-a', ts: Date.now(), description: { type: 'offer', sdp: 'sdp-none' }, candidates: [] }
    const cases = [
      ['v=0', 'not-readable'],
      [await seal(await topicKeys('another topic'), 'offer', good), 'not-readable'],
      [await seal(keys, 'answer', good), 'not-readable'],
      [await seal(keys, 'offer', { ...good, v: 2 }), 'not-readable'],
      [await seal(keys, 'offer', { ...good, from: 5 }), 'not-readable'],
      [await seal(keys, 'offer', { ...good, description: null }), 'not-readable'],
      [await seal(keys, 'offer', { ...good, from: 'pod-b' }), 'own'],
      [await seal(keys, 'offer', { ...good, to: 'pod-x' }), 'for-another-pod'],
      [await seal(keys, 'offer', { ...good, ts: Date.now() - 121_000 }), 'too-old'],
      [await seal(keys, 'offer', { ...good, ts: Date.now() + 121_000 }), 'too-old'],
      [await seal(keys, 'offer', { ...good, ts: undefined }), 'too-old'],
      [await seal(keys, 'offer', { ...good, from: 'pod-c' }), 'not-in-peers'],
      [await seal(keys, 'offer', { ...good, from: 'pod-d' }), 'linked-already'],
    ]
    for (const [box, reason] of cases) {
      const before = b.dropped().length
      offer(box)
      await until(() => b.dropped().length > before, reason)
      assert.equal(b.dropped().at(-1), `offer-dropped: ${reason}`)
    }
    offer(cases[8][0])
    await until(() => b.dropped().at(-1) === 'offer-dropped: repeated', 'repeated')
    // The same box, written in another way.
    offer(`${cases[8][0]}\n`)
    await until(() => b.dropped().filter((d) => d === 'offer-dropped: repeated').length === 2, 'repeated again')
    for (const junk of ['', '[]', 'null', '{', '5', '{"offer":5}', JSON.stringify({ info_hash: socket.infoHash, offer: { sdp: 5 }, offer_id: 5 })]) socket.receive(junk)
    await settle()
    assert.equal(b.made.filter((c) => !c.openOffer).length, 0, 'none was answered')
    assert.equal(b.rendezvous.status().state, 'announcing')
  })

  for (const sealed of [true, false]) {
    it(`many large offers that cannot be read leave nothing in memory (seal: ${sealed})`, async () => {
      setFlagsFromString('--expose-gc')
      const gc = runInNewContext('gc')
      const used = () => { gc(); return process.memoryUsage().heapUsed / 1e6 }
      const tracker = fakeTracker()
      const b = await member(tracker, 'pod-b', { seal: sealed })
      await started(tracker, b)
      const [socket] = tracker.members
      const before = used()
      for (let i = 0; i < 400; i += 1) {
        const sdp = `bm1.${String(i).padEnd(i % 2 ? 250_000 : 60_000, 'A')}`
        socket.receive({ info_hash: socket.infoHash, peer_id: 'p'.repeat(20), offer_id: newOfferId(), offer: { type: 'offer', sdp } })
        if (i % 4 === 3) await until(() => b.dropped().length === i + 1, `offer ${i}`)
      }
      assert.deepEqual([...new Set(b.dropped())], ['offer-dropped: not-readable'])
      const grown = used() - before
      assert.ok(grown < 10, `${grown.toFixed(1)} MB more than before`) // the texts have 62 MB
    })
  }

  it('a tracker that takes every announce and closes at once: the pauses grow, and no offer stays open', async (t) => {
    const tracker = fakeTracker()
    const a = await member(tracker, 'pod-a')
    t.mock.timers.enable({ apis: ['setTimeout'] })
    a.rendezvous.start()
    await settle()
    for (let s = 0; s < 180; s += 1) {
      assert.ok(a.made.filter((c) => c.state !== 'closed').length <= 3, 'only those of the connection that is there')
      for (const socket of [...tracker.members]) socket.drop()
      assert.equal(a.made.filter((c) => c.state !== 'closed').length, 0)
      t.mock.timers.tick(1000)
      await settle()
    }
    assert.ok(tracker.opened >= 5 && tracker.opened <= 9, `${tracker.opened} connections in 3 minutes`)
  })

  it('the connection to the tracker ends while the offers are being made: they are closed at once and not sent', async (t) => {
    const tracker = fakeTracker()
    const a = await member(tracker, 'pod-a')
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const gather = FakeConnection.prototype.gatherCandidates
    let go
    const gate = new Promise((resolve) => { go = resolve })
    FakeConnection.prototype.gatherCandidates = async function () { await gate; return gather.call(this) }
    try {
      a.rendezvous.start()
      await settle()
      assert.equal(a.made.length, 3)
      for (const socket of [...tracker.members]) socket.drop()
      assert.deepEqual(a.made.map((c) => c.state), ['closed', 'closed', 'closed'])
      go()
      await settle()
      assert.equal(tracker.announces.length, 0)
    } finally { FakeConnection.prototype.gatherCandidates = gather }
  })

  it('the tracker connection ends right after an answer was taken: the link is made', async () => {
    const tracker = fakeTracker()
    const [a, b] = [await member(tracker, 'pod-a'), await member(tracker, 'pod-b')]
    const answer = FakeConnection.prototype.handleAnswer
    FakeConnection.prototype.handleAnswer = async function (...args) {
      for (const socket of [...tracker.members]) socket.drop()
      return answer.apply(this, args)
    }
    try {
      await started(tracker, a, b)
      await until(() => a.links.length && b.links.length, 'the link')
    } finally { FakeConnection.prototype.handleAnswer = answer }
  })

  it('seal: false sends the description as it is, and works only with members that do the same', async () => {
    const tracker = fakeTracker()
    const seen = []
    tracker.relay = (kind, message) => { seen.push(JSON.stringify(message)); return message }
    const sealing = await member(tracker, 'pod-c')
    const [a, b] = [await member(tracker, 'pod-a', { seal: false }), await member(tracker, 'pod-b', { seal: false, maxOffers: 5 })]
    await started(tracker, sealing, a, b)
    await until(() => a.links.length && b.links.length, 'the link')
    assert.ok(seen.some((text) => text.includes('candidate of pod-a')))
    assert.deepEqual(sealing.links, [])
  })

  it('it stays with the tracker until it has enough links, and comes back when one is lost, but not at once', async (t) => {
    const tracker = fakeTracker()
    const a = await member(tracker, 'pod-a', { until: 2 })
    const [b, c] = [await member(tracker, 'pod-b'), await member(tracker, 'pod-c')]
    await started(tracker, a, b)
    await until(() => a.links.length === 1, 'the first link')
    assert.equal(a.rendezvous.status().state, 'announcing')
    await started(tracker, c)
    await until(() => a.rendezvous.status().state === 'linked', 'enough links')
    const opened = tracker.opened
    t.mock.timers.enable({ apis: ['setTimeout'] })
    a.links.find((l) => l.from === 'pod-b').conn.fail()
    assert.deepEqual(a.rendezvous.status().links, ['pod-c'])
    assert.deepEqual(a.events.at(-1), { type: 'lost', podId: 'pod-b' })
    await settle()
    assert.equal(tracker.opened, opened)
    t.mock.timers.tick(15_000)
    assert.equal(tracker.opened, opened + 2, 'a, and b which lost its only link')
    assert.equal(a.rendezvous.status().state, 'announcing')
  })

  it('stop() leaves the tracker for good and keeps the links, close() ends them', async () => {
    const tracker = fakeTracker()
    const [a, b] = [await member(tracker, 'pod-a', { until: Infinity }), await member(tracker, 'pod-b')]
    await started(tracker, a, b)
    await until(() => a.links.length && b.links.length, 'the link')
    a.rendezvous.stop()
    await settle()
    assert.deepEqual([a.rendezvous.status().state, a.links[0].conn.isOpen, tracker.members.size], ['stopped', true, 0])
    assert.ok(a.made.filter((c) => c !== a.links[0].conn).every((c) => c.state === 'closed'))
    a.rendezvous.start()
    a.rendezvous.close()
    await settle()
    assert.deepEqual([a.rendezvous.status().state, a.links[0].conn.state, b.links[0].conn.state], ['stopped', 'closed', 'closed'])
  })

  it('stop() before start() is for good too', async () => {
    const tracker = fakeTracker()
    const a = await member(tracker, 'pod-a')
    a.rendezvous.stop()
    a.rendezvous.start()
    await settle()
    assert.deepEqual([tracker.opened, a.rendezvous.status().state], [0, 'stopped'])
  })

  it('an offer that nobody answers is closed after 50 s', async (t) => {
    const tracker = fakeTracker()
    const a = await member(tracker, 'pod-a')
    t.mock.timers.enable({ apis: ['setTimeout'] })
    await started(tracker, a)
    assert.deepEqual(a.made.map((c) => c.state), ['new', 'new', 'new'])
    t.mock.timers.tick(50_000)
    assert.deepEqual(a.made.map((c) => c.state), ['closed', 'closed', 'closed'])
  })

  it('refuses options that cannot work', () => {
    const good = { tracker: URL_A, topic: 't' }
    assert.equal(checkRendezvous(good).sealed, true)
    for (const bad of [undefined, true, {}, { topic: 't' }, { ...good, tracker: [] }, { ...good, tracker: 'https://x.test' }, { ...good, tracker: 'wss://' }, { ...good, topic: '' },
      { ...good, seal: 'no' }, { ...good, maxOffers: 0 }, { ...good, maxOffers: 11 }, { ...good, until: 0 }, { ...good, until: 1.5 }, { ...good, peers: 'pod' }, { ...good, onEvent: 1 }]) {
      assert.throws(() => checkRendezvous(bad), /rendezvous\./, JSON.stringify(bad))
    }
  })
})

describe('the tracker client', () => {
  it('the info hash of a topic is pinned, and a box opens for its topic and its leg only', async () => {
    const keys = await topicKeys('realm-test-topic')
    assert.equal(Buffer.from(keys.infoHash).toString('hex'), '0a69aed78d84cd6867468361c22aa057edc7a4dd')
    const box = await seal(keys, 'offer', { a: 'ü' })
    assert.deepEqual(await unseal(keys, 'offer', box), { a: 'ü' })
    assert.equal(await unseal(keys, 'answer', box), null)
    assert.equal(await unseal(await topicKeys('realm-test-topi'), 'offer', box), null)
    assert.equal(await unseal(keys, 'offer', `${box.slice(0, 30)}${box[30] === 'A' ? 'B' : 'A'}${box.slice(31)}`), null)
    for (const junk of ['', 'bm1.', 'bm1.%%%', 'bm1.AAAA', null, 5, `bm1.${'A'.repeat(70_000)}`]) assert.equal(await unseal(keys, 'offer', junk), null)
    assert.equal(await unseal(keys, 'offer', await seal(keys, 'offer', [1])), null)
  })

  it('announces at the pace of the tracker, and comes back with growing pauses and as another member', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const tracker = fakeTracker()
    const { infoHash } = await topicKeys('t')
    const events = []
    const swarm = joinSwarm({ url: URL_A, infoHash, offers: async () => [], onOffer() {}, onAnswer() {}, onEvent: (e) => events.push(e), _WebSocket: tracker.WebSocket, _random: () => 1 })
    const announces = () => tracker.announces.length
    tracker.reply = { interval: 60, 'min interval': 90 }
    await settle()
    assert.deepEqual([announces(), tracker.announces[0].event, events], [1, 'started', [{ type: 'announced', intervalMs: 90_000 }]])
    t.mock.timers.tick(89_999); await settle()
    assert.equal(announces(), 1)
    tracker.reply = { interval: 0.001 }
    t.mock.timers.tick(1); await settle()
    assert.deepEqual([announces(), tracker.announces[1].event, events.at(-1).intervalMs], [2, undefined, 15_000], 'not more often than every 15 s')

    tracker.reply = { 'failure reason': 'too many' }
    t.mock.timers.tick(15_000); await settle()
    assert.deepEqual(events.at(-1), { type: 'tracker-error', error: 'too many' })
    let opened = tracker.opened
    for (const pause of [2000, 4000, 8000, 16_000]) {
      t.mock.timers.tick(pause - 1); await settle()
      assert.equal(tracker.opened, opened, `${pause}`)
      t.mock.timers.tick(1); await settle()
      assert.equal(tracker.opened, ++opened)
    }
    assert.equal(new Set(tracker.announces.map((x) => x.peerId)).size, 5)

    tracker.reply = { interval: 60 }
    t.mock.timers.tick(32_000); await settle()
    ;[...tracker.members].at(-1).drop()
    t.mock.timers.tick(63_999); await settle()
    assert.equal(tracker.opened, opened + 1, 'the pause goes on growing when a connection works and ends soon')
    t.mock.timers.tick(1); await settle()
    assert.equal(tracker.opened, opened + 2)
    t.mock.timers.tick(30_000); await settle()
    ;[...tracker.members].at(-1).drop()
    t.mock.timers.tick(2000); await settle()
    assert.equal(tracker.opened, opened + 3, 'the pause is short again after a connection that has worked for 30 s')
    swarm.stop()
    const last = tracker.opened
    t.mock.timers.tick(10_000_000); await settle()
    assert.deepEqual([tracker.opened, tracker.members.size], [last, 0])
  })
})

describe('createMeshNode({ rendezvous })', () => {
  const base = { discoveryStrategies: [], skipDiscovery: true, iceServers: [] }

  it('says what does not work, before anything runs', async () => {
    await assert.rejects(createMeshNode({ ...base }), /signalingTransport is required/)
    const rendezvous = { tracker: URL_A, topic: 't' }
    await assert.rejects(createMeshNode({ ...base, rendezvous: { topic: 't' } }), /rendezvous\.tracker/)
    await assert.rejects(createMeshNode({ ...base, rendezvous, webrtcIdentityBinding: false }), /webrtcIdentityBinding/)
    await assert.rejects(createMeshNode({ ...base, rendezvous, enableDht: true }), /enableDht/)
  })

  it('is off by default; with it, a node needs no signalling server, joins once it has booted and leaves at shutdown', async () => {
    const tracker = fakeTracker()
    const before = { WebSocket: globalThis.WebSocket, RTCPeerConnection: globalThis.RTCPeerConnection }
    globalThis.WebSocket = tracker.WebSocket
    globalThis.RTCPeerConnection = class {
      iceGatheringState = 'complete'
      createDataChannel(label) { return { label, close() {} } }
      async createOffer() { return { type: 'offer', sdp: 'v=0\r\na=fingerprint:sha-256 AA\r\n' } }
      async setLocalDescription() { this.onicegatheringstatechange() }
      close() {}
    }
    try {
      const without = await createMeshNode({ ...base, signalingTransport: { send() {}, onMessage() {} } })
      assert.equal(without.rendezvous, undefined)
      const node = await createMeshNode({ ...base, rendezvous: { tracker: URL_A, topic: 't' }, skipBoot: true })
      await settle()
      assert.equal(tracker.opened, 0)
      await node.boot({ skipDiscovery: true })
      await until(() => tracker.announces.length === 1, 'the announce')
      assert.deepEqual([tracker.opened, tracker.announces[0].offers, node.rendezvous.status().state], [1, 3, 'announcing'])
      await node.shutdown()
      assert.deepEqual([node.rendezvous.status().state, tracker.members.size], ['stopped', 0])
      await without.shutdown()
    } finally { Object.assign(globalThis, before) }
  })
})

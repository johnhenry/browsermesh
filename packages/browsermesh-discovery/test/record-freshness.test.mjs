// Run with: node --import ./test/_setup-globals.mjs --test test/record-freshness.test.mjs
// #541: a peer that is there is found for as long as it is there, and one that is gone disappears after its ttl, whatever
// the clocks of the two sides say. For every built-in strategy.
import { describe, it, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import { PodIdentity } from '@johnhenry/browsermesh-primitives'
import {
  BroadcastChannelStrategy, DhtDiscoveryStrategy, DiscoveryManager, DiscoveryRecord, ManualStrategy, PexStrategy,
  RelayStrategy, SharedWorkerRelayStrategy, signDhtStore,
} from '../src/index.mjs'

const TTL = 30_000
const HOUR = 3_600_000

/** Let what is under way finish, without moving the clock. */
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)) }
/** Move the clock in steps of 5 s. */
async function pass(ms) {
  for (let t = 0; t < ms; t += 5000) {
    mock.timers.tick(5000)
    await settle()
  }
}

const saved = {}
let managers
beforeEach(() => {
  managers = []
  for (const name of ['BroadcastChannel', 'WebSocket']) saved[name] = globalThis[name]
  mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 1_800_000_000_000 })
})
afterEach(async () => {
  for (const m of managers) await m.stop()
  mock.timers.reset()
  Object.assign(globalThis, saved)
})

const localRecord = (podId) => new DiscoveryRecord({ podId, ttl: TTL })
async function manager(podId, strategy, record = localRecord(podId)) {
  const m = new DiscoveryManager({ strategies: [strategy], localRecord: record })
  m.lost = []
  m.onPeerLost((r) => m.lost.push(r.podId))
  managers.push(m)
  await m.start()
  await settle()
  return m
}
const ids = (records) => records.map((r) => r.podId).sort()
/** What an app sees: what discover() finds, and what the manager holds without being asked. */
async function sees(m, podId, filter) {
  const found = ids(await m.discover(filter)).includes(podId)
  return { found, lost: m.lost.includes(podId) }
}
const THERE = { found: true, lost: false }

/** A BroadcastChannel whose messages pass through `wire`, which may change them, and are kept in `log`. */
function fakeBroadcast(wire = (msg) => msg) {
  const open = new Set()
  const log = []
  const deliver = (from, msg) => { for (const c of open) if (c !== from) c.onmessage?.({ data: structuredClone(msg) }) }
  globalThis.BroadcastChannel = class {
    constructor() { open.add(this) }
    postMessage(msg) { log.push(structuredClone(msg)); deliver(this, wire(structuredClone(msg))) }
    close() { open.delete(this) }
  }
  return { log, replay: (msg) => deliver(null, msg) }
}
const skewed = (by) => (msg) => {
  if (msg.record) msg.record.discoveredAt += by
  return msg
}

describe('BroadcastChannelStrategy', () => {
  for (const [name, by] of [['the same clock', 0], ['a sender whose clock is an hour behind', -HOUR], ['a sender whose clock is an hour ahead', HOUR]]) {
    it(`${name}: a peer that announces stays, one that stopped is gone after its ttl`, async () => {
      fakeBroadcast(skewed(by))
      const a = await manager('a', new BroadcastChannelStrategy())
      const b = await manager('b', new BroadcastChannelStrategy())
      await pass(10 * TTL)
      assert.deepEqual(await sees(a, 'b'), THERE)
      assert.ok(a.getPeer('b'))
      await b.stop()
      await pass(TTL - 15_000 - 5000)
      assert.equal((await sees(a, 'b')).found, true, 'not before its ttl')
      await pass(25_000)
      assert.deepEqual(await sees(a, 'b'), { found: false, lost: true })
      assert.equal(a.getPeer('b'), null)
      assert.deepEqual(a.lost, ['b'])
    })
  }

  it('also without a manager, announcing the same record', async () => {
    fakeBroadcast()
    const [a, b] = [new BroadcastChannelStrategy(), new BroadcastChannelStrategy()]
    await a.start()
    await b.start()
    const record = localRecord('b')
    for (let i = 0; i < 6; i++) {
      await b.announce(record)
      await pass(15_000)
      assert.deepEqual(ids(await a.query()), ['b'])
    }
    await pass(TTL)
    assert.deepEqual(await a.query(), [])
  })

  it('announcements repeated by somebody else do not keep a gone peer', async () => {
    const wire = fakeBroadcast()
    const a = await manager('a', new BroadcastChannelStrategy())
    const b = await manager('b', new BroadcastChannelStrategy())
    await pass(2 * TTL)
    await b.stop()
    const old = wire.log.filter((m) => m.record?.podId === 'b')
    assert.ok(old.length > 2)
    for (let i = 0; i < 6; i++) {
      for (const msg of old) wire.replay(msg)
      await pass(15_000)
    }
    assert.equal((await sees(a, 'b')).found, false)
    assert.deepEqual(a.lost, ['b'], 'and it is reported lost once')
  })

  it('a receiver on an earlier release, which reads the sender\'s time, sees a running peer too', async () => {
    const { log } = fakeBroadcast()
    await manager('b', new BroadcastChannelStrategy())
    await pass(10 * TTL)
    // What such a release does with a message.
    assert.equal(DiscoveryRecord.fromJSON(log.at(-1).record).isExpired(), false)
  })

  it('a peer whose clock is set back stays', async () => {
    fakeBroadcast()
    const a = await manager('a', new BroadcastChannelStrategy())
    const b = new BroadcastChannelStrategy()
    await b.start()
    const record = localRecord('b')
    await b.announce(record)
    const real = Date.now
    Date.now = () => real() - HOUR // both clocks here: only the sender's later announcement matters
    try {
      await b.announce(record)
      assert.deepEqual(ids(await a.discover()), ['b'])
      const at = a.getPeer('b').discoveredAt
      assert.equal(at, Date.now(), 'the second announcement counted')
    } finally { Date.now = real }
  })
})

describe('SharedWorkerRelayStrategy', () => {
  it('a peer that announces through a manager stays, one that stopped is gone after its ttl', async () => {
    // A worker that keeps and passes on records as they come, as one given by createWorkerFn may.
    const registry = new Map()
    const ports = new Set()
    const worker = () => {
      const port = {
        postMessage(msg) {
          if (msg.type === 'register') {
            registry.set(msg.podId, msg.profile)
            for (const p of ports) if (p !== port) p.onmessage?.({ data: { type: 'announce', record: msg.profile } })
          } else if (msg.type === 'query') port.onmessage?.({ data: { type: 'peers', peers: [...registry.values()] } })
        },
        close() { ports.delete(port) },
      }
      ports.add(port)
      return { port }
    }
    const a = await manager('a', new SharedWorkerRelayStrategy({ createWorkerFn: worker }))
    const b = await manager('b', new SharedWorkerRelayStrategy({ createWorkerFn: worker }))
    await pass(10 * TTL)
    assert.deepEqual(await sees(a, 'b'), THERE)
    await b.stop()
    await pass(TTL + 5000)
    assert.equal((await sees(a, 'b')).found, false)
  })
})

describe('RelayStrategy', () => {
  let sockets
  beforeEach(() => {
    sockets = []
    globalThis.WebSocket = class {
      readyState = 1
      constructor() { sockets.push(this); setImmediate(() => this.onopen?.()) }
      send() {}
      close() { this.readyState = 3; this.onclose?.() }
    }
  })
  const receive = (msg) => sockets.at(-1).onmessage({ data: JSON.stringify(msg) })
  const relay = () => manager('a', new RelayStrategy({ relayUrl: 'ws://relay', podId: 'a' }))

  it('a peer stays until the relay says it left', async () => {
    const a = await relay()
    receive({ type: 'peers', peers: ['a', 'b'] })
    receive({ type: 'peer-joined', podId: 'c' })
    await pass(10 * TTL)
    assert.deepEqual(ids(await a.discover()), ['b', 'c'])
    assert.deepEqual(a.lost, [])
    receive({ type: 'peer-left', podId: 'b' })
    assert.deepEqual(ids(await a.discover()), ['c'])
    await pass(TTL + 15_000)
    assert.deepEqual(a.lost, ['b'])
  })

  it('without the relay a peer lives for its ttl, and a new list decides who is there', async () => {
    const a = await relay()
    const seen = []
    a.onPeerDiscovered((r) => seen.push(r.podId))
    receive({ type: 'peers', peers: ['a', 'b', 'c'] })
    await pass(10 * TTL)
    sockets.at(-1).close()
    await settle()
    assert.deepEqual(ids(await a.discover()), ['b', 'c'])
    await pass(5000) // reconnected
    assert.equal(sockets.length, 2)
    receive({ type: 'peers', peers: ['a', 'b'] })
    await pass(10 * TTL)
    assert.deepEqual(ids(await a.discover()), ['b'])
    assert.deepEqual(a.lost, ['c'])
    assert.deepEqual(seen, ['b', 'c'], 'b was there all along')
  })

  it('a relay that stays away: its peers are gone after their ttl, and discovered again when it is back', async () => {
    const a = await relay()
    receive({ type: 'peers', peers: ['a', 'b'] })
    const WS = globalThis.WebSocket
    globalThis.WebSocket = undefined
    sockets.at(-1).close()
    await pass(TTL + 15_000)
    assert.deepEqual(await a.discover(), [])
    assert.deepEqual(a.lost, ['b'])
    globalThis.WebSocket = WS
    await pass(10_000)
    const seen = []
    a.onPeerDiscovered((r) => seen.push(r.podId))
    receive({ type: 'peers', peers: ['a', 'b'] })
    assert.deepEqual(seen, ['b'])
  })
})

describe('PexStrategy', () => {
  /** Pods whose exchanges reach each other. `strip` makes one speak like an earlier release. */
  function net() {
    const pods = {}
    const add = async (id) => {
      const pex = new PexStrategy({ localId: id })
      pods[id] = Object.assign(await manager(id, pex), { pex })
      return pods[id]
    }
    const send = (from, to, strip) => (msg) => {
      const m = structuredClone(msg)
      if (strip) delete m.ages
      if (pods[to].pex.active) pods[to].pex.handleMessage(from, m)
    }
    const link = (x, y, { strip } = {}) => {
      pods[x].pex.addPeer(y, send(x, y, strip === x))
      pods[y].pex.addPeer(x, send(y, x, strip === y))
    }
    const cut = (x, y) => { pods[x].pex.removePeer(y); pods[y].pex.removePeer(x) }
    return { add, link, cut }
  }

  it('a connected peer and a peer of a peer stay; both are gone some time after they left', async () => {
    const { add, link, cut } = net()
    const [a, b, c] = [await add('a'), await add('b'), await add('c')]
    link('b', 'c')
    link('a', 'b')
    await pass(20 * TTL)
    assert.deepEqual(ids(await a.discover()), ['b', 'c'])
    assert.deepEqual(a.lost, [])
    // c leaves. a and b go on telling each other what they know, which must not keep it.
    cut('b', 'c')
    await c.stop()
    await pass(90_000 + 30_000)
    assert.deepEqual(ids(await a.discover()), ['b'])
    assert.deepEqual(ids(await b.discover()), ['a'])
    await pass(10 * TTL)
    assert.deepEqual([a.lost, b.lost], [['c'], ['c']])
  })

  it('a peer that connects again after it was gone is discovered again', async () => {
    const { add, link, cut } = net()
    const a = await add('a')
    await add('b')
    link('a', 'b')
    cut('a', 'b')
    await pass(5 * TTL)
    assert.deepEqual(await a.discover(), [])
    const seen = []
    a.onPeerDiscovered((r) => seen.push(r.podId))
    link('a', 'b')
    assert.deepEqual(seen, ['b'])
    assert.deepEqual(ids(await a.discover()), ['b'])
  })

  it('a list from an earlier release makes a peer known once, and does not keep it', async () => {
    const { add } = net()
    const a = await add('a')
    a.pex.addPeer('b', () => {})
    const old = { type: 'pex-exchange', from: 'b', peers: ['gone'] }
    for (let i = 0; i < 10; i++) {
      a.pex.handleMessage('b', old)
      if (i === 0) assert.deepEqual(ids(await a.discover()), ['b', 'gone'])
      await pass(TTL)
    }
    assert.deepEqual(ids(await a.discover()), ['b'])
    assert.deepEqual(a.lost, ['gone'])
  })

  it('an earlier release gets the list it knows', () => {
    const sent = []
    const pex = new PexStrategy({ localId: 'a' })
    pex.addPeer('b', (m) => sent.push(m))
    assert.equal(sent[0].type, 'pex-exchange')
    assert.deepEqual(sent[0].peers, ['b'])
    assert.deepEqual(sent[0].ages, [0])
  })

  it('ages that make no sense are ignored', () => {
    const pex = new PexStrategy({ localId: 'a' })
    pex.handleMessage('b', { type: 'pex-exchange', peers: ['x', 'y', 'z'], ages: [-1, NaN, 1e12] })
    assert.deepEqual(pex.knownPeers(), [])
  })
})

describe('DhtDiscoveryStrategy', () => {
  /** Two pods, each the other's contact. Records cross as they would on a wire, `by` added to the sender's time. */
  async function pair({ by = 0, options = () => ({}), podIds = ['a', 'b'] } = {}) {
    const pods = {}
    const replies = []
    for (const [me, other] of [podIds, [...podIds].reverse()]) {
      const strategy = new DhtDiscoveryStrategy({
        localId: me, bootstrapContacts: [{ podId: other }], ...options(me),
        sendFn: (to, msg) => {
          const m = JSON.parse(JSON.stringify(msg))
          if (by && m.value) m.value.discoveredAt += by
          pods[to]?.log.push(m)
          replies.push(pods[to]?.strategy.dhtNode.handleMessage(me, m))
        },
      })
      pods[me] = { strategy, log: [] }
    }
    for (const id of podIds) pods[id].m = await manager(id, pods[id].strategy)
    return { a: pods[podIds[0]], b: pods[podIds[1]], replies }
  }

  for (const by of [0, -HOUR, HOUR]) {
    it(`sender's clock ${by / HOUR} h off: a peer that announces stays, one that stopped is gone after its ttl`, async () => {
      const { a, b } = await pair({ by })
      await pass(10 * TTL)
      const [record] = await a.m.discover({ podId: 'b' })
      assert.equal(record.podId, 'b')
      assert.equal(record.isExpired(), false)
      await pass(15_000)
      assert.deepEqual(a.m.lost, [])
      await b.m.stop()
      await pass(TTL + 15_000)
      assert.deepEqual(await a.m.discover({ podId: 'b' }), [])
      assert.deepEqual(a.m.lost, ['b'])
    })
  }

  it('signed: the signature covers discoveredAt and is still good, and old stores do not keep a gone peer', async () => {
    const identities = Object.fromEntries(await Promise.all([0, 1].map(async () => {
      const identity = await PodIdentity.generate()
      return [identity.podId, identity]
    })))
    const podIds = Object.keys(identities)
    const refused = []
    const { a, b, replies } = await pair({
      podIds,
      options: (me) => {
        let seq = 0
        return {
          storePolicy: { mode: 'owned' },
          onStoreRefused: (r) => refused.push(r),
          signStore: (key, record) => signDhtStore({ signer: identities[me], key, value: record, seq: ++seq, exp: Date.now() + HOUR }),
        }
      },
    })
    // Signatures are made and checked off the main thread, in real time: wait for them before the clock moves on.
    for (let sent = 0; sent < 20; sent++) {
      while (replies.length < 2 * (sent + 1)) await settle()
      await Promise.all(replies)
      await pass(15_000)
    }
    while (replies.length < 42) await settle()
    const answers = await Promise.all(replies)
    assert.deepEqual(refused, [])
    assert.ok(answers.length > 20)
    assert.ok(answers.every((r) => r.stored), 'every announcement was accepted by the other node')
    assert.deepEqual(ids(await a.m.discover({ podId: podIds[1] })), [podIds[1]])
    assert.ok(new Set(a.log.map((m) => m.value.discoveredAt)).size > 10, 'each announcement has its own time')

    await b.m.stop()
    for (let i = 0; i < 6; i++) {
      for (const msg of a.log) await a.strategy.dhtNode.handleMessage('somebody', msg)
      await pass(15_000)
    }
    assert.deepEqual(await a.m.discover({ podId: podIds[1] }), [])
  })

  it('a value that is no discovery record is returned as it was stored, and does not break the manager', async () => {
    const { a } = await pair()
    a.strategy.dhtNode.store('k', { podId: 'plain', label: 'x' })
    await pass(10 * TTL)
    assert.deepEqual(await a.m.discover({ key: 'k' }), [{ podId: 'plain', label: 'x' }])
    a.m._pruneExpired()
  })
})

describe('DiscoveryManager', () => {
  it('announces the time of the announcement, and leaves the record it was given alone', async () => {
    class OwnRecord extends DiscoveryRecord {
      #extra = 1
      toJSON() { return { ...super.toJSON(), extra: this.#extra } }
    }
    for (const record of [localRecord('a'), Object.freeze(localRecord('a')), new OwnRecord({ podId: 'a' })]) {
      const announced = []
      const strategy = new ManualStrategy()
      strategy.announce = async (r) => { announced.push(r.toJSON()) }
      const own = record instanceof OwnRecord
      const made = record.discoveredAt
      const from = Date.now()
      await manager('a', strategy, record)
      await pass(TTL)
      assert.deepEqual(announced.map((r) => r.discoveredAt), [from, from + 15_000, from + 30_000])
      assert.equal(announced[0].extra, own ? 1 : undefined)
      if (!own) assert.equal(record.discoveredAt, made)
    }
  })
})

describe('ManualStrategy', () => {
  it('a peer is found until it is removed: nobody announces it', async () => {
    const manual = new ManualStrategy()
    const a = await manager('a', manual)
    manual.addPeer(localRecord('b'))
    await pass(10 * TTL)
    assert.deepEqual(ids(await a.discover()), ['b'])
    manual.removePeer('b')
    assert.deepEqual(await a.discover(), [])
  })
})

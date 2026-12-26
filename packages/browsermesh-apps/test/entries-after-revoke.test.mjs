/**
 * What `CloudStorage` and `MeshKv` keep of a peer whose access was revoked,
 * when its entries have a later time than the writes that follow. Three
 * peers: alice is the admin, bob had access, carol serves the store too.
 *
 * Run:
 *   node --import ./test/_setup-globals.mjs --test test/entries-after-revoke.test.mjs
 */

import 'fake-indexeddb/auto'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { CloudStorage } from '../src/cloud-storage.mjs'
import { MeshKv } from '../src/mesh-kv.mjs'
import { PeerRegistry } from '../src/peer-registry.mjs'
import { MAX_AHEAD_MS, createEntryOrder } from '../src/internal/entry-clock.mjs'
import { IdentityWallet, MeshIdentityManager, MeshPeerManager, TrustGraph, MeshACL } from '@johnhenry/browsermesh-core'

const MINUTE = 60_000
/** As far ahead as is taken over. */
const FAR = MAX_AHEAD_MS - MINUTE
const ALL = ['read', 'write', 'delete', 'list']

async function createPeer(label) {
  const wallet = new IdentityWallet({ identityManager: new MeshIdentityManager({}) })
  const { podId } = await wallet.createIdentity(label)
  return { podId, wallet, registry: new PeerRegistry({ localPodId: podId, peerManager: new MeshPeerManager({}), trustGraph: new TrustGraph(), acl: new MeshACL({ owner: podId }) }) }
}

/** `hold(from, to, data)`: a message that waits until `release()`; `delay()`: ms until one arrives, those of a link in order. */
function createBus({ delay } = {}) {
  const listeners = new Map()
  const tails = new Map()
  const held = []
  const bus = {
    hold: null,
    release() {
      bus.hold = null
      for (const deliver of held.splice(0)) deliver()
    },
    nodeFor({ podId, wallet, registry }) {
      const own = listeners.get(podId) ?? listeners.set(podId, new Set()).get(podId)
      return {
        podId, wallet, registry,
        onIncomingData(cb) { own.add(cb); return () => own.delete(cb) },
        async sendTo(to, sent) {
          const data = structuredClone(sent)
          const deliver = () => { for (const cb of [...listeners.get(to) ?? []]) cb(podId, data) }
          if (bus.hold?.(podId, to, data)) { held.push(deliver); return }
          const link = `${podId}>${to}`
          tails.set(link, (tails.get(link) ?? Promise.resolve()).then(() => delay && new Promise((r) => setTimeout(r, delay()))).then(deliver))
        },
      }
    },
  }
  return bus
}

async function waitFor(fn, what, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await fn()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error(`Timed out waiting for: ${what}`)
}

let count = 0
const text = async (promise) => promise.then((bytes) => new TextDecoder().decode(bytes), () => undefined)

/** The two stores, and an entry as another peer writes it. */
const KINDS = {
  MeshKv: {
    scopes: ['read', 'write'],
    open: (node) => new MeshKv({ store: 'shared', node }),
    set: (store, key, value) => store.set(key, value),
    remove: (store, key) => store.delete(key),
    get: async (store, key) => store.get(key),
    keys: async (store) => [...await store.keys()].sort(),
    message: (entries) => ({ type: 'mesh-kv', docId: 'kv:shared', payload: { id: 'kv:shared', type: 'lww-map', version: {}, crdt: { entries } } }),
    value: (text) => text,
  },
  CloudStorage: {
    scopes: ALL,
    open: (node, dbName = `entries-after-revoke-${count += 1}`) => new CloudStorage({ bucket: 'shared', node, dbName, manifestWaitMs: 50 }),
    set: (store, key, value) => store.put(key, value),
    remove: (store, key) => store.delete(key),
    get: (store, key) => text(store.get(key)),
    keys: async (store) => (await store.list()).map(({ key }) => key).sort(),
    message: (entries) => ({ type: 'manifest-sync', docId: 'manifest:shared', page: 1, payload: { id: 'manifest:shared', type: 'lww-map', version: {}, crdt: { entries } } }),
    value: () => ({ chunks: [], size: 0, contentType: null, metadata: {}, version: 1, updatedAt: 0 }),
  },
}

/** bob has no store in these tests, only what confirms a grant: without it, `grant()` waits. */
function confirming(node) {
  node.onIncomingData((from, { type, resource, page }) => {
    if (type === 'grant-log' && page) node.sendTo(from, { type, resource, answer: { id: page.id, i: page.i, epoch: 'bob' } })
  })
  return node
}

async function rig(t, kind, busOptions) {
  const bus = createBus(busOptions)
  const peers = {}
  const stores = {}
  for (const name of ['alice', 'bob', 'carol']) {
    peers[name] = await createPeer(name)
    if (name !== 'bob') stores[name] = kind.open(bus.nodeFor(peers[name]), kind === KINDS.CloudStorage ? `entries-after-revoke-${count += 1}` : undefined)
  }
  for (const a of Object.values(peers)) for (const b of Object.values(peers)) if (a !== b) { a.registry.addPeer(b.podId); a.registry.connect(b.podId) }
  t.after(async () => { for (const store of Object.values(stores)) await store.close() })
  const bobsNode = confirming(bus.nodeFor(peers.bob))
  await stores.alice.becomeAdmin()
  // carol after bob: a grant is told to the peer it is for, with those before it.
  await stores.alice.grant(peers.bob.podId, kind.scopes)
  await stores.alice.grant(peers.carol.podId, kind.scopes)
  await waitFor(() => peers.carol.registry.checkAccess(peers.bob.podId, resourceOf(kind), 'write').allowed, 'that carol knows of bob\'s grant')
  return {
    bus, peers, stores,
    /** What bob sends to one peer. */
    bobSends: (to, entries) => bobsNode.sendTo(peers[to].podId, kind.message(Object.fromEntries(Object.entries(entries).map(([key, { value, ...reg }]) => [key, { value: value === undefined ? undefined : kind.value(value), nodeId: peers.bob.podId, tombstone: false, ...reg }])))),
    revoked: (at) => !peers[at].registry.checkAccess(peers.bob.podId, resourceOf(kind), 'write').allowed,
    /** alice's revocation. It does not wait for the peers. */
    revoke: () => { stores.alice.revoke(peers.bob.podId, kind.scopes).catch(() => {}) },
  }
}
const resourceOf = (kind) => (kind === KINDS.MeshKv ? 'kv:shared' : 's3:shared')
const isLog = (data) => data.type === 'grant-log'

for (const [name, kind] of Object.entries(KINDS)) {
  describe(`${name}: entries of a peer whose access was revoked`, () => {
    it('one far ahead that only carol has: what alice writes afterwards counts at carol', async (t) => {
      const { stores, bobSends, revoke, revoked } = await rig(t, kind)
      await kind.set(stores.alice, 'j', 'old')
      await waitFor(async () => (await kind.get(stores.carol, 'j')) === 'old', 'the first value')
      await bobSends('carol', { j: { value: 'bob', timestamp: Date.now() + FAR }, k: { timestamp: Date.now() + FAR, tombstone: true }, l: { value: 'bob', timestamp: Date.now() + FAR } })
      await waitFor(async () => (await kind.keys(stores.carol)).includes('l'), "bob's entries")
      revoke()
      await waitFor(() => revoked('carol'), 'the revocation')
      for (const key of ['j', 'k', 'l']) await kind.set(stores.alice, key, 'alice')
      for (const key of ['j', 'k', 'l']) await waitFor(async () => (await kind.get(stores.carol, key)) === 'alice', `${key} at carol`)
      await kind.remove(stores.alice, 'l')
      await waitFor(async () => String(await kind.keys(stores.carol)) === 'j,k', 'the deletion')
    })

    it('the same when carol hears of the revocation only after the writes, and nothing is sent afterwards', async (t) => {
      const { bus, peers, stores, bobSends, revoke, revoked } = await rig(t, kind)
      await bobSends('carol', { j: { value: 'bob', timestamp: Date.now() + FAR }, k: { timestamp: Date.now() + FAR, tombstone: true } })
      await waitFor(async () => (await kind.keys(stores.carol)).includes('j'), "bob's entries")
      bus.hold = (from, to, data) => to === peers.carol.podId && isLog(data)
      revoke()
      await waitFor(() => revoked('alice'), 'the revocation')
      for (const key of ['j', 'k']) await kind.set(stores.alice, key, 'alice')
      await new Promise((r) => setTimeout(r, 300))
      assert.equal(revoked('carol'), false)
      assert.deepEqual(await kind.keys(stores.carol), ['j'])
      bus.hold = (from, to, data) => to === peers.carol.podId && !isLog(data) && data.type === kind.message({}).type
      const { hold } = bus
      bus.release()
      bus.hold = hold
      for (const key of ['j', 'k']) await waitFor(async () => (await kind.get(stores.carol, key)) === 'alice', `${key} at carol`)
    })

    it('an entry from before the revocation stays, and so does one after it until another comes', async (t) => {
      const { stores, bobSends, revoke, revoked } = await rig(t, kind)
      const start = Date.now()
      await bobSends('carol', { before: { value: 'bob', timestamp: start }, after: { value: 'bob', timestamp: start + FAR } })
      await waitFor(async () => (await kind.keys(stores.carol)).length === 2, "bob's entries")
      revoke()
      await waitFor(() => revoked('carol'), 'the revocation')
      await kind.set(stores.alice, 'other', 'alice')
      await waitFor(async () => (await kind.keys(stores.carol)).length === 3, "alice's entry")
      assert.deepEqual(await kind.keys(stores.carol), ['after', 'before', 'other'])
    })

    it('carol can write the key herself, and a write counts when the clock of the admin that revoked is ahead', async (t) => {
      const { peers, stores, bobSends, revoke, revoked } = await rig(t, kind)
      await bobSends('carol', { j: { value: 'bob', timestamp: Date.now() + FAR }, k: { value: 'bob', timestamp: Date.now() + 5 * MINUTE } })
      await waitFor(async () => (await kind.keys(stores.carol)).length === 2, "bob's entries")
      const real = Date.now
      Date.now = () => real() + 10 * MINUTE
      try {
        revoke()
        await waitFor(() => revoked('alice'), 'the revocation')
      } finally { Date.now = real }
      await waitFor(() => revoked('carol'), 'the revocation')
      await kind.set(stores.carol, 'j', 'carol')
      assert.equal(await kind.get(stores.carol, 'j'), 'carol')
      await kind.set(stores.alice, 'k', 'alice') // bob's is from before the revocation, and later than alice's clock
      await waitFor(async () => (await kind.get(stores.carol, 'k')) === 'alice', "alice's write")
      assert.ok(peers.carol)
    })

    it('what waits because it is too far ahead is dropped with the access: a new grant does not bring it back', async (t) => {
      const { peers, stores, bobSends, revoke, revoked } = await rig(t, kind)
      const soon = Date.now() + MAX_AHEAD_MS + 1500
      await bobSends('carol', { soon: { value: 'bob', timestamp: soon }, now: { value: 'bob', timestamp: Date.now() } })
      await waitFor(async () => (await kind.keys(stores.carol)).includes('now'), "bob's other entry")
      revoke()
      await waitFor(() => revoked('carol'), 'the revocation')
      stores.alice.grant(peers.bob.podId, kind.scopes).catch(() => {})
      await waitFor(() => !revoked('carol'), 'the new grant')
      assert.ok(Date.now() + MAX_AHEAD_MS < soon, 'too slow to tell')
      await new Promise((r) => setTimeout(r, soon - MAX_AHEAD_MS - Date.now() + 300))
      assert.deepEqual(await kind.keys(stores.carol), ['now'])
    })

    it('a writer that still has access: revoke it, then write; it can be granted access again', async (t) => {
      const { peers, stores, bobSends, revoked } = await rig(t, kind)
      await bobSends('carol', { j: { value: 'bob', timestamp: Date.now() + FAR } })
      await waitFor(async () => (await kind.keys(stores.carol)).length === 1, "bob's entry")
      await kind.set(stores.alice, 'j', 'alice')
      await new Promise((r) => setTimeout(r, 200))
      assert.notEqual(await kind.get(stores.carol, 'j'), 'alice')
      stores.alice.revoke(peers.bob.podId, kind.scopes).catch(() => {})
      // alice's write from before the revocation counts now.
      await waitFor(async () => (await kind.get(stores.carol, 'j')) === 'alice', "alice's write")
      stores.alice.grant(peers.bob.podId, kind.scopes).catch(() => {})
      await waitFor(() => !revoked('carol'), 'the new grant')
      await bobSends('carol', { n: { value: 'bob', timestamp: Date.now() + 1000 } })
      await waitFor(async () => (await kind.keys(stores.carol)).includes('n'), 'an entry with the new grant')
      assert.equal(await kind.get(stores.carol, 'j'), 'alice')
    })

    it('whatever the order and the delays, all have what alice wrote last', async (t) => {
      const seed = Number(process.env.REVOKE_SEED ?? 1)
      for (let round = 0; round < Number(process.env.REVOKE_ROUNDS ?? 4); round += 1) {
        let state = seed * 1000 + round + 1
        const random = (n) => { state = (state * 48271) % 2147483647; return state % n }
        const { stores, bobSends, revoke, revoked } = await rig(t, kind, { delay: () => random(3) * 5 })
        const keys = ['a', 'b', 'c', 'd']
        const last = {}
        const revokeAt = random(12)
        for (let step = 0; step < 14; step += 1) {
          if (step === revokeAt) revoke()
          else if (random(2)) await bobSends(random(3) ? 'carol' : 'alice', { [keys[random(4)]]: { value: 'bob', timestamp: Date.now() + [0, 2000, MINUTE, FAR][random(4)], tombstone: random(4) === 0 } })
          else { const key = keys[random(4)]; await kind.set(stores.alice, key, `alice ${step}`) }
          if (random(2)) await new Promise((r) => setTimeout(r, random(20)))
        }
        await waitFor(() => revoked('alice'), 'the revocation')
        for (const key of keys) if (random(4)) { last[key] = `last ${key}`; await kind.set(stores.alice, key, last[key]) } else { last[key] = undefined; await kind.remove(stores.alice, key) }
        for (const store of Object.values(stores)) {
          for (const key of keys) await waitFor(async () => (await kind.get(store, key)) === last[key], `round ${round}: ${key} is ${last[key]}`)
        }
      }
    })
  })
}

describe('CloudStorage: entries of a revoked peer, on a storage with several stores', () => {
  const kind = KINDS.CloudStorage

  it('a second tab that does not know of the revocation does not bring the entry back, and neither does a restart', async (t) => {
    const bus = createBus()
    const [alice, bob, carol] = [await createPeer('alice'), await createPeer('bob'), await createPeer('carol')]
    for (const a of [alice, bob, carol]) for (const b of [alice, bob, carol]) if (a !== b) { a.registry.addPeer(b.podId); a.registry.connect(b.podId) }
    const dbName = `entries-after-revoke-tabs-${count += 1}`
    const a = kind.open(bus.nodeFor(alice), `${dbName}-a`)
    const first = kind.open(bus.nodeFor(carol), dbName)
    // The other tab has no connection of its own.
    const second = kind.open(createBus().nodeFor(carol), dbName)
    const open = new Set([a, first, second])
    t.after(async () => { for (const store of open) await store.close() })
    await a.becomeAdmin()
    const bobsNode = confirming(bus.nodeFor(bob))
    await a.grant(bob.podId, ALL)
    await a.grant(carol.podId, ALL)
    await bobsNode.sendTo(carol.podId, kind.message({ j: { value: kind.value(), timestamp: Date.now() + FAR, nodeId: bob.podId, tombstone: false } }))
    await waitFor(async () => (await kind.keys(first)).includes('j'), "bob's entry")
    await second.put('x', 'second') // reads the storage, bob's entry too
    assert.deepEqual(await kind.keys(second), ['j', 'x'])
    await a.revoke(bob.podId, ALL)
    await a.put('j', 'alice')
    await waitFor(async () => (await kind.get(first, 'j')) === 'alice', "alice's write")
    await second.put('y', 'second')
    await first.put('z', 'first')
    for (const store of [first, second]) {
      assert.equal(await kind.get(store, 'j'), 'alice')
      await store.close()
      open.delete(store)
    }
    const again = kind.open(createBus().nodeFor(carol), dbName)
    open.add(again)
    assert.equal(await kind.get(again, 'j'), 'alice')
    assert.deepEqual(await kind.keys(again), ['j', 'x', 'y', 'z'])
  })
})

describe('createEntryOrder()', () => {
  const now = Date.now()
  const revocations = { at: (id) => ({ bob: now, wrong: now + 3 * MAX_AHEAD_MS, never: -Infinity })[id], last: () => now + 10 * MINUTE }
  const { isNewer, nextTimestamp } = createEntryOrder({ self: 'me', revocations })
  const reg = (nodeId, offset) => ({ nodeId, timestamp: now + offset })

  it('is one order, whichever two are compared first', () => {
    const all = ['alice', 'bob', 'me', 'wrong', 'never'].flatMap((id) => [-5000, 0, 1, 5000, FAR, 5 * MAX_AHEAD_MS].map((offset) => reg(id, offset)))
    for (const a of all) for (const b of all) {
      if (a !== b) assert.notEqual(isNewer(a, b), isNewer(b, a))
      for (const c of all) if (isNewer(a, b) && isNewer(b, c)) assert.ok(isNewer(a, c))
    }
  })

  it('puts what was written after the revocation last, and no entry of others or of its own', () => {
    assert.ok(isNewer(reg('alice', -5000), reg('bob', 1)))
    assert.ok(isNewer(reg('bob', 0), reg('alice', -5000)))
    assert.ok(isNewer(reg('alice', -5000), reg('wrong', -4000)))
    assert.ok(isNewer(reg('alice', -5000), reg('never', -4000)))
    assert.ok(isNewer(reg('me', 1), reg('alice', 0)))
  })

  it('gives a write a time after the entry it replaces and after the last revocation', () => {
    assert.equal(nextTimestamp(), now + 10 * MINUTE + 1)
    assert.equal(nextTimestamp(reg('bob', 20 * MINUTE)), now + 20 * MINUTE + 1)
    assert.ok(createEntryOrder().nextTimestamp() - Date.now() <= 0)
    const wrong = createEntryOrder({ revocations: { at: () => undefined, last: () => now + 3 * MAX_AHEAD_MS } })
    assert.ok(wrong.nextTimestamp() - Date.now() <= 0)
  })
})

/**
 * Taking access away on a shared resource: `GrantLog` in pages, and what
 * `CloudStorage.revoke()` / `MeshKv.revoke()` do with it. Real identities,
 * registries and stores, on an in-memory bus with the message limit of a
 * WebRTC data channel, on which a peer can be disconnected.
 *
 * Run:
 *   node --import ./test/_setup-globals.mjs --test test/grant-log-revocations.test.mjs
 */

import 'fake-indexeddb/auto'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { CloudStorage, CloudStorageNotFoundError } from '../src/cloud-storage.mjs'
import { MeshKv } from '../src/mesh-kv.mjs'
import { GrantLog, createGrantLogService } from '../src/grant-log.mjs'
import { attachService } from '../src/mesh-service.mjs'
import { MAX_LINK_MESSAGE_BYTES } from '../src/internal/link-limits.mjs'
import { PeerRegistry } from '../src/peer-registry.mjs'
import { IdentityWallet, MeshIdentityManager, MeshPeerManager, TrustGraph, MeshACL } from '@johnhenry/browsermesh-core'

const enc = new TextEncoder()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function createPeer(label) {
  const wallet = new IdentityWallet({ identityManager: new MeshIdentityManager({}) })
  const { podId } = await wallet.createIdentity(label)
  return { label, podId, wallet, registry: newRegistry(podId) }
}

function newRegistry(podId) {
  return new PeerRegistry({ localPodId: podId, peerManager: new MeshPeerManager({}), trustGraph: new TrustGraph(), acl: new MeshACL({ owner: podId }) })
}

async function waitFor(fn, what, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await fn()) return
    await sleep(10)
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${what}`)
}

/** Every pair is connected until `disconnect()`. `drop(from, to, data)`: a message that is lost without an error. `wait(from, to, size)`: before one is sent. */
function createBus({ drop, wait } = {}) {
  const nodes = new Map()
  const cut = new Set()
  const pair = (a, b) => [a, b].sort().join()
  const sizes = []
  function link(a, b) {
    for (const [x, y] of [[a, b], [b, a]]) {
      x.registry.addPeer(y.podId)
      x.registry.connect(y.podId)
    }
  }
  return {
    sizes,
    node(peer) {
      const listeners = new Set()
      const node = {
        podId: peer.podId,
        wallet: peer.wallet,
        registry: peer.registry,
        on(event, cb) { if (event === 'peer:connect') peer.registry.onPeerConnect(cb) },
        off() {},
        onIncomingData(cb) { listeners.add(cb); return () => listeners.delete(cb) },
        async sendTo(to, data) {
          const size = enc.encode(JSON.stringify(data)).length
          sizes.push(size)
          if (size > MAX_LINK_MESSAGE_BYTES) throw new Error(`message of ${size} bytes is over the limit`)
          if (!nodes.has(to) || cut.has(pair(peer.podId, to))) throw new Error('no connection to the peer')
          if (drop?.(peer.podId, to, data)) return
          await wait?.(peer.podId, to, size)
          const copy = JSON.parse(JSON.stringify(data))
          queueMicrotask(() => { for (const cb of nodes.get(to).listeners) cb(peer.podId, copy) })
        },
      }
      const others = [...nodes.values()].map(({ node }) => node).filter((other) => other.podId !== peer.podId)
      nodes.set(peer.podId, { node, listeners })
      for (const other of others) if (!cut.has(pair(peer.podId, other.podId))) link(node, other)
      return node
    },
    disconnect(a, b) {
      cut.add(pair(a.podId, b.podId))
      a.registry.disconnect(b.podId)
      b.registry.disconnect(a.podId)
    },
    connect(a, b) {
      cut.delete(pair(a.podId, b.podId))
      link(a, b)
    },
  }
}

const RESOURCE = 's3:photos'
const ALL = ['read', 'list', 'write']
/** Enough records to need several messages. */
const MANY = Array.from({ length: 900 }, (_, i) => `extra-${i}`)

let db = 0
/** One store per name; the first one is the admin that granted the others `ALL`. */
async function stores(t, names, { Store = CloudStorage, bus = createBus(), many = false } = {}) {
  const out = { bus }
  for (const name of names) {
    const peer = await createPeer(name)
    const node = bus.node(peer)
    const founder = out[names[0]]?.podId ?? peer.podId
    const store = Store === MeshKv
      ? new MeshKv({ store: 'photos', node, founder })
      : new CloudStorage({ bucket: 'photos', node, founder, dbName: `revocations-${++db}`, manifestWaitMs: 1000 })
    t.after(() => store.close())
    out[name] = { ...peer, node, store, has: (who) => store.effectiveGrants().grants[who.podId] ?? [] }
  }
  const [admin, ...others] = names.map((name) => out[name])
  await admin.store.becomeAdmin()
  if (many) await admin.store.grant(admin.podId, MANY)
  for (const other of others) await admin.store.grant(other.podId, ALL)
  // The later grants, for those that came first.
  for (const other of others) await admin.store.grant(other.podId, ALL)
  for (const x of others) for (const y of others) await waitFor(() => x.has(y).length === 3, `${x.label} knows what ${y.label} may do`)
  return out
}

for (const Store of [CloudStorage, MeshKv]) {
  const put = (peer, key) => (Store === MeshKv ? peer.store.set(key, 'v') : peer.store.put(key, 'v'))
  const list = async (peer) => (Store === MeshKv ? peer.store.keys() : (await peer.store.list()).map(({ key }) => key))

  describe(`${Store.name}.grant()`, () => {
    /** alice made it, carol is an admin too, dave nothing yet. */
    async function twoAdmins(t, bus) {
      const all = await stores(t, ['alice', 'carol'], { Store, bus })
      await all.alice.store.grant(all.carol.podId, ['admin'])
      await waitFor(() => all.carol.store.effectiveGrants().admins.includes(all.carol.podId), 'carol is an admin')
      return { ...all, dave: await createPeer('dave') }
    }

    it('the other admins that are connected hear of it, whoever of them grants', async (t) => {
      const { alice, carol, dave } = await twoAdmins(t)
      const erin = await createPeer('erin')
      await carol.store.grant(dave.podId, ALL).catch(() => {}) // dave has no store
      await waitFor(() => alice.has(dave).length === 3, 'alice knows of it')
      await alice.store.grant(erin.podId, ALL).catch(() => {})
      await waitFor(() => carol.has(erin).length === 3, 'carol knows of it')
    })

    it('an admin that was away hears of it when it is back, also from an admin that did not make it', async (t) => {
      const bus = createBus()
      const { alice, carol, dave } = await twoAdmins(t, bus)
      const erin = await createPeer('erin')
      const erinNode = bus.node(erin)
      const store = Store === MeshKv
        ? new MeshKv({ store: 'photos', node: erinNode, founder: alice.podId })
        : new CloudStorage({ bucket: 'photos', node: erinNode, founder: alice.podId, dbName: `revocations-${++db}`, manifestWaitMs: 1000 })
      t.after(() => store.close())
      await alice.store.grant(erin.podId, [...ALL, 'admin'])
      await waitFor(() => carol.store.effectiveGrants().admins.includes(erin.podId), 'carol knows that erin is an admin')
      bus.disconnect(alice, carol)
      bus.disconnect(alice, erin)
      await carol.store.grant(dave.podId, ALL).catch(() => {})
      await waitFor(() => (store.effectiveGrants().grants[dave.podId] ?? []).length === 3, 'erin knows of it')
      await sleep(50)
      assert.deepEqual(alice.has(dave), [])
      bus.connect(alice, erin) // not to carol
      await waitFor(() => alice.has(dave).length === 3, 'alice knows of it')
    })

    it('an admin that did not answer is told again later', async (t) => {
      let lose = false
      const bus = createBus({ drop: (from, to, data) => lose && data.orSet !== undefined && from === names.carol && to === names.alice })
      const names = {}
      const { alice, carol, dave } = await twoAdmins(t, bus)
      Object.assign(names, { alice: alice.podId, carol: carol.podId })
      lose = true
      await carol.store.grant(dave.podId, ALL).catch(() => {})
      assert.deepEqual(alice.has(dave), [])
      lose = false
      await waitFor(() => alice.has(dave).length === 3, 'alice knows of it', 20_000)
    })

    it('a peer that is no admin is not told', async (t) => {
      const { alice, carol } = await stores(t, ['alice', 'carol'], { Store })
      const dave = await createPeer('dave')
      await alice.store.grant(dave.podId, ALL).catch(() => {})
      await sleep(100)
      assert.deepEqual(carol.has(dave), [])
    })
  })

  describe(`${Store.name}.revoke()`, () => {
    for (const many of [false, true]) {
      it(`every peer that is known is told, and has confirmed it (${many ? 'a log over the limit of one message' : 'a small log'})`, async (t) => {
        const { bus, alice, bob, carol } = await stores(t, ['alice', 'bob', 'carol'], { Store, many })
        const result = await alice.store.revoke(bob.podId, ALL)
        assert.deepEqual(result?.unconfirmed, [])
        assert.deepEqual(result.confirmed.sort(), [bob.podId, carol.podId].sort())
        for (const peer of [alice, bob, carol]) assert.deepEqual(peer.has(bob), [], peer.label)
        assert.equal(carol.has(carol).length, 3)

        await put(alice, 'after')
        await put(bob, 'from-bob').catch(() => {})
        await waitFor(async () => (await list(carol)).includes('after'), 'carol has the new object')
        await sleep(200)
        assert.ok(!(await list(bob)).includes('after'), 'bob is not sent what is stored later')
        assert.ok(!(await list(carol)).includes('from-bob'), 'carol does not take what bob writes')
        assert.ok(Math.max(...bus.sizes) <= MAX_LINK_MESSAGE_BYTES)
      })
    }

    it('counts here, and for the peers that can be told, if others cannot; the result names them', async (t) => {
      const { bus, alice, bob, carol, dave } = await stores(t, ['alice', 'bob', 'carol', 'dave'], { Store })
      bus.disconnect(alice, bob)
      bus.disconnect(alice, carol)
      const { confirmed, unconfirmed } = await alice.store.revoke(bob.podId, ALL)
      assert.deepEqual(confirmed, [dave.podId])
      assert.deepEqual(unconfirmed.map(({ peer }) => peer).sort(), [bob.podId, carol.podId].sort())
      assert.equal(unconfirmed.find(({ peer }) => peer === carol.podId).hasAccess, true)
      assert.equal(unconfirmed.find(({ peer }) => peer === bob.podId).hasAccess, false)
      assert.match(unconfirmed[0].reason, /no connection/)
      assert.deepEqual(alice.has(bob), [])
      assert.deepEqual(dave.has(bob), [])
      assert.equal(carol.has(bob).length, 3)

      // bob is back first: he is sent nothing that is stored now.
      bus.connect(alice, bob)
      await put(alice, 'after')
      await waitFor(() => bob.has(bob).length === 0, 'bob is told')
      await sleep(200)
      assert.ok(!(await list(bob)).includes('after'))

      bus.connect(alice, carol)
      await waitFor(() => carol.has(bob).length === 0, 'carol is told when it connects')
    })

    it('an admin that granted a peer stops sending to it when another admin revokes it, and passes the revocation on', async (t) => {
      const { bus, alice, bob, carol, dave } = await stores(t, ['alice', 'bob', 'carol', 'dave'], { Store })
      await alice.store.grant(dave.podId, 'admin')
      await waitFor(() => dave.store.effectiveGrants().admins.includes(dave.podId), 'dave is an admin')
      bus.disconnect(dave, carol)
      bus.disconnect(dave, bob)
      const { unconfirmed } = await dave.store.revoke(bob.podId, ALL)
      assert.ok(!unconfirmed.some(({ peer }) => peer === alice.podId))
      assert.deepEqual(alice.has(bob), [])
      await put(alice, 'after')
      await waitFor(() => carol.has(bob).length === 0, 'carol hears of it from alice')
      await sleep(200)
      assert.ok(!(await list(bob)).includes('after'))
    })

    it('a revoke() while the grant() is still being sent wins', async (t) => {
      const { alice, bob } = await stores(t, ['alice', 'bob'], { Store })
      const granted = alice.store.grant(bob.podId, ALL)
      await sleep(5)
      await alice.store.revoke(bob.podId, ALL)
      await granted
      await put(alice, 'after')
      await sleep(200)
      assert.ok(!(await list(bob)).includes('after'))
    })

    it('a grant after a revocation is told to those that were told of the revocation', async (t) => {
      const { alice, bob, carol } = await stores(t, ['alice', 'bob', 'carol'], { Store })
      await alice.store.revoke(bob.podId, ALL)
      await alice.store.grant(bob.podId, ['read'])
      await waitFor(() => carol.has(bob).length === 1, 'carol knows that bob may read again')
    })

    it('a peer that takes the revocation and says nothing is not reported as told', { timeout: 20_000 }, async (t) => {
      let silent = null
      const bus = createBus({ drop: (from, to, data) => from === silent && data.answer !== undefined })
      const { alice, bob, carol } = await stores(t, ['alice', 'bob', 'carol'], { Store, bus })
      // As 0.31.0 does: it never answered.
      silent = carol.podId
      const { confirmed, unconfirmed } = await alice.store.revoke(bob.podId, ALL)
      assert.deepEqual(confirmed, [bob.podId])
      assert.deepEqual(unconfirmed.map(({ peer }) => peer), [carol.podId])
      assert.deepEqual(carol.has(bob), [])
    })

    it('a peer that loses `write` only is still sent what it may read', async (t) => {
      const { alice, bob, carol } = await stores(t, ['alice', 'bob', 'carol'], { Store })
      await alice.store.revoke(bob.podId, 'write')
      for (const peer of [alice, bob, carol]) assert.equal(peer.has(bob).length, 2)
      await put(alice, 'after')
      await waitFor(async () => (await list(bob)).includes('after'), 'bob has the new object')
    })

    it('an admin that is removed is known as removed by every peer, and what it signs afterwards has no effect', async (t) => {
      const { bus, alice, bob, carol } = await stores(t, ['alice', 'bob', 'carol'], { Store, many: true })
      await alice.store.grant(bob.podId, 'admin')
      await waitFor(() => bob.store.effectiveGrants().admins.includes(bob.podId), 'bob is an admin')
      bus.disconnect(alice, bob) // bob is not told
      const { unconfirmed } = await alice.store.revoke(bob.podId, 'admin')
      assert.deepEqual(unconfirmed.map(({ peer }) => peer), [bob.podId])
      const mallory = await createPeer('mallory')
      await bob.store.grant(mallory.podId, 'read').catch(() => {}) // it cannot be sent to mallory
      await bob.store.grant(carol.podId, 'delete')
      await sleep(200)
      assert.deepEqual(carol.store.effectiveGrants().admins, [alice.podId])
      assert.deepEqual(carol.has(mallory), [])
      assert.equal(carol.has(carol).length, 3)
    })

    it('rejects, and stops nothing, if this peer may not revoke', async (t) => {
      const { alice, bob, carol } = await stores(t, ['alice', 'bob', 'carol'], { Store })
      await assert.rejects(() => bob.store.revoke(carol.podId, ALL), /not a current admin/)
      assert.equal(alice.has(carol).length, 3)
    })
  })
}

for (const Store of [CloudStorage, MeshKv]) {
  it(`${Store.name}: an event names an admin that has never answered, once`, { timeout: 90_000 }, async (t) => {
    const bus = createBus()
    const { alice } = await stores(t, ['alice'], { Store, bus })
    const bob = await createPeer('bob')
    const bobsNode = bus.node(bob) // connected, and no store is open there
    const told = []
    alice.store.on(`${Store === MeshKv ? 'mesh-kv' : 'cloud-storage'}:admin-not-told`, (data) => told.push(data))
    await alice.store.grant(bob.podId, ['read', 'write', 'admin']).catch(() => {})
    await alice.store.grant('someone', 'read').catch(() => {})
    await waitFor(() => told.length > 0, 'the event', 40_000)
    await alice.store.grant('another', 'read').catch(() => {})
    await sleep(15_000)
    assert.deepEqual(told, [{ ...(Store === MeshKv ? { storeId: 'photos' } : { bucket: 'photos' }), to: bob.podId, neverAnswered: true }])

    // It gets everything once its store is open.
    const store = Store === MeshKv
      ? new MeshKv({ store: 'photos', node: bobsNode, founder: alice.podId })
      : new CloudStorage({ bucket: 'photos', node: bobsNode, founder: alice.podId, dbName: `revocations-${++db}`, manifestWaitMs: 1000 })
    t.after(() => store.close())
    await waitFor(() => store.effectiveGrants().grants.another, 'bob has the log', 20_000)
  })
}

for (const Store of [CloudStorage, MeshKv]) {
  it(`${Store.name}: an admin is told when another one grants again what it has revoked, and a grant that did not know of that does not count`, async (t) => {
    const { bus, alice, bob, carol } = await stores(t, ['alice', 'bob', 'carol'], { Store })
    await alice.store.grant(carol.podId, 'admin')
    await waitFor(() => carol.has(carol).length === 4, 'carol is an admin')
    const told = []
    const prefix = Store === MeshKv ? 'mesh-kv' : 'cloud-storage'
    for (const peer of [alice, carol]) peer.store.on(`${prefix}:revocation-overridden`, (data) => told.push([peer.label, data]))
    const heldBack = []
    for (const peer of [alice, carol]) peer.store.on(`${prefix}:grant-held-back`, (data) => heldBack.push([peer.label, data]))

    // alice's clock is ahead, and carol does not hear of her grant. (It was revoked before, so that it changes something.)
    await alice.store.revoke(bob.podId, 'write')
    await waitFor(() => carol.has(bob).length === 2, 'carol knows that')
    bus.disconnect(alice, carol)
    bus.disconnect(bob, carol)
    const { now } = Date
    t.mock.method(Date, 'now', () => now() + 60_000)
    await alice.store.grant(bob.podId, 'write').catch(() => {}) // carol is not connected
    t.mock.restoreAll()
    await carol.store.revoke(bob.podId, ['write', 'list']).catch(() => {})
    assert.deepEqual(told, [])
    bus.connect(alice, carol)
    const name = Store === MeshKv ? { storeId: 'photos' } : { bucket: 'photos' }
    // alice granted without knowing of it. Her clock does not matter.
    await waitFor(() => heldBack.some(([label]) => label === 'alice'), 'alice is told')
    await waitFor(() => alice.has(bob).length === 1, 'alice knows the revocation')
    assert.deepEqual(heldBack.find(([label]) => label === 'alice'), ['alice', { ...name, pubKey: bob.podId, scopes: ['write'], by: [alice.podId] }])
    assert.equal(carol.has(bob).length, 1)
    assert.deepEqual(told, [])
    await alice.store.grant(bob.podId, 'write').catch(() => {}) // now she does
    await waitFor(() => told.length > 0, 'carol is told')
    assert.deepEqual(told, [['carol', { ...name, pubKey: bob.podId, scopes: ['write'], by: [alice.podId] }]])
    assert.equal(carol.has(bob).includes(`${carol.has(bob)[0].split(':').slice(0, 2).join(':')}:write`), true)

    // Again, now that the grant is known.
    bus.connect(bob, carol)
    await carol.store.revoke(bob.podId, 'write')
    await waitFor(() => alice.has(bob).every((scope) => !scope.endsWith(':write')), 'the revocation holds')
    assert.equal(told.length, 1)
    // A grant that is made here is no surprise.
    await carol.store.grant(bob.podId, 'write')
    assert.equal(told.length, 1)
  })
}

for (const Store of [CloudStorage, MeshKv]) {
  it(`${Store.name}: an admin that was removed is told that its revocation does not count, and of no newer grant`, async (t) => {
    const { bus, alice, bob, carol } = await stores(t, ['alice', 'bob', 'carol'], { Store })
    await alice.store.grant(carol.podId, 'admin')
    await waitFor(() => carol.has(carol).length === 4, 'carol is an admin')
    const told = []
    const prefix = Store === MeshKv ? 'mesh-kv' : 'cloud-storage'
    for (const event of ['overridden', 'ignored']) carol.store.on(`${prefix}:revocation-${event}`, (data) => told.push([event, data]))

    bus.disconnect(alice, carol)
    bus.disconnect(bob, carol)
    await alice.store.revoke(carol.podId, 'admin').catch(() => {})
    await sleep(600) // later than that, also with the random part of the times
    await carol.store.revoke(bob.podId, 'write').catch(() => {})
    assert.equal(carol.has(bob).length, 2)
    bus.connect(alice, carol)
    await alice.store.grant(bob.podId, 'read').catch(() => {}) // sends the log
    await waitFor(() => told.length > 0, 'carol is told')
    const name = Store === MeshKv ? { storeId: 'photos' } : { bucket: 'photos' }
    assert.deepEqual(told, [['ignored', { ...name, pubKey: bob.podId, scopes: ['write'] }]])
    assert.equal(carol.has(bob).length, 3)
  })
}

it('GrantLog: who overrode a revocation is the one whose grant counts', async (t) => {
  const [alice, carol, mallory, bob] = await Promise.all(['alice', 'carol', 'mallory', 'bob'].map(createPeer))
  const changes = []
  const log = ({ wallet, podId }, onGrantChange) => new GrantLog({ resource: 's3:photos', wallet, localPodId: podId, founder: alice.podId, registry: { grantCapabilities() {}, revokeCapabilities() {} }, onGrantChange })
  const logs = { alice: log(alice), mallory: log(mallory), carol: log(carol, (change) => changes.push(change)) }
  await logs.alice.bootstrapAdmin()
  for (const { podId } of [carol, mallory]) await logs.alice.grant(podId, 'admin')
  await logs.alice.grant(bob.podId, 'write')
  for (const name of ['carol', 'mallory']) await logs[name].mergeRemote(logs.alice.toJSON())
  await logs.carol.revoke(bob.podId, 'write')
  for (const name of ['alice', 'mallory']) await logs[name].mergeRemote(logs.carol.toJSON())

  const { now } = Date
  const at = (ms) => { t.mock.restoreAll(); t.mock.method(Date, 'now', () => now() + ms) }
  at(10_000)
  await logs.alice.revoke(mallory.podId, 'admin')
  at(20_000)
  await logs.alice.grant(bob.podId, 'write')
  at(30_000)
  await logs.mallory.grant(bob.podId, 'write') // the newest, but mallory is no admin any more
  t.mock.restoreAll()
  const both = [logs.alice, logs.mallory].flatMap((one) => one.toJSON().elements)
  changes.length = 0
  await logs.carol.mergeRemote({ elements: both, tombstones: [] })
  const change = changes.find(({ pubKey }) => pubKey === bob.podId)
  assert.deepEqual(change.overridden, [{ scope: 's3:photos:write', by: alice.podId }])
  assert.deepEqual(change.ignored, [])
})

describe('CloudStorage: what a revoked peer that still has the key can read', () => {
  it('not what another admin stores later, nor an object that it had not fetched', async (t) => {
    const { alice, bob, carol } = await stores(t, ['alice', 'bob', 'carol'])
    await alice.store.grant(bob.podId, 'replica')
    await alice.store.grant(carol.podId, 'admin')
    await waitFor(() => carol.store.effectiveGrants().admins.includes(carol.podId), 'carol is an admin')
    await alice.store.put('before', 'secret')
    await waitFor(async () => (await list(bob)).includes('before'), 'bob has the entry')
    await alice.store.revoke(bob.podId, [...ALL, 'replica'])

    await carol.store.put('later', 'secret')
    await sleep(100)
    assert.ok(!(await list(bob)).includes('later'))
    await assert.rejects(bob.store.get('later', { manifestWaitMs: 300 }), CloudStorageNotFoundError)
  })

  it('an object whose entry it has is refused by every peer that was told', async (t) => {
    const { alice, bob, carol } = await stores(t, ['alice', 'bob', 'carol'])
    await alice.store.put('before', 'secret')
    await waitFor(async () => (await list(bob)).includes('before'), 'bob has the entry')
    await carol.store.get('before') // carol has the data now, bob has not
    await alice.store.revoke(bob.podId, ALL)
    await assert.rejects(bob.store.get('before', { manifestWaitMs: 300 }))
  })

  const list = async (peer) => (await peer.store.list()).map(({ key }) => key)
})

describe('the grant-log service', () => {
  function attach(node, opts = {}) {
    let api
    const handle = attachService(node, null, createGrantLogService({ resource: RESOURCE, onReady: (a) => { api = a }, ...opts }))
    return { api, handle }
  }

  it('a peer that was restarted is told again when it connects', async (t) => {
    const bus = createBus()
    const [alice, bob, carol] = await Promise.all(['alice', 'bob', 'carol'].map(createPeer))
    const a = attach(bus.node(alice))
    let c = attach(bus.node(carol))
    t.after(() => { a.handle.teardown(); c.handle.teardown() })
    await a.api.bootstrapAdmin()
    await a.api.grant(bob.podId, ALL)
    await a.api.grant(carol.podId, ALL)
    await a.api.syncWith(carol.podId)
    await a.api.revoke(bob.podId, ALL)
    assert.deepEqual((await a.api.revocationsConfirmed()).confirmed, [carol.podId])

    bus.disconnect(alice, carol)
    await c.handle.teardown()
    const again = { ...carol, registry: newRegistry(carol.podId) }
    const node = bus.node(again)
    c = attach(node)
    bus.connect(alice, again)
    await waitFor(() => c.api.effective().admins.length === 1, 'carol is told again')
    const revoked = c.api.toJSON().elements.map(({ element }) => JSON.parse(element)).filter(({ action, pubKey }) => action === 'revoke' && pubKey === bob.podId)
    assert.equal(revoked.length, 3)
  })

  it('closing the service confirms nothing', async () => {
    const bus = createBus({ drop: (_from, _to, data) => data.answer !== undefined })
    const [alice, bob] = await Promise.all(['alice', 'bob'].map(createPeer))
    const a = attach(bus.node(alice))
    const b = attach(bus.node(bob))
    await a.api.bootstrapAdmin()
    await a.api.grant(bob.podId, ALL)
    await a.api.revoke(bob.podId, ALL)
    const result = a.api.revocationsConfirmed()
    a.handle.teardown()
    b.handle.teardown()
    const { confirmed, unconfirmed } = await result
    assert.deepEqual(confirmed, [])
    assert.equal(unconfirmed.length, 1)
  })

  it('a page is not confirmed if one before it is missing, and is sent again', async (t) => {
    let lost = 0
    const bus = createBus({ drop: (_from, _to, data) => data.page?.n > 1 && data.page.i === 1 && lost++ < 1 })
    const [alice, bob, carol] = await Promise.all(['alice', 'bob', 'carol'].map(createPeer))
    const a = attach(bus.node(alice))
    const c = attach(bus.node(carol))
    t.after(() => { a.handle.teardown(); c.handle.teardown() })
    await a.api.bootstrapAdmin()
    await a.api.grant(bob.podId, MANY)
    await a.api.grant(carol.podId, ALL)
    await a.api.syncWith(carol.podId).catch(() => {})
    await a.api.revoke(bob.podId, MANY)
    await a.api.revocationsConfirmed()
    await waitFor(async () => (await a.api.revocationsConfirmed()).confirmed.includes(carol.podId), 'carol confirms', 30_000)
    assert.equal(c.api.effective().grants[bob.podId], undefined)
    assert.ok(lost > 0)
  })

  it('a hostile answer confirms nothing for another peer or another page', async (t) => {
    const bus = createBus()
    const [alice, bob, carol] = await Promise.all(['alice', 'bob', 'carol'].map(createPeer))
    const a = attach(bus.node(alice))
    t.after(() => a.handle.teardown())
    const bobNode = bus.node(bob)
    const carolNode = bus.node(carol)
    bobNode.onIncomingData((from, data) => { // answers for carol, and with an invented id
      if (!data.page) return
      for (const id of [data.page.id, 'x', undefined, {}]) bobNode.sendTo(from, { ...data, orSet: undefined, page: undefined, answer: { id, i: 7, epoch: {} } })
    })
    const seen = []
    carolNode.onIncomingData((_from, data) => { if (data.page) { seen.push(data.page.id); bobNode.sendTo(alice.podId, { type: data.type, resource: RESOURCE, answer: { id: data.page.id, i: 0, epoch: 'e' } }) } })
    await a.api.bootstrapAdmin()
    for (const peer of [bob, carol]) await a.api.grant(peer.podId, ALL)
    await a.api.revoke(bob.podId, ALL)
    const { confirmed } = await a.api.revocationsConfirmed()
    assert.ok(seen.length > 0)
    assert.deepEqual(confirmed, [])
  })
})

describe('the grant-log service: transfers at the same time, a reopened store, another admin identity', () => {
  function attach(node, opts = {}) {
    let api
    const handle = attachService(node, null, createGrantLogService({ resource: RESOURCE, onReady: (a) => { api = a }, ...opts }))
    return { ...api, handle }
  }
  const revocations = (api) => api.toJSON().elements.map(({ element }) => JSON.parse(element)).filter(({ action }) => action === 'revoke')
  const scopes = (...actions) => actions.map((action) => `${RESOURCE}:${action}`)

  async function setup(t, labels, opts = {}) {
    const bus = createBus(opts)
    const out = { bus }
    for (const label of labels) {
      const peer = await createPeer(label)
      const node = bus.node(peer)
      const founder = out[labels[0]]?.podId ?? peer.podId
      const open = () => {
        const api = attach(node, { founder })
        t.after(() => api.handle.teardown())
        return api
      }
      out[label] = { ...peer, node, open, api: open() }
    }
    await out[labels[0]].api.bootstrapAdmin()
    return out
  }

  it('two grants at once, of a log in several pages, both arrive', async (t) => {
    const { alice, bob } = await setup(t, ['alice', 'bob'])
    await alice.api.grant(alice.podId, MANY)
    await Promise.all(['read', 'write'].map(async (scope) => {
      await alice.api.grant(bob.podId, scope)
      await alice.api.syncWith(bob.podId)
    }))
    assert.deepEqual(bob.api.effective().grants[bob.podId]?.sort(), scopes('read', 'write'))
  })

  it('two services of one pod send their logs at the same time', async (t) => {
    const { alice, bob } = await setup(t, ['alice', 'bob'])
    const second = alice.open()
    await second.bootstrapAdmin()
    for (const [api, scope] of [[alice.api, 'read'], [second, 'write']]) {
      await api.grant(alice.podId, MANY)
      await api.grant(bob.podId, scope)
    }
    await Promise.all([alice.api.syncWith(bob.podId), second.syncWith(bob.podId)])
    assert.deepEqual(bob.api.effective().grants[bob.podId]?.sort(), scopes('read', 'write'))
  })

  it('syncWith() sends the log again if the peer does not take it, and rejects if it never does', async (t) => {
    const ids = new Set()
    let refusals = 0
    const { alice, bob } = await setup(t, ['alice', 'bob'], {
      drop: (_from, _to, data) => {
        if (data.page) ids.add(data.page.id)
        if (data.answer && refusals-- > 0) data.answer.taken = false
        return false
      },
    })
    await alice.api.grant(alice.podId, MANY)
    await alice.api.grant(bob.podId, 'read')
    refusals = 1
    await alice.api.syncWith(bob.podId)
    assert.equal(ids.size, 2)
    assert.deepEqual(bob.api.effective().grants[bob.podId], scopes('read'))
    refusals = Infinity
    await assert.rejects(alice.api.syncWith(bob.podId), { code: 'GRANT_LOG_NOT_CONFIRMED' })
  })

  it('a peer that answered before and does not any more: syncWith() rejects', { timeout: 20_000 }, async (t) => {
    const { alice, bob } = await setup(t, ['alice', 'bob'])
    await alice.api.grant(bob.podId, 'read')
    await alice.api.syncWith(bob.podId)
    await bob.api.handle.teardown()
    await alice.api.grant(bob.podId, 'write')
    await assert.rejects(alice.api.syncWith(bob.podId), { code: 'GRANT_LOG_NOT_CONFIRMED' })
  })

  it('a grant that is being sent while the peer connects again, with a revocation to be told, arrives', async (t) => {
    const { bus, alice, bob, carol } = await setup(t, ['alice', 'bob', 'carol'])
    await alice.api.grant(alice.podId, MANY)
    await alice.api.grant(carol.podId, ALL)
    await alice.api.grant(bob.podId, 'read')
    await alice.api.syncWith(bob.podId)
    await alice.api.revoke(carol.podId, ALL)
    await alice.api.revocationsConfirmed()
    await alice.api.grant(bob.podId, 'write')
    const syncing = alice.api.syncWith(bob.podId)
    await sleep(0)
    bus.disconnect(alice, bob)
    bus.connect(alice, bob)
    await syncing
    assert.deepEqual(bob.api.effective().grants[bob.podId]?.sort(), scopes('read', 'write'))
    assert.ok((await alice.api.revocationsConfirmed()).confirmed.includes(bob.podId))
  })

  /** How long after alice's revocation bob no longer thinks that carol may read. */
  async function timeToRevoke({ alice, bob, carol }) {
    const start = performance.now()
    await alice.api.revoke(carol.podId, 'read')
    await waitFor(() => !bob.api.effective().grants[carol.podId]?.includes(`${RESOURCE}:read`), 'bob has the revocation', 30_000)
    return performance.now() - start
  }

  it('a revocation does not wait for the grants that are being sent: a slow link', { timeout: 60_000 }, async (t) => {
    // One message at a time, 1 MB/s.
    let slow = false
    let link = Promise.resolve()
    const pages = new Set()
    const peers = await setup(t, ['alice', 'bob', 'carol'], {
      drop: (_from, _to, data) => { if (slow && data.page?.n > 2) pages.add(data.page.i); return false },
      wait: (from, to, size) => {
        if (!slow || from !== peers.alice.podId || to !== peers.bob.podId) return undefined
        link = link.then(() => sleep(size / 1000))
        return link
      },
    })
    const { alice, bob, carol } = peers
    await alice.api.grant(carol.podId, 'read')
    await alice.api.syncWith(bob.podId)
    slow = true
    const alone = await timeToRevoke(peers)
    await alice.api.grant(carol.podId, 'read')
    await alice.api.syncWith(bob.podId)
    await alice.api.grant(alice.podId, Array.from({ length: 5000 }, (_, i) => `x${i}`))
    await alice.api.grant(bob.podId, 'read')
    pages.clear()
    const granting = alice.api.syncWith(bob.podId)
    await waitFor(() => pages.size > 0, 'the transfer has begun')
    const behindGrant = await timeToRevoke(peers)
    const sent = pages.size
    await granting
    assert.ok(pages.size > sent + 2, `${sent} of ${pages.size} pages when bob had the revocation (${behindGrant} ms, alone ${alone} ms)`)
    assert.ok(sent <= 3, `only the page that was on its way: ${sent}`)
    assert.deepEqual(bob.api.effective().grants[bob.podId], scopes('read'))
    assert.equal(bob.api.effective().grants[carol.podId], undefined)
  })

  for (const [name, answersFirst] of [['a peer that never answers (0.31.0)', false], ['a peer whose answers stop, with 20 grants waiting', true]]) {
    it(`a revocation does not wait for the grants that are being sent: ${name}`, { timeout: 60_000 }, async (t) => {
      let mute = !answersFirst
      const peers = await setup(t, ['alice', 'bob', 'carol'], { drop: (from, _to, data) => mute && data.answer !== undefined && from === peers.bob.podId })
      const { alice, bob, carol } = peers
      await alice.api.grant(carol.podId, ALL)
      await alice.api.syncWith(bob.podId)
      await alice.api.grant(alice.podId, Array.from({ length: 5000 }, (_, i) => `x${i}`))
      mute = true
      let done = false
      const granting = Promise.allSettled(Array.from({ length: 20 }, async (_, i) => {
        await alice.api.grant(bob.podId, `g${i}`)
        await alice.api.syncWith(bob.podId)
      })).then(() => { done = true })
      await sleep(100)
      // A page takes a moment to check. The grants wait for answers 10 s, or 0.5 s for each of about 20 pages.
      assert.ok(await timeToRevoke(peers) < 5000)
      assert.equal(done, false)
      // The next ones do not wait until the first one is confirmed.
      for (const scope of ['list', 'write']) {
        const start = performance.now()
        await alice.api.revoke(carol.podId, scope)
        await waitFor(() => !bob.api.effective().grants[carol.podId]?.includes(`${RESOURCE}:${scope}`), `bob has the revocation of ${scope}`)
        assert.ok(performance.now() - start < 5000)
      }
      assert.ok((await alice.api.revocationsConfirmed()).unconfirmed.some(({ peer }) => peer === bob.podId))
      alice.api.handle.teardown()
      await granting
    })
  }

  for (const count of [5, 6, 12]) {
    it(`${count} open stores of one pod send a log of several pages at the same time, also when the peer opens its store again`, { timeout: 120_000 }, async (t) => {
      const { alice, bob } = await setup(t, ['alice', 'bob'])
      const all = [alice.api, ...Array.from({ length: count - 1 }, () => alice.open())]
      for (const [i, api] of all.entries()) {
        await api.bootstrapAdmin()
        await api.grant(alice.podId, MANY.map((scope) => `${i}-${scope}`))
        await api.grant(bob.podId, `store-${i}`)
      }
      await Promise.all(all.map((api) => api.syncWith(bob.podId)))
      const want = scopes(...all.map((_, i) => `store-${i}`)).sort()
      assert.deepEqual(bob.api.effective().grants[bob.podId]?.sort(), want)

      await bob.api.handle.teardown()
      const again = bob.open()
      await waitFor(() => again.effective().grants[bob.podId]?.length === count, 'every store has sent its log again', 60_000)
    })
  }

  it('a store that was opened again on the same node asks for the log', async (t) => {
    const { alice, bob, carol } = await setup(t, ['alice', 'bob', 'carol'])
    await alice.api.grant(bob.podId, ALL)
    await alice.api.grant(carol.podId, ALL)
    await alice.api.syncWith(carol.podId)
    await alice.api.revoke(bob.podId, ALL)
    await alice.api.revocationsConfirmed()
    await carol.api.handle.teardown()
    const again = carol.open()
    await waitFor(() => again.effective().grants[carol.podId]?.length === 3, 'carol has the log again')
    assert.equal(revocations(again).length, 3)
  })

  it('a store that was opened again is not reported as told before it has every revocation', async (t) => {
    let asks = 0
    const { alice, bob, carol, dave } = await setup(t, ['alice', 'bob', 'carol', 'dave'], { drop: (_from, _to, data) => data.ask !== undefined && ++asks > 0 })
    for (const peer of [bob, carol, dave]) await alice.api.grant(peer.podId, 'read')
    await alice.api.syncWith(carol.podId)
    await alice.api.revoke(bob.podId, 'read')
    assert.ok((await alice.api.revocationsConfirmed()).confirmed.includes(carol.podId))
    await carol.api.handle.teardown()
    const again = carol.open()
    await alice.api.revoke(dave.podId, 'read')
    assert.ok((await alice.api.revocationsConfirmed()).confirmed.includes(carol.podId))
    assert.equal(revocations(again).length, 2)
    if (asks === 0) assert.fail('it did not ask')
  })

  it('two open stores of one pod: it is told when both have the revocations', async (t) => {
    const { alice, bob, carol, dave } = await setup(t, ['alice', 'bob', 'carol', 'dave'], { drop: (_from, _to, data) => data.ask !== undefined })
    for (const peer of [bob, carol, dave]) await alice.api.grant(peer.podId, 'read')
    await alice.api.syncWith(carol.podId)
    await alice.api.revoke(bob.podId, 'read')
    await alice.api.revocationsConfirmed()
    const late = carol.open()
    await alice.api.revoke(dave.podId, 'read')
    await alice.api.revocationsConfirmed()
    await waitFor(() => revocations(late).length === 2, 'the second store has both')
    assert.equal(revocations(carol.api).length, 2)
    assert.ok((await alice.api.revocationsConfirmed()).confirmed.includes(carol.podId))
  })

  it('who asks for the log without access gets the revocations only, and a stranger nothing', async (t) => {
    const { bus, alice, bob, carol } = await setup(t, ['alice', 'bob', 'carol'])
    const mallory = await createPeer('mallory')
    const node = bus.node(mallory)
    const got = []
    node.onIncomingData((_from, data) => got.push(data))
    await alice.api.grant(bob.podId, 'read')
    await alice.api.grant(carol.podId, 'read')
    await alice.api.revoke(bob.podId, 'read')
    await alice.api.revocationsConfirmed()
    const atBob = []
    let messages = 0
    bob.node.onIncomingData((_from, data) => { if (data.orSet) { messages++; atBob.push(...data.orSet.elements.map(({ element }) => JSON.parse(element))) } })
    await node.sendTo(alice.podId, { type: 'grant-log', resource: RESOURCE, ask: {} })
    for (let i = 0; i < 50; i++) await bob.node.sendTo(alice.podId, { type: 'grant-log', resource: RESOURCE, ask: {} })
    await waitFor(() => atBob.length > 0, 'bob is told')
    await sleep(100)
    assert.deepEqual(got, [])
    assert.ok(atBob.every(({ scope, action }) => action === 'revoke' || scope === `${RESOURCE}:admin`))
    assert.equal(messages, 1)
  })

  /** alice's node signs with a second identity of its wallet, which is the founder. */
  async function twoIdentities(t) {
    const bus = createBus()
    const [alice, bob, carol] = await Promise.all(['alice', 'bob', 'carol'].map(createPeer))
    const { podId: root } = await alice.wallet.createIdentity('root')
    const open = (peer) => {
      const api = attach(bus.node(peer), { founder: root })
      t.after(() => api.handle.teardown())
      return api
    }
    const [a, b, c] = [alice, bob, carol].map(open)
    await a.bootstrapAdmin(root)
    return { bus, alice, bob, carol, root, a, b, c }
  }

  it('an admin identity that is not the pod id of the node: grants and revocations arrive', async (t) => {
    const { alice, bob, carol, root, a, b, c } = await twoIdentities(t)
    const opts = { signedByPodId: root }
    await a.grant(bob.podId, ALL, opts)
    await a.grant(carol.podId, ALL, opts)
    await a.syncWith(bob.podId)
    await a.syncWith(carol.podId)
    assert.equal(b.effective().grants[bob.podId]?.length, 3)
    assert.equal(c.effective().grants[bob.podId]?.length, 3)
    await a.revoke(bob.podId, ALL, opts)
    const { confirmed, unconfirmed } = await a.revocationsConfirmed()
    assert.deepEqual(confirmed.sort(), [bob.podId, carol.podId].sort())
    // It may be the pod id of another device too.
    assert.deepEqual(unconfirmed.map(({ peer, signsOn }) => ({ peer, signsOn })), [{ peer: root, signsOn: alice.podId }])
    assert.match(unconfirmed[0].reason, /signs with this identity/)
    assert.equal(c.effective().grants[bob.podId], undefined)
  })

  it('one identity on two devices: the one that was not told is reported', async (t) => {
    // The founder is the pod id of alice's laptop, which is not connected. Her phone has that identity in its wallet.
    const { alice, bob, carol, root, a, b } = await twoIdentities(t)
    const opts = { signedByPodId: root }
    await a.grant(bob.podId, ['read', 'admin'], opts)
    await a.grant(carol.podId, 'read', opts)
    await a.syncWith(bob.podId)
    await b.revoke(carol.podId, 'read')
    const { confirmed, unconfirmed } = await b.revocationsConfirmed()
    assert.ok(confirmed.includes(alice.podId))
    const laptop = unconfirmed.find(({ peer }) => peer === root)
    assert.equal(laptop?.signsOn, alice.podId)
    assert.equal(laptop.hasAccess, true)
  })

  it('a stranger that sends a log gets no answer; the founder, an admin and a peer do', async (t) => {
    const { bus, alice, bob } = await setup(t, ['alice', 'bob'])
    const mallory = await createPeer('mallory')
    const node = bus.node(mallory)
    const got = []
    node.onIncomingData((_from, data) => got.push(data))
    const own = new GrantLog({ resource: RESOURCE, localPodId: mallory.podId, wallet: mallory.wallet, registry: newRegistry(mallory.podId), founder: mallory.podId })
    await own.bootstrapAdmin()
    const envelope = { type: 'grant-log', resource: RESOURCE, orSet: own.toJSON() }
    for (const page of [{ id: 'a', i: 0, n: 1 }, { id: 'b', i: 0, n: 2 }]) await node.sendTo(alice.podId, { ...envelope, page })
    await sleep(200)
    assert.deepEqual(got, [])
    // bob's log is empty: it does not know alice but as the founder.
    await alice.api.grant(bob.podId, 'read')
    await alice.api.syncWith(bob.podId)
    await alice.api.grant(mallory.podId, 'read')
    await node.sendTo(alice.podId, { ...envelope, page: { id: 'c', i: 0, n: 1 } })
    await waitFor(() => got.some(({ answer }) => answer?.id === 'c'), 'a peer that the log names is answered')
  })

  it('what an admin identity says about its node holds for that node and that resource only', async (t) => {
    const { bus, alice, bob, carol, root, a, c } = await twoIdentities(t)
    let granted
    const node = bus.node({ ...bob, registry: newRegistry(bob.podId) })
    node.onIncomingData((_from, data) => { if (data.orSet) granted = data })
    await a.grant(bob.podId, 'read', { signedByPodId: root })
    await a.syncWith(bob.podId)
    assert.equal(granted.speaksFor.length, 1)
    // bob repeats what it was sent, and changes it.
    await node.sendTo(carol.podId, granted)
    await node.sendTo(carol.podId, { ...granted, speaksFor: [7, null, {}, { ...granted.speaksFor[0], signature: 'AAAA' }] })
    await sleep(100)
    assert.deepEqual(c.effective().admins, [])

    const logOf = (resource, founder = root) => new GrantLog({ resource, localPodId: carol.podId, wallet: carol.wallet, registry: newRegistry(carol.podId), founder })
    assert.deepEqual(await logOf(RESOURCE).speakersOf(alice.podId, granted.speaksFor), [alice.podId, root])
    assert.deepEqual(await logOf(RESOURCE).speakersOf(bob.podId, granted.speaksFor), [bob.podId])
    assert.deepEqual(await logOf('s3:other').speakersOf(alice.podId, granted.speaksFor), [alice.podId])
    // Another bucket with the same name.
    assert.deepEqual(await logOf(RESOURCE, bob.podId).speakersOf(alice.podId, granted.speaksFor), [alice.podId])
    assert.deepEqual(await logOf(RESOURCE, bob.podId).speakersOf(alice.podId, [{ ...granted.speaksFor[0], founder: bob.podId }]), [alice.podId])
  })

  it('an admin identity that was removed no longer counts for the node that has it', async (t) => {
    const { alice, bob, carol, root, a, b, c } = await twoIdentities(t)
    const opts = { signedByPodId: root }
    await a.grant(bob.podId, [...ALL, 'admin'], opts)
    await a.grant(carol.podId, 'read', opts)
    await a.syncWith(bob.podId)
    await a.syncWith(carol.podId)
    // alice has a log from before.
    const old = new GrantLog({ resource: RESOURCE, localPodId: alice.podId, wallet: alice.wallet, registry: newRegistry(alice.podId), founder: root })
    await old.mergeRemote(a.toJSON())
    await b.revoke(root, 'admin')
    await b.revocationsConfirmed()
    assert.deepEqual(c.effective().admins, [bob.podId])
    await old.grant(carol.podId, 'write', opts)
    const now = new GrantLog({ resource: RESOURCE, localPodId: carol.podId, wallet: carol.wallet, registry: newRegistry(carol.podId), founder: root })
    await now.mergeRemote(c.toJSON())
    await now.mergeFrom(alice.podId, old.toJSON(), null, await now.speakersOf(alice.podId, await old.speaksFor()))
    assert.deepEqual(now.effective().grants[carol.podId], scopes('read'))
    await assert.rejects(a.grant(carol.podId, 'write', opts), /not a current admin/)
  })
})

describe('GrantLog.mergeFrom(): part of a log', () => {
  const logOf = (peer, opts) => new GrantLog({ resource: RESOURCE, localPodId: peer.podId, wallet: peer.wallet, registry: newRegistry(peer.podId), ...opts })
  const page = (elements) => ({ elements: elements.map((element) => ({ element, tags: ['r'] })), tombstones: [] })
  const elementsOf = (log) => log.toJSON().elements.map(({ element }) => element)
  const pick = (log, test) => elementsOf(log).filter((element) => test(JSON.parse(element)))

  /** alice (founder) made mallory an admin; mallory granted bob; alice removed mallory and revoked bob's write. */
  async function setup() {
    const [alice, bob, carol, mallory] = await Promise.all(['alice', 'bob', 'carol', 'mallory'].map(createPeer))
    const a = logOf(alice)
    await a.bootstrapAdmin()
    await a.grant(mallory.podId, 'admin')
    const m = logOf(mallory)
    await m.mergeRemote(a.toJSON())
    await m.grant(bob.podId, ALL)
    const before = m.toJSON()
    await a.mergeRemote(before)
    await a.revoke(mallory.podId, 'admin')
    await a.revoke(bob.podId, 'write')
    return { alice, bob, carol, mallory, a, m, before }
  }

  it('in any order of pages, twice and with gaps, never more than the complete log grants, and in the end the same', async () => {
    const { alice, carol, a } = await setup()
    const full = a.effective()
    const elements = elementsOf(a)
    for (let round = 0; round < 40; round++) {
      const n = 2 + (round % (elements.length - 1))
      const pages = Array.from({ length: n }, () => [])
      // A page without a record is not one.
      elements.forEach((element, i) => pages[(i * 7 + round) % n].push(element))
      if (pages.some((some) => some.length === 0)) continue
      const order = [...pages.keys()].sort((x, y) => ((x * 13 + round * 5) % 11) - ((y * 13 + round * 5) % 11))
      const c = logOf(carol, { founder: alice.podId })
      for (const [step, i] of order.entries()) {
        for (let twice = 0; twice < 2; twice++) await c.mergeFrom(alice.podId, page(pages[i]), { id: `t${round}`, i, n })
        const { admins, grants } = c.effective()
        if (step < n - 1) {
          assert.deepEqual(admins, [])
          assert.deepEqual(grants, {})
        }
      }
      assert.deepEqual(normal(c.effective()), normal(full))
    }
  })

  const normal = ({ admins, grants }) => ({ admins: [...admins].sort(), grants: Object.fromEntries(Object.entries(grants).map(([k, v]) => [k, [...v].sort()]).sort()) })

  it('one revocation counts at once, for a peer that has the log from before', async () => {
    const { alice, bob, carol, a, before } = await setup()
    const c = logOf(carol, { founder: alice.podId })
    await c.mergeRemote(before)
    assert.equal(c.effective().grants[bob.podId].length, 3)
    const [revocation] = pick(a, (r) => r.action === 'revoke' && r.pubKey === bob.podId)
    assert.equal(await c.mergeFrom(alice.podId, page([revocation]), { id: 'x', i: 1, n: 3 }), true)
    assert.deepEqual(c.effective().grants[bob.podId].sort(), [`${RESOURCE}:list`, `${RESOURCE}:read`])
  })

  it('a peer that is no admin can pass on a revocation, not a grant: it may have left the revocation out', async () => {
    const { alice, bob, carol, a, before } = await setup()
    const c = logOf(carol, { founder: alice.podId })
    assert.equal(await c.mergeFrom(bob.podId, before), true)
    assert.deepEqual(c.effective().grants, {})
    assert.deepEqual(c.toJSON().elements.filter(({ element }) => JSON.parse(element).action === 'grant'), [])

    const known = logOf(carol, { founder: alice.podId })
    await known.mergeRemote(before)
    await known.mergeFrom(bob.podId, page(pick(a, (r) => r.action === 'revoke')))
    assert.deepEqual(known.effective().admins, [alice.podId])
    assert.equal(known.effective().grants[bob.podId].length, 2)
  })

  it('an admin that is known to be removed grants nothing, not with an earlier time either', async () => {
    const { alice, bob, carol, mallory, a, m } = await setup()
    const c = logOf(carol, { founder: alice.podId })
    await c.mergeRemote(a.toJSON())
    await m.grant(bob.podId, 'delete') // mallory has not been told; its time is after the removal or before it
    await c.mergeFrom(mallory.podId, m.toJSON())
    assert.deepEqual(normal(c.effective()), normal(a.effective()))
  })

  it('a record can be written in one way only: a changed copy is no second record', async () => {
    const { alice, bob, carol, a } = await setup()
    const c = logOf(carol, { founder: alice.podId })
    await c.mergeRemote(a.toJSON())
    const count = c.toJSON().elements.length
    const copies = Array.from({ length: 50 }, (_, i) => JSON.stringify({ ...JSON.parse(pick(a, (r) => r.action === 'revoke')[0]), extra: i }))
    await c.mergeFrom(bob.podId, page(copies))
    assert.equal(c.toJSON().elements.length, count)
  })

  it('what is kept of a transfer without end is limited, and does not displace that of an admin', async () => {
    const { alice, bob, carol, a, before } = await setup()
    const dropped = []
    const c = logOf(carol, { founder: alice.podId, onLog: (event, data) => dropped.push([event, data.from]) })
    await c.mergeRemote(before)
    const all = elementsOf(a)
    assert.equal(await c.mergeFrom(alice.podId, page(all.slice(0, 3)), { id: 'good', i: 0, n: 2 }), true)

    // bob signs records of its own, large ones.
    const b = logOf(bob, { founder: bob.podId })
    await b.bootstrapAdmin()
    let held = 0
    for (let i = 0; i < 12 && dropped.length === 0; i++) {
      await b.grant(bob.podId, Array.from({ length: 2 }, (_, k) => `${i}-${k}-${'x'.repeat(50_000)}`))
      const fresh = elementsOf(b).slice(held)
      held += fresh.length
      await c.mergeFrom(bob.podId, page(fresh), { id: 'endless', i, n: 4096 })
    }
    assert.ok(dropped.some(([event, from]) => event === 'grant-log:transfer-dropped' && from === bob.podId))
    // Many senders, one page each.
    for (let i = 0; i < 40; i++) await c.mergeFrom(`stranger-${i}`, page(elementsOf(b).slice(0, 1)), { id: 'one', i: 0, n: 2 })

    assert.equal(await c.mergeFrom(alice.podId, page(all.slice(3)), { id: 'good', i: 1, n: 2 }), true)
    assert.deepEqual(normal(c.effective()), normal(a.effective()))
  })

  it('what was checked is not checked again when a transfer is sent again, and has no effect before one is complete (#692)', async () => {
    const { alice, bob, carol, a } = await setup()
    const checked = new Set()
    const verify = carol.wallet.verify.bind(carol.wallet)
    carol.wallet.verify = (key, signature, data) => {
      const text = Buffer.from(data).toString()
      if (text.includes(RESOURCE)) checked.add(text) // not the trial with the other order of the arguments, after a failure
      return verify(key, signature, data)
    }
    const c = logOf(carol, { founder: alice.podId })
    const all = elementsOf(a)
    /** How many signatures were checked for this page, and what `onNew` was told. */
    const send = async (id, i, elements, from = alice) => {
      checked.clear()
      let told = null
      await c.mergeFrom(from.podId, page(elements), { id, i, n: 3 }, undefined, (_bytes, isChecked) => { told = isChecked })
      return [checked.size, told]
    }

    const forged = all[1].replace('"action":"grant"', '"action":"revoke"')
    assert.notEqual(forged, all[1])
    assert.deepEqual(await send('first', 0, [...all.slice(0, 3), forged]), [5, true]) // the changed one twice: as it is, and as an earlier release would have it
    // Again, and a little more: only what is new is checked, and what was not valid.
    assert.deepEqual(await send('second', 0, [...all.slice(0, 4), forged]), [3, true])
    assert.deepEqual(await send('third', 0, all.slice(0, 4)), [0, false])
    assert.deepEqual(c.effective(), logOf(carol, { founder: alice.podId }).effective())

    // What was signed by one that never was an admin here is not remembered.
    const own = logOf(bob, { founder: bob.podId })
    await own.bootstrapAdmin()
    for (const id of ['x', 'y']) assert.deepEqual(await send(id, 0, elementsOf(own), bob), [elementsOf(own).length, null])

    assert.deepEqual(await send('third', 1, all.slice(4, 5)), [1, true])
    assert.deepEqual(await send('third', 2, all.slice(5)), [all.length - 5, true])
    assert.deepEqual(normal(c.effective()), normal(a.effective()))
  })

  it('too many transfers of one sender: the new one is refused, and those under way finish', async () => {
    const { alice, carol, a, before } = await setup()
    const c = logOf(carol, { founder: alice.podId })
    await c.mergeRemote(before)
    const some = page(elementsOf(a).slice(0, 1))
    const send = async (peer, id, i) => c.mergeFrom(peer.podId, peer === alice ? page(elementsOf(a).slice(i * 3, i ? undefined : 3)) : some, { id, i, n: 2 })
    for (const [peer, room] of [[carol, 4], [alice, 64]]) {
      for (let k = 0; k < room; k++) assert.equal(await send(peer, `t${k}`, 0), true)
      assert.equal(await send(peer, 'too-many', 0), null)
      assert.equal(await send(peer, 'too-many', 1), null)
      for (let k = 0; k < room; k++) assert.notEqual(await send(peer, `t${k}`, 1), null)
      assert.equal(await send(peer, 'later', 0), true)
    }
    assert.deepEqual(normal(c.effective()), normal(a.effective()))
  })

  it('a removed admin has the limits of any other peer, also for what it began to send before', async () => {
    const { alice, bob, carol, mallory, a, before } = await setup()
    const some = page(elementsOf(a).slice(0, 1))
    const removal = page(pick(a, (r) => r.action === 'revoke' && r.pubKey === mallory.podId))
    for (const began of [0, 10]) {
      const c = logOf(carol, { founder: alice.podId })
      await c.mergeRemote(before)
      const send = (id) => c.mergeFrom(mallory.podId, some, { id, i: 0, n: 2 })
      for (let k = 0; k < began; k++) assert.equal(await send(`t${k}`), true, 'an admin may have more')
      await c.mergeFrom(bob.podId, removal)
      let taken = 0
      for (let k = 0; k < 10; k++) if (await send(`later-${k}`)) taken += 1
      assert.equal(taken, began ? 0 : 4)
    }
    // Made an admin again, by records that are not known here yet.
    const c = logOf(carol, { founder: alice.podId })
    await c.mergeRemote(before)
    await c.mergeFrom(bob.podId, removal)
    await a.grant(mallory.podId, 'admin')
    const again = page(elementsOf(a))
    for (let k = 0; k < 10; k++) assert.equal(await c.mergeFrom(mallory.podId, again, { id: `again-${k}`, i: 0, n: 2 }), true)
  })

  it('a removed admin cannot fill the memory with revocations, nor so keep a real one out', async () => {
    const { alice, bob, carol, mallory, a, before } = await setup()
    const c = logOf(carol, { founder: alice.podId })
    await c.mergeRemote(before)
    const m = logOf(mallory, { founder: alice.podId })
    await m.mergeRemote(before)
    // While it still was an admin it signed far more than is kept.
    await m.revoke('nobody', Array.from({ length: 60 }, (_, i) => `${i}-${'x'.repeat(40_000)}`))
    const spam = elementsOf(m).filter((element) => element.length > 40_000)
    // carol knows of the removal, whose time is after these.
    const removal = pick(a, (r) => r.action === 'revoke' && r.pubKey === mallory.podId)
    await c.mergeFrom(bob.podId, page(removal))
    for (let i = 0; i < spam.length; i += 5) await c.mergeFrom(mallory.podId, page(spam.slice(i, i + 5)), { id: 's', i: i / 5, n: 4000 })
    const bytes = c.toJSON().elements.reduce((sum, { element }) => sum + element.length, 0)
    assert.ok(bytes < 1.2 * 1024 * 1024, `${bytes} bytes`)
    await c.mergeFrom(bob.podId, page(pick(a, (r) => r.action === 'revoke' && r.pubKey === bob.podId)))
    assert.equal(c.effective().grants[bob.podId].length, 2)
  })

  it('a revocation is later than every record it is about, also with a clock that is behind', async (t) => {
    const { alice, bob, a } = await setup()
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() - 3_600_000 })
    const late = logOf(alice)
    await late.mergeRemote(a.toJSON())
    await late.revoke(bob.podId, ['read', 'list'])
    assert.equal(late.effective().grants[bob.podId], undefined)
  })

  it('0.31.0 takes each page as a log: in the order in which they are sent it never has more than the complete log grants', async () => {
    const { alice, carol, bob, a } = await setup()
    const full = a.effective().grants
    const c = logOf(carol, { founder: alice.podId })
    for (const element of a.outgoing()) {
      await c.mergeRemote(page([element]))
      for (const [pubKey, scopes] of Object.entries(c.effective().grants)) {
        if (pubKey === bob.podId) assert.ok(scopes.every((scope) => full[pubKey].includes(scope)))
      }
    }
    assert.deepEqual(normal(c.effective()), normal(a.effective()))
  })
})

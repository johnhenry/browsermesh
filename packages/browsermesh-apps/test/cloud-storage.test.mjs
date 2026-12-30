/**
 * End-to-end tests for cloud-storage.mjs (Phase H of the mesh-native-
 * services plan -- see that file's own module doc comment for the full
 * design rationale).
 *
 * Deliberately exercises ONLY the public `CloudStorage` surface (`put`/
 * `get`/`delete`/`list`/`grant`/`revoke`/`designateReplica`/`becomeAdmin`),
 * matching exactly what a real caller of `new CloudStorage({bucket, node})`
 * would do -- never reaching into the underlying `GrantLog`/
 * `key-distribution`/`manifest-sync`/`chunk-replication` services this
 * class internally composes (those are each already covered in depth by
 * their own dedicated test files: grant-log.test.mjs, key-distribution.test.mjs,
 * manifest-sync.test.mjs, chunk-replication.test.mjs).
 *
 * Matches this family's established pattern for this kind of test (the
 * direct precedents are chunk-replication.test.mjs / manifest-sync.test.mjs
 * / key-distribution.test.mjs / grant-log.test.mjs, all citing
 * mesh-relay.test.mjs): real `PeerRegistry`s wired to real `MeshACL`
 * (`@johnhenry/browsermesh-core`), real Ed25519 `IdentityWallet`/
 * `MeshIdentityManager` identities, real `CloudStorageBackend` instances
 * (`fake-indexeddb`-backed, each peer given its OWN separate database so a
 * successful round trip is only observable if real bytes actually moved
 * over the bus), connected via a minimal duck-typed in-memory bus routed by
 * destination pubKey (not real WebRTC -- that's Phase K's job, gated behind
 * `REQUIRE_REAL_PEER`; see this class's own module doc comment, point 7,
 * for why a duck-typed `{podId, wallet, registry, sendTo, onIncomingData}`
 * object is exactly what a real, booted `PeerNode` also satisfies).
 *
 * Run:
 *   node --import ./test/_setup-globals.mjs --test test/cloud-storage.test.mjs
 */

import 'fake-indexeddb/auto'
import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'

import { CloudStorage, CloudStorageNotFoundError } from '../src/cloud-storage.mjs'
import { createCloudStorageBackend } from '../src/cloud-storage-backend.mjs'
import { MAX_LINK_MESSAGE_BYTES, STORED_CHUNK_BYTES } from '../src/internal/link-limits.mjs'
import { PeerRegistry } from '../src/peer-registry.mjs'
import {
  IdentityWallet,
  MeshIdentityManager,
  MeshPeerManager,
  TrustGraph,
  MeshACL,
} from '@johnhenry/browsermesh-core'

const BUCKET = 'photos'

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

/** A real Ed25519 identity + wallet + registry bundle for one "peer". */
async function createPeer(label) {
  const identityManager = new MeshIdentityManager({})
  const wallet = new IdentityWallet({ identityManager })
  const { podId } = await wallet.createIdentity(label)
  const registry = new PeerRegistry({
    localPodId: podId,
    peerManager: new MeshPeerManager({}),
    trustGraph: new TrustGraph(),
    acl: new MeshACL({ owner: podId }),
  })
  return { podId, wallet, registry }
}

/**
 * A shared in-memory bus for an arbitrary number of duck-typed `PeerNode`s,
 * routed by destination pubKey (unlike the sibling phase tests' pairwise
 * `wireNodes()`, this supports 3+ peers on one bus without every message
 * being blindly broadcast to every other peer) -- needed for this suite's
 * "unauthorized third peer" test. Each node exposes exactly the surface
 * `mesh-service.mjs`'s `createServiceContext()` (and therefore this class)
 * needs: `podId`, `wallet`, `registry`, `sendTo()`, `onIncomingData()`.
 * `maxMessageBytes`: a larger message is refused, as a WebRTC data channel does.
 * `drop(toPodId, data)`: messages that never arrive.
 * `bytesPerMs`: how fast messages from one peer to another arrive, one after the other; a number, or `(from, to) => number`.
 * `overtakeBytes`: smaller messages do not wait for that, as on a channel of their own.
 */
function createBus({ hold, drop, maxMessageBytes = Infinity, bytesPerMs = Infinity, overtakeBytes = 0, onSend } = {}) {
  const freeAt = new Map()
  const listenersByPod = new Map()
  /** Sends `hold(toPodId, data)` kept back, in order, until `release()`. */
  const held = []
  let holding = typeof hold === 'function'

  return {
    /** Stop holding, and deliver what was held. */
    release() {
      holding = false
      for (const deliver of held.splice(0)) queueMicrotask(deliver)
    },
    nodeFor(peer) {
      const { podId, wallet, registry } = peer
      if (!listenersByPod.has(podId)) listenersByPod.set(podId, new Set())
      return {
        podId,
        wallet,
        registry,
        onIncomingData(cb) {
          const set = listenersByPod.get(podId)
          set.add(cb)
          return () => set.delete(cb)
        },
        async sendTo(pubKey, data) {
          const set = listenersByPod.get(pubKey)
          if (!set) return
          const size = enc.encode(JSON.stringify(data)).length
          onSend?.({ to: pubKey, data, size })
          if (size > maxMessageBytes) throw new Error(`message of ${size} bytes is over the limit`)
          const deliver = () => {
            for (const cb of set) cb(podId, data)
          }
          if (drop?.(pubKey, data)) return
          if (holding && hold(pubKey, data)) held.push(deliver)
          else if (size < overtakeBytes) setTimeout(deliver, 1)
          else if (bytesPerMs !== Infinity) {
            const link = `${podId}>${pubKey}`
            const speed = typeof bytesPerMs === 'function' ? bytesPerMs(podId, pubKey) : bytesPerMs
            const at = Math.max(freeAt.get(link) ?? 0, performance.now()) + size / speed
            freeAt.set(link, at)
            setTimeout(deliver, at - performance.now())
          }
          else queueMicrotask(deliver)
        },
      }
    },
  }
}

/** Mark `remote.podId` as a known, connected peer in `local.registry` (chunk-replication's `connectedPeers()` reads this). */
function markConnected(local, remote) {
  local.registry.addPeer(remote.podId)
  local.registry.connect(remote.podId)
}

/** Poll until `fn()` is truthy, or throw after `timeoutMs`. */
async function waitFor(fn, timeoutMs = 2000, what = 'condition') {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await fn()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${what}`)
}

let dbCounter = 0
/** A fresh per-peer dbName -- see cloud-storage.mjs's module doc comment / this file's own header comment for why this must differ per PEER even when `bucket` (the shared ACL/sync resource) is identical: each peer has its own physically separate local storage in a real deployment; only this in-one-process test needs to force that separation against the shared fake-indexeddb polyfill. */
function freshDbName(label) {
  dbCounter += 1
  return `cloud-storage-test-${dbCounter}-${label}`
}

const enc = new TextEncoder()
const dec = new TextDecoder()

// ---------------------------------------------------------------------------
// THE full round trip: grant -> put -> get, across two peers, exercising
// manifest sync AND chunk replication/fetch together.
// ---------------------------------------------------------------------------

describe('CloudStorage: end-to-end put/get across a granted peer', () => {
  it("peer B's get() eventually returns the exact bytes peer A put(), after being granted access", async () => {
    const bus = createBus()
    const alice = await createPeer('alice')
    const bob = await createPeer('bob')

    const storeA = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(alice), dbName: freshDbName('alice'), manifestWaitMs: 500 })
    const storeB = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(bob), dbName: freshDbName('bob'), manifestWaitMs: 1500 })

    try {
      await storeA.becomeAdmin()
      assert.deepEqual(storeA.effectiveGrants().admins, [alice.podId])

      // Bob needs to know Alice is a connected candidate to query for chunks
      // (chunk-replication's lazy-pull `queryHave()` broadcasts to Bob's own
      // registry's connected peers) -- ordinary mesh connection bookkeeping
      // a real PeerNode/PeerRegistry pairing would maintain automatically.
      markConnected(bob, alice)

      await storeA.grant(bob.podId, ['read', 'write', 'list', 'delete'])

      const plaintext = 'hello bob, this traveled through the whole mesh-native-services stack'
      const putRes = await storeA.put('greeting.txt', plaintext, { contentType: 'text/plain' })
      assert.equal(putRes.stored, true)
      assert.equal(putRes.size, enc.encode(plaintext).length)
      assert.ok(['local-only', 'replicated'].includes(putRes.durability))

      const bytes = await storeB.get('greeting.txt')
      assert.equal(dec.decode(bytes), plaintext, "bob's get() must return the exact bytes alice put()")

      // list() on bob's own side must also reflect the synced manifest.
      const listed = await storeB.list()
      assert.ok(listed.some((e) => e.key === 'greeting.txt'))
    } finally {
      await storeA.close()
      await storeB.close()
    }
  })

  it('a delete on peer A propagates to peer B: get() throws CloudStorageNotFoundError with reason "deleted"', async () => {
    const bus = createBus()
    const alice = await createPeer('alice')
    const bob = await createPeer('bob')

    const storeA = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(alice), dbName: freshDbName('alice'), manifestWaitMs: 500 })
    const storeB = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(bob), dbName: freshDbName('bob'), manifestWaitMs: 1500 })

    try {
      await storeA.becomeAdmin()
      markConnected(bob, alice)
      await storeA.grant(bob.podId, ['read', 'write', 'list', 'delete'])

      await storeA.put('temp.txt', 'will be deleted')
      const first = await storeB.get('temp.txt')
      assert.equal(dec.decode(first), 'will be deleted')

      await storeA.delete('temp.txt')

      await waitFor(async () => {
        try {
          await storeB.get('temp.txt', { manifestWaitMs: 50 })
          return false
        } catch (err) {
          return err instanceof CloudStorageNotFoundError && err.reason === 'deleted'
        }
      }, 2000, "bob's get() to observe the tombstone after alice's delete")
    } finally {
      await storeA.close()
      await storeB.close()
    }
  })
})

// ---------------------------------------------------------------------------
// A granted peer whose manifest gets there before its bucket key (#516).
// Manifest sync and key delivery are separate services and finish in either
// order; under machine load the key was late often enough to fail the two
// tests above. Here the bus holds the key back, so the order is certain.
// ---------------------------------------------------------------------------

describe('CloudStorage: the manifest entry arrives before the bucket key', () => {
  it('get() reports the key as not delivered (never "deleted"), and returns the bytes once it is', async () => {
    const alice = await createPeer('alice')
    const bob = await createPeer('bob')
    const isKeyForBob = (to, data) => to === bob.podId && data?.type === 'bucket-key' && data?.kind === 'deliver'
    const bus = createBus({ hold: isKeyForBob })

    const storeA = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(alice), dbName: freshDbName('alice'), manifestWaitMs: 500 })
    const storeB = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(bob), dbName: freshDbName('bob'), manifestWaitMs: 1500 })

    try {
      await storeA.becomeAdmin()
      markConnected(bob, alice)
      await storeA.grant(bob.podId, ['read', 'list'])
      await storeA.put('late-key.txt', 'readable once the key lands')

      // The entry reaches bob; the key does not.
      await waitFor(async () => (await storeB.list()).some((e) => e.key === 'late-key.txt'), 2000, "bob's manifest to list the key")

      await assert.rejects(
        () => storeB.get('late-key.txt', { manifestWaitMs: 100 }),
        (err) => {
          assert.ok(!(err instanceof CloudStorageNotFoundError), `an existing key must not be reported as ${err.reason || 'not found'}: ${err.message}`)
          assert.equal(err.code, 'CLOUD_STORAGE_KEY_UNAVAILABLE')
          return true
        },
      )

      // Reading must not have made bob a key of his own: the real one is
      // then refused, and bob can never read the bucket.
      bus.release()
      const bytes = await storeB.get('late-key.txt')
      assert.equal(dec.decode(bytes), 'readable once the key lands')
    } finally {
      await storeA.close()
      await storeB.close()
    }
  })

  it('a get() already waiting when the key is delivered returns the bytes', async () => {
    const alice = await createPeer('alice')
    const bob = await createPeer('bob')
    const bus = createBus({ hold: (to, data) => to === bob.podId && data?.type === 'bucket-key' && data?.kind === 'deliver' })

    const storeA = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(alice), dbName: freshDbName('alice'), manifestWaitMs: 500 })
    const storeB = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(bob), dbName: freshDbName('bob'), manifestWaitMs: 5000 })

    try {
      await storeA.becomeAdmin()
      markConnected(bob, alice)
      await storeA.grant(bob.podId, ['read', 'list'])
      await storeA.put('waited.txt', 'the wait covers the key too')
      await waitFor(async () => (await storeB.list()).some((e) => e.key === 'waited.txt'), 2000, "bob's manifest to list the key")

      const pending = storeB.get('waited.txt')
      await new Promise((r) => setTimeout(r, 60))
      bus.release()
      assert.equal(dec.decode(await pending), 'the wait covers the key too')
    } finally {
      await storeA.close()
      await storeB.close()
    }
  })
})

// ---------------------------------------------------------------------------
// The same lateness seen by a writer (#518): put() and grant() need the key
// too, and used to make one when none was held. A bucket has one key, made by
// the peer that created the bucket.
// ---------------------------------------------------------------------------

describe('CloudStorage: a granted peer writes before the bucket key arrives', () => {
  const ALL = ['read', 'write', 'list', 'delete', 'admin']
  const keyUnavailable = (err) => {
    assert.equal(err.code, 'CLOUD_STORAGE_KEY_UNAVAILABLE', err.message)
    return true
  }

  /** alice creates the bucket and grants bob; the key for bob is held on the bus. */
  async function lateKey({ manifestWaitMs = 100 } = {}) {
    const alice = await createPeer('alice')
    const bob = await createPeer('bob')
    const bus = createBus({ hold: (to, data) => to === bob.podId && data?.type === 'bucket-key' && data?.kind === 'deliver' })
    const storeA = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(alice), dbName: freshDbName('alice'), manifestWaitMs: 1500 })
    const storeB = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(bob), dbName: freshDbName('bob'), manifestWaitMs })
    markConnected(alice, bob)
    markConnected(bob, alice)
    await storeA.becomeAdmin()
    await storeA.put('from-alice.txt', 'alice')
    await storeA.grant(bob.podId, ALL)
    await waitFor(() => storeB.effectiveGrants().admins.includes(bob.podId), 2000, 'the grant to reach bob')
    return { alice, bob, bus, storeA, storeB }
  }

  it('put() stores nothing and says why; once the key is here both sides read what the other wrote', async () => {
    const { alice, bus, storeA, storeB } = await lateKey()
    try {
      await assert.rejects(() => storeB.put('from-bob.txt', 'too early'), keyUnavailable)
      assert.ok(!(await storeB.list()).some((e) => e.key === 'from-bob.txt'), 'the refused write must leave no entry')

      bus.release()
      const opts = { manifestWaitMs: 1500 }
      assert.equal((await storeB.put('from-bob.txt', 'bob', opts)).stored, true)
      assert.equal(dec.decode(await storeB.get('from-alice.txt', opts)), 'alice')
      // A granted peer's own writes are sent to the peers it grants.
      await storeB.grant(alice.podId, ['read', 'write', 'list'])
      assert.equal(dec.decode(await storeA.get('from-bob.txt')), 'bob')
    } finally {
      await storeA.close()
      await storeB.close()
    }
  })

  it('a put() already waiting when the key is delivered is stored under that key', async () => {
    const { alice, bus, storeA, storeB } = await lateKey({ manifestWaitMs: 5000 })
    try {
      let settled = false
      const pending = Promise.all([storeB.put('one.txt', '1'), storeB.put('two.txt', '2')]).finally(() => { settled = true })
      await new Promise((r) => setTimeout(r, 60))
      assert.equal(settled, false, 'put() must wait for the key')
      // The wait does not hold up operations that need no key.
      assert.ok((await storeB.list()).every((e) => !['one.txt', 'two.txt'].includes(e.key)))

      bus.release()
      await pending
      await storeB.grant(alice.podId, ['read', 'write', 'list'])
      assert.equal(dec.decode(await storeA.get('one.txt')), '1')
      assert.equal(dec.decode(await storeA.get('two.txt')), '2')
    } finally {
      await storeA.close()
      await storeB.close()
    }
  })

  it('writes keep their call order when they had to wait, whenever each of them started waiting', async () => {
    const { bus, storeA, storeB } = await lateKey({ manifestWaitMs: 5000 })
    const pause = (ms) => new Promise((r) => setTimeout(r, ms))
    try {
      // Started at different points of the 25 ms poll, so that polling alone would not keep them in order.
      const writes = []
      for (let i = 0; i < 6; i++) {
        writes.push(storeB.put('same.txt', `v${i}`), storeB.put(`gone-${i}.txt`, 'x'), storeB.delete(`gone-${i}.txt`))
        await pause(7)
      }
      bus.release()
      await pause(3)
      writes.push(storeB.put('same.txt', 'last'))
      await Promise.all(writes)
      assert.equal(dec.decode(await storeB.get('same.txt')), 'last')
      assert.equal((await storeB.stat('same.txt')).version, 7)
      assert.deepEqual((await storeB.list('gone-')), [])
    } finally {
      await storeA.close()
      await storeB.close()
    }
  })

  it('a revoke() made while a grant() waits still comes after it', async () => {
    const { bus, storeA, storeB } = await lateKey({ manifestWaitMs: 5000 })
    try {
      const calls = [storeB.grant('dave', ['read', 'list']), storeB.revoke('dave', ['read'])]
      await new Promise((r) => setTimeout(r, 40))
      bus.release()
      await Promise.all(calls)
      assert.deepEqual(storeB.effectiveGrants().grants.dave, [`s3:${BUCKET}:list`])
    } finally {
      await storeA.close()
      await storeB.close()
    }
  })

  it('grant() by a second admin grants nothing until it holds the key, then hands out the real one', async () => {
    const { bus, storeA, storeB } = await lateKey()
    const carol = await createPeer('carol')
    const storeC = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(carol), dbName: freshDbName('carol'), manifestWaitMs: 1500 })
    try {
      await assert.rejects(() => storeB.grant(carol.podId, ['read', 'list']), keyUnavailable)
      assert.equal(storeB.effectiveGrants().grants[carol.podId], undefined)

      bus.release()
      await storeB.get('from-alice.txt', { manifestWaitMs: 1500 })
      markConnected(carol, { podId: storeA.effectiveGrants().admins[0] })
      await storeB.grant(carol.podId, ['read', 'list'])
      await storeA.grant(carol.podId, ['read', 'list']) // so alice serves carol her chunk
      assert.equal(dec.decode(await storeC.get('from-alice.txt')), 'alice')
    } finally {
      await storeA.close()
      await storeB.close()
      await storeC.close()
    }
  })

  it('a second admin that calls becomeAdmin() is still not the one that makes the key', async () => {
    const { storeA, storeB } = await lateKey()
    try {
      await storeB.becomeAdmin() // no effect: the bucket has an admin
      assert.equal(storeB.effectiveGrants().admins.length, 2)
      await assert.rejects(() => storeB.put('x', 'y'), keyUnavailable)
    } finally {
      await storeA.close()
      await storeB.close()
    }
  })

  it('a grant that lands while a put() is on its way to the backend is seen there', async () => {
    const alice = await createPeer('alice')
    const bob = await createPeer('bob')
    const bus = createBus({ hold: (to, data) => to === bob.podId && data?.type === 'bucket-key' && data?.kind === 'deliver' })
    const storeA = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(alice), dbName: freshDbName('alice') })
    // bob's store is slow to load, so the backend decides after the grant.
    let loaded
    const gate = new Promise((r) => { loaded = r })
    const docs = new Map()
    const slow = (name) => ({ load: async () => { await gate; return docs.get(name) ?? [] }, save: async (d) => { docs.set(name, d) } })
    const storeB = new CloudStorage({
      bucket: BUCKET, node: bus.nodeFor(bob), dbName: freshDbName('bob'), manifestWaitMs: 300,
      manifestStorage: slow('manifest'), keyStorage: { load: async () => docs.get('key') ?? [], save: async (d) => { docs.set('key', d) } },
    })
    try {
      await storeA.becomeAdmin()
      const early = storeB.put('early.txt', 'before the grant') // bob knows of no admin yet
      early.catch(() => {})
      await storeA.grant(bob.podId, ['read', 'write', 'list'])
      await waitFor(() => storeB.effectiveGrants().admins.length > 0, 2000, 'the grant to reach bob')
      loaded()
      await assert.rejects(early, keyUnavailable)
      assert.deepEqual((docs.get('key') ?? []).filter((d) => d.id !== 'bucket-founder'), [], 'no key of his own was stored')
    } finally {
      await storeA.close()
      await storeB.close()
    }
  })

  it('a put() ends at its own deadline, also when it is queued behind one that waits longer', async () => {
    const { bus, storeA, storeB } = await lateKey({ manifestWaitMs: 5000 })
    try {
      const long = storeB.put('long.txt', 'x')
      const start = Date.now()
      await assert.rejects(() => storeB.put('short.txt', 'x', { manifestWaitMs: 50 }), keyUnavailable)
      assert.ok(Date.now() - start < 2000, `took ${Date.now() - start} ms`)
      // A wait that is not a number does not wait forever.
      await assert.rejects(() => storeB.put('nan.txt', 'x', { manifestWaitMs: NaN }), keyUnavailable)
      await assert.rejects(() => storeB.put('text.txt', 'x', { manifestWaitMs: '50' }), keyUnavailable)
      const after = storeB.put('after.txt', 'x')
      bus.release()
      await Promise.all([long, after])
      assert.deepEqual((await storeB.list()).map((e) => e.key).sort(), ['after.txt', 'from-alice.txt', 'long.txt'])
    } finally {
      await storeA.close()
      await storeB.close()
    }
  })

  for (const lost of ['announce', 'deliver']) {
    it(`a waiting call asks for the key again when the first ${lost} was lost`, async () => {
      const alice = await createPeer('alice')
      const bob = await createPeer('bob')
      const bus = createBus()
      let dropped = 0
      /** The node, with the first `lost` message it sends dropped. */
      const lossy = (node) => ({
        ...node,
        sendTo: async (to, data) => {
          if (data?.type === 'bucket-key' && data.kind === lost && dropped++ === 0) return
          await node.sendTo(to, data)
        },
      })
      const storeA = new CloudStorage({ bucket: BUCKET, node: lossy(bus.nodeFor(alice)), dbName: freshDbName('alice'), manifestWaitMs: 1500 })
      const storeB = new CloudStorage({ bucket: BUCKET, node: lossy(bus.nodeFor(bob)), dbName: freshDbName('bob'), manifestWaitMs: 5000 })
      markConnected(alice, bob)
      markConnected(bob, alice)
      try {
        await storeA.becomeAdmin()
        await storeA.put('from-alice.txt', 'alice')
        await storeA.grant(bob.podId, ALL)
        await waitFor(() => dropped > 0, 2000, `the first ${lost} to be dropped`)
        assert.equal((await storeB.put('from-bob.txt', 'bob')).stored, true)
        assert.equal(dec.decode(await storeB.get('from-alice.txt')), 'alice')
        assert.ok(dropped > 1, 'the message was sent a second time')
      } finally {
        await storeA.close()
        await storeB.close()
      }
    })
  }

  it('close() ends a wait for the key', async () => {
    const { storeA, storeB } = await lateKey({ manifestWaitMs: 60_000 })
    const waiting = Promise.all(['put', 'grant'].map((op) => assert.rejects(() => storeB[op]('x', 'read'), keyUnavailable)))
    await new Promise((r) => setTimeout(r, 40))
    await storeB.close()
    await waiting
    await storeA.close()
  })

  it('list() includes writes asked for before it, awaited or not, on a new bucket and on a reopened one', async () => {
    const alice = await createPeer('alice')
    const dbName = freshDbName('alice')
    const open = () => new CloudStorage({ bucket: BUCKET, node: createBus().nodeFor(alice), dbName })
    const keys = (entries) => entries.map((e) => e.key).sort()
    let store = open()
    const first = [store.put('a', '1'), store.put('b', '1'), store.delete('a')]
    const listed = store.list()
    const later = store.put('c', '1')
    assert.deepEqual(keys(await listed), ['b'])
    await Promise.all([...first, later])
    await store.close()

    store = open()
    const write = store.put('d', '1')
    assert.deepEqual(keys(await store.list()), ['b', 'c', 'd'])
    await write
    await store.close()
  })

  it('without a grant nothing waits: a bucket of its own is written at once, and grant() by a non-admin is refused at once', async () => {
    const bus = createBus()
    const carol = await createPeer('carol')
    const store = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(carol), dbName: freshDbName('carol'), manifestWaitMs: 60_000 })
    try {
      await assert.rejects(() => store.grant('someone', ['read']), /not a current admin/)
      await store.put('own.txt', 'local')
      assert.equal(dec.decode(await store.get('own.txt')), 'local')
    } finally {
      await store.close()
    }
  })
})

// ---------------------------------------------------------------------------
// The other order a loaded machine produces (#516): the granted peer has not
// finished replaying the grant log when the manifest reaches it, so its
// manifest-sync gate drops the entry (the writer has no `write` there yet).
// Nothing sent it again until the next write.
// ---------------------------------------------------------------------------

describe('CloudStorage: the manifest arrives before the grant log has been replayed', () => {
  it('an entry dropped because the grant had not landed yet is sent again once it has', async () => {
    const alice = await createPeer('alice')
    const bob = await createPeer('bob')
    const bus = createBus({ hold: (to, data) => to === bob.podId && data?.type === 'grant-log' })

    const storeA = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(alice), dbName: freshDbName('alice'), manifestWaitMs: 500 })
    const storeB = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(bob), dbName: freshDbName('bob'), manifestWaitMs: 1500 })

    try {
      await storeA.becomeAdmin()
      markConnected(bob, alice)
      // Every manifest grant() sends, and the one put() broadcasts, reach bob
      // while he still knows no grant, and are refused.
      await storeA.grant(bob.podId, ['read', 'list'])
      await storeA.put('early.txt', 'sent before the grant landed')
      await new Promise((r) => setTimeout(r, 30))
      assert.deepEqual(await storeB.list(), [], 'bob must not accept an entry before he knows the grant')

      bus.release()
      const bytes = await storeB.get('early.txt')
      assert.equal(dec.decode(bytes), 'sent before the grant landed')
    } finally {
      await storeA.close()
      await storeB.close()
    }
  })
})

// ---------------------------------------------------------------------------
// getObject()/stat(): Phase 0 of the BrowserMesh Serverless plan --
// the backend's `get`/`head` ops already return `contentType`/`metadata`,
// but the old public `get()` discarded everything except raw bytes. Confirm
// the new accessors actually surface what `put()` stored, round-tripped
// through the real manifest-sync + chunk-replication stack (not a mock).
// ---------------------------------------------------------------------------

describe('CloudStorage: getObject()/stat() surface contentType/metadata', () => {
  it("getObject() returns put()'s exact contentType/metadata alongside the bytes, on both the writer and a synced reader", async () => {
    const bus = createBus()
    const alice = await createPeer('alice')
    const bob = await createPeer('bob')

    const storeA = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(alice), dbName: freshDbName('alice'), manifestWaitMs: 500 })
    const storeB = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(bob), dbName: freshDbName('bob'), manifestWaitMs: 1500 })

    try {
      await storeA.becomeAdmin()
      markConnected(bob, alice)
      await storeA.grant(bob.podId, ['read', 'write', 'list', 'delete'])

      const plaintext = '<html><body>hi</body></html>'
      await storeA.put('index.html', plaintext, { contentType: 'text/html', metadata: { author: 'alice' } })

      // Writer's own getObject() must round-trip contentType/metadata.
      const ownObj = await storeA.getObject('index.html')
      assert.equal(dec.decode(ownObj.data), plaintext)
      assert.equal(ownObj.contentType, 'text/html')
      assert.deepEqual(ownObj.metadata, { author: 'alice' })

      // A synced peer's getObject() must see the same fields, not just bytes.
      const remoteObj = await storeB.getObject('index.html')
      assert.equal(dec.decode(remoteObj.data), plaintext)
      assert.equal(remoteObj.contentType, 'text/html')
      assert.deepEqual(remoteObj.metadata, { author: 'alice' })

      // get() must still return exactly the same bytes as before this refactor.
      const plainBytes = await storeB.get('index.html')
      assert.equal(dec.decode(plainBytes), plaintext)
    } finally {
      await storeA.close()
      await storeB.close()
    }
  })

  it('stat() returns size/contentType/metadata/updatedAt/version without needing chunk bytes locally', async () => {
    const bus = createBus()
    const alice = await createPeer('alice')
    const bob = await createPeer('bob')

    const storeA = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(alice), dbName: freshDbName('alice'), manifestWaitMs: 500 })
    const storeB = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(bob), dbName: freshDbName('bob'), manifestWaitMs: 1500 })

    try {
      await storeA.becomeAdmin()
      markConnected(bob, alice)
      await storeA.grant(bob.podId, ['read', 'write', 'list', 'delete'])

      const plaintext = 'stat me'
      await storeA.put('file.txt', plaintext, { contentType: 'text/plain', metadata: { v: 1 } })

      const statA = await storeA.stat('file.txt')
      assert.equal(statA.size, enc.encode(plaintext).length)
      assert.equal(statA.contentType, 'text/plain')
      assert.deepEqual(statA.metadata, { v: 1 })
      assert.equal(typeof statA.updatedAt, 'number')
      assert.equal(typeof statA.version, 'number')

      // Bob's stat() only needs the manifest entry to have synced -- NOT the
      // chunk bytes -- so it must resolve even though bob never called get()
      // (never fetched/replicated any chunk for this key).
      let statB = null
      await waitFor(async () => {
        try {
          statB = await storeB.stat('file.txt')
          return true
        } catch {
          return false
        }
      }, 2000, "bob's stat() to observe alice's synced manifest entry")
      assert.equal(statB.size, statA.size)
      assert.equal(statB.contentType, 'text/plain')
      assert.deepEqual(statB.metadata, { v: 1 })
    } finally {
      await storeA.close()
      await storeB.close()
    }
  })

  it('getObject()/stat() throw CloudStorageNotFoundError for a missing key, matching get()', async () => {
    const bus = createBus()
    const alice = await createPeer('alice')
    const storeA = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(alice), dbName: freshDbName('alice'), manifestWaitMs: 50 })
    try {
      await storeA.becomeAdmin()
      await assert.rejects(() => storeA.getObject('nope'), CloudStorageNotFoundError)
      await assert.rejects(() => storeA.stat('nope'), CloudStorageNotFoundError)
    } finally {
      await storeA.close()
    }
  })
})

// ---------------------------------------------------------------------------
// Authorization: an unauthorized third peer must never be able to read the
// real bucket, and its own writes must never reach it either.
// ---------------------------------------------------------------------------

describe('CloudStorage: large objects', () => {
  it('base64 of 1 MB works without Buffer, as in a page', async () => {
    const { toBase64, fromBase64 } = await import('../src/internal/base64.mjs')
    const data = new Uint8Array(1_000_000).map((_, i) => (i * 31) % 251)
    const { Buffer } = globalThis
    globalThis.Buffer = undefined
    let text, back
    try {
      text = toBase64(data)
      back = fromBase64(text)
    } finally {
      globalThis.Buffer = Buffer
    }
    assert.ok(text === Buffer.from(data).toString('base64'))
    assert.ok(Buffer.from(back).equals(Buffer.from(data)))
  })

  it('the largest object that put() takes can be read back; one byte more is refused, names the limit and stores nothing', async () => {
    const bus = createBus()
    const alice = await createPeer('alice')
    const store = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(alice), dbName: freshDbName('alice'), manifestWaitMs: 50 })
    const opts = { contentType: 'text/plain; charset="utf-8"', metadata: { name: 'Zoë' } }
    try {
      const tooLarge = await store.put('big', new Uint8Array(16 * 1024 * 1024), opts).then(() => null, (e) => e)
      assert.equal(tooLarge?.code, 'CLOUD_STORAGE_TOO_LARGE')
      const limit = Number(/at most (\d+) bytes/.exec(tooLarge.message)[1])
      assert.ok(limit > 12_582_000 && limit < 12 * 1024 * 1024, `limit ${limit}`)
      await assert.rejects(store.put('big', new Uint8Array(limit + 1), opts), { code: 'CLOUD_STORAGE_TOO_LARGE' })
      assert.deepEqual(await store.list(), [])

      const data = Buffer.alloc(limit)
      for (let i = 0; i < limit; i += 1) data[i] = (i * 31) % 251
      assert.equal((await store.put('big', data, opts)).size, limit)
      assert.ok(data.equals(await store.get('big')))
      await store.put('small', 'still works')
      assert.equal(dec.decode(await store.get('small')), 'still works')
    } finally {
      await store.close()
    }
  })
})

describe('CloudStorage: unauthorized peer', () => {
  it("get() fails cleanly (CloudStorageNotFoundError) for a key it was never granted access to, and put() never leaks into the real bucket", async () => {
    const bus = createBus()
    const alice = await createPeer('alice')
    const bob = await createPeer('bob')
    const carol = await createPeer('carol') // never granted anything

    const storeA = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(alice), dbName: freshDbName('alice'), manifestWaitMs: 500 })
    const storeB = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(bob), dbName: freshDbName('bob'), manifestWaitMs: 1500 })
    const storeC = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(carol), dbName: freshDbName('carol'), manifestWaitMs: 150 })

    try {
      await storeA.becomeAdmin()
      markConnected(bob, alice)
      await storeA.grant(bob.podId, ['read', 'write', 'list'])

      await storeA.put('shared.txt', 'for alice and bob only')
      // Sanity: the authorized peer really does see it (otherwise the
      // "carol can't" half of this test would be vacuous).
      assert.equal(dec.decode(await storeB.get('shared.txt')), 'for alice and bob only')

      // Carol was never granted anything, and nobody's manifest-sync ever
      // watch()es her -- her own local manifest never receives this key.
      await assert.rejects(
        () => storeC.get('shared.txt'),
        (err) => err instanceof CloudStorageNotFoundError && err.reason === 'not-found',
      )

      // Carol's own put() always succeeds locally (Phase G's durability
      // contract: a local write can never fail) -- but it must never reach
      // the real, shared bucket. See cloud-storage.mjs's module doc
      // comment's "KNOWN LIMITATION" section for why this is the
      // architecturally correct notion of "fails cleanly" here.
      const carolPut = await storeC.put('mallory-planted-key.txt', 'should never be visible to alice or bob')
      assert.equal(carolPut.stored, true)
      assert.equal(carolPut.durability, 'local-only')

      // Give any (non-existent, but let's be sure) propagation a moment,
      // then confirm neither authorized peer ever saw Carol's key.
      await new Promise((r) => setTimeout(r, 100))
      const aliceKeys = (await storeA.list()).map((e) => e.key)
      const bobKeys = (await storeB.list()).map((e) => e.key)
      assert.ok(!aliceKeys.includes('mallory-planted-key.txt'))
      assert.ok(!bobKeys.includes('mallory-planted-key.txt'))
    } finally {
      await storeA.close()
      await storeB.close()
      await storeC.close()
    }
  })
})

// ---------------------------------------------------------------------------
// Phase K: revoke denies a FORMERLY-authorized peer's next write -- the
// write-side counterpart to test/real-peer/cloud-storage.test.mjs's
// "revoke denies the next read" proof (which runs over a real WebRTC
// connection). This half is deliberately kept here, over the cheap
// in-memory bus, rather than duplicated into the real-peer suite -- see
// that file's own header comment for the full rationale. Short version:
// this is an ACL/architecture property (does manifest-sync's "gate before
// merge" check the CURRENT, post-revoke registry state, or something
// stale/cached), not a transport property -- proving it needs a peer whose
// write attempt genuinely reaches another peer and gets rejected, not a
// real DataChannel underneath that attempt.
//
// Structural note (same one test 4 of the real-peer suite documents):
// `CloudStorage.grant()` only makes the GRANTING peer watch (broadcast
// future manifest changes to) the grantee -- a plain granted peer's own
// writes are never broadcast anywhere on their own. So for bob's write to
// ever have a chance of reaching alice at all (authorized or not), bob must
// also be a co-admin who calls his OWN `grant()` on alice (a legitimate
// multi-admin bucket setup, not a test-only shortcut) -- otherwise this
// test would trivially "pass" for the wrong reason (bob's write was never
// going anywhere in the first place, authorized or not), the same trap the
// module doc comment for the real-peer suite calls out explicitly.
// ---------------------------------------------------------------------------

describe('CloudStorage: revoke also denies a revoked peer\'s writes from ever reaching the shared bucket', () => {
  it("a key bob writes AFTER being revoked never becomes visible to alice, even though bob's own write attempt genuinely reaches her", async () => {
    const bus = createBus()
    const alice = await createPeer('alice')
    const bob = await createPeer('bob')

    const storeA = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(alice), dbName: freshDbName('alice'), manifestWaitMs: 500 })
    const storeB = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(bob), dbName: freshDbName('bob'), manifestWaitMs: 1500 })

    try {
      await storeA.becomeAdmin()
      markConnected(bob, alice)
      markConnected(alice, bob)

      // Promote bob to a co-admin and have HIM grant alice in turn, so
      // bob's own writes are actually broadcast toward alice (see the
      // describe block's doc comment for why this step is load-bearing,
      // not incidental).
      await storeA.grant(bob.podId, ['read', 'write', 'list', 'admin'])
      await storeB.grant(alice.podId, ['read', 'write', 'list'])

      // Sanity: while bob is still authorized, his write really does reach
      // alice -- otherwise the "after revoke" half below would be vacuous.
      await storeB.put('before-revoke.txt', 'bob wrote this while authorized')
      await waitFor(async () => {
        const keys = (await storeA.list()).map((e) => e.key)
        return keys.includes('before-revoke.txt')
      }, 2000, "alice to observe bob's pre-revoke write")
      assert.equal(dec.decode(await storeA.get('before-revoke.txt')), 'bob wrote this while authorized')

      await storeA.revoke(bob.podId, ['read', 'write', 'list', 'admin'])

      // Bob's own manifest-sync watchTarget for alice is untouched by
      // alice's revoke() (that only clears ALICE's own watch of BOB) -- so
      // this write is still actually SENT to alice, and must be rejected by
      // HER OWN manifest-sync ACL gate re-checking bob's now-revoked access,
      // not merely never attempted.
      const putRes = await storeB.put('after-revoke.txt', 'bob must never see this land in the real bucket')
      assert.equal(putRes.stored, true, "bob's own local write never fails -- see cloud-storage.mjs's KNOWN LIMITATION section")
      assert.equal(putRes.durability, 'local-only')

      // Give the (rejected) propagation attempt a real chance to land, then
      // confirm alice's manifest never accepted it.
      await new Promise((r) => setTimeout(r, 300))
      const aliceKeys = (await storeA.list()).map((e) => e.key)
      assert.ok(!aliceKeys.includes('after-revoke.txt'), "the revoked peer's post-revoke write must never become visible in the shared bucket")
      assert.ok(aliceKeys.includes('before-revoke.txt'), 'the pre-revoke write remains visible -- revoke is not retroactive')
    } finally {
      await storeA.close()
      await storeB.close()
    }
  })
})

// ---------------------------------------------------------------------------
// put()'s durability flag, through the public API -- mirrors
// chunk-replication.test.mjs's own "eager push on put()" suite, but proven
// end-to-end through CloudStorage rather than the raw service.
// ---------------------------------------------------------------------------

describe('CloudStorage: put() durability flag reflects real replica connectivity', () => {
  it('is "replicated" when a designated replica is connected, and "local-only" once that replica goes offline', async () => {
    const bus = createBus()
    const alice = await createPeer('alice')
    const bob = await createPeer('bob')

    const storeA = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(alice), dbName: freshDbName('alice'), manifestWaitMs: 500 })
    const storeB = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(bob), dbName: freshDbName('bob'), manifestWaitMs: 1500 })

    try {
      await storeA.becomeAdmin()
      // Alice (the writer) needs Bob marked connected in HER OWN registry
      // for chunk-replication's eager push to select him as a target.
      markConnected(alice, bob)
      // Bob must also accept Alice's pushed chunks (write access) -- and
      // designating him a replica is itself a grant.
      await storeA.grant(bob.podId, ['read', 'write'])
      await storeA.designateReplica(bob.podId)
      assert.deepEqual(new Set(storeA.effectiveGrants().grants[bob.podId]), new Set([
        `${storeA.resource}:read`, `${storeA.resource}:write`, `${storeA.resource}:replica`,
      ]))

      const putRes1 = await storeA.put('online.txt', 'replicated while bob is connected')
      assert.equal(putRes1.durability, 'replicated')
      assert.deepEqual(putRes1.replicatedTo, [bob.podId])

      // Bob goes offline (per alice's own registry bookkeeping).
      alice.registry.disconnect(bob.podId)

      const putRes2 = await storeA.put('offline.txt', 'local-only once bob is offline')
      assert.equal(putRes2.durability, 'local-only')
      assert.deepEqual(putRes2.replicatedTo, [])
    } finally {
      await storeA.close()
      await storeB.close()
    }
  })
})

// ---------------------------------------------------------------------------
// Constructor validation
// ---------------------------------------------------------------------------

describe('CloudStorage: constructor validation', () => {
  it('throws when bucket or node is missing/malformed', async () => {
    const alice = await createPeer('alice')
    const bus = createBus()
    assert.throws(() => new CloudStorage({ node: bus.nodeFor(alice) }), /bucket is required/)
    assert.throws(() => new CloudStorage({ bucket: BUCKET }), /node is required/)
    assert.throws(() => new CloudStorage({ bucket: BUCKET, node: { podId: 'x' } }), /wallet is required/)
    assert.throws(() => new CloudStorage({ bucket: BUCKET, node: { podId: 'x', wallet: alice.wallet } }), /registry is required/)
  })

  it('network is optional: composing D/E/F/G never requires one, since none of those services declare createBackend', async () => {
    const alice = await createPeer('alice')
    // Minimal single-peer duck-typed node -- no bus needed for this assertion.
    const soloNode = {
      podId: alice.podId,
      wallet: alice.wallet,
      registry: alice.registry,
      onIncomingData() { return () => {} },
      async sendTo() {},
    }
    const store = new CloudStorage({ bucket: BUCKET, node: soloNode })
    await store.close()
  })
})

// ---------------------------------------------------------------------------
// The founder: whose becomeAdmin() counts, and where that is kept.
// ---------------------------------------------------------------------------

describe('CloudStorage: the founder of a bucket', () => {
  /** A peer's own bootstrap record for the bucket, with an `at` of its choosing, as the grant-log service sends it. */
  async function bootstrapEnvelope(peer, at) {
    const resource = `s3:${BUCKET}`
    const fields = { action: 'grant', at, pubKey: peer.podId, scope: `${resource}:admin`, signedBy: peer.podId } // sorted keys
    const signature = await peer.wallet.sign(peer.podId, enc.encode(JSON.stringify(fields)))
    const record = {
      ...fields,
      signedByPubKeyBytes: Buffer.from(await peer.wallet.getPublicKeyBytes(peer.podId)).toString('base64url'),
      signature: Buffer.from(signature).toString('base64url'),
    }
    return { type: 'grant-log', resource, orSet: { elements: [{ element: JSON.stringify(record), tags: [`${peer.podId}:1`] }], tombstones: [] } }
  }

  /** `peer` sends `store`'s peer its own bootstrap and asks for the key. Returns the key deliveries it was sent. */
  async function bootstrapAndAsk(bus, peer, toPodId, at = 0) {
    const node = bus.nodeFor(peer)
    const deliveries = []
    const off = node.onIncomingData((_from, data) => { if (data?.type === 'bucket-key' && data.kind === 'deliver') deliveries.push(data) })
    const { publicKey } = await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])
    const encryptionPublicKey = Buffer.from(await crypto.subtle.exportKey('raw', publicKey)).toString('base64')
    await node.sendTo(toPodId, await bootstrapEnvelope(peer, at))
    await new Promise((r) => setTimeout(r, 60))
    await node.sendTo(toPodId, { type: 'bucket-key', resource: `s3:${BUCKET}`, kind: 'announce', encryptionPublicKey })
    await new Promise((r) => setTimeout(r, 100))
    off()
    return deliveries
  }

  it('another peer\'s bootstrap changes nothing on the founder and gets no key, whatever its `at`', async () => {
    const bus = createBus()
    const [alice, carol] = [await createPeer('alice'), await createPeer('carol')]
    const store = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(alice), dbName: freshDbName('alice') })
    try {
      await store.becomeAdmin()
      await store.put('a.txt', 'a')
      assert.deepEqual(await bootstrapAndAsk(bus, carol, alice.podId), [])
      assert.deepEqual(store.effectiveGrants().admins, [alice.podId])
      assert.equal(store.effectiveGrants().grants[carol.podId], undefined)
      assert.equal(await store.founder(), alice.podId)
    } finally {
      await store.close()
    }
  })

  it('the founder is stored with the key: it is kept over a restart, before anything is called', async () => {
    const bus = createBus()
    const [alice, carol] = [await createPeer('alice'), await createPeer('carol')]
    const dbName = freshDbName('alice')
    const open = () => new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(alice), dbName })
    let store = open()
    await store.becomeAdmin()
    await store.put('a.txt', 'a')
    await store.close()

    store = open()
    try {
      assert.deepEqual(await bootstrapAndAsk(bus, carol, alice.podId), [])
      assert.deepEqual(store.effectiveGrants().admins, [])
      assert.equal(await store.founder(), alice.podId)
      await store.becomeAdmin()
      assert.deepEqual(store.effectiveGrants().admins, [alice.podId])
      assert.equal(dec.decode(await store.get('a.txt')), 'a', 'the key was kept too')
    } finally {
      await store.close()
    }
  })

  it('a granted peer keeps the founder over a restart too', async () => {
    const bus = createBus()
    const [alice, bob, carol] = [await createPeer('alice'), await createPeer('bob'), await createPeer('carol')]
    const dbName = freshDbName('bob')
    const open = () => new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(bob), dbName, manifestWaitMs: 1500 })
    const storeA = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(alice), dbName: freshDbName('alice') })
    let storeB = open()
    markConnected(bob, alice)
    try {
      await storeA.becomeAdmin()
      await storeA.put('a.txt', 'a')
      await storeA.grant(bob.podId, ['read', 'list'])
      assert.equal(dec.decode(await storeB.get('a.txt')), 'a')
      await storeB.close()

      storeB = open()
      assert.deepEqual(await bootstrapAndAsk(bus, carol, bob.podId), [])
      assert.equal(await storeB.founder(), alice.podId)
      await storeA.grant(bob.podId, ['read', 'list'])
      await waitFor(() => storeB.effectiveGrants().admins.includes(alice.podId), 2000, 'the real log to be followed')
    } finally {
      await storeA.close()
      await storeB.close()
    }
  })

  it('the peer that makes the key is the founder, also without becomeAdmin()', async () => {
    const bus = createBus()
    const [alice, carol] = [await createPeer('alice'), await createPeer('carol')]
    const store = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(alice), dbName: freshDbName('alice') })
    try {
      await store.put('own.txt', 'local')
      assert.equal(await store.founder(), alice.podId)
      assert.deepEqual(await bootstrapAndAsk(bus, carol, alice.podId), [])
      assert.deepEqual(store.effectiveGrants().admins, [])
    } finally {
      await store.close()
    }
  })

  it('a peer that joins with the invite follows the founder, whoever it hears first, and waits for the key', async () => {
    const bus = createBus()
    const [alice, bob, carol] = [await createPeer('alice'), await createPeer('bob'), await createPeer('carol')]
    const storeA = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(alice), dbName: freshDbName('alice'), founder: alice.podId })
    const invite = { bucket: storeA.bucket, founder: await storeA.founder() }
    const storeB = new CloudStorage({ ...invite, node: bus.nodeFor(bob), dbName: freshDbName('bob'), manifestWaitMs: 1500 })
    markConnected(bob, alice)
    try {
      await bootstrapAndAsk(bus, carol, bob.podId)
      assert.deepEqual(storeB.effectiveGrants().admins, [])
      // No grant has arrived, but bob knows the bucket is not his to make a key for.
      await assert.rejects(() => storeB.put('early.txt', 'x', { manifestWaitMs: 50 }), (err) => err.code === 'CLOUD_STORAGE_KEY_UNAVAILABLE')
      await storeA.becomeAdmin()
      await storeA.put('a.txt', 'a')
      await storeA.grant(bob.podId, ['read', 'write', 'list'])
      assert.equal(dec.decode(await storeB.get('a.txt')), 'a')
      assert.deepEqual(storeB.effectiveGrants().admins, [alice.podId])
    } finally {
      await storeA.close()
      await storeB.close()
    }
  })

  it('a second tab on the same storage keeps the stored founder, and does not send the key for another one', async () => {
    const [alice, carol] = [await createPeer('alice'), await createPeer('carol')]
    for (const heard of ['after', 'before']) { // carol is heard after, or before, the other tab creates the bucket
      const dbName = freshDbName(`alice-${heard}`)
      const [bus, otherBus] = [createBus(), createBus()]
      const store = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(alice), dbName })
      const otherTab = new CloudStorage({ bucket: BUCKET, node: otherBus.nodeFor(alice), dbName, founder: alice.podId })
      try {
        assert.equal(await store.founder(), null)
        if (heard === 'before') await bootstrapAndAsk(bus, carol, alice.podId)
        await otherTab.becomeAdmin()
        await otherTab.put('a.txt', 'a')
        assert.deepEqual(await bootstrapAndAsk(bus, carol, alice.podId), [], heard)
      } finally {
        await store.close()
        await otherTab.close()
      }
      const next = new CloudStorage({ bucket: BUCKET, node: createBus().nodeFor(alice), dbName })
      assert.equal(await next.founder(), alice.podId, heard)
      await next.close()
    }
  })

  it('an invite to another peer\'s bucket of the same name does not get the key stored here, or replace its founder', async () => {
    const [alice, carol] = [await createPeer('alice'), await createPeer('carol')]
    const dbName = freshDbName('alice')
    const open = (bus, founder) => new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(alice), dbName, founder })
    let store = open(createBus(), alice.podId)
    await store.becomeAdmin()
    await store.put('a.txt', 'a')
    await store.close()

    const bus = createBus()
    store = open(bus, carol.podId)
    try {
      assert.deepEqual(await bootstrapAndAsk(bus, carol, alice.podId), [])
      assert.deepEqual(store.effectiveGrants(), { admins: [], grants: {} })
      await assert.rejects(() => store.founder(), (err) => err.code === 'CLOUD_STORAGE_FOUNDER_MISMATCH')
    } finally {
      await store.close()
    }
    store = open(createBus())
    assert.equal(await store.founder(), alice.podId)
    assert.equal(dec.decode(await store.get('a.txt')), 'a')
    await store.close()
  })

  it('a founder learned without the option is replaced by the option while no key is held', async () => {
    const [bob, carol, alice] = [await createPeer('bob'), await createPeer('carol'), await createPeer('alice')]
    const dbName = freshDbName('bob')
    const bus = createBus()
    let store = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(bob), dbName })
    await bootstrapAndAsk(bus, carol, bob.podId)
    assert.equal(await store.founder(), carol.podId)
    await store.close()
    for (const founder of [alice.podId, undefined]) {
      store = new CloudStorage({ bucket: BUCKET, node: createBus().nodeFor(bob), dbName, founder })
      assert.equal(await store.founder(), alice.podId)
      await store.close()
    }
  })

  it('a creator with a new identity continues its stored bucket by passing itself as `founder`', async () => {
    const [before, now] = [await createPeer('before'), await createPeer('now')]
    const dbName = freshDbName('alice')
    let store = new CloudStorage({ bucket: BUCKET, node: createBus().nodeFor(before), dbName })
    await store.becomeAdmin()
    await store.put('a.txt', 'a')
    await store.close()

    store = new CloudStorage({ bucket: BUCKET, node: createBus().nodeFor(now), dbName })
    await assert.rejects(() => store.becomeAdmin(), (err) => err.message.includes(before.podId) && err.message.includes('founder'))
    await store.close()

    store = new CloudStorage({ bucket: BUCKET, node: createBus().nodeFor(now), dbName, founder: now.podId })
    await store.becomeAdmin()
    assert.deepEqual(store.effectiveGrants().admins, [now.podId])
    assert.equal(dec.decode(await store.get('a.txt')), 'a')
    await store.close()
  })

  describe('a key stored by a release that did not keep the founder', () => {
    /** Key storage as such a release left it. */
    function oldKeyStorage() {
      let docs = [{ id: 'bucket-key', key: Buffer.alloc(32, 7).toString('base64') }]
      return { load: async () => structuredClone(docs), save: async (d) => { docs = structuredClone(d) }, ids: () => docs.map((d) => d.id) }
    }

    it('is used but sent to nobody while the founder is only what another peer said, and that is not stored', async () => {
      const bus = createBus()
      const [bob, carol] = [await createPeer('bob'), await createPeer('carol')]
      const keyStorage = oldKeyStorage()
      const store = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(bob), dbName: freshDbName('bob'), keyStorage })
      try {
        assert.deepEqual(await bootstrapAndAsk(bus, carol, bob.podId), [])
        assert.deepEqual(keyStorage.ids(), ['bucket-key'])
        await store.put('b.txt', 'b')
        assert.equal(dec.decode(await store.get('b.txt')), 'b')
      } finally {
        await store.close()
      }
    })

    for (const [name, opts, act] of [
      ['becomeAdmin() on its creator', () => ({}), (store) => store.becomeAdmin()],
      ['the founder option', (podId) => ({ founder: podId }), (store) => store.becomeAdmin()],
    ]) {
      it(`${name} settles it: the founder is stored and grants send the key`, async () => {
        const bus = createBus()
        const [alice, bob] = [await createPeer('alice'), await createPeer('bob')]
        const keyStorage = oldKeyStorage()
        const storeA = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(alice), dbName: freshDbName('alice'), keyStorage, ...opts(alice.podId) })
        const storeB = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(bob), dbName: freshDbName('bob'), manifestWaitMs: 1500 })
        markConnected(bob, alice)
        try {
          await act(storeA)
          assert.deepEqual(keyStorage.ids(), ['bucket-key', 'bucket-founder'])
          await storeA.put('a.txt', 'a')
          await storeA.grant(bob.podId, ['read', 'list'])
          assert.equal(dec.decode(await storeB.get('a.txt')), 'a')
        } finally {
          await storeA.close()
          await storeB.close()
        }
      })
    }

    const ALL = ['read', 'write', 'list', 'delete']

    it('a key of its own is not replaced by the delivered one, so what another tab writes with it stays readable', async () => {
      const bus = createBus()
      const [alice, bob] = [await createPeer('alice'), await createPeer('bob')]
      const [dbName, keyStorage] = [freshDbName('bob'), oldKeyStorage()]
      const refused = []
      const storeA = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(alice), dbName: freshDbName('alice') })
      const tab = (onLog) => new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(bob), dbName, keyStorage, founder: alice.podId, manifestWaitMs: 300, onLog })
      const logRefused = (event, data) => { if (event === 'key-distribution:deliver-handler-error') refused.push(data.error) }
      const tabs = [tab(logRefused), tab(logRefused)]
      markConnected(bob, alice)
      try {
        for (const t of tabs) await t.list()
        await storeA.becomeAdmin()
        await storeA.put('from-alice.txt', 'alice')
        await tabs[1].put('before.txt', 'before')
        await storeA.grant(bob.podId, ALL)
        await waitFor(() => refused.length > 0, 2000, 'the delivered key to be refused')
        assert.match(refused[0], /different bucket key is already stored/)
        await tabs[1].put('after.txt', 'after')
        tabs.push(tab())
        for (const name of ['before', 'after']) assert.equal(dec.decode(await tabs[2].get(`${name}.txt`)), name)
        await assert.rejects(() => tabs[2].get('from-alice.txt'))
      } finally {
        for (const t of [storeA, ...tabs]) await t.close()
      }
    })

    it('a key that no object uses is not replaced either', async () => {
      const bus = createBus()
      const [alice, bob] = [await createPeer('alice'), await createPeer('bob')]
      const refused = []
      const received = []
      const storeA = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(alice), dbName: freshDbName('alice') })
      const storeB = new CloudStorage({
        bucket: BUCKET, node: bus.nodeFor(bob), dbName: freshDbName('bob'), keyStorage: oldKeyStorage(), founder: alice.podId, manifestWaitMs: 300,
        onLog: (event, data) => {
          if (event === 'key-distribution:deliver-handler-error') refused.push(data.error)
          if (event === 'key-distribution:received') received.push(data)
        },
      })
      markConnected(bob, alice)
      try {
        await storeA.becomeAdmin()
        await storeA.put('a.txt', 'alice')
        await storeA.grant(bob.podId, ALL)
        await waitFor(() => refused.length + received.length > 0, 2000, 'the key to be delivered')
        assert.deepEqual(received, [])
        assert.match(refused[0], /different bucket key is already stored/)
      } finally {
        await storeA.close()
        await storeB.close()
      }
    })

    it('a granted peer given the founder option sends the key on again', async () => {
      const bus = createBus()
      const [alice, bob, carol] = [await createPeer('alice'), await createPeer('bob'), await createPeer('carol')]
      const store = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(bob), dbName: freshDbName('bob'), keyStorage: oldKeyStorage(), founder: carol.podId })
      try {
        assert.equal((await bootstrapAndAsk(bus, alice, bob.podId)).length, 0)
        assert.equal((await bootstrapAndAsk(bus, carol, bob.podId)).length > 0, true)
      } finally {
        await store.close()
      }
    })
  })
})

// ---------------------------------------------------------------------------
// Messages between peers have a size limit (#561)
// ---------------------------------------------------------------------------

describe('CloudStorage: every chunk fits one message between peers', () => {
  const pattern = (n) => { const d = new Uint8Array(n); for (let i = 0; i < n; i++) d[i] = (i * 31) % 251; return d }
  const same = (a, b) => Buffer.from(a).equals(Buffer.from(b))

  /** alice (admin) and bob (granted) on a bus with the smallest limit any link has. */
  async function pair(t, { replica = true, aliceDb = freshDbName('limit-a'), maxMessageBytes = MAX_LINK_MESSAGE_BYTES } = {}) {
    const [alice, bob] = [await createPeer('alice'), await createPeer('bob')]
    markConnected(alice, bob)
    markConnected(bob, alice)
    const sent = []
    const bus = createBus({ maxMessageBytes, onSend: (m) => sent.push(m) })
    const logs = []
    const node = { a: bus.nodeFor(alice), b: bus.nodeFor(bob) }
    const a = new CloudStorage({ bucket: BUCKET, node: node.a, dbName: aliceDb, onLog: (event, info) => logs.push({ event, ...info }) })
    const b = new CloudStorage({ bucket: BUCKET, node: node.b, dbName: freshDbName('limit-b') })
    t.after(async () => { await a.close(); await b.close() })
    await a.becomeAdmin()
    await a.grant(bob.podId, ['read', 'write', 'list'])
    if (replica) await a.designateReplica(bob.podId)
    return { alice, bob, a, b, sent, logs, node }
  }

  it('the largest chunk makes a message well under the limit', async (t) => {
    const { a, sent } = await pair(t)
    assert.equal((await a.put('k', pattern(STORED_CHUNK_BYTES + 1))).durability, 'replicated')
    const pushes = sent.filter((m) => m.data.kind === 'chunk-push')
    assert.equal(pushes.length, 2)
    const largest = Math.max(...pushes.map((m) => m.size))
    assert.ok(largest <= MAX_LINK_MESSAGE_BYTES * 0.75, `${largest} bytes`)
    assert.ok(largest > MAX_LINK_MESSAGE_BYTES / 2, `${largest} bytes: chunks could be larger`)
  })

  for (const size of [1, 190_000, 250_000, 1_000_000, 11_000_000]) {
    it(`${size} bytes: pushed to a replica, and fetched`, async (t) => {
      const data = pattern(size)
      const pushed = await pair(t)
      assert.equal((await pushed.a.put('k', data)).durability, 'replicated')
      assert.ok(same(await pushed.b.get('k'), data))
      const fetched = await pair(t, { replica: false })
      assert.equal((await fetched.a.put('k', data)).durability, 'local-only')
      assert.ok(same(await fetched.b.get('k'), data))
    })
  }

  it('only a few chunks are on the way to a replica at a time', async (t) => {
    const { a, bob, sent, node } = await pair(t)
    let most = 0
    const acked = () => sent.filter((m) => m.data.kind === 'replicate-ack').length
    node.a.onIncomingData(() => { most = Math.max(most, sent.filter((m) => m.to === bob.podId && m.data.kind === 'chunk-push').length - acked()) })
    assert.equal((await a.put('k', pattern(40 * STORED_CHUNK_BYTES))).durability, 'replicated')
    assert.ok(most > 1 && most <= 8, `${most} chunks`)
  })

  it('a chunk that cannot be sent is reported at once, not after a timeout', async (t) => {
    // a link with a smaller limit than any we know
    const { a, b, logs } = await pair(t, { maxMessageBytes: 100_000 })
    let start = Date.now()
    const res = await a.put('k', pattern(STORED_CHUNK_BYTES))
    assert.equal(res.durability, 'local-only')
    assert.ok(Date.now() - start < 1000, `put took ${Date.now() - start} ms`)
    assert.match(logs.find((l) => l.event === 'chunk-replication:push-failed').error, /over the limit/)
    start = Date.now()
    await assert.rejects(b.get('k'), /the chunk could not be sent/)
    assert.ok(Date.now() - start < 1000, `get took ${Date.now() - start} ms`)
  })

  /** Store `data` as releases up to 0.31.0 did: in chunks of 256 KiB. Returns the manifest's chunks. */
  async function storeAsBefore(dbName, podId, key, data) {
    const backend = createCloudStorageBackend({ bucket: BUCKET, dbName, nodeId: podId })
    const aes = await crypto.subtle.importKey('raw', await backend.exportKeyRaw(), 'AES-GCM', false, ['encrypt'])
    const chunks = []
    for (let at = 0; at < data.length; at += 256 * 1024) {
      const iv = crypto.getRandomValues(new Uint8Array(12))
      const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aes, data.subarray(at, at + 256 * 1024)))
      const cid = Buffer.from(await crypto.subtle.digest('SHA-256', sealed)).toString('hex')
      await backend.putChunkRaw(cid, sealed)
      chunks.push({ cid, iv: Buffer.from(iv).toString('base64') })
    }
    const value = { chunks, size: data.length, contentType: null, metadata: {}, version: 1, updatedAt: Date.now() }
    await backend.mergeManifestEntries({ entries: { [key]: { value, timestamp: Date.now(), nodeId: podId, tombstone: false } } })
    await backend.close()
    return chunks
  }

  it('an object stored with 256 KiB chunks reaches another peer as it is, in parts', async (t) => {
    const aliceDb = freshDbName('before')
    const data = pattern(600_000)
    const { a, b, alice, bob, sent } = await pair(t, { replica: false, aliceDb })
    const chunks = await storeAsBefore(aliceDb, alice.podId, 'old', data)
    await a.close()
    // the same peer again, on what is stored
    const bus = createBus({ maxMessageBytes: MAX_LINK_MESSAGE_BYTES, onSend: (m) => sent.push(m) })
    const a2 = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(alice), dbName: aliceDb })
    const b2 = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(bob), dbName: freshDbName('before-b') })
    t.after(async () => { await a2.close(); await b2.close() })
    await a2.becomeAdmin()
    await a2.grant(bob.podId, ['read', 'list'])
    await b.close()
    sent.length = 0
    assert.ok(same(await b2.get('old'), data))
    const answers = sent.filter((m) => m.data.kind === 'chunk-fetch-response').map((m) => m.data)
    assert.deepEqual(answers.map((m) => [chunks.findIndex((c) => c.cid === m.cid), m.part, m.parts]),
      [[0, 0, 2], [0, 1, 2], [1, 0, 2], [1, 1, 2], [2, undefined, undefined]])

    // a peer with an earlier release does not say `parts`: it is told at once that the chunk does not fit
    const answer = new Promise((resolve) => bus.nodeFor(bob).onIncomingData((from, m) => { if (m.requestId === 'x') resolve(m) }))
    await bus.nodeFor(bob).sendTo(alice.podId, { type: 'chunk-replication', bucketId: BUCKET, kind: 'chunk-fetch-request', requestId: 'x', cid: chunks[0].cid })
    assert.match((await answer).error, /too many for one message/)
  })

  it('parts that do not make sense end the fetch', async (t) => {
    const { a, b, node } = await pair(t, { replica: false })
    await a.put('k', pattern(10))
    const send = node.a.sendTo
    for (const bad of [{ part: 0, parts: 1000 }, { part: 2, parts: 2 }, { part: 0, parts: 1 }, { part: -1, parts: 2 }, { part: 0, parts: '2' }]) {
      node.a.sendTo = (to, m, opts) => send(to, m.kind === 'chunk-fetch-response' ? { ...m, ...bad } : m, opts)
      await assert.rejects(b.get('k'), /malformed fetch response/, JSON.stringify(bad))
    }
    node.a.sendTo = send
    assert.ok(same(await b.get('k'), pattern(10)))
  })
})

describe('CloudStorage: get() on a replica while the object is still being sent (#581)', { concurrency: true }, () => {
  const pattern = (n) => { const d = new Uint8Array(n); for (let i = 0; i < n; i++) d[i] = (i * 31) % 251; return d }
  const same = (a, b) => assert.ok(Buffer.from(a).equals(Buffer.from(b)))

  /** alice (admin) puts to the replica bob; `busOptions` get the identities. */
  async function sending(t, busOptions, more = []) {
    const peers = {}
    for (const name of ['alice', 'bob', ...more]) peers[name] = await createPeer(name)
    for (const x of Object.values(peers)) for (const y of Object.values(peers)) if (x !== y) markConnected(x, y)
    const sent = []
    const bus = createBus({ maxMessageBytes: MAX_LINK_MESSAGE_BYTES, onSend: (m) => sent.push(m), ...busOptions(peers) })
    const stores = {}
    for (const [name, peer] of Object.entries(peers)) stores[name] = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(peer), dbName: freshDbName(`push-${name}`) })
    t.after(async () => { for (const store of Object.values(stores)) await store.close() })
    await stores.alice.becomeAdmin()
    for (const name of ['bob', ...more]) { // the others must know that bob may read
      await stores.alice.grant(peers[name].podId, ['read', 'write', 'list'])
      await stores.alice.designateReplica(peers[name].podId)
    }
    return { ...stores, peers, sent }
  }

  for (const [speed, size] of [[500, 3_000_000], [200, 2_000_000]]) {
    it(`${speed / 1000} MB/s: it gets the object, and a later get() asks nobody`, async (t) => {
      const { alice, bob, sent } = await sending(t, () => ({ bytesPerMs: speed }))
      const data = pattern(size)
      const { durability } = await alice.put('big', data)
      assert.equal(durability, 'local-only', 'it is still being sent')
      same(await bob.get('big', { manifestWaitMs: 10_000 }), data)
      sent.length = 0
      same(await bob.get('big'), data)
      assert.deepEqual(sent.filter((m) => m.data.kind === 'chunk-have-query'), [])
    })
  }

  it('eight get() at once at 0.5 MB/s: all get their object', async (t) => {
    const { alice, bob } = await sending(t, () => ({ bytesPerMs: 500 }))
    const objects = Array.from({ length: 8 }, (_, i) => pattern(500_000).fill(i, 0, 1000))
    await Promise.all(objects.map((data, i) => alice.put(`o${i}`, data)))
    const got = await Promise.all(objects.map((_, i) => bob.get(`o${i}`, { manifestWaitMs: 10_000 })))
    for (const [i, data] of objects.entries()) same(got[i], data)
  })

  it('small messages that overtake the data: it gets the object too', async (t) => {
    const { alice, bob } = await sending(t, () => ({ bytesPerMs: 500, overtakeBytes: 60_000 }))
    const data = pattern(3_000_000)
    await alice.put('big', data)
    same(await bob.get('big', { manifestWaitMs: 10_000 }), data)
  })

  it('the sender dies halfway: get() fails soon after', async (t) => {
    let pushed = 0
    let diedAt = null
    const { alice, bob } = await sending(t, ({ bob: { podId } }) => ({
      bytesPerMs: 500,
      drop: (to, m) => {
        if (to === podId && m.kind === 'chunk-push' && ++pushed === 12) diedAt = Date.now()
        return diedAt !== null
      },
    }))
    await alice.put('big', pattern(6_000_000))
    await assert.rejects(bob.get('big', { manifestWaitMs: 10_000 }), /no connected peer has chunk|timed out/)
    assert.ok(diedAt, 'it died after it had begun')
    // What was on the way at that moment still arrives: about 2 MB, in about 5 s.
    assert.ok(Date.now() - diedAt < 12_000, `${Date.now() - diedAt} ms after the last message was sent`)
  })

  it('the store is closed while get() waits for a chunk: it ends with an error (#589)', async (t) => {
    let asked
    const waits = new Promise((resolve) => { asked = resolve })
    const { alice, bob } = await sending(t, () => ({
      drop: (_to, m) => { if (m.kind === 'chunk-have-query') asked(); return m.kind === 'chunk-push' || m.kind === 'chunk-have-query' },
    }))
    await alice.put('big', pattern(1000))
    const ended = assert.rejects(bob.get('big', { manifestWaitMs: 10_000 }), /was closed/)
    await waits
    await bob.close()
    await ended
  })

  it('two peers have it, one on a slow link: get() does not wait for the slow one', async (t) => {
    let asked = null
    const { alice, bob, carol, peers } = await sending(t, ({ alice: a, bob: b }) => ({
      onSend: ({ data: m }) => { if (m.kind === 'chunk-have-query') asked ??= Date.now() },
      bytesPerMs: (from, to) => (from === a.podId && to === b.podId ? 200 : 20_000),
    }), ['carol'])
    const data = pattern(3_000_000) // 20 s on the slow link
    assert.deepEqual((await alice.put('big', data)).replicatedTo, [peers.carol.podId])
    same(await bob.get('big', { manifestWaitMs: 20_000 }), data)
    // The list itself comes only from alice, over the slow link. From then on:
    assert.ok(Date.now() - asked < 5000, `${Date.now() - asked} ms`)
    same(await carol.get('big'), data)
  })
})

describe('CloudStorage: what is too large leaves the store usable', () => {
  const store = async (t, dbName = freshDbName('large')) => {
    const peer = await createPeer('p')
    const s = new CloudStorage({ bucket: BUCKET, node: createBus().nodeFor(peer), dbName })
    t.after(() => s.close())
    return s
  }

  it('put() refuses a key or metadata over the limit, also with no data', async (t) => {
    const s = await store(t)
    await s.put('ok', 'fine')
    await assert.rejects(s.put('k', '', { metadata: { m: 'x'.repeat(17e6) } }), { code: 'CLOUD_STORAGE_TOO_LARGE' })
    await assert.rejects(s.put('k'.repeat(17e6), ''), { code: 'CLOUD_STORAGE_TOO_LARGE' })
    assert.equal(dec.decode(await s.get('ok')), 'fine')
  })

  it('a get() that is too large, or a delete() with a huge key, fails, and the next call works', async (t) => {
    const dbName = freshDbName('oversized')
    const backend = createCloudStorageBackend({ bucket: BUCKET, dbName, maxMessageBytes: 64 << 20 })
    const socket = await backend.connect()
    await socket.write(enc.encode(JSON.stringify({ op: 'put', key: 'huge', data: Buffer.alloc(15e6, 3).toString('base64') })))
    await socket.read()
    await backend.close()
    const s = await store(t, dbName)
    await assert.rejects(s.get('huge'), /larger than/)
    assert.equal((await s.stat('huge')).size, 15e6)
    await assert.rejects(s.delete('k'.repeat(17e6)), { code: 'CLOUD_STORAGE_TOO_LARGE' })
    await s.put('ok', 'fine')
    assert.equal(dec.decode(await s.get('ok')), 'fine')
  })
})

const ALL = ['read', 'write', 'list', 'delete']
const keys = async (store) => (await store.list()).map((e) => e.key).sort()

/**
 * Stores of one bucket for `labels`; the first makes it. A node throws for a peer in `away`, as a `PeerNode` without a
 * session does. `lists` records who sent whom a page of the list.
 */
async function rig(t, labels) {
  const away = new Set()
  const lists = []
  const bus = createBus()
  const peers = {}
  for (const label of labels) peers[label] = await createPeer(label)
  const stores = {}
  const open = (label, dbName = freshDbName(label)) => {
    const node = bus.nodeFor(peers[label])
    const id = peers[label].podId
    const store = new CloudStorage({
      bucket: BUCKET, dbName, manifestWaitMs: 3000, founder: peers[labels[0]].podId,
      node: {
        ...node,
        sendTo: async (to, data) => {
          if (away.has(id) || away.has(to)) throw new Error('no session')
          if (data?.payload?.type === 'lww-map' && Object.keys(data.payload.crdt.entries).length > 0) lists.push({ from: id, to, keys: Object.keys(data.payload.crdt.entries) })
          await node.sendTo(to, data)
        },
      },
    })
    stores[label] = store
    return { store, dbName }
  }
  for (const a of labels) for (const b of labels) if (a !== b) markConnected(peers[a], peers[b])
  t.after(async () => { for (const store of Object.values(stores)) await store.close() })
  for (const label of labels) open(label)
  await stores[labels[0]].becomeAdmin()
  return { peers, stores, away, lists, open }
}
const granted = (store, id) => waitFor(() => store.effectiveGrants().grants[id]?.includes('s3:photos:write'), 3000, 'the grant to arrive')

describe("CloudStorage: a granted peer's changes reach the bucket's admins (#614)", { concurrency: true }, () => {
  it('a put() and a delete() of a granted peer are in the list of the peer that granted it, which can read the object', async (t) => {
    const { peers: { bob }, stores } = await rig(t, ['alice', 'bob'])
    await stores.alice.put('one', '1')
    await stores.alice.put('three', '3')
    await stores.alice.grant(bob.podId, ALL)
    await granted(stores.bob, bob.podId)
    await waitFor(async () => (await keys(stores.bob)).length === 2, 3000, "bob's list")

    await stores.bob.put('two', '2')
    await stores.bob.delete('one')

    await waitFor(async () => String(await keys(stores.alice)) === 'three,two', 3000, "bob's changes in alice's list")
    assert.equal(dec.decode(await stores.alice.get('two')), '2')
  })

  for (const op of ['put', 'delete']) {
    it(`a ${op}() while the granting peer is away reaches it when it is back`, async (t) => {
      const { peers: { alice, bob }, stores, away } = await rig(t, ['alice', 'bob'])
      await stores.alice.put('one', '1')
      await stores.alice.grant(bob.podId, ALL)
      await granted(stores.bob, bob.podId)
      await waitFor(async () => (await keys(stores.bob)).length === 1, 3000, "bob's list")

      away.add(alice.podId)
      if (op === 'put') await stores.bob.put('two', '2')
      else await stores.bob.delete('one')
      await new Promise((r) => setTimeout(r, 300))
      assert.deepEqual(await keys(stores.alice), ['one'])
      away.delete(alice.podId)

      await waitFor(async () => String(await keys(stores.alice)) === (op === 'put' ? 'one,two' : ''), 8000, `bob's ${op}() in alice's list`)
    })
  }

  it('changes of a peer that was closed before they arrived are sent when it is opened again', async (t) => {
    const { peers: { alice, bob }, stores, away, open } = await rig(t, ['alice', 'bob'])
    await stores.bob.close()
    const { dbName } = open('bob')
    await stores.alice.put('one', '1')
    await stores.alice.grant(bob.podId, ALL)
    await granted(stores.bob, bob.podId)
    away.add(alice.podId)
    await stores.bob.put('two', '2')
    await stores.bob.close()
    away.delete(alice.podId)

    open('bob', dbName)
    await granted(stores.bob, bob.podId)
    await waitFor(async () => String(await keys(stores.alice)) === 'one,two', 8000, "bob's put() in alice's list")
  })

  it('goes to every admin that may read, and to no other peer', async (t) => {
    const { peers: { alice, bob, carol, dave }, stores, lists } = await rig(t, ['alice', 'bob', 'carol', 'dave'])
    await stores.alice.put('one', '1')
    await stores.alice.grant(carol.podId, [...ALL, 'admin'])
    await stores.alice.grant(dave.podId, ALL)
    await stores.alice.grant(bob.podId, ALL)
    await granted(stores.bob, bob.podId)
    await granted(stores.carol, carol.podId)
    await stores.alice.grant(carol.podId, 'list') // sends carol the log, with bob's grant
    await waitFor(() => stores.carol.effectiveGrants().grants[bob.podId] !== undefined, 5000, "bob's grant at carol")

    await stores.bob.put('two', '2')
    await waitFor(async () => (await keys(stores.alice)).includes('two') && (await keys(stores.carol)).includes('two'), 5000, "bob's put() at both admins")
    await new Promise((r) => setTimeout(r, 200))
    assert.deepEqual([...new Set(lists.filter((l) => l.from === bob.podId).map((l) => l.to))].sort(), [alice.podId, carol.podId].sort())
  })

  it('a peer without access is sent nothing, nor is an admin that lost `read`; a peer that lost `write` stops sending', async (t) => {
    const { peers: { alice, bob, carol }, stores, lists } = await rig(t, ['alice', 'bob', 'carol'])
    await stores.alice.put('one', '1')
    await stores.alice.grant(carol.podId, [...ALL, 'admin'])
    await stores.alice.grant(bob.podId, ALL)
    await granted(stores.bob, bob.podId)
    const grantsOf = (id) => stores.bob.effectiveGrants().grants[id] ?? []
    const sent = (to) => lists.filter((l) => l.from === bob.podId && l.to === to).length
    await waitFor(() => grantsOf(carol.podId).includes('s3:photos:admin'), 5000, "carol's grant at bob")

    await stores.alice.revoke(carol.podId, 'read')
    await waitFor(() => !grantsOf(carol.podId).includes('s3:photos:read'), 5000, 'the revocation at bob')
    const before = sent(carol.podId)
    await stores.bob.put('two', '2')
    await waitFor(async () => (await keys(stores.alice)).includes('two'), 5000, "bob's put() at alice")
    assert.equal(sent(carol.podId), before, 'an admin without read is sent nothing')

    await stores.alice.revoke(bob.podId, 'write')
    await waitFor(() => !grantsOf(bob.podId).includes('s3:photos:write'), 5000, "bob's own revocation")
    const last = sent(alice.podId)
    await stores.bob.put('three', '3')
    await new Promise((r) => setTimeout(r, 300))
    assert.equal(sent(alice.podId), last, 'a peer without write sends nothing')
    assert.equal((await keys(stores.alice)).includes('three'), false)
  })

  it('an admin that learns of the grant only later gets the changes made before', async (t) => {
    const { peers: { alice, bob, carol }, stores, away, lists } = await rig(t, ['alice', 'bob', 'carol'])
    await stores.alice.put('one', '1')
    await stores.alice.grant(carol.podId, [...ALL, 'admin'])
    await granted(stores.carol, carol.podId)
    away.add(alice.podId)
    await stores.carol.grant(bob.podId, ALL)
    await granted(stores.bob, bob.podId)
    await stores.bob.put('two', '2')
    await waitFor(async () => (await keys(stores.carol)).includes('two'), 5000, "bob's put() at carol")
    away.delete(alice.podId)
    const refused = () => lists.filter((l) => l.from === bob.podId && l.to === alice.podId).length
    await waitFor(() => refused() > 0, 5000, 'bob to send alice his put()')
    assert.equal((await keys(stores.alice)).includes('two'), false, 'alice does not know of the grant')
    await stores.carol.grant(alice.podId, 'list') // sends alice the log, with bob's grant
    await waitFor(async () => (await keys(stores.alice)).includes('two'), 15_000, "bob's put() at alice")
  })
})

describe('CloudStorage: peers whose clocks differ', () => { // not concurrent: the clock is that of the process
  const YEAR = 365 * 24 * 60 * 60 * 1000

  /** `fn` with a clock that is `ms` ahead. */
  async function withClockAhead(ms, fn) {
    const real = Date.now
    Date.now = () => real() + ms
    try { return await fn() } finally { Date.now = real }
  }

  for (const [skew, name] of [[5000, '5 s'], [2 * YEAR, '2 years'], [9 * YEAR, '9 years']]) {
    for (const [fast, slow] of [['bob', 'alice'], ['alice', 'bob']]) {
      it(`${fast}'s clock is ${name} ahead: what ${slow} puts and deletes afterwards counts, for both`, async (t) => {
        const { peers: { bob }, stores } = await rig(t, ['alice', 'bob'])
        await stores.alice.put('one', 'first')
        await stores.alice.put('gone', 'first')
        await stores.alice.grant(bob.podId, ALL)
        await granted(stores.bob, bob.podId)
        await waitFor(async () => (await keys(stores.bob)).length === 2, 3000, "bob's list")

        await withClockAhead(skew, async () => {
          await stores[fast].put('one', 'fast')
          await stores[fast].put('two', 'fast')
          await stores[fast].delete('gone')
        })
        await waitFor(async () => String(await keys(stores[slow])) === 'one,two', 5000, `the changes at ${slow}`)
        await waitFor(async () => dec.decode(await stores[slow].get('one')) === 'fast', 5000, 'the new content')

        await stores[slow].put('one', 'slow')
        await stores[slow].put('gone', 'slow')
        await stores[slow].delete('two')
        for (const store of [stores[slow], stores[fast]]) {
          await waitFor(async () => String(await keys(store)) === 'gone,one', 5000, 'the list')
          await waitFor(async () => dec.decode(await store.get('one')) === 'slow', 5000, 'the content')
          assert.equal(dec.decode(await store.get('gone')), 'slow')
        }
      })
    }
  }

  it("a second store on the same storage, which has not read the other peer's entry, replaces it too", async (t) => {
    const alice = await createPeer('alice')
    const dbName = freshDbName('tab')
    const tab = () => new CloudStorage({ bucket: 'tabs', dbName, node: createBus().nodeFor(alice) })
    const [first, second] = [tab(), tab()]
    t.after(async () => { await first.close(); await second.close() })
    await first.becomeAdmin()
    await second.put('one', 'first')
    await withClockAhead(YEAR, () => first.put('one', 'ahead'))
    await second.put('one', 'last')
    assert.equal(dec.decode(await second.get('one')), 'last')
  })

  it('a peer whose clock starts in 1970 takes part as the others do', async (t) => {
    const { peers: { bob }, stores } = await rig(t, ['alice', 'bob'])
    await stores.alice.put('one', 'first')
    await stores.alice.grant(bob.podId, ALL)
    await granted(stores.bob, bob.podId)
    await waitFor(async () => (await keys(stores.bob)).length === 1, 3000, "bob's list")
    await withClockAhead(-Date.now(), () => stores.bob.put('one', 'bob'))
    await waitFor(async () => dec.decode(await stores.alice.get('one').catch(() => new Uint8Array())) === 'bob', 5000, "bob's put() at alice") // the step of the clock can end a transfer
  })
})

describe('CloudStorage: "replicated" means that the replica has the data and finds the object', () => {
  const data = (n) => new Uint8Array(n).fill(7)

  /** alice (admin, writer) and bob, a replica. */
  async function withReplica(t, busOptions = {}, scopes = ['read', 'write', 'list']) {
    const [alice, bob] = [await createPeer('alice'), await createPeer('bob')]
    markConnected(alice, bob)
    markConnected(bob, alice)
    const bus = createBus({ maxMessageBytes: MAX_LINK_MESSAGE_BYTES, ...busOptions })
    const a = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(alice), dbName: freshDbName('found-a') })
    const b = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(bob), dbName: freshDbName('found-b') })
    t.after(async () => { await a.close(); await b.close() })
    await a.becomeAdmin()
    if (scopes.length) await a.grant(bob.podId, scopes)
    await a.designateReplica(bob.podId)
    const replicated = []
    a.on('cloud-storage:replicated', (event) => replicated.push(event))
    return { alice, bob, a, b, bus, replicated }
  }

  it('an object whose list entry is too large for a message is local-only, and says why; the next one is not', async (t) => {
    const { bob, a, b, replicated } = await withReplica(t)
    const large = await a.put('large', 'x', { metadata: { note: 'n'.repeat(300_000) } })
    assert.equal(large.durability, 'local-only')
    assert.deepEqual(large.replicatedTo, [])
    assert.match(large.reason, /its entry in the object list has \d+ bytes, too many for one message/)
    const small = await a.put('small', 'y')
    assert.deepEqual({ ...small, version: 0 }, { stored: true, key: 'small', size: 1, version: 0, durability: 'replicated', replicatedTo: [bob.podId] })
    assert.equal(dec.decode(await b.get('small')), 'y')
    assert.deepEqual(replicated, [{ bucket: BUCKET, key: 'small', to: bob.podId }])
  })

  it('whenever put() answers "replicated", the replica has the object in its list at that moment', async (t) => {
    const { a, b } = await withReplica(t, { bytesPerMs: 5000 })
    for (let i = 0; i < 20; i++) {
      const { durability } = await a.put(`k${i}`, data(1000), { metadata: { note: 'n'.repeat(i * 5000) } })
      assert.equal(durability, 'replicated')
      assert.ok((await b.list()).some((o) => o.key === `k${i}`), `k${i}`)
    }
  })

  it('objects without data and replicas with no other access count too', async (t) => {
    const { bob, a } = await withReplica(t, {}, [])
    assert.deepEqual((await a.put('empty', new Uint8Array(0))).replicatedTo, [bob.podId])
  })

  it('a replica that does not confirm the list entry (0.31.0) is not called one, whatever it acknowledges', async (t) => {
    const { a, b, replicated } = await withReplica(t, { drop: (_to, msg) => msg.answer !== undefined })
    for (const key of ['one', 'two']) {
      const res = await a.put(key, 'x')
      assert.equal(res.durability, 'local-only')
      assert.match(res.reason, /does not confirm|not confirmed within/)
    }
    assert.match((await a.put('three', 'x')).reason, /does not confirm that it has the object in its list/)
    await waitFor(async () => (await b.list()).length === 3, 4000, 'the replica to have all three')
    assert.deepEqual(replicated, [])
  })

  it('says why: no replica, or one that takes nothing from this peer', async (t) => {
    const { alice, bob, a, b } = await withReplica(t)
    bob.registry.disconnect(alice.podId)
    alice.registry.disconnect(bob.podId)
    assert.equal((await a.put('k', 'x')).reason, 'no replica is connected')
    assert.equal(await b.list().then((l) => l.length >= 0), true)
  })

  it('a replica that is still checking the signature of the grant takes the object when it is done (#577)', async (t) => {
    // Only bob checks signatures here: alice made the records.
    const { subtle } = globalThis.crypto
    const { verify } = subtle
    let done
    const checked = new Promise((resolve) => { done = resolve })
    t.mock.method(subtle, 'verify', async (...args) => { await checked; return Reflect.apply(verify, subtle, args) })
    const { bob, a, b } = await withReplica(t)
    let result = null
    const put = a.put('k', data(1_000_000)).then((res) => { result = res })
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(result, null, `answered before the replica knew the grant: ${JSON.stringify(result)}`)
    done()
    await put
    assert.deepEqual([result.durability, result.replicatedTo, result.reason], ['replicated', [bob.podId], undefined])
    assert.deepEqual(await b.get('k'), data(1_000_000))
  })

  it('and still refuses it when the grant is not valid', async (t) => {
    const { subtle } = globalThis.crypto
    t.mock.method(subtle, 'verify', async () => { await new Promise((resolve) => setTimeout(resolve, 20)); return false })
    await assert.rejects(withReplica(t), { code: 'GRANT_LOG_NOT_CONFIRMED' })
  })

  /** A gate for the signature checks of records that `applies()` says; `open()` lets them go on. */
  function holdChecks(t, applies) {
    const { subtle } = globalThis.crypto
    const { verify } = subtle
    const gate = Promise.withResolvers()
    t.mock.method(subtle, 'verify', async (...args) => {
      if (applies(dec.decode(args[3]))) await gate.promise
      return Reflect.apply(verify, subtle, args)
    })
    return gate.resolve
  }

  it('grants of a peer that nobody named hold up only that peer (#577)', async (t) => {
    const { alice, bob, a, b, bus } = await withReplica(t)
    const mallory = await createPeer('mallory')
    const m = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(mallory), dbName: freshDbName('found-m') })
    t.after(() => m.close())
    const open = holdChecks(t, (record) => record.includes(mallory.podId))
    await m.becomeAdmin()
    await m.grant(bob.podId, ['read'])
    await m.put('from-mallory', 'x')
    const from = Date.now()
    for (const key of ['one', 'two']) assert.equal((await a.put(key, 'x')).durability, 'replicated')
    assert.ok(Date.now() - from < 1000, `${Date.now() - from} ms`)
    open()
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.deepEqual((await b.list()).map(({ key }) => key).sort(), ['one', 'two'])
    assert.equal(await b.founder(), alice.podId)
  })

  it('also when such a peer sends 500 grants every 50 ms', async (t) => {
    const { bob, a, bus } = await withReplica(t)
    const mallory = await createPeer('mallory')
    const node = bus.nodeFor(mallory)
    const signedByPubKeyBytes = Buffer.from(await mallory.wallet.getPublicKeyBytes(mallory.podId)).toString('base64url')
    const signature = Buffer.alloc(64, 1).toString('base64url')
    let at = 0
    const flood = setInterval(() => {
      const elements = Array.from({ length: 500 }, () => ({
        element: JSON.stringify({ pubKey: mallory.podId, scope: `s3:${BUCKET}:write`, action: 'grant', at: ++at, signedBy: mallory.podId, signedByPubKeyBytes, signature }),
        tags: [`t${at}`],
      }))
      node.sendTo(bob.podId, { type: 'grant-log', resource: `s3:${BUCKET}`, orSet: { elements, tombstones: [] } })
    }, 50)
    t.after(() => clearInterval(flood))
    await new Promise((resolve) => setTimeout(resolve, 200))
    for (let i = 0; i < 10; i++) assert.equal((await a.put(`k${i}`, 'x')).durability, 'replicated', `put ${i}`)
  })

  it('a revocation that arrived before an object takes effect before it (#577)', async (t) => {
    const { bob, a, b, bus } = await withReplica(t)
    const carol = await createPeer('carol')
    await a.grant(carol.podId, ['write'])
    await a.grant(bob.podId, ['read']) // brings bob the whole log
    const node = bus.nodeFor(carol)
    const write = (key) => node.sendTo(bob.podId, {
      type: 'manifest-sync',
      docId: `manifest:${BUCKET}`,
      payload: {
        id: `manifest:${BUCKET}`,
        type: 'lww-map',
        crdt: { entries: { [key]: { value: { chunks: [], size: 0, contentType: 'text/plain', metadata: {}, version: 1, updatedAt: 1 }, timestamp: Date.now(), nodeId: carol.podId, tombstone: false } } },
        version: {},
      },
    })
    const keys = async () => (await b.list()).map(({ key }) => key)
    await write('before')
    await waitFor(async () => (await keys()).includes('before'), 2000, 'the first object of carol')
    const open = holdChecks(t, () => true)
    const told = a.revoke(carol.podId, ['write'])
    await new Promise((resolve) => setTimeout(resolve, 50))
    await write('after')
    await new Promise((resolve) => setTimeout(resolve, 50))
    open()
    await new Promise((resolve) => setTimeout(resolve, 100))
    await told
    assert.deepEqual(await keys(), ['before'])
  })

  it('a writer that did not designate the replica: local-only, at once, with a reason, and the replica is sent no entry', async (t) => {
    const lists = []
    const { alice, bob, a, bus } = await withReplica(t, {
      bytesPerMs: 1000,
      onSend: ({ to, data: msg }) => { if (msg.payload?.crdt) lists.push([to, Object.keys(msg.payload.crdt.entries)]) },
    })
    const carol = await createPeer('carol')
    for (const peer of [alice, bob]) { markConnected(carol, peer); markConnected(peer, carol) }
    const c = new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(carol), dbName: freshDbName('found-c') })
    t.after(() => c.close())
    await a.grant(carol.podId, ['read', 'write', 'list'])
    const from = Date.now()
    const res = await c.put('by-carol', data(3_000_000)) // needs 4 seconds
    assert.ok(Date.now() - from < 1500, 'does not wait for the data')
    assert.equal(res.durability, 'local-only')
    assert.match(res.reason, /only from the peer that designated it/)
    assert.ok(!lists.some(([to, keys]) => to === bob.podId && keys.includes('by-carol')))
  })

  it('puts share the limit of chunks on the way, all arrive over a slow link, and the event tells when', async (t) => {
    let onWay = 0
    let most = 0
    const { a, b, replicated } = await withReplica(t, {
      bytesPerMs: 1000,
      onSend: ({ data: msg }) => {
        if (msg.kind === 'chunk-push') most = Math.max(most, ++onWay)
        if (msg.kind === 'replicate-ack') onWay -= 1
      },
    })
    const keys = ['a', 'b', 'c', 'd']
    const results = await Promise.all(keys.map((key) => a.put(key, data(2_000_000))))
    assert.ok(most > 1 && most <= 8, `${most} chunks`)
    const late = results.filter((r) => r.durability === 'local-only')
    assert.ok(late.length > 0, 'the link is not slow enough for this test')
    for (const { reason } of late) assert.match(reason, /not confirmed within 2000ms, and still being sent/)
    await waitFor(() => replicated.length === 4, 20_000, 'all four on the replica')
    assert.deepEqual(replicated.map((e) => e.key).sort(), keys)
    for (const key of keys) assert.equal((await b.get(key)).length, 2_000_000)
  })

  it('a chunk that is never acknowledged fails its own put and does not stop the others', async (t) => {
    let lost
    const { a, replicated } = await withReplica(t, { drop: (_to, msg) => msg.kind === 'chunk-push' && (lost ??= msg.cid) === msg.cid })
    assert.match((await a.put('lost', 'x')).reason, /not confirmed within|not acknowledged/)
    assert.equal((await a.put('next', data(60 * STORED_CHUNK_BYTES))).durability, 'replicated')
    assert.deepEqual(replicated.map((e) => e.key), ['next'])
  })
})

// ---------------------------------------------------------------------------
// A replica that was away (#568)
// ---------------------------------------------------------------------------

describe('CloudStorage: a replica is sent the data that it missed (#568)', { concurrency: true }, () => {
  const data = (n, seed = 7) => new Uint8Array(n).map((_, i) => (i * seed + (i >> 8)) & 255)

  /** alice stores, bob is her replica. `pushed`: the chunks that alice sent, in order. */
  async function pair(t, { options = {}, designate = true, drop, ...busOptions } = {}) {
    const [alice, bob] = [await createPeer('alice'), await createPeer('bob')]
    markConnected(alice, bob)
    markConnected(bob, alice)
    const pushed = []
    let up = true
    const bus = createBus({
      maxMessageBytes: MAX_LINK_MESSAGE_BYTES,
      ...busOptions,
      onSend: ({ data: m }) => { if (m.kind === 'chunk-push') pushed.push(m.cid) },
      drop: (to, m) => !up || drop?.(m) === true,
    })
    const openB = (dbName = freshDbName('late-b')) => new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(bob), dbName, manifestWaitMs: 300, founder: alice.podId })
    const aName = freshDbName('late-a')
    const openA = () => new CloudStorage({ bucket: BUCKET, node: bus.nodeFor(alice), dbName: aName, ...options })
    const a = openA()
    const p = {
      a, b: openB(), openA, openB, pushed, bobId: bob.podId, replicated: [],
      away() { up = false; alice.registry.disconnect(bob.podId); bob.registry.disconnect(alice.podId) },
      back() { up = true; alice.registry.connect(bob.podId); bob.registry.connect(alice.podId) },
      /** Alice is away, so what bob reads must be his own. */
      async hasAlone(key, expected) {
        p.away()
        assert.deepEqual(new Uint8Array(await p.b.get(key)), expected)
      },
    }
    t.after(async () => { await a.close(); await p.b.close() })
    a.on('cloud-storage:replicated', ({ key }) => p.replicated.push(key))
    if (designate === null) return p // the test does it all
    await a.becomeAdmin()
    await a.grant(bob.podId, ['read', 'write', 'list'])
    if (designate) await a.designateReplica(bob.podId)
    return p
  }

  it('stored while it was away: it gets the data when it is back, the event tells, and nothing is sent twice', async (t) => {
    const p = await pair(t)
    p.away()
    const [one, two] = [data(300_000, 3), data(50_000, 5)]
    assert.equal((await p.a.put('one', one)).durability, 'local-only')
    await p.a.put('two', two)
    assert.deepEqual(p.pushed, [])
    p.back()
    await waitFor(() => p.replicated.length === 2, 10_000, 'both objects')
    assert.deepEqual([...p.replicated].sort(), ['one', 'two'])
    p.away()
    p.back()
    await new Promise((r) => setTimeout(r, 700))
    assert.equal(p.pushed.length, new Set(p.pushed).size)
    assert.equal(p.replicated.length, 2)
    await p.hasAlone('one', one)
    await p.hasAlone('two', two)
  })

  it('replicaCatchUp: false: only put() sends data', async (t) => {
    const p = await pair(t, { options: { replicaCatchUp: false } })
    p.away()
    await p.a.put('one', data(50_000))
    p.back()
    await p.a.put('two', data(10))
    await waitFor(async () => (await p.b.list()).length === 2, 3000, 'the list')
    await new Promise((r) => setTimeout(r, 700))
    assert.equal(p.pushed.length, 1)
    assert.deepEqual(p.replicated, ['two'])
  })

  it('a peer that is made a replica later gets what is stored', async (t) => {
    const p = await pair(t, { designate: false })
    const body = data(100_000, 3)
    await p.a.put('early', body)
    assert.deepEqual(p.pushed, [])
    await p.a.designateReplica(p.bobId)
    await waitFor(() => p.replicated.includes('early'), 10_000, 'the object')
    await p.hasAlone('early', body)
  })

  it('the link breaks halfway: the rest is sent, and not what has arrived', async (t) => {
    const p = await pair(t, { bytesPerMs: 1000, overtakeBytes: 2000 })
    const body = data(3_000_000, 3)
    const put = p.a.put('big', body)
    await waitFor(() => p.pushed.length >= 20, 10_000, 'some chunks')
    p.away()
    await put
    const before = p.pushed.length
    p.back()
    await waitFor(() => p.replicated.includes('big'), 60_000, 'the object')
    const all = new Set(p.pushed).size
    assert.ok(p.pushed.length - before < all, `${p.pushed.length - before} of ${all} chunks were sent after the break`)
    await p.hasAlone('big', body)
  })

  it('a deleted or replaced object is not sent', async (t) => {
    const p = await pair(t)
    p.away()
    await p.a.put('gone', data(200_000, 3))
    await p.a.delete('gone')
    await p.a.put('new', data(200_000, 5))
    const last = data(1000, 9)
    await p.a.put('new', last)
    p.back()
    await waitFor(() => p.replicated.includes('new'), 10_000, 'the object')
    assert.equal(p.pushed.length, 1)
    await p.hasAlone('new', last)
  })

  it('150 objects: each is sent once', async (t) => {
    const p = await pair(t)
    p.away()
    for (let i = 0; i < 150; i += 1) await p.a.put(`k${i}`, data(100, i + 1))
    p.back()
    await waitFor(() => p.replicated.length === 150, 20_000, 'all objects')
    assert.equal(p.pushed.length, 150)
  })

  it('a put() while much is being sent later does not wait for all of it', async (t) => {
    const p = await pair(t, { bytesPerMs: 1000, overtakeBytes: 2000 })
    p.away()
    await p.a.put('big', data(6_000_000, 3)) // needs 8 seconds
    p.back()
    await waitFor(() => p.pushed.length >= 5, 10_000, 'some chunks')
    const res = await p.a.put('small', data(1000, 5))
    assert.equal(res.durability, 'replicated', res.reason)
    assert.deepEqual(p.replicated, ['small'])
    await waitFor(() => p.replicated.includes('big'), 30_000, 'the big object')
  })

  it('a replica that takes the data and never says what it has is not sent everything', async (t) => {
    const p = await pair(t, { drop: (m) => m.kind === 'chunk-have-response' })
    p.away()
    for (let i = 0; i < 5; i += 1) await p.a.put(`k${i}`, data(100, i + 1))
    p.back()
    await waitFor(() => p.pushed.length > 0, 10_000, 'the first object')
    await new Promise((r) => setTimeout(r, 1500))
    assert.equal(p.pushed.length, 1)
  })

  it('a peer that is no longer a replica is sent nothing', async (t) => {
    const p = await pair(t)
    p.away()
    await p.a.put('one', data(1000))
    await p.a.revoke(p.bobId, ['replica'])
    p.back()
    await p.a.put('two', data(1000, 3)) // sends the list at once
    await waitFor(async () => (await p.b.list()).length === 2, 10_000, 'the list') // it can still read
    await new Promise((r) => setTimeout(r, 700))
    assert.deepEqual(p.pushed, [])
  })

  it('a replica that lost its storage and comes back gets everything again', async (t) => {
    const p = await pair(t)
    const body = data(1000)
    await p.a.put('one', body)
    await waitFor(() => p.replicated.length === 1, 5000, 'the object')
    p.away()
    await p.b.close()
    p.b = p.openB(freshDbName('late-b-empty'))
    p.back()
    await p.a.grant(p.bobId, ['read', 'write', 'list', 'replica'])
    await waitFor(() => p.pushed.length === 2, 10_000, 'the data again')
    await waitFor(() => p.replicated.length === 2, 10_000, 'the event')
    await p.hasAlone('one', body)
  })

  it('the storing peer was restarted: the data is sent when it names its replica again, as an application does at each start', async (t) => {
    const p = await pair(t)
    p.away()
    const body = data(1000)
    await p.a.put('one', body)
    await p.a.close()
    const a2 = p.openA()
    t.after(() => a2.close())
    p.back()
    await a2.becomeAdmin()
    await a2.designateReplica(p.bobId)
    await waitFor(() => p.pushed.length === 1, 10_000, 'the data')
    await p.hasAlone('one', body)
  })

  for (const count of [1, 2, 5]) {
    it(`the replica is away while the storing peer starts, for longer than an answer is waited for: ${count} objects`, async (t) => {
      const p = await pair(t)
      p.away()
      for (let i = 0; i < count; i += 1) await p.a.put(`k${i}`, data(100, i + 1))
      await p.a.close()
      const a2 = p.openA()
      t.after(() => a2.close())
      await a2.becomeAdmin()
      await a2.designateReplica(p.bobId)
      await new Promise((r) => setTimeout(r, 3000))
      p.back()
      await waitFor(() => p.pushed.length === count, 10_000, 'the data')
      await new Promise((r) => setTimeout(r, 1500))
      assert.equal(p.pushed.length, count, 'each is sent once')
    })
  }

  it('a new store names its replica while that is away', async (t) => {
    for (const ms of [500, 3000]) {
      const p = await pair(t, { designate: null })
      p.away()
      await p.a.becomeAdmin()
      for (let i = 0; i < 5; i += 1) await p.a.put(`k${i}`, data(100, i + 1))
      await p.a.grant(p.bobId, ['read', 'write', 'list'])
      await p.a.designateReplica(p.bobId)
      await new Promise((r) => setTimeout(r, ms))
      p.back()
      await waitFor(() => p.replicated.length === 5, 10_000, `the data (${ms} ms)`)
      assert.equal(p.pushed.length, 5)
      assert.equal((await p.b.list()).length, 5)
    }
  })

  it('close() ends a run', async (t) => {
    const p = await pair(t, { bytesPerMs: 200, overtakeBytes: 2000 })
    p.away()
    await p.a.put('big', data(3_000_000, 3))
    p.back()
    await waitFor(() => p.pushed.length > 0, 10_000, 'the first chunk')
    await p.a.close()
    const sent = p.pushed.length
    await new Promise((r) => setTimeout(r, 500))
    assert.ok(p.pushed.length - sent <= 1)
  })
})

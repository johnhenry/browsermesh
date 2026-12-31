/**
 * Unit-level tests for manifest-sync.mjs (Phase F of the mesh-native-
 * services plan -- see /packages/browsermesh-apps/src/manifest-sync.mjs's
 * module doc comment for the full design rationale).
 *
 * Matches this family's established pattern for this kind of test
 * (test/grant-log.test.mjs / test/mesh-relay.test.mjs are the cited
 * precedents): real `PeerRegistry`s wired to real `MeshACL`
 * (`@johnhenry/browsermesh-core`), real Ed25519 `IdentityWallet`/
 * `MeshIdentityManager` identities, real `CloudStorageBackend` instances
 * (`fake-indexeddb`-backed, matching `cloud-storage-backend.test.mjs`'s own
 * convention), connected via a minimal duck-typed in-memory bus (not real
 * WebRTC -- that's Phase G's/K's job, gated behind `REQUIRE_REAL_PEER`).
 *
 * `PeerRegistry.grantCapabilities()` is called DIRECTLY in these tests
 * (rather than routed through a real `GrantLog`) -- Phase D's own signed-
 * propagation machinery is already covered by grant-log.test.mjs; this
 * phase's ACL gate only needs *some* real, populated `PeerRegistry` to
 * check against, exactly the way mesh-sync.mjs/mesh-relay-host.mjs already
 * consume `checkAccess()` without caring how the registry got populated.
 *
 * Run:
 *   node --import ./test/_setup-globals.mjs --test test/manifest-sync.test.mjs
 */

import 'fake-indexeddb/auto'
import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'

import { PeerRegistry } from '../src/peer-registry.mjs'
import { attachService } from '../src/mesh-service.mjs'
import { createManifestSyncService } from '../src/manifest-sync.mjs'
import { MAX_LINK_MESSAGE_BYTES } from '../src/internal/link-limits.mjs'
import { MAX_AHEAD_MS } from '../src/internal/entry-clock.mjs'
import { createCloudStorageBackend } from '../src/cloud-storage-backend.mjs'
import {
  IdentityWallet,
  MeshIdentityManager,
  MeshPeerManager,
  TrustGraph,
  MeshACL,
} from '@johnhenry/browsermesh-core'

const BUCKET = 'test-bucket'
const RESOURCE = `s3:${BUCKET}`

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

let bucketCounter = 0
/** A fresh, fake-indexeddb-backed CloudStorageBackend, attributed to `peer`'s own identity. */
function createBackendFor(peer, bucketSuffix = '') {
  bucketCounter += 1
  return createCloudStorageBackend({
    bucket: `${BUCKET}-${bucketCounter}${bucketSuffix}`,
    nodeId: peer.podId,
  })
}

/**
 * A minimal duck-typed `PeerNode` pair, matching grant-log.test.mjs's
 * `wireNodes()` exactly: `podId`/`wallet`/`registry` plus an async
 * `sendTo()`/`onIncomingData()` bus.
 */
function wireNodes(peerA, peerB) {
  const listenersA = new Set()
  const listenersB = new Set()

  const nodeA = {
    podId: peerA.podId,
    wallet: peerA.wallet,
    registry: peerA.registry,
    onIncomingData(cb) {
      listenersA.add(cb)
      return () => listenersA.delete(cb)
    },
    async sendTo(pubKey, data) {
      queueMicrotask(() => {
        for (const cb of listenersB) cb(peerA.podId, data)
      })
    },
  }
  const nodeB = {
    podId: peerB.podId,
    wallet: peerB.wallet,
    registry: peerB.registry,
    onIncomingData(cb) {
      listenersB.add(cb)
      return () => listenersB.delete(cb)
    },
    async sendTo(pubKey, data) {
      queueMicrotask(() => {
        for (const cb of listenersA) cb(peerB.podId, data)
      })
    },
  }
  return { nodeA, nodeB }
}

/** Poll until `fn()` is truthy, or throw after `timeoutMs`. */
async function waitFor(fn, timeoutMs = 1000, what = 'condition') {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await fn()) return
    await new Promise((r) => setTimeout(r, 5))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${what}`)
}

/** Send one JSON command over a connected socket and read back the one JSON response. */
async function send(socket, cmd) {
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  await socket.write(encoder.encode(JSON.stringify(cmd)))
  const chunk = await socket.read()
  assert.ok(chunk !== null, 'socket closed before a response arrived')
  return JSON.parse(decoder.decode(chunk))
}

/** @param {Uint8Array} bytes @returns {string} */
function toBase64(bytes) {
  return Buffer.from(bytes).toString('base64')
}

// ---------------------------------------------------------------------------
// Authorized write propagation (also the "basic round-trip" proof)
// ---------------------------------------------------------------------------

describe('manifest-sync: authorized write propagation', () => {
  /** @type {any} */ let alice
  /** @type {any} */ let bob
  /** @type {any} */ let nodeA
  /** @type {any} */ let nodeB
  /** @type {any} */ let backendA
  /** @type {any} */ let backendB

  beforeEach(async () => {
    alice = await createPeer('alice')
    bob = await createPeer('bob')
    ;({ nodeA, nodeB } = wireNodes(alice, bob))
    backendA = createBackendFor(alice)
    backendB = createBackendFor(bob)
  })

  it("an authorized peer's put() becomes visible on a second peer's own CloudStorageBackend after merge", async () => {
    // Bob's own registry must already know Alice may write this bucket --
    // manifest-sync's ACL gate on the RECEIVING side (Bob) is what's under
    // test, so it's Bob's registry that needs the grant.
    bob.registry.grantCapabilities(alice.podId, [`${RESOURCE}:write`])

    const { api: aliceApi } = attachService(nodeA, undefined, createManifestSyncService({ bucketId: BUCKET, cloudStorageBackend: backendA }))
    attachService(nodeB, undefined, createManifestSyncService({ bucketId: BUCKET, cloudStorageBackend: backendB }))

    aliceApi.watch(bob.podId)

    const socketA = await backendA.connect()
    const plaintext = new TextEncoder().encode('hello from alice')
    const putRes = await send(socketA, { op: 'put', key: 'greeting.txt', data: toBase64(plaintext), contentType: 'text/plain' })
    assert.equal(putRes.stored, true)

    // Visible on Bob's OWN CloudStorageBackend instance, via its normal
    // JSON-command 'head' op -- proves the merge reached the actual
    // persisted manifest, not just manifest-sync's internal engine copy.
    //
    // Deliberately 'head', not 'get': Phase F only replicates the manifest
    // CRDT (the {chunks: [{cid, iv}], size, contentType, ...} pointer this
    // phase's own module doc comment describes). Bob has no way to fetch
    // Alice's actual ciphertext chunk bytes (Phase G, chunk replication --
    // not built yet) or decrypt them even if he did (Phase E, bucket-key
    // distribution -- also not built yet, and independent of this phase per
    // the plan's own dependency graph). A 'get' here would correctly fail
    // with "missing chunk", which would be testing the ABSENCE of two other
    // phases' functionality, not this phase's own correctness.
    const socketB = await backendB.connect()
    await waitFor(async () => {
      const res = await send(socketB, { op: 'head', key: 'greeting.txt' })
      return res.error === undefined
    }, 1000, "bob's backend sees alice's put after merge")

    const headRes = await send(socketB, { op: 'head', key: 'greeting.txt' })
    assert.equal(headRes.contentType, 'text/plain')
    assert.equal(headRes.size, plaintext.length)
  })

  it('a delete (tombstone) also propagates to an authorized peer', async () => {
    bob.registry.grantCapabilities(alice.podId, [`${RESOURCE}:write`])

    const { api: aliceApi } = attachService(nodeA, undefined, createManifestSyncService({ bucketId: BUCKET, cloudStorageBackend: backendA }))
    attachService(nodeB, undefined, createManifestSyncService({ bucketId: BUCKET, cloudStorageBackend: backendB }))
    aliceApi.watch(bob.podId)

    const socketA = await backendA.connect()
    await send(socketA, { op: 'put', key: 'k', data: toBase64(new Uint8Array([1])) })

    const socketB = await backendB.connect()
    await waitFor(async () => (await send(socketB, { op: 'head', key: 'k' })).error === undefined, 1000, 'put reaches bob')

    await send(socketA, { op: 'delete', key: 'k' })

    await waitFor(async () => (await send(socketB, { op: 'head', key: 'k' })).error === 'not found', 1000, 'delete reaches bob')
  })
})

// ---------------------------------------------------------------------------
// ctx.emit() observability events (Phase 1 of the mesh-KV-and-observability
// plan -- see manifest-sync.mjs's own module doc comment's "Observability
// events" section for the documented vocabulary this proves out).
// ---------------------------------------------------------------------------

describe('manifest-sync: ctx.emit() observability events', () => {
  /** @type {any} */ let alice
  /** @type {any} */ let bob
  /** @type {any} */ let nodeA
  /** @type {any} */ let nodeB
  /** @type {any} */ let backendA
  /** @type {any} */ let backendB

  beforeEach(async () => {
    alice = await createPeer('alice')
    bob = await createPeer('bob')
    ;({ nodeA, nodeB } = wireNodes(alice, bob))
    backendA = createBackendFor(alice)
    backendB = createBackendFor(bob)
  })

  it('emits manifest-sync:watching/unwatching on watch()/unwatch(), and manifest-sync:entry-merged on a successful authorized merge', async () => {
    bob.registry.grantCapabilities(alice.podId, [`${RESOURCE}:write`])

    const aliceHandle = attachService(nodeA, undefined, createManifestSyncService({ bucketId: BUCKET, cloudStorageBackend: backendA }))
    const bobHandle = attachService(nodeB, undefined, createManifestSyncService({ bucketId: BUCKET, cloudStorageBackend: backendB }))

    const watching = []
    const unwatching = []
    const merged = []
    aliceHandle.on('manifest-sync:watching', (data) => watching.push(data))
    aliceHandle.on('manifest-sync:unwatching', (data) => unwatching.push(data))
    bobHandle.on('manifest-sync:entry-merged', (data) => merged.push(data))

    aliceHandle.api.watch(bob.podId)
    assert.deepEqual(watching, [{ bucketId: BUCKET, pubKey: bob.podId }])

    const socketA = await backendA.connect()
    await send(socketA, { op: 'put', key: 'greeting.txt', data: toBase64(new TextEncoder().encode('hi')) })

    await waitFor(() => merged.length > 0, 1000, "bob's manifest-sync emits entry-merged after the authorized merge")
    assert.equal(merged[0].bucketId, BUCKET)
    assert.equal(merged[0].from, alice.podId)
    assert.deepEqual(merged[0].keys, ['greeting.txt'])

    aliceHandle.api.unwatch(bob.podId)
    assert.deepEqual(unwatching, [{ bucketId: BUCKET, pubKey: bob.podId }])
  })

  it('emits manifest-sync:write-rejected (reason: unauthorized) when the receiving peer has not granted write access', async () => {
    // Deliberately NOT granting alice write access on bob's registry.
    const aliceHandle = attachService(nodeA, undefined, createManifestSyncService({ bucketId: BUCKET, cloudStorageBackend: backendA }))
    const bobHandle = attachService(nodeB, undefined, createManifestSyncService({ bucketId: BUCKET, cloudStorageBackend: backendB }))

    const rejected = []
    bobHandle.on('manifest-sync:write-rejected', (data) => rejected.push(data))

    aliceHandle.api.watch(bob.podId)

    const socketA = await backendA.connect()
    await send(socketA, { op: 'put', key: 'k', data: toBase64(new Uint8Array([1])) })

    await waitFor(() => rejected.length > 0, 1000, "bob's manifest-sync emits write-rejected for alice's unauthorized write")
    assert.equal(rejected[0].bucketId, BUCKET)
    assert.equal(rejected[0].from, alice.podId)
    assert.equal(rejected[0].key, 'k')
    assert.equal(rejected[0].reason, 'unauthorized')
  })
})

// ---------------------------------------------------------------------------
// THE critical test: an unauthorized peer's write must never reach the
// local merged state.
// ---------------------------------------------------------------------------

describe('manifest-sync: unauthorized writes are rejected before merge', () => {
  it("a peer WITHOUT write access has its manifest changes discarded, never merged into the receiving peer's state", async () => {
    const alice = await createPeer('alice') // never granted write access to bob's registry
    const bob = await createPeer('bob')
    const { nodeA, nodeB } = wireNodes(alice, bob)
    const backendA = createBackendFor(alice)
    const backendB = createBackendFor(bob)

    // Deliberately NOT calling bob.registry.grantCapabilities(alice.podId, ...).
    assert.equal(bob.registry.checkAccess(alice.podId, RESOURCE, 'write').allowed, false)

    const { api: aliceApi } = attachService(nodeA, undefined, createManifestSyncService({ bucketId: BUCKET, cloudStorageBackend: backendA }))
    attachService(nodeB, undefined, createManifestSyncService({ bucketId: BUCKET, cloudStorageBackend: backendB }))
    aliceApi.watch(bob.podId)

    const socketA = await backendA.connect()
    const putRes = await send(socketA, { op: 'put', key: 'secret.txt', data: toBase64(new TextEncoder().encode('should never arrive')) })
    assert.equal(putRes.stored, true, "alice's own local write always succeeds -- ACL is enforced on the RECEIVING peer, not the writer")

    // Give the (rejected) broadcast every chance to have arrived and been
    // processed before asserting it never took effect.
    await new Promise((r) => setTimeout(r, 50))

    // 'head' (not 'get'): asserting the MANIFEST has no entry at all, not
    // merely that content can't be fetched/decrypted -- 'get' would also
    // report an error for an authorized-but-not-yet-chunk-replicated entry
    // (Phase G isn't built yet), which would be a much weaker assertion.
    const socketB = await backendB.connect()
    const headRes = await send(socketB, { op: 'head', key: 'secret.txt' })
    assert.equal(headRes.error, 'not found', "bob's merged manifest must never contain alice's unauthorized write")

    const listRes = await send(socketB, { op: 'list' })
    assert.deepEqual(listRes.keys, [])
  })

  it('an authorized peer cannot smuggle in a write falsely attributed to someone else', async () => {
    // Alice has write access; Carol does not. If Alice's outbound envelope
    // (or a relay in between) claimed a write was authored by Carol, the
    // attribution-mismatch check must reject it independent of the ACL
    // check succeeding or failing for either identity.
    const alice = await createPeer('alice')
    const carol = await createPeer('carol')
    const bob = await createPeer('bob')
    const { nodeA, nodeB } = wireNodes(alice, bob)
    const backendA = createBackendFor(alice)
    const backendB = createBackendFor(bob)

    bob.registry.grantCapabilities(alice.podId, [`${RESOURCE}:write`])
    bob.registry.grantCapabilities(carol.podId, [`${RESOURCE}:write`])

    attachService(nodeB, undefined, createManifestSyncService({ bucketId: BUCKET, cloudStorageBackend: backendB }))

    // Hand-craft an envelope as Alice's session would send it, but with the
    // manifest entry's nodeId claiming Carol as the writer.
    await nodeA.sendTo(bob.podId, {
      type: 'manifest-sync',
      docId: `manifest:${BUCKET}`,
      payload: {
        id: `manifest:${BUCKET}`,
        type: 'lww-map',
        crdt: {
          entries: {
            'forged.txt': { value: { chunks: [], size: 0, contentType: null, metadata: {}, version: 1, updatedAt: Date.now() }, timestamp: Date.now(), nodeId: carol.podId, tombstone: false },
          },
        },
        version: {},
      },
    })

    await new Promise((r) => setTimeout(r, 50))

    const socketB = await backendB.connect()
    const headRes = await send(socketB, { op: 'head', key: 'forged.txt' })
    assert.equal(headRes.error, 'not found', 'attribution mismatch (nodeId !== sender) must be rejected regardless of either identity\'s ACL status')
  })
})

// ---------------------------------------------------------------------------
// Documented known limitation: LWW resolves concurrent same-key writes to
// one silent, deterministic winner -- not a "correct" resolution, just the
// documented one (highest timestamp, tie broken by greater nodeId string).
// ---------------------------------------------------------------------------

describe('manifest-sync: documented LWW tie-break limitation', () => {
  /**
   * Deliver two hand-crafted same-timestamp, different-writer entries for
   * the SAME key to a fresh observer peer, in `order`, and return the
   * observer's resulting `head` response for that key. Each call gets its
   * own fresh peer/backend/service so the two delivery orders are compared
   * on an otherwise-identical clean slate, not "does a later write clobber
   * an earlier one" (a different, already-covered property).
   * @param {{podId: string}} writerLo
   * @param {{podId: string}} writerHi
   * @param {number} sharedTimestamp
   * @param {[{podId: string}, {podId: string}]} order
   * @param {number} [expectedWinningSize] marker of the documented winner (writerHi: 2)
   */
  async function deliverTieInOrder(writerLo, writerHi, sharedTimestamp, order, expectedWinningSize = 2) {
    const observer = await createPeer(`observer-${Math.random().toString(36).slice(2)}`)
    const backend = createBackendFor(observer)
    observer.registry.grantCapabilities(writerLo.podId, [`${RESOURCE}:write`])
    observer.registry.grantCapabilities(writerHi.podId, [`${RESOURCE}:write`])

    const listeners = new Set()
    const node = {
      podId: observer.podId,
      registry: observer.registry,
      onIncomingData(cb) { listeners.add(cb); return () => listeners.delete(cb) },
      async sendTo() {},
    }
    attachService(node, undefined, createManifestSyncService({ bucketId: BUCKET, cloudStorageBackend: backend }))

    const entryFrom = (nodeId, sizeMarker) => ({
      value: { chunks: [], size: sizeMarker, contentType: 'text/plain', metadata: {}, version: 1, updatedAt: sharedTimestamp },
      timestamp: sharedTimestamp,
      nodeId,
      tombstone: false,
    })
    const envelopeFrom = (peer, sizeMarker) => ({
      type: 'manifest-sync',
      docId: `manifest:${BUCKET}`,
      payload: {
        id: `manifest:${BUCKET}`,
        type: 'lww-map',
        crdt: { entries: { 'contested-key': entryFrom(peer.podId, sizeMarker) } },
        version: {},
      },
    })

    // writerLo's write is tagged size 1, writerHi's is tagged size 2, purely
    // so the winning write is identifiable via `head`'s reported size.
    const sizeMarkers = new Map([[writerLo.podId, 1], [writerHi.podId, 2]])
    for (const peer of order) {
      const envelope = envelopeFrom(peer, sizeMarkers.get(peer.podId))
      for (const cb of listeners) cb(peer.podId, envelope)
    }
    // The service applies each envelope asynchronously, so a fixed wait can end before both were applied on a loaded machine
    // (the test then read the first one alone). Wait until the documented winner is the visible one (up to 5 s), then give
    // a loser that would wrongly overwrite it time to do so, then read.
    const headOnce = async () => send(await backend.connect(), { op: 'head', key: 'contested-key' })
    const deadline = Date.now() + 5000
    while (Date.now() < deadline && (await headOnce()).size !== expectedWinningSize) await new Promise((r) => setTimeout(r, 5))
    await new Promise((r) => setTimeout(r, 50))
    return headOnce()
  }

  it('two authorized peers writing the same key at the identical timestamp resolve deterministically by nodeId, regardless of arrival order', async () => {
    const alice = await createPeer('alice')
    const bob = await createPeer('bob')

    // Whichever of alice.podId / bob.podId sorts greater lexicographically
    // is the documented winner (LWWRegister.merge(): on an exact timestamp
    // tie, the register whose nodeId string sorts greater wins) -- assert
    // against that rule directly rather than assuming which peer that is.
    const [loId, hiId] = [alice.podId, bob.podId].sort()
    const writerLo = alice.podId === loId ? alice : bob
    const writerHi = alice.podId === hiId ? alice : bob
    const expectedWinningSize = 2 // writerHi's marker, per deliverTieInOrder()

    const sharedTimestamp = Date.now()

    const resultOrderLoFirst = await deliverTieInOrder(writerLo, writerHi, sharedTimestamp, [writerLo, writerHi])
    assert.equal(resultOrderLoFirst.error, undefined)
    assert.equal(resultOrderLoFirst.size, expectedWinningSize, 'the higher-nodeId writer wins regardless of it arriving first or second')

    const resultOrderHiFirst = await deliverTieInOrder(writerLo, writerHi, sharedTimestamp, [writerHi, writerLo])
    assert.equal(resultOrderHiFirst.error, undefined)
    assert.equal(resultOrderHiFirst.size, expectedWinningSize, 'both delivery orders converge on the SAME documented tie-break winner')

    // Not "whichever arrived last" -- both orders above produced the exact
    // same winner, which is the point: the outcome is a deterministic
    // function of (timestamp, nodeId), never receipt order.
    assert.equal(resultOrderLoFirst.size, resultOrderHiFirst.size)
  })
})

// ---------------------------------------------------------------------------
// Pages (#565)
// ---------------------------------------------------------------------------

describe('manifest-sync: a list larger than one message', () => {
  const entry = (nodeId, extra = {}) => ({
    value: { chunks: [{ cid: 'c'.repeat(64), iv: 'i'.repeat(16) }], size: 1, contentType: null, metadata: {}, version: 1, updatedAt: 1, ...extra.value },
    timestamp: extra.timestamp ?? 1,
    nodeId,
    tombstone: extra.tombstone ?? false,
  })
  const many = (nodeId, n, extra) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`file-${i}`, entry(nodeId, extra)]))
  const keysOf = async (backend) => Object.entries((await backend.getManifestSnapshot()).entries).filter(([, e]) => !e.tombstone).map(([k]) => k)

  /** Alice, who has `entries`, and bob, over a link that takes one message of at most 262,144 bytes. */
  async function setup(t, entries, { legacy = false, granted = true } = {}) {
    const alice = await createPeer('alice')
    const bob = await createPeer('bob')
    if (granted) bob.registry.grantCapabilities(alice.podId, [`${RESOURCE}:write`])
    alice.registry.grantCapabilities(bob.podId, [`${RESOURCE}:read`])
    const { nodeA, nodeB } = wireNodes(alice, bob)
    const sent = []
    const link = { up: true, breakAfter: Infinity, sent }
    const send = nodeA.sendTo
    nodeA.sendTo = async (to, data) => {
      if (!link.up || sent.length >= link.breakAfter) throw new Error('no active session')
      const bytes = Buffer.byteLength(JSON.stringify(data))
      if (bytes > MAX_LINK_MESSAGE_BYTES) throw new Error('Message size exceeds limit')
      sent.push({ bytes, data: structuredClone(data) })
      return send(to, data)
    }
    // 0.31.0 merges what it gets and never answers.
    if (legacy) nodeB.sendTo = async () => {}
    const backendA = createBackendFor(alice)
    const backendB = createBackendFor(bob)
    await backendA.mergeManifestEntries({ entries: typeof entries === 'function' ? entries(alice.podId) : entries })
    const attach = (node, backend) => {
      const events = []
      const handle = attachService(node, undefined, createManifestSyncService({ bucketId: BUCKET, cloudStorageBackend: backend }))
      handle.onEvent((name, data) => events.push([name, data]))
      t.after(() => handle.teardown())
      return { ...handle, events }
    }
    return { alice, bob, nodeA, nodeB, backendA, backendB, link, a: attach(nodeA, backendA), b: attach(nodeB, backendB), attach }
  }

  for (const legacy of [false, true]) {
    it(`2,000 objects with long keys arrive in pages${legacy ? ', at a peer that does not know pages' : ''}`, async (t) => {
      const long = (id) => Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`${'\u00fc'.repeat(300)}${i}`, entry(id, { value: { metadata: { note: '"'.repeat(100) } } })]))
      const { a, bob, backendB, link } = await setup(t, long, { legacy })
      await a.api.syncWith(bob.podId)
      await waitFor(async () => (await keysOf(backendB)).length === 2000, 5000, 'the whole list')
      assert.ok(link.sent.length > 5)
      assert.ok(link.sent.every(({ bytes }) => bytes <= MAX_LINK_MESSAGE_BYTES / 2))
    })
  }

  it('an entry that is too large alone does not hold up the others', async (t) => {
    const { a, bob, backendB } = await setup(t, (id) => ({
      ...many(id, 1000),
      huge: entry(id, { timestamp: 9, value: { metadata: { note: 'x'.repeat(300_000) } } }),
      large: entry(id, { timestamp: 8, value: { metadata: { note: 'x'.repeat(200_000) } } }),
    }))
    await a.api.syncWith(bob.podId)
    const keys = await keysOf(backendB)
    assert.equal(keys.length, 1001)
    assert.ok(keys.includes('large') && !keys.includes('huge'))
    const [, info] = a.events.find(([name]) => name === 'manifest-sync:entry-not-sent')
    assert.equal(info.key, 'huge')
    assert.match(info.error, /exceeds limit/)
  })

  it('a connection that breaks between two pages deletes nothing, and the rest comes when it is back', async (t) => {
    const { a, alice, bob, backendA, backendB, link } = await setup(t, (id) => many(id, 3000))
    // Bob has an older version of the list, with a key of his own, and one that alice has deleted since.
    await backendB.mergeManifestEntries({ entries: { ...many(alice.podId, 3000, { timestamp: 0.5 }), gone: entry(alice.podId), own: entry(bob.podId) } })
    await backendA.mergeManifestEntries({ entries: { gone: entry(alice.podId, { timestamp: 0.9, tombstone: true }) } })
    await backendA.mergeManifestEntries({ entries: { gone: entry(alice.podId, { timestamp: 2, tombstone: true }) } })

    link.breakAfter = 2
    a.api.watch(bob.podId)
    await assert.rejects(a.api.syncWith(bob.podId), /no active session/)
    await waitFor(async () => (await keysOf(backendB)).length === 3001, 5000, 'the pages that were sent')
    const during = (await backendB.getManifestSnapshot()).entries
    const updated = Object.values(during).filter((e) => e.timestamp === 1 && e.nodeId === alice.podId).length
    assert.ok(updated > 0 && updated < 3000, `part of the list arrived (${updated})`)
    assert.equal((await keysOf(backendB)).length, 3001, 'every other key is still there; only the deleted one is gone')

    link.breakAfter = Infinity
    await waitFor(async () => Object.values((await backendB.getManifestSnapshot()).entries).filter((e) => e.timestamp === 1).length >= 3001, 5000, 'the rest, without another write')
    assert.equal((await keysOf(backendB)).length, 3001)
  })

  it('checks access before every page', async (t) => {
    const { a, alice, bob, link } = await setup(t, (id) => many(id, 5000))
    const { checkAccess } = alice.registry
    alice.registry.checkAccess = (...args) => (link.sent.length < 2 ? checkAccess.apply(alice.registry, args) : { allowed: false })
    await a.api.syncWith(bob.podId)
    assert.equal(link.sent.length, 2)
    await assert.rejects(a.api.syncWith(bob.podId), { code: 'MANIFEST_SYNC_NO_ACCESS' })
    assert.equal(link.sent.length, 2)
  })

  it('changes while the link is down do not make the wait longer', async (t) => {
    const { a, alice, bob, backendA, backendB, link } = await setup(t, (id) => many(id, 1))
    a.api.watch(bob.podId)
    link.up = false
    for (let i = 0; i < 8; i++) {
      await backendA.mergeManifestEntries({ entries: { [`new-${i}`]: entry(alice.podId) } })
      await a.api.syncWith(bob.podId, { missingOnly: true }).catch(() => {})
    }
    link.up = true
    await waitFor(async () => (await keysOf(backendB)).length === 9, 2500, 'the list, after the first wait of a second')
  })

  it('pages of two versions of the list, in any order, end in the newer one', async (t) => {
    const { a, alice, bob, backendA, backendB, link, nodeA } = await setup(t, (id) => many(id, 3000), { legacy: true })
    link.up = false
    const taken = []
    nodeA.sendTo = async (to, data) => { taken.push(structuredClone(data)) }
    await a.api.syncWith(bob.podId)
    const old = taken.splice(0)
    const second = many(alice.podId, 3000, { timestamp: 5, value: { version: 2 } })
    for (let i = 0; i < 1000; i++) second[`file-${i}`] = entry(alice.podId, { timestamp: 5, tombstone: true })
    second.added = entry(alice.podId, { timestamp: 5 })
    await backendA.mergeManifestEntries({ entries: second })
    await a.api.syncWith(bob.podId)
    const now = taken.splice(0)
    assert.ok(old.length > 3 && now.length > 3)

    const deliver = wireNodes(alice, bob) // only its shape: the pages go straight to bob's service
    const bobNode = deliver.nodeB
    const service = attachService(bobNode, undefined, createManifestSyncService({ bucketId: BUCKET, cloudStorageBackend: backendB }))
    t.after(() => service.teardown())
    const mixed = []
    for (let i = 0; i < Math.max(old.length, now.length); i++) mixed.push(...now.slice(i, i + 1), ...old.slice(-1 - i, old.length - i))
    for (const page of mixed) await deliver.nodeA.sendTo(bob.podId, page)
    await waitFor(async () => (await keysOf(backendB)).length === 2001, 5000, 'the newer list')
    const got = (await backendB.getManifestSnapshot()).entries
    assert.ok(Object.values(got).every((e) => e.timestamp === 5))
  })

  it('a change sends only what the peer has not confirmed; a restarted peer gets everything', async (t) => {
    const { a, b, alice, bob, backendA, link, nodeB, attach } = await setup(t, (id) => many(id, 2000))
    a.api.watch(bob.podId)
    await a.api.syncWith(bob.podId)
    link.sent.length = 0
    await backendA.mergeManifestEntries({ entries: { extra: entry(alice.podId, { timestamp: 2 }) } })
    await waitFor(() => link.sent.length > 0, 1000, 'the change')
    assert.deepEqual(link.sent.map(({ data }) => Object.keys(data.payload.crdt.entries)), [['extra']])
    await a.api.syncWith(bob.podId, { missingOnly: true })
    assert.equal(link.sent.length, 1, 'nothing is missing')

    // Bob starts again, with an empty storage.
    await b.teardown()
    const empty = createBackendFor(bob)
    attach(nodeB, empty)
    await backendA.mergeManifestEntries({ entries: { another: entry(alice.podId, { timestamp: 3 }) } })
    await waitFor(async () => (await keysOf(empty)).length === 2002, 5000, 'the whole list')
  })

  it('a peer that refuses the list is not sent the rest of it', async (t) => {
    const { a, bob, link } = await setup(t, (id) => many(id, 5000), { granted: false })
    await a.api.syncWith(bob.podId)
    assert.ok(link.sent.length <= 4, `${link.sent.length} pages`)
  })

  it('holds a limited amount for a peer that sends pages without end', async (t) => {
    const { alice, bob, nodeA, backendB } = await setup(t, {})
    let release
    let stored = 0
    let largest = 0
    const merge = backendB.mergeManifestEntries.bind(backendB)
    const held = new Promise((r) => { release = r })
    backendB.mergeManifestEntries = async (crdt) => {
      await held
      largest = Math.max(largest, Buffer.byteLength(JSON.stringify(crdt)))
      stored += Object.keys(crdt.entries).length
      return merge(crdt)
    }
    // 200 pages of 100 KB while nothing can be stored
    for (let page = 0; page < 200; page++) {
      await nodeA.sendTo(bob.podId, { type: 'manifest-sync', docId: `manifest:${BUCKET}`, page, payload: { type: 'lww-map', version: { [alice.podId]: page, junk: 5 }, crdt: { entries: { [`k${page}`]: entry(alice.podId, { value: { metadata: { x: 'x'.repeat(100_000) } } }) } } } })
    }
    await new Promise((r) => setTimeout(r, 50))
    release()
    await waitFor(async () => stored > 1, 2000, 'what was held')
    await new Promise((r) => setTimeout(r, 200))
    assert.ok(largest <= 4 * 1024 * 1024 + 100, `${largest} bytes at once`)
    assert.ok(stored >= 40 && stored <= 43, `${stored} of 200 pages were kept`)
  })

  it('access that is revoked while a page waits to be stored counts', async (t) => {
    const { alice, bob, nodeA, backendB } = await setup(t, {})
    const snapshot = backendB.getManifestSnapshot.bind(backendB)
    backendB.getManifestSnapshot = async () => { bob.registry.revokeCapabilities(alice.podId, [`${RESOURCE}:write`]); return snapshot() }
    await nodeA.sendTo(bob.podId, { type: 'manifest-sync', docId: `manifest:${BUCKET}`, page: 1, payload: { type: 'lww-map', version: {}, crdt: { entries: { k: entry(alice.podId) } } } })
    await new Promise((r) => setTimeout(r, 50))
    assert.deepEqual((await snapshot()).entries, {})
  })

  describe('entries whose time is far ahead of the receiver', () => {
    const FAR = MAX_AHEAD_MS + 100 * 24 * 60 * 60 * 1000

    it('one over the limit is not taken over, the others are, and nothing is sent again', async (t) => {
      const { a, b, bob, backendB, link } = await setup(t, (id) => ({ ...many(id, 1500), far: entry(id, { timestamp: Date.now() + FAR }), none: entry(id, { timestamp: 1.5 }) }))
      a.api.watch(bob.podId)
      await a.api.syncWith(bob.podId)
      await waitFor(async () => (await keysOf(backendB)).length === 1500, 5000, 'the other entries')
      const pages = link.sent.length
      await new Promise((r) => setTimeout(r, 1500)) // a refused page would come again after 1 s
      assert.equal(link.sent.length, pages)
      const rejected = b.events.filter(([name]) => name === 'manifest-sync:write-rejected').map(([, { key, reason }]) => [key, reason])
      assert.deepEqual(rejected.sort(), [['far', 'timestamp-too-far-ahead'], ['none', 'timestamp-too-far-ahead']])
    })

    it('its writer is told, once, and asks again when it needs to know', async (t) => {
      const { a, bob, backendA, backendB } = await setup(t, (id) => ({ ...many(id, 20), far: entry(id, { timestamp: Date.now() + FAR }), soon: entry(id, { timestamp: Date.now() + MAX_AHEAD_MS + 1500 }) }))
      const { far, soon, ...others } = (await backendA.getManifestSnapshot()).entries
      a.api.watch(bob.podId)
      await a.api.syncWith(bob.podId)
      const early = () => a.events.filter(([name]) => name === 'manifest-sync:entries-early').map(([, info]) => info)
      await waitFor(() => early().length > 0, 2000, 'the event')
      assert.deepEqual(early(), [{ bucketId: BUCKET, pubKey: bob.podId, keys: ['far', 'soon'] }])
      const [key, { timestamp }] = Object.entries(others)[0]
      assert.deepEqual(await a.api.stored(bob.podId, key, timestamp), { ok: true })
      const answer = await a.api.stored(bob.podId, 'far', far.timestamp)
      assert.equal(answer.ok, false)
      assert.match(answer.reason, /clock/)
      await waitFor(async () => (await keysOf(backendB)).includes('soon'), 4000, 'the entry that was a little early')
      assert.deepEqual(await a.api.stored(bob.podId, 'soon', soon.timestamp), { ok: true })
    })

    it('an answer that names what is not in the page, or no list, changes nothing', async (t) => {
      for (const early of [['other', 7, null], 'k', { length: 1e9 }, null]) {
        const { a, bob, nodeB, backendA } = await setup(t, (id) => many(id, 3))
        const send = nodeB.sendTo
        const [key, { timestamp }] = Object.entries((await backendA.getManifestSnapshot()).entries)[0]
        nodeB.sendTo = (to, data) => send.call(nodeB, to, data.answer ? { ...data, answer: { ...data.answer, early } } : data)
        a.api.watch(bob.podId)
        assert.deepEqual(await a.api.stored(bob.podId, key, timestamp), { ok: true })
        assert.deepEqual(a.events.filter(([name]) => name === 'manifest-sync:entries-early'), [])
      }
    })

    it('one that is just over the limit is taken over a little later, if its writer still has access', async (t) => {
      for (const revoked of [false, true]) {
        const { a, alice, bob, backendB, backendA } = await setup(t, {})
        await backendA.mergeManifestEntries({ entries: { soon: entry(alice.podId, { timestamp: Date.now() + MAX_AHEAD_MS + 400 }) } })
        await a.api.syncWith(bob.podId)
        assert.deepEqual(await keysOf(backendB), [])
        if (revoked) bob.registry.revokeCapabilities(alice.podId, [`${RESOURCE}:write`])
        await new Promise((r) => setTimeout(r, 700))
        assert.deepEqual(await keysOf(backendB), revoked ? [] : ['soon'])
      }
    })

    it('what its writer sends for the same key afterwards counts', async (t) => {
      const { a, alice, bob, backendA, backendB } = await setup(t, (id) => ({ k: entry(id, { timestamp: Date.now() + MAX_AHEAD_MS + 400 }) }))
      await a.api.syncWith(bob.podId)
      const now = Date.now()
      const snapshot = backendA.getManifestSnapshot.bind(backendA)
      backendA.getManifestSnapshot = async () => ({ entries: { ...(await snapshot()).entries, k: entry(alice.podId, { timestamp: now }) } })
      await a.api.syncWith(bob.podId)
      await waitFor(async () => (await keysOf(backendB)).length === 1, 1000, 'the entry')
      await new Promise((r) => setTimeout(r, 700))
      assert.equal((await backendB.getManifestSnapshot()).entries.k.timestamp, now)
    })

    it('one that is held already, from an earlier release, is replaced by the next put(), delete() or entry of a peer', async (t) => {
      const { a, alice, bob, backendA, backendB } = await setup(t, {})
      const lost = (timestamp) => entry('someone', { timestamp })
      await backendB.mergeManifestEntries({ entries: { put: lost(Number.MAX_SAFE_INTEGER), del: lost(1e300), peer: lost(Number.MAX_SAFE_INTEGER) } })
      const socket = await backendB.connect()
      const before = Date.now()
      await send(socket, { op: 'put', key: 'put', data: toBase64(new Uint8Array(3)) })
      await send(socket, { op: 'delete', key: 'del' })
      await backendA.mergeManifestEntries({ entries: { peer: entry(alice.podId, { timestamp: before }) } })
      await a.api.syncWith(bob.podId)
      await waitFor(async () => (await backendB.getManifestSnapshot()).entries.peer.nodeId === alice.podId, 1000, "alice's entry")
      const { entries } = await backendB.getManifestSnapshot()
      assert.equal(entries.put.nodeId, bob.podId)
      assert.equal(entries.del.tombstone, true)
      for (const { timestamp } of Object.values(entries)) assert.ok(timestamp >= before && timestamp <= Date.now(), String(timestamp))
      assert.deepEqual((await keysOf(backendB)).sort(), ['peer', 'put'])
    })
  })

  it('a peer that goes on refusing is asked with one small entry, and gets everything once it accepts', async (t) => {
    const { a, alice, bob, backendB, link } = await setup(t, (id) => ({ ...many(id, 3000), s: entry(id, { value: { chunks: [] } }) }), { granted: false })
    a.api.watch(bob.podId)
    await a.api.syncWith(bob.podId)
    const first = link.sent.length
    await waitFor(() => link.sent.length > first, 3000, 'the next try')
    const { bytes, data } = link.sent[first]
    assert.deepEqual(Object.keys(data.payload.crdt.entries), ['s'])
    assert.ok(bytes < 1000, `${bytes} bytes`)
    await new Promise((r) => setTimeout(r, 200))
    assert.equal(link.sent.length, first + 1)
    bob.registry.grantCapabilities(alice.podId, [`${RESOURCE}:write`])
    await waitFor(async () => (await keysOf(backendB)).length === 3001, 10_000, 'the whole list')
  })
})

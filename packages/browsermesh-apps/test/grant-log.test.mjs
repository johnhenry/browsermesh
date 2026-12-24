/**
 * Unit-level tests for grant-log.mjs (Phase D of the CloudStorage plan --
 * see /packages/browsermesh-apps/src/grant-log.mjs's module doc comment for
 * the full design rationale).
 *
 * Matches this family's established pattern for this kind of test
 * (test/mesh-relay.test.mjs is the cited precedent): real `PeerRegistry`s
 * wired to real `MeshACL` (`@johnhenry/browsermesh-core`), real Ed25519
 * `IdentityWallet`/`MeshIdentityManager` identities (not mocked -- Phase D's
 * whole point is genuine signature verification), connected via a minimal
 * duck-typed in-memory bus (not real WebRTC), exactly like mesh-relay's own
 * `createNodePair()` but extended with `wallet`/`registry` fields since
 * `attachService()` (`mesh-service.mjs`) reads both off the first `attach()`
 * argument / its own `ctx`.
 *
 * Run:
 *   node --import ./test/_setup-globals.mjs --test test/grant-log.test.mjs
 */

import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'

import { PeerRegistry } from '../src/peer-registry.mjs'
import { attachService } from '../src/mesh-service.mjs'
import { GrantLog, createGrantLogService } from '../src/grant-log.mjs'
import {
  IdentityWallet,
  MeshIdentityManager,
  MeshPeerManager,
  TrustGraph,
  MeshACL,
} from '@johnhenry/browsermesh-core'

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
 * A minimal duck-typed `PeerNode` pair, matching mesh-relay.test.mjs's
 * `createNodePair()` exactly but additionally exposing `.wallet`/`.registry`
 * (which `GrantLog`'s `MeshService.attach()` reads directly off the node,
 * and which `attachService()`'s `ctx` derives `ctx.registry` from).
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

const RESOURCE = 's3:test-bucket'

// ---------------------------------------------------------------------------
// GrantLog (direct, no MeshService/attachService involved)
// ---------------------------------------------------------------------------

describe('GrantLog (direct)', () => {
  /** @type {any} */ let alice
  /** @type {any} */ let bob

  beforeEach(async () => {
    alice = await createPeer('alice')
    bob = await createPeer('bob')
  })

  it('admin bootstrap: the creating peer becomes its own admin and can grant scopes', async () => {
    const log = new GrantLog({ resource: RESOURCE, localPodId: alice.podId, wallet: alice.wallet, registry: alice.registry })
    await log.bootstrapAdmin()

    const eff = log.effective()
    assert.deepEqual(eff.admins, [alice.podId])

    await log.grant(bob.podId, ['read', 'write'])
    const after = log.effective()
    assert.deepEqual(new Set(after.grants[bob.podId]), new Set([`${RESOURCE}:read`, `${RESOURCE}:write`]))

    // Replayed into the REAL PeerRegistry, enforceable via checkAccess().
    assert.equal(alice.registry.checkAccess(bob.podId, RESOURCE, 'read').allowed, true)
    assert.equal(alice.registry.checkAccess(bob.podId, RESOURCE, 'write').allowed, true)
    assert.equal(alice.registry.checkAccess(bob.podId, RESOURCE, 'delete').allowed, false)
  })

  it('a scope the registry will not grant (objects:ROOT:OP with an operation that does not exist) is skipped, and the rest of the replay goes on', async () => {
    const log = new GrantLog({ resource: 'objects:docs', localPodId: alice.podId, wallet: alice.wallet, registry: alice.registry })
    await log.bootstrapAdmin()
    await log.grant(bob.podId, ['get', 'fly', 'on'])
    assert.equal(alice.registry.checkAccess(bob.podId, 'objects:docs', 'get').allowed, true)
    assert.equal(alice.registry.checkAccess(bob.podId, 'objects:docs', 'on').allowed, true)
    assert.equal(alice.registry.checkAccess(bob.podId, 'objects:docs', 'fly').allowed, false)
  })

  it('founder(): the first effective bootstrap, kept when its admin scope is revoked, the same on every peer', async () => {
    const aliceLog = new GrantLog({ resource: RESOURCE, localPodId: alice.podId, wallet: alice.wallet, registry: alice.registry })
    const bobLog = new GrantLog({ resource: RESOURCE, localPodId: bob.podId, wallet: bob.wallet, registry: bob.registry })
    assert.equal(aliceLog.founder(), null)

    await aliceLog.bootstrapAdmin()
    await aliceLog.grant(bob.podId, ['admin'])
    await bobLog.mergeRemote(aliceLog.toJSON())
    await bobLog.bootstrapAdmin() // no effect, an admin exists
    assert.equal(bobLog.founder(), alice.podId)

    await bobLog.revoke(alice.podId, ['admin'])
    await aliceLog.mergeRemote(bobLog.toJSON())
    assert.deepEqual(aliceLog.effective().admins, [bob.podId])
    assert.equal(aliceLog.founder(), alice.podId)
    assert.equal(bobLog.founder(), alice.podId)
    assert.deepEqual(Object.keys(aliceLog.effective()).sort(), ['admins', 'grants'])
  })

  it('a non-admin cannot locally construct a grant (rejected before it is even signed)', async () => {
    const log = new GrantLog({ resource: RESOURCE, localPodId: bob.podId, wallet: bob.wallet, registry: bob.registry })
    // Bob never bootstrapped himself as admin.
    await assert.rejects(() => log.grant(alice.podId, 'read'), /not a current admin/)
  })
})

// ---------------------------------------------------------------------------
// Two real peers, propagation via mergeRemote()
// ---------------------------------------------------------------------------

describe('GrantLog: two-peer propagation via mergeRemote()', () => {
  // Alice: creator/admin. Bob: a second peer independently enforcing access
  // to the same resource (e.g. a designated replica), whose own PeerRegistry
  // must learn grants ONLY via the propagated/merged log, never directly
  // from Alice. Carol: the peer being granted/revoked access -- deliberately
  // distinct from both Alice and Bob, since PeerRegistry/MeshACL's
  // checkAccess() has an "owner always allowed" bypass for `pubKey ===
  // <the registry's own localPodId>`, which would make `bob.registry.
  // checkAccess(bob.podId, ...)` vacuously true regardless of any grant and
  // defeat the point of these tests.
  /** @type {any} */ let alice
  /** @type {any} */ let bob
  /** @type {any} */ let carol

  beforeEach(async () => {
    alice = await createPeer('alice')
    bob = await createPeer('bob')
    carol = await createPeer('carol')
  })

  it('grant propagates and becomes enforceable via checkAccess() on the second peer after merge', async () => {
    const aliceLog = new GrantLog({ resource: RESOURCE, localPodId: alice.podId, wallet: alice.wallet, registry: alice.registry })
    const bobLog = new GrantLog({ resource: RESOURCE, localPodId: bob.podId, wallet: bob.wallet, registry: bob.registry })

    await aliceLog.bootstrapAdmin()
    await aliceLog.grant(carol.podId, ['read'])

    // Bob's own registry knows nothing yet.
    assert.equal(bob.registry.checkAccess(carol.podId, RESOURCE, 'read').allowed, false)

    // Propagate Alice's log state to Bob.
    await bobLog.mergeRemote(aliceLog.toJSON())

    assert.equal(bob.registry.checkAccess(carol.podId, RESOURCE, 'read').allowed, true)
    assert.deepEqual(bobLog.effective().admins, [alice.podId])
  })

  it('revoke propagates and a subsequent checkAccess() on the second peer denies', async () => {
    const aliceLog = new GrantLog({ resource: RESOURCE, localPodId: alice.podId, wallet: alice.wallet, registry: alice.registry })
    const bobLog = new GrantLog({ resource: RESOURCE, localPodId: bob.podId, wallet: bob.wallet, registry: bob.registry })

    await aliceLog.bootstrapAdmin()
    await aliceLog.grant(carol.podId, ['read'])
    await bobLog.mergeRemote(aliceLog.toJSON())
    assert.equal(bob.registry.checkAccess(carol.podId, RESOURCE, 'read').allowed, true)

    await aliceLog.revoke(carol.podId, ['read'])
    await bobLog.mergeRemote(aliceLog.toJSON())

    assert.equal(bob.registry.checkAccess(carol.podId, RESOURCE, 'read').allowed, false)
  })

  it('a forged record (bad signature) is rejected and never reaches PeerRegistry', async () => {
    const aliceLog = new GrantLog({ resource: RESOURCE, localPodId: alice.podId, wallet: alice.wallet, registry: alice.registry })
    const bobLog = new GrantLog({ resource: RESOURCE, localPodId: bob.podId, wallet: bob.wallet, registry: bob.registry })

    await aliceLog.bootstrapAdmin()
    await aliceLog.grant(carol.podId, ['read'])

    const serialized = aliceLog.toJSON()
    // Tamper with the record's scope after signing -- payload no longer
    // matches what was signed.
    const tampered = {
      elements: serialized.elements.map(({ element, tags }) => {
        const record = JSON.parse(element)
        if (record.pubKey === carol.podId && record.scope === `${RESOURCE}:read`) {
          record.scope = `${RESOURCE}:admin`
        }
        return { element: JSON.stringify(record), tags }
      }),
      tombstones: serialized.tombstones,
    }

    await bobLog.mergeRemote(tampered)

    // The tampered record must not have taken effect anywhere.
    assert.equal(bob.registry.checkAccess(carol.podId, RESOURCE, 'admin').allowed, false)
    assert.deepEqual(bobLog.effective().grants[carol.podId] ?? [], [])
  })

  it('a scope "granted" by a non-admin pubkey is rejected (valid signature, no authority)', async () => {
    // Bob signs a self-authorized grant for himself WITHOUT ever being made
    // admin by Alice. His signature is perfectly valid (he really did sign
    // it) -- but he has no authority, so it must never become effective.
    const bobLog = new GrantLog({ resource: RESOURCE, localPodId: bob.podId, wallet: bob.wallet, registry: bob.registry })

    // Bob can't call grant()/revoke() (guarded locally), so construct the
    // forged-authority record the way an attacker who patched their own
    // client would: bootstrap-shaped but NOT the actual admin scope, so it
    // isn't treated as the resource's bootstrap record either.
    const forged = await bobLog.grant(bob.podId, ['admin']).catch((err) => err)
    assert.ok(forged instanceof Error, 'GrantLog.grant() itself refuses a non-admin caller')

    // Even bypassing the local guard entirely (simulating a malicious peer
    // that doesn't run this code and hand-crafts wire bytes), a directly
    // merged self-authorized non-bootstrap claim must still be rejected by
    // the *authorization* pass on the receiving side.
    const aliceLog = new GrantLog({ resource: RESOURCE, localPodId: alice.podId, wallet: alice.wallet, registry: alice.registry })
    await aliceLog.bootstrapAdmin() // Alice is the real, sole admin.

    // Give Bob's forged attempt a demonstrably LATER `at` than Alice's real
    // bootstrap, so this test unambiguously exercises "a late attacker is
    // rejected" rather than the separate, already-documented "two
    // simultaneous bootstraps race on `at`" edge case.
    await new Promise((r) => setTimeout(r, 5))

    // Bob signs a legitimate (correctly signed) but self-authorized "grant
    // myself admin" record using his own real key/identity.
    const bobActingAsOwnAdmin = new GrantLog({ resource: RESOURCE, localPodId: bob.podId, wallet: bob.wallet, registry: bob.registry })
    // Force it in by reaching past the public API's guard via a second,
    // fresh GrantLog that has never seen Alice's bootstrap -- from ITS
    // perspective adminSet is empty, so bootstrapAdmin() is exactly the
    // record shape a real attacker would submit.
    await bobActingAsOwnAdmin.bootstrapAdmin(bob.podId)

    await aliceLog.mergeRemote(bobActingAsOwnAdmin.toJSON())

    // Alice's log already had a real, earlier-or-equal bootstrap; Bob's
    // self-signed admin claim must not grant him admin on Alice's replay.
    assert.equal(aliceLog.effective().admins.includes(bob.podId), false)
    assert.equal(alice.registry.checkAccess(bob.podId, RESOURCE, 'admin').allowed, false)
  })

  it('concurrent grant+revoke of the same scope: later `at` wins; on an exact tie, revoke wins', async () => {
    const aliceLog = new GrantLog({ resource: RESOURCE, localPodId: alice.podId, wallet: alice.wallet, registry: alice.registry })
    await aliceLog.bootstrapAdmin()

    // Later grant re-authorizes after an earlier revoke.
    await aliceLog.grant(bob.podId, ['read'])
    await new Promise((r) => setTimeout(r, 2))
    await aliceLog.revoke(bob.podId, ['read'])
    await new Promise((r) => setTimeout(r, 2))
    await aliceLog.grant(bob.podId, ['read'])
    assert.equal(alice.registry.checkAccess(bob.podId, RESOURCE, 'read').allowed, true, 'a later grant re-authorizes after a revoke')

    // Exact-timestamp tie: revoke wins over grant, deterministically,
    // regardless of which was constructed/merged first.
    const bobLog = new GrantLog({ resource: RESOURCE, localPodId: bob.podId, wallet: bob.wallet, registry: bob.registry })
    await bobLog.mergeRemote(aliceLog.toJSON())

    const now = Date.now()
    const grantRecord = await aliceLog.grant(bob.podId, ['write']).then(() => aliceLog.toJSON())
    // Manually fabricate a same-`at` revoke record signed by the real
    // admin (Alice) to exercise the tie-break deterministically, since two
    // real calls a few ms apart would not reliably collide on `at`.
    const writeRecord = JSON.parse(grantRecord.elements.at(-1).element)
    const tieAt = writeRecord.at
    // Sign a revoke with the SAME `at` by round-tripping through the
    // grant()/revoke() API isn't possible without controlling Date.now(),
    // so instead assert the documented, implemented tie-break rule directly
    // against the algorithm: construct both records with an identical `at`
    // by hand, sign them with Alice's real key via a second GrantLog call
    // pattern -- simplest correct way is to drive it through the public
    // API twice in the same millisecond when possible, and otherwise assert
    // the general (non-tied) LWW property already covered above. Here we
    // directly validate determinism: merging the same tie-shaped input
    // twice, in either element order, produces the same outcome.
    const revokeUnsigned = { pubKey: bob.podId, scope: `${RESOURCE}:write`, action: 'revoke', at: tieAt, signedBy: alice.podId }
    const payload = new TextEncoder().encode(JSON.stringify(sortKeys(revokeUnsigned)))
    const sig = await alice.wallet.sign(alice.podId, payload)
    const pubKeyBytes = await alice.wallet.getPublicKeyBytes(alice.podId)
    const revokeRecord = {
      ...revokeUnsigned,
      signedByPubKeyBytes: Buffer.from(pubKeyBytes).toString('base64url'),
      signature: Buffer.from(sig).toString('base64url'),
    }

    const orderA = {
      elements: [
        { element: JSON.stringify(writeRecord), tags: ['t1'] },
        { element: JSON.stringify(revokeRecord), tags: ['t2'] },
      ],
      tombstones: [],
    }
    const orderB = {
      elements: [
        { element: JSON.stringify(revokeRecord), tags: ['t2'] },
        { element: JSON.stringify(writeRecord), tags: ['t1'] },
      ],
      tombstones: [],
    }

    const observerA = await createPeer('observer-a')
    const observerB = await createPeer('observer-b')
    // `wallet` here only needs to satisfy verify() (stateless w.r.t. which
    // identities it manages), so reusing alice.wallet is fine -- these
    // observers never locally sign anything, only merge remote records.
    const logA = new GrantLog({ resource: RESOURCE, localPodId: observerA.podId, wallet: alice.wallet, registry: observerA.registry })
    const logB = new GrantLog({ resource: RESOURCE, localPodId: observerB.podId, wallet: alice.wallet, registry: observerB.registry })
    // Both observers first need Alice's admin bootstrap to authorize anything.
    await logA.mergeRemote(aliceLog.toJSON())
    await logB.mergeRemote(aliceLog.toJSON())
    await logA.mergeRemote(orderA)
    await logB.mergeRemote(orderB)

    const scopesA = new Set(logA.effective().grants[bob.podId] ?? [])
    const scopesB = new Set(logB.effective().grants[bob.podId] ?? [])
    assert.equal(scopesA.has(`${RESOURCE}:write`), false, 'revoke wins the exact-timestamp tie regardless of merge order (observer A)')
    assert.equal(scopesB.has(`${RESOURCE}:write`), false, 'revoke wins the exact-timestamp tie regardless of merge order (observer B)')
  })
})

/** Mirrors grant-log.mjs's own canonicalJSON key-sorting for the hand-built tie-break fixture above. */
function sortKeys(obj) {
  const sorted = {}
  for (const k of Object.keys(obj).sort()) sorted[k] = obj[k]
  return sorted
}

// ---------------------------------------------------------------------------
// Wired as a MeshService (attachService(), Phase C)
// ---------------------------------------------------------------------------

describe('GrantLog as a MeshService (attachService())', () => {
  // Same rationale as the mergeRemote() suite above for using a third
  // identity (Carol) as the grantee rather than checking a peer's own
  // registry for its own pubKey (which is always allowed via MeshACL's
  // owner bypass, independent of any grant).
  /** @type {any} */ let alice
  /** @type {any} */ let bob
  /** @type {any} */ let carol
  /** @type {any} */ let nodeA
  /** @type {any} */ let nodeB

  beforeEach(async () => {
    alice = await createPeer('alice')
    bob = await createPeer('bob')
    carol = await createPeer('carol')
    ;({ nodeA, nodeB } = wireNodes(alice, bob))
  })

  it('grant propagates end-to-end over the MeshService envelope bus and becomes enforceable on the second peer', async () => {
    let aliceApi
    let bobApi

    attachService(nodeA, undefined, createGrantLogService({ resource: RESOURCE, onReady: (api) => { aliceApi = api } }))
    attachService(nodeB, undefined, createGrantLogService({ resource: RESOURCE, onReady: (api) => { bobApi = api } }))

    await aliceApi.bootstrapAdmin()
    await aliceApi.grant(carol.podId, ['read', 'list'])
    await aliceApi.syncWith(bob.podId)

    await waitFor(() => bob.registry.checkAccess(carol.podId, RESOURCE, 'read').allowed, 1000, 'bob gains read access via synced GrantLog')
    assert.equal(bob.registry.checkAccess(carol.podId, RESOURCE, 'list').allowed, true)
    assert.deepEqual(new Set(bobApi.effective().admins), new Set([alice.podId]))

    // Revoke and re-sync.
    await aliceApi.revoke(carol.podId, ['read'])
    await aliceApi.syncWith(bob.podId)
    await waitFor(() => !bob.registry.checkAccess(carol.podId, RESOURCE, 'read').allowed, 1000, 'bob loses read access after revoke syncs')
    assert.equal(bob.registry.checkAccess(carol.podId, RESOURCE, 'list').allowed, true, 'list is unaffected by revoking read')
  })

  it('a forged envelope payload never reaches the receiving peer\'s PeerRegistry', async () => {
    let aliceApi
    attachService(nodeA, undefined, createGrantLogService({ resource: RESOURCE, onReady: (api) => { aliceApi = api } }))
    attachService(nodeB, undefined, createGrantLogService({ resource: RESOURCE }))

    await aliceApi.bootstrapAdmin()

    // Directly inject a forged envelope on the bus as if a malicious relay
    // had tampered with it in transit: claims Carol is granted admin,
    // signed by "alice" but with garbage signature bytes.
    await nodeA.sendTo(bob.podId, {
      type: 'grant-log',
      resource: RESOURCE,
      orSet: {
        elements: [{
          element: JSON.stringify({
            pubKey: carol.podId,
            scope: `${RESOURCE}:admin`,
            action: 'grant',
            at: Date.now(),
            signedBy: alice.podId,
            signedByPubKeyBytes: Buffer.from(await alice.wallet.getPublicKeyBytes(alice.podId)).toString('base64url'),
            signature: Buffer.from(new Uint8Array(64)).toString('base64url'), // garbage
          }),
          tags: ['forged:0'],
        }],
        tombstones: [],
      },
    })

    await new Promise((r) => setTimeout(r, 20))
    assert.equal(bob.registry.checkAccess(carol.podId, RESOURCE, 'admin').allowed, false)
  })
})

// ---------------------------------------------------------------------------
// ctx.emit() observability events (Phase 1 of the mesh-KV-and-observability
// plan -- see grant-log.mjs's own module doc comment's "Observability
// events" section for the documented vocabulary this proves out).
// ---------------------------------------------------------------------------

describe('GrantLog as a MeshService: ctx.emit() observability events', () => {
  /** @type {any} */ let alice
  /** @type {any} */ let bob
  /** @type {any} */ let nodeA

  beforeEach(async () => {
    alice = await createPeer('alice')
    bob = await createPeer('bob')
    ;({ nodeA } = wireNodes(alice, bob))
  })

  it('emits grant-log:grant-applied (and grant-log:admin-changed on bootstrap), and grant-log:revoke-applied on revoke', async () => {
    let aliceApi
    const handle = attachService(nodeA, undefined, createGrantLogService({ resource: RESOURCE, onReady: (api) => { aliceApi = api } }))

    const grantApplied = []
    const revokeApplied = []
    const adminChanged = []
    handle.on('grant-log:grant-applied', (data) => grantApplied.push(data))
    handle.on('grant-log:revoke-applied', (data) => revokeApplied.push(data))
    handle.on('grant-log:admin-changed', (data) => adminChanged.push(data))

    // Bootstrap: alice self-grants the admin scope -- this is a 0 -> nonzero
    // transition for alice's own pubKey, so it fires BOTH grant-applied and
    // admin-changed.
    await aliceApi.bootstrapAdmin()
    assert.equal(adminChanged.length, 1)
    assert.deepEqual(adminChanged[0], { resource: RESOURCE, pubKey: alice.podId, action: 'granted' })
    assert.equal(grantApplied.length, 1)
    assert.equal(grantApplied[0].pubKey, alice.podId)
    assert.ok(grantApplied[0].added.includes(`${RESOURCE}:admin`))

    // An ordinary (non-admin-scope) grant to bob: grant-applied only, no
    // admin-changed.
    await aliceApi.grant(bob.podId, ['read', 'write'])
    assert.equal(grantApplied.length, 2)
    assert.deepEqual(grantApplied[1], { resource: RESOURCE, pubKey: bob.podId, added: [`${RESOURCE}:read`, `${RESOURCE}:write`] })
    assert.equal(adminChanged.length, 1, 'an ordinary capability grant does not also fire admin-changed')

    // Revoke: revoke-applied fires for the pubKey/scopes that stopped being effective.
    await aliceApi.revoke(bob.podId, ['read'])
    assert.equal(revokeApplied.length, 1)
    assert.deepEqual(revokeApplied[0], { resource: RESOURCE, pubKey: bob.podId, removed: [`${RESOURCE}:read`] })

    await handle.teardown()
  })
})

// ---------------------------------------------------------------------------
// The founder: the one identity whose bootstrap counts
// ---------------------------------------------------------------------------

describe('GrantLog: the founder', () => {
  const ADMIN = `${RESOURCE}:admin`
  /** @type {any} */ let alice
  /** @type {any} */ let bob
  /** @type {any} */ let carol
  const logOf = (peer, opts) => new GrantLog({ resource: RESOURCE, localPodId: peer.podId, wallet: peer.wallet, registry: peer.registry, ...opts })

  beforeEach(async () => {
    alice = await createPeer('alice')
    bob = await createPeer('bob')
    carol = await createPeer('carol')
  })

  /** A record signed by `signer` with the given `at`: the format every release sends. */
  async function signed(signer, { pubKey, scope = ADMIN, action = 'grant', at }) {
    const fields = sortKeys({ pubKey, scope, action, at, signedBy: signer.podId })
    return {
      ...fields,
      signedByPubKeyBytes: Buffer.from(await signer.wallet.getPublicKeyBytes(signer.podId)).toString('base64url'),
      signature: Buffer.from(await signer.wallet.sign(signer.podId, new TextEncoder().encode(JSON.stringify(fields)))).toString('base64url'),
    }
  }
  const setOf = (...records) => ({ elements: records.map((r) => ({ element: JSON.stringify(sortKeys(r)), tags: [r.signature] })), tombstones: [] })
  const bootstrapOf = (peer, at) => signed(peer, { pubKey: peer.podId, at })
  /** An in-memory `founderStore`. */
  const storeWith = (value = null) => ({ value, async load() { return this.value }, async save(v) { this.value = v } })

  it('a bootstrap by another identity never replaces the founder, whatever its `at`', async () => {
    const log = logOf(alice)
    await log.bootstrapAdmin()
    await log.grant(bob.podId, ['read'])
    for (const at of [-1e15, 0, 1, Date.now(), 8e15]) {
      await log.mergeRemote(setOf(await bootstrapOf(carol, at)))
      assert.deepEqual(log.effective().admins, [alice.podId], `at: ${at}`)
      assert.equal(log.founder(), alice.podId)
    }
    assert.equal(alice.registry.checkAccess(carol.podId, RESOURCE, 'admin').allowed, false)
    assert.equal(alice.registry.checkAccess(bob.podId, RESOURCE, 'read').allowed, true)
  })

  it('the first founder learned from a peer is kept as well', async () => {
    const aliceLog = logOf(alice)
    const bobLog = logOf(bob)
    await aliceLog.bootstrapAdmin()
    await bobLog.mergeRemote(aliceLog.toJSON())
    await bobLog.mergeRemote(setOf(await bootstrapOf(carol, 0)))
    assert.deepEqual(bobLog.effective().admins, [alice.podId])
  })

  it('nobody else can bootstrap once the last admin is revoked', async () => {
    const log = logOf(alice)
    await log.bootstrapAdmin()
    await log.revoke(alice.podId, ['admin'])
    await log.mergeRemote(setOf(await bootstrapOf(carol, Date.now() + 1000)))
    assert.deepEqual(log.effective().admins, [])
    await log.bootstrapAdmin()
    assert.deepEqual(log.effective().admins, [alice.podId])
  })

  it('with `founder`, only that identity counts, whoever is heard first; it is known before its records arrive', async () => {
    const bobLog = logOf(bob, { founder: alice.podId })
    assert.equal(bobLog.founder(), alice.podId)
    await bobLog.mergeRemote(setOf(await bootstrapOf(carol, 0)))
    await bobLog.bootstrapAdmin() // not his to create
    assert.deepEqual(bobLog.effective(), { admins: [], grants: {} })

    const aliceLog = logOf(alice)
    await aliceLog.bootstrapAdmin()
    await aliceLog.grant(carol.podId, ['read'])
    await bobLog.mergeRemote(aliceLog.toJSON())
    assert.deepEqual(bobLog.effective(), aliceLog.effective())
    assert.equal(bob.registry.checkAccess(carol.podId, RESOURCE, 'read').allowed, true)
  })

  it('peers with the same founder agree in whatever order the records arrive', async () => {
    const dave = await createPeer('dave')
    const records = [
      await bootstrapOf(alice, 100),
      await bootstrapOf(carol, 0),
      await signed(alice, { pubKey: bob.podId, at: 200 }),
      await signed(bob, { pubKey: dave.podId, scope: `${RESOURCE}:read`, at: 300 }),
      await signed(carol, { pubKey: carol.podId, scope: `${RESOURCE}:read`, at: 250 }),
      await signed(alice, { pubKey: bob.podId, action: 'revoke', at: 400 }),
      await signed(bob, { pubKey: carol.podId, scope: `${RESOURCE}:write`, at: 500 }),
    ]
    const expected = { admins: [alice.podId], grants: { [alice.podId]: [ADMIN], [dave.podId]: [`${RESOURCE}:read`] } }
    for (let shift = 0; shift < records.length; shift++) {
      for (const order of [records, records.toReversed()]) {
        const log = logOf(await createPeer('observer'), { founder: alice.podId })
        for (let i = 0; i < order.length; i++) await log.mergeRemote(setOf(order[(i + shift) % order.length]))
        assert.deepEqual(log.effective(), expected)
      }
    }
  })

  it('bootstraps of others are not passed on, so a peer without `founder` that syncs with a granted one finds the founder', async () => {
    const aliceLog = logOf(alice)
    await aliceLog.bootstrapAdmin()
    await aliceLog.mergeRemote(setOf(await bootstrapOf(carol, 0)))
    await aliceLog.grant(bob.podId, ['admin'])
    const sent = aliceLog.toJSON().elements.map(({ element }) => JSON.parse(element))
    assert.deepEqual(sent.map((r) => [r.signedBy, r.pubKey]).sort(), [[alice.podId, alice.podId], [alice.podId, bob.podId]].sort())
    const bobLog = logOf(bob)
    await bobLog.mergeRemote(aliceLog.toJSON())
    assert.equal(bobLog.founder(), alice.podId)
  })

  it('founderStore: the founder is stored before its grants take effect, and read before any record is applied', async () => {
    const store = storeWith()
    const seen = []
    const save = store.save
    store.save = async function (v) { seen.push(alice.registry.checkAccess(carol.podId, RESOURCE, 'read').allowed); return save.call(this, v) }
    const bobLog = logOf(bob)
    await bobLog.bootstrapAdmin()
    await bobLog.grant(carol.podId, ['read'])
    await logOf(alice, { founderStore: store }).mergeRemote(bobLog.toJSON())
    assert.equal(store.value, bob.podId)
    assert.deepEqual(seen, [false])

    // The next run: the store is slow, and somebody else is first.
    let open
    const gate = new Promise((r) => { open = r })
    const next = logOf(await createPeer('next run'), { founderStore: { load: async () => { await gate; return store.value }, save: async () => assert.fail('nothing new to store') } })
    const merging = next.mergeRemote(setOf(await bootstrapOf(carol, 0)))
    await new Promise((r) => setTimeout(r, 20))
    open()
    await merging
    assert.deepEqual(next.effective().admins, [])
    assert.equal(next.founder(), bob.podId)
  })

  it('founderStore: if it cannot be read or written, nothing is granted, and the next call tries again', async () => {
    const store = storeWith()
    const { load, save } = store
    const log = logOf(bob, { founderStore: store })
    const aliceLog = logOf(alice)
    await aliceLog.bootstrapAdmin()

    store.load = async () => { throw new Error('cannot read') }
    await assert.rejects(() => log.mergeRemote(aliceLog.toJSON()), /cannot read/)
    store.load = load
    store.save = async () => { throw new Error('cannot write') }
    await assert.rejects(() => log.mergeRemote(aliceLog.toJSON()), /cannot write/)
    assert.deepEqual(log.effective().admins, [])
    store.save = save
    await log.mergeRemote(aliceLog.toJSON())
    assert.deepEqual(log.effective().admins, [alice.podId])
    assert.equal(store.value, alice.podId)
  })

  it('founderStore: a founder that another log stored meanwhile is followed, and nothing is granted for the other', async () => {
    const store = storeWith()
    store.save = async function (v, { replace }) { if (!this.value || replace) this.value = v; return this.value }
    const log = logOf(bob, { founderStore: store })
    await log.ready()
    store.value = alice.podId
    await log.mergeRemote(setOf(await bootstrapOf(carol, 0)))
    assert.equal(log.founder(), alice.podId)
    assert.deepEqual(log.effective(), { admins: [], grants: {} })
    assert.equal(bob.registry.checkAccess(carol.podId, RESOURCE, 'admin').allowed, false)
    await assert.rejects(() => log.grant(bob.podId, ['read']), (err) => err.message.includes(alice.podId))
  })

  it('founderStore: an explicit `founder` replaces a different stored one, and says so', async () => {
    const store = storeWith(carol.podId)
    const logged = []
    const log = logOf(bob, { founderStore: store, founder: alice.podId, onLog: (event) => logged.push(event) })
    await log.ready()
    assert.equal(store.value, alice.podId)
    assert.deepEqual(logged, ['grant-log:founder-replaced'])
    assert.equal(await log.claimFounder(bob.podId), alice.podId, 'a claim does not')
  })

  it('refuses a founder or founderStore of the wrong kind', () => {
    assert.throws(() => logOf(alice, { founder: '' }), /founder must be a non-empty string/)
    assert.throws(() => logOf(alice, { founder: { podId: 'x' } }), /founder must be a non-empty string/)
    assert.throws(() => logOf(alice, { founderStore: { load() {} } }), /founderStore must provide/)
  })
})

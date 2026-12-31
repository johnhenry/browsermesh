/**
 * cloud-storage.mjs -- Phase H of the mesh-native-services plan
 * ("CloudStorage: S3-like object storage"): the actual developer-facing
 * class from the plan's Context section --
 *
 *   import { CloudStorage as s3 } from '@johnhenry/browsermesh-apps'
 *   const store = new s3({ bucket: 'my-bucket', node: peerNode, network })
 *   await store.put('key', data)
 *
 * This file composes Phases B/D/E/F/G into one ergonomic entry point so a
 * caller never needs to know `GrantLog`, `key-distribution.mjs`,
 * `manifest-sync.mjs`, or `chunk-replication.mjs` exist:
 *
 *   - `CloudStorageBackend` (Phase B) -- the local, durable, encrypted-at-
 *     rest single-peer object store this class talks to over its own
 *     private JSON-command socket (`fs-service-backend.mjs`'s convention,
 *     see that file's module doc comment).
 *   - `createKeyDistributionService()` (Phase E) + `createGrantLogService()`
 *     (Phase D), attached in that exact order with `onGrantChange`/`onReady`
 *     wired between them -- this is `grant-log.mjs`'s own documented
 *     composition order (see that file's "Composition with
 *     createGrantLogService()" section), reused verbatim here rather than
 *     re-derived.
 *   - `createManifestSyncService()` (Phase F) -- cross-peer manifest CRDT
 *     sync, ACL-gated against the GrantLog's replayed state.
 *   - `createChunkReplicationService()` (Phase G) -- eager push-to-replica
 *     and lazy pull/read-repair for the actual ciphertext chunk bytes.
 *
 * All four are attached via `attachService()` (`mesh-service.mjs`, Phase C)
 * with NO `network` required -- none of D/E/F/G declare `createBackend`, so
 * `attachService()` never needs one for them (see `mesh-service.mjs`'s own
 * doc comment: `createBackend` is optional per-descriptor, and
 * `attachService()` only throws for a descriptor that both declares it AND
 * is attached with no network).
 *
 * ---------------------------------------------------------------------------
 * DESIGN DECISIONS / GAPS THE PLAN LEFT OPEN, RESOLVED HERE (read before
 * changing this file's behavior):
 *
 * 1. **`network` is OPTIONAL**, and this is a real simplification versus
 *    Phase B's original framing, not an oversight. Before this class
 *    existed, a caller needed `network.addBackend()` plus a netway
 *    `Backend`-shaped socket protocol just to talk to a bucket at all --
 *    that machinery is still real and still useful (e.g. another local
 *    process, or a debugging tool, connecting via
 *    `network.connect('s3-<bucket>://...')` using the raw JSON-command
 *    protocol), but `CloudStorage` itself never needs it: it opens its OWN
 *    private socket directly against `CloudStorageBackend.connect()`
 *    in-process (see `#sendCommand()`) to implement `put`/`get`/`delete`/
 *    `list`. `network`, when supplied, is used ONLY to additionally
 *    register the backend on it (under `opts.backendScheme`, default
 *    `s3-<bucket>`) for that legacy/advanced raw-socket use case -- most
 *    callers can omit it entirely.
 *
 * 2. **`get()`'s "not found yet" behavior**: a fully decentralized store has
 *    no server to ask "does this key exist" -- a key that was never written
 *    ANYWHERE and a key that was written by another peer but whose manifest
 *    entry has not yet propagated to THIS peer (Phase F's CRDT sync, an
 *    asynchronous background process) are, from this peer's own local
 *    vantage point, briefly indistinguishable. Rather than surface a
 *    separate "pending" state a caller would have to poll (and rather than
 *    hang forever waiting for a sync that might never come, e.g. for a
 *    genuinely nonexistent key), `get()` does a bounded wait
 *    (`manifestWaitMs`, default `DEFAULT_MANIFEST_WAIT_MS` = 3000ms,
 *    overridable per-constructor or per-call) polling the LOCAL manifest
 *    snapshot for the key before giving up. If the key never appears in
 *    time, `get()` throws `CloudStorageNotFoundError` -- the SAME error
 *    class plain absence uses, with `.reason` set to `'not-found'`
 *    (never appeared) or `'deleted'` (found, but tombstoned) for callers
 *    who want to distinguish further. This mirrors real S3's own external
 *    behavior (a 404 either way) while giving ordinary replication lag a
 *    real chance to resolve before concluding "not found" -- documented
 *    here as a deliberate collapsing of two cases into one bounded wait,
 *    not an oversight.
 *    The bucket key is delivered separately from the manifest
 *    (`key-distribution.mjs`), so an entry can be here before the key is.
 *    `get()` gives the key the rest of the same bounded wait, and if it
 *    still has not come throws a plain `Error` with
 *    `code: 'CLOUD_STORAGE_KEY_UNAVAILABLE'`: the object exists, so this is
 *    not a `CloudStorageNotFoundError`. Waiting never creates a key; only a
 *    `put()` or a `grant()` does, and only on the peer that created the
 *    bucket (point 8). A read that fails for any other reason
 *    (a chunk that does not decrypt) is likewise thrown as a plain `Error`
 *    carrying the backend's message.
 *
 * 3. **`becomeAdmin()` also self-grants `read`/`write`/`delete`/`list`**,
 *    not just the `admin` scope `GrantLog.bootstrapAdmin()` itself grants.
 *    This is a real, deliberate gap-fill: `grant-log.mjs` treats "who can
 *    grant/revoke" (the `admin` scope, checked by `#assertCanAdminister()`)
 *    and "who can actually use this resource" (every other scope) as
 *    entirely separate grants by design (see that file's module doc
 *    comment) -- bootstrapping admin authority does NOT implicitly grant
 *    the bootstrapper read/write access to their own bucket. Since a
 *    bucket's creator obviously needs to use the bucket they just created,
 *    `becomeAdmin()` performs both steps. Only call this when this instance
 *    is genuinely creating a brand-new bucket (see `grant-log.mjs`'s "Founder"
 *    section for what happens if two peers create the same bucket id).
 *
 * 4. **`grant()`/`revoke()` also drive manifest visibility and immediate
 *    propagation**, not just the GrantLog mutation the plan's brief names
 *    literally. Two real family-established facts make this necessary:
 *    neither `GrantLog` nor `manifest-sync.mjs`'s `MeshSyncEngine` binding
 *    auto-broadcasts on a local mutation (see `grant-log.test.mjs`'s and
 *    `manifest-sync.test.mjs`'s own established convention of an explicit
 *    `syncWith()`/`watch()` call after every mutation) -- a caller of this
 *    ergonomic class should not need to know that. So `grant()`:
 *      (a) mutates the local `GrantLog` (`grantLogApi.grant()`),
 *      (b) immediately `syncWith(pubKey)`s the FULL current grant log to
 *          the newly-granted peer (so they also learn about every
 *          PRE-EXISTING grant, including this bucket's admin's own
 *          self-grant from step 3 above -- required for the recipient's
 *          OWN registry to ever accept the admin's writes/pushes; see
 *          `manifest-sync.mjs`'s and `chunk-replication.mjs`'s ACL gates,
 *          both of which check the WRITER's grants on the RECEIVING peer's
 *          own registry),
 *      (c) starts watching the peer for future manifest broadcasts
 *          (`manifestSyncApi.watch()`), and
 *      (d) immediately syncs the CURRENT manifest snapshot to them too, so
 *          pre-existing keys are visible immediately rather than only
 *          becoming visible on the NEXT write.
 *    `revoke()` counts here at once, and a peer that loses `read` (by any
 *    admin's revocation) is sent no more of the manifest from then on. Every
 *    peer the bucket knows is then told, and the result names those that have
 *    not confirmed it.
 *    A peer that was granted `write` sends its own `put()`s and `delete()`s
 *    to the bucket's admins that hold `read`, as soon as its grant log names
 *    them, although it has granted nobody anything (`#reportToAdmins()`). To
 *    the other peers it sends nothing: a receiver takes an entry only from
 *    its writer, so they do not have it from the admins either.
 *    The content-access
 *    security boundary is `chunk-replication.mjs`'s own per-request
 *    `checkAccess()` gate on `read`/`write`, independent of whether a
 *    manifest broadcast is still being sent.
 *
 * 5. **`designateReplica(pubKey)`** is simply `grant(pubKey, 'replica')` --
 *    `replica` is not a distinct mechanism in `grant-log.mjs` (see that
 *    file's "Replica designation" section: it is implemented as a sixth
 *    ordinary action-scope, `s3:<bucket>:replica`, granted/revoked exactly
 *    like `read`/`write`/etc.), so this method is a named convenience, not
 *    new plumbing.
 *
 * 6. **`replicationFactor` is advisory only, never automatic peer
 *    selection.** The plan's own "User decisions... not open for
 *    re-litigation" section is explicit: replica peers are admin-designated,
 *    never automatically chosen. There is no "pick N replicas from the
 *    network" mechanism anywhere in Phases D-G for this class to drive, and
 *    inventing one here would contradict that decision. `replicationFactor`
 *    is accepted and exposed (`get replicationFactor()`) purely so calling
 *    code / tooling can compare it against `replicaPeers.length` itself;
 *    this class only logs (via `onLog`) if they don't match, and takes no
 *    other action.
 *
 * 7. **What "node" needs to be**: the plan's sketch shows `node: peerNode`,
 *    a "booted PeerNode". This class only ever touches `node.podId`,
 *    `node.wallet` (duck-typed: `sign()`/`verify()`/`getPublicKeyBytes()`,
 *    required transitively by Phases D/E), `node.registry` (`PeerRegistry`,
 *    for `checkAccess()`), `node.sendTo()`, and `node.onIncomingData()` --
 *    exactly `mesh-service.mjs`'s own `createServiceContext()` needs, and
 *    exactly what every Phase C-G unit test's own minimal duck-typed node
 *    fixture already provides instead of a full, WebRTC-connected
 *    `PeerNode`. A real `PeerNode` (from `createMeshNode()`) satisfies this
 *    surface too; this class does not care which.
 *
 * 8. **Who creates the bucket key**: one peer, the bucket's founder -- the
 *    identity whose `becomeAdmin()` counts (`GrantLog.founder()`, point 9). Every other peer, a second admin included, gets
 *    that key by delivery. If such a peer calls `put()` or `grant()` before
 *    the key has reached it, the call waits for it, up to `manifestWaitMs`,
 *    and then throws the same `CLOUD_STORAGE_KEY_UNAVAILABLE` error as
 *    `get()`, having written or granted nothing. Making a key instead would
 *    leave the bucket with two: the delivered one is refused as different,
 *    and nobody else can read what was written. `CloudStorageBackend` asks
 *    the same question itself (`setKeyCreationGuard()`), so a `put` over its
 *    raw socket is refused too. Calls that wait keep their order: a later
 *    `put()`/`delete()` runs after a `put()` that is waiting, and a later
 *    `grant()`/`revoke()` after a waiting `grant()`.
 *    While a call waits, it asks the admins for the key again every
 *    `KEY_REQUEST_INTERVAL_MS`: the request sent when the grant arrived, or its
 *    answer, may have been lost.
 *    A stored key is never replaced by a delivered one, not even one that
 *    seems unused: another tab may be writing with it, and objects whose
 *    chunks are not held here cannot be tried. So a peer that an earlier
 *    release let make a key of its own keeps it and refuses the bucket's key
 *    (sent when it is granted or restarts; its calls do not wait for a key,
 *    so they do not ask); it joins again with a new `dbName`.
 *    A peer that knows of no founder for the bucket still creates a key on
 *    its first `put()`: that is a bucket of its own, used locally (and the
 *    unauthorized peer below), and that peer is its founder from then on. So
 *    a peer that is to be granted a bucket passes `founder` (point 9), or
 *    does not write to it before `effectiveGrants()` shows the grant.
 *
 * 9. **Who the founder is**: pass `founder`, the podId of the peer that
 *    created the bucket, on every peer. The creator passes its own
 *    (`node.podId`); it hands out the bucket name and `await store.founder()`
 *    together, in the invite, and a joining peer passes both here. Then only
 *    that identity's `becomeAdmin()` counts, whoever connects first. Without
 *    the option the founder is the first one this peer learns of: itself (by
 *    `becomeAdmin()` or by making the bucket key), or the one in the first
 *    grant log a peer sends it. Either way it is stored beside the bucket key
 *    and kept, so a restart does not ask the question again. See
 *    `grant-log.mjs`'s "Founder" section.
 *    The key stored here belongs to the stored founder's bucket. If `founder`
 *    names another peer while a key is stored, that is another bucket of the
 *    same name: nothing is replaced, no grant is followed, and `founder()`,
 *    `becomeAdmin()` and `grant()` reject with
 *    `code: 'CLOUD_STORAGE_FOUNDER_MISMATCH'`. Give it a `dbName` of its own.
 *    Only this peer's own podId replaces the stored founder then (the creator,
 *    back with a new identity).
 *    A key stored by a release that did not keep the founder has none beside
 *    it. Then a founder learned from another peer is not stored, and this peer
 *    uses the key but sends it to nobody (logged as
 *    `cloud-storage:key-withheld`), until it is given `founder` or, on the
 *    peer that created the bucket, `becomeAdmin()` is called.
 *
 * ---------------------------------------------------------------------------
 * KNOWN LIMITATION -- an unauthorized peer's `put()`: replication never
 * fails a `put()` (Phase G's durability contract: the local write is already
 * durable before any replication is attempted), and a peer nobody granted
 * anything knows of no founder unless it was told (point 8), so an unauthorized peer's OWN
 * `CloudStorage` instance for the SAME bucket name always resolves `put()`
 * successfully (`{stored: true, durability: 'local-only',
 * replicatedTo: []}`) against its OWN, disconnected local
 * copy -- there is no central arbiter anywhere in this design that could
 * reject it up front. This is architecturally correct, not a bug: that
 * write is never accepted by any OTHER peer's manifest (`manifest-sync.mjs`'s
 * ACL gate rejects it before merge, the same property `manifest-sync.test.mjs`
 * already proves), so it never becomes visible to any authorized reader --
 * "fails cleanly" here means "never corrupts or leaks into the real,
 * shared bucket", not "the promise rejects". `get()`, by contrast, DOES
 * reject cleanly for an unauthorized peer, via the bounded-wait
 * `CloudStorageNotFoundError` above (their local manifest never receives
 * the real writer's entries in the first place, since nobody's
 * `manifest-sync` service ever `watch()`es an unauthorized peer).
 *
 * ---------------------------------------------------------------------------
 * Observability events (`ctx.emit()`/`on()`/`onEvent()`, Phase 1 of the
 * mesh-KV-and-observability plan -- see `mesh-service.mjs`'s module doc
 * comment for the full convention this follows). `CloudStorage` is NOT a
 * `MeshService` descriptor itself -- it calls `attachService()` internally
 * four times (D/E/F/G above) and each of THOSE handles already exposes its
 * own low-level `ctx.emit()` vocabulary (see each service's own module doc
 * comment), but `CloudStorage` has no `ctx` of its OWN to emit through.
 * Rather than leave this class out of the convention, or force a caller to
 * separately subscribe to all four internal handles just to observe "this
 * bucket had a put", this class builds its own bus via `mesh-service.mjs`'s
 * exported `createEventBus()` (the exact same `{emit, on, onEvent, closeAll}`
 * shape `attachService()`'s handle uses) and exposes `on(event, callback)`/
 * `onEvent(callback)` methods matching that same handle shape, so a caller
 * that already knows how to subscribe to one `attachService()` handle knows
 * how to subscribe to a `CloudStorage` instance too. Its own vocabulary is
 * deliberately HIGHER-LEVEL than the internal services' wire-protocol
 * events -- application-meaningful transitions a dashboard actually wants
 * ("this bucket had a write", not "chunk X was pushed to peer Y"):
 *
 *   - `cloud-storage:put-completed` `{bucket, key, size, durability}`
 *   - `cloud-storage:replicated` `{bucket, key, to}` -- the replica `to` now has all of
 *     an object that was put here, and finds it. Also when `put()` has answered
 *     `'local-only'` before that, and later, when the replica was away (unless `replicaCatchUp` is `false`).
 *   - `cloud-storage:entry-not-kept` `{bucket, from, key}` -- `manifest-sync:entry-not-kept`, see there.
 *   - `cloud-storage:entries-early` `{bucket, pubKey, keys}` -- `manifest-sync:entries-early`, see there.
 *   - `cloud-storage:get-completed` `{bucket, key}`
 *   - `cloud-storage:delete-completed` `{bucket, key}`
 *   - `cloud-storage:admin-bootstrapped` `{bucket}` -- `becomeAdmin()` finished.
 *   - `cloud-storage:grant-issued` `{bucket, pubKey, scopes}` -- `grant()` finished.
 *   - `cloud-storage:revocation-overridden` `{bucket, pubKey, scopes, by}` --
 *     `grant-log:revocation-overridden`, see there; `scopes` as in `revoke()`.
 *   - `cloud-storage:revocation-ignored` `{bucket, pubKey, scopes}` --
 *     `grant-log:revocation-ignored`, the same way.
 *   - `cloud-storage:grant-held-back` `{bucket, pubKey, scopes, by}` --
 *     `grant-log:grant-held-back`, the same way.
 *   - `cloud-storage:admin-not-told` `{bucket, to, neverAnswered}` --
 *     `grant-log:admin-not-told`, see there.
 *
 * `close()` calls the bus's own `closeAll()`, stopping further delivery, the
 * same as `attachService()`'s handle does on `teardown()`.
 *
 * No browser-only imports at module level.
 */

import { toBase64, fromBase64 } from './internal/base64.mjs'
import { attachService, createEventBus } from './mesh-service.mjs'
import { createCloudStorageBackend } from './cloud-storage-backend.mjs'
import { KEY_NOT_AVAILABLE } from './internal/bucket-key-error.mjs'
import { readJsonMessage, DEFAULT_MAX_MESSAGE_BYTES } from './internal/json-message.mjs'
import { createGrantLogService } from './grant-log.mjs'
import { createKeyDistributionService } from './key-distribution.mjs'
import { createManifestSyncService } from './manifest-sync.mjs'
import { createChunkReplicationService } from './chunk-replication.mjs'
import { timerMs } from './internal/timer-ms.mjs'

/** Default bound (ms) `get()` waits for a key's manifest entry to appear locally before giving up -- see module doc comment, point 2. */
const DEFAULT_MANIFEST_WAIT_MS = 3000

/** How often `get()`'s bounded wait re-polls the local manifest snapshot. */
const MANIFEST_POLL_INTERVAL_MS = 25

/** How often a call that waits for the bucket key asks the admins for it again. */
const KEY_REQUEST_INTERVAL_MS = 500

/** Bare action-scopes `becomeAdmin()` self-grants beyond the `admin` scope `GrantLog.bootstrapAdmin()` itself grants -- see module doc comment, point 3. */
const SELF_GRANT_ACTIONS = ['read', 'write', 'delete', 'list']

/** @param {string} bucket @returns {string} The scope-grammar resource string GrantLog/PeerRegistry/manifest-sync/chunk-replication all expect. */
function resourceFor(bucket) {
  return `s3:${bucket}`
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/**
 * @param {string} bucket @param {string} stored @param {string} given
 * @returns {Error & {code: string}} See module doc comment, point 9.
 */
function founderMismatch(bucket, stored, given) {
  const err = new Error(
    `CloudStorage: the key stored here for '${bucket}' is for the bucket of founder '${stored}', not of '${given}': ` +
    'open the other bucket with a `dbName` of its own')
  return Object.assign(err, { code: 'CLOUD_STORAGE_FOUNDER_MISMATCH' })
}

/**
 * Thrown by `get()` when a key is not found locally after the bounded
 * manifest wait (see module doc comment, point 2). `.reason` is
 * `'not-found'` (the key never appeared) or `'deleted'` (it appeared, but
 * tombstoned).
 */
export class CloudStorageNotFoundError extends Error {
  /**
   * @param {string} key
   * @param {object} [opts]
   * @param {'not-found'|'deleted'} [opts.reason='not-found']
   */
  constructor(key, { reason = 'not-found' } = {}) {
    super(
      reason === 'deleted'
        ? `CloudStorage: key '${key}' was deleted`
        : `CloudStorage: key '${key}' not found (it may simply not exist, or its manifest entry has not synced to this peer yet)`,
    )
    this.name = 'CloudStorageNotFoundError'
    this.key = key
    this.reason = reason
  }
}

// ---------------------------------------------------------------------------
// Bytes helpers
// ---------------------------------------------------------------------------

/**
 * Normalize `put()`'s `data` argument (a `Uint8Array`, `ArrayBuffer`, or
 * `string`) into bytes.
 * @param {Uint8Array|ArrayBuffer|string} data
 * @returns {Uint8Array}
 */
function toUint8Array(data) {
  if (data instanceof Uint8Array) return data
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (typeof data === 'string') return new TextEncoder().encode(data)
  throw new TypeError('CloudStorage.put: data must be a Uint8Array, ArrayBuffer, or string')
}

/**
 * Run calls in the order they were made although some must wait first.
 * `call(fn, true)` runs `fn` at once when nothing is waiting; otherwise, and
 * always with `false`, `fn` starts after every earlier queued call settled.
 * @returns {<T>(fn: () => Promise<T>, ready: boolean) => Promise<T>}
 */
function createCallOrder() {
  let waiting = 0
  let tail = Promise.resolve()
  return (fn, ready) => {
    if (ready && waiting === 0) return fn()
    waiting += 1
    const result = tail.then(fn)
    const done = () => { waiting -= 1 }
    tail = result.then(done, done)
    return result
  }
}

// ---------------------------------------------------------------------------
// CloudStorage
// ---------------------------------------------------------------------------

/**
 * The ergonomic, S3-like object storage class. See this file's module doc
 * comment for the full design writeup.
 */
export class CloudStorage {
  /** @type {string} */
  #bucket

  /** @type {string} */
  #resource

  /** @type {object} Duck-typed `{podId, wallet, registry, sendTo, onIncomingData}` -- see module doc comment, point 7. */
  #node

  /** @type {import('@johnhenry/browsermesh-netway').VirtualNetwork|null} */
  #network

  /** @type {import('./cloud-storage-backend.mjs').CloudStorageBackend} */
  #backend

  /** @type {import('@johnhenry/browsermesh-netway').StreamSocket|null} lazily-opened private local socket to `#backend` */
  #socket = null

  /** @type {Promise<void>} tail of the local-socket command queue -- see #sendCommand() */
  #socketQueue = Promise.resolve()

  /** @type {boolean} The bucket key is known to be held here. It is never dropped again. */
  #keyHeld = false

  /** @type {boolean} close() was called: nothing is delivered any more, so a wait for the key ends. */
  #closed = false

  /** @type {Promise<Uint8Array|null>|null} The key lookup in flight, shared by every call that waits. */
  #keyLookup = null

  /** ms epoch before which a waiting call does not ask for the key again. */
  #nextKeyRequest = 0

  /** Number of `put()` calls that are waiting for the key to be delivered. */
  #putsWaiting = 0

  /** @type {Set<Function>} Called once, when a `put()` starts to wait -- see `list()`. */
  #onPutWaits = new Set()

  /** Keeps `put()`/`delete()` in call order while a `put()` waits for the key. */
  #writeOrder = createCallOrder()

  /** The peers that are sent the list, and why: a `grant()` from here, or `#reportToAdmins()`. @type {Map<string, 'granted'|'admin'>} */
  #listTo = new Map()
  /** Keeps `grant()`/`revoke()` in call order while a `grant()` waits for the key. */
  #grantOrder = createCallOrder()

  /** @type {{resource: string, grant: Function, revoke: Function, bootstrapAdmin: Function, syncWith: Function, revocationsConfirmed: Function, effective: Function, founder: Function, claimFounder: Function, ready: Function, toJSON: Function}} set synchronously during construction */
  #grantLogApi

  /** @type {{resource: string, handleGrantChange: Function, requestKey: Function, localEncryptionPublicKey: Function}} */
  #keyDistApi

  /** @type {{bucketId: string, docId: string, watch: Function, unwatch: Function, syncWith: Function}} */
  #manifestSyncApi

  /** @type {{bucketId: string, resource: string, fetchChunk: Function, syncMissingChunks: Function, listReplicaPeers: Function}} */
  #chunkReplicationApi

  /** @type {Array<{name: string, backendScheme: string|null, api: object|undefined, teardown: () => Promise<void>}>} */
  #handles = []

  /** @type {string[]} */
  #replicaPeers

  /** @type {number} */
  #replicationFactor

  /** @type {number} */
  #manifestWaitMs

  /** @type {Function} */
  #onLog

  /** @type {import('./mesh-service.mjs').EventBus} This class's OWN higher-level event bus -- see module doc comment's "Observability events" section. Not the same bus as any of the four internally-attached services' own `ctx.emit()`. */
  #events = createEventBus()

  /**
   * @param {object} opts
   * @param {string} opts.bucket - Bucket name. The ACL/sync resource used
   *   throughout is `s3:<bucket>`.
   * @param {object} opts.node - A booted `PeerNode` (or any object providing
   *   the same minimal surface -- see module doc comment, point 7).
   * @param {import('@johnhenry/browsermesh-netway').VirtualNetwork} [opts.network] -
   *   Optional -- see module doc comment, point 1. Only used to additionally
   *   register the internal `CloudStorageBackend` on it for raw JSON-command
   *   socket access.
   * @param {string} [opts.backendScheme] - Scheme `#backend` is registered
   *   under on `network`, if supplied. Defaults to `s3-<bucket>`.
   * @param {string[]} [opts.replicaPeers] - PubKeys to designate as replicas
   *   immediately when `becomeAdmin()` is called (see module doc comment,
   *   point 3). Ignored if `becomeAdmin()` is never called.
   * @param {number} [opts.replicationFactor] - Advisory only -- see module
   *   doc comment, point 6.
   * @param {boolean} [opts.replicaCatchUp=true] - Send a designated replica later the data of objects put here that it missed, for
   *   example because it was away. `false`: only `put()` sends it data.
   * @param {number} [opts.manifestWaitMs] - Default bound for `get()`'s
   *   "wait for the manifest to sync" behavior (see module doc comment,
   *   point 2). Defaults to `DEFAULT_MANIFEST_WAIT_MS`.
   * @param {Function} [opts.onLog]
   * @param {string} [opts.dbName] - Passed through to `CloudStorageBackend`
   *   (its IndexedDB database name prefix). Defaults to `cloud-storage-<bucket>`.
   * @param {import('@johnhenry/browsermesh-sync').IndexedDBChunkStore} [opts.chunkStore]
   * @param {import('@johnhenry/browsermesh-sync').IndexedDBSyncStorage} [opts.manifestStorage]
   * @param {import('@johnhenry/browsermesh-sync').IndexedDBSyncStorage} [opts.keyStorage]
   * @param {string} [opts.founder] - podId of the peer that created the
   *   bucket (the creator passes its own). Recommended on every peer -- see
   *   module doc comment, point 9.
   */
  constructor({
    bucket,
    node,
    network,
    backendScheme,
    replicaPeers = [],
    replicationFactor,
    replicaCatchUp = true,
    manifestWaitMs = DEFAULT_MANIFEST_WAIT_MS,
    onLog,
    dbName,
    chunkStore,
    manifestStorage,
    keyStorage,
    founder,
  } = {}) {
    if (!bucket || typeof bucket !== 'string') {
      throw new Error('CloudStorage: bucket is required and must be a non-empty string')
    }
    if (!node || typeof node !== 'object') {
      throw new Error('CloudStorage: node is required (a booted PeerNode, or an equivalent duck-typed object)')
    }
    if (!node.podId || typeof node.podId !== 'string') {
      throw new Error('CloudStorage: node.podId is required')
    }
    if (!node.wallet || typeof node.wallet.sign !== 'function') {
      throw new Error('CloudStorage: node.wallet is required (needed by the GrantLog/key-distribution services)')
    }
    if (!node.registry || typeof node.registry.checkAccess !== 'function') {
      throw new Error('CloudStorage: node.registry is required (needed by manifest-sync/chunk-replication for ACL checks)')
    }

    this.#bucket = bucket
    this.#resource = resourceFor(bucket)
    this.#node = node
    this.#network = network || null
    this.#replicaPeers = Array.isArray(replicaPeers) ? [...replicaPeers] : []
    this.#replicationFactor = typeof replicationFactor === 'number' ? replicationFactor : this.#replicaPeers.length
    this.#manifestWaitMs = manifestWaitMs
    this.#onLog = onLog || (() => {})

    if (this.#replicationFactor > this.#replicaPeers.length) {
      this.#onLog('cloud-storage:replication-factor-not-met', {
        bucket, replicationFactor: this.#replicationFactor, replicaPeersProvided: this.#replicaPeers.length,
      })
    }

    this.#backend = createCloudStorageBackend({
      bucket,
      dbName,
      chunkStore,
      manifestStorage,
      keyStorage,
      nodeId: node.podId,
      onLog: this.#onLog,
    })

    if (this.#network) {
      this.#network.addBackend(backendScheme || `s3-${bucket}`, this.#backend)
    }

    // -- Compose D/E/F/G. Order matters for D+E -- see grant-log.mjs's own
    // "Composition with createGrantLogService()" doc-comment section, and
    // key-distribution.test.mjs's `attachBucketServices()` fixture, which
    // this mirrors exactly.
    let grantLogApi
    const keyDistHandle = attachService(node, network, createKeyDistributionService({
      resource: this.#resource,
      getEffective: () => grantLogApi.effective(),
      // Only for the founder that is stored beside the key, read now: it may
      // be missing (point 9), or a second tab may have stored another one.
      getLocalKey: async () => {
        const key = await this.#backend.peekKeyRaw()
        if (!key || (await this.#backend.loadFounder()) === grantLogApi.founder()) return key
        this.#onLog('cloud-storage:key-withheld', { bucket, reason: 'the founder of this bucket is not confirmed: pass `founder`' })
        return null
      },
      setReceivedKey: async (bytes) => {
        const stored = await this.#backend.loadFounder()
        if (stored && stored !== grantLogApi.founder()) throw founderMismatch(bucket, stored, grantLogApi.founder())
        await this.#backend.importKeyRaw(bytes)
      },
      onLog: this.#onLog,
    }))
    const grantLogHandle = attachService(node, network, createGrantLogService({
      resource: this.#resource,
      founder,
      founderStore: {
        load: () => this.#backend.loadFounder(),
        save: async (podId, { replace }) => {
          if (podId !== node.podId) {
            // Learned from another peer, for a key that was here before (point 9).
            if (!replace && await this.#backend.holdsKeyWithoutFounder()) return null
            // The key stored here is for another founder's bucket.
            const stored = replace ? await this.#backend.loadFounder() : null
            if (stored && stored !== podId && await this.#backend.peekKeyRaw()) throw founderMismatch(bucket, stored, podId)
          }
          return this.#backend.saveFounder(podId, { replace })
        },
      },
      onGrantChange: (change) => {
        // Stop sending it the list, also if another admin took it away. It may keep `read` and lose something else.
        if (change.removed.length > 0 && !change.after.has(`${this.#resource}:read`)) {
          this.#manifestSyncApi?.unwatch(change.pubKey)
          this.#listTo.delete(change.pubKey)
        }
        if (change.overridden.length > 0) {
          this.#events.emit('cloud-storage:revocation-overridden', {
            bucket,
            pubKey: change.pubKey,
            scopes: change.overridden.map(({ scope }) => scope.slice(this.#resource.length + 1)),
            by: [...new Set(change.overridden.map(({ by }) => by))],
          })
        }
        if (change.ignored.length > 0) {
          this.#events.emit('cloud-storage:revocation-ignored', {
            bucket, pubKey: change.pubKey, scopes: change.ignored.map((scope) => scope.slice(this.#resource.length + 1)),
          })
        }
        keyDistHandle.api.handleGrantChange(change)
        // `effective()` is the old state until all changes of a replay are through.
        queueMicrotask(() => this.#reportToAdmins())
      },
      onReady: (api) => { grantLogApi = api },
      onLog: this.#onLog,
    }))
    grantLogHandle.on('grant-log:grant-held-back', ({ pubKey, scopes, by }) => this.#events.emit('cloud-storage:grant-held-back', {
      bucket, pubKey, scopes: scopes.map((scope) => scope.slice(this.#resource.length + 1)), by,
    }))
    grantLogHandle.on('grant-log:admin-not-told', ({ to, neverAnswered }) => this.#events.emit('cloud-storage:admin-not-told', { bucket, to, neverAnswered }))
    // `onReady` above runs synchronously inside `attach()` (see
    // grant-log.mjs's own doc comment on why it must), so `grantLogApi` is
    // already assigned by the time `attachService()` returns.
    this.#grantLogApi = grantLogApi
    // Whoever makes the key is the founder: with none known yet, this peer is.
    this.#backend.setKeyCreationGuard(async () => (await grantLogApi.claimFounder(node.podId)) === node.podId)
    this.#keyDistApi = keyDistHandle.api

    const manifestSyncHandle = attachService(node, network, createManifestSyncService({
      bucketId: bucket,
      cloudStorageBackend: this.#backend,
      grantsPending: grantLogApi.pending,
      revocations: grantLogApi.revocationsOf('write'),
      onLog: this.#onLog,
    }))
    this.#manifestSyncApi = manifestSyncHandle.api

    const chunkReplicationHandle = attachService(node, network, createChunkReplicationService({
      bucketId: bucket,
      cloudStorageBackend: this.#backend,
      entryStored: manifestSyncHandle.api.stored,
      catchUp: replicaCatchUp !== false,
      grantsPending: grantLogApi.pending,
      onLog: this.#onLog,
    }))
    this.#chunkReplicationApi = chunkReplicationHandle.api
    manifestSyncHandle.on('manifest-sync:entry-not-kept', ({ from, key }) => this.#events.emit('cloud-storage:entry-not-kept', { bucket, from, key }))
    // A replica was designated, or its store was opened anew.
    manifestSyncHandle.on('manifest-sync:entries-early', ({ pubKey, keys }) => this.#events.emit('cloud-storage:entries-early', { bucket, pubKey, keys }))
    manifestSyncHandle.on('manifest-sync:watching', ({ pubKey }) => chunkReplicationHandle.api.catchUp(pubKey))
    manifestSyncHandle.on('manifest-sync:peer-restarted', ({ pubKey }) => chunkReplicationHandle.api.catchUp(pubKey, { restarted: true }))
    manifestSyncHandle.on('manifest-sync:peer-confirms', ({ pubKey }) => chunkReplicationHandle.api.catchUp(pubKey, { onlyUnfinished: true }))
    chunkReplicationHandle.on('chunk-replication:object-replicated', ({ key, to }) => {
      this.#events.emit('cloud-storage:replicated', { bucket, key, to })
    })

    // A peer asks for the bucket key once its own copy of the grant log has
    // replayed the grant that admits it, and the key is sent in answer. So
    // "key sent to P" is the one signal this side gets that P's registry
    // now knows the grants, which is what P's manifest-sync gate checks
    // before it accepts an entry. A manifest sent before that point was
    // dropped there (see `grant()`'s KNOWN RACE note: its timed resends
    // cover a short delay, this covers any delay). Send it again now; the
    // merge is idempotent.
    keyDistHandle.on('key-distribution:key-sent', ({ to }) => {
      manifestSyncHandle.api.syncWith(to).catch((err) => {
        this.#onLog('cloud-storage:manifest-resend-failed', { bucket, to, error: err?.message || String(err) })
      })
    })

    this.#handles = [keyDistHandle, grantLogHandle, manifestSyncHandle, chunkReplicationHandle]
  }

  /** The bucket name this instance serves. */
  get bucket() { return this.#bucket }

  /** The scope-grammar resource string (`s3:<bucket>`) this instance's ACL/sync services check against. */
  get resource() { return this.#resource }

  /** Advisory only -- see module doc comment, point 6. */
  get replicationFactor() { return this.#replicationFactor }

  /**
   * Subscribe to exactly one of this instance's own higher-level events
   * (`cloud-storage:*` -- see module doc comment's "Observability events"
   * section). Matches `attachService()`'s returned handle's `on()` shape.
   * @param {string} event
   * @param {(data: object) => void} callback
   * @returns {() => void} Unsubscribe function.
   */
  on(event, callback) {
    return this.#events.on(event, callback)
  }

  /**
   * Subscribe to every event this instance emits, regardless of name.
   * Matches `attachService()`'s returned handle's `onEvent()` shape.
   * @param {(event: string, data: object) => void} callback
   * @returns {() => void} Unsubscribe function.
   */
  onEvent(callback) {
    return this.#events.onEvent(callback)
  }

  // -----------------------------------------------------------------------
  // Local command socket (put/get/delete/list all flow through here)
  // -----------------------------------------------------------------------

  /** @returns {Promise<import('@johnhenry/browsermesh-netway').StreamSocket>} */
  async #ensureSocket() {
    if (!this.#socket) {
      this.#socket = await this.#backend.connect()
    }
    return this.#socket
  }

  /**
   * Send one JSON command to `#backend` over its private local socket and
   * return its one JSON response. The wire protocol (`fs-service-backend.mjs`'s
   * convention, reused by `CloudStorageBackend`) has no request-id
   * correlation -- it is strictly one command in flight at a time -- so
   * concurrent callers of this class share one FIFO queue rather than
   * risking interleaved writes/misattributed reads on the same socket.
   * @param {object} cmd
   * @returns {Promise<object>}
   */
  #sendCommand(cmd) {
    const run = async () => {
      const message = new TextEncoder().encode(JSON.stringify(cmd))
      if (message.length > DEFAULT_MAX_MESSAGE_BYTES) {
        // The backend would answer with an error and close the socket.
        throw Object.assign(new Error(`CloudStorage.${cmd.op}: the key is too large (${message.length} bytes as JSON, and at most ${DEFAULT_MAX_MESSAGE_BYTES})`),
          { code: 'CLOUD_STORAGE_TOO_LARGE' })
      }
      const socket = await this.#ensureSocket()
      try {
        await socket.write(message)
        const msg = await readJsonMessage(socket)
        if (msg.eof) {
          throw new Error('CloudStorage: local backend socket closed unexpectedly')
        }
        if (msg.error) throw msg.error
        return msg.value
      } catch (err) {
        // This socket is closed, or in the middle of an answer that was too large: the next command takes a new one.
        this.#socket = null
        Promise.resolve(socket.close()).catch(() => {})
        throw err
      }
    }

    const result = this.#socketQueue.then(run, run)
    // Keep the queue itself always-resolved regardless of a given command's
    // outcome -- only `result` (returned below) carries the real
    // success/failure for THIS call.
    this.#socketQueue = result.then(() => {}, () => {})
    return result
  }

  // -----------------------------------------------------------------------
  // Bucket key
  // -----------------------------------------------------------------------

  /**
   * Whether, as far as is known now, this peer may create the bucket's key --
   * see module doc comment, point 8. The backend's guard decides.
   * @returns {boolean}
   */
  #mayCreateKey() {
    const founder = this.#grantLogApi.founder()
    return founder === null || founder === this.#node.podId
  }

  /**
   * Send this peer's own changes to the admins that may read the list, as
   * long as it holds `write`: a receiver accepts entries only from a writer.
   * `grant()` covers the peers that were granted from here; a granted peer
   * has granted nobody, so without this its changes reach no one.
   */
  #reportToAdmins() {
    if (this.#closed || !this.#manifestSyncApi) return
    const self = this.#node.podId
    const { admins, grants } = this.#grantLogApi.effective()
    const may = (pubKey, action) => grants[pubKey]?.includes(`${this.#resource}:${action}`) ?? false
    const wanted = new Set(may(self, 'write') ? admins.filter((pubKey) => pubKey !== self && may(pubKey, 'read')) : [])
    for (const [pubKey, why] of this.#listTo) {
      if (why === 'granted' || wanted.has(pubKey)) continue
      this.#listTo.delete(pubKey)
      this.#manifestSyncApi.unwatch(pubKey)
    }
    for (const pubKey of wanted) {
      if (this.#listTo.has(pubKey)) continue
      this.#listTo.set(pubKey, 'admin')
      this.#manifestSyncApi.watch(pubKey)
      this.#manifestSyncApi.syncWith(pubKey).catch((err) => { // it is tried again
        this.#onLog('cloud-storage:manifest-resend-failed', { bucket: this.#bucket, to: pubKey, error: err?.message || String(err) })
      })
    }
  }

  /**
   * Wait for the bucket key to be held here.
   * @param {string} op - For the error message.
   * @param {number} deadline - ms epoch
   * @param {object} [opts]
   * @param {boolean} [opts.orCreatable=false] - Also return if this peer may create the key itself.
   * @returns {Promise<void>}
   * @throws {Error} `code: 'CLOUD_STORAGE_KEY_UNAVAILABLE'` at the deadline.
   */
  async #awaitBucketKey(op, deadline, { orCreatable = false } = {}) {
    let counted = false
    try {
      while (!this.#keyHeld && !(orCreatable && this.#mayCreateKey())) {
        this.#keyLookup ??= this.#backend.peekKeyRaw().finally(() => { this.#keyLookup = null })
        if (await this.#keyLookup) {
          this.#keyHeld = true
          return
        }
        // Written so that a deadline that is not a number ends the wait too.
        if (this.#closed || !(Date.now() < deadline)) {
          const err = new Error(this.#closed
            ? `CloudStorage.${op}: closed before the key for bucket '${this.#bucket}' was delivered to this peer`
            : `CloudStorage.${op}: the key for bucket '${this.#bucket}' has not been delivered to this peer yet`)
          err.code = 'CLOUD_STORAGE_KEY_UNAVAILABLE'
          throw err
        }
        // The request sent when the grant arrived, or its answer, may be lost.
        if (Date.now() >= this.#nextKeyRequest) {
          this.#nextKeyRequest = Date.now() + KEY_REQUEST_INTERVAL_MS
          this.#keyDistApi.requestKey().catch((err) => {
            this.#onLog('cloud-storage:key-request-failed', { bucket: this.#bucket, error: err?.message || String(err) })
          })
        }
        if (op === 'put' && !counted) {
          counted = true
          this.#putsWaiting += 1
          for (const cb of this.#onPutWaits) cb()
          this.#onPutWaits.clear()
        }
        await new Promise((r) => setTimeout(r, MANIFEST_POLL_INTERVAL_MS))
      }
    } finally {
      if (counted) this.#putsWaiting -= 1
    }
  }

  // -----------------------------------------------------------------------
  // Object operations
  // -----------------------------------------------------------------------

  /**
   * Write `data` under `key`. The local write is always durable by the time
   * this resolves (Phase G's durability contract) -- `durability`/
   * `replicatedTo` report whether it was ALSO pushed to connected,
   * admin-designated replica peers in time, never whether the local write
   * itself succeeded. A replica counts once it has the data and the object in
   * its list. If that happens after `put()` has answered, the event
   * `cloud-storage:replicated` says so.
   *
   * On a peer that did not create the bucket and has not been sent its key
   * yet, this waits for the key first and stores nothing if it does not come
   * (see module doc comment, point 8).
   *
   * @param {string} key
   * @param {Uint8Array|ArrayBuffer|string} data
   * @param {object} [opts]
   * @param {string} [opts.contentType]
   * @param {object} [opts.metadata]
   * @param {number} [opts.manifestWaitMs] - Overrides the constructor default for this call only.
   * @returns {Promise<{stored: true, key: string, size: number, durability: 'local-only'|'replicated', replicatedTo: string[], reason?: string}>}
   *   `reason`: why no replica is known to have it, as a text for people.
   * @throws {Error} `code: 'CLOUD_STORAGE_KEY_UNAVAILABLE'` if the bucket key was not delivered in time.
   * @throws {Error} `code: 'CLOUD_STORAGE_TOO_LARGE'` if the object is too large (12 MiB, less its key, content type and metadata);
   *   nothing is stored.
   */
  async put(key, data, opts = {}) {
    if (!key || typeof key !== 'string') {
      throw new Error('CloudStorage.put: key is required and must be a non-empty string')
    }
    const bytes = toUint8Array(data)
    const cmd = { op: 'put', key, data: '', contentType: opts.contentType ?? null, metadata: opts.metadata ?? {} }
    // The object goes to the backend, and comes back, as base64 in one message.
    const rest = new TextEncoder().encode(JSON.stringify(cmd)).length
    if (rest > DEFAULT_MAX_MESSAGE_BYTES) {
      throw Object.assign(new Error(
        `CloudStorage.put: the key, content type and metadata of '${key.slice(0, 100)}' take ${rest} bytes as JSON, and ` +
        `can take at most ${DEFAULT_MAX_MESSAGE_BYTES}`), { code: 'CLOUD_STORAGE_TOO_LARGE' })
    }
    const maxBytes = Math.max(0, Math.floor((DEFAULT_MAX_MESSAGE_BYTES - rest) / 4) * 3)
    if (bytes.length > maxBytes) {
      throw Object.assign(new Error(
        `CloudStorage.put: '${key.slice(0, 100)}' is ${bytes.length} bytes, and one object can be at most ${maxBytes} bytes ` +
        '(12 MiB, less its key, content type and metadata): store it in parts, under a key each'),
      { code: 'CLOUD_STORAGE_TOO_LARGE' })
    }
    cmd.data = toBase64(bytes)
    const deadline = Date.now() + Number(opts.manifestWaitMs ?? this.#manifestWaitMs)
    // Each put() waits for the key from the moment it is called, not from its
    // turn: one queued behind a longer wait still ends at its own deadline.
    const keyWait = this.#keyHeld ? null : this.#awaitBucketKey('put', deadline, { orCreatable: true })
    const write = async () => {
      if (keyWait) await keyWait
      while (true) {
        if (!this.#keyHeld) await this.#awaitBucketKey('put', deadline, { orCreatable: true })
        const answer = await this.#sendCommand(cmd)
        if (!answer.error) this.#keyHeld = true
        // The backend asks again who may create the key: the grant that shows
        // another peer created this bucket can land after the check above.
        if (answer.error !== KEY_NOT_AVAILABLE) return answer
      }
    }
    const turn = this.#writeOrder(write, this.#keyHeld)
    if (keyWait) {
      turn.catch(() => {}) // if the wait fails, it is reported from here instead
      await keyWait
    }
    const res = await turn
    if (res.error) throw new Error(`CloudStorage.put: ${res.error}`)
    const durability = res.durability === 'replicated' ? 'replicated' : 'local-only'
    this.#events.emit('cloud-storage:put-completed', { bucket: this.#bucket, key: res.key, size: res.size, durability })
    return {
      stored: true,
      key: res.key,
      size: res.size,
      durability,
      replicatedTo: Array.isArray(res.replicatedTo) ? res.replicatedTo : [],
      ...(durability === 'local-only' && res.reason ? { reason: res.reason } : {}),
    }
  }

  /**
   * Wait (up to `waitMs`) for `key`'s manifest entry to be present, per the
   * module doc comment's point 2 ("the manifest entry itself isn't here
   * yet"). Shared by `getObject()` and `stat()` so both honor the same
   * manifest-sync-wait/tombstone contract as each other.
   *
   * @param {string} key
   * @param {number} waitMs
   * @param {number} [deadline] - ms epoch; defaults to `waitMs` from now.
   * @returns {Promise<object>} the manifest registration entry
   * @throws {CloudStorageNotFoundError}
   */
  async #awaitManifestEntry(key, waitMs, deadline = Date.now() + waitMs) {

    let reg = null
    while (true) {
      const snapshot = await this.#backend.getManifestSnapshot()
      reg = snapshot?.entries?.[key] || null
      if (reg) break
      if (Date.now() >= deadline) break
      await new Promise((r) => setTimeout(r, MANIFEST_POLL_INTERVAL_MS))
    }

    if (!reg) {
      throw new CloudStorageNotFoundError(key, { reason: 'not-found' })
    }
    if (reg.tombstone) {
      throw new CloudStorageNotFoundError(key, { reason: 'deleted' })
    }
    return reg
  }

  /**
   * Read `key`'s content plus the `contentType`/`metadata` it was `put()`
   * with. The backend's `get` op already returns these fields
   * (`cloud-storage-backend.mjs`'s `#opGet()`) -- `get()` below is a thin
   * wrapper around this that returns only `data`, for callers that don't
   * need the rest. Falls back to a remote peer request (Phase G's lazy
   * pull/read-repair) for any chunk not already held locally.
   *
   * @param {string} key
   * @param {object} [opts]
   * @param {number} [opts.manifestWaitMs] - Overrides the constructor default for this call only.
   * @returns {Promise<{data: Uint8Array, contentType: (string|undefined), metadata: (object|undefined)}>}
   * @throws {CloudStorageNotFoundError}
   */
  async getObject(key, opts = {}) {
    if (!key || typeof key !== 'string') {
      throw new Error('CloudStorage.getObject: key is required and must be a non-empty string')
    }
    const waitMs = opts.manifestWaitMs ?? this.#manifestWaitMs
    const deadline = Date.now() + waitMs
    const reg = await this.#awaitManifestEntry(key, waitMs, deadline)

    // Ensure every chunk this entry references is present locally BEFORE
    // asking the backend to decrypt+assemble it -- the backend itself has
    // no notion of "go fetch it from the mesh", only "read what I already
    // have" (see cloud-storage-backend.mjs's #fetchAndDecrypt()).
    const seen = {} // who delivered, and who did not
    for (const { cid } of reg.value?.chunks || []) {
      const has = await this.#backend.hasChunkRaw(cid)
      if (!has) {
        await this.#chunkReplicationApi.fetchChunk(cid, seen) // throws a plain Error if unreachable -- propagated as-is, not wrapped
      }
    }

    // The manifest entry and the bucket key arrive independently (manifest
    // sync and key delivery are separate services), so the entry can be here
    // first. Give the key the rest of the same bounded wait. The key is
    // absent, not the object: this is not a `CloudStorageNotFoundError`.
    await this.#awaitBucketKey('get', deadline)

    const res = await this.#sendCommand({ op: 'get', key })
    if (res.error === 'not found') {
      // The manifest raced a concurrent delete between the check above and
      // now -- surface it via the same not-found contract.
      throw new CloudStorageNotFoundError(key, { reason: 'deleted' })
    }
    // Anything else (a chunk that failed to decrypt, a missing chunk) is a
    // failed read of a key that exists, and is reported as what it is.
    if (res.error) throw new Error(`CloudStorage.get: ${res.error}`)
    this.#events.emit('cloud-storage:get-completed', { bucket: this.#bucket, key })
    return { data: fromBase64(res.data), contentType: res.contentType, metadata: res.metadata }
  }

  /**
   * Read `key`'s content. See `getObject()` for the `contentType`/`metadata`-
   * preserving variant this delegates to.
   *
   * @param {string} key
   * @param {object} [opts]
   * @param {number} [opts.manifestWaitMs] - Overrides the constructor default for this call only.
   * @returns {Promise<Uint8Array>}
   * @throws {CloudStorageNotFoundError}
   */
  async get(key, opts = {}) {
    const { data } = await this.getObject(key, opts)
    return data
  }

  /**
   * Return `key`'s metadata (`size`, `contentType`, `metadata`, `updatedAt`,
   * `version`) without reading or decrypting its content. Thin wrapper
   * around the backend's existing `head` op (`cloud-storage-backend.mjs`'s
   * `#opHead()`), which was already implemented but never called from this
   * class.
   *
   * @param {string} key
   * @param {object} [opts]
   * @param {number} [opts.manifestWaitMs] - Overrides the constructor default for this call only.
   * @returns {Promise<{size: number, contentType: (string|undefined), metadata: (object|undefined), updatedAt: number, version: number}>}
   * @throws {CloudStorageNotFoundError}
   */
  async stat(key, opts = {}) {
    if (!key || typeof key !== 'string') {
      throw new Error('CloudStorage.stat: key is required and must be a non-empty string')
    }
    const waitMs = opts.manifestWaitMs ?? this.#manifestWaitMs
    await this.#awaitManifestEntry(key, waitMs)

    const res = await this.#sendCommand({ op: 'head', key })
    if (res.error) {
      throw new CloudStorageNotFoundError(key, { reason: 'deleted' })
    }
    return { size: res.size, contentType: res.contentType, metadata: res.metadata, updatedAt: res.updatedAt, version: res.version }
  }

  /**
   * Delete `key` (a tombstone, per `CloudStorageBackend`'s manifest --
   * never a chunk-store removal; see that file's own doc comment).
   * @param {string} key
   * @returns {Promise<{deleted: true}>}
   */
  async delete(key) {
    if (!key || typeof key !== 'string') {
      throw new Error('CloudStorage.delete: key is required and must be a non-empty string')
    }
    const res = await this.#writeOrder(() => this.#sendCommand({ op: 'delete', key }), true)
    if (res.error) throw new Error(`CloudStorage.delete: ${res.error}`)
    this.#events.emit('cloud-storage:delete-completed', { bucket: this.#bucket, key })
    return { deleted: true }
  }

  /**
   * List keys, optionally filtered by `prefix`. Reflects this peer's own
   * local manifest state at call time -- eventually consistent with other
   * peers, exactly like real S3 listing, with no special wait (unlike
   * `get()`; see module doc comment, point 2 -- listing has no single key
   * whose absence is ambiguous the way `get()` does). It includes the
   * `put()`s and `delete()`s this instance was asked for before it, awaited or
   * not, but does not wait with a `put()` that waits for the bucket key.
   * @param {string} [prefix='']
   * @returns {Promise<Array<{key: string, size: number, updatedAt: number}>>}
   */
  async list(prefix = '') {
    const res = await new Promise((resolve, reject) => {
      let sent = null
      const send = () => {
        this.#onPutWaits.delete(send)
        sent ??= this.#sendCommand({ op: 'list', prefix })
        sent.then(resolve, reject)
        return sent
      }
      this.#writeOrder(send, true).catch(() => {})
      if (this.#putsWaiting > 0) send()
      else if (!sent) this.#onPutWaits.add(send)
    })
    if (res.error) throw new Error(`CloudStorage.list: ${res.error}`)
    return res.keys
  }

  // -----------------------------------------------------------------------
  // Bucket admin
  // -----------------------------------------------------------------------

  /**
   * Bootstrap this identity as the bucket's admin, and self-grant
   * `read`/`write`/`delete`/`list` (see module doc comment, point 3). Only
   * call this when THIS instance is genuinely creating a brand-new bucket.
   * If `replicaPeers` was supplied to the constructor, each is designated a
   * replica immediately afterward.
   * @returns {Promise<void>}
   */
  async becomeAdmin() {
    await this.#grantLogApi.bootstrapAdmin()
    await this.#grantLogApi.grant(this.#node.podId, SELF_GRANT_ACTIONS)
    this.#events.emit('cloud-storage:admin-bootstrapped', { bucket: this.#bucket })
    for (const pubKey of this.#replicaPeers) {
      await this.designateReplica(pubKey)
    }
  }

  /**
   * Grant `pubKey` one or more bare capability actions on this bucket
   * (`'read'`, `'write'`, `'delete'`, `'list'`, `'admin'`, `'replica'`).
   * Requires this instance's identity to currently be an authorized admin
   * of this bucket (enforced by `GrantLog.grant()` itself). See module doc
   * comment, point 4, for why this also drives manifest visibility/sync.
   * An admin that did not create the bucket and has not been sent its key yet
   * waits for the key first, and grants nothing if it does not come (point 8).
   * @param {string} pubKey
   * @param {string|string[]} scopes
   * @returns {Promise<void>}
   * @throws {Error} `code: 'CLOUD_STORAGE_KEY_UNAVAILABLE'` if the bucket key was not delivered in time.
   * @throws {Error} `code: 'GRANT_LOG_NOT_CONFIRMED'` if the peer has answered before and does not confirm the grant, for
   *   example because its store is closed. The grant is made here; call `grant()` again when the store is open.
   */
  async grant(pubKey, scopes) {
    const list = Array.isArray(scopes) ? scopes : [scopes]
    const deadline = Date.now() + this.#manifestWaitMs
    await this.#grantOrder(async () => {
      // Only for an admin: anyone else is refused by the grant log, at once.
      if (!this.#keyHeld && !this.#mayCreateKey() && this.#grantLogApi.effective().admins.includes(this.#node.podId)) {
        await this.#awaitBucketKey('grant', deadline, { orCreatable: true })
      }
      await this.#grantLogApi.grant(pubKey, list)
    }, this.#keyHeld || this.#mayCreateKey())
    // The grantee answers the grant by asking the admins for the bucket key
    // (key-distribution.mjs's `announce`), and an admin with no key sends
    // nothing and is not asked again. A bucket that has not been written to
    // has no key yet, so create it now, before the grant leaves.
    await this.#backend.exportKeyRaw()
    await this.#grantLogApi.syncWith(pubKey)
    // It may have been revoked meanwhile, here or by another admin.
    const isGranted = () => this.#grantLogApi.effective().grants[pubKey] !== undefined
    if (!isGranted()) return
    this.#listTo.set(pubKey, 'granted')
    this.#manifestSyncApi.watch(pubKey)
    // KNOWN RACE, worked around here rather than ignored: the recipient's
    // GrantLog.mergeRemote() (crypto signature verification, genuinely
    // async) is not awaited by their own grant-log service's dispatch
    // handler (matching `manifest-sync.mjs`'s/`grant-log.mjs`'s own
    // established "handle async work in a .catch()-guarded background
    // promise, never block the dispatch loop" convention) -- so a manifest
    // sync sent immediately after `grantLogApi.syncWith()` can arrive and be
    // ACL-checked on the recipient's side BEFORE their own registry has
    // actually been updated with this grant, and gets silently rejected by
    // manifest-sync.mjs's gate. Without a retry, pre-existing content would
    // then only ever become visible to the recipient on the NEXT write (the
    // first one to be broadcast after the grant has genuinely landed) --
    // fine for future writes, not for content that already existed at grant
    // time. A CRDT manifest merge is idempotent, so resending it a few times
    // at increasing delays is a cheap, safe way to self-heal this race
    // without needing an acknowledgement protocol this phase doesn't have.
    // Since #577 a recipient checks the grants that have arrived first, so
    // this is for recipients with an earlier release.
    for (const delayMs of [0, 20, 150]) {
      if (delayMs > 0) await new Promise((r) => setTimeout(r, timerMs(delayMs)))
      if (!isGranted()) return
      try {
        await this.#manifestSyncApi.syncWith(pubKey, { missingOnly: delayMs > 0 })
      } catch (err) {
        if (err?.code === 'MANIFEST_SYNC_NO_ACCESS') return // its access changed meanwhile
        throw err
      }
    }
    this.#events.emit('cloud-storage:grant-issued', { bucket: this.#bucket, pubKey, scopes: list })
  }

  /**
   * Revoke `pubKey`'s one or more bare capability actions on this bucket.
   * See `cloud-storage-backend.mjs`'s and `key-distribution.mjs`'s own
   * documented PERMANENT LIMITATION: this stops FUTURE key distribution and
   * chunk replication to `pubKey`, but cannot retroactively erase a bucket
   * key (or plaintext) already delivered to them before the revoke.
   * @param {string} pubKey
   * @param {string|string[]} scopes
   * @returns {Promise<{confirmed: string[], unconfirmed: Array<{peer: string, reason: string, hasAccess: boolean, signsOn?: string}>}>}
   *   Which peers have confirmed that they know every revocation so far, and
   *   which have not, with the reason. A peer in `unconfirmed` may still serve
   *   `pubKey` what it holds. It is told again until it confirms, and when it
   *   connects, as long as this instance is open. Resolves when each connected
   *   peer has answered, after 10 seconds at the latest.
   * @throws {Error} Only if nothing was revoked.
   */
  async revoke(pubKey, scopes) {
    const list = Array.isArray(scopes) ? scopes : [scopes]
    await this.#grantOrder(() => this.#grantLogApi.revoke(pubKey, list), true) // `onGrantChange` above stops the list
    return this.#grantLogApi.revocationsConfirmed()
  }

  /**
   * Convenience for `grant(pubKey, 'replica')` -- see module doc comment,
   * point 5.
   * @param {string} pubKey
   * @returns {Promise<void>}
   */
  async designateReplica(pubKey) {
    await this.grant(pubKey, 'replica')
  }

  /**
   * podId of the peer that created this bucket, or `null` if none is known.
   * Give it to a joining peer with the bucket name -- see module doc comment,
   * point 9.
   * @returns {Promise<string|null>}
   * @throws {Error} `code: 'CLOUD_STORAGE_FOUNDER_MISMATCH'` if the key stored here is for the bucket of another founder than the one given.
   */
  async founder() {
    await this.#grantLogApi.ready()
    return this.#grantLogApi.founder()
  }

  /**
   * Introspection: this bucket's current admins and per-pubKey effective
   * grants, per the last locally-replayed `GrantLog` state.
   * @returns {{admins: string[], grants: Object<string, string[]>}}
   */
  effectiveGrants() {
    return this.#grantLogApi.effective()
  }

  // -----------------------------------------------------------------------
  // Teardown
  // -----------------------------------------------------------------------

  /**
   * Detach every internally-composed service and close the local backend.
   * Does not (cannot -- see `mesh-service.mjs`'s own documented limitation)
   * remove `#backend` from `network` if it was registered there.
   * @returns {Promise<void>}
   */
  async close() {
    this.#closed = true
    if (this.#socket) {
      await this.#socket.close().catch(() => {})
      this.#socket = null
    }
    for (const handle of this.#handles) {
      try {
        await handle.teardown()
      } catch (err) {
        this.#onLog('cloud-storage:teardown-error', { bucket: this.#bucket, service: handle.name, error: err?.message || String(err) })
      }
    }
    await this.#backend.close()
    this.#events.closeAll()
  }
}

export { DEFAULT_MANIFEST_WAIT_MS }

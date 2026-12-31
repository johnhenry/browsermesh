/**
 * manifest-sync.mjs -- Phase F of the mesh-native-services plan
 * ("Cross-peer manifest CRDT sync"): converts a `CloudStorageBackend`'s
 * per-bucket manifest (Phase B, an `LWWMap` persisted only via
 * `IndexedDBSyncStorage`, purely local) into a `MeshSyncEngine`
 * (`@johnhenry/browsermesh-sync`) `SyncDocument`, so it can actually merge
 * with other peers' copies of the same bucket's manifest over the mesh.
 *
 * Built as a `MeshService` (Phase C, `mesh-service.mjs`), following
 * `createGrantLogService()` (`grant-log.mjs`, Phase D) as the closest
 * existing precedent for "a `MeshService` that wraps a CRDT-synced
 * document" -- wire payloads travel over `ctx.onIncomingData()`/
 * `ctx.sendTo()`, filtered by `envelope.type`, exactly like
 * `mesh-sync.mjs`/`grant-log.mjs` already both do.
 *
 * ---------------------------------------------------------------------------
 * THE CORE DESIGN CONSTRAINT (read this before touching the merge path):
 *
 * A peer must NEVER blindly apply a remotely-received manifest mutation.
 * `MeshSyncEngine.merge()` (`browsermesh-sync/src/sync.mjs`) has no concept
 * of trust at all -- it just calls `doc.crdt.merge(remoteCrdt)` on whatever
 * `LWWMap` JSON it's handed. So the ACL gate cannot live inside
 * `MeshSyncEngine`; it has to live in THIS file, one layer above, applied to
 * the wire payload BEFORE it is ever handed to `engine.merge()` or to
 * `CloudStorageBackend.mergeManifestEntries()`.
 *
 * The wire format makes this tractable: `LWWMap.toJSON()` (and therefore
 * `MeshSyncEngine.prepareSyncPayload()`'s `crdt` field) is
 * `{entries: {key: {value, timestamp, nodeId, tombstone}}}` -- i.e. every
 * single key's register carries its own `nodeId`, the exact write-attribution
 * field `CloudStorageBackend` already sets to the *local peer's own identity*
 * when it puts/deletes a key (see that file's constructor doc comment for
 * why `nodeId` must be `peerNode.podId`, not the random-UUID default, for
 * this integration to work at all). That per-key `nodeId` is the "implied
 * writer" the plan's design section refers to.
 *
 * The approach taken here (one of the two the plan's own brief anticipated):
 * on receipt of a remote sync envelope, walk `payload.crdt.entries` BEFORE
 * calling any merge function, and for each entry independently check
 * `ctx.registry.checkAccess(entry.nodeId, 's3:<bucketId>', 'write')`. Any
 * entry whose implied writer fails that check is dropped from a *sanitized
 * copy* of the payload; only the surviving, ACL-passed entries are ever
 * handed to `engine.merge()` (to keep this service's own `MeshSyncEngine`
 * copy consistent, e.g. for later re-broadcast to other watching peers) and
 * to `cloudStorageBackend.mergeManifestEntries()` (the actual persisted
 * manifest every `get`/`list`/`head` op reads from). A key with NO surviving
 * entries after filtering is a no-op merge -- nothing reaches either the
 * engine or the backend for it. This is "merge into a scratch copy and only
 * accept per-key entries whose implied writer passes the check", applied at
 * the wire-payload layer rather than inside the CRDT itself, so `LWWMap`
 * needs zero changes and stays exactly as trust-agnostic as every other CRDT
 * in this family.
 *
 * Ordering, stated explicitly because it is the single most important
 * property of this file: the ACL check ALWAYS runs before ANY byte of a
 * remote entry touches `doc.crdt` or `CloudStorageBackend`'s manifest. There
 * is no code path where an unauthorized entry is merged first and evicted
 * later -- filtering happens on the plain-JSON wire payload, strictly prior
 * to constructing/merging any `LWWMap` instance from it.
 *
 * Known, deliberate limitation of this gate (distinct from the LWW
 * limitation below): manifest entries are NOT cryptographically signed the
 * way `GrantLog` records are (Phase D) -- `nodeId` is a plain, unauthenticated
 * string inside the LWW register. The defense this gate provides is against
 * a peer acting through its own real, connection-authenticated identity
 * (`ctx.onIncomingData()`'s `fromPubKey`, established at session/transport
 * level, the same trust boundary every other `MeshService` in this family
 * relies on) attempting to write manifest keys it was never granted access
 * to -- checked here by requiring `entry.nodeId === fromPubKey` in addition
 * to the ACL check itself, so a peer cannot claim to be relaying an
 * authorized third party's write it never actually received (there is no
 * multi-hop relay/gossip trust chain in this phase for that claim to ride
 * on). It does NOT add a cryptographic proof that a given LWW entry was
 * really authored by the identity it claims -- that would require signing
 * manifest entries the way GrantLog signs grant records, which the plan does
 * not call for in this phase and is not implemented here.
 *
 * ---------------------------------------------------------------------------
 * DOCUMENTED KNOWN LIMITATION -- LWW conflict resolution (matches the plan's
 * Design Decisions section and Phase B's manifest doc comment, restated here
 * because this is the phase that actually makes it observable cross-peer):
 *
 * `LWWMap` resolves conflicts at whole-value granularity using
 * CALLER-SUPPLIED timestamps, with a lexicographic-`nodeId` tiebreak on an
 * EXACT timestamp tie (`LWWRegister.merge()`: higher timestamp wins; on a
 * tie, the register whose `nodeId` string sorts greater wins). There is no
 * server-clock arbitration, no per-field merge, and no surfaced conflict --
 * two peers concurrently writing different content to the SAME key resolve
 * to ONE SILENT WINNER, chosen only by whichever combination of
 * (timestamp, nodeId) compares greater. This mirrors un-versioned S3's own
 * real default behavior (plain last-write-wins, no automatic versioning) and
 * is an accepted, stated limitation, not a bug to fix in this phase -- see
 * `test/manifest-sync.test.mjs`'s dedicated test demonstrating this exact,
 * deterministic (but not "correct" -- there is no correct answer here)
 * outcome.
 *
 * Clocks that differ: a write takes a later timestamp than the entry that it
 * replaces, so a peer that HAS an entry can always replace it, also when the
 * other clock is ahead. Between two peers that have not heard of each other's
 * write, the one whose clock is ahead wins. An entry that is more than ten years ahead of the
 * clock of the receiver is not taken over until it is within that limit
 * (`internal/entry-clock.mjs`); until then it waits in memory
 * (`internal/early-entries.mjs`), and is not sent again. The answer to its
 * page names it in `early`, so its writer learns of it.
 *
 * Revoked access: an entry with a later time than the revocation of its
 * writer's `write` counts as older than every other one, so nobody can keep a
 * key from being written after that. An entry that lost against one of
 * another writer, or gave way to it, is kept in memory, in case that one is revoked. See
 * `createEntryOrder()` in `internal/entry-clock.mjs`.
 *
 * ---------------------------------------------------------------------------
 * PAGES. One message between two peers is limited (`internal/link-limits.mjs`),
 * so the list travels in pages:
 *
 *   - A page is an ordinary manifest-sync message with some of the entries.
 *     A merge only adds entries or replaces them with newer ones, and a
 *     deleted key is an entry of its own (a tombstone). So a key that is NOT
 *     in a page says nothing about that key: a list that arrives in part, or
 *     whose pages come from two versions of the list, never deletes anything.
 *     Release 0.31.0 merges the same way and reads pages without knowing them.
 *   - Only the entries this peer wrote itself are sent. A receiver refuses
 *     every other one (see the attribution rule above), 0.31.0 too.
 *   - Each page has a number (`page`), and a receiver answers it once the
 *     entries are stored: `{docId, answer: {page, ok, epoch, early?}}`. What a peer
 *     has confirmed is not sent to it again on the next change. `ok: false`
 *     means that it does not (yet) accept entries from this peer. `epoch` is
 *     new for each `attach()`: a peer that was restarted gets the whole list.
 *     At most `WINDOW` pages wait for an answer. `stored()` waits for the
 *     answer about one key: `put()` calls an object `replicated` only then.
 *     `early` is there if entries of the page wait for their time (see
 *     "Clocks that differ"): their keys. Earlier releases do not send it,
 *     and do not look at it.
 *   - 0.31.0 does not answer. It gets the whole list on every change, as
 *     before; if that is more than one page, at most once a second.
 *   - If a page cannot be sent, is refused or is not answered, the rest is tried again
 *     while the peer is watched, after 1 s and then less and less often. To
 *     a peer that refused the last page (it may not know of the grant of this
 *     one yet) only one page with one small entry goes, until it accepts one.
 *   - An entry that alone is over the limit (a huge key or metadata) is sent
 *     after all others, by itself. A WebRTC channel refuses it; nothing else
 *     is held up. See `manifest-sync:entry-not-sent`.
 *   - A receiver holds at most `MAX_PENDING_BYTES` per sender that is not
 *     stored yet, plus the batch being stored. A page above that is dropped
 *     and not answered, so an honest sender sends it again.
 *
 * ---------------------------------------------------------------------------
 * Observability events (`ctx.emit()`, Phase 1 of the mesh-KV-and-
 * observability plan -- see `mesh-service.mjs`'s module doc comment for the
 * full convention this follows). Curated events, not a mechanical
 * conversion of this file's `onLog` calls:
 *
 *   - `manifest-sync:entry-merged` `{bucketId, from, keys}` -- at least one
 *     remote manifest entry passed the ACL/attribution gate, was newer than
 *     what is held here, and was merged into both this service's own engine
 *     copy and the durable backend.
 *   - `manifest-sync:write-rejected` `{bucketId, from, key, reason}` -- one
 *     remote entry was dropped BEFORE merge (`reason` is
 *     `'attribution-mismatch'`, `'unauthorized'` or `'timestamp-too-far-ahead'`); this is the gate this
 *     whole file exists to enforce, so its rejections are exactly the kind
 *     of security-relevant transition worth a dashboard being able to see.
 *   - `manifest-sync:entry-not-kept` `{bucketId, from, key}` -- `from`'s
 *     entry lost against one of another writer, and too much of `from` is
 *     kept already. If that other writer is revoked, it does not come back by
 *     itself here.
 *   - `manifest-sync:watching` `{bucketId, pubKey}` -- `api.watch()` started
 *     broadcasting this bucket's changes to `pubKey`.
 *   - `manifest-sync:unwatching` `{bucketId, pubKey}` -- `api.unwatch()`
 *     stopped broadcasting to `pubKey`.
 *   - `manifest-sync:peer-restarted` `{bucketId, pubKey}` -- the store of a
 *     peer that has confirmed pages before was opened anew. What it has
 *     confirmed may be gone.
 *   - `manifest-sync:peer-confirms` `{bucketId, pubKey}` -- a peer has stored
 *     a page: the first one ever, or the first since it refused one or did
 *     not answer.
 *   - `manifest-sync:entries-early` `{bucketId, pubKey, keys}` -- the clock of
 *     this peer is more than ten years ahead of the one of `pubKey`, which
 *     does not take these entries over until it is within that limit.
 *   - `manifest-sync:entry-not-sent` `{bucketId, pubKey, key, bytes, error}`
 *     -- one entry alone is larger than a message may be, and the link to
 *     `pubKey` refused it: `pubKey` does not learn of this object.
 *
 * No browser-only imports at module level.
 */

import { MeshSyncEngine, InMemorySyncStorage } from '@johnhenry/browsermesh-sync'
import { LWWMap } from '@johnhenry/browsermesh-primitives'
import { LIST_PAGE_BYTES, MAX_LINK_MESSAGE_BYTES } from './internal/link-limits.mjs'
import { afterGrants } from './internal/after-grants.mjs'
import { createEntryOrder } from './internal/entry-clock.mjs'
import { createBeatenEntries, createEarlyEntries } from './internal/early-entries.mjs'
import { timerMs } from './internal/timer-ms.mjs'

/** Default `envelope.type` used to route manifest-sync payloads on the shared `onIncomingData()` bus. */
const DEFAULT_ENVELOPE_TYPE = 'manifest-sync'

/** Pages that may wait for an answer from one peer. */
const WINDOW = 4

/** How long a page waits for an answer: from a peer that has never answered (0.31.0 does not), and from one that has. */
const FIRST_ANSWER_MS = 2000
const ANSWER_MS = 30_000
const EARLY = { ok: false, reason: 'the clock of this device is more than ten years ahead of the clock of the peer, which does not list the object until that has changed' }
const REPLACED = { ok: false, reason: 'the object was replaced meanwhile', replaced: true }

/** Pause after `WINDOW` pages, and after a list of more than one page, to a peer that does not answer. */
const NO_ANSWER_PAUSE_MS = 100
const NO_ANSWER_LIST_MS = 1000

/** First and longest wait before a failed broadcast is tried again. */
const RETRY_MS = 1000
const MAX_RETRY_MS = 30_000

/** Entries of one sender that are received and not stored yet, in bytes of JSON. */
const MAX_PENDING_BYTES = 4 * 1024 * 1024

const encoder = new TextEncoder()
/** @param {*} value @returns {number} */
const jsonBytes = (value) => encoder.encode(JSON.stringify(value)).length

/** @param {string} bucketId @returns {string} */
function docIdFor(bucketId) {
  return `manifest:${bucketId}`
}

/** @param {string} bucketId @returns {string} The scope-grammar resource string GrantLog/PeerRegistry expect (`s3:<bucketId>`). */
function resourceFor(bucketId) {
  return `s3:${bucketId}`
}

// ---------------------------------------------------------------------------
// createManifestSyncService
// ---------------------------------------------------------------------------

/**
 * Build a `MeshService` descriptor (`mesh-service.mjs`, Phase C) that wires
 * a `CloudStorageBackend`'s manifest into a per-bucket `MeshSyncEngine`
 * `SyncDocument` (CRDT type `'lww-map'`), gating every inbound remote
 * mutation on `ctx.registry.checkAccess(writerPubKey, 's3:<bucketId>',
 * 'write')` before it ever reaches a merge -- see this file's module doc
 * comment for the full design.
 *
 * The `MeshSyncEngine` this creates uses in-memory storage: durability is
 * already `CloudStorageBackend`'s job (its manifest is persisted via its own
 * `IndexedDBSyncStorage`, Phase B); this service's engine is purely a
 * sync/broadcast vehicle mirroring that already-durable state, not a second
 * persistence layer for it.
 *
 * @param {object} opts
 * @param {string} opts.bucketId - Bucket identifier. The synced document id
 *   is `manifest:<bucketId>`; the ACL resource checked is `s3:<bucketId>`.
 * @param {import('./cloud-storage-backend.mjs').CloudStorageBackend} opts.cloudStorageBackend
 *   MUST have been constructed with `nodeId` equal to the attaching peer's
 *   own identity (`peerNode.podId`) -- see `cloud-storage-backend.mjs`'s
 *   constructor doc comment. Local writes made through this backend (its
 *   `put`/`delete` ops) are what gets broadcast to watched peers; remote,
 *   ACL-passed writes from other peers are merged back into it.
 * @param {string} [opts.envelopeType='manifest-sync']
 * @param {(from: string) => Promise<void>|null} [opts.grantsPending] - `pending()` of `createGrantLogService()`'s API: entries wait for the
 *   grants that arrived before them. Without it, an entry that comes while a grant is being checked is refused.
 * @param {import('./internal/entry-clock.mjs').Revocations} [opts.revocations] - `revocationsOf('write')` of the same API. Without it, an
 *   entry of a peer whose access was revoked is judged by its time only, like any other.
 * @param {(api: {bucketId: string, docId: string, watch: (pubKey: string) => void,
 *   unwatch: (pubKey: string) => void, syncWith: (pubKey: string, opts?: {missingOnly?: boolean}) => Promise<void>}) => void} [opts.onReady]
 *   Invoked synchronously inside `attach()` with the service's public API --
 *   same `onReady` workaround `createGrantLogService()` uses (see that
 *   file's doc comment) for getting a live handle back through
 *   `attachService()`, which does not await `attach()`'s return value. New
 *   code should prefer the `{teardown, api}` return shape this descriptor
 *   also provides (PR #83) over `onReady` where both are convenient.
 * @param {Function} [opts.onLog]
 * @returns {import('./mesh-service.mjs').MeshService}
 */
export function createManifestSyncService({ bucketId, cloudStorageBackend, envelopeType = DEFAULT_ENVELOPE_TYPE, grantsPending, revocations, onReady, onLog } = {}) {
  if (!bucketId || typeof bucketId !== 'string') {
    throw new Error('createManifestSyncService: bucketId is required and must be a non-empty string')
  }
  if (!cloudStorageBackend || typeof cloudStorageBackend.getManifestSnapshot !== 'function') {
    throw new Error('createManifestSyncService: cloudStorageBackend is required (a CloudStorageBackend instance)')
  }

  const docId = docIdFor(bucketId)
  const resource = resourceFor(bucketId)
  const log = onLog || (() => {})

  return {
    name: `manifest-sync:${bucketId}`,

    attach(peerNode, ctx) {
      const engine = new MeshSyncEngine({
        nodeId: peerNode.podId,
        storage: new InMemorySyncStorage(),
        onLog: log,
      })
      engine.create(docId, 'lww-map', { owner: peerNode.podId })

      /**
       * What is known about each peer the list is sent to.
       * @type {Map<string, {watched: boolean, confirmed: Map<string, number>, early: Map<string, number>, epoch: string|null, answers: boolean|null, refused: boolean, silence: any,
       *   wanted: Set<{key: string, timestamp: number, settle: (result: {ok: boolean, reason?: string}) => void}>,
       *   waiting: Map<number, {entries: Array<[string, object]>, settle: (ok: boolean) => void, done: Promise<boolean>}>,
       *   confirms: boolean,
       *   tail: Promise<void>, queued: Promise<void>|null, notBefore: number, retryMs: number, timer: any}>}
       */
      const targets = new Map()
      let closed = false
      // Not from 1: another service on this node and bucket has numbers of its own.
      let lastPage = crypto.getRandomValues(new Uint32Array(1))[0]
      /** This `attach()`, for the peers whose pages are answered. */
      let epoch = crypto.randomUUID()
      /** The backend keeps the entries by the same rule. */
      const order = createEntryOrder({ self: peerNode.podId, revocations })
      const { isNewer } = order
      cloudStorageBackend.setEntryOrder?.(order)

      function targetFor(pubKey) {
        let target = targets.get(pubKey)
        if (!target) {
          target = {
            watched: false, confirmed: new Map(), early: new Map(), epoch: null, answers: null, refused: false, confirms: false, silence: null, wanted: new Set(), waiting: new Map(),
            tail: Promise.resolve(), queued: null, notBefore: 0, retryMs: RETRY_MS, timer: null,
          }
          targets.set(pubKey, target)
        }
        return target
      }

      /**
       * Refresh the engine's copy of the manifest CRDT from
       * `cloudStorageBackend`'s current (persisted) state. Idempotent --
       * cheap enough to call before every operation that depends on the
       * engine's copy actually reflecting the backend's latest state,
       * rather than tracking a separate "have we seeded yet" flag that
       * could drift after a `mergeManifestEntries()` call reassigns the
       * backend's internal `LWWMap` instance.
       * @returns {Promise<void>}
       */
      async function refreshEngineFromBackend() {
        const snapshot = await cloudStorageBackend.getManifestSnapshot()
        engine.get(docId).crdt = LWWMap.fromJSON(snapshot)
      }

      // Local writes (this peer's own put()/delete() through
      // `cloudStorageBackend`) -- mirror the backend's now-current state
      // into the engine's copy and bump/notify so watch()ing peers receive
      // it. The actual mutation already happened in the backend; this
      // handler's job is purely "make the sync engine aware a change
      // happened", not to decide whether it was authorized (a LOCAL write
      // is authorized by definition -- it's this peer acting as itself).
      const unsubscribeLocal = cloudStorageBackend.onManifestChange(() => {
        refreshEngineFromBackend()
          .then(() => {
            // The mutation is already applied (shared via the snapshot
            // refresh above); this update() call's callback is a no-op --
            // its only purpose is to bump the document's vector clock and
            // fire MeshSyncEngine's subscriber notification, which the
            // watch() broadcast below listens for.
            engine.update(docId, () => {})
          })
          .catch((err) => {
            log('manifest-sync:local-refresh-failed', { bucketId, error: err?.message || String(err) })
          })
      })

      // Broadcast to every watched peer whenever the engine's document
      // changes, whether from a local write (above) or an accepted remote
      // merge (below) -- the latter is what makes multi-hop propagation
      // possible (a peer that merges an authorized remote write and is
      // itself watched by a third peer forwards it onward automatically).
      const unsubscribeBroadcast = engine.subscribe(docId, () => {
        for (const [pubKey, target] of targets) if (target.watched) broadcast(pubKey, target)
      })

      // Remote input -- the ONLY path untrusted data enters this service.
      // See the module doc comment for why filtering happens here, on the
      // raw wire payload, strictly before any merge.
      const whenGrantsAreKnown = afterGrants(grantsPending, (from) => log('manifest-sync:page-dropped', { bucketId, from, reason: 'too many wait for a grant that is being checked' }))
      const unsubscribeIncoming = ctx.onIncomingData(envelopeType, (fromPubKey, data) => {
        if (!data || data.docId !== docId) return
        if (data.answer) return handleAnswer(fromPubKey, data.answer)
        if (!data.payload || data.payload.type !== 'lww-map') return
        whenGrantsAreKnown(fromPubKey, () => {
          if (!closed) handleIncoming(fromPubKey, data.payload, Number.isSafeInteger(data.page) ? data.page : null)
        })
      })

      /** @type {Map<string, {entries: Map<string, {reg: object, bytes: number}>, bytes: number, pages: Array<[page: number, early: string[]]>, clock: number}>} Accepted, not stored yet, per sender. */
      const pending = new Map()
      let storing = false

      let beatenDropped = false
      const beaten = createBeatenEntries(order, (from, key) => {
        beatenDropped = true
        log('manifest-sync:entry-not-kept', { bucketId, from, key })
        ctx.emit('manifest-sync:entry-not-kept', { bucketId, from, key })
      })
      let reviewDue = false
      const unsubscribeRevocations = revocations?.onChange(() => {
        early.keepOnly((from) => ctx.registry.checkAccess(from, resource, 'write').allowed)
        reviewDue = true
        storePending()
        // There was no room for some: with another epoch, a peer sends its whole list again with its next change.
        if (beatenDropped) epoch = crypto.randomUUID()
        beatenDropped = false
      })

      const early = createEarlyEntries({
        onDue: (from, entries) => handleIncoming(from, { crdt: { entries } }, null),
        onEarly: (from, key, { timestamp }, kept) => {
          log('manifest-sync:entry-too-far-ahead', { bucketId, key, from, timestamp, kept })
          ctx.emit('manifest-sync:write-rejected', { bucketId, from, key, reason: 'timestamp-too-far-ahead' })
        },
      })

      function answer(pubKey, page, ok, waits = []) {
        if (page === null) return
        ctx.sendTo(pubKey, envelopeType, { docId, answer: { page, ok, epoch, ...(waits.length > 0 ? { early: waits } : {}) } }).catch((err) => {
          log('manifest-sync:answer-failed', { bucketId, to: pubKey, error: err?.message || String(err) })
        })
      }

      /**
       * Check a page and keep what is accepted for `storePending()`.
       * @param {string} fromPubKey
       * @param {object} payload - `MeshSyncEngine.prepareSyncPayload()` shape: `{id, type, crdt, version}`.
       * @param {number|null} page - The page's number; `null` from a peer that does not count pages.
       */
      function handleIncoming(fromPubKey, payload, page) {
        const rawEntries = payload?.crdt?.entries
        if (!rawEntries || typeof rawEntries !== 'object') return

        /** @type {Array<[string, object]>} */
        const accepted = []
        /** @type {string[]} */
        const waits = []
        let refused = 0
        for (const [key, regState] of Object.entries(rawEntries)) {
          if (!regState || typeof regState !== 'object') continue
          const writer = regState.nodeId

          // The implied writer must equal the connection-authenticated
          // sender -- a peer cannot claim to relay a write it did not
          // itself send (no multi-hop trust chain exists in this phase to
          // justify accepting a third party's attribution from a
          // non-matching sender). See the module doc comment's "Known,
          // deliberate limitation of this gate" section.
          if (writer !== fromPubKey) {
            log('manifest-sync:reject-attribution-mismatch', { bucketId, key, from: fromPubKey, claimedWriter: writer })
            ctx.emit('manifest-sync:write-rejected', { bucketId, from: fromPubKey, key, reason: 'attribution-mismatch' })
            refused += 1
            continue
          }

          const check = ctx.registry.checkAccess(writer, resource, 'write')
          if (!check.allowed) {
            log('manifest-sync:reject-unauthorized-write', {
              bucketId, key, from: fromPubKey, reason: check.reason,
            })
            ctx.emit('manifest-sync:write-rejected', { bucketId, from: fromPubKey, key, reason: 'unauthorized' })
            refused += 1
            continue
          }

          if (early.hold(fromPubKey, key, regState)) {
            waits.push(key)
            continue
          }

          accepted.push([key, regState])
        }
        if (accepted.length === 0) return answer(fromPubKey, page, refused === 0, waits)

        let batch = pending.get(fromPubKey)
        if (!batch) pending.set(fromPubKey, batch = { entries: new Map(), bytes: 0, pages: [], clock: 0 })
        const sized = accepted.map(([key, reg]) => ({ key, reg, bytes: jsonBytes(key) + jsonBytes(reg) }))
        const size = sized.reduce((sum, { bytes }) => sum + bytes, 0)
        if (batch.bytes > 0 && batch.bytes + size > MAX_PENDING_BYTES) {
          log('manifest-sync:page-dropped', { bucketId, from: fromPubKey, reason: 'too much is waiting to be stored' })
          return
        }
        for (const { key, reg, bytes } of sized) {
          const held = batch.entries.get(key)
          if (held && !isNewer(reg, held.reg)) continue
          batch.bytes += bytes - (held?.bytes ?? 0)
          batch.entries.set(key, { reg, bytes })
        }
        // An honest sender has at most WINDOW pages waiting.
        if (page !== null && refused === 0 && batch.pages.length < 4 * WINDOW) batch.pages.push([page, waits])
        // Only the sender's own count: a clock with many other names in it would be kept, and sent on, for good.
        const clock = payload.version?.[fromPubKey]
        if (Number.isSafeInteger(clock)) batch.clock = Math.max(batch.clock, clock)
        storePending()
      }

      /** Store what has been accepted, one sender's batch at a time. */
      async function storePending() {
        if (storing) return
        storing = true
        try {
          while ((reviewDue || pending.size > 0) && !closed) {
            if (reviewDue) {
              reviewDue = false
              try {
                await reviewBeaten()
              } catch (err) {
                log('manifest-sync:merge-failed', { bucketId, error: err?.message || String(err) })
              }
              continue
            }
            const [from, batch] = pending.entries().next().value
            pending.delete(from)
            try {
              await storeBatch(from, batch)
            } catch (err) {
              log('manifest-sync:merge-failed', { bucketId, from, error: err?.message || String(err) })
            }
          }
        } finally {
          storing = false
        }
      }

      async function storeBatch(from, { entries, pages, clock }) {
        // Make sure the engine's copy reflects the backend's latest
        // persisted state before merging remote input in, so the LWW
        // comparison for each key is against the real current value, not a
        // stale/empty engine-only copy.
        await refreshEngineFromBackend()
        // The access may have been revoked since the page was checked.
        const allowed = ctx.registry.checkAccess(from, resource, 'write').allowed
        const held = engine.get(docId).crdt.state()
        const fresh = !allowed ? [] : [...entries].filter(([key, { reg }]) => {
          const own = held.get(key)?.state()
          if (isNewer(reg, own)) {
            beaten.replace(key, reg, own)
            return true
          }
          // What was written here is not judged by a revocation, so nothing that it beats can count later.
          if (own.nodeId !== from && own.nodeId !== peerNode.podId) beaten.keep(key, reg)
          return false
        })

        if (fresh.length > 0) {
          const crdt = { entries: Object.fromEntries(fresh.map(([key, { reg }]) => [key, reg])) }
          // Keep this service's own engine copy consistent (for correct
          // future re-broadcast/vector-clock bookkeeping) using ONLY the
          // accepted entries -- never the raw, unfiltered payload.
          engine.merge(docId, { crdt, version: clock > 0 ? { [from]: clock } : {} })
          // Persist into the actual source of truth every get/list/head op
          // reads from. The engine's copy is made anew from it, by its rule.
          await cloudStorageBackend.mergeManifestEntries(crdt)
          if (reviewDue) { // a revocation came meanwhile, and the backend may have refused some because of it
            await refreshEngineFromBackend()
            const now = engine.get(docId).crdt.state()
            for (const [key, { reg }] of fresh) if (now.get(key)?.state().nodeId !== from) beaten.keep(key, reg)
          }
          ctx.emit('manifest-sync:entry-merged', { bucketId, from, keys: fresh.map(([key]) => key) })
        }
        for (const [page, waits] of pages) answer(from, page, allowed, waits)
      }

      /** After a revocation or a grant: take over the entries that count now. */
      async function reviewBeaten() {
        await refreshEngineFromBackend()
        const again = beaten.review(engine.get(docId).crdt.state())
        if (again.length === 0) return
        await cloudStorageBackend.mergeManifestEntries({ entries: Object.fromEntries(again) })
        for (const from of new Set(again.map(([, { nodeId }]) => nodeId))) {
          ctx.emit('manifest-sync:entry-merged', { bucketId, from, keys: again.filter(([, { nodeId }]) => nodeId === from).map(([key]) => key) })
        }
      }

      /** A peer has stored a page of ours (`ok`), or refused it. */
      function handleAnswer(fromPubKey, { page, ok, epoch: theirs, early: waits }) {
        const target = targets.get(fromPubKey)
        const sent = target?.waiting.get(page)
        if (!sent) return
        target.waiting.delete(page)
        target.answers = true
        if (typeof theirs === 'string' && theirs !== target.epoch) {
          target.confirmed.clear()
          target.early.clear()
          const restarted = target.epoch !== null
          target.epoch = theirs
          if (restarted) ctx.emit('manifest-sync:peer-restarted', { bucketId, pubKey: fromPubKey })
        }
        if (ok === true) {
          for (const [key, reg] of sent.entries) target.confirmed.set(key, reg.timestamp)
          const named = new Set(Array.isArray(waits) ? waits : [])
          const keys = sent.entries.filter(([key]) => named.has(key))
          for (const [key, reg] of keys) target.early.set(key, reg.timestamp)
          if (keys.length > 0) ctx.emit('manifest-sync:entries-early', { bucketId, pubKey: fromPubKey, keys: keys.map(([key]) => key) })
        } else {
          target.refused = true
          if (target.watched) retry(fromPubKey, target) // it may not know of this peer's grant yet
        }
        settleWanted(target)
        if (ok !== true) for (const want of target.wanted) want.settle({ ok: false, reason: 'the peer does not accept objects from this one' })
        sent.settle(ok === true)
        const before = target.confirms
        target.confirms = ok === true
        if (target.confirms && !before) ctx.emit('manifest-sync:peer-confirms', { bucketId, pubKey: fromPubKey })
      }

      /** @returns {number} The index of the entry with the fewest bytes. */
      function smallest(entries) {
        const sizes = entries.map((entry) => jsonBytes(entry))
        return sizes.indexOf(sizes.reduce((a, b) => Math.min(a, b)))
      }

      /**
       * The pages for `entries`, in their order. An entry that needs more
       * than a page has one of its own; one that is over the limit comes last.
       * @returns {Array<{entries: Array<[string, object]>, bytes: number}>}
       */
      function paginate(entries, version) {
        const around = jsonBytes({ type: envelopeType, ...message([], version, Number.MAX_SAFE_INTEGER) })
        const pages = []
        const tooLarge = []
        let current = null
        for (const entry of entries) {
          const bytes = jsonBytes(entry[0]) + jsonBytes(entry[1]) + 2 // ':' and ','
          if (around + bytes > MAX_LINK_MESSAGE_BYTES) {
            tooLarge.push({ entries: [entry], bytes: around + bytes })
          } else if (current && current.bytes + bytes <= LIST_PAGE_BYTES) {
            current.entries.push(entry)
            current.bytes += bytes
          } else {
            current = { entries: [entry], bytes: around + bytes }
            pages.push(current)
          }
        }
        return [...pages, ...tooLarge]
      }

      function message(entries, version, page) {
        return { docId, page, payload: { id: docId, type: 'lww-map', crdt: { entries: Object.fromEntries(entries) }, version } }
      }

      /** Wait for the answer to a page. `undefined` if none came in time. */
      async function answered(sent, ms) {
        let timer
        const late = new Promise((resolve) => { timer = setTimeout(resolve, timerMs(ms)) })
        try { return await Promise.race([sent.done, late]) } finally { clearTimeout(timer) }
      }

      /**
       * Send `pubKey` every entry it has not confirmed, newest first.
       * @returns {Promise<boolean>} `false` if a page was not answered by a peer that does answer.
       */
      async function sendList(pubKey, target) {
        const stopped = () => closed || targets.get(pubKey) !== target || !mayHaveList(pubKey, target)
        const snapshot = await cloudStorageBackend.getManifestSnapshot()
        const entries = Object.entries(snapshot.entries)
          .filter(([key, reg]) => reg.nodeId === peerNode.podId && target.confirmed.get(key) !== reg.timestamp)
          .sort(([, a], [, b]) => b.timestamp - a.timestamp)
        for (const want of target.wanted) {
          const reg = snapshot.entries[want.key]
          if (reg?.nodeId !== peerNode.podId || reg.timestamp > want.timestamp) want.settle(REPLACED)
        }
        settleWanted(target)
        const version = engine.get(docId).version.toJSON()
        // A peer that refused the last page may refuse for good. It is asked with one small entry, not with a full page.
        const probe = target.refused && entries.length > 1 ? entries.splice(smallest(entries), 1) : []
        const pages = [...paginate(probe, version), ...paginate(entries, version)]

        let window = target.refused ? 1 : WINDOW
        target.refused = false
        const open = [] // the pages of this pass that wait for an answer
        /** Wait until at most `max` pages are open. `false`: stop here. */
        const roomFor = async (max) => {
          while (open.length > max && target.answers !== false) {
            const ok = await answered(open[0], target.answers ? ANSWER_MS : FIRST_ANSWER_MS)
            if (ok === undefined && target.answers === true) return false
            if (ok === undefined) noAnswers(target)
            else open.shift()
          }
          return true
        }
        for (const [i, { entries: some, bytes }] of pages.entries()) {
          if (stopped() || target.refused) return true // refused: it takes nothing from this peer now
          const page = ++lastPage
          let settle
          const sent = { entries: some, done: new Promise((resolve) => { settle = resolve }) }
          sent.settle = settle
          target.waiting.set(page, sent)
          // A late answer still counts, but only the last pages are remembered.
          if (target.waiting.size > 4 * WINDOW) target.waiting.delete(target.waiting.keys().next().value)
          try {
            await ctx.sendTo(pubKey, envelopeType, message(some, version, page))
          } catch (err) {
            target.waiting.delete(page)
            if (bytes <= MAX_LINK_MESSAGE_BYTES) throw err
            const info = { bucketId, pubKey, key: some[0][0], bytes, error: err?.message || String(err) }
            log('manifest-sync:entry-not-sent', info)
            ctx.emit('manifest-sync:entry-not-sent', info)
            for (const want of target.wanted) {
              if (want.key === info.key) want.settle({ ok: false, reason: `its entry in the object list has ${bytes} bytes, too many for one message (at most ${MAX_LINK_MESSAGE_BYTES})` })
            }
            continue
          }
          open.push(sent)
          if (target.answers === false && i % WINDOW === WINDOW - 1) await new Promise((r) => setTimeout(r, NO_ANSWER_PAUSE_MS))
          if (!(await roomFor(window - 1))) return false
          if (!target.refused) window = WINDOW
        }
        if (target.answers === true) return roomFor(0)
        if (pages.length > 1) target.notBefore = Date.now() + NO_ANSWER_LIST_MS
        if (target.answers === false) noAnswers(target)
        else if (open.length > 0 && !target.silence) {
          target.silence = setTimeout(() => { if (target.answers === null) noAnswers(target) }, FIRST_ANSWER_MS)
          target.silence.unref?.()
        }
        return true
      }

      /** Answer the `stored()` calls that `target.confirmed` answers. */
      function settleWanted(target) {
        for (const want of target.wanted) {
          const has = target.confirmed.get(want.key)
          if (has === want.timestamp) want.settle(target.early.get(want.key) === has ? EARLY : { ok: true })
          else if (has > want.timestamp) want.settle(REPLACED)
        }
      }

      /** The peer does not answer pages: nobody can say what it has. */
      function noAnswers(target) {
        target.answers = false
        target.confirms = false
        for (const want of target.wanted) {
          want.settle({ ok: false, reason: 'the peer does not confirm that it has the object in its list (release 0.31.0 and earlier do not)' })
        }
      }

      /**
       * Send `key` (as written at `timestamp`) to `pubKey` if it does not
       * have it, and wait until it has stored it. Does not reject. A peer
       * that is not watched is sent nothing: it gets the list from the peer
       * that granted it access.
       * @returns {Promise<{ok: true}|{ok: false, reason: string, replaced?: boolean}>} `replaced`: this version is not in the list any more.
       */
      async function stored(pubKey, key, timestamp) {
        const target = targets.get(pubKey)
        if (!target?.watched) return { ok: false, reason: 'a replica gets entries of the object list only from the peer that designated it' }
        if (target.early.get(key) === timestamp) { // it may be in time by now: ask again
          target.early.delete(key)
          target.confirmed.delete(key)
        }
        const result = new Promise((resolve) => {
          const want = { key, timestamp, settle: (answer) => { target.wanted.delete(want); resolve(answer) } }
          target.wanted.add(want)
        })
        broadcast(pubKey, target)
        return result
      }

      /** `sendList()`, once at a time per peer: calls that come while one runs share the next one. */
      function send(pubKey, target) {
        target.queued ??= target.tail.then(async () => {
          target.queued = null
          const before = target.epoch
          let complete = false
          try {
            complete = await sendList(pubKey, target)
            // The peer was restarted since it confirmed the entries that were left out.
            if (complete && before !== null && target.epoch !== before) complete = await sendList(pubKey, target)
          } finally {
            if (!complete) retry(pubKey, target)
            else if (!target.refused) target.retryMs = RETRY_MS
          }
        })
        target.tail = target.queued.catch(() => {})
        return target.queued
      }

      function later(pubKey, target, ms) {
        if (closed || !(target.watched || target.wanted.size > 0) || targets.get(pubKey) !== target || target.timer) return
        target.timer = setTimeout(() => { target.timer = null; broadcast(pubKey, target) }, timerMs(ms))
        target.timer.unref?.()
      }

      function retry(pubKey, target) {
        if (target.timer) return // a change came while this waits: the wait does not grow with every change
        later(pubKey, target, target.retryMs)
        target.retryMs = Math.min(target.retryMs * 2, MAX_RETRY_MS)
      }

      /**
       * Checked before every page. A peer that is not watched gets the list
       * only from `syncWith()`, and only with read access.
       */
      function mayHaveList(pubKey, target) {
        return target.watched || ctx.registry.checkAccess(pubKey, resource, 'read').allowed
      }

      function broadcast(pubKey, target) {
        if (!mayHaveList(pubKey, target)) return
        const wait = target.notBefore - Date.now()
        if (wait > 0) return later(pubKey, target, wait)
        send(pubKey, target).catch((err) => {
          log('manifest-sync:broadcast-failed', { bucketId, to: pubKey, error: err?.message || String(err) })
        })
      }

      /** Stop everything that waits for a peer. */
      function drop(target, reason) {
        clearTimeout(target.timer)
        clearTimeout(target.silence)
        for (const { settle } of target.waiting.values()) settle(false)
        for (const want of target.wanted) want.settle({ ok: false, reason })
      }

      const api = {
        bucketId,
        docId,
        /** Start broadcasting local/merged manifest changes to `pubKey`. */
        watch(pubKey) {
          targetFor(pubKey).watched = true
          ctx.emit('manifest-sync:watching', { bucketId, pubKey })
        },
        /** Stop broadcasting to `pubKey`. */
        unwatch(pubKey) {
          const target = targets.get(pubKey)
          targets.delete(pubKey)
          if (target) drop(target, 'the peer has no access any more')
          if (target?.watched) ctx.emit('manifest-sync:unwatching', { bucketId, pubKey })
        },
        /**
         * Send this bucket's current manifest state to one peer. Safe to call
         * repeatedly -- CRDT merge on the receiving end is idempotent.
         * Rejects if it cannot be sent. A peer that is not watched needs
         * read access; without it: `code: 'MANIFEST_SYNC_NO_ACCESS'`.
         * @param {string} pubKey
         * @param {object} [opts]
         * @param {boolean} [opts.missingOnly] - Leave out what `pubKey` has confirmed.
         * @returns {Promise<void>}
         */
        async syncWith(pubKey, { missingOnly = false } = {}) {
          const target = targetFor(pubKey)
          if (!mayHaveList(pubKey, target)) {
            targets.delete(pubKey)
            throw Object.assign(new Error('manifest-sync: the peer has no read access, so it is not sent the object list'), { code: 'MANIFEST_SYNC_NO_ACCESS' })
          }
          if (!missingOnly) target.confirmed.clear()
          await send(pubKey, target)
        },
        stored,
      }

      if (typeof onReady === 'function') onReady(api)

      return {
        api,
        teardown() {
          closed = true
          early.close()
          unsubscribeRevocations?.()
          for (const target of targets.values()) drop(target, 'the store was closed')
          unsubscribeLocal()
          unsubscribeBroadcast()
          unsubscribeIncoming()
        },
      }
    },
  }
}

export { DEFAULT_ENVELOPE_TYPE }

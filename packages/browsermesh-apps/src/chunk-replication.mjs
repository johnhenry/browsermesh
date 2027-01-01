/**
 * chunk-replication.mjs -- Phase G of the mesh-native-services plan
 * ("CloudStorage: S3-like object storage"): moves actual ciphertext CHUNK
 * BYTES between peers, closing the gap Phases E/F deliberately left open --
 * Phase F (`manifest-sync.mjs`) replicates the manifest CRDT (the
 * `{chunks: [{cid, iv}], ...}` pointer), and Phase E (`key-distribution.mjs`)
 * delivers the bucket's symmetric key, but neither phase ever moves the
 * chunk-store bytes a manifest entry's `cid`s point at. A peer that receives
 * a manifest entry via Phase F (or is designated a replica but was offline
 * when a `put()` happened) has a pointer to content it does not yet hold.
 * This file is what actually moves those bytes.
 *
 * Built as a `MeshService` (Phase C, `mesh-service.mjs`), following
 * `manifest-sync.mjs`/`key-distribution.mjs` as the closest precedents: wire
 * payloads travel over `ctx.onIncomingData()`/`ctx.sendTo()`, filtered by
 * `envelope.type` (default `'chunk-replication'`), on the SAME dispatch bus
 * every other `MeshService` in this family uses.
 *
 * ---------------------------------------------------------------------------
 * IMPORTANT DEVIATION FROM THE PLAN'S ORIGINAL TEXT (read this first):
 *
 * The plan's own Phase G section says to "investigate peer-files.mjs's
 * existing FileClient/PeerSession-based transfer machinery first for a
 * server-side counterpart to extend". That investigation happened (tracked
 * as github.com/johnhenry/browsermesh issue #84) and found that
 * `peer-files.mjs`/`PeerSession`/`SessionManager` form an ENTIRELY SEPARATE,
 * unwired session architecture that the real `PeerNode` composition root
 * (which every phase A-F of this plan builds on, and every real caller of
 * `createMeshNode()`/`attachService()` uses) never touches -- there is no
 * live bridge from a `PeerNode`'s sessions to a `PeerSession`. Building this
 * phase on top of `PeerSession`/`FileClient` would require first solving
 * issue #84's much larger "bridge two independent session architectures"
 * problem, which is explicitly out of scope for this phase. This file
 * therefore builds BOTH the control-plane and the data-plane directly on
 * `PeerNode.sendTo()`/`onIncomingData()` (via `ctx.sendTo()`/
 * `ctx.onIncomingData()`), the exact same mechanism every other phase in
 * this plan (C through F) already uses -- not a new bespoke transport, and
 * not `PeerSession`.
 *
 * ---------------------------------------------------------------------------
 * TRANSPORT DESIGN: one `sendTo()` call per chunk, not a smaller-frame
 * streaming protocol.
 *
 * One message between peers can be at most 262,144 bytes (a WebRTC data
 * channel, in Node and in Chromium; `internal/link-limits.mjs`).
 * `CloudStorageBackend` stores chunks of 128 KiB, which encrypted, as base64
 * and in JSON make a message of about 175,000 bytes. So a chunk goes out in one
 * `ctx.sendTo()` call (`chunk-push` for eager replication,
 * `chunk-fetch-response` for lazy pull).
 *
 *   - Chunks stored by a release up to 0.31.0 are up to 256 KiB and do not fit
 *     (#561). They are sent in parts, to a peer that says it can put them
 *     together (`parts: true` in its `chunk-fetch-request`). The CID is checked
 *     over the whole chunk, so nothing about it or its manifest entry changes.
 *     Any other peer gets an `error` answer at once if the send fails.
 *   - `replicatePut()` has at most `PUSH_WINDOW` chunks on the way to a peer,
 *     so that a large object does not overflow the send buffer of a link (4 MiB
 *     on a wsh link, 16 MiB in Chromium). All puts share that limit and take
 *     turns. If `put()` has answered before all is sent, the rest is still
 *     sent. A target whose send fails, or that acknowledges nothing for
 *     `STALL_MS`, is given up for that object.
 *   - Con: base64 inflates the wire size by ~33%.
 *   - This is fine as a v1: none of the OTHER phases' contracts (the
 *     durability flag's shape, the manifest CRDT, the GrantLog) depend on
 *     HOW bytes moved. A future revision (raw binary WebRTC datachannel
 *     frames instead of base64-in-JSON, real backpressure/windowing,
 *     resumable transfer) can replace this file's internals without
 *     touching any other phase.
 *
 * ---------------------------------------------------------------------------
 * Wire protocol -- six message kinds sharing one envelope `type` (default
 * `'chunk-replication'`), every message scoped to one `bucketId`:
 *
 *   Eager push (writer -> admin-designated replica), fired from the
 *   `CloudStorageBackend.setReplicationHook()` hook this service installs,
 *   itself invoked by `#opPut()` after the local write is already durable:
 *     `{ type, bucketId, kind: 'chunk-push', requestId, cid, data }`
 *       -- `data` is base64 ciphertext for one chunk.
 *     `{ type, bucketId, kind: 'replicate-ack', requestId, cid }`
 *       -- sent back by the replica once `putChunkRaw()` verifies and
 *          stores the chunk.
 *
 *   Lazy pull / read-repair, step 1 (broadcast "who has X"):
 *     `{ type, bucketId, kind: 'chunk-have-query', queryId, cid }`
 *     `{ type, bucketId, kind: 'chunk-have-response', queryId, cid, has: true }`
 *       -- a peer that does NOT have the chunk stays silent (see "Known
 *          limitation" below) rather than sending a negative response;
 *          the requester's `askWhoHas()` simply times out if nobody answers.
 *
 *   Lazy pull / read-repair, step 2 (fetch from a peer that answered "have"):
 *     `{ type, bucketId, kind: 'chunk-fetch-request', requestId, cid, parts: true }`
 *       -- `parts`: the sender can put a chunk together that comes in parts.
 *     `{ type, bucketId, kind: 'chunk-fetch-response', requestId, cid, data }`
 *       -- or `{ ..., error }` instead of `data`: 'unauthorized', 'not found',
 *          or why it could not be sent.
 *       -- or, for a chunk too large for one message, several of them with
 *          `part` (from 0) and `parts` (how many), in any order.
 *
 * None of these messages carry a signature. This matches `manifest-sync.mjs`'s
 * own established precedent (its module doc comment's "Known, deliberate
 * limitation" section): the trust boundary is the connection-authenticated
 * `fromPubKey` `ctx.onIncomingData()` already supplies (established at
 * session/transport level), not an additional per-message signature layer.
 * What IS cryptographically verified is the CHUNK CONTENT itself --
 * `CloudStorageBackend.putChunkRaw()` (Phase G's own addition to that file)
 * recomputes the CID from received bytes and refuses to store anything that
 * doesn't hash to the CID it was sent under, so a chunk's *integrity* is
 * verified independent of who relayed it, exactly the property content-
 * addressing is supposed to buy.
 *
 * ---------------------------------------------------------------------------
 * AUTHORIZATION on every chunk transfer (this phase's core security
 * property, mirroring `manifest-sync.mjs`'s "gate before merge/serve, never
 * after" discipline):
 *
 *   - `chunk-push` (inbound, we are a designated replica receiving pushed
 *     content): the sender must currently hold `s3:<bucketId>:write` --
 *     accepting arbitrary ciphertext from a peer with no write access would
 *     let anyone plant content in this bucket's chunk store under a CID of
 *     their choosing (content-addressing prevents CID *spoofing*, not
 *     unauthorized *origination*).
 *   - `chunk-have-query` / `chunk-fetch-request` (inbound, someone wants to
 *     know about or download a chunk): the sender must currently hold
 *     `s3:<bucketId>:read` -- checked via `registry.checkAccess()` BEFORE
 *     `hasChunkRaw()`/`getChunkRaw()` is ever consulted, so an unauthorized
 *     peer cannot even confirm a chunk exists, let alone download it, even
 *     if it somehow learned a valid CID from elsewhere (e.g. a leaked
 *     manifest snapshot).
 *
 * Known, deliberate limitation (silence-on-"don't have it", stated
 * explicitly rather than left implicit): `chunk-have-query` never sends a
 * negative response -- both "you're unauthorized" and "I don't have it"
 * look identical to the requester (silence). This is intentional: an
 * unauthorized peer probing for a chunk's existence should not be able to
 * distinguish "denied" from "not found" (that distinction itself would leak
 * information about the bucket's replica topology to someone with no access
 * at all). The requester's `askWhoHas()` is timeout-bounded regardless (see
 * "Never hangs" below), so this costs latency, not correctness.
 *
 * ---------------------------------------------------------------------------
 * DURABILITY CONTRACT (`put()`'s `{durability, replicatedTo}`, the plan's
 * explicit, non-negotiable choice -- restated here because this file is
 * what actually computes it):
 *
 * `replicatePut()` (installed as `CloudStorageBackend`'s replication hook)
 * is invoked by `#opPut()` AFTER the local encrypted write is already
 * durable -- it can never make `put()` fail, and its own timeout
 * (`replicationTimeoutMs`, default 2000ms -- see the constant's own doc
 * comment for the reasoning) bounds how long `put()`'s response is ever
 * delayed. `durability` is `'replicated'` if `replicatedTo` (peers that
 * fully acknowledged EVERY chunk of this write AND confirmed the object's
 * entry in their list, see `entryStored`) is non-empty, `'local-only'`
 * otherwise, with a `reason` -- including the case where there are zero currently-connected
 * `replica`-scoped peers at all, which returns immediately without waiting
 * out the timeout (nothing to wait for).
 *
 * ---------------------------------------------------------------------------
 * LAZY PULL / READ-REPAIR (`fetchChunk()`/`syncMissingChunks()`, exposed on
 * this service's `api`):
 *
 * `fetchChunk(cid)` is the mechanism this phase provides; deciding WHEN to
 * call it (e.g. a `get()` that finds a manifest entry but a missing chunk)
 * is deliberately left to a higher layer -- the plan's own Phase H
 * ("falls back to a remote peer request... when content isn't held
 * locally") is explicitly where that wiring belongs, not here. This keeps
 * this phase's scope to "provide the mechanism", matching how Phase F
 * provides manifest merge and Phase E provides key delivery without either
 * of those phases deciding when the application calls `get()`.
 *
 * `syncMissingChunks()` is the "reconnecting designated replica catching
 * up" case: it walks the current manifest snapshot, collects every
 * referenced (non-tombstoned) CID, and calls `fetchChunk()` for anything
 * missing locally -- best-effort, never throws (a single unreachable chunk
 * is logged and skipped, not fatal to the rest of the sweep). Like
 * `fetchChunk()` itself, WHEN to call this (on reconnect, on being granted
 * `replica`, on a timer) is a caller/integration decision, not decided here.
 *
 * Both never hang: `askWhoHas()` and `fetchFrom()` are both timeout-bounded
 * (`haveQueryTimeoutMs` / `fetchTimeoutMs`, counted from the last data of a
 * peer with access to the bucket, a limited number of times), one chunk takes
 * at most `fetchTotalMs` in all, and `fetchChunk()` throws a
 * plain `Error` -- never leaves a caller waiting forever -- when either no
 * peer answers "have" at all, or every peer that claimed to have it fails
 * to actually deliver it.
 *
 * ---------------------------------------------------------------------------
 * Observability events (`ctx.emit()`, Phase 1 of the mesh-KV-and-
 * observability plan -- see `mesh-service.mjs`'s module doc comment for the
 * full convention this follows). Five curated events, not a mechanical
 * conversion of this file's `onLog` calls:
 *
 *   - `chunk-replication:chunk-replicated` `{bucketId, cids, replicatedTo}`
 *     -- one `replicatePut()` call finished with `durability: 'replicated'`
 *     (at least one designated replica has the whole object, in time).
 *   - `chunk-replication:object-replicated` `{bucketId, key, cids, to}` -- one
 *     replica has the whole object, also after `put()` has answered.
 *   - `chunk-replication:read-repair` `{bucketId, cid, from}` -- a missing
 *     chunk was successfully fetched from a peer via lazy pull
 *     (`fetchChunk()`), the mechanism `syncMissingChunks()`/a `get()` miss
 *     both rely on.
 *   - `chunk-replication:push-rejected` `{bucketId, from, cid}` -- an
 *     inbound `chunk-push` was refused because the sender did not currently
 *     hold `write` on this bucket -- the core security property this file's
 *     "AUTHORIZATION on every chunk transfer" section describes.
 *   - `chunk-replication:fetch-exhausted` `{bucketId, cid}` -- `fetchChunk()`
 *     gave up on a cid because either nobody answered "have" or every
 *     responder failed to actually deliver it.
 *
 * No browser-only imports at module level.
 */

import { randomRequestId } from './internal/secure-id.mjs'
import { MAX_LINK_MESSAGE_BYTES, SEAL_BYTES, STORED_CHUNK_BYTES } from './internal/link-limits.mjs'
import { remoteErrorText } from './internal/remote-error.mjs'
import { afterGrants } from './internal/after-grants.mjs'
import { createReplicaCatchUp } from './internal/replica-catch-up.mjs'
import { timerMs } from './internal/timer-ms.mjs'

/** Default `envelope.type` used to route chunk-replication payloads on the shared `onIncomingData()` bus. */
const DEFAULT_ENVELOPE_TYPE = 'chunk-replication'

/**
 * How long `replicatePut()` waits for admin-designated replica peers to
 * acknowledge a push before giving up and reporting whatever subset (if
 * any) actually confirmed in time. Chosen as "long enough for a real
 * WebRTC/loopback round trip of a few chunks under ordinary
 * load, short enough that a `put()` call feels responsive rather than
 * hung" -- this is a starting default, not a tuned constant; callers with
 * different latency/throughput expectations should override it via
 * `createChunkReplicationService({ replicationTimeoutMs })`.
 */
const DEFAULT_REPLICATION_TIMEOUT_MS = 2000

/** How long `askWhoHas()` takes "have" responses. The first one is used at once; the time matters only if no peer has the chunk, or the ones that say so do not deliver it. While a peer that was asked sends data, see `limit()`. */
const DEFAULT_HAVE_QUERY_TIMEOUT_MS = 1500

/** How long `fetchFrom()` waits for one specific peer's `chunk-fetch-response` before treating that peer as unreachable and (in `fetchChunk()`) trying the next candidate. It counts from the last data of that peer, see `limit()`. */
const DEFAULT_FETCH_TIMEOUT_MS = 3000

/** How long one `fetchChunk()` takes at most, whatever arrives meanwhile. */
const DEFAULT_FETCH_TOTAL_MS = 30_000

// ---------------------------------------------------------------------------
// Base64 helpers -- deliberately duplicated rather than shared, matching
// this family's established convention of small, self-contained per-file
// helpers (see cloud-storage-backend.mjs's / key-distribution.mjs's own
// identical duplication).
// ---------------------------------------------------------------------------

/** @param {Uint8Array} bytes @returns {string} */
function toBase64(bytes) {
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64')
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin)
}

/** @param {Uint8Array[]} list @returns {Uint8Array} */
function concat(list) {
  const out = new Uint8Array(list.reduce((n, b) => n + b.length, 0))
  let at = 0
  for (const b of list) { out.set(b, at); at += b.length }
  return out
}

/** @param {string} str @returns {Uint8Array} */
function fromBase64(str) {
  if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(str, 'base64'))
  const bin = atob(str)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return bytes
}

/** The largest ciphertext chunk this release stores, and so the largest that goes out in one message. */
const MAX_WHOLE_CHUNK_BYTES = STORED_CHUNK_BYTES + SEAL_BYTES

/** Most parts one chunk is accepted in. A chunk of an earlier release needs 2. */
const MAX_PARTS = 16

/** Chunks on the way to one replica, sent and not yet acknowledged, of all puts together. */
const PUSH_WINDOW = 8

/** Messages that are refused if the sender has no access. */
const NEEDS_ACCESS = new Set(['chunk-push', 'chunk-have-query', 'chunk-fetch-request'])

/** A replica that acknowledges nothing for this long is given up. `put()` does not wait for it. */
const STALL_MS = 30_000

/** How many "who has it" questions are open to one replica at a time, see `whichHas()`. */
const HAVE_WINDOW = 256

/** A chunk is lost when this many that were sent after it, or with it, are acknowledged and it is not. */
const LOST_AFTER = 4 * PUSH_WINDOW

/** @param {string} bucketId @returns {string} The scope-grammar resource string GrantLog/PeerRegistry expect (`s3:<bucketId>`). */
function resourceFor(bucketId) {
  return `s3:${bucketId}`
}

// ---------------------------------------------------------------------------
// createChunkReplicationService
// ---------------------------------------------------------------------------

/**
 * Build a `MeshService` descriptor (`mesh-service.mjs`, Phase C) that
 * replicates one bucket's chunk-store bytes -- both eager push-to-replicas
 * (installed as `cloudStorageBackend`'s replication hook, driving `put()`'s
 * `{durability, replicatedTo}`) and lazy pull/read-repair (`api.fetchChunk()`/
 * `api.syncMissingChunks()`). See this file's module doc comment for the
 * full protocol/authorization/durability writeup.
 *
 * @param {object} opts
 * @param {string} opts.bucketId - Bucket identifier. The ACL resource
 *   checked is `s3:<bucketId>`, matching `manifest-sync.mjs`/`grant-log.mjs`.
 * @param {import('./cloud-storage-backend.mjs').CloudStorageBackend} opts.cloudStorageBackend
 *   Must expose `hasChunkRaw()`/`getChunkRaw()`/`putChunkRaw()`/
 *   `setReplicationHook()`/`getManifestSnapshot()` (Phase G's own additions
 *   plus Phase F's manifest-snapshot surface).
 * @param {string} [opts.envelopeType='chunk-replication']
 * @param {(peer: string, key: string, timestamp: number) => Promise<{ok: boolean, reason?: string}>} [opts.entryStored]
 *   Waits until `peer` has the object in its list (`stored()` of
 *   `createManifestSyncService()`'s API). A replica counts only then: without
 *   the entry it holds chunks that it cannot find. Without this option, the
 *   chunks alone count.
 * @param {boolean} [opts.catchUp=false] - Send a replica later what `put()` could not send it: when it connects, when `api.catchUp()`
 *   is called, and again after a failure (`internal/replica-catch-up.mjs`). Only objects that this node stored itself.
 * @param {(from: string) => Promise<void>|null} [opts.grantsPending] - `pending()` of `createGrantLogService()`'s API: what a peer sends or asks
 *   for waits for the grants that arrived before it.
 * @param {number} [opts.replicationTimeoutMs=2000] - See `DEFAULT_REPLICATION_TIMEOUT_MS`'s doc comment.
 * @param {number} [opts.haveQueryTimeoutMs=1500] - See `DEFAULT_HAVE_QUERY_TIMEOUT_MS`'s doc comment.
 * @param {number} [opts.fetchTimeoutMs=3000] - See `DEFAULT_FETCH_TIMEOUT_MS`'s doc comment.
 * @param {number} [opts.fetchTotalMs=30000] - See `DEFAULT_FETCH_TOTAL_MS`'s doc comment. Never less than the two above.
 * @param {Function} [opts.onLog]
 * @returns {import('./mesh-service.mjs').MeshService}
 */
export function createChunkReplicationService({
  bucketId,
  cloudStorageBackend,
  envelopeType = DEFAULT_ENVELOPE_TYPE,
  replicationTimeoutMs = DEFAULT_REPLICATION_TIMEOUT_MS,
  haveQueryTimeoutMs = DEFAULT_HAVE_QUERY_TIMEOUT_MS,
  fetchTimeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  fetchTotalMs = DEFAULT_FETCH_TOTAL_MS,
  entryStored,
  catchUp = false,
  grantsPending,
  onLog,
} = {}) {
  if (!bucketId || typeof bucketId !== 'string') {
    throw new Error('createChunkReplicationService: bucketId is required and must be a non-empty string')
  }
  if (!cloudStorageBackend ||
    typeof cloudStorageBackend.hasChunkRaw !== 'function' ||
    typeof cloudStorageBackend.getChunkRaw !== 'function' ||
    typeof cloudStorageBackend.putChunkRaw !== 'function' ||
    typeof cloudStorageBackend.setReplicationHook !== 'function') {
    throw new Error('createChunkReplicationService: cloudStorageBackend is required (a CloudStorageBackend instance with Phase G raw-chunk methods)')
  }

  const resource = resourceFor(bucketId)
  const log = onLog || (() => {})

  return {
    name: `chunk-replication:${bucketId}`,

    attach(peerNode, ctx) {
      /** Unguessable id for correlating a request/query with its eventual response(s). */
      const nextRequestId = randomRequestId

      /**
       * @type {Map<string, {inFlight: Map<string, number>, sending: Promise<void>, users: number, acks: number, lastSign: number, wake: Set<() => void>}>}
       * replica -> the chunks on the way to it (with the number of `acks` when
       * each was sent), see `pushTo()`.
       */
      const lanes = new Map()
      let detached = false

      /**
       * @type {Map<string, {asked: Set<string>, has: (pubKey: string) => void}>}
       * queryId -> in-flight "who has X" tracking, see `askWhoHas()`.
       */
      const pendingHaveQueries = new Map()

      /**
       * @type {Map<string, {peer: string, cid: string, resolve: (bytes: Uint8Array) => void, reject: (err: Error) => void, limit: {stop: () => void}}>}
       * requestId -> in-flight chunk-fetch tracking, see `fetchFrom()`.
       */
      const pendingFetches = new Map()

      /** cid -> the `fetchChunk()` calls that wait for it, for when it comes by a push. @type {Map<string, Set<(bytes: Uint8Array) => void>>} */
      const awaited = new Map()

      /** The errors of requests that the peer answered with "not found". @type {WeakSet<Error>} */
      const notFound = new WeakSet()

      /** The `fetchChunk()` calls under way: ends each when the store is closed. @type {Set<() => void>} */
      const searches = new Set()

      /** @type {Set<{peers: Set<string>, ms: number, signs: Map<string, number>, end: () => void, timer: ReturnType<typeof setTimeout>}>} */
      const limits = new Set()

      /**
       * Call `end` after `ms`, unless `stop()` is called on the result before. An answer can wait behind chunks that the same peer is
       * pushing, so while one of `peers` sends data the time starts anew (then `fetchTimeoutMs`, if that is longer). But only
       * `LOST_AFTER` times per peer: no more than that can be ahead of an answer.
       */
      function limit(peers, ms, end) {
        const wait = { peers: new Set(peers), ms: Math.max(ms, fetchTimeoutMs), signs: new Map(), end, timer: setTimeout(end, timerMs(ms)) }
        limits.add(wait)
        return { stop() { clearTimeout(wait.timer); limits.delete(wait) } }
      }

      /** Data has come from a peer. It gives more time only if the peer has access to the bucket: anybody can send something that looks like an answer. */
      function dataFrom(pubKey) {
        if (!hasAccess(pubKey)) return
        for (const wait of limits) {
          const signs = (wait.signs.get(pubKey) ?? 0) + 1
          if (!wait.peers.has(pubKey) || signs > LOST_AFTER) continue
          wait.signs.set(pubKey, signs)
          clearTimeout(wait.timer)
          wait.timer = setTimeout(wait.end, timerMs(wait.ms))
        }
      }

      /** Whether this node knows of any access of the peer to the bucket. */
      function hasAccess(pubKey) {
        return ['read', 'write', 'replica'].some((action) => ctx.registry.checkAccess(pubKey, resource, action).allowed)
      }

      /** @returns {string[]} Every peer this node's own registry currently considers connected. */
      function connectedPeers() {
        return ctx.registry.listPeers()
          .filter((p) => p && (p.status === 'connected' || p.status === 'authenticated'))
          .map((p) => p.fingerprint)
          .filter(Boolean)
      }

      /** @param {string} action @returns {string[]} Currently-connected peers holding `s3:<bucketId>:<action>`. */
      function connectedPeersWithAccess(action) {
        return connectedPeers().filter((pubKey) => ctx.registry.checkAccess(pubKey, resource, action).allowed)
      }

      // -----------------------------------------------------------------
      // Inbound dispatch
      // -----------------------------------------------------------------
      const whenGrantsAreKnown = afterGrants(grantsPending, (from) => log('chunk-replication:message-dropped', { bucketId, from, reason: 'too many wait for a grant that is being checked' }))
      const handlers = {
        'chunk-push': handleChunkPush,
        'replicate-ack': handleReplicateAck,
        'chunk-have-query': handleHaveQuery,
        'chunk-have-response': handleHaveResponse,
        'chunk-fetch-request': handleFetchRequest,
        'chunk-fetch-response': handleFetchResponse,
      }

      const unsubscribe = ctx.onIncomingData(envelopeType, (fromPubKey, msg) => {
        if (!msg || msg.bucketId !== bucketId || typeof msg.kind !== 'string') return
        const handler = handlers[msg.kind]
        if (!handler) return
        const handle = () => {
          if (detached) return
          Promise.resolve(handler(fromPubKey, msg)).catch((err) => {
            log('chunk-replication:handler-error', { bucketId, kind: msg.kind, from: fromPubKey, error: err?.message || String(err) })
          })
        }
        if (NEEDS_ACCESS.has(msg.kind)) whenGrantsAreKnown(fromPubKey, handle)
        else handle()
      })

      // -----------------------------------------------------------------
      // Receiving a pushed chunk (we are a designated replica)
      // -----------------------------------------------------------------

      /** @param {string} fromPubKey @param {object} msg */
      async function handleChunkPush(fromPubKey, msg) {
        if (!ctx.registry.checkAccess(fromPubKey, resource, 'write').allowed) {
          log('chunk-replication:reject-unauthorized-push', { bucketId, from: fromPubKey, cid: msg.cid })
          ctx.emit('chunk-replication:push-rejected', { bucketId, from: fromPubKey, cid: msg.cid })
          return
        }
        if (typeof msg.cid !== 'string' || typeof msg.data !== 'string') return

        try {
          const bytes = fromBase64(msg.data)
          await cloudStorageBackend.putChunkRaw(msg.cid, bytes) // refuses bytes with another hash
          dataFrom(fromPubKey)
          for (const arrived of awaited.get(msg.cid) ?? []) arrived(bytes)
        } catch (err) {
          log('chunk-replication:push-store-failed', { bucketId, from: fromPubKey, cid: msg.cid, error: err?.message || String(err) })
          return
        }

        try {
          await ctx.sendTo(fromPubKey, envelopeType, { bucketId, kind: 'replicate-ack', requestId: msg.requestId, cid: msg.cid })
        } catch (err) {
          log('chunk-replication:ack-send-failed', { bucketId, to: fromPubKey, cid: msg.cid, error: err?.message || String(err) })
        }
      }

      /** @param {string} fromPubKey @param {object} msg */
      function handleReplicateAck(fromPubKey, msg) {
        const lane = lanes.get(fromPubKey)
        if (!lane?.inFlight.delete(`${msg.requestId}/${msg.cid}`)) return
        lane.lastSign = Date.now()
        lane.acks += 1
        wake(lane)
      }

      // -----------------------------------------------------------------
      // "who has cid X" query/response (lazy pull, step 1)
      // -----------------------------------------------------------------

      /** @param {string} fromPubKey @param {object} msg */
      async function handleHaveQuery(fromPubKey, msg) {
        if (typeof msg.cid !== 'string' || typeof msg.queryId !== 'string') return
        // Unauthorized peers get silence, identical to "don't have it" --
        // see module doc comment's "Known, deliberate limitation" section.
        if (!ctx.registry.checkAccess(fromPubKey, resource, 'read').allowed) return

        const has = await cloudStorageBackend.hasChunkRaw(msg.cid)
        if (!has) return

        await ctx.sendTo(fromPubKey, envelopeType, { bucketId, kind: 'chunk-have-response', queryId: msg.queryId, cid: msg.cid, has: true }).catch((err) => {
          log('chunk-replication:have-response-send-failed', { bucketId, to: fromPubKey, cid: msg.cid, error: err?.message || String(err) })
        })
      }

      /**
       * @param {string} fromPubKey @param {object} msg
       */
      function handleHaveResponse(fromPubKey, msg) {
        const pending = pendingHaveQueries.get(msg.queryId)
        if (!pending || !msg.has) return
        if (!pending.asked.has(fromPubKey)) return // only a peer that was asked can answer
        pending.has(fromPubKey)
      }

      // -----------------------------------------------------------------
      // Chunk fetch request/response (lazy pull, step 2)
      // -----------------------------------------------------------------

      /** @param {string} fromPubKey @param {object} msg */
      async function handleFetchRequest(fromPubKey, msg) {
        if (typeof msg.cid !== 'string' || typeof msg.requestId !== 'string') return

        if (!ctx.registry.checkAccess(fromPubKey, resource, 'read').allowed) {
          log('chunk-replication:reject-unauthorized-fetch', { bucketId, from: fromPubKey, cid: msg.cid })
          await ctx.sendTo(fromPubKey, envelopeType, { bucketId, kind: 'chunk-fetch-response', requestId: msg.requestId, cid: msg.cid, error: 'unauthorized' }).catch(() => {})
          return
        }

        const bytes = await cloudStorageBackend.getChunkRaw(msg.cid)
        if (!bytes) {
          await ctx.sendTo(fromPubKey, envelopeType, { bucketId, kind: 'chunk-fetch-response', requestId: msg.requestId, cid: msg.cid, error: 'not found' }).catch(() => {})
          return
        }

        const answer = { bucketId, kind: 'chunk-fetch-response', requestId: msg.requestId, cid: msg.cid }
        const parts = msg.parts === true ? Math.ceil(bytes.length / MAX_WHOLE_CHUNK_BYTES) : 1
        try {
          for (let part = 0; part < parts; part++) {
            const data = toBase64(parts === 1 ? bytes : bytes.subarray(part * MAX_WHOLE_CHUNK_BYTES, (part + 1) * MAX_WHOLE_CHUNK_BYTES))
            await ctx.sendTo(fromPubKey, envelopeType, parts === 1 ? { ...answer, data } : { ...answer, part, parts, data }, { channel: 'bulk' })
          }
        } catch (err) {
          log('chunk-replication:fetch-response-send-failed', { bucketId, to: fromPubKey, cid: msg.cid, error: err?.message || String(err) })
          // Say so, or the other side waits for its timeout.
          const error = bytes.length > MAX_WHOLE_CHUNK_BYTES
            ? `the chunk has ${bytes.length} bytes, too many for one message (at most ${MAX_LINK_MESSAGE_BYTES} bytes with its encoding)`
            : 'the chunk could not be sent'
          await ctx.sendTo(fromPubKey, envelopeType, { ...answer, error }).catch(() => {})
        }
      }

      /** @param {string} fromPubKey @param {object} msg */
      function handleFetchResponse(fromPubKey, msg) {
        if (typeof msg.data === 'string') dataFrom(fromPubKey) // also when a push was faster and nobody waits for it any more
        const pending = pendingFetches.get(msg.requestId)
        if (!pending) return
        if (pending.peer !== fromPubKey) return // only the peer the request went to can answer it
        let data = msg.data
        if (!msg.error && msg.parts !== undefined) {
          const { part, parts } = msg
          const known = pending.parts ??= { count: parts, data: new Map() }
          if (Number.isInteger(parts) && parts > 1 && parts <= MAX_PARTS && parts === known.count &&
            Number.isInteger(part) && part >= 0 && part < parts && typeof data === 'string') {
            known.data.set(part, data)
            if (known.data.size < parts) return
            data = Array.from({ length: parts }, (_, i) => known.data.get(i))
          } else {
            data = undefined
          }
        }
        pendingFetches.delete(msg.requestId)
        pending.limit.stop()

        if (msg.error) {
          const err = new Error(`chunk-replication: fetch of ${pending.cid} from ${fromPubKey} failed: ${remoteErrorText(msg.error)}`)
          if (msg.error === 'not found') notFound.add(err)
          pending.reject(err)
          return
        }
        let bytes = null
        try {
          if (Array.isArray(data)) bytes = concat(data.map(fromBase64))
          else if (typeof data === 'string') bytes = fromBase64(data)
        } catch { /* not base64: a browser throws */ }
        if (bytes) pending.resolve(bytes)
        else pending.reject(new Error(`chunk-replication: malformed fetch response from ${fromPubKey}`))
      }

      // -----------------------------------------------------------------
      // Eager push -- the replication hook CloudStorageBackend.put() awaits.
      // -----------------------------------------------------------------

      /** The lane to a replica: one for all puts, so that they share `PUSH_WINDOW`. */
      function laneFor(target) {
        let lane = lanes.get(target)
        if (!lane) {
          lane = { inFlight: new Map(), sending: Promise.resolve(), users: 0, acks: 0, lastSign: 0, wake: new Set() }
          lanes.set(target, lane)
        }
        return lane
      }

      function wake(lane) {
        for (const resolve of lane.wake) resolve()
        lane.wake.clear()
      }

      /**
       * Wait until `ready()`. Throws if the replica acknowledges nothing at
       * all for `STALL_MS`, or many later chunks but not one of `mine`.
       */
      async function until(lane, mine, ready) {
        while (!ready()) {
          if (mine.some((id) => lane.acks - lane.inFlight.get(id) >= LOST_AFTER)) throw new Error('a chunk was not acknowledged')
          const left = lane.lastSign + STALL_MS - Date.now()
          if (left <= 0) throw new Error(`no acknowledgement within ${STALL_MS}ms`)
          let timer
          await new Promise((resolve) => { lane.wake.add(resolve); timer = setTimeout(resolve, timerMs(left)) })
          clearTimeout(timer)
          if (detached) throw new Error('the store was closed')
        }
      }

      /**
       * Send `cids` to one replica. Puts take turns, and at most `PUSH_WINDOW`
       * chunks are on the way to a replica, whichever put they belong to.
       * @param {string} target
       * @param {string[]} cids
       * @param {string} requestId
       * @returns {Promise<void>} Once it has acknowledged every one.
       * @throws {Error} At the first one that cannot be sent, or when the replica acknowledges nothing for `STALL_MS`.
       */
      async function pushTo(target, cids, requestId) {
        const lane = laneFor(target)
        lane.users += 1
        const mine = cids.map((cid) => `${requestId}/${cid}`)
        try {
          const sending = lane.sending.then(async () => {
            for (const [i, cid] of cids.entries()) {
              await until(lane, mine, () => lane.inFlight.size < PUSH_WINDOW)
              const bytes = await cloudStorageBackend.getChunkRaw(cid)
              if (detached) throw new Error('the store was closed')
              if (!bytes) throw new Error(`chunk ${cid} is not held here`)
              // It may have waited for its turn for a while.
              if (!ctx.registry.checkAccess(target, resource, 'replica').allowed) throw new Error('the peer is not a replica any more')
              if (lane.inFlight.size === 0) lane.lastSign = Date.now()
              lane.inFlight.set(mine[i], lane.acks)
              await ctx.sendTo(target, envelopeType, { bucketId, kind: 'chunk-push', requestId, cid, data: toBase64(bytes) }, { channel: 'bulk' })
            }
          })
          lane.sending = sending.catch(() => {})
          await sending
          await until(lane, mine, () => !mine.some((id) => lane.inFlight.has(id)))
        } finally {
          for (const id of mine) lane.inFlight.delete(id)
          wake(lane)
          lane.users -= 1
          if (lane.users === 0) lanes.delete(target)
        }
      }

      /**
       * @param {{key: string, entry: {chunks: Array<{cid: string, iv: string}>}, timestamp: number}} info
       * @returns {Promise<{durability: 'local-only'|'replicated', replicatedTo: string[], reason?: string}>}
       */
      async function replicatePut({ key, entry, timestamp }) {
        const targets = connectedPeersWithAccess('replica')
        const cids = [...new Set((entry?.chunks || []).map((c) => c?.cid).filter(Boolean))]
        if (targets.length === 0) {
          return { durability: 'local-only', replicatedTo: [], reason: 'no replica is connected' }
        }

        const requestId = nextRequestId()
        const complete = []
        lateData?.putBegins(key, timestamp)
        /** @type {Map<string, string>} replica -> why it does not have the object */
        const reasons = new Map(targets.map((target) => [target, `not confirmed within ${replicationTimeoutMs}ms, and still being sent`]))
        const replicateTo = async (target) => {
          const listed = async () => {
            const res = entryStored ? await entryStored(target, key, timestamp) : { ok: true }
            if (!res.ok) throw new Error(res.reason)
          }
          // If the entry is not stored the answer is known, and the data is still sent.
          await Promise.all([listed(), pushTo(target, cids, requestId)])
          complete.push(target)
          lateData?.putConfirmed(target, key, timestamp)
          ctx.emit('chunk-replication:object-replicated', { bucketId, key, cids, to: target })
        }
        const all = Promise.all(targets.map((target) => replicateTo(target).catch((err) => {
          const reason = err?.message || String(err)
          reasons.set(target, reason)
          log('chunk-replication:push-failed', { bucketId, to: target, key, error: reason })
          return target
        }))).then((failed) => {
          lateData?.putEnds(key, timestamp)
          for (const target of failed) if (target) lateData?.putFailed(target, key, timestamp)
        })

        let timer
        await Promise.race([all, new Promise((resolve) => { timer = setTimeout(resolve, timerMs(replicationTimeoutMs)) })])
        clearTimeout(timer)

        const replicatedTo = [...complete] // what is complete later does not count
        if (replicatedTo.length > 0) {
          ctx.emit('chunk-replication:chunk-replicated', { bucketId, cids, replicatedTo })
          return { durability: 'replicated', replicatedTo }
        }
        return {
          durability: 'local-only',
          replicatedTo,
          reason: targets.map((target) => `${target}: ${reasons.get(target)}`).join('; '),
        }
      }

      cloudStorageBackend.setReplicationHook(replicatePut)

      // -----------------------------------------------------------------
      // What a replica missed is sent to it later
      // -----------------------------------------------------------------

      /** Which of `cids` the peer says it has. One that it lacks is met with silence: the answer is complete when nothing has come for `haveQueryTimeoutMs`. */
      async function whichHas(pubKey, cids) {
        const has = new Set()
        for (let at = 0; at < cids.length && !detached; at += HAVE_WINDOW) {
          const some = cids.slice(at, at + HAVE_WINDOW)
          const queries = new Map(some.map((cid) => [nextRequestId(), cid]))
          await new Promise((resolve, reject) => {
            let timer
            const over = () => { clearTimeout(timer); searches.delete(over); for (const queryId of queries.keys()) pendingHaveQueries.delete(queryId); resolve() }
            const wait = () => { clearTimeout(timer); timer = setTimeout(over, timerMs(haveQueryTimeoutMs)) }
            searches.add(over)
            wait()
            let open = some.length
            for (const [queryId, cid] of queries) {
              pendingHaveQueries.set(queryId, {
                asked: new Set([pubKey]),
                has() { if (!has.has(cid)) { has.add(cid); open -= 1; if (open === 0) over(); else wait() } },
              })
              ctx.sendTo(pubKey, envelopeType, { bucketId, kind: 'chunk-have-query', queryId, cid }).catch((err) => { reject(err); over() })
            }
          })
        }
        return has
      }

      const lateData = !catchUp ? null : createReplicaCatchUp({
        isReplica: (pubKey) => connectedPeersWithAccess('replica').includes(pubKey),
        async objects() {
          const { entries } = await cloudStorageBackend.getManifestSnapshot()
          return Object.entries(entries)
            .filter(([, reg]) => reg.nodeId === peerNode.podId && !reg.tombstone)
            .map(([key, reg]) => ({ key, timestamp: reg.timestamp, cids: [...new Set((reg.value?.chunks || []).map((c) => c?.cid).filter(Boolean))] }))
        },
        holds: (cid) => cloudStorageBackend.hasChunkRaw(cid),
        listed: async (pubKey, key, timestamp) => (entryStored ? entryStored(pubKey, key, timestamp) : { ok: true }),
        whichHas,
        push: (pubKey, cids) => pushTo(pubKey, cids, nextRequestId()),
        onComplete: (to, { key, cids }) => ctx.emit('chunk-replication:object-replicated', { bucketId, key, cids, to }),
        log: (event, data) => log(event, { bucketId, ...data }),
      })
      const handleConnect = (info) => { if (info?.fingerprint) lateData.connected(info.fingerprint) }
      if (lateData) {
        if (typeof peerNode.on === 'function') peerNode.on('peer:connect', handleConnect)
        else ctx.registry.onPeerConnect?.(handleConnect)
        for (const pubKey of connectedPeersWithAccess('replica')) lateData.start(pubKey)
      }

      // -----------------------------------------------------------------
      // Lazy pull / read-repair
      // -----------------------------------------------------------------

      /**
       * Broadcast "who has cid X" to every currently-connected peer, not just
       * ones this requester's own registry already believes hold a grant on
       * this bucket -- requiring the requester to already know who else is
       * authorized would be a real-world chicken-and-egg problem (that
       * knowledge only exists once the GrantLog has fully propagated).
       * Safety is unaffected: the actual gate is `handleHaveQuery()`'s own
       * `checkAccess()` on the RESPONDER's registry, and an unauthorized peer
       * that is asked just stays silent (see the module doc comment's "Known,
       * deliberate limitation" section).
       *
       * `waiting` are the peers that say they have it and are not `tried` yet;
       * answers count until `close()`. `offered` are all that said so. `done()`: no more answers are expected,
       * as everybody has been tried or `haveQueryTimeoutMs` is over.
       * @param {string} cid
       * @param {() => void} changed - Called when one of these may have changed.
       * @returns {{asked: Set<string>, offered: Set<string>, waiting: Set<string>, tried: Set<string>, done: () => boolean, close: () => void}}
       */
      function askWhoHas(cid, changed) {
        const asked = new Set(connectedPeers())
        const queryId = nextRequestId()
        const tried = new Set()
        const waiting = new Set()
        const offered = new Set()
        let ended = false
        const time = limit(asked, haveQueryTimeoutMs, () => { ended = true; time.stop(); changed() })
        pendingHaveQueries.set(queryId, { asked, has(pubKey) { offered.add(pubKey); if (!tried.has(pubKey)) waiting.add(pubKey); changed() } })
        for (const pubKey of asked) {
          ctx.sendTo(pubKey, envelopeType, { bucketId, kind: 'chunk-have-query', queryId, cid }).catch(() => {})
        }
        return {
          asked,
          offered,
          waiting,
          tried,
          done: () => ended || tried.size === asked.size,
          close() { time.stop(); pendingHaveQueries.delete(queryId) },
        }
      }

      /**
       * Request one specific chunk from one specific peer. Timeout-bounded;
       * never hangs.
       * @param {string} pubKey
       * @param {string} cid
       * @param {Promise<void>} over - Ends the wait: the chunk is here, or the time is up.
       * @returns {Promise<Uint8Array|undefined>} `undefined` after `over`.
       */
      async function fetchFrom(pubKey, cid, over) {
        const requestId = nextRequestId()
        return new Promise((resolve, reject) => {
          const time = limit([pubKey], fetchTimeoutMs, () => {
            time.stop()
            pendingFetches.delete(requestId)
            reject(new Error(`chunk-replication: fetch of ${cid} from ${pubKey} timed out after ${fetchTimeoutMs}ms`))
          })
          pendingFetches.set(requestId, { peer: pubKey, cid, resolve, reject, limit: time })
          over.then(() => {
            time.stop()
            pendingFetches.delete(requestId)
            resolve(undefined)
          })
          ctx.sendTo(pubKey, envelopeType, { bucketId, kind: 'chunk-fetch-request', requestId, cid, parts: true }).catch((err) => {
            time.stop()
            pendingFetches.delete(requestId)
            reject(err)
          })
        })
      }

      /**
       * Fetch and locally persist (via `putChunkRaw()`, which re-verifies
       * the CID) a chunk this peer doesn't hold, from whichever currently-
       * connected, authorized peer answers "have" and successfully delivers
       * it. Resolves immediately (no network round trip) if this peer
       * already holds the chunk. Throws a plain `Error` -- never hangs --
       * if nobody currently connected has it, or every responder fails to
       * actually deliver it. A chunk that arrives by a push meanwhile
       * counts as well.
       *
       * What a peer says need not be true, and a holder can be slow. So the
       * next holder is asked when one fails, after `fetchTimeoutMs` (sooner if
       * so many wait that the total would not do for all), or at once if it is
       * a better one: with known access, or one that has delivered before, and
       * not one that has kept this read waiting. Among those that have, one
       * that also delivered is better. Requests under way stay open,
       * and the first that delivers counts.
       * @param {string} cid
       * @param {{late?: Set<string>, delivered?: Set<string>, first?: string|null}} [seen] - What one read of several
       *   chunks has seen of the peers: give the same object, `{}` at first, to each call.
       * @returns {Promise<Uint8Array>}
       */
      async function fetchChunk(cid, seen = {}) {
        if (detached) throw closedError()
        const late = seen.late ??= new Set()
        const delivered = seen.delivered ??= new Set()
        const isGood = (pubKey) => !late.has(pubKey) && (delivered.has(pubKey) || hasAccess(pubKey))
        const rank = (pubKey) => (isGood(pubKey) ? 2 : delivered.has(pubKey) ? 1 : 0)
        /** The best of them, the first if several are as good. */
        const best = (peers) => [...peers].reduce((a, b) => (a === undefined || rank(b) > rank(a) ? b : a), undefined)

        /** What ended the search: `{ bytes }`, `{ error }`, or nothing when the time was up. */
        let result = null
        let isOver = false
        let end
        let wakeUp = () => {}
        const over = new Promise((resolve) => { end = (how) => { if (!isOver) { isOver = true; result = how; resolve(); wakeUp() } } })
        const arrived = (bytes) => end({ bytes })
        const stop = () => end({ error: closedError() })
        if (!awaited.has(cid)) awaited.set(cid, new Set())
        const calls = awaited.get(cid)
        calls.add(arrived)
        searches.add(stop)
        const total = Math.max(fetchTotalMs, haveQueryTimeoutMs, fetchTimeoutMs)
        const endAt = Date.now() + total
        const time = limit([], total, () => end(null))
        let holders = null
        try {
          const already = await cloudStorageBackend.getChunkRaw(cid)
          if (already) return already
          if (isOver && result) return outcome(result)

          holders = askWhoHas(cid, () => wakeUp())
          /** Who is being asked, and until when it had the time for itself. @type {Map<string, number>} */
          const open = new Map()
          let lastErr = null
          let nextAt = 0
          const ask = async (pubKey) => {
            holders.waiting.delete(pubKey)
            holders.tried.add(pubKey)
            const askedAt = Date.now()
            nextAt = askedAt + Math.min(fetchTimeoutMs, (endAt - askedAt) / (holders.waiting.size + 1))
            open.set(pubKey, nextAt)
            try {
              const bytes = await fetchFrom(pubKey, cid, over)
              if (!bytes || isOver) return
              await cloudStorageBackend.putChunkRaw(cid, bytes)
              if (isOver) return
              delivered.add(pubKey)
              seen.first = Date.now() - askedAt < haveQueryTimeoutMs ? pubKey : null
              ctx.emit('chunk-replication:read-repair', { bucketId, cid, from: pubKey })
              end({ bytes })
            } catch (err) {
              // Not its fault if it was asked without having said that it has this chunk.
              if (!notFound.has(err) || holders.offered.has(pubKey)) late.add(pubKey)
              lastErr = err
              if (Date.now() < open.get(pubKey)) nextAt = 0 // else the next one has had its turn already
              log('chunk-replication:fetch-attempt-failed', { bucketId, cid, from: pubKey, error: err?.message || String(err) })
            } finally {
              open.delete(pubKey)
              wakeUp()
            }
          }

          // Who has just delivered a chunk of the same read is asked without waiting for its word.
          if (holders.asked.has(seen.first) && isGood(seen.first)) ask(seen.first)
          while (!isOver) {
            const next = best(holders.waiting)
            const wait = nextAt - Date.now()
            if (next && (open.size === 0 || wait <= 0 || rank(next) > rank(best(open.keys())))) {
              for (const [pubKey, until] of open) if (until <= Date.now()) late.add(pubKey)
              ask(next)
              continue
            }
            if (open.size === 0 && holders.done()) break
            let timer
            await new Promise((resolve) => { wakeUp = resolve; if (next) timer = setTimeout(resolve, timerMs(wait)) })
            clearTimeout(timer)
          }
          if (result) return outcome(result)
          ctx.emit('chunk-replication:fetch-exhausted', { bucketId, cid })
          if (lastErr) throw lastErr
          throw new Error(isOver
            ? `chunk-replication: fetch of ${cid} timed out after ${total}ms`
            : `chunk-replication: no connected peer has chunk ${cid} for bucket ${bucketId}`)
        } finally {
          end(null)
          time.stop()
          holders?.close()
          searches.delete(stop)
          calls.delete(arrived)
          if (calls.size === 0 && awaited.get(cid) === calls) awaited.delete(cid)
        }
      }

      function outcome({ bytes, error }) {
        if (error) throw error
        return bytes
      }

      const closedError = () => new Error(`chunk-replication: the store for bucket ${bucketId} was closed`)

      /**
       * Walk the current manifest, fetching (via `fetchChunk()`) any
       * referenced, non-tombstoned chunk this peer doesn't hold locally yet.
       * Best-effort catch-up for a reconnecting designated replica, or any
       * authorized reader whose manifest sync arrived before the content
       * did -- never throws; a single unreachable/missing chunk is logged
       * and skipped rather than aborting the rest of the sweep.
       * @returns {Promise<{checked: number, fetched: number, failed: number}>}
       */
      async function syncMissingChunks() {
        const snapshot = await cloudStorageBackend.getManifestSnapshot()
        const entries = snapshot?.entries || {}
        const cids = new Set()
        for (const reg of Object.values(entries)) {
          if (!reg || reg.tombstone) continue
          for (const c of reg.value?.chunks || []) {
            if (c?.cid) cids.add(c.cid)
          }
        }

        let fetched = 0
        let failed = 0
        const seen = {}
        for (const cid of cids) {
          if (detached) break
          const has = await cloudStorageBackend.hasChunkRaw(cid)
          if (has) continue
          try {
            await fetchChunk(cid, seen)
            fetched += 1
          } catch (err) {
            failed += 1
            log('chunk-replication:sync-missing-failed', { bucketId, cid, error: err?.message || String(err) })
          }
        }
        return { checked: cids.size, fetched, failed }
      }

      const api = {
        bucketId,
        resource,
        fetchChunk,
        syncMissingChunks,
        /**
         * Look what a replica lacks of the objects stored here, and send it. Needs the option `catchUp`.
         * @param {string} pubKey - Nothing happens if it is not a connected replica.
         * @param {{restarted?: boolean, onlyUnfinished?: boolean}} [opts] - `restarted`: ask again also for what it has confirmed.
         *   `onlyUnfinished`: it accepts the list now. Look again only if it did not in the last run.
         */
        catchUp(pubKey, { restarted = false, onlyUnfinished = false } = {}) {
          if (onlyUnfinished) return void lateData?.accepts(pubKey)
          if (restarted) lateData?.forget(pubKey)
          lateData?.start(pubKey)
        },
        /** @returns {string[]} Currently-connected peers holding the `replica` scope, per this peer's own registry -- exposed for tests/introspection. */
        listReplicaPeers: () => connectedPeersWithAccess('replica'),
      }

      return {
        api,
        teardown() {
          unsubscribe()
          cloudStorageBackend.setReplicationHook(null)

          detached = true
          lateData?.close()
          peerNode.off?.('peer:connect', handleConnect)
          for (const lane of lanes.values()) wake(lane)
          for (const stop of [...searches]) stop()
          for (const { timer } of limits) clearTimeout(timer)
          limits.clear()
          pendingHaveQueries.clear()
          pendingFetches.clear()
        },
      }
    },
  }
}

export {
  DEFAULT_ENVELOPE_TYPE,
  DEFAULT_REPLICATION_TIMEOUT_MS,
  DEFAULT_HAVE_QUERY_TIMEOUT_MS,
  DEFAULT_FETCH_TIMEOUT_MS,
}

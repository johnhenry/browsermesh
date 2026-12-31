/**
 * mesh-kv.mjs -- Phase 3 of the mesh-KV-and-observability plan
 * (`mesh-kv-and-observability.md`, "Design decisions", "The KV store is
 * deliberately smaller than CloudStorage"): a mesh-native, replicated
 * key-value store. `LWWMap`-backed (the same CRDT `cloud-storage.mjs`'s
 * manifest already uses), ACL-gated via `createGrantLogService()`
 * (`grant-log.mjs`, reused directly, unmodified) under
 * `kv:<storeId>:{read,write,admin}` scopes -- NO chunking, NO
 * content-addressing, NO encryption-at-rest. The plan is explicit that this
 * is a deliberate scope cut, not an oversight: small, low-sensitivity shared
 * state is the target use case (examples/docs needing a piece of shared
 * mesh state to demonstrate with), not a CloudStorage replacement.
 *
 * ---------------------------------------------------------------------------
 * RELATIONSHIP TO `manifest-sync.mjs` (read that file's module doc comment
 * first -- this one assumes it):
 *
 * `manifest-sync.mjs` is the closest structural precedent, but it is NOT
 * generic enough to reuse directly as a class: it is hard-wired to
 * `CloudStorageBackend` as a SEPARATE, independently-durable data source it
 * has to keep mirroring (`getManifestSnapshot()`/`onManifestChange()`/
 * `mergeManifestEntries()`), because that backend's manifest is persisted
 * via its own `IndexedDBSyncStorage` and encryption pipeline -- the
 * `MeshSyncEngine` in that file is purely a sync/broadcast VEHICLE mirroring
 * an already-durable, already-authoritative copy that lives elsewhere.
 *
 * This store has no such second source of truth: there is no chunk store, no
 * encryption, no separate durable backend to mirror. The `MeshSyncEngine`'s
 * own `LWWMap` (`InMemorySyncStorage`-backed, in-process) IS the store's
 * authoritative state, directly. That single fact eliminates an entire
 * category of code `manifest-sync.mjs` needs (no `refreshEngineFromBackend()`
 * step, no "did the backend's mutation land before I broadcast" ordering
 * concern, no separate on-change hook to bridge local writes into the
 * engine -- `MeshSyncEngine.update()` already notifies subscribers itself,
 * so this file's local `set()`/`delete()` calling `engine.update()` directly
 * IS the local-write-triggers-broadcast path, with no bridging in between).
 *
 * What IS reused near-verbatim from `manifest-sync.mjs`, because the
 * property being enforced is identical regardless of what the CRDT holds:
 * the wire-payload-layer ACL gate. `MeshSyncEngine.merge()` has no concept
 * of trust (see `manifest-sync.mjs`'s "THE CORE DESIGN CONSTRAINT"), so the
 * gate lives here, one layer above, walking `payload.crdt.entries` BEFORE
 * any byte reaches `engine.merge()`: each entry's `nodeId` (the implied
 * writer, exactly the field `LWWRegister`/`LWWMap.toJSON()` already carries)
 * must equal the connection-authenticated sender (`fromPubKey`, rejecting
 * `attribution-mismatch` otherwise -- a peer cannot claim to relay a write it
 * did not itself send, same limitation `manifest-sync.mjs` documents: no
 * multi-hop relay/gossip trust chain exists in this phase either), AND that
 * sender must pass `ctx.registry.checkAccess(writer, 'kv:<storeId>', 'write')`
 * (rejecting `unauthorized` otherwise). Only entries that pass BOTH checks
 * ever reach `engine.merge()`. A key with no surviving entries after
 * filtering is a no-op for that merge call.
 *
 * `read`/`admin` scopes are NOT independently enforced by an ACL check
 * anywhere in this file's push path -- exactly the same, already-accepted
 * shape `cloud-storage.mjs`'s own module doc comment documents for its
 * `read`/`list` scopes (see that file's "KNOWN LIMITATION" section): "read"
 * access is enforced socially/administratively, by an admin choosing who to
 * `watch()`/`grant()` in the first place, not by a per-message gate on the
 * receiving side. `write` is the one scope with a real, always-on
 * enforcement point (the merge gate above) because it is the one property a
 * receiving peer MUST be able to verify unilaterally, from data it already
 * has (its own registry), independent of which peers it has chosen to trust
 * enough to watch.
 *
 * ---------------------------------------------------------------------------
 * Two layers, mirroring `cloud-storage.mjs`'s own composition pattern
 * (`createGrantLogService()` + a data-sync `MeshService`, composed by one
 * higher-level class) rather than `cloud-storage.mjs`'s full four-service
 * stack (no key-distribution, no chunk-replication -- there is no
 * encryption key to distribute and no chunk to replicate):
 *
 *   - `createMeshKvService()` -- the low-level `MeshService` descriptor
 *     (`mesh-service.mjs`, Phase C). Wire-compatible with being attached
 *     standalone (its `api` is `{storeId, docId, resource, get, set,
 *     delete, keys, watch, unwatch, syncWith}`), for a caller that wants the
 *     bare service the way `manifest-sync.test.mjs`/`grant-log.test.mjs`
 *     attach their services directly rather than through a wrapper class.
 *   - `MeshKv` -- the ergonomic wrapper class (this phase's answer to the
 *     plan's open question, see below), composing
 *     `createGrantLogService({resource: 'kv:<storeId>'})` +
 *     `createMeshKvService({storeId})`, mirroring exactly how `grant()`/
 *     `revoke()` in `cloud-storage.mjs` also drive `manifestSyncApi.watch()`/
 *     `unwatch()` and an immediate grant-log + data `syncWith()` (including
 *     the same documented retry-on-delay workaround for the same race: the
 *     recipient's `GrantLog.mergeRemote()` is not awaited by its own
 *     dispatch handler, so a data push sent immediately after
 *     `grantLogApi.syncWith()` can arrive and be ACL-checked before the
 *     recipient's registry has actually absorbed the grant -- see
 *     `cloud-storage.mjs`'s `grant()` for the identical comment, reused
 *     verbatim here because the failure mode is identical).
 *
 * ---------------------------------------------------------------------------
 * PUBLIC API DECISION (the plan's own open question, "decide whether this
 * needs a separate ergonomic wrapper class... or whether the composed
 * service's own `api`... is already clean enough to use directly"):
 *
 * A thin wrapper class (`MeshKv`) was chosen, NOT because the bare
 * `attachService()` handle's `api` is unclean, but because -- exactly as
 * `cloud-storage.mjs`'s own doc comment argues for its four services --
 * composing two independently-attached services (`createGrantLogService()` +
 * `createMeshKvService()`) correctly requires wiring `grant()`/`revoke()` to
 * also drive `watch()`/`unwatch()`/an immediate `syncWith()` with the
 * documented retry, which is real, easy-to-get-wrong sequencing a caller
 * should not need to reimplement themselves every time. A caller who truly
 * wants the two bare services can still get them (`createMeshKvService()` is
 * exported standalone, exactly like `createManifestSyncService()` is), but
 * `MeshKv` is the documented, recommended entry point:
 *
 *   import { MeshKv } from '@johnhenry/browsermesh-apps'
 *   const kv = new MeshKv({ store: 'my-store', node: peerNode })
 *   await kv.becomeAdmin()
 *   await kv.set('key', 'value')
 *   const value = await kv.get('key')
 *
 * Per the task brief, the calling convention deliberately has NO
 * chunking-related concepts anywhere in this surface: `get`/`set`/`delete`/
 * `keys` are the entire data-plane API.
 *
 * ---------------------------------------------------------------------------
 * Observability events (`ctx.emit()`, Phase 1 of the mesh-KV-and-
 * observability plan -- see `mesh-service.mjs`'s module doc comment for the
 * full convention this follows). Five curated events on
 * `createMeshKvService()`'s own `attachService()` handle (the SAME
 * lower-level vocabulary `MeshKv` forwards, unchanged, onto its own
 * `on()`/`onEvent()` -- unlike `cloud-storage.mjs`, this store is small
 * enough that inventing a second, higher-level vocabulary on top would be
 * pure duplication rather than genuine abstraction):
 *
 *   - `mesh-kv:entry-set` `{storeId, from, key}` -- a key's live value
 *     changed, either from this peer's own `set()` (`from` = this peer's own
 *     podId) or from an authorized remote merge (`from` = the writer's
 *     podId).
 *   - `mesh-kv:entry-deleted` `{storeId, from, key}` -- a key was
 *     tombstoned, same "local or authorized remote" `from` convention as
 *     above.
 *   - `mesh-kv:write-rejected` `{storeId, from, key, reason}` -- one remote
 *     entry was dropped BEFORE merge (`reason` is `'attribution-mismatch'`,
 *     `'unauthorized'`, or `'timestamp-too-far-ahead'` for one that waits,
 *     see `internal/early-entries.mjs`), the exact security-relevant transition this
 *     file's ACL gate exists to enforce.
 *   - `mesh-kv:entry-not-kept` `{storeId, from, key}` -- `from`'s entry lost
 *     against one of another writer, and too much of `from` is kept already.
 *     If that other writer is revoked, it does not come back by itself here.
 *   - `mesh-kv:watching` `{storeId, pubKey}` -- `api.watch()` started
 *     broadcasting this store's changes to `pubKey`.
 *   - `mesh-kv:unwatching` `{storeId, pubKey}` -- `api.unwatch()` stopped.
 *
 * `MeshKv` itself also emits `mesh-kv:revocation-overridden` `{storeId, pubKey,
 * scopes, by}`: `grant-log:revocation-overridden`, see there, with `scopes` as
 * in `revoke()`; `mesh-kv:revocation-ignored` `{storeId, pubKey, scopes}`,
 * for `grant-log:revocation-ignored`; `mesh-kv:grant-held-back` `{storeId,
 * pubKey, scopes, by}`, for `grant-log:grant-held-back`; and `mesh-kv:admin-not-told` `{storeId,
 * to, neverAnswered}`, for `grant-log:admin-not-told`.
 *
 * `grant-log:*` events (`grant-log:grant-applied`, etc.) are also available,
 * unchanged, on `MeshKv`'s internal `GrantLog` `attachService()` handle, but
 * are NOT forwarded onto `MeshKv`'s own `on()`/`onEvent()` -- a caller that
 * wants those subscribes to `createGrantLogService()` directly, matching how
 * `cloud-storage.mjs` also never forwards its four internal services' raw
 * event vocabularies onto its own higher-level bus verbatim.
 *
 * No browser-only imports at module level.
 */

import { MeshSyncEngine, InMemorySyncStorage } from '@johnhenry/browsermesh-sync'
import { LWWMap } from '@johnhenry/browsermesh-primitives'
import { attachService, createEventBus } from './mesh-service.mjs'
import { afterGrants } from './internal/after-grants.mjs'
import { LIST_PAGE_BYTES } from './internal/link-limits.mjs'
import { createGrantLogService } from './grant-log.mjs'
import { createEntryOrder } from './internal/entry-clock.mjs'
import { createBeatenEntries, createEarlyEntries } from './internal/early-entries.mjs'
import { timerMs } from './internal/timer-ms.mjs'

/** Default `envelope.type` used to route mesh-kv sync payloads on the shared `onIncomingData()` bus. */
const DEFAULT_ENVELOPE_TYPE = 'mesh-kv'

/** Bare action-scopes `MeshKv.becomeAdmin()` self-grants beyond the `admin` scope `GrantLog.bootstrapAdmin()` itself grants. */
const SELF_GRANT_ACTIONS = ['read', 'write']

const encoder = new TextEncoder()
/** @param {*} value @returns {number} */
const jsonBytes = (value) => encoder.encode(JSON.stringify(value) ?? '').byteLength

/**
 * A store in pages of at most `LIST_PAGE_BYTES`, each an ordinary message with some of the entries: entries are only ever added
 * or replaced, and a deletion is an entry of its own, so a page never means that the others were deleted. An entry that is
 * larger than a page goes alone, after the others.
 * @param {object} payload - `MeshSyncEngine.prepareSyncPayload()` shape.
 * @returns {object[]} Payloads, at least one.
 */
function pagesOf(payload) {
  const around = jsonBytes({ ...payload, crdt: { entries: {} } })
  const pages = []
  const large = []
  let bytes = Infinity
  for (const entry of Object.entries(payload.crdt.entries)) {
    const size = jsonBytes(entry[0]) + jsonBytes(entry[1]) + 2 // ':' and ','
    if (around + size > LIST_PAGE_BYTES) { large.push([entry]); continue }
    if (bytes + size > LIST_PAGE_BYTES) { pages.push([]); bytes = around }
    pages.at(-1).push(entry)
    bytes += size
  }
  const all = [...pages, ...large]
  if (all.length < 2) return [payload]
  return all.map((entries) => ({ ...payload, crdt: { ...payload.crdt, entries: Object.fromEntries(entries) } }))
}

/** @param {string} storeId @returns {string} */
function docIdFor(storeId) {
  return `kv:${storeId}`
}

/** @param {string} storeId @returns {string} The scope-grammar resource string GrantLog/PeerRegistry expect (`kv:<storeId>`). */
function resourceFor(storeId) {
  return `kv:${storeId}`
}

// ---------------------------------------------------------------------------
// createMeshKvService -- the low-level MeshService descriptor
// ---------------------------------------------------------------------------

/**
 * Build a `MeshService` descriptor (`mesh-service.mjs`, Phase C) that
 * replicates one key-value store's `LWWMap` across peers via a per-store
 * `MeshSyncEngine` `SyncDocument` (CRDT type `'lww-map'`), gating every
 * inbound remote mutation on `ctx.registry.checkAccess(writerPubKey,
 * 'kv:<storeId>', 'write')` before it ever reaches a merge -- see this
 * file's module doc comment for the full design.
 *
 * Unlike `createManifestSyncService()`, this service's `MeshSyncEngine` copy
 * IS the store's authoritative data -- there is no separate backend to keep
 * mirrored, so local `set()`/`delete()` write straight into the engine and
 * `engine.update()`'s own subscriber notification is what drives the
 * broadcast-to-watchers path.
 *
 * @param {object} opts
 * @param {string} opts.storeId - Store identifier. The synced document id
 *   and the ACL resource checked are both `kv:<storeId>`.
 * @param {string} [opts.envelopeType='mesh-kv']
 * @param {(from: string) => Promise<void>|null} [opts.grantsPending] - `pending()` of `createGrantLogService()`'s API: what a peer
 *   sends waits for the grants that arrived before it. Without it, a write that comes while a grant is being checked is refused.
 * @param {import('./internal/entry-clock.mjs').Revocations} [opts.revocations] - `revocationsOf('write')` of the same API. Without it, an
 *   entry of a peer whose access was revoked is judged by its time only, like any other.
 * @param {(api: {storeId: string, docId: string, resource: string,
 *   get: (key: string) => *, set: (key: string, value: *) => void,
 *   delete: (key: string) => void, keys: (prefix?: string) => string[],
 *   watch: (pubKey: string) => void, unwatch: (pubKey: string) => void,
 *   syncWith: (pubKey: string) => Promise<void>}) => void} [opts.onReady]
 *   Invoked synchronously inside `attach()` with the service's public API --
 *   same `onReady` workaround `createGrantLogService()`/
 *   `createManifestSyncService()` use (see those files' doc comments).
 *   New code should prefer the `{teardown, api}` return shape this
 *   descriptor also provides.
 * @param {Function} [opts.onLog]
 * @returns {import('./mesh-service.mjs').MeshService}
 */
export function createMeshKvService({ storeId, envelopeType = DEFAULT_ENVELOPE_TYPE, grantsPending, revocations, onReady, onLog } = {}) {
  if (!storeId || typeof storeId !== 'string') {
    throw new Error('createMeshKvService: storeId is required and must be a non-empty string')
  }

  const docId = docIdFor(storeId)
  const resource = resourceFor(storeId)
  const log = onLog || (() => {})

  return {
    name: `mesh-kv:${storeId}`,

    attach(peerNode, ctx) {
      const engine = new MeshSyncEngine({
        nodeId: peerNode.podId,
        storage: new InMemorySyncStorage(),
        onLog: log,
      })
      engine.create(docId, 'lww-map', { owner: peerNode.podId })

      /** @type {Set<string>} pubKeys this service broadcasts local/merged changes to. */
      const watchTargets = new Set()

      let closed = false

      const order = createEntryOrder({ self: peerNode.podId, revocations })
      const { isNewer, nextTimestamp } = order

      /**
       * Make a local write with a timestamp that is later than that of the
       * entry it replaces: two writes can come in the same millisecond, and
       * the entry held may be from a peer whose clock is ahead. Without that
       * the write would be dropped, since the newest one wins.
       * @param {string} key
       * @param {(crdt: LWWMap, timestamp: number) => void} apply
       */
      function write(key, apply) {
        const held = engine.get(docId).crdt.state().get(key)?.state()
        const timestamp = nextTimestamp(held)
        if (held && held.timestamp >= timestamp) forget([key])
        engine.update(docId, (crdt) => apply(crdt, timestamp))
      }

      /** Take entries out of the store, tombstones too: only for ones that are replaced at once. */
      function forget(keys) {
        const { entries } = engine.get(docId).crdt.toJSON()
        for (const key of keys) delete entries[key]
        engine.get(docId).crdt = LWWMap.fromJSON({ entries })
      }

      // If there is no room for one, it comes again with the next change that its writer makes: that brings the whole store.
      const beaten = createBeatenEntries(order, (from, key) => {
        log('mesh-kv:entry-not-kept', { storeId, from, key })
        ctx.emit('mesh-kv:entry-not-kept', { storeId, from, key })
      })
      const unsubscribeRevocations = revocations?.onChange(() => {
        early.keepOnly((from) => ctx.registry.checkAccess(from, resource, 'write').allowed)
        const again = beaten.review(engine.get(docId).crdt.state())
        if (again.length > 0) takeOver(Object.fromEntries(again))
      })

      const early = createEarlyEntries({
        // Checked again as if they came now, since the access may have been revoked.
        onDue: (from, entries) => {
          handleIncoming(from, { id: docId, type: 'lww-map', crdt: { entries }, version: {} }).catch((err) => {
            log('mesh-kv:merge-failed', { storeId, from, error: err?.message || String(err) })
          })
        },
        onEarly: (from, key, { timestamp }, kept) => {
          log('mesh-kv:entry-too-far-ahead', { storeId, key, from, timestamp, kept })
          ctx.emit('mesh-kv:write-rejected', { storeId, from, key, reason: 'timestamp-too-far-ahead' })
        },
      })

      /**
       * @param {string} key
       * @param {boolean} tombstone
       * @param {string} from
       */
      function emitEntryChange(key, tombstone, from) {
        ctx.emit(tombstone ? 'mesh-kv:entry-deleted' : 'mesh-kv:entry-set', { storeId, from, key })
      }

      /**
       * Send this store's current state to one peer. Safe to call
       * repeatedly -- CRDT merge on the receiving end is idempotent. A
       * store larger than one page goes out in several. While that is on its
       * way to a peer, further calls for the peer share one more round after it.
       * @param {string} pubKey
       * @returns {Promise<void>} Rejects if a page could not be sent. The other pages are sent all the same.
       */
      function syncWith(pubKey) {
        const running = rounds.get(pubKey)
        if (running) {
          const watched = watchTargets.has(pubKey)
          running.next ??= running.done.catch(() => {}).then(() => {
            if (!closed && (!watched || watchTargets.has(pubKey))) return syncWith(pubKey)
          })
          return running.next
        }
        const pages = pagesOf(engine.prepareSyncPayload(docId))
        if (pages.length === 1) return Promise.resolve(ctx.sendTo(pubKey, envelopeType, { docId, payload: pages[0] }))
        const round = { done: sendPages(pubKey, pages), next: null }
        rounds.set(pubKey, round)
        const over = () => { if (rounds.get(pubKey) === round) rounds.delete(pubKey) }
        round.done = round.done.then(over, (err) => { over(); throw err })
        return round.done
      }

      /** @type {Map<string, {done: Promise<void>, next: Promise<void>|null}>} pubKey -> the pages on their way to it. */
      const rounds = new Map()

      async function sendPages(pubKey, pages) {
        const watched = watchTargets.has(pubKey)
        let failed = null
        for (const payload of pages) {
          if (closed || (watched && !watchTargets.has(pubKey))) return // it lost its access meanwhile
          try { await ctx.sendTo(pubKey, envelopeType, { docId, payload }) } catch (err) { failed ??= err }
        }
        if (failed) throw failed
      }

      // Broadcast to every watched peer whenever the engine's document
      // changes, whether from a local write (below) or an accepted remote
      // merge -- the latter is what makes multi-hop propagation possible.
      const unsubscribeBroadcast = engine.subscribe(docId, () => {
        for (const pubKey of watchTargets) {
          syncWith(pubKey).catch((err) => {
            log('mesh-kv:broadcast-failed', { storeId, to: pubKey, error: err?.message || String(err) })
          })
        }
      })

      // Remote input -- the ONLY path untrusted data enters this service.
      // See the module doc comment for why filtering happens here, on the
      // raw wire payload, strictly before any merge.
      const whenGrantsAreKnown = afterGrants(grantsPending, (from) => log('mesh-kv:message-dropped', { storeId, from, reason: 'too many wait for a grant that is being checked' }))
      const unsubscribeIncoming = ctx.onIncomingData(envelopeType, (fromPubKey, data) => {
        if (!data || data.docId !== docId || !data.payload || data.payload.type !== 'lww-map') return
        whenGrantsAreKnown(fromPubKey, () => {
          if (closed) return
          handleIncoming(fromPubKey, data.payload).catch((err) => {
            log('mesh-kv:merge-failed', { storeId, from: fromPubKey, error: err?.message || String(err) })
          })
        })
      })

      /**
       * @param {string} fromPubKey
       * @param {object} payload - `MeshSyncEngine.prepareSyncPayload()` shape: `{id, type, crdt, version}`.
       */
      async function handleIncoming(fromPubKey, payload) {
        const rawEntries = payload?.crdt?.entries
        if (!rawEntries || typeof rawEntries !== 'object') return

        /** @type {Record<string, object>} */
        const sanitizedEntries = {}
        for (const [key, regState] of Object.entries(rawEntries)) {
          if (!regState || typeof regState !== 'object') continue
          const writer = regState.nodeId

          // The implied writer must equal the connection-authenticated
          // sender -- a peer cannot claim to relay a write it did not
          // itself send. See the module doc comment's ACL-gate section.
          if (writer !== fromPubKey) {
            log('mesh-kv:reject-attribution-mismatch', { storeId, key, from: fromPubKey, claimedWriter: writer })
            ctx.emit('mesh-kv:write-rejected', { storeId, from: fromPubKey, key, reason: 'attribution-mismatch' })
            continue
          }

          const check = ctx.registry.checkAccess(writer, resource, 'write')
          if (!check.allowed) {
            log('mesh-kv:reject-unauthorized-write', { storeId, key, from: fromPubKey, reason: check.reason })
            ctx.emit('mesh-kv:write-rejected', { storeId, from: fromPubKey, key, reason: 'unauthorized' })
            continue
          }

          if (early.hold(fromPubKey, key, regState)) continue

          sanitizedEntries[key] = regState
        }

        const mergedKeys = Object.keys(sanitizedEntries)
        if (mergedKeys.length === 0) return

        const all = engine.get(docId).crdt.state()
        for (const key of mergedKeys) {
          const held = all.get(key)?.state()
          const reg = sanitizedEntries[key]
          if (isNewer(reg, held)) {
            beaten.replace(key, reg, held)
            continue
          }
          delete sanitizedEntries[key]
          // What was written here is not judged by a revocation, so nothing that it beats can count later.
          if (held.nodeId !== fromPubKey && held.nodeId !== peerNode.podId) beaten.keep(key, reg)
        }
        takeOver(sanitizedEntries, payload)
      }

      /** Put `entries` in the store, each one instead of the one held. */
      function takeOver(entries, payload = { id: docId, type: 'lww-map', version: {} }) {
        const all = engine.get(docId).crdt.state()
        const lost = Object.keys(entries).filter((key) => all.get(key)?.state().timestamp >= entries[key].timestamp)
        if (lost.length > 0) forget(lost)
        engine.merge(docId, { ...payload, crdt: { entries } })
        for (const [key, { tombstone, nodeId }] of Object.entries(entries)) emitEntryChange(key, Boolean(tombstone), nodeId)
      }

      const api = {
        storeId,
        docId,
        resource,

        /** @param {string} key @returns {*} The live value, or `undefined` if missing/deleted. */
        get(key) {
          return engine.get(docId).crdt.get(key)
        },

        /** @param {string} key @param {*} value */
        set(key, value) {
          write(key, (crdt, at) => crdt.set(key, value, at, peerNode.podId))
          emitEntryChange(key, false, peerNode.podId)
        },

        /** @param {string} key */
        delete(key) {
          write(key, (crdt, at) => crdt.delete(key, at, peerNode.podId))
          emitEntryChange(key, true, peerNode.podId)
        },

        /** @param {string} [prefix=''] @returns {string[]} Live keys, optionally filtered by prefix. */
        keys(prefix = '') {
          return [...engine.get(docId).crdt.keys()].filter((key) => key.startsWith(prefix))
        },

        /** Start broadcasting local/merged store changes to `pubKey`. */
        watch(pubKey) {
          watchTargets.add(pubKey)
          ctx.emit('mesh-kv:watching', { storeId, pubKey })
        },

        /** Stop broadcasting to `pubKey`. */
        unwatch(pubKey) {
          if (watchTargets.delete(pubKey)) ctx.emit('mesh-kv:unwatching', { storeId, pubKey })
        },

        syncWith,
      }

      if (typeof onReady === 'function') onReady(api)

      return {
        api,
        teardown() {
          closed = true
          early.close()
          unsubscribeRevocations?.()
          unsubscribeBroadcast()
          unsubscribeIncoming()
        },
      }
    },
  }
}

// ---------------------------------------------------------------------------
// MeshKv -- the ergonomic wrapper class
// ---------------------------------------------------------------------------

/**
 * The ergonomic, small mesh-native key-value store. See this file's module
 * doc comment for the full design writeup and the "PUBLIC API DECISION"
 * section for why this wrapper exists.
 */
export class MeshKv {
  /** @type {string} */
  #store

  /** @type {string} */
  #resource

  /** @type {object} Duck-typed `{podId, wallet, registry, sendTo, onIncomingData}`, same minimal surface `cloud-storage.mjs`'s `CloudStorage` requires. */
  #node

  /** @type {{resource: string, grant: Function, revoke: Function, bootstrapAdmin: Function, syncWith: Function, effective: Function, founder: Function, toJSON: Function}} set synchronously during construction */
  #grantLogApi

  /** @type {{storeId: string, docId: string, resource: string, get: Function, set: Function, delete: Function, keys: Function, watch: Function, unwatch: Function, syncWith: Function}} */
  #kvApi

  /** @type {Array<{name: string, backendScheme: string|null, api: object|undefined, teardown: () => Promise<void>}>} */
  #handles = []

  /** @type {Function} */
  #unsubscribeForwardedEvents

  /** @type {Function} */
  #onLog

  /** @type {import('./mesh-service.mjs').EventBus} Forwards createMeshKvService()'s own `mesh-kv:*` vocabulary unchanged -- see module doc comment. */
  #events = createEventBus()

  /**
   * @param {object} opts
   * @param {string} opts.store - Store name. The ACL/sync resource used
   *   throughout is `kv:<store>`.
   * @param {object} opts.node - A booted `PeerNode` (or any object providing
   *   the same minimal surface -- `podId`, `wallet`, `registry`, `sendTo`,
   *   `onIncomingData`, matching `cloud-storage.mjs`'s `CloudStorage`).
   * @param {import('@johnhenry/browsermesh-netway').VirtualNetwork} [opts.network] -
   *   Optional. Neither internal service declares `createBackend`, so this
   *   is never required; passed through to `attachService()` only in case a
   *   future revision adds one.
   * @param {Function} [opts.onLog]
   * @param {string} [opts.founder] - podId of the peer that created the store
   *   (the creator passes its own). Recommended on every peer: only that
   *   identity's `becomeAdmin()` counts then. Without it the founder is the
   *   first one this peer learns of, and because a store lives in memory it is
   *   learned again after a restart. See `grant-log.mjs`'s "Founder" section.
   */
  constructor({ store, node, network, onLog, founder } = {}) {
    if (!store || typeof store !== 'string') {
      throw new Error('MeshKv: store is required and must be a non-empty string')
    }
    if (!node || typeof node !== 'object') {
      throw new Error('MeshKv: node is required (a booted PeerNode, or an equivalent duck-typed object)')
    }
    if (!node.podId || typeof node.podId !== 'string') {
      throw new Error('MeshKv: node.podId is required')
    }
    if (!node.wallet || typeof node.wallet.sign !== 'function') {
      throw new Error('MeshKv: node.wallet is required (needed by the GrantLog service)')
    }
    if (!node.registry || typeof node.registry.checkAccess !== 'function') {
      throw new Error('MeshKv: node.registry is required (needed by mesh-kv for ACL checks)')
    }

    this.#store = store
    this.#resource = resourceFor(store)
    this.#node = node
    this.#onLog = onLog || (() => {})

    // -- Compose GrantLog + mesh-kv. Order doesn't matter the way it does
    // for CloudStorage's GrantLog+key-distribution pair (no onGrantChange
    // consumer here), but GrantLog first matches this family's established
    // reading order (cloud-storage.mjs attaches key-distribution before
    // grant-log only because key-distribution's onGrantChange hook must
    // exist before grant-log's onReady fires; no such constraint here).
    let grantLogApi
    const grantLogHandle = attachService(node, network, createGrantLogService({
      resource: this.#resource,
      founder,
      onGrantChange: ({ pubKey, after, removed, overridden, ignored }) => {
        if (overridden.length > 0) {
          this.#events.emit('mesh-kv:revocation-overridden', {
            storeId: store,
            pubKey,
            scopes: overridden.map(({ scope }) => scope.slice(this.#resource.length + 1)),
            by: [...new Set(overridden.map(({ by }) => by))],
          })
        }
        if (ignored.length > 0) {
          this.#events.emit('mesh-kv:revocation-ignored', { storeId: store, pubKey, scopes: ignored.map((scope) => scope.slice(this.#resource.length + 1)) })
        }
        // Stop sending it the store, also if another admin took it away. It may keep `read` and lose something else.
        if (removed.length > 0 && !after.has(`${this.#resource}:read`)) this.#kvApi?.unwatch(pubKey)
      },
      onReady: (api) => { grantLogApi = api },
      onLog: this.#onLog,
    }))
    this.#grantLogApi = grantLogApi
    grantLogHandle.on('grant-log:grant-held-back', ({ pubKey, scopes, by }) => this.#events.emit('mesh-kv:grant-held-back', {
      storeId: store, pubKey, scopes: scopes.map((scope) => scope.slice(this.#resource.length + 1)), by,
    }))
    grantLogHandle.on('grant-log:admin-not-told', ({ to, neverAnswered }) => this.#events.emit('mesh-kv:admin-not-told', { storeId: store, to, neverAnswered }))

    const kvHandle = attachService(node, network, createMeshKvService({
      storeId: store,
      grantsPending: grantLogApi.pending,
      revocations: grantLogApi.revocationsOf('write'),
      onLog: this.#onLog,
    }))
    this.#kvApi = kvHandle.api

    this.#unsubscribeForwardedEvents = kvHandle.onEvent((event, data) => this.#events.emit(event, data))

    this.#handles = [grantLogHandle, kvHandle]
  }

  /** The store name this instance serves. */
  get store() { return this.#store }

  /** The scope-grammar resource string (`kv:<store>`) this instance's ACL/sync services check against. */
  get resource() { return this.#resource }

  /**
   * Subscribe to exactly one `mesh-kv:*` event (see module doc comment's
   * "Observability events" section). Matches `attachService()`'s returned
   * handle's `on()` shape.
   * @param {string} event
   * @param {(data: object) => void} callback
   * @returns {() => void} Unsubscribe function.
   */
  on(event, callback) {
    return this.#events.on(event, callback)
  }

  /**
   * Subscribe to every `mesh-kv:*` event this instance emits, regardless of
   * name. Matches `attachService()`'s returned handle's `onEvent()` shape.
   * @param {(event: string, data: object) => void} callback
   * @returns {() => void} Unsubscribe function.
   */
  onEvent(callback) {
    return this.#events.onEvent(callback)
  }

  // -----------------------------------------------------------------------
  // Data operations -- deliberately small; no chunking-related concept
  // anywhere in this surface (see module doc comment).
  // -----------------------------------------------------------------------

  /**
   * Read `key`'s current value.
   * @param {string} key
   * @returns {Promise<*>} The live value, or `undefined` if missing/deleted.
   */
  async get(key) {
    if (!key || typeof key !== 'string') {
      throw new Error('MeshKv.get: key is required and must be a non-empty string')
    }
    return this.#kvApi.get(key)
  }

  /**
   * Write `value` under `key`.
   * @param {string} key
   * @param {*} value
   * @returns {Promise<{stored: true, key: string}>}
   */
  async set(key, value) {
    if (!key || typeof key !== 'string') {
      throw new Error('MeshKv.set: key is required and must be a non-empty string')
    }
    this.#kvApi.set(key, value)
    return { stored: true, key }
  }

  /**
   * Delete `key` (a tombstone -- never physically removed, matching
   * `LWWMap`'s own semantics).
   * @param {string} key
   * @returns {Promise<{deleted: true, key: string}>}
   */
  async delete(key) {
    if (!key || typeof key !== 'string') {
      throw new Error('MeshKv.delete: key is required and must be a non-empty string')
    }
    this.#kvApi.delete(key)
    return { deleted: true, key }
  }

  /**
   * List live keys, optionally filtered by `prefix`. Reflects this peer's
   * own local CRDT state at call time -- eventually consistent with other
   * peers, exactly like `CloudStorage.list()`.
   * @param {string} [prefix='']
   * @returns {Promise<string[]>}
   */
  async keys(prefix = '') {
    return this.#kvApi.keys(prefix)
  }

  // -----------------------------------------------------------------------
  // Store admin
  // -----------------------------------------------------------------------

  /**
   * Bootstrap this identity as the store's admin, and self-grant
   * `read`/`write` (mirroring `CloudStorage.becomeAdmin()`'s gap-fill --
   * see that file's module doc comment, point 3: bootstrapping admin
   * authority does not implicitly grant usage access to the bootstrapper's
   * own store). Only call this when THIS instance is genuinely creating a
   * brand-new store.
   * @returns {Promise<void>}
   */
  async becomeAdmin() {
    await this.#grantLogApi.bootstrapAdmin()
    await this.#grantLogApi.grant(this.#node.podId, SELF_GRANT_ACTIONS)
  }

  /**
   * Grant `pubKey` one or more bare capability actions on this store
   * (`'read'`, `'write'`, `'admin'`). Requires this instance's identity to
   * currently be an authorized admin of this store (enforced by
   * `GrantLog.grant()` itself). Also drives data visibility, mirroring
   * `CloudStorage.grant()` (see module doc comment): syncs the FULL grant
   * log to the recipient (so their own registry learns this admin's
   * pre-existing write grants too), starts watching them, and immediately
   * pushes the current store state with the same retry-on-delay workaround
   * `cloud-storage.mjs` documents for the identical async-merge race.
   * @param {string} pubKey
   * @param {string|string[]} scopes
   * @returns {Promise<void>}
   * @throws {Error} `code: 'GRANT_LOG_NOT_CONFIRMED'` if the peer has answered before and does not confirm the grant, for
   *   example because its store is closed. The grant is made here; call `grant()` again when the store is open.
   */
  async grant(pubKey, scopes) {
    const list = Array.isArray(scopes) ? scopes : [scopes]
    await this.#grantLogApi.grant(pubKey, list)
    await this.#grantLogApi.syncWith(pubKey)
    // It may have been revoked meanwhile, here or by another admin.
    const isGranted = () => this.#grantLogApi.effective().grants[pubKey] !== undefined
    if (!isGranted()) return
    this.#kvApi.watch(pubKey)
    // Same known race/workaround as CloudStorage.grant() -- see that
    // file's module doc comment, point 4: the recipient's
    // GrantLog.mergeRemote() is not awaited by their own grant-log
    // service's dispatch handler, so a data push sent immediately after
    // grantLogApi.syncWith() can arrive and be ACL-checked before the
    // recipient's registry has actually absorbed the grant. CRDT merge is
    // idempotent, so resending at increasing delays is a cheap, safe
    // self-heal. Since #577 a recipient checks the grants that have arrived
    // first, so this is for recipients with an earlier release.
    for (const delayMs of [0, 20, 150]) {
      if (delayMs > 0) await new Promise((r) => setTimeout(r, timerMs(delayMs)))
      if (!isGranted()) return
      await this.#kvApi.syncWith(pubKey)
    }
  }

  /**
   * Revoke `pubKey`'s one or more bare capability actions on this store.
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
    await this.#grantLogApi.revoke(pubKey, list) // `onGrantChange` above stops the updates
    return this.#grantLogApi.revocationsConfirmed()
  }

  /**
   * podId of the peer that created this store, or `null` if none is known.
   * Give it to a joining peer with the store name, to pass as `founder`.
   * @returns {Promise<string|null>}
   */
  async founder() {
    return this.#grantLogApi.founder()
  }

  /**
   * Introspection: this store's current admins and per-pubKey effective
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
   * Detach both internally-composed services.
   * @returns {Promise<void>}
   */
  async close() {
    this.#unsubscribeForwardedEvents()
    for (const handle of this.#handles) {
      try {
        await handle.teardown()
      } catch (err) {
        this.#onLog('mesh-kv:teardown-error', { store: this.#store, service: handle.name, error: err?.message || String(err) })
      }
    }
    this.#events.closeAll()
  }
}

export { DEFAULT_ENVELOPE_TYPE }

/**
 * grant-log.mjs -- Phase D of the CloudStorage plan: a replicated, signed
 * append-log ("GrantLog") that solves the gap the plan's Context section
 * names explicitly -- `PeerRegistry.grantCapabilities()` is entirely local,
 * it never transmits anything, so a *replicated* resource (a CloudStorage
 * bucket, or any future mesh-native service) needs authorization itself
 * propagated across peers, not just decided once by one peer.
 *
 * Built as a `MeshService` consumer (Phase C, `mesh-service.mjs`): the log
 * travels as small envelopes over `ctx.onIncomingData()`/`ctx.sendTo()`,
 * matching `mesh-sync.mjs`/`mesh-relay-host.mjs`'s established pattern
 * rather than hand-rolling raw `PeerNode` dispatch.
 *
 * ---------------------------------------------------------------------------
 * Record shape (the plan's exact shape, plus one addition -- see below):
 *
 *   {
 *     pubKey: string,             // grantee -- who this record affects
 *     scope: string,              // full 3-segment scope, e.g. 's3:my-bucket:read'
 *     action: 'grant' | 'revoke', // what this record does to `scope` for `pubKey`
 *     at: number,                 // ms epoch, caller-supplied (see Known limitations)
 *     signedBy: string,           // admin's podId who authorized this record
 *     signedByPubKeyBytes: string,// base64url raw Ed25519 public key of `signedBy`
 *     signature: string,          // base64url Ed25519 signature over the canonical
 *                                 // JSON of {pubKey, scope, action, at, signedBy}
 *     v: 2,                       // since 0.39.0, with the next two: see
 *     after: string[],            // "What a record knew"
 *     signature2: string,         // the same over all of the above but signedByPubKeyBytes
 *   }
 *
 * `signedByPubKeyBytes` is the one addition beyond the plan's literal
 * `{pubKey, scope, action, at, signedBy}` shape. Reasoning: a replicated,
 * peer-to-peer log has no central directory a receiving peer could consult
 * to look up "the real public key for podId X" -- unlike `AuditChain.verify()`
 * (`audit.mjs`), which takes a `getPublicKey(podId)` *resolver* callback the
 * caller must already have a way to satisfy. GrantLog records instead carry
 * their own signer's public key bytes, and every receiving peer independently
 * re-derives `signedBy` from those bytes (`base64url(SHA-256(rawBytes))`,
 * exactly `derivePodId()`'s own definition in
 * `browsermesh-primitives/src/identity.mjs`) before trusting the embedded
 * key -- so a record is self-verifying: nobody can attach someone else's
 * claimed identity to a key they don't hold, and no out-of-band key exchange
 * is required for Phase D to work standalone (ahead of Phase E's dedicated
 * key-distribution channel, which solves an unrelated problem: distributing
 * the bucket's *symmetric* AES key, not identity verification).
 *
 * ---------------------------------------------------------------------------
 * Replica designation: implemented as a sixth scope action, `replica`
 * (`s3:<bucketId>:replica`), grant/revoke exactly like `read`/`write`/
 * `delete`/`list`/`admin`. This was the plan's "either is fine" choice
 * between a fifth action-scope and a distinct record type; a fifth
 * action-scope was chosen because it requires zero extra record-type
 * branching anywhere in this file (construction, verification, replay all
 * stay ignorant of what a "capability action" string actually means to the
 * consumer), which is also what keeps this module resource/service-agnostic
 * (the plan's "keep it generic... this pattern may get reused" ask) --
 * CloudStorage's `s3:<bucketId>` resource and its 6 actions are just this
 * module's first caller-supplied values, not anything hardcoded here.
 *
 * ---------------------------------------------------------------------------
 * Authorization-chain replay algorithm (point 3 of the plan's "Testing"
 * section, and the "who is even allowed to grant" question):
 *
 * The log only ever grows (on the wire it has the form of an `ORSet`,
 * `browsermesh-primitives/src/crdt.mjs`, without tombstones). A "revoke" is not a
 * CRDT-level removal of a previous "grant" element; it is a new, independently
 * signed record with `action: 'revoke'`. This matches the plan's own framing
 * ("signed append-log") literally: nothing is ever retracted from the log,
 * only appended to it. What a revoke actually does is handled entirely in
 * the *interpretation* layer (`#computeEffective()` below), not in the CRDT
 * layer -- keeping "is this signature/identity-binding valid" (a CRDT-merge
 * admission gate) cleanly separate from "does this signer currently have the
 * authority to do this" (a replay-time interpretation question that depends
 * on the rest of the log).
 *
 * `#computeEffective()` walks every signature-valid, resource-matching
 * record in one deterministic total order -- ascending `at`, ties broken
 * `grant` before `revoke` (so a same-timestamp revoke always lands after,
 * and therefore wins over, a same-timestamp grant of the same scope -- see
 * "Concurrent grant+revoke" below), remaining ties broken by the record's
 * own signature bytes (arbitrary but stable, guaranteeing every peer that
 * merged the same set of records computes the identical order) -- while
 * maintaining a running `adminSet`:
 *
 *   - A record whose `scope` is this resource's admin scope
 *     (`<resource>:admin`), `action: 'grant'`, and `signedBy === pubKey`
 *     (self-signed) is treated as a BOOTSTRAP record -- applied
 *     unconditionally -- ONLY while `adminSet` is still empty, and only if
 *     `pubKey` is the resource's founder (see "Founder" below). This is the
 *     one and only door into the admin set from nothing; see "Admin
 *     bootstrapping" below for why this is safe against forgery.
 *   - Every other record is applied (i.e. affects `adminSet` if it's an
 *     admin-scope record, or the per-pubKey/per-scope grant state
 *     otherwise) if and only if `signedBy` is ALREADY in `adminSet` at the
 *     point in the deterministic order where this record is being
 *     processed. A record whose `signedBy` never held admin authority (at
 *     the time its position in the order is reached) never affects
 *     anything -- exactly the "a non-admin claiming to grant is rejected"
 *     requirement, enforced at replay time rather than at merge time (a
 *     signature-valid-but-unauthorized record that `mergeRemote()` is given is
 *     kept, but never becomes an effective grant, and therefore never
 *     reaches `PeerRegistry`; `mergeFrom()` does not keep it).
 *
 * What the authorized records about one (pubKey, scope) pair come to,
 * `internal/grant-weigh.mjs` decides: see "What a record knew".
 *
 * Known limitation (revocation is not retroactive): once a record has been
 * applied while its `signedBy` held admin authority, revoking that admin's
 * authority *later* (in the deterministic order) does not retroactively
 * invalidate grants they already issued -- each record's authorization is
 * locked in using the adminSet state at the moment it is processed, not
 * recomputed after the fact. Revoking what a since-demoted admin granted
 * requires an explicit revoke record for those specific scopes. This
 * mirrors `PeerRegistry`'s own capability-token model, where a granted
 * token lives until it is itself explicitly revoked. It also means that
 * revoking `admin` relies on the revoked identity's own `at` values: whether
 * a signer was an admin is decided by the time in the record. To cut off an
 * admin that is no longer trusted, create a new resource.
 *
 * ---------------------------------------------------------------------------
 * What a record knew (#657): the clocks of two admins differ, so `at` does not
 * show whether a grant was made after a revocation or without knowing of it.
 * So a record names the ones about the same scope of the same peer that its
 * signer held and that no other of them names (`after`, by the hash of what
 * `signature` covers). It knows these, and what they knew.
 *
 *   - A revocation counts until a grant knows it. When the two were made
 *     without knowing of each other, the revocation counts, whatever the
 *     clocks say. An admin that knows of it can grant again.
 *   - What a grant names may not be here yet. Then it does not count over a
 *     revocation, and it is judged again with every record that arrives.
 *   - `after` has at most 64 names. If there are more, the signer first makes
 *     records of the same kind that know a part of them. Nothing is left out.
 *   - A grant that does not count for this reason is reported once
 *     (`grant-log:grant-held-back`), unless a revocation knows it. After both
 *     admins have the same records, one `grant()` is enough.
 *   - The log of an admin is in memory. If its page was loaded again and no
 *     other admin is there, it has forgotten what it revoked. Then whoever
 *     holds back a grant of it, also a peer that is no admin, sends it the
 *     revocations that the grant lacks (`forgottenBy()`, at most 128 KB at a
 *     time). So the grant is held back and reported there too, and the next
 *     `grant()` knows of them. It names each of them that is not vouched for
 *     itself, as others may not be able to follow what such a record knew.
 *   - The name of a record: two that differ must not have the same one, or who
 *     names one of them knows the other too. The name does not cover `after`,
 *     so their times have to differ. An admin that has forgotten a record of
 *     its own (its page was loaded again), and whose clock is behind, counts up
 *     from the same record as before; and one identity can sign on two devices
 *     at once. So the time has a random part. Only the one that signs adds it:
 *     others take any time.
 *   - Releases before 0.39.0 have records without `after`, and drop it from
 *     those that they pass on; `signature` is for them. Among such records the
 *     later `at` counts, and a revocation on a tie. Such a grant never counts
 *     over a revocation that has `after`. Such a revocation is judged by its
 *     `at`, so whoever takes `after` out of a revocation can make a grant count
 *     that is later by its clock. He could also not pass it on at all. A log
 *     that has the whole record never takes the copy for it.
 *
 * ---------------------------------------------------------------------------
 * Admin bootstrapping: the peer that locally creates a bucket (or, more
 * generally, this module's caller for any resource) calls
 * `GrantLog.bootstrapAdmin()`, which self-signs the resource's admin scope
 * to itself (`signedBy === pubKey === `the local identity`). This is the
 * only record type the replay algorithm ever admits with no pre-existing
 * admin, and only takes effect while `adminSet` is still empty at its
 * position in the deterministic order.
 *
 * Founder: a self-signed bootstrap proves who signed it, not who created the
 * resource, and its `at` is the signer's own claim. So a log takes a
 * bootstrap from one identity only, the founder, whatever the `at` of any
 * other. The founder is, in this order:
 *
 *   1. the `founder` option, if given. This is the only form that does not
 *      depend on who is heard first: the creator passes its own podId, and
 *      every other peer the podId it was given together with the resource
 *      name (in the invite, over whatever channel that came through);
 *   2. the one kept in `founderStore`, from an earlier run or by another log
 *      on the same store (a second tab);
 *   3. otherwise the first bootstrap to take effect here, the local
 *      `bootstrapAdmin()` or one received from a peer (if one merge brings
 *      several, the first in the deterministic order).
 *
 * Once set it is kept: no record received later replaces it. It is written to
 * `founderStore` before anything it authorizes takes effect. Only an explicit
 * `founder` option replaces a stored one (logged as
 * `grant-log:founder-replaced`). Bootstraps of any other identity never take
 * effect and are left out of `toJSON()`, so they are not passed on to a peer
 * that has no founder yet.
 *
 * Two peers that each bootstrap the same resource id before they meet each
 * keep themselves as founder and do not follow each other. Callers minting
 * resource ids should make collisions practically impossible (e.g. include a
 * random component), as for any globally-shared identifier.
 *
 * ---------------------------------------------------------------------------
 * Replay-diffing strategy into `PeerRegistry` (point 3's "real correctness
 * question", not a style preference): every time the merged log changes
 * (a local `grant()`/`revoke()`/`bootstrapAdmin()`, or a remote
 * `mergeRemote()`), `#computeEffective()` is recomputed and diffed against
 * the PREVIOUS effective snapshot, per pubKey, per scope. Only scopes that
 * newly appear are passed to `registry.grantCapabilities()`; only scopes
 * that disappeared are passed to `registry.revokeCapabilities()`; scopes
 * whose state didn't change are never touched. This was a deliberate
 * choice over the simpler-looking "revoke everything this pubKey ever had,
 * then re-grant the fresh full set on every merge": that naive approach
 * creates a real window (however small) where a concurrent `checkAccess()`
 * call from another part of the running process observes the
 * momentarily-fully-revoked state between the blind revoke and the
 * re-grant -- a legitimate in-flight read/write could be denied for no
 * real reason. Diffing means a scope that was granted before and still is
 * after a merge is never revoked even transiently.
 *
 * ---------------------------------------------------------------------------
 * Change notification (added for Phase E, `key-distribution.mjs`): an
 * optional `onGrantChange` constructor callback, invoked once per affected
 * `pubKey` at the end of every `#replay()` (local mutation or `mergeRemote()`
 * alike -- the same single place the existing `registry.grantCapabilities()`/
 * `revokeCapabilities()` diffing already runs), with `{pubKey, before, after,
 * added, removed}` (`before`/`after` are the pre/post `Set<string>` of
 * effective scopes for that `pubKey` on this resource; `added`/`removed` are
 * arrays of the scopes that actually changed), and `overridden`: for each
 * scope that was revoked with `revoke()` here and that a newer grant has
 * brought back, `{scope, by}`, `by` being who signed that grant; and `ignored`,
 * the scopes that are back as that `revoke()` does not count. This reuses the diff
 * `#replay()` already computes for `PeerRegistry` -- no extra pass over the
 * log. Phase E's key-distribution service uses `before.size === 0 &&
 * after.size > 0` to detect "this pubKey just gained SOME capability on this
 * resource" (equivalent to "gained any of read/write/delete/list/admin/
 * replica" for an s3 resource, since those are the only six actions ever
 * used -- this module still doesn't hardcode that list, staying resource-
 * agnostic per its own design goal above). Follows this file's own established
 * convention for optional constructor-injected callbacks (`onLog`) rather than
 * introducing a new event-emitter dependency.
 *
 * ---------------------------------------------------------------------------
 * Pages: a link takes 262,144 bytes in one message, which is about 580
 * records. So a log is sent in pages, each one a message
 * `{resource, orSet, page: {id, i, n}}`, and the peer answers each with
 * `{resource, answer: {id, i, epoch}}`, with `taken: false` if it did not keep
 * it. `mergeFrom()` takes them:
 *
 *   - A record that takes access away (a revocation signed by someone who was
 *     an admin) counts as soon as it is here, whoever sent it and whichever
 *     pages are missing. The records about admins come first, then the
 *     revocations, then the grants.
 *   - A record that adds access counts only when all pages are here and their
 *     sender is an admin. A part of a log can show a grant without its
 *     revocation, or an admin without its removal, and so can the log of any
 *     peer that leaves one out. An admin could grant it anyway. (An admin that
 *     was removed can still pass for one with a peer that has not been told.
 *     See also "revocation is not retroactive" above.)
 *   - A node may sign with an admin identity of its wallet that is not its pod
 *     id (`signedByPodId`). Then the sender is not the admin, and the
 *     signatures of the records do not show that nothing was left out. So the
 *     message has `speaksFor`: a statement, signed by that identity, that this
 *     pod id sends the log for it. It holds for that pod id, which the
 *     connection has proved, and that resource and founder only. It does not
 *     expire: what ends it is that the identity is no longer an admin.
 *     Releases up to 0.31.0 do not send it: with a newer peer, such a node must
 *     be updated as well.
 *   - Pages may come in any order, twice, with gaps or without end: what is
 *     kept of unfinished transfers is limited per sender, and so are the
 *     senders. A sender may have a few at once, as each store that it has open
 *     sends its own. If they are too much together, the last one is refused
 *     (`busy`) and sent again later. A store sends a peer one complete log at a
 *     time, but a revocation does not wait for it.
 *   - Who has nothing to do with the resource gets no answer.
 *
 * Releases up to 0.31.0 take each page as a log of its own, which works with
 * this order, and do not answer. They send their own log in one message, or
 * not at all if it is over the limit of the link.
 *
 * Telling others: `revoke()` counts here at once. Then every peer that the log
 * names, or that was sent it, is told, not only the one that lost access: any
 * of them may be the one that serves it. Each is sent the revocations until it
 * has confirmed them, and all of them again when it connects (it may have been
 * restarted). An admin that learns of a revocation passes it on in the same
 * way. `revocationsConfirmed()` says who has not confirmed yet. An answer says
 * which opening of the store it is from (`epoch`): one that was opened later has
 * nothing of what was confirmed before, and is sent everything again. It also
 * asks for the log itself (`{resource, ask}`), the founder and the admins that
 * sent it to this node before; who has access gets the whole log. The log is in
 * memory: if every admin that holds a revocation is closed before a peer was
 * told, that peer is not told.
 *
 * Grants go to the other admins too, in the background (`internal/admin-sync.mjs`):
 * admins compare their logs when they connect and after a `grant()`, and each
 * fetches what it lacks. `grant()` does not wait for them and does not fail if
 * one cannot be told. An admin that is away hears of it when it connects to one
 * that knows.
 *
 * ---------------------------------------------------------------------------
 * Observability events (`ctx.emit()`, Phase 1 of the mesh-KV-and-
 * observability plan -- see `mesh-service.mjs`'s module doc comment for the
 * full convention this follows): `createGrantLogService()`'s `attach()`
 * wraps the `onGrantChange` hook above (already the one place every
 * effective grant/revoke transition is detected) to additionally emit:
 *
 *   - `grant-log:grant-applied` `{resource, pubKey, added}` -- at least one
 *     new scope became effective for `pubKey` on this resource.
 *   - `grant-log:revoke-applied` `{resource, pubKey, removed}` -- at least
 *     one previously-effective scope stopped being effective for `pubKey`.
 *   - `grant-log:admin-changed` `{resource, pubKey, action}` (`action` is
 *     `'granted'` or `'revoked'`) -- fired IN ADDITION to the above when the
 *     specific scope that changed is this resource's admin scope, since an
 *     admin-authority change (including the very first bootstrap) is a
 *     materially more significant transition than an ordinary capability
 *     grant and is worth a dashboard being able to distinguish.
 *
 *   - `grant-log:revocation-overridden` `{resource, pubKey, scopes, by}` -- a
 *     grant arrived that counts over a `revoke()` made here, so `pubKey` has
 *     `scopes` again. `by`: the admins that signed it. They knew of the
 *     revocation. If it should hold, call
 *     `revoke()` again. Only for what was revoked since this log was opened,
 *     and once for each `revoke()`.
 *   - `grant-log:revocation-ignored` `{resource, pubKey, scopes}` -- a
 *     `revoke()` made here does not count, as it turned out that this one was
 *     no admin any more, so `pubKey` has `scopes` again. An admin has to
 *     revoke them. With the same limits.
 *   - `grant-log:grant-held-back` `{resource, pubKey, scopes, by}` -- grants of
 *     `scopes`, signed by the admins `by`, do not count, as they were made
 *     without knowing of a revocation. That is so for a `grant()` right after
 *     the start, before the logs of the other admins have come. If the access
 *     is meant, call `grant()` again now: this log has the revocation. Told by
 *     every admin that holds both, once for each grant, and again after a reload.
 *   - `grant-log:revocations-confirmed` `{resource, by}` -- the peer `by` has
 *     confirmed every revocation held here.
 *   - `grant-log:admin-not-told` `{resource, to, neverAnswered}` -- the logs of
 *     this admin and the admin `to` could not be made the same, after several
 *     tries. The next one is made when it connects or when something is
 *     granted. `neverAnswered: true`: nothing has ever come back from it. It
 *     has no store open for this resource, or runs 0.31.0 or earlier, which
 *     does not answer and may have the log, or the link takes no messages.
 *     Once for each connection, about 10 seconds after the last page.
 *
 * These are a deliberately small, curated set -- not a mechanical
 * conversion of this file's `onLog` calls (which stay exactly what they are:
 * reject/error-path debug logging for malformed or forged remote records).
 *
 * No browser-only imports at module level.
 */

import { encodeBase64url, decodeBase64url } from '@johnhenry/browsermesh-primitives'
import { createAdminSync, encodeTable, hashOf, partsFor, tableOf } from './internal/admin-sync.mjs'
import { msUntilUsable } from './internal/entry-clock.mjs'
import { Weighing, groupByName, knownTo } from './internal/grant-weigh.mjs'
import { LIST_PAGE_BYTES } from './internal/link-limits.mjs'
import { randomRequestId } from './internal/secure-id.mjs'
import { guardVerifyMethod, isVerifyOrderError } from './internal/verify-order.mjs'
import { isGrantableScope } from './peer-registry.mjs'

/** Default `envelope.type` used to route GrantLog payloads on the shared `onIncomingData()` bus. */
const DEFAULT_ENVELOPE_TYPE = 'grant-log'

/** The action-scope segment reserved for admin authority (`<resource>:admin`). */
const ADMIN_ACTION = 'admin'

/** A larger record is neither made nor taken from a peer: it has to fit a page. */
const MAX_RECORD_BYTES = 64 * 1024

/** The form of a record that says what its signer knew, and how many records it can name. */
const RECORD_VERSION = 2
const MAX_AFTER = 64
/** Of the records that do not say it, the newest are named, if there is room. They are judged by their time in any case. */
const MAX_OLD_NAMED = 16

/** An `at` above this cannot be counted up from. */
const MAX_AT = Number.MAX_SAFE_INTEGER - 1

/**
 * A new record gets a time up to this many ms later than it has to be, at random (as a number of bits): see "The name of a record" in the
 * module doc comment. The second is for a clock that is more than `BEHIND_MS` behind the log. They are small, as the time still
 * decides whether a signer was an admin, and which record counts if one does not say what it knew.
 */
const SPREAD_BITS = 8 // 0 to 255 ms
const SPREAD_BITS_BEHIND = 12 // 0 to 4095 ms
const BEHIND_MS = 1000

/** Most pages one transfer may have. */
const MAX_PAGES = 4096
/** What is kept of unfinished transfers: per sender, before and after its pages show that it is an admin. */
const MAX_STAGED_BYTES = 1024 * 1024
const MAX_STAGED_ADMIN_BYTES = 32 * 1024 * 1024
/** Senders with an unfinished transfer, and transfers of one sender: each store that it has open on the resource sends its own. */
const MAX_STAGED_SENDERS = 8
const MAX_STAGED_TRANSFERS = 4
const MAX_STAGED_ADMIN_TRANSFERS = 64
/** An unfinished transfer without a new page for this long makes room for others: its sender does not wait longer. */
const STALE_MS = 30_000
/** What is remembered of records that were checked and are not held yet, so that they are not checked again when a transfer is sent again. */
const MAX_CHECKED_BYTES = 4 * MAX_STAGED_BYTES
/** Admin identities that one sender may speak for in one message. */
const MAX_SPEAKS_FOR = 4
/** What is kept of records that no admin's complete log has vouched for. Beyond it, only one that takes away something in effect is. */
const MAX_UNVOUCHED_BYTES = 1024 * 1024
/** What another admin gets in one transfer when it asks for what it lacks. The rest follows in more of them. */
const MAX_SHARED_BYTES = 1024 * 1024
const MAX_FIRST_BYTES = 128 * 1024
/** What an admin gets back in one transfer of what it has forgotten. */
const MAX_FORGOTTEN_BYTES = 128 * 1024
/** What may wait to be checked, per sender. */
const MAX_QUEUED_BYTES = 4 * 1024 * 1024

/** How long to wait for the answer to a page: from a peer that has answered before, that never has, and that is known not to. */
const ANSWER_MS = 10_000
const MAX_ANSWER_MS = 30_000
const FIRST_ANSWER_MS = 2_000
/** How long a message may take to go out: a link that is up may wait for as long as its peer does not read. */
const SEND_MS = 30_000
const NO_ANSWER_MS = 500
/** Between two pages to a peer that does not answer. */
const NO_ANSWER_PAUSE_MS = 100
/** A revocation that is not confirmed is sent again after this, then after twice as long, and so on. */
const RETRY_MS = 1_000
const MAX_RETRY_MS = 60_000
/** ... but only this often to a peer that takes it and says nothing, until it connects again. */
const MAX_SILENT_TRIES = 6
/** The longest `revocationsConfirmed()` waits. */
const CONFIRM_MS = 10_000
/** How often `syncWith()` sends a log that the peer does not take, or that a new connection interrupts; and one that it cannot take now. */
const MAX_SYNC_TRIES = 3
const MAX_BUSY_TRIES = 9
const BUSY_MS = 250
const MAX_BUSY_MS = 5_000
/** One peer is answered at most once in this time when it asks for the log. */
const ASK_MS = 1_000
/** What is kept per peer: its open stores, and the transfers whose answer may still come. */
const MAX_PEER_STORES = 64
const MAX_SENT = 16
/** The least time between two transfers of new revocations to a peer that has not answered the last one. */
const NEWS_MS = 100

/**
 * The peers that sent a node the log of a resource as an admin: a store that
 * is opened again on that node has no log yet, and asks them for it.
 * @type {WeakMap<object, Map<string, Set<string>>>}
 */
const sources = new WeakMap()

// ---------------------------------------------------------------------------
// Canonical JSON (mirrors audit.mjs's canonicalJSON: sorted keys, so the
// same logical record always signs/hashes to the same bytes regardless of
// property insertion order).
// ---------------------------------------------------------------------------

/**
 * @param {object} obj
 * @returns {string}
 */
function canonicalJSON(obj) {
  return JSON.stringify(obj, (_key, value) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const sorted = {}
      for (const k of Object.keys(value).sort()) sorted[k] = value[k]
      return sorted
    }
    return value
  })
}

/**
 * The time of a new record: after `last`, and with a random part, so that it is not the time of one that its signer has forgotten or
 * makes on another device. A whole number, as `createEntryOrder()` needs it.
 * @param {number} last - The latest time in the log.
 * @param {boolean} own - Whether that one was made by this log since it was opened. Then it has a random part already. So many records in
 *   a row do not move the time ahead.
 * @returns {number}
 */
function timeAfter(last, own) {
  const now = Date.now()
  const least = Math.max(now, last + 1)
  if ((own && now <= last) || least >= MAX_AT) return least
  const bits = last - now > BEHIND_MS ? SPREAD_BITS_BEHIND : SPREAD_BITS
  return Math.min(least + (crypto.getRandomValues(new Uint16Array(1))[0] >>> (16 - bits)), MAX_AT - 1)
}

/**
 * The exact fields that are signed -- everything in a record EXCEPT
 * `signedByPubKeyBytes` and `signature` themselves.
 *
 * @param {{pubKey: string, scope: string, action: string, at: number, signedBy: string}} fields
 * @returns {string}
 */
function signedPayloadOf(fields) {
  return canonicalJSON({
    pubKey: fields.pubKey,
    scope: fields.scope,
    action: fields.action,
    at: fields.at,
    signedBy: fields.signedBy,
  })
}

/**
 * base64url(SHA-256(rawPublicKeyBytes)) -- the exact definition of
 * `derivePodId()` in `browsermesh-primitives/src/identity.mjs`, duplicated
 * here (one digest call) rather than imported, because that function takes
 * a `CryptoKey` and re-exports the raw bytes internally; a receiving peer
 * here already has the raw bytes (decoded from the record itself) and
 * importing them into a `CryptoKey` purely to re-export them back out would
 * be wasted work for the identical result.
 *
 * @param {Uint8Array} rawPublicKeyBytes
 * @returns {Promise<string>}
 */
async function podIdFromRawPublicKey(rawPublicKeyBytes) {
  const hash = await crypto.subtle.digest('SHA-256', rawPublicKeyBytes)
  return encodeBase64url(new Uint8Array(hash))
}

/**
 * What an admin identity signs so that the node `sender` may send the log for
 * it (see "Pages" in the module doc comment). No record has this form.
 */
function speaksForPayload(resource, founder, sender, signedBy) {
  return new TextEncoder().encode(canonicalJSON({ purpose: 'grant-log:speaks-for', resource, founder, sender, signedBy }))
}

/**
 * What `signature2` covers: also which records its signer knew (see "What a record knew" in the module doc comment), and `signature`.
 * So nobody else can change that one, and checking `signature2` is enough.
 *
 * @param {{pubKey: string, scope: string, action: string, at: number, signedBy: string, after: string[], signature: string}} fields
 * @returns {string}
 */
function knownPayloadOf({ pubKey, scope, action, at, signedBy, after, signature }) {
  return canonicalJSON({ pubKey, scope, action, at, signedBy, v: RECORD_VERSION, after, signature })
}

/** The name of each record that was checked or made here: the hash of what `signature` covers, so the same with and without `after`. @type {WeakMap<object, string>} */
const names = new WeakMap()

/** @param {object} record @param {Uint8Array} payload - What `signature` covers. @returns {Promise<object>} The record. */
async function named(record, payload) {
  names.set(record, encodeBase64url(new Uint8Array(await crypto.subtle.digest('SHA-256', payload))))
  return record
}

/** @param {*} after @returns {boolean} Names of records, in order, each once: one way to write them. */
function isNameList(after) {
  return Array.isArray(after) && after.length <= MAX_AFTER && after.every((name, i) => typeof name === 'string' && /^[\w-]{43}$/.test(name) && (i === 0 || after[i - 1] < name))
}

/** The record as releases before 0.39.0 keep it and pass it on. */
function withoutAfter({ pubKey, scope, action, at, signedBy, signedByPubKeyBytes, signature }) {
  return { pubKey, scope, action, at, signedBy, signedByPubKeyBytes, signature }
}

/** @param {object} record @returns {string} */
const nameOf = (record) => names.get(record)

/** @returns {number} From 0 to 1. */
function randomFraction() {
  return globalThis.crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32
}

const encoder = new TextEncoder()

/** @param {string} element @returns {number} The bytes it takes inside a message, as a JSON string. */
function jsonBytes(element) {
  return encoder.encode(JSON.stringify(element)).length
}

/** What a record is about: one scope of one peer. */
function keyOf({ pubKey, scope }) {
  return JSON.stringify([pubKey, scope])
}

/** @param {string} resource @param {string} action @returns {string} */
function scopeFor(resource, action) {
  return `${resource}:${action}`
}

// ---------------------------------------------------------------------------
// GrantLog
// ---------------------------------------------------------------------------

/**
 * A signed, append-only, replicated grant/revoke log for one `resource`
 * string (e.g. `s3:my-bucket`). Storage-agnostic and resource-agnostic by
 * design -- it deals only in pubKey strings, scope strings, and signed
 * records, never in the actual data a resource's capabilities gate access
 * to.
 */
export class GrantLog {
  /** @type {string} */
  #resource

  /** @type {string} */
  #localPodId

  /** @type {import('@johnhenry/browsermesh-core').IdentityWallet} Duck-typed:
   * only `.sign(podId, data)`, `.verify(pubKeyBytes, sig, data)`,
   * `.getPublicKeyBytes(podId)` are used (the real `IdentityWallet`'s
   * confirmed API, see identity-wallet.mjs / identity.mjs). */
  #wallet
  #verifyWallet

  /** @type {import('./peer-registry.mjs').PeerRegistry} */
  #registry

  /** @type {Function} */
  #onLog

  /** @type {Function|null} See the module doc comment's "Change notification" section. */
  #onGrantChange

  /** @type {Function|null} Called after every replay. */
  #onReplay

  /** @type {Function|null} */
  #onHeldBack

  /**
   * Every record held, by its canonical JSON. `seq` counts up in the order in
   * which they came. `vouched`: made here, or from the complete log of an
   * admin. Only such a record can add access; any record can take it away.
   * @type {Map<string, {record: object, seq: number, vouched: boolean}>}
   */
  #records = new Map()

  /** The records held that say what they knew: name -> their canonical JSON. A copy without that is not kept beside them. @type {Map<string, Set<string>>} */
  #full = new Map()

  /** Grants that do not count, as they did not know of a revocation, and that were told. @type {Map<string, Set<string>>} */
  #heldBack = new Map()

  /** `seq` of the newest record. */
  #seq = 0

  /** `seq` of the newest record that others must be told of: a revocation, or a grant of what was revoked before. */
  #newsSeq = 0
  /** `seq` of the last grant. */
  #grantsSeq = 0
  /**
   * The hashes of what `outgoing()` gives. `old`: of the records as releases before 0.39.0 keep them.
   * @type {{version: number, hashes: Array<[number, number]>, old: Array<[number, number]>, digest: string, oldDigest: string, bytes: number}}
   */
  #hashed = { version: -1, hashes: [], old: [], digest: '', oldDigest: '', bytes: 0 }

  /** @type {Set<string>} `keyOf()` of every revocation held. */
  #revoked = new Set()

  /** The revocations made with `revoke()` here, until the same is granted here or `#replay()` has told that one does not hold. @type {Map<string, object>} */
  #revokedHere = new Map()

  /** Counts the replays, for a caller that keeps something made from the log. */
  #version = 0

  #unvouchedBytes = 0

  /** @type {Map<string, boolean>} Whether the wallet can sign as this identity; asked once for each admin. */
  #own = new Map()

  /** @type {Map<string, object>} What `speaksFor()` made, by identity. */
  #statements = new Map()

  /** @type {Map<string, Map<string, {n: number, seen: Set<number>, records: Map<string, object>, signers: Set<string>, bytes: number, admin: boolean, touched: number}>>} Unfinished transfers, by sender and id, the oldest first. */
  #staged = new Map()

  /** @type {Set<string>} The last transfers that were given up for others, `sender id`: what still comes of them is refused. */
  #givenUp = new Set()

  /**
   * Records of admins whose signature was checked and that are not held yet, the one used last at the end. Checking can take so long
   * that the sender gives up on the transfer; it goes on from here when the records come again (#692). Being here gives a record no effect.
   * @type {Map<string, object>}
   */
  #checked = new Map()
  #checkedBytes = 0

  /** What `hasHadAdmins()` said for which `version`. */
  #hadAdmins = { version: -1, is: false }
  /** @type {{admins: Set<string>, grants: Map<string, Set<string>>, founder: string|null, everAdmins: Set<string>, revoked: Map<string, Map<string, number>>, last: Map<string, Map<string, object>>, heldBack: Map<string, object[]>, counted: Map<string, Map<string, Weighing>>, madeAdmin: Map<string, object>, vouchedAdmins: Set<string>}} Last replayed snapshot. */
  #effective = { admins: new Set(), grants: new Map(), founder: null, everAdmins: new Set(), revoked: new Map(), last: new Map(), heldBack: new Map(), counted: new Map(), madeAdmin: new Map(), vouchedAdmins: new Set() }

  /** @type {string|null} The only identity whose bootstrap counts, once known -- see "Founder" in the module doc comment. */
  #founder = null

  /** @type {{load: () => Promise<string|null|undefined>, save: (podId: string, opts: {replace: boolean}) => Promise<string|null|void>}|null} */
  #founderStore = null

  /** `#founder` is the `founder` option, which replaces a stored one. */
  #founderGiven = false

  /** The founder is already in `#founderStore` (or there is no store). */
  #founderSaved = true

  /** @type {Promise<void>|null} see ready() */
  #ready = null

  /**
   * The largest `at` this instance has ever issued locally. `Date.now()`'s
   * millisecond resolution means two records built back-to-back from the
   * SAME instance (e.g. `bootstrapAdmin()` immediately followed by
   * `grant()`) can otherwise land on an identical `at`, and the
   * deterministic tie-break (see `#compareRecords`) does not know these two
   * came from a single, obviously-ordered call sequence -- it would resolve
   * the tie the same arbitrary way it resolves a genuine cross-peer
   * collision. Monotonically bumping `at` past whatever this instance has
   * already issued preserves real local happens-before order for the common
   * case (one admin issuing several records in a row) while leaving the
   * documented, arbitrary-but-deterministic tie-break exactly as the only
   * resolution for genuinely concurrent records from two different
   * `GrantLog` instances (which can't see each other's clocks). This is a
   * local-clock discipline, not a wire-format change -- `at` is still a
   * plain number in every record.
   * @type {number}
   */
  #lastIssuedAt = 0

  /**
   * @param {object} opts
   * @param {string} opts.resource - e.g. `s3:my-bucket`. Every scope this
   *   log will ever grant/revoke/authorize is `${resource}:${action}`.
   * @param {string} opts.localPodId - This peer's own identity, used as the
   *   default admin identity for
   *   `grant()`/`revoke()`/`bootstrapAdmin()` when no `signedByPodId` is given.
   * @param {import('@johnhenry/browsermesh-core').IdentityWallet} opts.wallet
   *   Real signing/verification -- see module doc comment.
   * @param {import('./peer-registry.mjs').PeerRegistry} opts.registry -
   *   Replayed into via its existing, completely unmodified
   *   `grantCapabilities()`/`revokeCapabilities()`.
   * @param {Function} [opts.onLog]
   * @param {(change: {pubKey: string, before: Set<string>, after: Set<string>,
   *   added: string[], removed: string[], overridden: Array<{scope: string, by: string}>,
   *   ignored: string[]}) => void} [opts.onGrantChange] - See
   *   the module doc comment's "Change notification" section.
   *   `overridden`: scopes that were revoked here and are held again, as a
   *   newer grant (signed by `by`) counts. `ignored`: scopes whose revocation
   *   here does not count, as this peer was no admin any more.
   * @param {(grants: {pubKey: string, scopes: string[], by: string[]}) => void} [opts.onHeldBack] - Grants, signed by `by`, do not
   *   count, as they were made without knowing of a revocation. Once for each.
   * @param {() => void} [opts.onReplay] - Called whenever records were added, when they count.
   * @param {string} [opts.founder] - podId of the peer that created the
   *   resource. Recommended on every peer, the creator included -- see the
   *   module doc comment's "Founder" section.
   * @param {{load: () => Promise<string|null|undefined>, save: (podId: string, opts: {replace: boolean}) => Promise<string|null|void>}} [opts.founderStore] -
   *   Where the founder is kept between runs. `replace` is `true` for the
   *   `founder` option. If it is `false` and another founder has been stored
   *   since `load()` (by a second tab), `save()` should keep that one and
   *   return it; it is then the founder here too. Without a store, and without
   *   `founder`, a restarted peer learns it again from the first log it gets.
   */
  constructor({ resource, localPodId, wallet, registry, onLog, onGrantChange, onHeldBack, onReplay, founder, founderStore } = {}) {
    if (!resource || typeof resource !== 'string') {
      throw new Error('GrantLog: resource is required and must be a non-empty string')
    }
    if (!localPodId || typeof localPodId !== 'string') {
      throw new Error('GrantLog: localPodId is required and must be a non-empty string')
    }
    if (!wallet || typeof wallet.sign !== 'function' || typeof wallet.verify !== 'function' ||
      typeof wallet.getPublicKeyBytes !== 'function') {
      throw new Error('GrantLog: wallet is required and must provide sign()/verify()/getPublicKeyBytes()')
    }
    if (!registry || typeof registry.grantCapabilities !== 'function' || typeof registry.revokeCapabilities !== 'function') {
      throw new Error('GrantLog: registry is required and must provide grantCapabilities()/revokeCapabilities()')
    }
    if (founder !== undefined && founder !== null && (typeof founder !== 'string' || !founder)) {
      throw new Error('GrantLog: founder must be a non-empty string')
    }
    if (founderStore && (typeof founderStore.load !== 'function' || typeof founderStore.save !== 'function')) {
      throw new Error('GrantLog: founderStore must provide load() and save()')
    }

    this.#verifyWallet = guardVerifyMethod(wallet, 'GrantLog wallet.verify')
    this.#resource = resource
    this.#localPodId = localPodId
    this.#own.set(localPodId, true)
    this.#wallet = wallet
    this.#registry = registry
    this.#onLog = onLog || (() => {})
    this.#onGrantChange = typeof onGrantChange === 'function' ? onGrantChange : null
    this.#onHeldBack = typeof onHeldBack === 'function' ? onHeldBack : null
    this.#onReplay = typeof onReplay === 'function' ? onReplay : null
    this.#founder = founder ?? null
    this.#founderGiven = this.#founder !== null
    this.#founderStore = founderStore || null
    this.#founderSaved = !this.#founderStore
  }

  /** @returns {string} */
  get resource() {
    return this.#resource
  }

  /** @returns {string} The reserved admin scope for this resource (`<resource>:admin`). */
  get adminScope() {
    return scopeFor(this.#resource, ADMIN_ACTION)
  }

  // -----------------------------------------------------------------------
  // Founder (see the module doc comment's "Founder" section)
  // -----------------------------------------------------------------------

  /**
   * Resolves once the founder kept in `founderStore` has been read. Every
   * method that changes the log waits for this itself. Rejects if the store
   * cannot be read; the next call tries again.
   * @returns {Promise<void>}
   */
  ready() {
    this.#ready ??= this.#loadFounder().catch((err) => {
      this.#ready = null
      throw err
    })
    return this.#ready
  }

  async #loadFounder() {
    if (!this.#founderStore) return
    const stored = await this.#founderStore.load()
    const replaces = !!stored && this.#founder !== null && this.#founder !== stored
    if (stored && !replaces) {
      this.#founder = stored
      this.#founderSaved = true
    }
    await this.#saveFounder()
    if (replaces) this.#onLog('grant-log:founder-replaced', { resource: this.#resource, stored, founder: this.#founder })
  }

  async #saveFounder() {
    if (this.#founder === null || this.#founderSaved) return
    const kept = await this.#founderStore.save(this.#founder, { replace: this.#founderGiven })
    if (kept && !this.#founderGiven) this.#founder = kept
    this.#founderSaved = true
  }

  /**
   * Keep `podId` as the founder if none is known yet.
   * @param {string} podId
   * @returns {Promise<string>} The founder, which is another identity if one was known.
   */
  async claimFounder(podId) {
    if (!podId || typeof podId !== 'string') throw new Error('GrantLog: podId is required and must be a non-empty string')
    await this.ready()
    this.#founder ??= podId
    await this.#saveFounder()
    return this.#founder
  }

  // -----------------------------------------------------------------------
  // Record construction (local mutation)
  // -----------------------------------------------------------------------

  /**
   * The records of a change: one, or more if it has to name more records than one can.
   * @param {{pubKey: string, scope: string, action: 'grant'|'revoke', signedByPodId: string}} fields
   * @returns {Promise<object[]>}
   */
  async #buildRecords(fields) {
    const { always, ifRoom } = this.#newestOf(fields)
    const made = []
    while (always.length > MAX_AFTER) {
      const record = await this.#buildRecord(fields, always.splice(0, MAX_AFTER))
      always.push(names.get(record))
      made.push(record)
    }
    made.push(await this.#buildRecord(fields, [...always, ...ifRoom.slice(0, Math.min(MAX_OLD_NAMED, MAX_AFTER - always.length))]))
    return made
  }

  /**
   * What a new record about the same scope of the same peer knows. `always`: the records that say what they knew and that no other
   * one knows. `ifRoom`: those that do not say it, the newest first.
   * @returns {{always: string[], ifRoom: string[]}}
   */
  #newestOf({ pubKey, scope }) {
    const records = this.#compute([...this.#recordsWith(new Map(), false)]).counted.get(pubKey)?.get(scope)?.records ?? []
    // What the new record knew is found through the records that it names, and only as far as these are there. One that nobody has
    // vouched for is not there in what grants access (`#computeEffective()`), nor for a peer, if its signer is not vouched for either
    // (`outgoing()`). So what such a record knew is named as well, as far as it is held here. Only what is held is named: nothing else
    // was seen here. And the new record comes before one whose time cannot be counted up from, so it does not know what that one knew.
    const vouched = new Set()
    for (const held of this.#records.values()) if (held.vouched && this.#effective.vouchedAdmins.has(held.record.signedBy)) vouched.add(held.record)
    const passedOn = records.filter((record) => record.at < MAX_AT && vouched.has(record))
    const known = knownTo(passedOn, groupByName(passedOn, nameOf))
    const open = records.filter((record) => !known.has(names.get(record)))
    const namesOf = (some) => [...new Set(some.map((record) => names.get(record)))]
    return { always: namesOf(open.filter(({ after }) => after)), ifRoom: namesOf(open.filter(({ after }) => !after).reverse()) }
  }

  /**
   * @param {{pubKey: string, scope: string, action: 'grant'|'revoke', signedByPodId: string}} fields
   * @param {string[]} after - The names of the records that it knows.
   * @returns {Promise<object>} A fully signed record.
   */
  async #buildRecord({ pubKey, scope, action, signedByPodId }, after) {
    const signedByPubKeyBytes = await this.#wallet.getPublicKeyBytes(signedByPodId)
    // After every record held here too: a peer whose clock is ahead may have
    // made the grant that this record revokes, or the one that made its signer an admin.
    let last = this.#lastIssuedAt
    for (const { record } of this.#records.values()) if (record.at > last && record.at < MAX_AT) last = record.at
    const at = timeAfter(last, last === this.#lastIssuedAt)
    this.#lastIssuedAt = at
    const unsigned = { pubKey, scope, action, at, signedBy: signedByPodId, after: [...after].sort() }
    const payload = encoder.encode(signedPayloadOf(unsigned))
    const signature = encodeBase64url(await this.#wallet.sign(signedByPodId, payload))
    const signature2 = await this.#wallet.sign(signedByPodId, encoder.encode(knownPayloadOf({ ...unsigned, signature })))
    this.#own.set(signedByPodId, true)
    return named({
      ...unsigned,
      v: RECORD_VERSION,
      signedByPubKeyBytes: encodeBase64url(signedByPubKeyBytes),
      signature,
      signature2: encodeBase64url(signature2),
    }, payload)
  }

  /** @param {object} record */
  #addLocal(record) {
    this.#add(canonicalJSON(record), record, true)
  }

  #add(element, record, vouched) {
    const name = names.get(record)
    if (record.after) {
      const old = canonicalJSON(withoutAfter(record))
      const copy = this.#records.get(old)
      if (copy) {
        // It can count over more than its copy does. What nobody vouches for must not add that.
        if (copy.vouched && !vouched && record.action === 'grant') return
        vouched ||= copy.vouched
        this.#records.delete(old)
        if (!copy.vouched) this.#unvouchedBytes -= old.length
      }
      if (this.#full.has(name)) this.#full.get(name).add(element)
      else this.#full.set(name, new Set([element]))
    } else if (this.#full.has(name)) {
      if (vouched) for (const full of this.#full.get(name)) this.#add(full, this.#records.get(full).record, true)
      return
    }
    const held = this.#records.get(element)
    if (held) {
      if (vouched && !held.vouched) {
        this.#unvouchedBytes -= element.length
        held.vouched = true
        held.seq = ++this.#seq // it is sent from now on
        if (record.action === 'grant') this.#grantsSeq = this.#seq
        this.#sendFrom(record)
      }
      return
    }
    this.#records.set(element, { record, seq: ++this.#seq, vouched })
    this.#forgetChecked(element)
    if (record.action === 'grant') this.#grantsSeq = this.#seq
    if (!vouched) this.#unvouchedBytes += element.length
    if (record.action === 'revoke') this.#revoked.add(keyOf(record))
    if (this.#revoked.has(keyOf(record))) this.#newsSeq = this.#seq
    if (vouched) this.#sendFrom(record)
  }

  /** `record` is vouched for now. `outgoing()` did not have the revocations by somebody of whom that was not known to be an admin: they are new to the others. */
  #sendFrom({ pubKey, scope, action, signedBy }) {
    const { everAdmins, vouchedAdmins } = this.#effective
    const withheld = (podId) => everAdmins.has(podId) && !vouchedAdmins.has(podId)
    if (action === 'revoke' && withheld(signedBy)) this.#newsSeq = this.#seq
    if (action !== 'grant' || scope !== this.adminScope || !withheld(pubKey)) return
    for (const held of this.#records.values()) if (held.record.action === 'revoke' && held.record.signedBy === pubKey) this.#newsSeq = held.seq = ++this.#seq
  }

  /** Remember a record that was checked. Beyond `MAX_CHECKED_BYTES` those that were used longest ago are checked again when they come. */
  #rememberChecked(element, record) {
    this.#forgetChecked(element)
    this.#checked.set(element, record)
    this.#checkedBytes += 2 * element.length
    while (this.#checkedBytes > MAX_CHECKED_BYTES) this.#forgetChecked(this.#checked.keys().next().value)
  }

  #forgetChecked(element) {
    if (this.#checked.delete(element)) this.#checkedBytes -= 2 * element.length
  }

  /**
   * Throws unless `adminPodId` is currently an authorized admin for this
   * resource (per the last computed replay), UNLESS `allowBootstrap` is set
   * and there is no admin at all yet (the only case `bootstrapAdmin()` uses).
   *
   * @param {string} adminPodId
   * @param {boolean} allowBootstrap
   */
  #assertCanAdminister(adminPodId, allowBootstrap) {
    if (allowBootstrap && this.#effective.admins.size === 0) return
    if (!this.#effective.admins.has(adminPodId)) {
      throw new Error(
        `GrantLog: '${adminPodId}' is not a current admin of '${this.#resource}' -- ` +
        'a record it signs would be rejected by every peer\'s replay anyway' +
        (this.#founder !== null && this.#founder !== adminPodId ? ` (its founder is '${this.#founder}', see the \`founder\` option)` : ''),
      )
    }
  }

  /**
   * Grant one or more capability actions on this resource to `pubKey`,
   * signed by `signedByPodId` (defaults to this log's `localPodId`).
   * `signedByPodId` must be an identity `wallet` can sign with (i.e. a
   * local identity) AND a currently authorized admin -- see
   * `#assertCanAdminister()`.
   *
   * @param {string} pubKey - Grantee.
   * @param {string|string[]} actions - Bare capability suffixes, e.g. 'read'
   *   or ['read', 'write']. Full scope = `${resource}:${action}`.
   * @param {object} [opts]
   * @param {string} [opts.signedByPodId]
   * @returns {Promise<void>}
   */
  async grant(pubKey, actions, opts = {}) {
    await this.#mutate(pubKey, actions, 'grant', opts)
  }

  /**
   * Revoke one or more capability actions on this resource from `pubKey`.
   * See `grant()` for parameters. Resolves once `pubKey` does not have them
   * here any more, and rejects if they could not be taken away.
   *
   * @param {string} pubKey
   * @param {string|string[]} actions
   * @param {object} [opts]
   * @returns {Promise<void>}
   */
  async revoke(pubKey, actions, opts = {}) {
    await this.#mutate(pubKey, actions, 'revoke', opts)
    const left = this.#effective.grants.get(pubKey)
    const kept = [actions].flat().map((action) => scopeFor(this.#resource, action)).filter((scope) => left?.has(scope))
    if (kept.length > 0) throw new Error(`GrantLog: '${pubKey}' still has ${kept.join(', ')}: a grant with a later time than can be written overrides the revocation`)
  }

  /**
   * @param {string} pubKey
   * @param {string|string[]} actions
   * @param {'grant'|'revoke'} action
   * @param {object} opts
   */
  async #mutate(pubKey, actions, action, { signedByPodId } = {}) {
    if (!pubKey || typeof pubKey !== 'string') {
      throw new Error('GrantLog: pubKey is required and must be a non-empty string')
    }
    const list = Array.isArray(actions) ? actions : [actions]
    if (list.length === 0) throw new Error('GrantLog: at least one action is required')

    await this.ready()
    const adminPodId = signedByPodId || this.#localPodId
    this.#assertCanAdminister(adminPodId, false)

    const records = []
    for (const capAction of list) {
      const scope = scopeFor(this.#resource, capAction)
      for (const record of await this.#buildRecords({ pubKey, scope, action, signedByPodId: adminPodId })) {
        if (jsonBytes(canonicalJSON(record)) > MAX_RECORD_BYTES) throw new Error(`GrantLog: a record can have at most ${MAX_RECORD_BYTES} bytes; the scope or pubKey is too long`)
        records.push(record)
      }
    }
    for (const record of records) {
      this.#addLocal(record)
      if (action === 'revoke') this.#revokedHere.set(keyOf(record), record)
      else this.#revokedHere.delete(keyOf(record))
    }
    await this.#replay()
  }

  /**
   * The scopes of `added` that were revoked here: `overridden` by a grant that is newer, or the revocation is `ignored`, as this
   * one was no admin any more.
   * @param {string} pubKey
   * @param {string[]} added
   * @param {Map<string, object>|undefined} last - The record that counts, by scope.
   */
  #takeRevoked(pubKey, added, last) {
    const overridden = []
    const ignored = []
    for (const scope of added) {
      const key = keyOf({ pubKey, scope })
      const mine = this.#revokedHere.get(key)
      if (!mine) continue
      this.#revokedHere.delete(key)
      const grant = last.get(scope)
      if (GrantLog.#compareRecords(grant, mine) > 0) overridden.push({ scope, by: grant.signedBy })
      else ignored.push(scope)
    }
    return { overridden, ignored }
  }

  /**
   * Seed this resource's admin scope with a self-signed record for
   * `pubKey` (defaults to `localPodId`). Only ever takes effect (during
   * replay, on every peer) while no admin yet exists for this resource --
   * see the module doc comment's "Admin bootstrapping" section. Does nothing
   * if another identity is known to be the founder. Callers should only
   * invoke this when actually creating a brand-new resource, not on every
   * re-attach.
   *
   * @param {string} [pubKey]
   * @returns {Promise<void>}
   */
  async bootstrapAdmin(pubKey = this.#localPodId) {
    await this.ready()
    if (this.#founder !== null && this.#founder !== pubKey) {
      this.#onLog('grant-log:bootstrap-ignored', { resource: this.#resource, pubKey, founder: this.#founder })
      return
    }
    const records = await this.#buildRecords({
      pubKey,
      scope: this.adminScope,
      action: 'grant',
      signedByPodId: pubKey,
    })
    for (const record of records) this.#addLocal(record)
    await this.#replay()
  }

  // -----------------------------------------------------------------------
  // Verification (Phase D's core security property)
  // -----------------------------------------------------------------------

  /**
   * Verify a record's signature AND that its claimed `signedBy` identity is
   * actually bound to the embedded public key bytes. Never throws --
   * returns `null` for anything malformed, forged, or tampered.
   *
   * @param {*} record
   * @returns {Promise<object|null>} The record with its known fields only, in
   *   the one way to write them: nobody can make a second record out of it.
   */
  async #verifyRecord(record) {
    try {
      if (!record || typeof record !== 'object') return null
      const { pubKey, scope, action, at, signedBy, signedByPubKeyBytes, signature, v, after, signature2 } = record
      if (typeof pubKey !== 'string' || !pubKey) return null
      if (typeof scope !== 'string' || !scope.startsWith(`${this.#resource}:`)) return null
      if (action !== 'grant' && action !== 'revoke') return null
      if (typeof at !== 'number' || !Number.isFinite(at)) return null
      if (typeof signedBy !== 'string' || !signedBy) return null
      if (typeof signedByPubKeyBytes !== 'string' || typeof signature !== 'string') return null

      const rawPubKeyBytes = decodeBase64url(signedByPubKeyBytes)
      const sigBytes = decodeBase64url(signature)

      // Identity binding: the claimed `signedBy` string must actually BE
      // derived from the embedded public key bytes -- otherwise anyone
      // could claim to be any podId while signing with their own key.
      const derivedPodId = await podIdFromRawPublicKey(rawPubKeyBytes)
      if (derivedPodId !== signedBy) return null

      const payload = encoder.encode(signedPayloadOf({ pubKey, scope, action, at, signedBy }))
      const old = { pubKey, scope, action, at, signedBy, signedByPubKeyBytes: encodeBase64url(rawPubKeyBytes), signature: encodeBase64url(sigBytes) }
      if (v === RECORD_VERSION && isNameList(after) && typeof signature2 === 'string' && signature2.length <= 128) {
        const full = { ...old, v, after: [...after], signature2: encodeBase64url(decodeBase64url(signature2)) }
        if (await this.#verifyWallet(rawPubKeyBytes, decodeBase64url(signature2), encoder.encode(knownPayloadOf(full)))) return await named(full, payload)
      }
      // Without a valid statement of what it knew, it is what an earlier release makes of it: whoever passed it on could have left that out.
      return await this.#verifyWallet(rawPubKeyBytes, sigBytes, payload) ? await named(old, payload) : null
    } catch (err) {
      if (isVerifyOrderError(err)) throw err
      // Malformed base64url, wrong-length keys/signatures, etc. are all
      // "reject", never a thrown error the caller has to remember to catch.
      return null
    }
  }

  // -----------------------------------------------------------------------
  // Merge (remote input -- the only path untrusted data enters this log)
  // -----------------------------------------------------------------------

  /**
   * Merge a remote peer's serialized `ORSet` state
   * (`{elements: [{element, tags}], tombstones: [...]}`, as produced by
   * `toJSON()`/exchanged over the wire) into this log. Every element is
   * independently parsed and verified BEFORE being admitted -- a record
   * that fails verification (bad signature, tampered field, forged
   * identity binding) is discarded here and never reaches `PeerRegistry`.
   *
   * The caller vouches that this is a complete log: one that leaves out a
   * revocation grants what was revoked. For what a peer sent, use `mergeFrom()`.
   *
   * Tombstones are always ignored: this log only ever grows (see module doc
   * comment).
   *
   * @param {{elements: Array<{element: string, tags: string[]}>, tombstones?: string[]}} remoteOrSetJSON
   * @returns {Promise<void>}
   */
  async mergeRemote(remoteOrSetJSON) {
    if (!remoteOrSetJSON || !Array.isArray(remoteOrSetJSON.elements)) return
    const records = await this.#checkElements(remoteOrSetJSON.elements)
    await this.ready()
    for (const [element, record] of records) this.#add(element, record, true)
    await this.#replay()
  }

  /**
   * @param {Array<{element: string}>} elements
   * @returns {Promise<Map<string, object>>} The valid records, by their canonical JSON.
   */
  async #checkElements(elements) {
    const records = new Map()
    for (const entry of elements) {
      if (typeof entry?.element !== 'string') continue
      const checked = this.#records.get(entry.element)?.record ?? this.#checked.get(entry.element)
      if (checked) {
        records.set(entry.element, checked)
        continue
      }
      let record
      try {
        record = entry.element.length <= MAX_RECORD_BYTES ? JSON.parse(entry.element) : null
      } catch {
        this.#onLog('grant-log:reject-malformed', { resource: this.#resource })
        continue
      }
      const valid = await this.#verifyRecord(record)
      if (!valid) {
        this.#onLog('grant-log:reject-invalid-signature', { resource: this.#resource, record })
        continue
      }
      const full = valid.after ? undefined : this.#full.get(names.get(valid))
      if (full) for (const element of full) records.set(element, this.#records.get(element).record) // held already, with what it knew
      else records.set(canonicalJSON(valid), valid)
    }
    return records
  }

  /** @returns {boolean} Whether this node can sign as `podId`: its own pod id, or an admin identity in its wallet. */
  isOwn(podId) {
    return this.#own.get(podId) === true
  }

  /** Which of the admins are identities of this wallet. */
  async #findOwn() {
    for (const podId of this.#effective.everAdmins) {
      if (this.#own.has(podId)) continue
      this.#own.set(podId, false)
      try {
        if ((await this.#wallet.getPublicKeyBytes(podId))?.length > 0) this.#own.set(podId, true)
      } catch { /* not an identity of this wallet */ }
    }
  }

  /**
   * What goes with a log that this node sends: if its pod id is no admin but
   * other identities of its wallet are, a statement signed by each of them.
   * It does not expire: it counts for as long as the identity is an admin.
   * @returns {Promise<Array<{signedBy: string, founder: string, signedByPubKeyBytes: string, signature: string}>>}
   */
  async speaksFor() {
    const { admins } = this.#effective
    if (admins.has(this.#localPodId)) return []
    const out = []
    for (const signedBy of [...admins].filter((podId) => this.isOwn(podId)).slice(0, MAX_SPEAKS_FOR)) {
      const founder = this.#founder
      if (this.#statements.get(signedBy)?.founder !== founder) {
        this.#statements.set(signedBy, {
          signedBy,
          founder,
          signedByPubKeyBytes: encodeBase64url(await this.#wallet.getPublicKeyBytes(signedBy)),
          signature: encodeBase64url(await this.#wallet.sign(signedBy, speaksForPayload(this.#resource, founder, this.#localPodId, signedBy))),
        })
      }
      out.push(this.#statements.get(signedBy))
    }
    return out
  }

  /**
   * @param {string} from - The peer at the other end of the connection.
   * @param {*} statements - What it sent of its `speaksFor()`.
   * @returns {Promise<string[]>} `from`, and the identities that have signed that it speaks for them on this resource.
   */
  async speakersOf(from, statements) {
    const speakers = [from]
    for (const statement of Array.isArray(statements) ? statements.slice(0, MAX_SPEAKS_FOR) : []) {
      try {
        const { signedBy, founder, signedByPubKeyBytes, signature } = statement
        if (typeof signedBy !== 'string' || typeof founder !== 'string' || speakers.includes(signedBy)) continue
        if (this.#founder !== null && founder !== this.#founder) continue // another resource of the same name
        const key = decodeBase64url(signedByPubKeyBytes)
        if (await podIdFromRawPublicKey(key) !== signedBy) continue
        if (await this.#verifyWallet(key, decodeBase64url(signature), speaksForPayload(this.#resource, founder, from, signedBy))) speakers.push(signedBy)
      } catch (err) {
        if (isVerifyOrderError(err)) throw err
      }
    }
    return speakers
  }

  /**
   * Merge what the connected peer `from` sent: a whole log, or one page of a
   * transfer (see "Pages" in the module doc comment). What it takes away
   * counts at once. What it adds counts when all pages are here, and only if
   * the result says that `from`, or an identity that it speaks for, is an
   * admin: any peer can leave a revocation out of what it sends.
   *
   * @param {string} from - The peer at the other end of the connection.
   * @param {{elements: Array<{element: string, tags: string[]}>}} log
   * @param {{id: string, i: number, n: number}|null} [page]
   * @param {string[]} [speakers] - What `speakersOf()` returned for the message.
   * @param {(bytes: number, isChecked: boolean) => void} [onNew] - Told how much of it is not held here and signed by an admin, if anything,
   *   and whether any of that had to be checked: not if it is the same that has come before.
   * @returns {Promise<boolean|null>} Whether the page was taken; for the last one, whether every revocation of the transfer is now held.
   *   `null`: not now, as other transfers of this sender are under way. Send the log again later.
   */
  async mergeFrom(from, log, page = null, speakers = [from], onNew = undefined) {
    if (!Array.isArray(log?.elements)) return false
    const records = await this.#checkElements(log.elements)
    await this.ready()
    // No await from here to the replay.
    if (records.size === 0) return log.elements.length === 0 && (page === null || page.n === 1)

    const known = this.#compute([...this.#recordsWith(records, false)])
    let all = records
    let complete = true
    let staged = true
    let busy = false
    let signers = known.everAdmins
    if (page !== null && page.n > 1) {
      const transfer = this.#stage(from, records, page, speakers, speakers.some((podId) => known.admins.has(podId)))
      staged = typeof transfer === 'object'
      busy = transfer === 'busy'
      complete = staged && transfer.seen.size === transfer.n
      // The first pages show who is an admin, the others do not.
      if (staged) for (const podId of known.everAdmins) transfer.signers.add(podId)
      if (staged) signers = transfer.signers
      if (complete) {
        all = transfer.records
        this.#unstage(from, page.id)
      }
    }

    let bytes = 0
    let isChecked = false
    for (const [element, record] of records) {
      if (!signers.has(record.signedBy) || this.#records.get(element)?.vouched) continue
      bytes += element.length
      if (this.#records.has(element)) continue
      isChecked ||= !this.#checked.has(element)
      this.#rememberChecked(element, record)
    }
    if (staged && bytes > 0) onNew?.(bytes, isChecked)

    if (complete && speakers.some((podId) => this.#vouches(podId, all, known))) {
      const { everAdmins } = this.#compute([...this.#recordsWith(all, true)])
      for (const [element, record] of all) if (everAdmins.has(record.signedBy)) this.#add(element, record, true)
    } else if (this.#founder !== null) {
      // Without the signer's authority a record has no effect, and is not kept: anyone can sign any number of them.
      for (const [element, record] of records) {
        if (record.action !== 'revoke' && record.scope !== this.adminScope) continue
        if (!known.everAdmins.has(record.signedBy)) continue
        // An earlier start of the founder, who is an admin here: it adds nobody, and shows that what it revoked since then counts.
        if (record.pubKey === this.#founder && record.signedBy === record.pubKey && record.action === 'grant' && this.#effective.admins.has(record.pubKey)) {
          this.#add(element, record, true)
          continue
        }
        const takesAway = record.action === 'revoke' && this.#effective.grants.get(record.pubKey)?.has(record.scope)
        if (takesAway || this.#unvouchedBytes + element.length <= MAX_UNVOUCHED_BYTES) this.#add(element, record, false)
      }
    }
    await this.#replay()
    if (busy) return null
    if (!complete) return staged && page.i < page.n - 1 // the last page of a transfer with a gap is not confirmed
    return [...all].every(([element, record]) => record.action !== 'revoke' || this.#records.has(element))
  }

  /** Whether `podId` is an admin according to the complete log that was sent for it, and nothing held here says that it no longer is. */
  #vouches(podId, all, known) {
    if (this.#records.size > 0 && !known.admins.has(podId) && known.everAdmins.has(podId)) return false
    return this.#compute([...this.#recordsWith(all, true)]).admins.has(podId)
  }

  #unstage(from, id) {
    const transfers = this.#staged.get(from)
    transfers?.delete(id)
    if (transfers?.size === 0) this.#staged.delete(from)
  }

  /**
   * Keep a page until its transfer is complete. If there is no room, the
   * transfer that began last gives way, so that the others can finish.
   * @returns {object|'busy'|'too large'}
   */
  #stage(from, records, { id, i, n }, speakers, admin) {
    const name = JSON.stringify([from, id])
    if (this.#givenUp.has(name)) return 'busy'
    if (!this.#staged.has(from) && this.#staged.size >= MAX_STAGED_SENDERS) {
      const isAdmin = ([, transfers]) => [...transfers.values()].some((transfer) => transfer.admin)
      const [other] = [...this.#staged].find((entry) => !isAdmin(entry)) ?? [...this.#staged][0]
      this.#staged.delete(other)
    }
    const transfers = this.#staged.get(from) ?? new Map()
    this.#staged.set(from, transfers)
    let transfer = transfers.get(id)
    if (transfer?.n !== n) {
      transfers.delete(id)
      transfers.set(id, transfer = { n, seen: new Set(), records: new Map(), signers: new Set(), bytes: 0, admin, touched: 0 })
    }
    transfer.touched = Date.now()
    // The removal of an admin can come while its transfers are under way.
    if ([...transfers.values()].some((other) => other.admin) && this.#removed(speakers, () => [...transfer.records, ...records]).length > 0) {
      for (const other of transfers.values()) other.admin = false
    }
    transfer.admin ||= admin
    if (transfer.seen.has(i)) return transfer
    let bytes = 64
    for (const element of records.keys()) if (!transfer.records.has(element)) bytes += 2 * element.length
    const isTooMuch = () => {
      const all = [...transfers.values()]
      const byAdmin = all.some((other) => other.admin)
      return all.length > (byAdmin ? MAX_STAGED_ADMIN_TRANSFERS : MAX_STAGED_TRANSFERS) ||
        all.reduce((sum, other) => sum + other.bytes, bytes) > (byAdmin ? MAX_STAGED_ADMIN_BYTES : MAX_STAGED_BYTES)
    }
    if (isTooMuch() && !transfer.admin) transfer.admin = this.#showsAdmin(speakers, new Map([...transfer.records, ...records]))
    if (isTooMuch()) {
      for (const [other, { touched }] of transfers) if (transfer.touched - touched > STALE_MS) transfers.delete(other)
    }
    while (isTooMuch()) {
      if (transfers.size === 1) {
        this.#unstage(from, id)
        this.#onLog('grant-log:transfer-dropped', { resource: this.#resource, from, reason: 'too large' })
        return 'too large'
      }
      const last = [...transfers.keys()].at(-1)
      transfers.delete(last)
      this.#givenUp.add(JSON.stringify([from, last]))
      if (this.#givenUp.size > 256) this.#givenUp.delete(this.#givenUp.values().next().value)
      if (last === id) return 'busy'
    }
    transfer.seen.add(i)
    transfer.bytes += bytes
    for (const [element, record] of records) transfer.records.set(element, record)
    return transfer
  }

  /** Whether these records, with those held, show that one of the speakers is an admin or was one. Not one that is known here to be removed. */
  #showsAdmin(speakers, records) {
    const { everAdmins } = this.#compute([...this.#recordsWith(records, true)])
    const removed = this.#removed(speakers, () => records)
    return speakers.some((podId) => everAdmins.has(podId) && !removed.includes(podId))
  }

  /** The speakers that the records held here show as removed admins, and that `more()` does not make an admin again. */
  #removed(speakers, more) {
    const held = this.#compute([...this.#recordsWith(new Map(), false)])
    const removed = speakers.filter((podId) => held.everAdmins.has(podId) && !held.admins.has(podId))
    if (removed.length === 0) return removed
    const { admins } = this.#compute([...this.#recordsWith(new Map(more()), false)])
    return removed.filter((podId) => !admins.has(podId))
  }

  /**
   * Whether this peer has nothing to do with the resource, as far as is known
   * here: it is not the founder, no record names it, and what it has sent of an
   * unfinished transfer does not show that it is an admin. Nobody is a
   * stranger while the founder is not known.
   * @param {string[]} speakers - What `speakersOf()` returned.
   * @returns {boolean}
   */
  isStranger(speakers) {
    if (this.#founder === null || speakers.includes(this.#founder)) return false
    const named = this.peers()
    if (speakers.some((podId) => named.has(podId))) return false
    return ![...this.#staged.get(speakers[0])?.values() ?? []].some(({ records }) => this.#showsAdmin(speakers, records))
  }

  /** The records held (only the vouched ones, if `vouched`), and `more`. */
  * #recordsWith(more, vouched) {
    for (const [element, held] of this.#records) if ((held.vouched || !vouched) && !more.has(element)) yield held.record
    yield* more.values()
  }

  // -----------------------------------------------------------------------
  // Replay
  // -----------------------------------------------------------------------

  /**
   * Deterministic total order comparator over live (parsed) records --
   * ascending `at`; ties broken `grant` before `revoke`; remaining ties
   * broken by signature bytes (arbitrary, stable, identical on every peer).
   *
   * @param {object} a
   * @param {object} b
   * @returns {number}
   */
  static #compareRecords(a, b) {
    if (a.at !== b.at) return a.at - b.at
    const rank = (r) => (r.action === 'grant' ? 0 : 1)
    if (rank(a) !== rank(b)) return rank(a) - rank(b)
    if (a.signature < b.signature) return -1
    if (a.signature > b.signature) return 1
    return 0
  }

  /**
   * What is in effect: what the vouched records grant, without what the
   * records held altogether take away (see "Pages" in the module doc comment).
   * @returns {{admins: Set<string>, grants: Map<string, Set<string>>, founder: string|null, everAdmins: Set<string>, revoked: Map<string, Map<string, number>>, last: Map<string, Map<string, object>>, heldBack: Map<string, object[]>}}
   */
  #computeEffective() {
    const none = new Map()
    const granted = this.#compute([...this.#recordsWith(none, true)])
    if (![...this.#records.values()].some(({ vouched }) => !vouched)) return { ...granted, vouchedAdmins: granted.everAdmins }
    const known = this.#compute([...this.#recordsWith(none, false)])
    const grants = new Map()
    for (const [pubKey, scopes] of granted.grants) {
      const both = new Set([...scopes].filter((scope) => known.grants.get(pubKey)?.has(scope)))
      if (both.size > 0) grants.set(pubKey, both)
    }
    const admins = new Set([...granted.admins].filter((admin) => known.admins.has(admin)))
    return { admins, grants, founder: granted.founder, everAdmins: known.everAdmins, revoked: known.revoked, last: granted.last, heldBack: known.heldBack, counted: known.counted, madeAdmin: known.madeAdmin, vouchedAdmins: granted.everAdmins }
  }

  /**
   * Replay `records` (already verified, see `mergeRemote()`/local
   * construction) in deterministic order, computing the authorized admin set
   * and per-pubKey effective grants. `everAdmins`: every identity that was an
   * admin at some point of the order. `revoked`: since when a scope is
   * revoked, by its pubKey (the first revocation after the last grant);
   * `-Infinity` if it was only ever granted by somebody who may not grant it.
   * `last`: the record that counts, by pubKey and scope.
   *
   * @param {object[]} records
   * @returns {{admins: Set<string>, grants: Map<string, Set<string>>, founder: string|null, everAdmins: Set<string>, revoked: Map<string, Map<string, number>>, last: Map<string, Map<string, object>>, heldBack: Map<string, object[]>}}
   */
  #compute(records) {
    records.sort(GrantLog.#compareRecords)

    // A copy of a record that does not say what it knew says nothing beside the one that does.
    const full = new Set()
    for (const record of records) if (record.after) full.add(names.get(record))
    const adminScope = this.adminScope
    const adminSet = new Set()
    const everAdmins = new Set()
    let founder = null
    /** @type {Map<string, object>} admin -> the record that first made it one */
    const madeAdmin = new Map()
    /** @type {Map<string, Map<string, Weighing>>} pubKey -> scope -> the records by somebody who was an admin then */
    const counted = new Map()
    /** @type {Map<string, Map<string, number>>} */
    const revoked = new Map()
    const inner = (map, pubKey) => map.get(pubKey) ?? map.set(pubKey, new Map()).get(pubKey)

    for (const record of records) {
      const { pubKey, scope, action, signedBy } = record
      if (full.size > 0 && !record.after && full.has(names.get(record))) continue
      const isAdminScope = scope === adminScope
      const isBootstrap = isAdminScope && adminSet.size === 0 && action === 'grant' && signedBy === pubKey &&
        (this.#founder === null || pubKey === this.#founder)
      const authorized = isBootstrap || adminSet.has(signedBy)
      if (!authorized) {
        if (action === 'grant' && !counted.get(pubKey)?.has(scope)) inner(revoked, pubKey).set(scope, -Infinity)
        continue
      }
      if (isBootstrap && founder === null) founder = pubKey

      const byScope = inner(counted, pubKey)
      if (!byScope.has(scope)) byScope.set(scope, new Weighing(nameOf))
      const granted = byScope.get(scope).add(record)
      if (isAdminScope) {
        if (granted) {
          adminSet.add(pubKey)
          everAdmins.add(pubKey)
          if (!madeAdmin.has(pubKey)) madeAdmin.set(pubKey, record)
        } else adminSet.delete(pubKey)
      }
    }

    const grants = new Map()
    const last = new Map()
    const heldBack = new Map()
    for (const [pubKey, byScope] of counted) {
      const active = new Set()
      for (const [scope, about] of byScope) {
        const result = about.result()
        inner(last, pubKey).set(scope, result.last)
        if (result.granted) {
          active.add(scope)
          revoked.get(pubKey)?.delete(scope)
        } else inner(revoked, pubKey).set(scope, result.since)
        if (result.heldBack.length > 0) heldBack.set(keyOf({ pubKey, scope }), result.heldBack)
      }
      if (active.size > 0) grants.set(pubKey, active)
    }

    return { admins: adminSet, grants, founder, everAdmins, revoked, last, heldBack, counted, madeAdmin }
  }

  /**
   * Recompute the effective state and diff it against the previous
   * snapshot, calling `registry.grantCapabilities()`/`revokeCapabilities()`
   * ONLY for scopes that actually appeared/disappeared for each pubKey --
   * see the module doc comment's replay-diffing section for why this is
   * not just "revoke everything, re-grant the fresh set".
   *
   * If this is the first time a bootstrap takes effect, its signer is kept as
   * the founder, and stored, before anything is granted.
   */
  async #replay() {
    this.#founder ??= this.#computeEffective().founder
    await this.#saveFounder()
    // No await from here on: two replays must not interleave.
    const next = this.#computeEffective()
    const prevGrants = this.#effective.grants

    const allPubKeys = new Set([...prevGrants.keys(), ...next.grants.keys()])
    for (const pubKey of allPubKeys) {
      const before = prevGrants.get(pubKey) || new Set()
      const after = next.grants.get(pubKey) || new Set()

      const added = [...after].filter((s) => !before.has(s))
      const removed = [...before].filter((s) => !after.has(s))

      // A scope in a namespace with a written grammar that does not follow it is not granted (the registry would
      // refuse it); it must not stop the replay of everything else.
      const grantable = added.filter((s) => isGrantableScope(s))
      if (grantable.length > 0) this.#registry.grantCapabilities(pubKey, grantable)
      if (removed.length > 0) this.#registry.revokeCapabilities(pubKey, removed)

      const { overridden, ignored } = this.#takeRevoked(pubKey, added, next.last.get(pubKey))
      if ((added.length > 0 || removed.length > 0) && this.#onGrantChange) {
        this.#onGrantChange({ pubKey, before, after, added, removed, overridden, ignored })
      }
    }

    this.#effective = next
    this.#version += 1
    this.#tellHeldBack()
    this.#onReplay?.()
    await this.#findOwn()
  }

  /** Report each grant once that does not count as it did not know of a revocation. */
  #tellHeldBack() {
    const { heldBack } = this.#effective
    for (const key of this.#heldBack.keys()) if (!heldBack.has(key)) this.#heldBack.delete(key)
    /** @type {Map<string, {scopes: string[], by: Set<string>}>} */
    const fresh = new Map()
    for (const [key, records] of heldBack) {
      const told = this.#heldBack.get(key)
      const unknown = records.filter((record) => !told?.has(names.get(record)))
      this.#heldBack.set(key, new Set(records.map((record) => names.get(record))))
      if (unknown.length === 0) continue
      const { pubKey, scope } = records[0]
      const change = fresh.get(pubKey) ?? fresh.set(pubKey, { scopes: [], by: new Set() }).get(pubKey)
      change.scopes.push(scope)
      for (const { signedBy } of unknown) change.by.add(signedBy)
    }
    for (const [pubKey, { scopes, by }] of fresh) this.#onHeldBack?.({ pubKey, scopes, by: [...by] })
  }

  // -----------------------------------------------------------------------
  // Introspection / serialization
  // -----------------------------------------------------------------------

  /** @returns {{admins: string[], grants: Object<string, string[]>}} A snapshot of the last replay. */
  effective() {
    const grants = {}
    for (const [pubKey, scopes] of this.#effective.grants) grants[pubKey] = [...scopes]
    return { admins: [...this.#effective.admins], grants }
  }

  /**
   * @param {string} pubKey
   * @param {string} action - Bare capability suffix, e.g. 'write'.
   * @returns {number|undefined} The `at` of the record that took it away; `-Infinity` if no admin ever granted it, only somebody else;
   *   `undefined` if `pubKey` has it, or no record says anything about it.
   */
  revokedAt(pubKey, action) {
    return this.#effective.revoked.get(pubKey)?.get(scopeFor(this.#resource, action))
  }

  /**
   * @param {string} action
   * @returns {number|undefined} The latest `at` that `revokedAt()` gives for any peer, without those that are too far ahead: a
   *   single one, for whatever name, would hide all others.
   */
  lastRevokedAt(action) {
    const scope = scopeFor(this.#resource, action)
    let last
    for (const byScope of this.#effective.revoked.values()) {
      const at = byScope.get(scope)
      if (Number.isSafeInteger(at) && msUntilUsable(at) === 0 && !(last >= at)) last = at
    }
    return last
  }

  /**
   * The identity that created this resource, as far as this peer knows -- see
   * the module doc comment's "Founder" section. It stays the founder if its
   * admin scope is later revoked. `null` while none is known; one kept in
   * `founderStore` is known once `ready()` has resolved.
   * @returns {string|null}
   */
  founder() {
    return this.#founder
  }

  /** @param {string} podId @returns {boolean} Whether it is the founder, or an admin after the last replay. */
  isAdministrator(podId) {
    return podId === this.#founder || this.#effective.admins.has(podId)
  }

  /**
   * @returns {{elements: Array<{element: string, tags: string[]}>, tombstones: string[]}}
   *   The whole log, in the form of an `ORSet`, as `mergeRemote()` takes it.
   *   Without the bootstrap records of anyone but the founder (they have no
   *   effect on any replay that has this founder), and without the grants that
   *   no admin's complete log has vouched for.
   */
  toJSON() {
    const elements = [...this.#records].filter(([, { record, vouched }]) => (vouched || record.action === 'revoke') && !this.#isOthersBootstrap(record)).map(([element]) => asElement(element))
    return { elements, tombstones: [] }
  }

  #isOthersBootstrap({ pubKey, scope, action, signedBy }) {
    return this.#founder !== null && scope === this.adminScope && action === 'grant' && signedBy === pubKey && pubKey !== this.#founder
  }

  /** `seq` of the newest record. */
  get seq() {
    return this.#seq
  }

  /** `seq` of the last grant. */
  get grantsSeq() {
    return this.#grantsSeq
  }

  /** `seq` of the newest record that others must be told of: a revocation, or a grant of what was revoked before. */
  get newsSeq() {
    return this.#newsSeq
  }

  /** Changes whenever `outgoing()` may. */
  get version() {
    return this.#version
  }

  /** @returns {boolean} Whether this node is an admin, or was one, under any identity of its wallet: then it tells others of revocations. */
  tellsOthers() {
    return [...this.#effective.everAdmins].some((podId) => this.isOwn(podId))
  }

  /** @returns {string[]} The admins. */
  admins() {
    return [...this.#effective.admins]
  }

  /** @returns {boolean} Whether there is an admin, or was one. */
  hasHadAdmins() {
    if (this.#hadAdmins.version !== this.#version) {
      this.#hadAdmins = { version: this.#version, is: this.#compute([...this.#recordsWith(new Map(), true)]).everAdmins.size > 0 }
    }
    return this.#hadAdmins.is
  }

  /** @param {string} pubKey @returns {boolean} Whether it has any access. */
  hasAccess(pubKey) {
    return this.#effective.grants.has(pubKey)
  }

  /** @returns {boolean} Whether one of these identities is an admin. */
  hasAdmin(podIds) {
    return podIds.some((podId) => this.#effective.admins.has(podId))
  }

  /** @returns {Set<string>} Every peer that a record names, this one too. */
  peers() {
    const peers = new Set()
    for (const { record } of this.#records.values()) peers.add(record.pubKey).add(record.signedBy)
    return peers
  }

  /**
   * What to send another peer, in the order in which it is safest to have:
   * the records about admins, which show who may revoke, then the
   * revocations, then the grants. A grant that is not in effect here is left out.
   * @param {object} [opts]
   * @param {number} [opts.since] - Only what others must be told of and is newer than this `seq`: the revocations, and the grants that came after one.
   * @param {number} [opts.grantsSince] - Only the grants that are newer than this `seq`, with all revocations of the same, and the records about admins.
   * @returns {string[]} elements
   */
  outgoing({ since, grantsSince } = {}) {
    if (grantsSince !== undefined) {
      const fresh = new Set()
      for (const { record, seq } of this.#records.values()) if (record.action === 'grant' && seq > grantsSince) fresh.add(keyOf(record))
      return this.outgoing().filter((element) => {
        const { record, seq } = this.#records.get(element)
        // With the grants before it: a new one may know of a revocation through them.
        return record.scope === this.adminScope || (fresh.has(keyOf(record)) && (record.action === 'revoke' || record.after || seq > grantsSince))
      })
    }
    const { everAdmins, vouchedAdmins, grants: effective } = this.#effective
    const isNew = ({ seq }) => since === undefined || seq > since
    const newlyRevoked = new Set()
    const newlyGranted = new Set()
    for (const held of this.#records.values()) {
      if (!isNew(held)) continue
      if (held.record.action === 'revoke') newlyRevoked.add(keyOf(held.record))
      else if (held.record.after) newlyGranted.add(keyOf(held.record))
    }
    const admin = []
    const revocations = []
    const grants = []
    for (const [element, held] of this.#records) {
      const { record, vouched } = held
      // Who gets this log could not see that the signer was an admin, and would not keep the record.
      if (!everAdmins.has(record.signedBy) || !vouchedAdmins.has(record.signedBy)) continue
      if (record.action === 'grant' && (!vouched || this.#isOthersBootstrap(record))) continue
      if (record.scope === this.adminScope) admin.push([element, record])
      else if (record.action === 'revoke') {
        if (isNew(held)) revocations.push([element, record])
      } else if (effective.get(record.pubKey)?.has(record.scope)) {
        const key = keyOf(record)
        if (since === undefined || newlyRevoked.has(key) || (this.#revoked.has(key) && (isNew(held) || (record.after && newlyGranted.has(key))))) grants.push([element, record])
      }
    }
    return [admin, revocations, grants].flatMap((part) => part.sort(([, a], [, b]) => GrantLog.#compareRecords(a, b)).map(([element]) => element))
  }

  /**
   * What an admin has forgotten that made grants which do not count here: the revocations that they lack, without those that
   * another one of these knew, and for the signer of each the record that made it an admin. Anybody may pass them on, as they are signed.
   * @param {string[]} speakers - Who signed the grants.
   * @param {Set<string>} told - The grants that are left out. Those that are looked at here are added.
   * @param {Set<string>} has - Elements that came from there just now.
   * @returns {string[]} elements, at most `MAX_FORGOTTEN_BYTES`. The next grant knows these, and then the rest can follow.
   */
  forgottenBy(speakers, told, has) {
    const { heldBack, counted, madeAdmin } = this.#effective
    const elements = new Set()
    let bytes = 0
    for (const grants of heldBack.values()) {
      const grant = grants.findLast(({ signedBy, after }) => after && speakers.includes(signedBy))
      if (!grant || told.has(nameOf(grant))) continue
      if (bytes > MAX_FORGOTTEN_BYTES / 2) break // in the next transfer
      told.add(nameOf(grant))
      const about = counted.get(grant.pubKey).get(grant.scope)
      const lacks = about.lackedBy(grant)
      const known = knownTo(lacks, groupByName(about.records, nameOf))
      for (const revocation of lacks) {
        if (known.has(nameOf(revocation)) || has.has(canonicalJSON(revocation))) continue
        const some = [revocation]
        for (let { signedBy } = revocation; madeAdmin.has(signedBy) && !some.includes(madeAdmin.get(signedBy)); { signedBy } = some.at(-1)) some.push(madeAdmin.get(signedBy))
        const fresh = some.map(canonicalJSON).filter((element) => !elements.has(element))
        const size = fresh.reduce((sum, element) => sum + element.length, 0)
        if (bytes + size > MAX_FORGOTTEN_BYTES) break
        bytes += size
        for (const element of fresh) elements.add(element)
      }
    }
    return [...elements].map((element) => [element, JSON.parse(element)])
      .sort(([, a], [, b]) => (b.scope === this.adminScope) - (a.scope === this.adminScope) || GrantLog.#compareRecords(a, b)).map(([element]) => element)
  }

  #hashes() {
    if (this.#hashed.version !== this.#version) {
      const [hashes, old] = [[], []]
      let bytes = 0
      for (const element of this.outgoing()) {
        bytes += element.length
        const held = this.#records.get(element)
        held.hash ??= hashOf(element)
        held.oldHash ??= held.record.after ? hashOf(canonicalJSON(withoutAfter(held.record))) : held.hash
        hashes.push(held.hash)
        old.push(held.oldHash)
      }
      const digestOf = (some) => `${some.length}-${encodeTable(tableOf(some, 1))}`
      this.#hashed = { version: this.#version, hashes, old, digest: digestOf(hashes), oldDigest: digestOf(old), bytes }
    }
    return this.#hashed
  }

  /** @returns {string} The same for two logs that give the same `outgoing()`. */
  digest() {
    return this.#hashes().digest
  }

  /** @returns {string} The same, without what the records say that they knew: releases before 0.39.0 do not keep that. */
  oldDigest() {
    return this.#hashes().oldDigest
  }

  /** @returns {number} The size of `outgoing()`. */
  get bytes() {
    return this.#hashes().bytes
  }

  /**
   * @param {object} [opts]
   * @param {boolean} [opts.old] - As for `oldDigest()`.
   * @returns {Uint32Array} The digests of the parts of `outgoing()`: see `internal/admin-sync.mjs`.
   */
  table({ old = false } = {}) {
    const { hashes, old: oldHashes } = this.#hashes()
    return tableOf(old ? oldHashes : hashes, partsFor(hashes.length))
  }

  /**
   * What a log with this `table()` may lack. Its other parts are the same, so
   * it does not get a grant without a revocation of it that is known here: it
   * has it, or it comes before the grant. The grants come part by part: a part
   * that has arrived completely is not sent again when the rest did not.
   * @param {Uint32Array} theirs
   * @param {object} [opts]
   * @param {boolean} [opts.backwards] - The grants from the last part to the first.
   * @param {boolean} [opts.old] - `theirs` is a table of the old kind.
   * @returns {string[][]} What is to be sent in one transfer together.
   */
  lackedBy(theirs, { backwards = false, old = false } = {}) {
    const parts = theirs.length / 2
    const own = tableOf(old ? this.#hashes().old : this.#hashes().hashes, parts)
    const first = []
    const grants = Array.from({ length: parts }, () => [])
    for (const element of this.outgoing()) {
      const { record, hash, oldHash } = this.#records.get(element)
      const part = (old ? oldHash : hash)[0] & (parts - 1)
      if (own[part * 2] === theirs[part * 2] && own[part * 2 + 1] === theirs[part * 2 + 1]) continue
      if (record.action === 'revoke' || record.scope === this.adminScope) first.push(element)
      else grants[part].push(element)
    }
    if (backwards) grants.reverse()
    const transfers = []
    let bytes = 0
    for (const [i, element] of [first, ...grants].flat().entries()) {
      bytes += element.length
      // The first one is small, as a log that was just opened shows its admins when it is complete.
      if (transfers.length === 0 || bytes > (transfers.length === 1 && i >= first.length ? MAX_FIRST_BYTES : MAX_SHARED_BYTES)) {
        transfers.push([])
        bytes = element.length
      }
      transfers.at(-1).push(element)
    }
    return transfers
  }
}

/** The form of a record in a message. Releases up to 0.31.0 want a tag, and do nothing with it. */
function asElement(element) {
  return { element, tags: ['r'] }
}

/** @returns {{id: string, i: number, n: number}|null|undefined} `null`: a whole log in one message. `undefined`: not a page. */
function readPage(page) {
  if (page === undefined || page === null) return null
  const { id, i, n } = page
  const ok = typeof id === 'string' && id.length <= 64 && Number.isInteger(n) && n >= 1 && n <= MAX_PAGES && Number.isInteger(i) && i >= 0 && i < n
  return ok ? { id, i, n } : undefined
}

/** @param {string[]} elements @returns {string[][]} At most `LIST_PAGE_BYTES` in each, and at least one page. */
function paginate(elements) {
  const pages = [[]]
  let bytes = 0
  for (const element of elements) {
    const size = jsonBytes(element) + 32
    if (bytes > 0 && bytes + size > LIST_PAGE_BYTES - 4096) {
      pages.push([])
      bytes = 0
    }
    pages.at(-1).push(element)
    bytes += size
  }
  return pages
}

// ---------------------------------------------------------------------------
// MeshService wiring (Phase C consumer)
// ---------------------------------------------------------------------------

/**
 * Build a `MeshService` descriptor (`mesh-service.mjs`, Phase C) that
 * attaches a `GrantLog` for `resource` to a `PeerNode`, routing its wire
 * payloads over `ctx.onIncomingData()`/`ctx.sendTo()` under `envelopeType`.
 *
 * Known Phase C friction, noted per this phase's brief rather than silently
 * worked around: `attachService()`'s per-service handle is `{name,
 * backendScheme, teardown}` -- there is no field carrying the constructed
 * service instance back to the caller, so a `services: [...]` consumer that
 * (unlike a netway `Backend`) needs to actively call methods on what it
 * attached (`grant()`, `revoke()`, `bootstrapAdmin()`, `syncWith()`) has no
 * route to it through `attachService()`'s own return value alone. This
 * factory works around that with an `onReady(api)` callback invoked
 * synchronously from inside `attach()`, which is also why `bootstrapAdmin`
 * is NOT offered as an auto-run-on-attach constructor option: `MeshService.
 * attach()` is called synchronously and its return value is checked with
 * `typeof attachTeardown === 'function'` (`mesh-service.mjs`) -- an async
 * `attach()` would return a Promise there, which is not a function, so
 * `attachService()` would silently never call its teardown. Any
 * async setup this kind of service needs (signing a bootstrap record
 * requires `crypto.subtle`, which is inherently async) therefore has to be
 * exposed as a separately-awaitable method on the instance the caller gets
 * back via `onReady`, not run eagerly inside `attach()` itself. Worth
 * considering for a future Phase-C revision: an optional `instance` field
 * on `attachService()`'s returned handle.
 *
 * @param {object} opts
 * @param {string} opts.resource - e.g. `s3:my-bucket`. See `GrantLog`.
 * @param {string} [opts.envelopeType='grant-log']
 * @param {(api: {resource: string, grant: Function, revoke: Function,
 *   bootstrapAdmin: Function, syncWith: Function, revocationsConfirmed: Function, effective: Function,
 *   founder: Function, claimFounder: Function, ready: Function,
 *   pending: (pubKey: string) => Promise<void>|null, toJSON: Function}) => void} [opts.onReady] - Invoked synchronously
 *   inside `attach()` with the service's public API. This is the only way
 *   to get a handle back to call `grant()`/`bootstrapAdmin()`/etc. later
 *   (see the friction note above).
 * @param {Function} [opts.onLog]
 * @param {(change: {pubKey: string, before: Set<string>, after: Set<string>,
 *   added: string[], removed: string[], overridden: Array<{scope: string, by: string}>,
 *   ignored: string[]}) => void} [opts.onGrantChange] -
 *   Forwarded to `GrantLog`'s constructor. See that module's doc comment's
 *   "Change notification" section -- this is Phase E's (`key-distribution.mjs`)
 *   hook into "a pubKey just gained some capability on this resource".
 * @param {string} [opts.founder] - podId of the peer that created the
 *   resource; see `GrantLog`.
 * @param {{load: Function, save: Function}} [opts.founderStore] - See `GrantLog`.
 * @returns {import('./mesh-service.mjs').MeshService}
 */
export function createGrantLogService({ resource, envelopeType = DEFAULT_ENVELOPE_TYPE, onReady, onLog, onGrantChange, founder, founderStore } = {}) {
  if (!resource || typeof resource !== 'string') {
    throw new Error('createGrantLogService: resource is required and must be a non-empty string')
  }

  return {
    name: `grant-log:${resource}`,

    attach(peerNode, ctx) {
      /** @type {Set<() => void>} */
      const replayListeners = new Set()
      /** Changed in this replay. */
      const notAsked = new Set()
      const grantLog = new GrantLog({
        resource,
        localPodId: peerNode.podId,
        wallet: peerNode.wallet,
        registry: ctx.registry,
        onLog,
        founder,
        founderStore,
        // Wrap the caller-supplied onGrantChange (if any) so Phase E's
        // key-distribution wiring keeps working unmodified, while also
        // publishing this file's own curated ctx.emit() vocabulary -- see
        // module doc comment's "Observability events" section.
        onGrantChange(change) {
          const { pubKey, added, removed, overridden, ignored } = change
          if (added.length > 0) {
            ctx.emit('grant-log:grant-applied', { resource, pubKey, added })
            if (added.includes(grantLog.adminScope)) {
              ctx.emit('grant-log:admin-changed', { resource, pubKey, action: 'granted' })
            }
          }
          if (overridden.length > 0) {
            ctx.emit('grant-log:revocation-overridden', {
              resource, pubKey, scopes: overridden.map(({ scope }) => scope), by: [...new Set(overridden.map(({ by }) => by))],
            })
          }
          if (ignored.length > 0) ctx.emit('grant-log:revocation-ignored', { resource, pubKey, scopes: ignored })
          if (removed.length > 0) {
            ctx.emit('grant-log:revoke-applied', { resource, pubKey, removed })
            if (removed.includes(grantLog.adminScope)) {
              ctx.emit('grant-log:admin-changed', { resource, pubKey, action: 'revoked' })
              notAsked.add(pubKey)
            }
          }
          if (typeof onGrantChange === 'function') onGrantChange(change)
        },
        onHeldBack(grants) {
          if (grantLog.tellsOthers()) ctx.emit('grant-log:grant-held-back', { resource, ...grants })
        },
        onReplay() {
          // A store that is opened later does not ask them for the log.
          for (const pubKey of notAsked) {
            for (const node of [pubKey, spokenFor.get(pubKey)]) if (node !== undefined && !sendsForAdmin(node)) mySources().delete(node)
          }
          notAsked.clear()
          for (const cb of replayListeners) cb()
        },
      })

      const log = onLog || (() => {})
      let closed = false
      /** This `attach()`: the log is in memory, so another one does not have it. */
      const epoch = randomRequestId()

      // -- Incoming: one message of a sender after the other ---------------

      /** @type {Map<string, {bytes: number, tail: Promise<void>}>} */
      const queues = new Map()

      /** Grants that have arrived and are still being checked: sender -> merge -> its number. @type {Map<string, Map<Promise<void>, number>>} */
      const merging = new Map()
      let arrivals = 0

      /** The founder, a known admin, or a node that a known admin signs on. */
      const sendsForAdmin = (podId) => grantLog.isAdministrator(podId) || [...spokenFor].some(([identity, node]) => node === podId && grantLog.isAdministrator(identity))

      /**
       * Wait for the grants that have arrived by now and can matter for `pubKey`: those that it sent itself, and those of the founder
       * and the known admins. Anybody can send grants, so waiting for all would let a stranger hold up everybody.
       * @param {string} pubKey
       * @returns {Promise<void>|null} When they are in the registry, or refused. `null`: none is being checked.
       */
      function pending(pubKey) {
        const until = arrivals
        const open = () => {
          const merges = []
          for (const [from, own] of merging) {
            if (from !== pubKey && !sendsForAdmin(from)) continue
            for (const [merge, number] of own) if (number <= until) merges.push(merge)
          }
          // These can make another sender an admin whose grants have arrived too.
          return merges.length > 0 ? Promise.all(merges).then(open) : null
        }
        return open()
      }

      const unsubscribe = ctx.onIncomingData(envelopeType, (fromPubKey, data) => {
        if (!data || data.resource !== resource) return
        if (data.answer) return handleAnswer(fromPubKey, data.answer)
        if (data.ask) return handleAsk(fromPubKey, data.ask)
        if (data.have) return admins.handleHave(fromPubKey, data.have)
        if (data.want) return admins.handleWant(fromPubKey, data.want)
        if (data.gave) return admins.handleGave(fromPubKey, data.gave)
        if (!Array.isArray(data.orSet?.elements)) return
        const page = readPage(data.page)
        if (page === undefined) return
        const bytes = data.orSet.elements.reduce((sum, entry) => sum + (typeof entry?.element === 'string' ? entry.element.length : 0), 0)
        let queue = queues.get(fromPubKey)
        if (!queue) queues.set(fromPubKey, queue = { bytes: 0, tail: Promise.resolve() })
        if (queue.bytes > 0 && queue.bytes + bytes > MAX_QUEUED_BYTES) {
          log('grant-log-service:message-dropped', { from: fromPubKey, resource, reason: 'too much is waiting to be checked' })
          if (knownPeers().has(fromPubKey)) answer(fromPubKey, page, null)
          return
        }
        queue.bytes += bytes
        if (page !== null) admins.pageCame(fromPubKey)
        const merge = queue.tail = queue.tail.then(() => receive(fromPubKey, data, page)).catch((err) => {
          log('grant-log-service:merge-error', { from: fromPubKey, resource, error: err?.message || String(err) })
          if (knownPeers().has(fromPubKey)) answer(fromPubKey, page, false)
        }).then(() => {
          if (page !== null) admins.checked(fromPubKey)
          const own = merging.get(fromPubKey)
          own.delete(merge)
          if (own.size === 0) merging.delete(fromPubKey)
          queue.bytes -= bytes
          if (queue.bytes === 0 && queues.get(fromPubKey) === queue) queues.delete(fromPubKey)
        })
        if (!merging.has(fromPubKey)) merging.set(fromPubKey, new Map())
        merging.get(fromPubKey).set(merge, ++arrivals)
      })

      async function receive(from, { orSet, speaksFor }, page) {
        if (closed) return
        const before = grantLog.newsSeq
        const wasAdmin = adminNodes().size > 0
        const speakers = await grantLog.speakersOf(from, speaksFor)
        const taken = await grantLog.mergeFrom(from, orSet, page, speakers, (bytes, isChecked) => admins.gotNew(from, bytes, isChecked))
        if (!grantLog.isStranger(speakers)) answer(from, page, taken)
        if (grantLog.hasAdmin(speakers)) {
          mySources().add(from)
          peerFor(from) // the log may name only the identity that it speaks for
          for (const podId of speakers.slice(1)) if (grantLog.hasAdmin([podId])) spokenFor.set(podId, from)
        }
        if (grantLog.newsSeq > before) tellAll()
        if (!wasAdmin) for (const pubKey of adminNodes()) admins.tell(pubKey)
        admins.merged(from, page === null || page.i === page.n - 1)
        if (grantLog.hasAdmin(speakers)) remind(from, speakers, new Set(orSet.elements.map((entry) => entry?.element)))
      }

      /**
       * An admin whose page was loaded again has forgotten its revocations, and its new grants do not know of them. If no other admin
       * has them, only who holds them can tell it. Once for each such grant on a connection, and only to an admin.
       */
      async function remind(pubKey, speakers, has) {
        const peer = peerFor(pubKey)
        if (peer.reminding) return
        peer.reminding = true
        try {
          while (!closed) {
            const { starts } = peer
            if (peer.reminded.starts !== starts) peer.reminded = { starts, of: new Set() }
            const before = new Set(peer.reminded.of)
            const elements = grantLog.forgottenBy(speakers, peer.reminded.of, has)
            if (elements.length === 0) return
            try {
              await sendPages(pubKey, undefined, { elements })
            } catch (err) {
              if (peer.reminded.starts === starts) peer.reminded.of = before // again with what comes next from it
              if (peer.starts !== starts) continue
              log('grant-log-service:remind-failed', { to: pubKey, resource, error: err?.message || String(err) })
              return
            }
          }
        } finally {
          peer.reminding = false
        }
      }

      /** @param {boolean|null} taken - See `GrantLog.mergeFrom()`. */
      function answer(to, page, taken) {
        if (page === null || closed) return
        ctx.sendTo(to, envelopeType, { resource, answer: { id: page.id, i: page.i, epoch, ...(taken ? {} : { taken: false }), ...(taken === null ? { busy: true } : {}) } }).catch((err) => {
          log('grant-log-service:answer-failed', { to, resource, error: err?.message || String(err) })
        })
      }

      // -- Outgoing: pages, and their answers ------------------------------

      /**
       * `confirmed`: the peer has every revocation up to this `seq` of the log.
       * `stores`: the same for each store that it had open, by its `epoch`.
       * `answers`: whether it answers pages; `null` until known.
       * `starts` counts its connections, and how often it opened a store: an answer from before the last one confirms nothing.
       * `turn`: the end of the complete transfers that were asked for; `syncing`: the one among them that has not begun.
       * `reminded`: the grants of this admin that lack a revocation, and that it was told of: see `remind()`.
       * `sent`: the last transfers, by id; `basis`: the one that `confirmed` is from.
       * @type {Map<string, {confirmed: number, stores: Map<string, number>, starts: number, answers: boolean|null, answeredAt: number, waiting: Map<string, (answer: boolean|'refused'|'busy'|null) => void>,
       *   turn: Promise<void>, syncing: Promise<void>|null, sent: Map<string, {since: number, seq: number, last: number, at: number, starts: number, order: number}>, basis: object|null,
       *   telling: Promise<void>|null, again: boolean, told: number, toldAt: number, newsTimer: any, timer: any, askTimer: any, askedAt: number, retryMs: number, silentTries: number, reason: string|null,
       *   reminding: boolean, reminded: {starts: number, of: Set<string>}}>}
       */
      const peers = new Map()

      /** Admin identities that a node with another pod id speaks for: identity -> node. */
      const spokenFor = new Map()

      let transfers = 0

      function peerFor(pubKey) {
        let peer = peers.get(pubKey)
        if (!peer) {
          peer = {
            confirmed: 0, stores: new Map(), starts: 0, answers: null, answeredAt: 0, waiting: new Map(), turn: Promise.resolve(), syncing: null, sent: new Map(), basis: null,
            telling: null, again: false, told: 0, toldAt: 0, newsTimer: null, timer: null, askTimer: null, askedAt: -Infinity, retryMs: RETRY_MS, silentTries: 0, reason: null, reminding: false, reminded: { starts: -1, of: new Set() },
          }
          peers.set(pubKey, peer)
        }
        return peer
      }

      function isBehind(pubKey) {
        return grantLog.newsSeq > (peers.get(pubKey)?.confirmed ?? 0)
      }

      function handleAnswer(from, { id, i, epoch: store, taken, busy }) {
        const peer = peers.get(from)
        if (!peer) return
        peer.answers = true // also if it is too late: the next page waits longer
        peer.answeredAt = Date.now()
        const transfer = peer.sent.get(id)
        // The last page is confirmed only by a store that has them all.
        if (taken !== false && transfer && i === transfer.last && transfer.at === i && transfer.starts === peer.starts) {
          confirm(from, id, typeof store === 'string' ? store.slice(0, 64) : '')
        }
        peer.waiting.get(`${id}/${i}`)?.(taken !== false ? true : busy === true ? 'busy' : 'refused')
      }

      /**
       * One complete log at a time to each peer. What `tell()` sends is not in
       * turn: a revocation must not wait for a grant that is being sent.
       */
      function inTurn(peer, send) {
        const result = peer.turn.then(send)
        peer.turn = result.then(() => {}, () => {})
        return result
      }

      /**
       * Send the pages of one transfer, the next one when the last one is
       * answered. A peer that does not answer (0.31.0 and earlier) gets them
       * all, with a pause between them.
       * @param {string} pubKey
       * @param {number} [since] - See `GrantLog.outgoing()`.
       * @param {object} [opts]
       * @param {string[]} [opts.elements] - Send these: a part of the log, which says nothing about the revocations that the peer has.
       * @param {Promise<void>} [opts.stopped] - The peer has asked for them: it answers pages, though it may take long to check one. It resolves when the peer does not want them any more.
       * @param {() => boolean} [opts.may] - Asked before each page: `false` ends the transfer with an error, `code: 'GRANT_LOG_NO_ACCESS'`.
       * @returns {Promise<{store: string}|false>} The transfer, if the peer has confirmed that it has all pages; `false` if it does not answer.
       */
      async function sendPages(pubKey, since, { elements, may, stopped } = {}) {
        const peer = peerFor(pubKey)
        if (stopped) peer.answers = true
        const speaksFor = await grantLog.speaksFor()
        const id = randomRequestId()
        const pages = elements ? paginate(elements) : pagesFor(since)
        const transfer = { store: '', since: elements ? Infinity : since ?? 0, seq: grantLog.seq, last: pages.length - 1, at: 0, starts: peer.starts, order: ++transfers }
        peer.sent.set(id, transfer)
        if (peer.sent.size > MAX_SENT) peer.sent.delete(peer.sent.keys().next().value)
        for (const [i, some] of pages.entries()) {
          if (closed) throw new Error('grant-log: detached')
          if (may?.() === false) throw Object.assign(new Error('grant-log: the peer has no access any more'), { code: 'GRANT_LOG_NO_ACCESS' })
          transfer.at = i
          const key = `${id}/${i}`
          const answered = new Promise((resolve) => {
            const start = Date.now()
            let timer = setTimeout(late, stopped ? MAX_ANSWER_MS : peer.answers === null ? FIRST_ANSWER_MS : peer.answers ? ANSWER_MS : NO_ANSWER_MS)
            // While it answers other pages it is only busy, for example with those of other stores of this pod.
            function late() {
              const end = Math.min(Math.max(start, peer.answeredAt) + ANSWER_MS, start + MAX_ANSWER_MS)
              if (peer.answers && end > Date.now()) timer = setTimeout(late, end - Date.now())
              else done(false)
            }
            function done(answer) { // `null`: not known, it was not sent or the peer has started over
              clearTimeout(timer)
              peer.waiting.delete(key)
              resolve(answer)
            }
            peer.waiting.set(key, done)
            stopped?.then(() => done(null))
          })
          const message = { resource, orSet: { elements: some.map(asElement), tombstones: [] }, page: { id, i, n: pages.length } }
          if (speaksFor.length > 0) message.speaksFor = speaksFor
          try {
            // An answer, or a new connection, ends the wait too.
            await sendWithin(pubKey, message, answered.then((answer) => answer === false ? new Promise(() => {}) : undefined))
          } catch (err) {
            peer.waiting.get(key)?.(null)
            throw err
          }
          const answer = await answered
          if (closed) throw new Error('grant-log: detached')
          if (answer === null) throw new Error('grant-log: the connection was closed, or the peer opened its store again')
          if (answer === 'refused' || answer === 'busy') throw notConfirmed(pubKey, `page ${i + 1} of ${pages.length} was not taken`, { refused: true, busy: answer === 'busy' })
          if (answer) {
            if (i === transfer.last) return transfer
            continue
          }
          if (peer.answers) throw notConfirmed(pubKey, `page ${i + 1} of ${pages.length} was not answered`)
          peer.answers = false
          if (i < transfer.last) await new Promise((resolve) => setTimeout(resolve, NO_ANSWER_PAUSE_MS))
        }
        return false
      }

      /** `ctx.sendTo()`, but not for ever: rejects after `SEND_MS`, with the code of a message that was not confirmed. `until` ends the wait earlier. */
      async function sendWithin(pubKey, message, until) {
        const sending = ctx.sendTo(pubKey, envelopeType, message)
        let timer
        const late = new Promise((_, reject) => {
          timer = setTimeout(() => reject(notConfirmed(pubKey, `a message did not go out within ${SEND_MS / 1000} s`)), SEND_MS)
          timer.unref?.()
        })
        try {
          await Promise.race(until ? [sending, late, until] : [sending, late])
        } finally {
          clearTimeout(timer)
        }
      }

      function notConfirmed(pubKey, detail, more) {
        return Object.assign(new Error(`The grant is made here, but '${pubKey}' has not confirmed it (${detail}; is its store open?). Call grant() again`), { code: 'GRANT_LOG_NOT_CONFIRMED', detail, ...more })
      }

      let made = { version: -1, since: undefined, pages: [] }
      /** The pages for a peer; kept, as most peers need the same. */
      function pagesFor(since) {
        if (made.version !== grantLog.version || made.since !== since) {
          made = { version: grantLog.version, since, pages: paginate(grantLog.outgoing({ since })) }
        }
        return made.pages
      }

      /** `store` has all of the transfer `id`, and so all of the log if it had everything that the transfer left out. */
      function confirm(pubKey, id, store) {
        const peer = peerFor(pubKey)
        if (closed) return
        const transfer = peer.sent.get(id)
        transfer.store = store
        let has = peer.stores.get(store) ?? 0
        if (transfer.since <= has) has = Math.max(has, transfer.seq)
        peer.stores.delete(store)
        peer.stores.set(store, has)
        if (peer.stores.size > MAX_PEER_STORES) peer.stores.delete(peer.stores.keys().next().value)
        if (peer.basis?.starts === transfer.starts && peer.basis.order > transfer.order) return
        const wasBehind = isBehind(pubKey)
        // A peer with two open stores answers twice: what counts is the one that has less.
        peer.confirmed = peer.basis === transfer ? Math.min(peer.confirmed, has) : has
        peer.basis = transfer
        if (isBehind(pubKey)) {
          if (!peer.telling) tell(pubKey)
          return
        }
        peer.reason = null
        peer.retryMs = RETRY_MS
        peer.silentTries = 0
        if (wasBehind) ctx.emit('grant-log:revocations-confirmed', { resource, by: pubKey })
      }

      /** Whether the node, or an admin identity that it has, has any access. */
      const hasAccess = (pubKey) => grantLog.hasAccess(pubKey) || [...spokenFor].some(([podId, node]) => node === pubKey && grantLog.hasAccess(podId))

      /**
       * Send `pubKey` the whole log. Calls that come while one is waiting for
       * its turn share that one, as it sends the log as it is then. A peer
       * that loses its access meanwhile gets no more of it.
       * @returns {Promise<void>} Rejects if it could not be sent, or if a peer
       *   that answers does not confirm it (`code: 'GRANT_LOG_NOT_CONFIRMED'`).
       */
      function syncWith(pubKey) {
        const peer = peerFor(pubKey)
        const hadAccess = hasAccess(pubKey)
        const may = () => !hadAccess || hasAccess(pubKey)
        peer.syncing ??= inTurn(peer, async () => {
          peer.syncing = null
          for (let tries = 1; ; tries++) {
            const { starts } = peer
            try {
              await sendPages(pubKey, undefined, { may })
              return
            } catch (err) {
              if (err?.code === 'GRANT_LOG_NO_ACCESS') return
              if (closed || tries >= (err?.busy ? MAX_BUSY_TRIES : MAX_SYNC_TRIES) || !(err?.refused || peer.starts !== starts)) throw err
              // Several stores of this pod send to the peer at once: not all at the same time again.
              if (err.busy) await new Promise((resolve) => setTimeout(resolve, Math.min(BUSY_MS * 2 ** (tries - 1), MAX_BUSY_MS) * (0.5 + randomFraction() / 2)))
            }
          }
        })
        return peer.syncing
      }

      // -- Revocations: every peer that is known is told until it confirms --

      /** Send `pubKey` the revocations it has not confirmed. One attempt at a time. */
      function tell(pubKey) {
        const peer = peerFor(pubKey)
        clearTimeout(peer.timer)
        peer.timer = null
        if (closed || !grantLog.tellsOthers() || !isBehind(pubKey)) return Promise.resolve()
        if (peer.telling) {
          peer.again = true
          tellNews(pubKey)
          return peer.telling
        }
        peer.telling = (async () => {
          do {
            peer.again = false
            peer.told = grantLog.newsSeq
            peer.toldAt = Date.now()
            try {
              if (await sendPages(pubKey, peer.confirmed)) continue
              peer.silentTries += 1
              peer.reason = 'it got the revocation but did not confirm it (0.31.0 and earlier cannot)'
            } catch (err) {
              peer.reason = err?.code === 'GRANT_LOG_NOT_CONFIRMED' ? `it has not confirmed it: ${err.detail}` : `it could not be sent: ${err?.message || String(err)}`
            }
            break
          } while (isBehind(pubKey) && !closed)
          peer.telling = null
          if (peer.again) return tell(pubKey)
          if (closed || !isBehind(pubKey) || peer.silentTries >= MAX_SILENT_TRIES) return
          peer.timer = setTimeout(tell, peer.retryMs, pubKey)
          peer.timer.unref?.()
          peer.retryMs = Math.min(peer.retryMs * 2, MAX_RETRY_MS)
        })()
        return peer.telling
      }

      /**
       * A revocation made while `tell()` waits for an answer does not wait for
       * it: what is new is sent at once, `NEWS_MS` apart at least. `tell()`
       * goes on until all of it is confirmed.
       */
      function tellNews(pubKey) {
        const peer = peerFor(pubKey)
        if (peer.newsTimer || grantLog.newsSeq <= peer.told) return
        peer.newsTimer = setTimeout(() => {
          peer.newsTimer = null
          if (closed || !peer.telling || !isBehind(pubKey) || grantLog.newsSeq <= peer.told) return
          const since = peer.told
          peer.told = grantLog.newsSeq
          peer.toldAt = Date.now()
          sendPages(pubKey, since).catch(() => {})
        }, Math.max(0, peer.toldAt + NEWS_MS - Date.now()))
        peer.newsTimer.unref?.()
      }

      /** Every peer that the log names, or that was sent it. */
      function knownPeers() {
        const known = new Set([...grantLog.peers(), ...peers.keys()])
        known.delete(peerNode.podId)
        return known
      }

      function tellAll() {
        for (const pubKey of knownPeers()) {
          peerFor(pubKey).silentTries = 0
          tell(pubKey)
        }
      }

      // -- Grants: the other admins are told ---------------------------------

      /** The nodes of the other admins, as far as they are known: an admin identity may not be a pod id. */
      function adminNodes() {
        const ids = grantLog.admins()
        if (!ids.some((podId) => grantLog.isOwn(podId))) return new Set() // only an admin's log shows a grant
        const nodes = new Set(ids.map((podId) => spokenFor.get(podId) ?? podId))
        nodes.delete(peerNode.podId)
        return nodes
      }

      const admins = createAdminSync({
        grantLog,
        adminNodes,
        sources: whomToAsk,
        send: (to, message) => sendWithin(to, { resource, ...message }),
        sendElements: (to, elements, may, stopped) => sendPages(to, undefined, { elements, may, stopped }),
        answersPages: (to) => peerFor(to).answers === true,
        onGivenUp: (to, { neverAnswered }) => {
          log('grant-log-service:admin-not-told', { to, resource, neverAnswered })
          ctx.emit('grant-log:admin-not-told', { resource, to, neverAnswered })
        },
        store: epoch,
        newId: randomRequestId,
        random: randomFraction,
      })

      /** The peer may have lost what it confirmed, as its log is in memory: it gets all revocations again. */
      function startOver(peer) {
        peer.confirmed = 0
        peer.starts += 1
        peer.answers ||= null
        peer.retryMs = RETRY_MS
        peer.silentTries = 0
        for (const settle of [...peer.waiting.values()]) settle(null)
      }

      function handleConnect(info) {
        const pubKey = info?.fingerprint
        if (closed || !pubKey) return
        if (grantLog.admins().length === 0 && whomToAsk().has(pubKey)) ask(pubKey)
        if (!knownPeers().has(pubKey)) return
        startOver(peerFor(pubKey))
        tell(pubKey)
        admins.tell(pubKey, { connected: true })
      }

      // -- A store that was just opened has no log: it asks for it ----------

      /** The admins that have sent this node the log before. */
      function mySources() {
        if (!sources.has(peerNode)) sources.set(peerNode, new Map())
        const key = JSON.stringify([envelopeType, resource])
        const all = sources.get(peerNode)
        if (!all.has(key)) all.set(key, new Set())
        return all.get(key)
      }

      /** Only them and the founder: nobody else is told the name of the resource. */
      function whomToAsk() {
        const whom = new Set(mySources())
        if (grantLog.founder() !== null) whom.add(grantLog.founder())
        whom.delete(peerNode.podId)
        return whom
      }

      /** Releases up to 0.31.0 ignore it. `compares`: this one can fetch what it lacks (see `internal/admin-sync.mjs`). */
      function ask(pubKey) {
        ctx.sendTo(pubKey, envelopeType, { resource, ask: { compares: true } }).catch(() => {}) // not connected: `handleConnect()` asks
      }

      function handleAsk(pubKey, { compares }) {
        if (closed || !grantLog.tellsOthers() || !knownPeers().has(pubKey)) return
        const peer = peerFor(pubKey)
        startOver(peer) // now: what it asks for from here on is for the store that is open there
        if (peer.askTimer) return
        peer.askTimer = setTimeout(() => {
          peer.askTimer = null
          peer.askedAt = Date.now()
          if (closed) return
          if (compares === true && adminNodes().has(pubKey)) {
            tell(pubKey)
            admins.tell(pubKey, { connected: true })
            return
          }
          // Without access it gets the revocations only.
          if (grantLog.effective().grants[pubKey] === undefined) tell(pubKey)
          else syncWith(pubKey).catch(() => tell(pubKey))
        }, Math.min(ASK_MS, Math.max(0, peer.askedAt + ASK_MS - Date.now())))
        peer.askTimer.unref?.()
      }

      if (typeof peerNode.on === 'function') peerNode.on('peer:connect', handleConnect)
      else ctx.registry.onPeerConnect?.(handleConnect)

      /**
       * Wait until every known peer has confirmed the revocations, or one
       * attempt to tell it has failed. An admin identity that another node
       * signs with (`signsOn`) stays in `unconfirmed` unless it is a peer too
       * and confirms.
       * @returns {Promise<{confirmed: string[], unconfirmed: Array<{peer: string, reason: string, hasAccess: boolean, signsOn?: string}>}>}
       */
      async function revocationsConfirmed() {
        const known = [...knownPeers()]
        let timer
        await Promise.race([
          Promise.all(known.map((pubKey) => tell(pubKey))),
          new Promise((resolve) => { timer = setTimeout(resolve, CONFIRM_MS) }),
        ])
        clearTimeout(timer)
        const { grants } = grantLog.effective()
        const unconfirmed = known.filter(isBehind).map((peer) => {
          const entry = { peer, reason: peers.get(peer)?.reason ?? 'it has not answered yet', hasAccess: grants[peer] !== undefined }
          // Perhaps it is an identity only and no peer. That cannot be known here: it may be the pod id of a second device.
          const signsOn = grantLog.isOwn(peer) ? peerNode.podId : spokenFor.get(peer)
          if (signsOn === undefined || peers.get(peer)?.answers === true) return entry
          return { ...entry, signsOn, reason: `'${signsOn}' signs with this identity. If it is the pod id of another node too, that one was not told` }
        })
        return { confirmed: known.filter((peer) => !isBehind(peer)), unconfirmed }
      }

      const api = {
        resource,
        /** Sends nothing to `pubKey`: call `syncWith()`. The other admins are told in the background, and peers that know of an earlier revocation that it is over. */
        grant: async (pubKey, actions, opts) => {
          const before = grantLog.newsSeq
          await grantLog.grant(pubKey, actions, opts)
          if (grantLog.newsSeq > before) tellAll()
          for (const other of adminNodes()) if (other !== pubKey) admins.tell(other, { granted: true })
        },
        /** Resolves when it is in effect here. Every known peer is told in the background: see `revocationsConfirmed()`. */
        revoke: async (pubKey, actions, opts) => {
          try { await grantLog.revoke(pubKey, actions, opts) } finally { tellAll() }
        },
        revocationsConfirmed,
        bootstrapAdmin: (pubKey) => grantLog.bootstrapAdmin(pubKey),
        syncWith,
        effective: () => grantLog.effective(),
        founder: () => grantLog.founder(),
        claimFounder: (podId) => grantLog.claimFounder(podId),
        ready: () => grantLog.ready(),
        pending,
        /**
         * Since when peers do not have `action` any more: see `Revocations` in `internal/entry-clock.mjs`.
         * @param {string} action
         */
        revocationsOf: (action) => ({
          at: (pubKey) => grantLog.revokedAt(pubKey, action),
          last: () => grantLog.lastRevokedAt(action),
          onChange: (cb) => {
            replayListeners.add(cb)
            return () => replayListeners.delete(cb)
          },
        }),
        toJSON: () => grantLog.toJSON(),
      }

      if (typeof onReady === 'function') onReady(api)
      grantLog.ready().then(() => { if (!closed) for (const pubKey of whomToAsk()) ask(pubKey) }, () => {})

      return () => {
        closed = true
        unsubscribe()
        peerNode.off?.('peer:connect', handleConnect)
        admins.close()
        for (const peer of peers.values()) {
          clearTimeout(peer.timer)
          clearTimeout(peer.newsTimer)
          clearTimeout(peer.askTimer)
          for (const settle of [...peer.waiting.values()]) settle(null)
        }
      }
    },
  }
}

export { DEFAULT_ENVELOPE_TYPE, ADMIN_ACTION }

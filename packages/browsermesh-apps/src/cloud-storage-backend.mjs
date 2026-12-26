/**
 * cloud-storage-backend.mjs -- Phase B of the mesh-native-services plan
 * ("CloudStorage: S3-like object storage"): a `browsermesh-netway` `Backend`
 * that provides a durable, encrypted-at-rest, single-peer object store.
 *
 * No mesh dependency yet -- this phase is explicitly local-only, single-peer
 * (see the plan's Phase B section). Cross-peer replication (chunk transfer),
 * authorization (the signed GrantLog), and cross-peer manifest sync are all
 * later phases (D/F/G) layered on top of what this file builds.
 *
 * The one other file in this package that imports *from* `browsermesh-netway`
 * besides `mesh-relay-backend.mjs` -- same rationale: `browsermesh-netway`
 * is deliberately dependency-free, so all mesh/storage awareness lives here
 * in `-apps`, which already depends on both `browsermesh-netway` and
 * `browsermesh-sync` (verified against the real `package.json`
 * `peerDependencies` before writing this file -- see the plan's Phase B
 * parenthetical for the full reasoning).
 *
 * Protocol: JSON-command-over-socket, modeled directly on
 * `fs-service-backend.mjs` -- the client writes a UTF-8 JSON command object
 * to the socket returned by `connect()`, the server writes back a single
 * UTF-8 JSON response object per command. Binary payloads are base64.
 * Errors come back as `{ error: message }` without closing the socket
 * (exact same convention as `fs-service-backend.mjs`).
 *
 * Ops (S3-like semantics):
 *   - put    { key, data (base64), contentType?, metadata? } -> { stored: true, key, size }
 *                                                                | { error: 'bucket key not available' } (none held, and the guard forbids creating one)
 *   - get    { key }                                          -> { data (base64), size, contentType, metadata } | { error: 'not found' }
 *                                                                | { error: 'bucket key not available' } (the entry is here, the key is not)
 *   - delete { key }                                          -> { deleted: true }
 *   - list   { prefix? }                                      -> { keys: [{ key, size, updatedAt }] }
 *   - head   { key }                                          -> { size, contentType, metadata, updatedAt, version } | { error: 'not found' }
 *
 * Encryption (per the plan's "Design decisions" section -- this is the core
 * design constraint of this phase, not an incidental detail):
 *   - Encryption is a `CloudStorageBackend`-level concern, not a chunk-store
 *     concern. `IndexedDBChunkStore` stays completely unaware of encryption:
 *     it stores/serves whatever opaque bytes it is handed.
 *   - On first use, this backend generates a random AES-256-GCM key for the
 *     bucket and persists it to its own small, local-only key store (a
 *     dedicated `IndexedDBSyncStorage` instance, pointed at a database
 *     distinct from the manifest's). This key never goes through the
 *     CRDT-synced manifest path -- a later phase (E) handles cross-peer key
 *     distribution separately, over a dedicated point-to-point channel, and
 *     deliberately does not reuse the manifest sync channel for the key
 *     itself.
 *   - `put()` cuts the plaintext into pieces of `STORED_CHUNK_BYTES` (128
 *     KiB) and encrypts each. The size is the largest that still fits one
 *     message to another peer (`internal/link-limits.mjs`). Releases up to
 *     0.31.0 used 256 KiB, which did not (#561). `get()` takes the pieces as
 *     they are, so either size can be read by any release.
 *   - The CID (`IndexedDBChunkStore.computeCid`, which delegates to
 *     `ChunkStore.computeCid` -- byte-identical) is computed over each
 *     CIPHERTEXT chunk, not the plaintext, and each ciphertext chunk is
 *     stored via `IndexedDBChunkStore.save(cid, ciphertextChunk)`.
 *   - Every chunk gets a fresh random IV (AES-GCM requires a unique IV per
 *     encryption under the same key). The IV is not secret and is stored
 *     alongside the CID in the manifest entry.
 *   - `setKeyCreationGuard()` lets the layer that knows who created the
 *     bucket (`cloud-storage.mjs`) forbid that first-use creation. Then an op
 *     that needs a key this backend does not hold fails with `bucket key not
 *     available` instead of making a second one.
 *   - `peekKeyRaw()`/`exportKeyRaw()`/`importKeyRaw()` (added for Phase E,
 *     `key-distribution.mjs`) let a caller read this backend's raw 32-byte
 *     bucket key (to hand to a newly-granted peer over Phase E's dedicated
 *     encrypted channel) and let a *different* `CloudStorageBackend` instance
 *     (a newly-granted peer's own local instance for the same bucket) adopt
 *     received key material instead of generating its own. See each method's
 *     own doc comment for exactly how they avoid the auto-create-on-first-use
 *     behavior below stepping on a receive-only instance.
 *
 *     PERMANENT LIMITATION (Phase E's own documented constraint, restated
 *     here since this is the file whose data a leaked/undeleted key actually
 *     protects): revoking a peer's grant (the replicated `GrantLog`, Phase D)
 *     stops FUTURE key distribution and future chunk replication (Phase G) to
 *     that peer, but cannot retroactively erase a key -- or any plaintext
 *     already decrypted with it -- already delivered to that peer before the
 *     revoke. This bucket's AES key is never rotated on revoke in this plan;
 *     a since-revoked peer that retained the key (or any chunk ciphertext
 *     plus the key) can still decrypt it offline forever. This is a
 *     fundamental property of any such scheme (the same is true of, say, a
 *     downloaded-then-access-revoked S3 object), not a bug to fix later.
 *
 * Manifest: an `LWWMap` (`@johnhenry/browsermesh-primitives`) persisted via
 * `IndexedDBSyncStorage`'s `save(docs)`/`load()` for local durability of this
 * single peer's state. Manifest value shape:
 *   { chunks: [{ cid, iv }], size, contentType, metadata, version, updatedAt }
 * Deletes are tombstoned via `LWWMap.delete()`, never a chunk-store removal
 * (another key might reference the same content-addressed chunk; garbage
 * collection of orphaned chunks is out of scope for the whole plan).
 *
 * Phase F (`manifest-sync.mjs`) wires this manifest into `MeshSyncEngine` for
 * cross-peer replication. This file's contribution to that phase is a small,
 * deliberately narrow surface -- `getManifestSnapshot()`,
 * `mergeManifestEntries()`, `onManifestChange()` -- that hands the *raw*
 * `LWWMap` wire shape (`{entries: {key: {value, timestamp, nodeId,
 * tombstone}}}`) up to the caller and accepts already-vetted entries back
 * down. This file performs NO authorization itself: `manifest-sync.mjs` is
 * responsible for filtering out any remote entry whose implied writer
 * (`entry.nodeId`) fails `PeerRegistry.checkAccess()` BEFORE ever calling
 * `mergeManifestEntries()` -- by the time an entry reaches this file's merge
 * path, trusting it is assumed to already be correct. See that file's module
 * doc comment for the full ACL-gate design and the reasoning for why the
 * gate lives one layer up, not here.
 *
 * IMPORTANT for cross-peer use: local writes are attributed to this
 * instance's `#nodeId` (the LWWMap tiebreak/attribution field for that
 * write). For a bucket's manifest to be meaningfully ACL-checked by other
 * peers, `nodeId` MUST be constructed as the local peer's own identity
 * (`peerNode.podId`), not the random-UUID default this class falls back to
 * when unset -- a receiving peer's `checkAccess(nodeId, ...)` call is
 * meaningless against a random UUID that matches no real identity. Single-
 * peer (Phase B) callers are unaffected either way since nothing ever reads
 * that attribution back out locally.
 *
 * Crypto conventions match `peer-encrypted-store.mjs`'s established
 * AES-256-GCM usage exactly (small, self-contained per-file helpers,
 * `crypto.getRandomValues` for key/IV generation, Node's `node:crypto`
 * `aes-256-gcm` cipher first with the 16-byte auth tag appended to the
 * ciphertext, falling back to WebCrypto `crypto.subtle` when `node:crypto`
 * isn't available) so a later phase relying on the same bucket-key byte
 * format (Phase E's key distribution) can interoperate without translation.
 *
 * Phase G (`chunk-replication.mjs`) additions, kept narrow and additive
 * exactly like Phase E's/F's own surfaces above:
 *   - `hasChunkRaw()`/`getChunkRaw()`/`putChunkRaw()` -- opaque ciphertext
 *     chunk read/write access (bypassing encryption/decryption and the
 *     manifest entirely), so a replica peer can serve/store/verify chunk
 *     bytes it may not even hold the bucket key for yet. `putChunkRaw()`
 *     verifies the supplied bytes actually hash to the claimed CID before
 *     ever writing them, exactly like `#encryptAndChunk()`'s own
 *     content-addressing -- a chunk-replication peer must never persist a
 *     wire-supplied (cid, bytes) pair without that check.
 *   - `setReplicationHook()` -- a post-construction setter (not a
 *     constructor option, since a backend is always constructed standalone
 *     and mesh concerns wire themselves in afterward, matching how
 *     `manifest-sync.mjs`/`key-distribution.mjs` both already compose on
 *     top of an already-constructed instance) that lets `#opPut()` await a
 *     real replication attempt before responding, populating `put()`'s
 *     JSON-command response with `{durability: 'local-only'|'replicated',
 *     replicatedTo: string[]}` per the plan's durability contract. When no
 *     hook is installed (every earlier phase's tests), `put()`'s response
 *     is byte-for-byte identical to before this phase existed.
 *
 * No browser-only imports at module level.
 *
 * `@johnhenry/browsermesh-netway` (an optional peerDependency) is looked up when it is
 * first needed (`./internal/optional-peers.mjs`), so importing this file needs neither
 * the peer nor Node. A browser page imports `@johnhenry/browsermesh-apps/peers/netway`
 * first; Node finds the peer by itself (#183, #550).
 * `Backend` is the base class of `CloudStorageBackend`, and an
 * `extends` clause is evaluated at class-DECLARATION time, and a
 * `class ... extends ... {}` statement written at module top level always
 * runs at module-LOAD time, no matter how the `Backend` reference feeding
 * it is obtained -- there is no way to defer that with a plain lazy
 * import, sync or async. The fix here instead moves the class declaration
 * itself out of module-top-level scope, into a function that resolves
 * `Backend` and builds+memoizes the class on first call, so
 * it still only runs once, lazily, the first time this file is actually
 * used, not merely imported. (`@johnhenry/browsermesh-sync` and
 * `@johnhenry/browsermesh-primitives`, imported below, are both REQUIRED
 * -- not optional -- peerDependencies of this package, so they stay
 * imported eagerly; only `browsermesh-netway` needed this treatment.)
 *
 * **BREAKING CHANGE**: `CloudStorageBackend` is no longer exported as a
 * class. Replace `new CloudStorageBackend(opts)` with
 * `createCloudStorageBackend(opts)` (same `opts` shape, still returns a
 * real `CloudStorageBackend` instance with the exact same instance API) --
 * see the CHANGELOG entry documenting this fix across the package for the
 * full rationale and the sibling `mesh-relay-backend.mjs` fix.
 */

import { toBase64, fromBase64 } from './internal/base64.mjs'
import { nodeBuiltin } from './internal/lazy-node-require.mjs'
import { optionalPeer } from './internal/optional-peers.mjs'
import { readJsonMessage, DEFAULT_MAX_MESSAGE_BYTES } from './internal/json-message.mjs'
import { randomUUID } from './internal/secure-id.mjs'
import { KEY_NOT_AVAILABLE } from './internal/bucket-key-error.mjs'
import { STORED_CHUNK_BYTES } from './internal/link-limits.mjs'
import { createEntryOrder } from './internal/entry-clock.mjs'

import { IndexedDBChunkStore, IndexedDBSyncStorage } from '@johnhenry/browsermesh-sync'
import { LWWMap } from '@johnhenry/browsermesh-primitives'

/** Fixed document id for the single manifest record persisted via `IndexedDBSyncStorage`. */
const MANIFEST_DOC_ID = 'manifest'
/**
 * Fixed id of the record beside it, with a new random `stamp` for each time the manifest is stored. `save()` replaces all that
 * is stored, so when a release without it stores the manifest, there is no stamp.
 */
const STAMP_DOC_ID = 'manifest-stamp'

/** Fixed document id for the single bucket-key record persisted via its own local-only `IndexedDBSyncStorage`. */
const KEY_DOC_ID = 'bucket-key'

/** Id of the second record in that storage: the podId of the peer that created the bucket. */
const FOUNDER_DOC_ID = 'bucket-founder'

/** @param {object[]} docs @returns {object|undefined} The bucket-key record among the key storage's documents. */
function findKeyDoc(docs) {
  return docs.find((d) => d.id === KEY_DOC_ID) || docs.find((d) => d.id !== FOUNDER_DOC_ID)
}

// ---------------------------------------------------------------------------
// Crypto helpers -- same conventions as peer-encrypted-store.mjs (Node.js
// `node:crypto` first for testability, WebCrypto `crypto.subtle` fallback),
// duplicated locally rather than shared, matching this family's existing
// convention of small self-contained per-file crypto helpers.
// ---------------------------------------------------------------------------

/**
 * Generate a random 256-bit AES key.
 * @returns {Uint8Array}
 */
function generateKey() {
  const key = new Uint8Array(32)
  crypto.getRandomValues(key)
  return key
}

/**
 * Generate a random 96-bit IV for GCM.
 * @returns {Uint8Array}
 */
function generateIV() {
  const iv = new Uint8Array(12)
  crypto.getRandomValues(iv)
  return iv
}

/**
 * Encrypt data with AES-256-GCM. Returns ciphertext with the 16-byte auth
 * tag appended (matching `peer-encrypted-store.mjs`'s `aesEncrypt`).
 * @param {Uint8Array} data - Plaintext bytes
 * @param {Uint8Array} key - 32-byte AES key
 * @param {Uint8Array} iv - 12-byte IV
 * @returns {Promise<Uint8Array>} ciphertext || authTag
 */
async function aesEncrypt(data, key, iv) {
  try {
    const nodeCrypto = nodeBuiltin('node:crypto')
    const cipher = nodeCrypto.createCipheriv('aes-256-gcm', key, iv)
    const encrypted = cipher.update(data)
    const final = cipher.final()
    const authTag = cipher.getAuthTag()

    const result = new Uint8Array(encrypted.length + final.length + authTag.length)
    result.set(new Uint8Array(encrypted.buffer, encrypted.byteOffset, encrypted.length), 0)
    if (final.length > 0) {
      result.set(new Uint8Array(final.buffer, final.byteOffset, final.length), encrypted.length)
    }
    result.set(new Uint8Array(authTag.buffer, authTag.byteOffset, authTag.length), encrypted.length + final.length)
    return result
  } catch {
    const subtle = globalThis.crypto?.subtle
    if (!subtle) throw new Error('No crypto implementation available')
    const cryptoKey = await subtle.importKey('raw', key, { name: 'AES-GCM' }, false, ['encrypt'])
    const encrypted = await subtle.encrypt({ name: 'AES-GCM', iv }, cryptoKey, data)
    return new Uint8Array(encrypted)
  }
}

/**
 * Decrypt AES-256-GCM ciphertext with a 16-byte auth tag appended.
 * @param {Uint8Array} ciphertext - ciphertext || authTag
 * @param {Uint8Array} key - 32-byte AES key
 * @param {Uint8Array} iv - 12-byte IV
 * @returns {Promise<Uint8Array>} plaintext
 */
async function aesDecrypt(ciphertext, key, iv) {
  try {
    const nodeCrypto = nodeBuiltin('node:crypto')
    const authTag = ciphertext.slice(ciphertext.length - 16)
    const data = ciphertext.slice(0, ciphertext.length - 16)

    const decipher = nodeCrypto.createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAuthTag(authTag)
    const decrypted = decipher.update(data)
    const final = decipher.final()

    const result = new Uint8Array(decrypted.length + final.length)
    result.set(new Uint8Array(decrypted.buffer, decrypted.byteOffset, decrypted.length), 0)
    if (final.length > 0) {
      result.set(new Uint8Array(final.buffer, final.byteOffset, final.length), decrypted.length)
    }
    return result
  } catch (err) {
    if (err.message?.includes('Unsupported state') || err.code === 'ERR_OSSL_BAD_DECRYPT') {
      throw new Error('Decryption failed: authentication tag mismatch')
    }
    const subtle = globalThis.crypto?.subtle
    if (!subtle) throw err
    const cryptoKey = await subtle.importKey('raw', key, { name: 'AES-GCM' }, false, ['decrypt'])
    const decrypted = await subtle.decrypt({ name: 'AES-GCM', iv }, cryptoKey, ciphertext)
    return new Uint8Array(decrypted)
  }
}

/** Constant-time-ish byte equality (length-checked first; not a security-critical comparison, just correctness). @param {Uint8Array} a @param {Uint8Array} b @returns {boolean} */
function bytesEqual(a, b) {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

// ---------------------------------------------------------------------------
// CloudStorageBackend
// ---------------------------------------------------------------------------

let _CloudStorageBackendClass = null

/**
 * Lazily builds (and memoizes) the `CloudStorageBackend` class, deferring
 * resolution of `@johnhenry/browsermesh-netway`'s `Backend`/`StreamSocket`
 * past module-load time -- see module doc comment. Only ever runs once per
 * process; every later call returns the same class reference.
 * @returns {typeof CloudStorageBackend}
 */
function resolveCloudStorageBackendClass() {
  if (_CloudStorageBackendClass) return _CloudStorageBackendClass
  const { Backend, StreamSocket } = optionalPeer('netway', 'createCloudStorageBackend()')

  /**
   * A `Backend` exposing a durable, encrypted-at-rest, single-peer S3-like
   * object store over a JSON-command-over-socket protocol.
   *
   * @extends Backend
   */
  class CloudStorageBackend extends Backend {
  /** @type {string} */
  #bucket
  #maxMessageBytes

  /** @type {import('@johnhenry/browsermesh-sync').IndexedDBChunkStore} */
  #chunkStore

  /** @type {import('@johnhenry/browsermesh-sync').IndexedDBSyncStorage} */
  #manifestStorage

  /** @type {import('@johnhenry/browsermesh-sync').IndexedDBSyncStorage} local-only, never CRDT-synced */
  #keyStorage

  /** @type {import('@johnhenry/browsermesh-primitives').LWWMap} */
  #manifest = new LWWMap()

  /** Which of two entries of a key counts: see setEntryOrder(). */
  #order = createEntryOrder()

  /**
   * The last entry of a key that gave way to one with an earlier time. It is
   * stored with the manifest: another instance on the storage (a second tab)
   * may still hold that entry and not know yet why it does not count.
   * @type {Map<string, {timestamp: number, nodeId: string}>}
   */
  #dropped = new Map()

  /** @type {string|null} the stamp of the stored manifest that `#manifest` has all of */
  #stamp = null

  /** @type {Uint8Array|null} 32-byte AES-256-GCM bucket key */
  #bucketKey = null

  /** @type {Promise<void>} tail of the key storage writes, so that the last one started is the last one stored */
  #keyDocsSave = Promise.resolve()

  /** @type {(() => boolean|Promise<boolean>)|null} see setKeyCreationGuard() */
  #mayCreateKey = null

  /** @type {Promise<void>|null} in-flight readiness bootstrap, shared by concurrent callers */
  #ready = null

  /** @type {string} what the names of the databases, and of the locks on them, start with */
  #prefix

  /** @type {string} node id used as the LWWMap tiebreak/attribution for local writes */
  #nodeId

  /** @type {Set<Function>} subscribers to local/merged manifest changes -- see onManifestChange() */
  #manifestChangeListeners = new Set()

  /**
   * @type {((info: {key: string, entry: object}) => Promise<{durability: string, replicatedTo: string[]}>)|null}
   * Phase G (`chunk-replication.mjs`) replication hook -- see
   * `setReplicationHook()`'s doc comment.
   */
  #replicationHook = null

  /** @type {Function} */
  #onLog

  /**
   * @param {object} opts
   * @param {string} opts.bucket - Bucket name. Used to derive default
   *   database names for the chunk store / manifest storage / key storage
   *   (each gets its own IndexedDB database, so the bucket key is never
   *   colocated with the CRDT-synced manifest storage).
   * @param {string} [opts.dbName] - Override the derived database name
   *   prefix (defaults to `cloud-storage-${bucket}`).
   * @param {import('@johnhenry/browsermesh-sync').IndexedDBChunkStore} [opts.chunkStore]
   * @param {import('@johnhenry/browsermesh-sync').IndexedDBSyncStorage} [opts.manifestStorage]
   * @param {import('@johnhenry/browsermesh-sync').IndexedDBSyncStorage} [opts.keyStorage]
   * @param {string} [opts.nodeId] - Defaults to a random UUID.
   * @param {number} [opts.maxMessageBytes] - Largest command message the
   *   backend reassembles from window-sized pieces (default 16 MiB); a longer one
   *   is refused and the connection closed.
   * @param {Function} [opts.onLog]
   */
  constructor({ bucket, dbName, chunkStore, manifestStorage, keyStorage, nodeId, maxMessageBytes, onLog } = {}) {
    super()
    this.#maxMessageBytes = maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES
    if (!bucket || typeof bucket !== 'string') {
      throw new Error('CloudStorageBackend: bucket is required')
    }
    this.#bucket = bucket
    const prefix = this.#prefix = dbName || `cloud-storage-${bucket}`

    this.#chunkStore = chunkStore || new IndexedDBChunkStore({ dbName: `${prefix}-chunks` })
    this.#manifestStorage = manifestStorage || new IndexedDBSyncStorage({ dbName: `${prefix}-manifest` })
    // Deliberately a separate IndexedDB database from the manifest's, so the
    // bucket key is never colocated with (or accidentally swept up by) the
    // CRDT-synced manifest storage once Phase F wires that into
    // MeshSyncEngine.
    this.#keyStorage = keyStorage || new IndexedDBSyncStorage({ dbName: `${prefix}-keys` })

    this.#nodeId = nodeId || randomUUID()
    this.#onLog = onLog || (() => {})
  }

  /** The bucket name this backend serves. */
  get bucket() { return this.#bucket }

  // -----------------------------------------------------------------------
  // Backend API
  // -----------------------------------------------------------------------

  /**
   * Connect to the bucket's command service. `host`/`port` are accepted for
   * `Backend` interface compatibility but ignored -- one `CloudStorageBackend`
   * instance always serves its one bound bucket (same precedent as
   * `FsServiceBackend.connect()`).
   *
   * @param {string} [host]
   * @param {number} [port]
   * @returns {Promise<import('@johnhenry/browsermesh-netway').StreamSocket>}
   */
  async connect(host, port) {
    const [clientSocket, serverSocket] = StreamSocket.createPair()

    this.#handleConnection(serverSocket).catch((err) => {
      this.#onLog('cloud-storage-backend:connection-error', { error: err?.message || String(err) })
      serverSocket.close().catch(() => {})
    })

    return clientSocket
  }

  /** @param {import('@johnhenry/browsermesh-netway').StreamSocket} socket */
  async #handleConnection(socket) {
    const encoder = new TextEncoder()

    while (true) {
      const msg = await readJsonMessage(socket, { maxBytes: this.#maxMessageBytes })
      if (msg.eof) break

      if (msg.tooLarge) {
        // The stream is mid-message: answer once and close rather than read the rest as commands.
        await socket.write(encoder.encode(JSON.stringify({ error: msg.error.message }))).catch(() => {})
        await socket.close().catch(() => {})
        break
      }
      if (msg.error) {
        await socket.write(encoder.encode(JSON.stringify({ error: 'Invalid JSON' })))
        continue
      }
      const cmd = msg.value

      let result
      try {
        result = await this.#handleOp(cmd)
      } catch (err) {
        result = { error: err?.message || String(err) }
      }
      await socket.write(encoder.encode(JSON.stringify(result)))
    }
  }

  /**
   * @param {object} cmd
   * @returns {Promise<object>}
   */
  async #handleOp(cmd) {
    if (!cmd || typeof cmd !== 'object') return { error: 'Invalid command' }

    switch (cmd.op) {
      case 'put':
        return this.#opPut(cmd)
      case 'get':
        return this.#opGet(cmd)
      case 'delete':
        return this.#opDelete(cmd)
      case 'list':
        return this.#opList(cmd)
      case 'head':
        return this.#opHead(cmd)
      default:
        return { error: `Unknown op: ${cmd.op}` }
    }
  }

  // -----------------------------------------------------------------------
  // Ops
  // -----------------------------------------------------------------------

  async #opPut(cmd) {
    if (!cmd.key || typeof cmd.key !== 'string') return { error: 'key is required' }
    if (typeof cmd.data !== 'string') return { error: 'data (base64) is required' }

    await this.#ensureKey()

    const plaintext = fromBase64(cmd.data)
    const chunks = await this.#encryptAndChunk(plaintext)

    const entry = {
      chunks,
      size: plaintext.length,
      contentType: cmd.contentType ?? null,
      metadata: cmd.metadata ?? {},
      version: 1,
      updatedAt: Date.now(),
    }

    let timestamp
    await this.#saveManifest(() => {
      entry.version = (this.#manifest.get(cmd.key)?.version || 0) + 1
      timestamp = this.#write(cmd.key, (at) => this.#manifest.set(cmd.key, entry, at, this.#nodeId))
    })
    this.#fireManifestChange()

    const response = { stored: true, key: cmd.key, size: entry.size }

    // Phase G durability contract: the local write above is ALREADY durable
    // by this point -- everything from here on is a best-effort attempt to
    // also report replication status, and must never delay this response
    // indefinitely or turn a successful local write into a thrown error.
    if (this.#replicationHook) {
      try {
        const result = await this.#replicationHook({ key: cmd.key, entry, timestamp })
        response.durability = result?.durability === 'replicated' ? 'replicated' : 'local-only'
        response.replicatedTo = Array.isArray(result?.replicatedTo) ? result.replicatedTo : []
        if (response.durability === 'local-only' && result?.reason) response.reason = String(result.reason)
      } catch (err) {
        this.#onLog('cloud-storage-backend:replication-hook-error', { key: cmd.key, error: err?.message || String(err) })
        response.durability = 'local-only'
        response.replicatedTo = []
      }
    }

    return response
  }

  async #opGet(cmd) {
    if (!cmd.key || typeof cmd.key !== 'string') return { error: 'key is required' }
    await this.#ensureReady()

    const entry = this.#manifest.get(cmd.key)
    if (!entry) return { error: 'not found' }
    // The entry can be here before the key is: manifest sync and key
    // delivery are independent. Say so rather than fail a decryption.
    if (!this.#bucketKey) return { error: KEY_NOT_AVAILABLE }

    const plaintext = await this.#fetchAndDecrypt(entry)
    return {
      data: toBase64(plaintext),
      size: entry.size,
      contentType: entry.contentType,
      metadata: entry.metadata,
    }
  }

  async #opDelete(cmd) {
    if (!cmd.key || typeof cmd.key !== 'string') return { error: 'key is required' }
    await this.#ensureReady()

    await this.#saveManifest(() => this.#write(cmd.key, (at) => this.#manifest.delete(cmd.key, at, this.#nodeId)))
    this.#fireManifestChange()

    return { deleted: true }
  }

  async #opList(cmd) {
    await this.#ensureReady()
    const prefix = cmd.prefix || ''
    const keys = []
    for (const [key, entry] of this.#manifest.entries()) {
      if (prefix && !key.startsWith(prefix)) continue
      keys.push({ key, size: entry.size, updatedAt: entry.updatedAt })
    }
    return { keys }
  }

  async #opHead(cmd) {
    if (!cmd.key || typeof cmd.key !== 'string') return { error: 'key is required' }
    await this.#ensureReady()

    const entry = this.#manifest.get(cmd.key)
    if (!entry) return { error: 'not found' }

    return {
      size: entry.size,
      contentType: entry.contentType,
      metadata: entry.metadata,
      updatedAt: entry.updatedAt,
      version: entry.version,
    }
  }

  // -----------------------------------------------------------------------
  // Encryption / chunking
  // -----------------------------------------------------------------------

  /**
   * Encrypt plaintext before chunking (per the plan's Design Decisions),
   * slicing into `STORED_CHUNK_BYTES` pieces. CIDs are computed over ciphertext, not plaintext. A
   * zero-length input still produces exactly one (empty-plaintext) chunk,
   * matching S3's support for zero-byte objects.
   *
   * @param {Uint8Array} plaintext
   * @returns {Promise<Array<{cid: string, iv: string}>>}
   */
  async #encryptAndChunk(plaintext) {
    const key = this.#bucketKey // one key for the whole object
    const chunks = []
    let offset = 0
    do {
      const slice = plaintext.subarray(offset, Math.min(offset + STORED_CHUNK_BYTES, plaintext.length))
      const iv = generateIV()
      const ciphertext = await aesEncrypt(slice, key, iv)
      const cid = await IndexedDBChunkStore.computeCid(ciphertext)
      await this.#chunkStore.save(cid, ciphertext)
      chunks.push({ cid, iv: toBase64(iv) })
      offset += STORED_CHUNK_BYTES
    } while (offset < plaintext.length)
    return chunks
  }

  /**
   * Fetch each chunk in order, decrypt, and concatenate.
   * @param {{chunks: Array<{cid: string, iv: string}>}} entry
   * @returns {Promise<Uint8Array>}
   */
  async #fetchAndDecrypt(entry) {
    const parts = []
    let total = 0
    for (const { cid, iv } of entry.chunks) {
      const ciphertext = await this.#chunkStore.get(cid)
      if (!ciphertext) throw new Error(`missing chunk ${cid}`)
      const plaintext = await aesDecrypt(ciphertext, this.#bucketKey, fromBase64(iv))
      parts.push(plaintext)
      total += plaintext.length
    }
    const result = new Uint8Array(total)
    let pos = 0
    for (const part of parts) {
      result.set(part, pos)
      pos += part.length
    }
    return result
  }

  // -----------------------------------------------------------------------
  // Readiness: load manifest + load the bucket key if one is stored
  // -----------------------------------------------------------------------

  /**
   * Load the persisted manifest and, if one is stored, the bucket key, on
   * first use. Concurrent callers share the same in-flight bootstrap.
   *
   * This never CREATES a key. Reading or merging the manifest, listing, and
   * deleting need no key, and a peer that was granted access does all of
   * those before the key it is waiting for has been delivered. Creating one
   * here made such a peer mint its own key, after which `importKeyRaw()`
   * refused the real one and nothing in the bucket could be decrypted. A key
   * is created only by `#ensureKey()` (a `put`, or `exportKeyRaw()`).
   * @returns {Promise<void>}
   */
  async #ensureReady() {
    if (!this.#ready) {
      this.#ready = Promise.all([this.#loadManifest(), this.#loadKey()]).then(() => {})
    }
    return this.#ready
  }

  /**
   * As `#ensureReady()`, then create and persist a bucket key if this
   * backend still holds none. For the paths that encrypt or hand the key
   * out.
   * @returns {Promise<void>}
   * @throws {Error} `bucket key not available` if none is held and the guard
   *   (`setKeyCreationGuard()`) forbids creating one.
   */
  async #ensureKey() {
    await this.#ensureReady()
    // The stored key is the one to use: another instance on this storage (a second tab) may have created or replaced it, and the
    // storage may have been cleared.
    const stored = await this.#storedKey()
    if (stored) { this.#bucketKey = stored; return }
    if (!this.#bucketKey && this.#mayCreateKey && !(await this.#mayCreateKey())) throw new Error(KEY_NOT_AVAILABLE)
    await this.#saveKeyDocs({ createKey: true })
  }

  async #loadManifest() {
    const docs = await this.#manifestStorage.load()
    if (docs && docs.length > 0) {
      const doc = docs.find((d) => d.id === MANIFEST_DOC_ID) || docs[0]
      this.#dropped = new Map(Object.entries(doc.dropped ?? {}))
      this.#mergeEntries(doc.entries)
    }
    // Only now: if the list could not be taken over, the next change must read it again, and not store over it.
    this.#stamp = docs?.find((d) => d.id === STAMP_DOC_ID)?.stamp ?? null
  }

  /**
   * Persist the manifest. `save()` replaces what is stored, and another
   * instance on the same storage (a second tab) may have stored entries this
   * one has not read: they are merged in first, by the manifest's own
   * last-write-wins rule. If the stamp says that no other one has stored
   * anything since, the manifest is not read. That needs a storage with `loadOne()`.
   * @param {() => void} [change] - Made after that, so that a write knows the entry it replaces.
   */
  #saveManifest(change) {
    return this.#exclusive('manifest', async () => {
      const stamp = this.#stamp && await this.#manifestStorage.loadOne?.(STAMP_DOC_ID)
      if (!stamp || stamp.stamp !== this.#stamp) await this.#loadManifest()
      this.#stamp = null // until it is stored: if that fails, the next one reads it
      change?.()
      const held = this.#manifest.state()
      for (const [key, { timestamp }] of this.#dropped) if (!(held.get(key)?.state().timestamp <= timestamp)) this.#dropped.delete(key)
      const next = randomUUID()
      await this.#manifestStorage.save([
        { id: MANIFEST_DOC_ID, ...this.#manifest.toJSON(), dropped: Object.fromEntries(this.#dropped) },
        { id: STAMP_DOC_ID, stamp: next },
      ])
      this.#stamp = next
    })
  }

  /**
   * Run `fn`, which reads and then writes one of the storages, with no other
   * instance on that storage doing the same meanwhile, in this page or in
   * another one (Web Locks). Where there are no Web Locks (a page that is not
   * a secure context) it just runs.
   * @template T
   * @param {'manifest'|'keys'} part
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  async #exclusive(part, fn) {
    let started = false
    const run = () => { started = true; return fn() }
    try {
      return await (globalThis.navigator?.locks ? navigator.locks.request(`${this.#prefix}-${part}`, run) : run())
    } catch (err) {
      if (started) throw err
      return run() // the page may not use locks
    }
  }

  async #loadKey() {
    // `importKeyRaw()` (Phase E) may set `#bucketKey` before this runs or
    // while the load below is in flight: never replace a key that is already held.
    if (this.#bucketKey) return
    const stored = await this.#storedKey()
    if (stored) this.#bucketKey ??= stored
  }

  /** @returns {Promise<Uint8Array|null>} The key in the storage. */
  async #storedKey() {
    const doc = findKeyDoc((await this.#keyStorage.load()) || [])
    return doc ? fromBase64(doc.key) : null
  }

  /**
   * Write what the key storage holds: the bucket key and the founder. `save()`
   * replaces everything stored, so both are always written together. What is
   * stored stays unless `founder` or `importKey` replaces it: another instance
   * on the same storage (a second tab) may have written either at any time.
   * Which key it is, is decided here, where no other instance writes, and it is
   * held (`#bucketKey`) only once it is stored.
   * @param {object} [what]
   * @param {{podId: string, replace: boolean}} [what.founder] - `replace`: also if another one is stored.
   * @param {boolean} [what.createKey] - if no key is held or stored, create one.
   * @param {{key: Uint8Array, overwrite: boolean}} [what.importKey] - `overwrite`: also if a different one is held or stored.
   * @returns {Promise<string|null>} The founder now stored.
   */
  #saveKeyDocs({ founder, createKey = false, importKey } = {}) {
    const save = this.#keyDocsSave.then(() => this.#exclusive('keys', async () => {
      const stored = (await this.#keyStorage.load()) || []
      let founderDoc = stored.find((d) => d.id === FOUNDER_DOC_ID)
      if (founder && (!founderDoc || founder.replace)) founderDoc = { id: FOUNDER_DOC_ID, podId: founder.podId }
      const storedKeyDoc = findKeyDoc(stored)
      if (storedKeyDoc) this.#bucketKey = fromBase64(storedKeyDoc.key)
      let key = this.#bucketKey
      if (importKey) {
        if (key && !importKey.overwrite && !bytesEqual(key, importKey.key)) {
          throw new Error(
            'CloudStorageBackend.importKeyRaw: a different bucket key is already stored locally ' +
            '-- pass { overwrite: true } to replace it (existing encrypted chunks will not be re-encrypted)',
          )
        }
        key = importKey.key.slice()
      } else if (!key && createKey) {
        key = generateKey()
      }
      await this.#keyStorage.save([key && { id: KEY_DOC_ID, key: toBase64(key) }, founderDoc].filter(Boolean))
      this.#bucketKey = key
      return founderDoc?.podId ?? null
    }))
    this.#keyDocsSave = save.catch(() => {})
    return save
  }

  // -----------------------------------------------------------------------
  // Founder (grant-log.mjs's `founderStore`)
  // -----------------------------------------------------------------------

  /**
   * The podId kept by `saveFounder()`, or `null`. It is stored with the bucket
   * key, so the two are kept, and lost, together. Read from the storage each
   * time, as another instance on it (a second tab) may have written it.
   * @returns {Promise<string|null>}
   */
  async loadFounder() {
    const docs = (await this.#keyStorage.load()) || []
    return docs.find((d) => d.id === FOUNDER_DOC_ID)?.podId ?? null
  }

  /**
   * Keep the podId of the peer that created this bucket. One that is already
   * stored stays, unless `replace` is set.
   * @param {string} podId
   * @param {object} [opts]
   * @param {boolean} [opts.replace=false]
   * @returns {Promise<string>} The founder now stored.
   */
  async saveFounder(podId, { replace = false } = {}) {
    if (!podId || typeof podId !== 'string') {
      throw new Error('CloudStorageBackend.saveFounder: podId is required and must be a non-empty string')
    }
    return this.#saveKeyDocs({ founder: { podId, replace } })
  }

  /**
   * Whether the key was stored by a release that did not keep the founder, so
   * that nothing here says whose bucket it is for. `saveFounder()` settles it.
   * @returns {Promise<boolean>}
   */
  async holdsKeyWithoutFounder() {
    const docs = (await this.#keyStorage.load()) || []
    return !!findKeyDoc(docs) && !docs.some((d) => d.id === FOUNDER_DOC_ID)
  }

  // -----------------------------------------------------------------------
  // Key export/import (Phase E: cross-peer bucket-key distribution)
  // -----------------------------------------------------------------------

  /**
   * Install (or clear, passing `null`/omitting) the guard asked, each time a
   * `put` or `exportKeyRaw()` finds no key, whether this backend may create
   * one. Without a guard it always may (a standalone, single-peer bucket).
   * `cloud-storage.mjs` installs one because a bucket shared by several peers
   * must have exactly one key: a peer that is waiting for the bucket's key
   * must not make its own. An existing key is used without asking.
   *
   * @param {(() => boolean|Promise<boolean>)|null} [guard]
   */
  setKeyCreationGuard(guard) {
    this.#mayCreateKey = typeof guard === 'function' ? guard : null
  }

  /**
   * Read the currently-persisted bucket key WITHOUT the create-if-missing
   * side effect `put` and `exportKeyRaw()` (`#ensureKey()`) have. Returns
   * `null` if this backend has never created or received a key yet.
   *
   * This exists specifically so Phase E's key-distribution service can ask
   * "do I already hold this bucket's key" (to decide whether it can help
   * relay it onward to a newly-granted peer) without accidentally
   * *originating* a brand-new key as a side effect on a peer that was only
   * ever meant to *receive* one -- calling `exportKeyRaw()` (below) for that
   * same question would silently mint and persist a fresh, never-to-be-
   * reconciled key on any peer that hasn't been granted access yet, which is
   * exactly the bug this method avoids.
   *
   * @returns {Promise<Uint8Array|null>}
   */
  async peekKeyRaw() {
    if (this.#bucketKey) return this.#bucketKey.slice()
    return this.#storedKey()
  }

  /**
   * Export this backend's raw 32-byte AES-256-GCM bucket key, generating one
   * first if this backend holds none yet (the same create-if-missing
   * `put` has; no other op creates a key).
   * Intended for a peer that legitimately already owns/administers this
   * bucket to hand its key to Phase E's key-distribution service for sending
   * to a newly-granted peer -- NOT for a receive-only instance to call before
   * it has ever received anything (use `peekKeyRaw()` for that question
   * instead, so as to not auto-create a key that would then need reconciling
   * with whatever arrives later).
   *
   * @returns {Promise<Uint8Array>}
   * @throws {Error} if none is held and `setKeyCreationGuard()`'s guard forbids creating one.
   */
  async exportKeyRaw() {
    await this.#ensureKey()
    return this.#bucketKey.slice()
  }

  /**
   * Adopt received raw key material (32 bytes), e.g. from Phase E's
   * key-distribution service after it decrypts a delivered bucket key --
   * WITHOUT going through `#ensureKey()`'s
   * create-if-missing path, so a fresh `CloudStorageBackend` instance
   * constructed purely to receive a key never races its own local
   * key-of-nothing generation against the key actually arriving. Persists
   * the imported key to this backend's own local key storage exactly like a
   * self-generated key, so it survives reload identically (see
   * `#loadKey`'s "reload" test coverage).
   *
   * Idempotent: importing the same key bytes that are already stored changes
   * nothing. By default, importing DIFFERENT key bytes than whatever is
   * already stored throws rather than silently clobbering local state that
   * may already have encrypted chunks written under the existing key -- pass
   * `{ overwrite: true }` to force replacement (there is no supported way to
   * re-encrypt already-written chunks under the new key; this is an escape
   * hatch for callers who know what they're doing, e.g. tests).
   *
   * @param {Uint8Array} rawKeyBytes - Exactly 32 bytes.
   * @param {object} [opts]
   * @param {boolean} [opts.overwrite=false]
   * @returns {Promise<void>}
   */
  async importKeyRaw(rawKeyBytes, { overwrite = false } = {}) {
    if (!(rawKeyBytes instanceof Uint8Array) || rawKeyBytes.length !== 32) {
      throw new Error('CloudStorageBackend.importKeyRaw: rawKeyBytes must be a 32-byte Uint8Array')
    }

    await this.#saveKeyDocs({ importKey: { key: rawKeyBytes, overwrite } })
  }

  // -----------------------------------------------------------------------
  // Raw chunk access (Phase G: chunk-replication.mjs)
  //
  // Opaque ciphertext chunk read/write access, bypassing encryption/
  // decryption and the manifest entirely -- a replica peer stores/serves
  // ciphertext bytes it may not even hold the bucket key for yet (Phase E's
  // key delivery and Phase G's chunk replication are independent and can
  // complete in either order), and content-addressing (the CID is computed
  // over ciphertext, per this file's Design Decisions) lets any peer verify
  // a chunk's integrity without ever decrypting it.
  // -----------------------------------------------------------------------

  /**
   * Whether this backend's chunk store already holds ciphertext for `cid`,
   * without touching the manifest or bucket key. Used by chunk-replication
   * to answer "who has X" queries and to skip re-pushing chunks a replica
   * already has.
   * @param {string} cid
   * @returns {Promise<boolean>}
   */
  async hasChunkRaw(cid) {
    return this.#chunkStore.has(cid)
  }

  /**
   * Read a chunk's raw ciphertext bytes by CID, or `null` if not held
   * locally. Never decrypts -- callers (chunk-replication, serving a
   * `chunk-fetch-request`, or eagerly pushing after a local `put()`) deal
   * exclusively in opaque ciphertext bytes, exactly like `IndexedDBChunkStore`
   * itself.
   * @param {string} cid
   * @returns {Promise<Uint8Array|null>}
   */
  async getChunkRaw(cid) {
    const bytes = await this.#chunkStore.get(cid)
    return bytes ?? null
  }

  /**
   * Store received ciphertext bytes under `cid`, having first verified the
   * bytes actually hash to the claimed CID (`IndexedDBChunkStore.computeCid`,
   * the same content-addressing `#encryptAndChunk()` uses) -- a
   * chunk-replication peer must never trust a wire-supplied (cid, bytes)
   * pair blindly, or a malicious/buggy sender could poison this peer's
   * chunk store with bytes that don't match the CID a manifest entry
   * elsewhere points to. Idempotent: writing already-identical bytes for a
   * CID this store already holds is a harmless no-op write.
   * @param {string} cid
   * @param {Uint8Array} bytes
   * @returns {Promise<void>}
   * @throws {Error} if `bytes` does not hash to `cid`, or the arguments are malformed.
   */
  async putChunkRaw(cid, bytes) {
    if (typeof cid !== 'string' || !cid) {
      throw new Error('CloudStorageBackend.putChunkRaw: cid is required')
    }
    if (!(bytes instanceof Uint8Array)) {
      throw new Error('CloudStorageBackend.putChunkRaw: bytes must be a Uint8Array')
    }
    const computed = await IndexedDBChunkStore.computeCid(bytes)
    if (computed !== cid) {
      throw new Error(`CloudStorageBackend.putChunkRaw: bytes do not hash to claimed cid (expected ${cid}, computed ${computed})`)
    }
    await this.#chunkStore.save(cid, bytes)
  }

  // -----------------------------------------------------------------------
  // Replication hook (Phase G: chunk-replication.mjs)
  // -----------------------------------------------------------------------

  /**
   * Install (or clear, passing `null`/omitting) a hook that `put()`'s
   * JSON-command response awaits before replying to the client, so `put()`'s
   * returned `{durability, replicatedTo}` reflects a REAL attempt to push
   * the just-written chunks to connected, admin-designated replica peers --
   * not just "the local write succeeded". See `#opPut()`'s call site for the
   * exact contract: the hook receives `{key, entry, timestamp}` (the just-written
   * manifest entry and its time) and must resolve to `{durability:
   * 'local-only'|'replicated', replicatedTo: string[], reason?: string}`. The hook itself
   * should never throw or hang indefinitely, but `#opPut()` also
   * defensively catches a misbehaving hook and falls back to
   * `{durability: 'local-only', replicatedTo: []}` regardless, so a
   * replication-layer bug can never turn an already-durable local write
   * into a thrown error or an indefinite hang.
   *
   * Deliberately a post-construction setter, not a constructor option: a
   * `CloudStorageBackend` is constructed standalone (Phase B) and
   * `chunk-replication.mjs`'s `MeshService.attach()` (Phase G) wires itself
   * in afterward, exactly like every other cross-cutting mesh concern in
   * this plan (manifest sync, key distribution) composes on top of an
   * already-constructed backend instance, never inside it.
   *
   * @param {((info: {key: string, entry: object}) => Promise<{durability: string, replicatedTo: string[]}>)|null} [hook]
   */
  setReplicationHook(hook) {
    this.#replicationHook = typeof hook === 'function' ? hook : null
  }

  /**
   * How to tell which of two entries of a key counts, and what time a write
   * takes: `createManifestSyncService()` knows whose access was revoked.
   * @param {ReturnType<typeof createEntryOrder>|null} [order]
   */
  setEntryOrder(order) {
    this.#order = order ?? createEntryOrder()
  }

  /**
   * Write one manifest entry with a timestamp that is later than that of the
   * entry it replaces: two writes can come in the same millisecond, and the
   * entry held may be from a peer whose clock is ahead. Without that the
   * write would be dropped, since the newest one wins.
   * @param {string} key
   * @param {(timestamp: number) => void} apply
   * @returns {number} The timestamp.
   */
  #write(key, apply) {
    const held = this.#manifest.state().get(key)?.state()
    const timestamp = this.#order.nextTimestamp(held)
    if (held && held.timestamp >= timestamp) this.#forget([key])
    apply(timestamp)
    return timestamp
  }

  /** `LWWMap.merge()`, by the rule of `#order`: some entries give way to one with an earlier time. */
  #mergeEntries(entries) {
    const held = this.#manifest.state()
    const lost = []
    const taken = Object.entries(entries).filter(([key, reg]) => {
      const own = held.get(key)?.state()
      const dropped = this.#dropped.get(key)
      const isDropped = (one) => one.nodeId === dropped?.nodeId && one.timestamp === dropped.timestamp
      if (own && isDropped(reg)) return false
      if (!(own && isDropped(own)) && !this.#order.isNewer(reg, own)) return false
      if (own && own.timestamp >= reg.timestamp) {
        lost.push(key)
        this.#dropped.set(key, { timestamp: own.timestamp, nodeId: own.nodeId })
      }
      return true
    })
    if (taken.length === 0) return
    if (lost.length > 0) this.#forget(lost)
    this.#manifest = this.#manifest.merge(LWWMap.fromJSON({ entries: Object.fromEntries(taken) }))
  }

  /** Take entries out of the manifest, tombstones too: only for ones that are replaced at once. */
  #forget(keys) {
    const { entries } = this.#manifest.toJSON()
    for (const key of keys) delete entries[key]
    this.#manifest = LWWMap.fromJSON({ entries })
  }

  // -----------------------------------------------------------------------
  // Manifest sync surface (Phase F, `manifest-sync.mjs`)
  //
  // Deliberately narrow: this class hands out/accepts raw LWWMap wire JSON
  // and never itself decides whether a remote entry is authorized -- see
  // this file's module doc comment and `manifest-sync.mjs`'s module doc
  // comment for the full design.
  // -----------------------------------------------------------------------

  /**
   * The current manifest CRDT state, in the exact shape `LWWMap.toJSON()`/
   * `LWWMap.fromJSON()` use (`{entries: {key: {value, timestamp, nodeId,
   * tombstone}}}`), including tombstoned keys (needed so a peer merging this
   * snapshot can correctly resolve a delete that raced a concurrent put on
   * another peer).
   * @returns {Promise<object>}
   */
  async getManifestSnapshot() {
    await this.#ensureReady()
    return this.#manifest.toJSON()
  }

  /**
   * Merge externally-vetted manifest entries into the local manifest and
   * persist the result. `sanitizedCrdtJSON` must already have had any
   * unauthorized entries filtered out by the caller (`manifest-sync.mjs`) --
   * this method performs the LWWMap merge and nothing else, exactly the same
   * per-key last-write-wins resolution `LWWMap.merge()` always uses (see the
   * module doc comment's "known limitation" note). Fires the same
   * `onManifestChange()` notification a local `put`/`delete` does, so an
   * accepted remote change is eligible to be re-broadcast onward (multi-hop
   * propagation) exactly like a local write.
   * @param {{entries: Record<string, {value: *, timestamp: number, nodeId: string, tombstone?: boolean}>}} sanitizedCrdtJSON
   * @returns {Promise<void>}
   */
  async mergeManifestEntries(sanitizedCrdtJSON) {
    await this.#ensureReady()
    await this.#saveManifest(() => {
      for (const key of Object.keys(sanitizedCrdtJSON.entries)) this.#dropped.delete(key) // its writer may have access again
      this.#mergeEntries(sanitizedCrdtJSON.entries)
    })
    this.#fireManifestChange()
  }

  /**
   * Subscribe to manifest changes -- fired after every local `put`/`delete`
   * AND after `mergeManifestEntries()`. `manifest-sync.mjs` uses this to
   * know when to refresh its `MeshSyncEngine` copy and broadcast the
   * bucket's current state to watching peers.
   * @param {() => void} cb
   * @returns {() => void} Unsubscribe.
   */
  onManifestChange(cb) {
    this.#manifestChangeListeners.add(cb)
    return () => this.#manifestChangeListeners.delete(cb)
  }

  /** Notify all `onManifestChange()` subscribers. Never throws -- a subscriber's own error is swallowed. */
  #fireManifestChange() {
    for (const cb of this.#manifestChangeListeners) {
      try { cb() } catch { /* subscriber errors do not propagate */ }
    }
  }

  // -----------------------------------------------------------------------
  // Teardown
  // -----------------------------------------------------------------------

  /**
   * Close the underlying IndexedDB connections. Safe to call even if
   * `connect()` was never called.
   * @returns {Promise<void>}
   */
  async close() {
    this.#chunkStore.close?.()
    this.#manifestStorage.close?.()
    this.#keyStorage.close?.()
  }
  }

  _CloudStorageBackendClass = CloudStorageBackend
  return CloudStorageBackend
}

/**
 * Construct a `CloudStorageBackend` -- the class itself is no longer
 * exported directly (see module doc comment's "BREAKING CHANGE" note).
 *
 * @param {object} opts - Same shape as `CloudStorageBackend`'s constructor:
 *   `{bucket, dbName?, chunkStore?, manifestStorage?, keyStorage?, nodeId?, onLog?}`.
 * @returns {import('@johnhenry/browsermesh-netway').Backend} A real
 *   `CloudStorageBackend` instance (the full instance API is unchanged).
 */
export function createCloudStorageBackend(opts) {
  const CloudStorageBackend = resolveCloudStorageBackendClass()
  return new CloudStorageBackend(opts)
}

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
 *   - `put()` encrypts the plaintext BEFORE chunking, reusing
 *     `files.mjs`'s `MeshFileTransfer` 256KB chunking convention
 *     (`TRANSFER_DEFAULTS.chunkSize`, imported directly so the two stay in
 *     sync rather than duplicating the literal). `MeshFileTransfer` itself is
 *     transfer-session-oriented (offers/accepts/progress), not a generic
 *     "slice this buffer" utility, so the slicing loop is replicated inline
 *     here rather than reused.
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
 * `@johnhenry/browsermesh-netway` (an optional peerDependency) is lazily
 * resolved via `createLazyRequire(import.meta.url)`
 * (`./internal/lazy-node-require.mjs`, using
 * `process.getBuiltinModule('module')` rather than a static
 * `import ... from 'node:module'`, so no Node-only code runs merely from
 * importing this file -- see issue #183). `Backend` is used as a
 * `extends` clause is evaluated at class-DECLARATION time, and a
 * `class ... extends ... {}` statement written at module top level always
 * runs at module-LOAD time, no matter how the `Backend` reference feeding
 * it is obtained -- there is no way to defer that with a plain lazy
 * import, sync or async. The fix here instead moves the class declaration
 * itself out of module-top-level scope, into a function that resolves
 * `Backend` via `require()` and builds+memoizes the class on first call, so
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

import { createLazyRequire } from './internal/lazy-node-require.mjs'
import { readJsonMessage, DEFAULT_MAX_MESSAGE_BYTES } from './internal/json-message.mjs'
import { randomUUID } from './internal/secure-id.mjs'
import { KEY_NOT_AVAILABLE } from './internal/bucket-key-error.mjs'

import { IndexedDBChunkStore, IndexedDBSyncStorage, TRANSFER_DEFAULTS } from '@johnhenry/browsermesh-sync'
import { LWWMap } from '@johnhenry/browsermesh-primitives'

/** 256KB, matching `MeshFileTransfer`'s existing chunking convention exactly (imported, not duplicated as a literal). */
const CHUNK_SIZE = TRANSFER_DEFAULTS.chunkSize

/** Fixed document id for the single manifest record persisted via `IndexedDBSyncStorage`. */
const MANIFEST_DOC_ID = 'manifest'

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
    const nodeCrypto = await import('node:crypto')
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
    const nodeCrypto = await import('node:crypto')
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

// ---------------------------------------------------------------------------
// Base64 helpers (same rationale/duplication as mesh-relay-backend.mjs / peer-encrypted-store.mjs)
// ---------------------------------------------------------------------------

/** @param {Uint8Array} bytes @returns {string} */
function toBase64(bytes) {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64')
  }
  return btoa(String.fromCharCode(...bytes))
}

/** @param {string} str @returns {Uint8Array} */
function fromBase64(str) {
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(str, 'base64'))
  }
  const bin = atob(str)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return bytes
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
  const require = createLazyRequire(import.meta.url)
  const { Backend, StreamSocket } = require('@johnhenry/browsermesh-netway')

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

  /** @type {Uint8Array|null} 32-byte AES-256-GCM bucket key */
  #bucketKey = null

  /** @type {Promise<void>} tail of the key storage writes, so that the last one started is the last one stored */
  #keyDocsSave = Promise.resolve()

  /** @type {(() => boolean|Promise<boolean>)|null} see setKeyCreationGuard() */
  #mayCreateKey = null

  /** `put`s begun, and those not finished, so that the key is never swapped under one -- see importKeyRaw() */
  #putsBegun = 0
  #putsInFlight = 0

  /** @type {Promise<void>|null} in-flight readiness bootstrap, shared by concurrent callers */
  #ready = null

  /** @type {string} node id used as the LWWMap tiebreak/attribution for local writes */
  #nodeId

  /** @type {number} monotonic clock backing manifest write timestamps (see #nextTimestamp) */
  #clock = 0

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
    const prefix = dbName || `cloud-storage-${bucket}`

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

    this.#putsBegun += 1
    this.#putsInFlight += 1
    let entry
    try {
      await this.#ensureKey()

      const plaintext = fromBase64(cmd.data)
      const chunks = await this.#encryptAndChunk(plaintext)

      const previous = this.#manifest.get(cmd.key)
      entry = {
        chunks,
        size: plaintext.length,
        contentType: cmd.contentType ?? null,
        metadata: cmd.metadata ?? {},
        version: (previous?.version || 0) + 1,
        updatedAt: Date.now(),
      }

      this.#manifest.set(cmd.key, entry, this.#nextTimestamp(), this.#nodeId)
    } finally {
      this.#putsInFlight -= 1
    }
    await this.#saveManifest()
    this.#fireManifestChange()

    const response = { stored: true, key: cmd.key, size: entry.size }

    // Phase G durability contract: the local write above is ALREADY durable
    // by this point -- everything from here on is a best-effort attempt to
    // also report replication status, and must never delay this response
    // indefinitely or turn a successful local write into a thrown error.
    if (this.#replicationHook) {
      try {
        const result = await this.#replicationHook({ key: cmd.key, entry })
        response.durability = result?.durability === 'replicated' ? 'replicated' : 'local-only'
        response.replicatedTo = Array.isArray(result?.replicatedTo) ? result.replicatedTo : []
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

    this.#manifest.delete(cmd.key, this.#nextTimestamp(), this.#nodeId)
    await this.#saveManifest()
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
   * slicing into `CHUNK_SIZE` pieces (`MeshFileTransfer`'s existing 256KB
   * convention). CIDs are computed over ciphertext, not plaintext. A
   * zero-length input still produces exactly one (empty-plaintext) chunk,
   * matching S3's support for zero-byte objects.
   *
   * @param {Uint8Array} plaintext
   * @returns {Promise<Array<{cid: string, iv: string}>>}
   */
  async #encryptAndChunk(plaintext) {
    const chunks = []
    let offset = 0
    do {
      const slice = plaintext.subarray(offset, Math.min(offset + CHUNK_SIZE, plaintext.length))
      const iv = generateIV()
      const ciphertext = await aesEncrypt(slice, this.#bucketKey, iv)
      const cid = await IndexedDBChunkStore.computeCid(ciphertext)
      await this.#chunkStore.save(cid, ciphertext)
      chunks.push({ cid, iv: toBase64(iv) })
      offset += CHUNK_SIZE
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
    if (this.#bucketKey) return
    if (this.#mayCreateKey && !(await this.#mayCreateKey())) throw new Error(KEY_NOT_AVAILABLE)
    if (this.#bucketKey) return // created or received while the guard was asked
    // Set before the save's await: `peekKeyRaw()`/`importKeyRaw()` read
    // `#bucketKey` first, so a key arriving during the save is compared
    // with this one instead of being written over it.
    this.#bucketKey = generateKey()
    await this.#saveKeyDocs()
  }

  async #loadManifest() {
    const docs = await this.#manifestStorage.load()
    if (docs && docs.length > 0) {
      const doc = docs.find((d) => d.id === MANIFEST_DOC_ID) || docs[0]
      this.#manifest = LWWMap.fromJSON(doc)
    }
  }

  async #saveManifest() {
    const json = this.#manifest.toJSON()
    await this.#manifestStorage.save([{ id: MANIFEST_DOC_ID, ...json }])
  }

  async #loadKey() {
    // `importKeyRaw()` (Phase E) sets `#bucketKey` directly, and may do so
    // before this runs or while the load below is in flight: never replace
    // a key that is already held.
    if (this.#bucketKey) return
    const doc = findKeyDoc((await this.#keyStorage.load()) || [])
    if (doc) this.#bucketKey ??= fromBase64(doc.key)
  }

  /**
   * Write what the key storage holds: the bucket key and the founder. `save()`
   * replaces everything stored, so both are always written together. The
   * founder stays as stored unless `founder` is given, and so does a key this
   * instance does not hold: another one on the same storage (a second tab) may
   * have written either at any time.
   * @param {{podId: string, replace: boolean}} [founder] - `replace`: also if another one is stored.
   * @returns {Promise<string|null>} The founder now stored.
   */
  #saveKeyDocs(founder) {
    const save = this.#keyDocsSave.then(async () => {
      const stored = (await this.#keyStorage.load()) || []
      let founderDoc = stored.find((d) => d.id === FOUNDER_DOC_ID)
      if (founder && (!founderDoc || founder.replace)) founderDoc = { id: FOUNDER_DOC_ID, podId: founder.podId }
      const keyDoc = this.#bucketKey ? { id: KEY_DOC_ID, key: toBase64(this.#bucketKey) } : findKeyDoc(stored)
      await this.#keyStorage.save([keyDoc, founderDoc].filter(Boolean))
      return founderDoc?.podId ?? null
    })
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
    return this.#saveKeyDocs({ podId, replace })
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
    const docs = await this.#keyStorage.load()
    const doc = findKeyDoc(docs || [])
    return doc ? fromBase64(doc.key) : null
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
   * Idempotent: importing the same key bytes that are already stored is a
   * silent no-op. By default, importing DIFFERENT key bytes than whatever is
   * already stored throws rather than silently clobbering local state that
   * may already have encrypted chunks written under the existing key -- pass
   * `{ overwrite: true }` to force replacement (there is no supported way to
   * re-encrypt already-written chunks under the new key; this is an escape
   * hatch for callers who know what they're doing, e.g. tests). Pass
   * `{ replaceUnused: true }` to replace it only if nothing in the manifest was
   * encrypted with it, so that no object can become unreadable.
   *
   * @param {Uint8Array} rawKeyBytes - Exactly 32 bytes.
   * @param {object} [opts]
   * @param {boolean} [opts.overwrite=false]
   * @param {boolean} [opts.replaceUnused=false]
   * @returns {Promise<void>}
   */
  async importKeyRaw(rawKeyBytes, { overwrite = false, replaceUnused = false } = {}) {
    if (!(rawKeyBytes instanceof Uint8Array) || rawKeyBytes.length !== 32) {
      throw new Error('CloudStorageBackend.importKeyRaw: rawKeyBytes must be a 32-byte Uint8Array')
    }

    const existing = await this.peekKeyRaw()
    if (existing && !overwrite) {
      if (bytesEqual(existing, rawKeyBytes)) {
        this.#bucketKey = existing
        return
      }
      const begun = this.#putsBegun
      const unused = replaceUnused && !(await this.#isKeyInUse(existing))
      // Nothing is awaited between this check and the assignment below: a
      // `put` that began meanwhile may have used the old key, a later one
      // uses the new key.
      if (!unused || this.#putsInFlight > 0 || this.#putsBegun !== begun) {
        throw new Error(
          'CloudStorageBackend.importKeyRaw: a different bucket key is already stored locally ' +
          '-- pass { overwrite: true } to replace it (existing encrypted chunks will not be re-encrypted)',
        )
      }
    }

    this.#bucketKey = rawKeyBytes.slice()
    await this.#saveKeyDocs()
  }

  /**
   * Whether any object in the manifest was encrypted with `key`. An object of
   * this peer's own whose first chunk is not held here counts as one: that
   * cannot be tried.
   * @param {Uint8Array} key
   * @returns {Promise<boolean>}
   */
  async #isKeyInUse(key) {
    await this.#ensureReady()
    for (const { value, nodeId, tombstone } of Object.values(this.#manifest.toJSON().entries)) {
      const first = tombstone ? null : value?.chunks?.[0]
      if (!first) continue
      const ciphertext = await this.#chunkStore.get(first.cid)
      if (!ciphertext) {
        if (nodeId === this.#nodeId) return true
        continue
      }
      try {
        await aesDecrypt(ciphertext, key, fromBase64(first.iv))
        return true
      } catch (err) {
        // Only a failed authentication says "another key"; anything else says nothing.
        if (err?.name !== 'OperationError' && !err?.message?.startsWith('Decryption failed')) return true
      }
    }
    return false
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
   * exact contract: the hook receives `{key, entry}` (the just-written
   * manifest entry) and must resolve to `{durability:
   * 'local-only'|'replicated', replicatedTo: string[]}`. The hook itself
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
   * A monotonic millisecond-ish clock for manifest write timestamps. Plain
   * `Date.now()` can return the same value for two writes issued in the
   * same millisecond (very possible under `node --test`'s synchronous test
   * bodies); `LWWRegister.set()` only accepts a same-timestamp write when
   * the new writer's nodeId sorts strictly higher than the current one, so
   * two same-millisecond writes from THIS SAME node/instance would silently
   * be dropped without this. Not a substitute for the plan's documented
   * caller-timestamp limitation (still a real limitation across peers) --
   * only ensures a single backend instance's own sequential writes are
   * always strictly ordered.
   * @returns {number}
   */
  #nextTimestamp() {
    const now = Date.now()
    this.#clock = now > this.#clock ? now : this.#clock + 1
    return this.#clock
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
    const remote = LWWMap.fromJSON(sanitizedCrdtJSON)
    this.#manifest = this.#manifest.merge(remote)
    await this.#saveManifest()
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

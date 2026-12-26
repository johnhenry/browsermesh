/**
 * Unit tests for cloud-storage-backend.mjs (Phase B of the mesh-native-
 * services plan, issue/plan "CloudStorage: S3-like object storage").
 *
 * Local-only, single-peer this phase -- no mesh/PeerNode involved. Tests
 * drive the `Backend` through its real JSON-command-over-socket protocol
 * (`connect()` -> write JSON command -> read JSON response), the same way a
 * real client (or a future `CloudStorage` SDK class, Phase H) would.
 *
 * Run:
 *   node --import ./test/_setup-globals.mjs --test test/cloud-storage-backend.test.mjs
 */

import 'fake-indexeddb/auto'
import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'

import { createCloudStorageBackend } from '../src/cloud-storage-backend.mjs'
import { readJsonMessage } from '../src/internal/json-message.mjs'
import { IndexedDBChunkStore } from '@johnhenry/browsermesh-sync'

// Use a fresh bucket name per test so tests don't interact through shared
// fake-indexeddb state (matches storage-indexeddb-chunks.test.mjs's own
// freshDbName() convention).
let bucketCounter = 0
function freshBucket() {
  bucketCounter += 1
  return `test-bucket-${bucketCounter}`
}

/** @param {Uint8Array} bytes @returns {string} */
function toBase64(bytes) {
  return Buffer.from(bytes).toString('base64')
}

/** @param {string} str @returns {Uint8Array} */
function fromBase64(str) {
  return new Uint8Array(Buffer.from(str, 'base64'))
}

/**
 * Send one JSON command over a connected socket and read back the one JSON
 * response (the protocol is one write -> one read, exactly like
 * fs-service-backend.mjs's own request/response shape).
 * @param {import('@johnhenry/browsermesh-netway').StreamSocket} socket
 * @param {object} cmd
 * @returns {Promise<object>}
 */
async function send(socket, cmd) {
  const encoder = new TextEncoder()
  await socket.write(encoder.encode(JSON.stringify(cmd)))
  // A response over the socket's window arrives in several reads.
  const msg = await readJsonMessage(socket)
  assert.ok(!msg.eof, 'socket closed before a response arrived')
  if (msg.error) throw msg.error
  return msg.value
}

describe('CloudStorageBackend', () => {
  it('constructor requires a bucket name', () => {
    assert.throws(() => createCloudStorageBackend({}), /bucket is required/)
  })

  it('a command message larger than maxMessageBytes is refused with an error and the connection is closed', async () => {
    const backend = createCloudStorageBackend({ bucket: freshBucket(), maxMessageBytes: 4096 })
    const socket = await backend.connect()
    const window = socket.windowBytes
    assert.ok(window > 0)
    // Opens a command and never finishes it; the backend stops reading at its bound.
    const writer = (async () => {
      try {
        await socket.write(new TextEncoder().encode(`{"op":"put","data":"${'A'.repeat(window)}`))
        for (let i = 0; i < 64; i += 1) await socket.write(new TextEncoder().encode('A'.repeat(window)))
      } catch { /* closed by the backend */ }
    })()
    const reply = await readJsonMessage(socket)
    assert.equal(reply.eof, false)
    assert.match(reply.value.error, /larger than 4096 bytes/)
    await writer
    // The next read sees the end of the stream: no further command was served.
    const after = await readJsonMessage(socket)
    assert.ok(after.eof === true || after.error)
  })

  it('put then get round-trips a small object', async () => {
    const backend = createCloudStorageBackend({ bucket: freshBucket() })
    const socket = await backend.connect()

    const plaintext = new TextEncoder().encode('hello cloud storage')
    const putRes = await send(socket, {
      op: 'put',
      key: 'greeting.txt',
      data: toBase64(plaintext),
      contentType: 'text/plain',
      metadata: { author: 'test' },
    })
    assert.equal(putRes.stored, true)
    assert.equal(putRes.size, plaintext.length)

    const getRes = await send(socket, { op: 'get', key: 'greeting.txt' })
    assert.equal(getRes.size, plaintext.length)
    assert.equal(getRes.contentType, 'text/plain')
    assert.deepEqual(getRes.metadata, { author: 'test' })
    assert.deepEqual(fromBase64(getRes.data), plaintext)
  })

  it('put then get round-trips a multi-chunk object (>256KB)', async () => {
    const backend = createCloudStorageBackend({ bucket: freshBucket() })
    const socket = await backend.connect()

    // 256KB chunk size -> 700KB spans 3 chunks.
    const size = 700 * 1024
    const plaintext = new Uint8Array(size)
    for (let i = 0; i < size; i++) plaintext[i] = i % 256

    await send(socket, { op: 'put', key: 'big.bin', data: toBase64(plaintext) })
    const getRes = await send(socket, { op: 'get', key: 'big.bin' })

    assert.equal(getRes.size, size)
    assert.deepEqual(fromBase64(getRes.data), plaintext)
  })

  it('put of an empty object round-trips to zero bytes', async () => {
    const backend = createCloudStorageBackend({ bucket: freshBucket() })
    const socket = await backend.connect()

    await send(socket, { op: 'put', key: 'empty.bin', data: toBase64(new Uint8Array(0)) })
    const getRes = await send(socket, { op: 'get', key: 'empty.bin' })

    assert.equal(getRes.size, 0)
    assert.equal(fromBase64(getRes.data).length, 0)
  })

  it('get on a missing key returns {error: "not found"} without closing the socket', async () => {
    const backend = createCloudStorageBackend({ bucket: freshBucket() })
    const socket = await backend.connect()

    const res = await send(socket, { op: 'get', key: 'nope' })
    assert.equal(res.error, 'not found')

    // Socket still usable after the error.
    await send(socket, { op: 'put', key: 'a', data: toBase64(new Uint8Array([1])) })
    const res2 = await send(socket, { op: 'get', key: 'a' })
    assert.equal(res2.size, 1)
  })

  it('list with no prefix returns all keys; with a prefix filters', async () => {
    const backend = createCloudStorageBackend({ bucket: freshBucket() })
    const socket = await backend.connect()

    await send(socket, { op: 'put', key: 'docs/a.txt', data: toBase64(new Uint8Array([1])) })
    await send(socket, { op: 'put', key: 'docs/b.txt', data: toBase64(new Uint8Array([2, 2])) })
    await send(socket, { op: 'put', key: 'images/c.png', data: toBase64(new Uint8Array([3, 3, 3])) })

    const all = await send(socket, { op: 'list' })
    assert.equal(all.keys.length, 3)
    const keys = all.keys.map((k) => k.key).sort()
    assert.deepEqual(keys, ['docs/a.txt', 'docs/b.txt', 'images/c.png'])
    for (const entry of all.keys) {
      assert.equal(typeof entry.size, 'number')
      assert.equal(typeof entry.updatedAt, 'number')
    }

    const filtered = await send(socket, { op: 'list', prefix: 'docs/' })
    assert.equal(filtered.keys.length, 2)
    assert.deepEqual(filtered.keys.map((k) => k.key).sort(), ['docs/a.txt', 'docs/b.txt'])
  })

  it('delete tombstones a key; subsequent get returns not found', async () => {
    const backend = createCloudStorageBackend({ bucket: freshBucket() })
    const socket = await backend.connect()

    await send(socket, { op: 'put', key: 'temp.txt', data: toBase64(new Uint8Array([9])) })
    const delRes = await send(socket, { op: 'delete', key: 'temp.txt' })
    assert.equal(delRes.deleted, true)

    const getRes = await send(socket, { op: 'get', key: 'temp.txt' })
    assert.equal(getRes.error, 'not found')

    const listRes = await send(socket, { op: 'list' })
    assert.equal(listRes.keys.length, 0)
  })

  it('head returns metadata without the data payload', async () => {
    const backend = createCloudStorageBackend({ bucket: freshBucket() })
    const socket = await backend.connect()

    const plaintext = new TextEncoder().encode('some content')
    await send(socket, {
      op: 'put',
      key: 'k',
      data: toBase64(plaintext),
      contentType: 'application/json',
      metadata: { x: 1 },
    })

    const headRes = await send(socket, { op: 'head', key: 'k' })
    assert.equal(headRes.size, plaintext.length)
    assert.equal(headRes.contentType, 'application/json')
    assert.deepEqual(headRes.metadata, { x: 1 })
    assert.equal(typeof headRes.updatedAt, 'number')
    assert.equal(headRes.version, 1)
    assert.equal('data' in headRes, false)
  })

  it('head on a missing key returns {error: "not found"}', async () => {
    const backend = createCloudStorageBackend({ bucket: freshBucket() })
    const socket = await backend.connect()

    const res = await send(socket, { op: 'head', key: 'nope' })
    assert.equal(res.error, 'not found')
  })

  it('re-putting the same key increments version', async () => {
    const backend = createCloudStorageBackend({ bucket: freshBucket() })
    const socket = await backend.connect()

    await send(socket, { op: 'put', key: 'k', data: toBase64(new Uint8Array([1])) })
    await send(socket, { op: 'put', key: 'k', data: toBase64(new Uint8Array([1, 2])) })
    const headRes = await send(socket, { op: 'head', key: 'k' })
    assert.equal(headRes.version, 2)
    assert.equal(headRes.size, 2)
  })

  it('unknown op returns an error without closing the socket', async () => {
    const backend = createCloudStorageBackend({ bucket: freshBucket() })
    const socket = await backend.connect()

    const res = await send(socket, { op: 'frobnicate' })
    assert.match(res.error, /Unknown op/)

    const res2 = await send(socket, { op: 'list' })
    assert.deepEqual(res2.keys, [])
  })

  // -------------------------------------------------------------------
  // Encryption-at-rest: the actual point of this phase.
  // -------------------------------------------------------------------

  it('stores ciphertext, not plaintext, in the underlying chunk store', async () => {
    const bucket = freshBucket()
    const chunkStore = new IndexedDBChunkStore({ dbName: `${bucket}-chunks-direct` })
    const backend = createCloudStorageBackend({ bucket, dbName: bucket, chunkStore })
    const socket = await backend.connect()

    const plaintext = new TextEncoder().encode('this is definitely secret plaintext')
    await send(socket, { op: 'put', key: 'secret.txt', data: toBase64(plaintext) })

    const headRes = await send(socket, { op: 'head', key: 'secret.txt' })
    assert.equal(headRes.size, plaintext.length)

    // Read the manifest directly to find the chunk CID(s), then read the raw
    // bytes back from the chunk store the backend itself used, bypassing
    // the backend's own decrypt path entirely.
    const { IndexedDBSyncStorage } = await import('@johnhenry/browsermesh-sync')
    const manifestStorage = new IndexedDBSyncStorage({ dbName: `${bucket}-manifest` })
    const docs = await manifestStorage.load()
    const manifestDoc = docs.find((d) => d.id === 'manifest')
    const entry = manifestDoc.entries['secret.txt']
    assert.ok(entry && !entry.tombstone, 'expected a live manifest entry for secret.txt')
    assert.equal(entry.value.chunks.length, 1)

    const cid = entry.value.chunks[0].cid
    const rawBytes = await chunkStore.get(cid)
    assert.ok(rawBytes, 'expected the chunk to actually be present in the chunk store')

    // The raw stored bytes must NOT equal the plaintext -- this is the
    // assertion that actually proves encryption happened, not just that
    // round-tripping through the backend's own decrypt path works.
    assert.notDeepEqual(rawBytes, plaintext)
    // Ciphertext-with-appended-16-byte-GCM-tag is always longer than the
    // plaintext it came from.
    assert.ok(rawBytes.length > plaintext.length)
  })

  it('two different puts of identical plaintext produce different ciphertext (fresh IV per chunk)', async () => {
    const bucket = freshBucket()
    const backend = createCloudStorageBackend({ bucket })
    const socket = await backend.connect()

    const plaintext = new TextEncoder().encode('identical content')
    await send(socket, { op: 'put', key: 'a', data: toBase64(plaintext) })
    await send(socket, { op: 'put', key: 'b', data: toBase64(plaintext) })

    const { IndexedDBSyncStorage } = await import('@johnhenry/browsermesh-sync')
    const manifestStorage = new IndexedDBSyncStorage({ dbName: `cloud-storage-${bucket}-manifest` })
    const docs = await manifestStorage.load()
    const manifestDoc = docs.find((d) => d.id === 'manifest')
    const cidA = manifestDoc.entries['a'].value.chunks[0].cid
    const cidB = manifestDoc.entries['b'].value.chunks[0].cid

    // Different IVs -> different ciphertext -> different CIDs, even though
    // the plaintext (and the bucket key) are identical.
    assert.notEqual(cidA, cidB)
  })

  // -------------------------------------------------------------------
  // Durability across "reload" -- the actual point of this phase's name.
  // -------------------------------------------------------------------

  it('survives a reload: a fresh instance over the same storage returns identical decrypted bytes', async () => {
    const bucket = freshBucket()

    // "Session 1": write via one backend instance.
    const backend1 = createCloudStorageBackend({ bucket })
    const socket1 = await backend1.connect()
    const plaintext = new TextEncoder().encode('durable across reload')
    await send(socket1, {
      op: 'put',
      key: 'k',
      data: toBase64(plaintext),
      contentType: 'text/plain',
      metadata: { note: 'persisted' },
    })
    await backend1.close()

    // "Session 2" (simulated reload): a brand new CloudStorageBackend
    // instance, constructed with nothing but the same `bucket` name. Because
    // the bucket key, the manifest, and the chunks are each persisted to
    // real (fake-indexeddb-backed) IndexedDB databases derived
    // deterministically from `bucket`, the fresh instance finds and reuses
    // the SAME already-persisted bucket key on its first op (see
    // `#loadKey`) rather than generating a new one -- this is how
    // the bucket key persists across a reload in this single-peer phase.
    // (Cross-*peer* key distribution is Phase E's job, not this one's.)
    const backend2 = createCloudStorageBackend({ bucket })
    const socket2 = await backend2.connect()
    const getRes = await send(socket2, { op: 'get', key: 'k' })

    assert.equal(getRes.error, undefined)
    assert.equal(getRes.contentType, 'text/plain')
    assert.deepEqual(getRes.metadata, { note: 'persisted' })
    assert.deepEqual(fromBase64(getRes.data), plaintext)
  })

  it('a fresh instance pointed at a DIFFERENT bucket name cannot read the first bucket\'s data', async () => {
    const bucket = freshBucket()
    const backend1 = createCloudStorageBackend({ bucket })
    const socket1 = await backend1.connect()
    await send(socket1, { op: 'put', key: 'k', data: toBase64(new TextEncoder().encode('secret')) })
    await backend1.close()

    const backend2 = createCloudStorageBackend({ bucket: freshBucket() })
    const socket2 = await backend2.connect()
    const getRes = await send(socket2, { op: 'get', key: 'k' })
    assert.equal(getRes.error, 'not found')
  })

  // #516: a peer that is waiting to be sent a bucket's key reads, lists and
  // merges the manifest first. None of that may give it a key of its own.
  it('reading, listing, merging and deleting never create a bucket key; a put does', async () => {
    const backend = createCloudStorageBackend({ bucket: freshBucket() })
    const socket = await backend.connect()

    await backend.getManifestSnapshot()
    await backend.mergeManifestEntries({ entries: {} })
    assert.equal((await send(socket, { op: 'get', key: 'k' })).error, 'not found')
    assert.equal((await send(socket, { op: 'head', key: 'k' })).error, 'not found')
    assert.deepEqual((await send(socket, { op: 'list' })).keys, [])
    assert.equal((await send(socket, { op: 'delete', key: 'k' })).deleted, true)
    assert.equal(await backend.peekKeyRaw(), null, 'no op that only reads or tombstones may create a key')

    await send(socket, { op: 'put', key: 'k', data: toBase64(new TextEncoder().encode('x')) })
    const key = await backend.peekKeyRaw()
    assert.equal(key?.length, 32, 'the first put creates the key')
    assert.deepEqual(await backend.exportKeyRaw(), key)
  })

  it('a key imported after the manifest was read is the key in use, also when the two overlap', async () => {
    const writer = createCloudStorageBackend({ bucket: freshBucket() })
    const writerSocket = await writer.connect()
    const plaintext = new TextEncoder().encode('written under the real key')
    await send(writerSocket, { op: 'put', key: 'k', data: toBase64(plaintext) })
    const realKey = await writer.exportKeyRaw()
    const manifest = await writer.getManifestSnapshot()
    const [{ cid }] = manifest.entries.k.value.chunks
    const ciphertext = await writer.getChunkRaw(cid)

    for (const overlap of [false, true]) {
      const reader = createCloudStorageBackend({ bucket: freshBucket() })
      const socket = await reader.connect()
      // The manifest and the chunk get there first...
      const reading = reader.mergeManifestEntries(manifest)
      if (!overlap) await reading
      // ...then the key. Before the fix the read above had already made (or
      // was about to make) another key, and this threw or was written over.
      await reader.importKeyRaw(realKey)
      await reading
      await reader.putChunkRaw(cid, ciphertext)

      assert.deepEqual(await reader.peekKeyRaw(), realKey)
      const got = await send(socket, { op: 'get', key: 'k' })
      assert.equal(got.error, undefined)
      assert.deepEqual(fromBase64(got.data), plaintext)
      await reader.close()
    }
  })

  it('setKeyCreationGuard(): a refused put stores nothing and creates no key; a key that is held is used without asking', async () => {
    const backend = createCloudStorageBackend({ bucket: freshBucket() })
    let asked = 0
    backend.setKeyCreationGuard(() => { asked += 1; return false })
    const socket = await backend.connect()

    const refused = await send(socket, { op: 'put', key: 'a', data: toBase64(new Uint8Array([1])) })
    assert.deepEqual(refused, { error: 'bucket key not available' })
    await assert.rejects(() => backend.exportKeyRaw(), /bucket key not available/)
    assert.equal(await backend.peekKeyRaw(), null)
    assert.deepEqual((await backend.getManifestSnapshot()).entries, {})
    assert.equal(asked, 2)

    const delivered = crypto.getRandomValues(new Uint8Array(32))
    await backend.importKeyRaw(delivered)
    const stored = await send(socket, { op: 'put', key: 'a', data: toBase64(new Uint8Array([1])) })
    assert.equal(stored.stored, true)
    assert.deepEqual(await backend.exportKeyRaw(), delivered)
    assert.equal(asked, 2)
    await socket.close()
    await backend.close()
  })

  it('the founder and the key are stored together, in either order, and neither write loses the other', async () => {
    for (const order of [['founder', 'key'], ['key', 'founder'], ['both']]) {
      const bucket = freshBucket()
      const key = crypto.getRandomValues(new Uint8Array(32))
      const open = () => createCloudStorageBackend({ bucket })
      const save = { founder: (b) => b.saveFounder('pod-a'), key: (b) => b.importKeyRaw(key), both: (b) => Promise.all([b.saveFounder('pod-a'), b.importKeyRaw(key)]) }
      for (const step of order) {
        const backend = open() // each step is a run of its own
        await save[step](backend)
        await backend.close()
      }
      const backend = open()
      assert.equal(await backend.loadFounder(), 'pod-a', order.join())
      assert.deepEqual(await backend.peekKeyRaw(), key, order.join())
      assert.equal(await backend.holdsKeyWithoutFounder(), false)
      await backend.close()
    }
  })

  it('two instances on one storage (two tabs) do not remove what the other stored', async () => {
    const bucket = freshBucket()
    const [one, two] = [createCloudStorageBackend({ bucket }), createCloudStorageBackend({ bucket })]
    assert.equal(await one.loadFounder(), null)
    assert.equal(await two.loadFounder(), null)
    const key = await one.exportKeyRaw()
    await two.saveFounder('pod-a')
    const later = createCloudStorageBackend({ bucket })
    assert.deepEqual(await later.peekKeyRaw(), key)
    assert.equal(await later.loadFounder(), 'pod-a')
    for (const b of [one, two, later]) await b.close()
  })

  describe('two instances on one storage (two tabs), both open before either writes', () => {
    /** Two instances that have read the empty storage, and how to read what is stored afterwards. */
    const open = async (opts = {}) => {
      const bucket = freshBucket()
      const instance = async () => {
        const backend = createCloudStorageBackend({ bucket, ...opts })
        const socket = await backend.connect()
        const ask = (cmd) => send(socket, cmd)
        return {
          backend, ask,
          put: (key, text) => ask({ op: 'put', key, data: toBase64(new TextEncoder().encode(text)) }),
          text: async (key) => { const r = await ask({ op: 'get', key }); return r.error ?? new TextDecoder().decode(fromBase64(r.data)) },
          keys: async () => (await ask({ op: 'list' })).keys.map((k) => k.key),
        }
      }
      const [a, b] = [await instance(), await instance()]
      assert.deepEqual([await a.keys(), await b.keys()], [[], []])
      return { a, b, reload: instance }
    }

    it('what one stored is still there, and readable, after the other stores', async () => {
      const { a, b, reload } = await open()
      assert.equal((await a.put('one', 'first')).stored, true)
      assert.equal((await b.put('two', 'second')).stored, true)
      assert.equal((await a.put('three', 'third')).stored, true)
      for (const x of [a, await reload()]) {
        assert.deepEqual(await x.keys(), ['one', 'three', 'two'])
        assert.deepEqual([await x.text('one'), await x.text('two'), await x.text('three')], ['first', 'second', 'third'])
      }
    })

    it('also when both store at the same moment', async () => {
      const { a, b, reload } = await open()
      await Promise.all(Array.from({ length: 10 }, (_, i) => (i % 2 ? a : b).put(`k${i}`, `value ${i}`)))
      const after = await reload()
      assert.equal((await after.keys()).length, 10)
      for (let i = 0; i < 10; i++) assert.equal(await after.text(`k${i}`), `value ${i}`)
    })

    it('a key one deleted does not come back when the other stores, and a merge keeps what the other stored', async () => {
      const { a, b, reload } = await open()
      await a.put('gone', 'x')
      await b.put('kept', 'y')
      await b.ask({ op: 'delete', key: 'gone' })
      await a.put('new', 'z')
      assert.deepEqual(await (await reload()).keys(), ['kept', 'new'])
      await b.backend.mergeManifestEntries({ entries: { remote: { value: { chunks: [], size: 0 }, timestamp: 5, nodeId: 'elsewhere' } } })
      assert.deepEqual(await (await reload()).keys(), ['kept', 'new', 'remote'])
    })

    it('a second instance that may not create a key uses the one the first created', async () => {
      const { a, b } = await open()
      b.backend.setKeyCreationGuard(() => false)
      await a.put('one', 'first')
      assert.equal((await b.put('two', 'second')).stored, true)
      assert.equal(await b.text('one'), 'first')
    })
  })

  describe('the key in use is always the stored one', () => {
    const newKey = () => crypto.getRandomValues(new Uint8Array(32))
    const put = async (backend, key, text = 'x') => send(await backend.connect(), { op: 'put', key, data: toBase64(new TextEncoder().encode(text)) })
    const text = async (backend, key) => { const r = await send(await backend.connect(), { op: 'get', key }); return r.error ?? new TextDecoder().decode(fromBase64(r.data)) }
    /** Make the next save of the key storage fail, as a full disk does. Every IndexedDB write goes through `transaction()`. */
    function failKeySaves(bucket) {
      const proto = globalThis.IDBDatabase.prototype
      const real = proto.transaction
      proto.transaction = function (store, mode) {
        if (mode === 'readwrite' && this.name.startsWith(`cloud-storage-${bucket}`) && this.name.includes('key')) throw new Error('disk full')
        return real.call(this, store, mode)
      }
      return () => { proto.transaction = real }
    }

    it('importKeyRaw() racing another instance: a different key is refused, and the stored one is used', async () => {
      for (let round = 0; round < 5; round++) {
        const bucket = freshBucket()
        const [a, b] = [createCloudStorageBackend({ bucket }), createCloudStorageBackend({ bucket })]
        const [first, imported] = await Promise.allSettled([put(a, 'one', 'first'), b.importKeyRaw(newKey())])
        const stored = await createCloudStorageBackend({ bucket }).peekKeyRaw()
        assert.equal(first.value?.stored, true)
        assert.deepEqual(await a.peekKeyRaw(), stored, 'a uses the stored key')
        assert.deepEqual(await b.peekKeyRaw(), stored, `b uses the stored key (its import: ${imported.status})`)
        assert.equal((await put(b, 'two', 'second')).stored, true)
        const later = createCloudStorageBackend({ bucket })
        assert.deepEqual([await text(later, 'one'), await text(later, 'two')], ['first', 'second'])
      }
    })

    it('two imports of different keys at the same moment: one is refused', async () => {
      const bucket = freshBucket()
      const [a, b] = [createCloudStorageBackend({ bucket }), createCloudStorageBackend({ bucket })]
      const done = await Promise.allSettled([a.importKeyRaw(newKey()), b.importKeyRaw(newKey())])
      assert.deepEqual(done.map((d) => d.status).sort(), ['fulfilled', 'rejected'])
      assert.match(done.find((d) => d.reason).reason.message, /a different bucket key is already stored/)
      assert.deepEqual(await a.peekKeyRaw(), await b.peekKeyRaw())
    })

    it('a key whose save failed is not used: no put answers stored', async () => {
      for (const how of ['put', 'import']) {
        const bucket = freshBucket()
        const backend = createCloudStorageBackend({ bucket })
        assert.equal(await backend.peekKeyRaw(), null)
        const works = failKeySaves(bucket)
        try {
          if (how === 'import') await assert.rejects(backend.importKeyRaw(newKey()), /disk full/)
          for (let i = 0; i < 2; i++) assert.notEqual((await put(backend, 'k')).stored, true, how)
          assert.equal(await backend.peekKeyRaw(), null)
        } finally { works() }
        assert.equal((await put(backend, 'k', 'after')).stored, true)
        assert.equal(await text(createCloudStorageBackend({ bucket }), 'k'), 'after')
      }
    })

    it('storage cleared while a backend is open: what it stores next can be read after a reload', async () => {
      const bucket = freshBucket()
      const backend = createCloudStorageBackend({ bucket })
      await put(backend, 'old')
      for (const { name } of await indexedDB.databases()) {
        if (!name.startsWith(`cloud-storage-${bucket}`)) continue
        const db = await new Promise((resolve, reject) => { const r = indexedDB.open(name); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error) })
        const stores = [...db.objectStoreNames]
        await new Promise((resolve, reject) => { const tx = db.transaction(stores, 'readwrite'); for (const x of stores) tx.objectStore(x).clear(); tx.oncomplete = resolve; tx.onerror = () => reject(tx.error) })
        db.close()
      }
      assert.equal((await put(backend, 'new', 'kept')).stored, true)
      assert.equal(await text(createCloudStorageBackend({ bucket }), 'new'), 'kept')
    })
  })

  it('saveFounder keeps a founder that is already stored, unless told to replace it', async () => {
    const bucket = freshBucket()
    const [one, two] = [createCloudStorageBackend({ bucket }), createCloudStorageBackend({ bucket })]
    assert.equal(await one.loadFounder(), null)
    assert.equal(await two.saveFounder('pod-a'), 'pod-a')
    assert.equal(await one.saveFounder('pod-b'), 'pod-a')
    await one.exportKeyRaw()
    assert.equal(await one.loadFounder(), 'pod-a')
    assert.equal(await one.saveFounder('pod-b', { replace: true }), 'pod-b')
    await two.importKeyRaw(await one.exportKeyRaw())
    assert.equal(await two.loadFounder(), 'pod-b', 'a key write leaves it as stored')
    for (const b of [one, two]) await b.close()
  })

  it('a founder stored without a key is not taken for a key', async () => {
    const bucket = freshBucket()
    const first = createCloudStorageBackend({ bucket })
    await first.saveFounder('pod-a')
    await first.close()
    const backend = createCloudStorageBackend({ bucket })
    assert.equal(await backend.peekKeyRaw(), null)
    const created = await backend.exportKeyRaw()
    assert.equal(created.length, 32)
    assert.equal(await backend.loadFounder(), 'pod-a')
    await backend.close()
  })

  it('get for an entry whose key has not arrived says so, and is not a failed decryption', async () => {
    const writer = createCloudStorageBackend({ bucket: freshBucket() })
    const writerSocket = await writer.connect()
    await send(writerSocket, { op: 'put', key: 'k', data: toBase64(new TextEncoder().encode('x')) })

    const reader = createCloudStorageBackend({ bucket: freshBucket() })
    const socket = await reader.connect()
    await reader.mergeManifestEntries(await writer.getManifestSnapshot())
    assert.equal((await send(socket, { op: 'get', key: 'k' })).error, 'bucket key not available')
    assert.equal(await reader.peekKeyRaw(), null)
  })
})

describe('CloudStorageBackend: when the stored list of objects is read', () => {
  /** A storage in memory that several backends share, and that counts the reads of the whole. */
  function storage({ loadOne = true } = {}) {
    const it = {
      docs: [], loads: 0,
      load: async () => { it.loads += 1; return structuredClone(it.docs) },
      save: async (docs) => { it.docs = structuredClone(docs) },
    }
    if (loadOne) it.loadOne = async (id) => structuredClone(it.docs.find((d) => d.id === id) ?? null)
    return it
  }
  const entry = (timestamp = 1) => ({ value: { cid: 'c', size: 1, updatedAt: 1, version: 1, metadata: {} }, timestamp, nodeId: 'other', tombstone: false })
  const open = (manifestStorage) => {
    const backend = createCloudStorageBackend({ bucket: freshBucket(), manifestStorage })
    return {
      add: (key, timestamp) => backend.mergeManifestEntries({ entries: { [key]: entry(timestamp) } }),
      keys: async () => Object.keys((await backend.getManifestSnapshot()).entries).sort(),
    }
  }
  const stored = ({ docs }) => Object.keys(docs.find((d) => d.id === 'manifest').entries).sort()

  it('once, while no other instance writes', async () => {
    const shared = storage()
    const one = open(shared)
    await one.add('a')
    const { loads } = shared
    for (const key of ['b', 'c', 'd']) await one.add(key)
    assert.equal(shared.loads, loads)
    assert.deepEqual(stored(shared), ['a', 'b', 'c', 'd'])

    const later = open(shared)
    await later.add('e')
    assert.equal(shared.loads, loads + 1, 'one that is opened later reads it once')
    assert.deepEqual(stored(shared), ['a', 'b', 'c', 'd', 'e'])
  })

  it('after another instance has written, so that nothing of it is lost', async () => {
    const shared = storage()
    const [one, two] = [open(shared), open(shared)]
    assert.deepEqual([await one.keys(), await two.keys()], [[], []])
    for (const i of [1, 2, 3]) {
      await one.add(`one-${i}`)
      await two.add(`two-${i}`)
    }
    assert.deepEqual(stored(shared), ['one-1', 'one-2', 'one-3', 'two-1', 'two-2', 'two-3'])
  })

  it('after an instance with an earlier release has written', async () => {
    const shared = storage()
    const one = open(shared)
    await one.add('a')
    // It stores one record, as `save()` replaces them all.
    const [{ entries, ...rest }] = shared.docs
    await shared.save([{ ...rest, entries: { ...entries, theirs: entry() } }])
    await one.add('b')
    assert.deepEqual(stored(shared), ['a', 'b', 'theirs'])
  })

  it('after a write that failed', async () => {
    const shared = storage()
    const one = open(shared)
    await one.add('a')
    const { save } = shared
    shared.save = async () => { throw new Error('full') }
    await assert.rejects(one.add('b'), /full/)
    shared.save = save
    const { loads } = shared
    await one.add('c')
    assert.equal(shared.loads, loads + 1)
    await one.add('d')
    assert.equal(shared.loads, loads + 1)
    assert.deepEqual(stored(shared), ['a', 'b', 'c', 'd'])
  })

  it('again after a list that cannot be read, which stays as it is', async () => {
    const shared = storage()
    const one = open(shared)
    await one.add('a')
    // Another instance has stored a list that this one cannot read, with a stamp.
    await shared.save([{ id: 'manifest', entries: { theirs: null } }, { id: 'manifest-stamp', stamp: 'of the other one' }])
    const before = structuredClone(shared.docs)
    await assert.rejects(one.add('b'))
    await assert.rejects(one.add('c'))
    assert.deepEqual(shared.docs, before)
  })

  it('each time, with a storage that cannot load one record', async () => {
    const shared = storage({ loadOne: false })
    const [one, two] = [open(shared), open(shared)]
    await one.add('a')
    await two.add('b')
    const { loads } = shared
    await one.add('c')
    assert.equal(shared.loads, loads + 1)
    assert.deepEqual(stored(shared), ['a', 'b', 'c'])
  })
})

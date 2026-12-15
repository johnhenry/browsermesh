# browsermesh-sync

[![npm version](https://img.shields.io/npm/v/%40johnhenry%2Fbrowsermesh-sync.svg)](https://www.npmjs.com/package/@johnhenry/browsermesh-sync)
[![license](https://img.shields.io/npm/l/%40johnhenry%2Fbrowsermesh-sync.svg)](https://github.com/johnhenry/browsermesh/blob/main/packages/browsermesh-sync/LICENSE)

CRDT sync engine, delta sync, file transfer, and real-time collaboration for browsermesh.

## Why this exists

`browsermesh-primitives` ships the raw CRDT types (`VectorClock`, `LWWRegister`, `GCounter`, `PNCounter`, `ORSet`, `RGA`, `LWWMap`) but has no opinion about how a whole *document* made of several of them gets synchronized, chunked into transferable deltas, or reconciled after a schema change. `browsermesh-sync` is that layer: `SyncDocument`/`MeshSyncEngine` compose primitives' CRDT classes into a synchronizable document, `DeltaLog`/`DeltaEncoder`/`SyncCoordinator` turn ongoing changes into transportable deltas instead of resending full state, `MeshFileTransfer`/`ChunkStore` extend the same content-addressed approach to binary files, and `CollabSession`/`YjsAdapter` bridge to real-time collaborative editing. It depends on `browsermesh-primitives` directly -- `SyncDocument`'s field types *are* primitives' CRDT classes, not a reimplementation of them.

## Used by

`@johnhenry/browsermesh-apps` requires this package as a non-optional peer (unlike `browsermesh-core`/`browsermesh-transport`/`browsermesh-discovery`, which are optional there) -- it's load-bearing, not an add-on. `MeshSyncEngine`/`InMemorySyncStorage` back `mesh-sync.mjs` and `mesh-kv.mjs`'s replicated key-value store; `ChunkStore` backs `mesh-torrent.mjs` and `peer-ipfs.mjs`'s content-addressed chunk storage; and `IndexedDBChunkStore`/`IndexedDBSyncStorage` (this package's durable, browser-persisted storage adapters) back `cloud-storage-backend.mjs` and `manifest-sync.mjs`, the storage layer underneath `browsermesh-apps`'s `CloudStorage` SDK.

## Install

```bash
npm install @johnhenry/browsermesh-sync @johnhenry/browsermesh-primitives
```

## Quick start

Two engines edit the same document, then merge each other's state:

```js
// runnable
import { MeshSyncEngine } from '@johnhenry/browsermesh-sync'

const a = new MeshSyncEngine({ nodeId: 'node-a' })
const b = new MeshSyncEngine({ nodeId: 'node-b' })

// Both sides create the document; each edits it independently.
a.create('config', 'lww-map')
b.create('config', 'lww-map')
a.update('config', (map) => map.set('theme', 'dark', Date.now(), 'node-a'))
b.update('config', (map) => map.set('lang', 'en', Date.now(), 'node-b'))

// prepareSyncPayload() is plain JSON: send it over any transport.
b.merge('config', a.prepareSyncPayload('config'))
a.merge('config', b.prepareSyncPayload('config'))

console.log(a.getState('config')) // { lang: 'en', theme: 'dark' }
console.log(JSON.stringify(b.getState('config')) === JSON.stringify(a.getState('config'))) // true
```

## API

Every export, with its kind, signature and source file, is listed in the [generated API index](https://github.com/johnhenry/browsermesh/blob/main/docs/api/sync.md).

The package exports these modules, all re-exported from the package root:

| Module | Key Exports |
|--------|-------------|
| sync | `SyncDocument`, `MeshSyncEngine`, `InMemorySyncStorage` |
| delta-sync | `SyncCoordinator`, `DeltaLog`, `DeltaEncoder`, `DeltaDecoder`, `DeltaBranch` |
| migration | `MigrationEngine`, `MigrationPlan`, `DualActiveWindow` |
| files | `MeshFileTransfer`, `ChunkStore`, `FileDescriptor`, `TransferOffer` |
| cidv1 | `computeCidV1`, `buildUnixfsFile`, `buildUnixfsDirectory`, `verifyBlock`, `parseCid`, `cidV1FromSha256Hex`, `sha256HexFromCid` |
| collab | `CollabSession`, `YjsAdapter`, `AwarenessState` |
| collab-bridge | `CollabBridge`, `CollabManager` |
| memory-sync | `AgentMemorySync`, `MemoryEntry`, `ConflictEntry` |

### IPFS CIDv1 / UnixFS addressing (opt-in)

`ChunkStore.computeCid(data)` still returns a SHA-256 hex digest by default.
For real IPFS addresses (CIDv1, sha2-256, base32, raw leaves, dag-pb/UnixFS):

```js
await ChunkStore.computeCid(bytes, { format: 'cidv1' }); // raw-leaf CIDv1
const { cid, blocks, files } = await buildUnixfsDirectory({ 'index.html': bytes });
await verifyBlock(someCid, blockBytes); // accepts SHA-256 hex or CIDv1
```

Output matches `ipfs add -r --cid-version=1 --raw-leaves` (256 KiB fixed
chunks, balanced layout, 174 links max). Directories needing HAMT sharding
(serialized node over 256 KiB) are rejected.

## TypeScript

No bundled declarations: the package has no `types` entry, so TypeScript reports the module as untyped (implicit `any`) unless you declare it yourself.

## Provenance

Extracted from an earlier monorepo, where it was published to npm unscoped as `browsermesh-sync@0.1.0` (2026-07-17). This is its first release as part of the `@johnhenry/browsermesh` monorepo; the version restarts at `0.0.0` per family convention.

## License

MIT

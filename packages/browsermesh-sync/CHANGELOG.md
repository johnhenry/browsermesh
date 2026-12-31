# Changelog

## 0.7.0

### Minor Changes

- 643f18a: `MeshFileTransfer` cuts files into chunks of 128 KiB by default, not 256 KiB. A chunk of 256 KiB in base64 is larger than one message over WebRTC can be. The chunk ids of an offer differ from those of earlier releases for the same file; an offer carries its own list, so transfers between releases work. Pass `chunkSize: 256 * 1024` to keep the old size. (#565)

## 0.6.0

### Minor Changes

- 8296bad: `CloudStorage`: a change to a bucket with many objects takes about half the computing time, and less memory.

  Each change read the stored list of objects before it wrote it, so that two tabs do not lose each other's entries. Now it is read only if another tab has written since. That needs `IndexedDBSyncStorage` with the new method `loadOne(id)`; with another storage, or an earlier `browsermesh-sync`, it is read each time as before. The README says for how many objects a bucket is meant.

## 0.5.1

### Patch Changes

- 4556b24: A time in milliseconds that is longer than a timer can wait (2147483647 ms, about 24.8 days) no longer takes effect at once.

  Timeouts, grace times, idle limits, retry delays and intervals such as `stop({ graceMs })`, `requestTimeoutMs`, `connectTimeoutMs` and `idleMs` were given to `setTimeout()` as they are, and a timer that is too long fires after 1 ms. They now wait as long as a timer can. Options that take `Infinity` work with it where they fired at once before; options that refuse it still do.

## 0.5.0

### Minor Changes

- 4dcfca9: **Breaking:** the deprecated `clawser_debug` localStorage key no longer turns on the debug log of caught errors. Set `browsermesh_debug` to `'true'` instead.

## 0.4.3

### Patch Changes

- 31e4c2c: Documentation: each README links the generated API index for its package, which lists every export with its kind, signature and source file. The `browsermesh-netway` module comment now imports from the scoped package name.
- 7c9490e: Documentation and metadata. Each README now follows one order (what it is, Install, Quick start, guides, API, TypeScript, Provenance, License) and has a quick start that runs as written. `kernel` and `netway` now declare their existing `index.d.ts` through `types` and an exports `types` condition, so TypeScript finds the declarations. `core`, `discovery`, `embed`, `sync` and `transport` gain `keywords`.
- 04b3582: Documentation: every link in a package README is now an absolute GitHub URL, so the links to the guides, design pages, examples and other packages work on the npm page (a repository-relative link is dead there). `browsermesh-egress` documents `--connect-by-resolved-address` and `--keep-alive-ms` in its command line section, and `browsermesh-realm`'s README title no longer repeats the scope.

## 0.4.2

### Patch Changes

- c7808c1: Importing the package no longer prints Node's "ExperimentalWarning: localStorage is not available because --localstorage-file was not provided" on stderr. The debug-flag reader now inspects the `localStorage` property descriptor first and only calls Node's getter when `--localstorage-file` is set (or in a browser); data-property polyfills are still honoured.

## 0.4.1

### Patch Changes

- 15d5f74: File headers, comments, log tags, READMEs and examples no longer carry the name of the private monorepo this code was extracted from. No behaviour change, with these naming additions: `BrowsermeshEmbed` is the primary export of `@johnhenry/browsermesh-embed` and `ClawserEmbed` stays as a deprecated alias; the debug switch is now the `browsermesh_debug` localStorage key and the `[browsermesh:silent-catch]` console prefix, and the old `clawser_debug` key still works as a deprecated alias.

## 0.4.0

### Minor Changes

- 4786ed0: `MeshFileTransfer.subscribeProgress(fn)` adds a multi-listener progress subscription (returns an unsubscribe function) for both sending and receiving. Events carry `{ transferId, direction, bytesDone, bytesTotal, percentComplete, transferRate, state }` and also fire on completion and cancellation. The single-slot `onProgress` keeps working unchanged. Events are not throttled.

## 0.3.0

### Minor Changes

- 60856e8: Add opt-in IPFS CIDv1 / UnixFS addressing (#249): `ChunkStore.computeCid(data, { format: 'cidv1' })`, `computeCidV1`, `buildUnixfsFile`, `buildUnixfsDirectory` (root CID plus per-block CIDs), `verifyBlock` (SHA-256 hex or CIDv1), and hex/CID conversion helpers. Root CIDs match `ipfs add -r --cid-version=1 --raw-leaves`. The default SHA-256-hex `computeCid()` is unchanged. Zero new dependencies.

## 0.2.1

### Patch Changes

- Peer range on `@johnhenry/browsermesh-primitives` is now `>=0.2.0 <1.0.0`, so it no longer admits primitives 0.1.x, whose `PodIdentity.verify` takes `(publicKey, data, signature)`.

## 0.2.0

### Minor Changes

- Add `IndexedDBChunkStore`, a durable, IndexedDB-backed counterpart to the existing in-memory `ChunkStore` — same content-addressed `save`/`get`/`has`/`verify`/`remove`/`computeCid` interface (`computeCid` delegates to `ChunkStore.computeCid` directly, so CIDs are byte-identical between the two), drop-in compatible per a shared contract-test suite run against both. Backs `@johnhenry/browsermesh-apps`'s new mesh-native `CloudStorage` service.

### Patch Changes

- Fixed a real unbounded broadcast loop in `MeshSyncEngine`: `merge()` notified subscribers even on a causally-dominated no-op merge, so two peers with mutual `watch()` (both authoring entries) could spiral into an endless `broadcast → merge → notify → broadcast` cycle that starved the event loop completely — no timeout, no recovery. Fixed by checking `VectorClock.compare()` before notifying (not before merging), skipping notification only when the local document already causally dominates the incoming payload. Mutual, persistent `watch()` between two writers is now safe.

## 0.1.0

### Minor Changes

- `MeshSyncEngine` only shipped `InMemorySyncStorage`, so CRDT/workspace state was lost on reload unless a caller wrote their own durable adapter.

  Add `IndexedDBSyncStorage`, a drop-in save/load/clear adapter modeled on `browsermesh-core`'s `IndexedDBIdentityStorage` pattern, self-contained within `browsermesh-sync` (no new cross-package dependency). Configurable `dbName`/`storeName` let multiple sync engines share a page without colliding. Exported from `src/index.mjs` alongside `InMemorySyncStorage`.

## 0.0.1

### Patch Changes

- Peer dependency ranges were all ">=0.0.0", which accepts any version including a future incompatible major. They are now bounded at both ends: at least the version actually required, and below 1.0.0.

  browsermesh-apps declared core, transport and discovery as required peers but never imports any of them at runtime; every reference is a JSDoc type import, and the objects themselves are injected by the caller (discovery and transportNegotiator are optional and guarded at every use; wallet is required but supplied by the consumer, who therefore already has core). Since npm 7 installs peer dependencies automatically, that made installing apps pull in three packages it only needs for types. They are marked optional in peerDependenciesMeta.

## 0.0.0

Extracted from a private monorepo and imported into the `@johnhenry` npm scope as part of the browsermesh monorepo consolidation. Previously published unscoped as `browsermesh-sync@0.1.0` (2026-07-17, manual publish, never CI-automated). Per family convention, the version restarts at 0.0.0 on scope import.

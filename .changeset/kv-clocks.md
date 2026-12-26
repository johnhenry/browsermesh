---
"@johnhenry/browsermesh-apps": patch
---

`MeshKv` with peers whose clocks differ: a `set()` or `delete()` now takes a later time than the entry that it replaces, also when that one came from a peer whose clock is ahead. Before, it had no effect. An entry that is more than ten years ahead of the receiver's clock is not taken over until it is within that limit, and `mesh-kv:write-rejected` tells of it with the reason `timestamp-too-far-ahead`. `CloudStorage` does the same. `mesh-kv:entry-set` and `mesh-kv:entry-deleted` are no longer sent for an entry that did not change anything because a newer one is held.

`MeshKv` and `CloudStorage`: after a peer's `write` was revoked, its entries with a later time than the revocation count as older than all others, so that what the other peers write counts everywhere. The newest entry of another writer comes back, if it is still in memory. `mesh-kv:entry-not-kept` and `cloud-storage:entry-not-kept` tell of an entry that there was no room for. `createGrantLogService()`'s API has `revocationsOf(action)` for this, which `createMeshKvService()` and `createManifestSyncService()` take as `revocations`.

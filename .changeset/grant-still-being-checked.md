---
"@johnhenry/browsermesh-apps": patch
---

`CloudStorage` and `MeshKv`: a write right after a grant is no longer refused because the other peer is still checking the grant. The grant arrived first, but its signatures are checked asynchronously, and in a busy page the write could be looked at before that. A `put()` right after `designateReplica()` or `grant()` then ended as `'local-only'` with "the peer does not accept objects from this one", and a `set()` right after `MeshKv.grant()` did not arrive at all. Now a peer first finishes checking the grants that arrived earlier (or refuses them), then looks at the message.

- It waits only for grants that the sender of the message, the founder or a known admin sent. Grants from anybody else hold up nobody.
- A revocation that arrived before a write now takes effect before it, too.
- The messages of one peer keep their order. At most 64 of them wait; then the oldest is dropped and logged (`manifest-sync:page-dropped`, `chunk-replication:message-dropped`, `mesh-kv:message-dropped`). Entries of the object list are sent again, and each `MeshKv` message has everything that the ones before it had. A dropped chunk makes its `put()` answer `'local-only'`.
- The peer that receives the write needs this release.
- With `createManifestSyncService()`, `createChunkReplicationService()` or `createMeshKvService()` used directly, pass the new option `grantsPending`: the new `pending` of the API of `createGrantLogService()`. Without it, nothing changes.

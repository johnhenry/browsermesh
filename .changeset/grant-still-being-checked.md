---
"@johnhenry/browsermesh-apps": patch
---

A `CloudStorage` `put()` right after `designateReplica()` or `grant()` no longer ends as `'local-only'` with "the peer does not accept objects from this one" because the other peer is still checking the grant. The grant arrived before the object, but its signatures are checked asynchronously, and in a busy page the object could be looked at first, and was refused. Now a peer first finishes checking the grants that have arrived (or refuses them), then looks at what came after them: entries of the object list, data, and requests for data.

- The peer that receives the object needs this release.
- With `createManifestSyncService()` and `createChunkReplicationService()` used directly, pass the new option `grantsPending`: the new `pending` of the API of `createGrantLogService()`. Without it, nothing changes.

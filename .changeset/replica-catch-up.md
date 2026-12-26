---
"@johnhenry/browsermesh-apps": minor
---

`CloudStorage`: new option `replicaCatchUp` (off by default). With `true`, a designated replica is sent later the data of objects that it missed, because it was away, the link broke, or it was designated after they were stored. Before, it got the list of objects and never their data, unless the objects were stored again.

- It is sent when the replica connects, when it is designated, and again after a failure (after 1 s, then 2 s and so on, at most 5 minutes apart).
- The replica is asked first which chunks it has, with the message that `get()` uses already. Only the others are sent, in the same lane and with the same limit as those of `put()`.
- A replica may not take the list right after it connects, for example because its grants are still on the way. The run is then repeated as soon as the replica takes the list.
- `cloud-storage:replicated` tells when the replica has an object.
- `createChunkReplicationService()` has the option `catchUp` and its API `catchUp(pubKey)`; `createManifestSyncService()` emits `manifest-sync:peer-restarted` and `manifest-sync:peer-confirms`.

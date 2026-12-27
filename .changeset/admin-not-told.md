---
"@johnhenry/browsermesh-apps": minor
---

`CloudStorage` and `MeshKv`: an event names an admin that does not take the grants, also one that has never answered.

`cloud-storage:admin-not-told` (`{ bucket, to, neverAnswered }`) and `mesh-kv:admin-not-told` (`{ storeId, to, neverAnswered }`) are new; until now only `onLog` heard of it. `neverAnswered: true` is new too, also in `grant-log:admin-not-told`: nothing has ever come back from that admin. It has not opened the store, or it runs 0.31.0 or earlier, which does not answer, or the link takes no messages. Before, nothing was said in that case.

A log that has no admin any more answers other nodes as one with admins does.

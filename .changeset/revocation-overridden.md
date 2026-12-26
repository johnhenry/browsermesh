---
"@johnhenry/browsermesh-apps": minor
---

`CloudStorage`, `MeshKv` and `GrantLog`: an event tells an admin that a newer grant has overridden its revocation.

If the clocks of two admins differ, `revoke()` can take an earlier time than a grant of the other admin that has not arrived yet. When that grant arrives, the peer has access again, and until now nobody was told. The event is `cloud-storage:revocation-overridden`, `mesh-kv:revocation-overridden` or `grant-log:revocation-overridden`, with the peer, the scopes and who signed the grant; call `revoke()` again if the revocation should hold. `onGrantChange` gets the same as `overridden`.

An admin that revoked and had itself been removed before, without knowing it yet, gets `cloud-storage:revocation-ignored`, `mesh-kv:revocation-ignored` or `grant-log:revocation-ignored` with the peer and the scopes: its revocation does not count (`ignored` in `onGrantChange`).

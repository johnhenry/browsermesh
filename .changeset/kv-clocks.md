---
"@johnhenry/browsermesh-apps": patch
---

`MeshKv` with peers whose clocks differ: a `set()` or `delete()` now takes a later time than the entry that it replaces, also when that one came from a peer whose clock is ahead. Before, it had no effect. An entry that is more than ten years ahead of the receiver's clock is not taken over until it is within that limit, and `mesh-kv:write-rejected` tells of it with the reason `timestamp-too-far-ahead`. `CloudStorage` does the same.

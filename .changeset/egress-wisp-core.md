---
"@johnhenry/browsermesh-egress": minor
---

`createMeshEgress` takes `wispCore`, the shared Wisp core of `@johnhenry/wsh` 0.69.0 or later. `nodeDialer()` returns it, and `@johnhenry/browsermesh-egress/node` exports it for a provider with its own `dial`. With it, a provider's and a grant's Wisp stream rules are read by the shared relay policy parser. No rule or default changes, and the entries a page loads still contain no wsh.

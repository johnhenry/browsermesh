---
"@johnhenry/browsermesh-egress": minor
---

With `wispCore` (which `nodeDialer()` returns), every Wisp stream goes through the guard of the shared Wisp core instead of this package's own. The checks, their order, the caps, the budgets, the refusal codes and the audit records are the same, with these differences:

- A custom `dial` has to say which `address` it reached. A Wisp stream whose dial does not is refused.
- `wisp.classifyAddress` can only narrow: the core judges the dialled address with wsh's classifier in any case.
- When `rulesFor` answers differently for a later session of the same peer, the new caps apply to all of the peer's sessions. Each session keeps the ports and UDP it was opened with.
- The idle cut can come up to a second after `idleTimeout`.
- A destination socket that arrives after `connectTimeoutMs` is closed. It was left open before.

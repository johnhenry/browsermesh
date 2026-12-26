---
"@johnhenry/browsermesh-egress": patch
---

Types: `EgressBackend.resolve()` takes any string as record type, as netway's `Backend` does, so a strict type check without `skipLibCheck` passes. At run time nothing changes: a type other than `'A'` is rejected with `bad-request`.

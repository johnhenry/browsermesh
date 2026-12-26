---
"@johnhenry/browsermesh-apps": patch
"@johnhenry/browsermesh-core": patch
"@johnhenry/browsermesh-discovery": patch
"@johnhenry/browsermesh-egress": patch
"@johnhenry/browsermesh-ingress": patch
"@johnhenry/browsermesh-kernel": patch
"@johnhenry/browsermesh-mcp": patch
"@johnhenry/browsermesh-meshctl": patch
"@johnhenry/browsermesh-netway": patch
"@johnhenry/browsermesh-objects": patch
"@johnhenry/browsermesh-pod": patch
"@johnhenry/browsermesh-primitives": patch
"@johnhenry/browsermesh-realm": patch
"@johnhenry/browsermesh-sync": patch
"@johnhenry/browsermesh-transport": patch
---

A time in milliseconds that is longer than a timer can wait (2147483647 ms, about 24.8 days) no longer takes effect at once.

Timeouts, grace times, idle limits, retry delays and intervals such as `stop({ graceMs })`, `requestTimeoutMs`, `connectTimeoutMs` and `idleMs` were given to `setTimeout()` as they are, and a timer that is too long fires after 1 ms. They now wait as long as a timer can. Options that take `Infinity` work with it where they fired at once before; options that refuse it still do.

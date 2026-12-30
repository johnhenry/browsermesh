---
"@johnhenry/browsermesh-transport": minor
"@johnhenry/browsermesh-priority-mux": patch
---

**Breaking:** `WispTransport` is removed, with the `wisp-client.mjs` module behind it. It was deprecated in 0.14.0. It used its own framing and never spoke the standard Wisp protocol. For the real protocol use [Wisp in `@johnhenry/browsermesh-egress`](https://github.com/johnhenry/browsermesh/blob/main/docs/guide/egress.md#wisp), or `@johnhenry/wsh/wisp`.

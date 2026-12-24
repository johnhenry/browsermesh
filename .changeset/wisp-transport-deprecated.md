---
"@johnhenry/browsermesh-transport": patch
---

`WispTransport` is deprecated. It, and the `wisp-client.mjs` module behind it (`WispClient`, `WispStream`, the frame helpers and constants), use their own framing, not the standard Wisp protocol, and nothing in browsermesh uses them. Nothing changes in this release: the export is still there and behaves as before, now marked `@deprecated` in the source and in the README. It will be removed in a later breaking minor. For the real protocol use `@johnhenry/browsermesh-egress` (Wisp sessions) or `@johnhenry/wsh/wisp`.

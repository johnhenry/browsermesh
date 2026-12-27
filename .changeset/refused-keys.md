---
"@johnhenry/browsermesh-primitives": patch
"@johnhenry/browsermesh-core": patch
"@johnhenry/browsermesh-discovery": patch
---

WebKit on Linux sometimes refuses to make an Ed25519 or X25519 key ([WebKit bug 307095](https://bugs.webkit.org/show_bug.cgi?id=307095)); it is now asked up to five times, and `probeEd25519Support()` and `probeX25519Support()` no longer keep a `false` that comes only from such a refusal.

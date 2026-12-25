---
"@johnhenry/browsermesh-egress": patch
"@johnhenry/browsermesh-ingress": patch
---

`node-datachannel` 0.33.7 or later. Earlier versions occasionally failed a WebRTC handshake with `certificate verify failed`, because it could start before the remote fingerprint was stored.

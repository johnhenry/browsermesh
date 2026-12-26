---
"@johnhenry/browsermesh-transport": patch
---

`WebRTCPeerConnection` and `WebRTCTransport`: a remote ICE candidate over 4096 characters (as JSON) is not held until its description lands. A usual one has a few hundred.

---
"@johnhenry/browsermesh-transport": patch
---

`WebRTCPeerConnection.openChannel()` no longer throws "already open" for a name whose channel the other side has just closed.

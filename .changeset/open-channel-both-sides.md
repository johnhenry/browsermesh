---
"@johnhenry/browsermesh-transport": patch
---

`WebRTCPeerConnection.openChannel()` now also works on the side that answered. Before, the side that made the offer never saw such a channel, nor what was sent on it. The side that made the offer needs this version.

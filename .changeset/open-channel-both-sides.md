---
"@johnhenry/browsermesh-transport": patch
---

`WebRTCPeerConnection.openChannel()` now also works on the side that answered. Before, the side that made the offer never saw such a channel, nor what was sent on it. The fix is on the side that made the offer, so that side has to update: a peer on 0.21.0 or earlier that made the offer still does not see a channel that this version opens, and the sender gets no error.

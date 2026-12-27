---
"@johnhenry/browsermesh-transport": minor
---

`WebRTCPeerConnection.createOffer({ replace: true })` closes the attempt before it if that never opened. Without the option nothing changes: the earlier RTCPeerConnection stays until the peer lets go of it.

Of two fresh offers of one peer that arrive together, the later one is used. They are checked side by side, and the earlier one could take its place when its signature took longer to check; the peer was then left with an answer to an offer it had given up.

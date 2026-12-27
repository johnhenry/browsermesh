---
"@johnhenry/browsermesh-transport": minor
---

`WebRTCPeerConnection.createOffer({ replace: true })` closes the attempt before it if that never opened. Without the option nothing changes: the earlier RTCPeerConnection stays until the peer lets go of it.

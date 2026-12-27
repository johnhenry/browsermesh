---
"@johnhenry/browsermesh-transport": patch
---

`WebRTCPeerConnection.createOffer()` closes the `RTCPeerConnection` of an attempt before it that did not open. It was left open before.

---
"@johnhenry/browsermesh-transport": patch
---

`WebRTCPeerConnection.reconnect()` waits until 200 ms after this side has answered an ICE restart of the peer. In Firefox, a connection that restarted again at once was often ended.

---
"@johnhenry/browsermesh-transport": patch
---

`WebRTCTransport` and `WebRTCPeerConnection`: `close()` now reaches the peer also when a packet is lost. Before, the connection was dropped at once, its close went out one time only, and without it the peer noticed after 20 to 40 s. Now the connection below stays until the peer has let it go, at most 3 s (the whole 3 s when both sides close at the same moment). For the caller nothing changes: the transport is closed at once and takes no more messages. A Node process can take up to 3 s longer to end by itself after a `close()`.

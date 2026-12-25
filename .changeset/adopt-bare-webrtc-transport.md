---
"@johnhenry/browsermesh-apps": patch
---

`PeerNode.adoptIncomingSession()` now works with a `WebRTCTransport` that is passed in directly, for example one from `HandshakeCoordinator`. It listened only through `onMessage()`, `onClose()` and `onError()`, which that class does not have. So the messages did not arrive, and after a close the session stayed active. Now a transport that has `on(event, callback)` instead is heard too. The same holds for `connectToPeer()`.

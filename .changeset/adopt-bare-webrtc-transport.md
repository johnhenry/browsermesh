---
"@johnhenry/browsermesh-apps": patch
---

`PeerNode.adoptIncomingSession()` now works with a `WebRTCTransport` that is passed in directly, for example one from `HandshakeCoordinator`. It listened only through `onMessage()`, `onClose()` and `onError()`, which that class does not have. So the messages did not arrive, and after a close the session stayed active. Now a transport that has `on(event, callback)` instead is heard too. The same holds for `connectToPeer()`.

**Who the peer is.** To get a peer that has proven its key, use `createMeshNode()`: the proof is made in its WebRTC negotiator, not in `PeerNode`. A transport from `HandshakeCoordinator` has only the id that the signalling server gives for the peer. Its messages, which were dropped until now, are delivered under that id. If you pass such a transport in, make sure that you trust the server to check ids, or check the peer yourself first.

A session that has ended gets no more messages or errors from its transport. Its close is still announced, once. Before, a late message was still delivered after a close, `disconnectPeer()` or `removePeer()`, and a transport that was adopted again delivered each message twice.

---
"@johnhenry/browsermesh-core": patch
"@johnhenry/browsermesh-transport": patch
---

`HandshakeCoordinator.connectToPeer()` tries once more when a new connection closes by itself right after the answer. This happens rarely with `node-datachannel`. Before, the dial failed, or waited until its timeout. The new attempt uses the time that is left of the dial. `WebRTCTransport` marks such an error with `code: 'WEBRTC_CLOSED_EARLY'`. Both packages are needed for it. With an older release on the other side, such a dial can fail at its timeout instead of at once.

`onIncomingConnection()` can be called twice for one peer in this case. Count connections at the `connected` event.

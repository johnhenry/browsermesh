---
"@johnhenry/browsermesh-core": patch
"@johnhenry/browsermesh-transport": patch
---

`HandshakeCoordinator.connectToPeer()` tries once more when a new connection closes by itself right after the answer. This happens rarely with `node-datachannel`. Before, the dial failed, or waited until its timeout. The new attempt uses the time that is left of the dial. `WebRTCTransport` marks such an error with `code: 'WEBRTC_CLOSED_EARLY'`. Both packages are needed for it.

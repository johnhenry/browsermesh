---
"@johnhenry/browsermesh-core": minor
---

`HandshakeCoordinator` makes a new connection after a WebRTC connection has closed. Before, the next `connectToPeer()` returned the closed transport, because `WebRTCTransport` has `on('close')` and no `onClose()`.

A lost answer no longer blocks a pair. The answering side gives up after 35 s, or answers a new offer from the same peer in place of the old one, on one connection at a time. Before, it waited without end and every later dial timed out.

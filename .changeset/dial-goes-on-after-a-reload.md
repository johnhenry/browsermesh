---
"@johnhenry/browsermesh-core": patch
---

`HandshakeCoordinator`: a dial goes on when the page of the other side is reloaded during the handshake, or comes only after the dial has begun. When the signalling server says that the peer has registered again, the side that offers makes a fresh offer, and the side that waits for an offer asks for one again. Until now such a dial ended at its timeout, or needed 5 s more. `SignalingClient` has `onPeerAbsent()` and `onPeerRegistered()` for this; a signalling client without them works as before.

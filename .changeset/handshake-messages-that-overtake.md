---
"@johnhenry/browsermesh-core": patch
"@johnhenry/browsermesh-transport": patch
---

`HandshakeCoordinator`: a side that closes a connection and dials again at once connects. Before, its message could arrive before the close, was ignored, and the dial timed out after 30 s.

An offer that comes while another offer of the same peer is being answered no longer ends that handshake at once. Offers without a usable SDP are refused, offers that were already replaced are ignored, and a peer gets at most one new connection per second, for its newest offer. An offer that the signalling server does not vouch for does not replace one that it vouches for.

`WebRTCTransport.connect()` rejects at once when a second, different answer comes before the data channel is open. Before, it waited until the connection failed, about 40 s.

---
"@johnhenry/browsermesh-core": patch
"@johnhenry/browsermesh-transport": patch
---

`HandshakeCoordinator`: a side that closes a connection and dials again at once connects. Before, its message could arrive before the close, was ignored, and the dial timed out after 30 s. The other side now remembers the message and announces it as `incoming` when it learns that the peer closed, so an offer can be announced twice. After a close of its own it drops what it remembered.

An offer that comes while another offer of the same peer is being answered no longer ends that handshake at once: the handshake gets 400 ms. When its ICE is connected by then, it gets one second, or on a slow network six times as long as ICE took, up to 3 s. So a peer whose page reloads during a handshake can wait that much longer for its new connection: up to one second on a fast network, up to 3 s on a slow one. When the signalling server vouched for the sender of the first offer and not of the new one, the wait is up to 3 s. Offers without a usable SDP are refused, offers that were already replaced are ignored, and a peer gets at most four new connections per second, for its newest offer. With a signalling server that neither stamps nor checks who sends (`sourceVerified` is missing), somebody who sends offers under a peer's id from before a dial can keep that dial from connecting: with an offer about every 400 ms or faster on a fast network, and with fewer on a slow one.

`WebRTCTransport.connect()` rejects 2 s after a second, different answer if the data channel has not opened by then. Before, it waited until the connection failed, about 40 s. A `close` callback of `WebRTCTransport` gets `{ local }`: true when `close()` was called on this side. `getStats().iceState` is the state at the time of the call, and `getStats().iceConnectedMs` is how long ICE took on the side that answered.

---
"@johnhenry/browsermesh-core": patch
"@johnhenry/browsermesh-transport": patch
---

`HandshakeCoordinator`: a side that closes a connection and dials again at once connects. Before, its message could arrive before the close, was ignored, and the dial timed out after 30 s. The other side now remembers the message and announces it as `incoming` when it learns that the peer closed, so an offer can be announced twice. After a close of its own it drops what it remembered.

An offer that comes while another offer of the same peer is being answered no longer ends that handshake at once: the handshake gets 250 ms, or one second when its ICE is connected by then. So a peer whose page reloads during a handshake can wait up to one second longer for its new connection. When the signalling server vouched for the sender of the first offer and not of the new one, the wait is up to 3 s. Offers without a usable SDP are refused, offers that were already replaced are ignored, and a peer gets at most four new connections per second, for its newest offer. With a signalling server that neither stamps nor checks who sends (`sourceVerified` is missing), somebody who sends offers under a peer's id at least every 100 ms from before a dial can keep that dial from connecting.

`WebRTCTransport.connect()` rejects 2 s after a second, different answer if the data channel has not opened by then. Before, it waited until the connection failed, about 40 s. A `close` callback of `WebRTCTransport` gets `{ local }`: true when `close()` was called on this side. `getStats().iceState` is the state at the time of the call.

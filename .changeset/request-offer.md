---
"@johnhenry/browsermesh-core": patch
---

`HandshakeCoordinator.connectToPeer()` reaches a pod that is online and only listening whichever way the two ids sort (#507). Only the lower id of a pair may send an offer, so a call from the higher id used to wait for an offer nobody had a reason to send, and timed out. It now asks for one.

- The request arrives at the listening pod as an ordinary `incoming` event whose `offer` is `{ type: 'request-offer' }`; passing it to `acceptConnection()` sends the offer. A listener that reads `offer.sdp` must allow for its absence. A pod that does not accept sends nothing.
- The tie-break is unchanged, and a request for a pair that is already negotiating or connected is ignored, so two pods that dial at once still end with one connection.
- On the wire it is `{ type: 'signal', signal: 'request-offer' }`, which existing signalling servers forward. A pod on an older release ignores it and the call times out, as before.
- New on `SignalingClient`: `requestOffer(podId)` and `onRequestOffer(cb)`.
- A rejected promise returned by a coordinator listener (such as `acceptConnection()` failing) is logged instead of becoming an unhandled rejection.

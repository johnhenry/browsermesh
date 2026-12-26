---
"@johnhenry/browsermesh-core": patch
"@johnhenry/browsermesh-transport": patch
---

A dial connects when the connection of the side that answers closes by itself before its answer is sent, whichever side dials.

The side that offered waited for that answer until the dial timed out. Now the other side tells it which offer failed (`SignalingClient.sendOfferFailed()` and `onOfferFailed()`), and it offers once more at once. `offeredIceUfrag` of a `WebRTCTransport` names the offer that it sent.

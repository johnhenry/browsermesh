---
"@johnhenry/browsermesh-core": patch
"@johnhenry/browsermesh-transport": patch
---

A dial connects when the connection of the side that answers closes by itself before its answer is sent, also when that side did not dial.

It now asks the dialling side for another offer, and that side offers again after 3 s. Before, the dial waited for the answer until its timeout. The error of `WebRTCTransport.handleOffer()` with `code: 'WEBRTC_CLOSED_EARLY'` says in `answerSent` whether the answer was sent.

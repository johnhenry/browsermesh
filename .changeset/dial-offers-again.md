---
"@johnhenry/browsermesh-core": patch
"@johnhenry/browsermesh-transport": patch
---

`HandshakeCoordinator.connectToPeer()` connects when the first answer it gets belongs to an earlier offer, for example because the page was reloaded while that answer was on its way. Before, the dial failed 2 s after the right answer had come, and only the next one connected. Now the same dial sends a new offer then, as long as its `timeout` has not passed; from the second time on after a random pause of up to 3 s, so that two tabs with the same id do not keep offering in step. For this, `WebRTCTransport.connect()` rejects with `error.code` `'WEBRTC_TWO_ANSWERS'` in that case. The messages are unchanged. The repair needs this release on both sides.

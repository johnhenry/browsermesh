---
"@johnhenry/browsermesh-core": patch
"@johnhenry/browsermesh-transport": patch
---

`HandshakeCoordinator.connectToPeer()` connects when the first answer it gets belongs to an earlier offer, for example because the page was reloaded while that answer was on its way. Before, the dial failed 2 s after the right answer had come, and only the next one connected. Now the same dial sends a new offer then, as long as its `timeout` has not passed. For this, `WebRTCTransport.connect()` rejects with `error.code` `'WEBRTC_TWO_ANSWERS'` in that case. Nothing changes in the messages between peers, so it works with older releases on the other side.

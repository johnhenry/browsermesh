---
'@johnhenry/browsermesh-apps': patch
---

WebRTC: when the WebRTC stack closes a connection by itself before it opened, as node-datachannel does now and then when the answer is applied, `connectToPeer()` makes one more attempt and no longer rejects at once. A connection that was closed on purpose, or because the peer did not prove its identity, is not tried again. (#730)

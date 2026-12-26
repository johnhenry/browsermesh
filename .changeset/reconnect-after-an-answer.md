---
"@johnhenry/browsermesh-transport": patch
---

`WebRTCPeerConnection.reconnect()` in Node works on the side that answered the connection, and always settles.

`createOffer()` of `node-datachannel` never settles on that side, so `reconnect()` stayed open for good, and every later one there declined. Now the offer is made. When the peer's offer comes while the own one is made, `reconnect()` resolves with `null` at once. Nothing changes in browsers.

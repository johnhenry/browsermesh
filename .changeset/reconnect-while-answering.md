---
"@johnhenry/browsermesh-transport": patch
---

`WebRTCPeerConnection.reconnect()` returns `null` while an offer of the peer is being answered, as documented. Before, it could reject with the browser's `InvalidStateError` in that moment.

---
"@johnhenry/browsermesh-core": minor
---

`HandshakeCoordinator`: when the signalling server says that a page has left (`peer-gone`), an offer of the page that follows it is answered at once. Before, it waited until the answer to the page that is gone had had its time, 0.4 to 3 s. Nothing ends because of that word, as a page can lose its signalling and live on. `SignalingClient` has `onPeerGone()` for it. Servers that do not send it work as before.

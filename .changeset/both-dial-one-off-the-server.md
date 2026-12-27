---
'@johnhenry/browsermesh-apps': patch
---

WebRTC: when both sides dial and one of them loses the signalling server just then, or an answer is lost, the pair could end without a connection after 15 s. An offer now says which offer of the peer its maker had answered before (`answered`), so that the peer takes it instead of insisting on its own, and an answer goes out again when the peer registers before the connection is open. That needs this version on both sides; with an earlier one on the other side nothing changes. (#703)

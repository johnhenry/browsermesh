---
'@johnhenry/browsermesh-transport': patch
---

WebRTC: when two connected peers both dial each other again at about the same time, the connection before the new one stayed open on both sides, and nothing closed it. `createOffer()` still leaves that connection for what the peer sends until it answers; it is closed now when the new one is open, or with the whole connection. At most one is kept. What the peer sends on it until then is delivered (with an `identity` it was dropped, and now it counts if the peer had proven its id there), and when the peer closes it, that no longer counts as an error or the end of the new one. (#701)

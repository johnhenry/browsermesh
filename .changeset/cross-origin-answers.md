---
'@johnhenry/browsermesh-transport': patch
'@johnhenry/browsermesh-pod': patch
---

`CrossOriginBridge` takes an answer only from the window that it asked, at the origin of the peer. Request ids are random. `CrossOriginHandshake.initiate()` takes the acknowledgement only from the window it was sent to. `registerPeer()` refuses the origins `'*'` and `'null'`: they name no one origin, so nobody could be told from the peer. `createInPageDriver()` sends to a pod only while its frame or window is at the origin of `podUrl`.

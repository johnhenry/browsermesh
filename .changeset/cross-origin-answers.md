---
'@johnhenry/browsermesh-transport': minor
'@johnhenry/browsermesh-pod': patch
---

`CrossOriginBridge` takes an answer only from the window that it asked, at the origin of the peer; from a target that is no window, only at the origin of the peer. Request ids are random. `CrossOriginHandshake.initiate()` takes the acknowledgement only from the window it was sent to. `registerPeer()` takes the origin of a URL (`https://a.test/` is `https://a.test`) and refuses what names no one origin: `'*'`, `'null'` (the origin of every sandboxed frame without `allow-same-origin`), and text that is no URL. `createInPageDriver()` sends to a pod only while its frame or window is at the origin of `podUrl`.

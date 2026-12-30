---
'@johnhenry/browsermesh-transport': patch
---

WebRTC: a connection that is open, and on which the proof of the peer's identity is still being checked, is no longer closed when this side makes two more offers just then. The peer counted itself as closed for good. (#701)

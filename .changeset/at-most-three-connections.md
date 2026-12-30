---
"@johnhenry/browsermesh-core": patch
---

`HandshakeCoordinator`: when an application does not close the earlier connections with a peer that comes back again and again (`previous`), at most three stay open: the two oldest and the newest. There was no limit.

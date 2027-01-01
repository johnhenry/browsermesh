---
"@johnhenry/browsermesh-transport": patch
---

`WshPeerLinks`: when two pods dial each other at the same time, `peer-up` is reported once. It could come twice, without a `peer-down` between them. In a rarer case `peer-down` came although the peer was connected. And after `disconnect()`, `peer-down` no longer waits for a dial that is still out.

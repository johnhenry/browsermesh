---
"@johnhenry/browsermesh-transport": patch
---

`WshPeerLinks.disconnect()` reports `peer-down` at once also if the peer has just left and a dial to it is still out.

---
'@johnhenry/browsermesh-transport': patch
---

WebRTC: `reconnect()` works again after signing its offer had failed, and an offer of the peer that cannot be used no longer makes this side forget a restart that is still to go out. In both cases it returned `null` until a new dial. (#740)

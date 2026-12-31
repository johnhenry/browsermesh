---
"@johnhenry/browsermesh-transport": patch
---

When a peer that has dialled again restarts ICE at the moment when its new connection takes the place of the one before, `handleOffer()` answers that restart. Before, it could reject with "Superseded" or "Cannot answer a renegotiation offer", and the restart was lost until the peer tried again.

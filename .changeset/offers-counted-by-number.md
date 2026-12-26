---
"@johnhenry/browsermesh-transport": patch
---

An ICE restart offer that arrives with a wrong `after` or `sent` no longer makes the receiver refuse the right one for good: it counts again after the peer has sent it three times.

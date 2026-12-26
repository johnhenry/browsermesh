---
"@johnhenry/browsermesh-apps": patch
---

`CloudStorage` and `MeshKv`: a grant by one admin reaches the other admins.

`grant()` told only the peer it is for. Another admin did not know of the grant until it was sent the grant log for another reason, and refused that peer's changes and requests until then. Now `grant()` also sends the log to the other admins, in the background: it does not wait for them and does not fail if one is away. Admins send each other the log when they connect, so one that was away hears of what was granted meanwhile. The messages are the ones used so far, and an admin with an earlier release takes them.

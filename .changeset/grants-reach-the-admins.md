---
"@johnhenry/browsermesh-apps": patch
---

`CloudStorage` and `MeshKv`: a grant by one admin reaches the other admins.

`grant()` told only the peer it is for. Another admin did not know of the grant until it was sent the grant log for another reason, and refused that peer's changes and requests until then. Now `grant()` also tells the other admins, in the background: it does not wait for them and does not fail if one is away. Admins compare their logs when they connect, so one that was away hears of what was granted meanwhile.

- An admin sends another one a short digest of its log, and the other fetches only what it lacks. Releases before this one ignore these messages; such an admin is sent the whole log once and then what is new.
- An admin that does not take it is tried six times, with growing waits, and then again when something changes. The new event `grant-log:admin-not-told` (`{ resource, to }`) names it.
- An admin that is removed while a transfer to it is under way or waits is not sent the rest, and nothing that is granted later.

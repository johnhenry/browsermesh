---
"@johnhenry/browsermesh-apps": patch
---

**Security: update every admin of a bucket or store, load its page again, and then call `revoke()` again for every peer that must stay out.** With 0.39.0, a `revoke()` could have no effect, or a revoked peer could get its access back, when the clock of an admin was behind, its page was loaded again, and it revoked again what another admin had granted in the meantime. Two of its records could then have the same time, and others took one for the other. Now the time of each record has a random part, so that two records almost never share it. Peers that are no admins do not need the update for this.

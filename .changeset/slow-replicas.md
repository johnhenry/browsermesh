---
'@johnhenry/browsermesh-apps': patch
---

`CloudStorage`: replicas that never confirm what they get no longer hold up the others while they catch up. Until now all of them shared four places, and each such replica kept one for 30 s at a time; with 8 of them a working replica waited for minutes. A transfer that is not confirmed within 2 s now gives its place to the next, and the replicas whose last transfer failed share one place of their own (#756).

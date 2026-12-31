---
"@johnhenry/browsermesh-apps": patch
---

Large messages: a message that stops halfway is dropped 30 s after its last new piece. Before, a piece that came again kept it longer. The README says that the limit of 8 MiB is for each peer and adds up over all of them, and what an application on an earlier release sees. (#763)

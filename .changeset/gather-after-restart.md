---
"@johnhenry/browsermesh-transport": patch
---

`gatherCandidates()` right after an ICE restart, by `reconnect()` or in the answer to one of the peer, waits for the new candidates. It could return those from before the restart, with `complete: true`. After `abandonOffer()` it gives those of the connection that is in use again. (#766)

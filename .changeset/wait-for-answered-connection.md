---
'@johnhenry/browsermesh-apps': patch
---

WebRTC: when both sides dial and one of them loses the signalling server just then, the pair could end without a connection after 15 s. A dial that begins when the peer's offer is answered, and the connection is not open yet, now waits for that connection instead of ending it with an offer of its own. It sends the answer again after 1.5 s, or when the peer registers, and makes its own offer after 5 s (10 s if the two are connected and only the peer's proof is missing). Dials from both sides over a slow link also connect sooner.

What it costs: when the peer is reloaded after the answer and only listens then, the dial connects about 1.5 s later than before. (#703)

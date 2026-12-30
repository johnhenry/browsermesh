---
'@johnhenry/browsermesh-apps': patch
---

WebRTC: when a dial had given way to the offer of the peer, and the connection took longer than 5 s to come up, another `connectToPeer()` for the same peer replaced it, and both calls waited for a new one. That call now asks the peer first whether it still makes the connection: if so it is left alone and the peer is asked again from time to time, and if the peer was loaded again there is a fresh offer at once. Offers say `glare: 3` for that. With an earlier version on the other side nothing changes. (#706)

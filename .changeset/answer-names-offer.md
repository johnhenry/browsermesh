---
"@johnhenry/browsermesh-transport": patch
"@johnhenry/browsermesh-core": patch
---

A page that is reloaded while it dials no longer uses the answer to the offer from before the reload: `WebRTCTransport` puts the `ice-ufrag` of the offer into its answer (`answers`), and `connect()` ignores an answer that names another offer. Before, that dial needed at least 2 s more and a second offer. Peers on an older release work as before. Signalling of your own should pass the whole answer object on, not only `type` and `sdp`.

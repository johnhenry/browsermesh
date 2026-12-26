---
"@johnhenry/browsermesh-transport": patch
"@johnhenry/browsermesh-apps": patch
---

`WebRTCPeerConnection.addIceCandidate()`: a candidate that arrives after the connection has closed is ignored (`false`) instead of throwing.

Code that calls it in a message handler without `try`/`catch` met an uncaught error then. Before the first offer it still throws, as documented; the negotiator of `browsermesh-apps` now logs that as `webrtc-negotiator:ice-add-failed`.

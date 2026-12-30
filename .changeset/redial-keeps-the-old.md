---
'@johnhenry/browsermesh-transport': minor
'@johnhenry/browsermesh-apps': patch
---

WebRTC: when a node that is connected dials the same peer again and that dial gets no answer, it can send on the connection from before again. Until now `sendTo()` threw until another dial had worked. `WebRTCPeerConnection` has a new method for this, `abandonOffer()`: it gives up the offer of `createOffer()` and puts the open connection from before back in use. `sendTo()` prefers a session with a transport to one that a failed dial left without. The fix in `apps` needs this version of `transport`. (#715)

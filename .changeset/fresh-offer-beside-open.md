---
"@johnhenry/browsermesh-transport": minor
"@johnhenry/browsermesh-apps": patch
---

A fresh offer for a WebRTC connection that is open no longer ends that connection at once. It goes on until the new one has proven the identity of the peer or, for a peer that proves nothing, until the open one is dead. New on `WebRTCPeerConnection`: `replacing`, a promise for whether the new connection takes over, and `onReplaced()`. `abandonOffer()` now also goes back to the connection before when the offer was answered but led to no connection. `@johnhenry/browsermesh-apps` reports `peer:transport-restart` only once the new connection is in use. Update both packages together: an earlier `browsermesh-apps` on the new transport can report the restart too early. With an identity, the side that dialled again goes on receiving on the connection before until the other side closes it, for 2 s at most, so that nothing sent in between is lost; such a message can arrive after the first ones on the new connection. Nothing changes in what goes over the wire, and peers on earlier versions connect as before.

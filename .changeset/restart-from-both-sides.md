---
"@johnhenry/browsermesh-transport": patch
---

`WebRTCPeerConnection`: an ICE restart that both sides start at the same moment ends with one of the two offers, not with two answers that fit neither.

In Firefox the connection died of that. Both sides compare the two offers: one is kept, and the other side takes it and answers. `handleOffer()` refuses the peer's offer when the own one is kept; the error has `ignored: true`, and there is nothing to send back. An offer from an earlier release gives way, as that release always takes the offer it gets.

An offer that has no answer is given out again: by `WebRTCMeshManager.onReconnectOffer()` one second after the peer's was ignored (for a single connection: `onResendOffer()`), and by `reconnect()` after five seconds. Until now `reconnect()` declined for good then.

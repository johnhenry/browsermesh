---
"@johnhenry/browsermesh-transport": minor
---

`WebRTCPeerConnection` can make an offer before it is known who will answer, for signalling that picks the peer, such as a tracker: `openOffer: true` instead of `remotePodId`, and then `handleAnswer(answer, { from })`. The peer still has to prove its pod id on the connection. New for signalling that takes only one message each way: `gatherCandidates()` waits for all ICE candidates. Nothing changes for connections that do not use them, except that `handleAnswer()` with a `from` other than `remotePodId` is refused. (#506)

---
"@johnhenry/browsermesh-transport": patch
---

`WebRTCPeerConnection`: an ICE restart offer that the signalling delivers twice, or late, no longer ends the connection in Firefox.

- `handleOffer()` gives the same answer again for the offer it answered last (with `repeated: true`), and refuses an older one: the error has `ignored: true`, and there is nothing to send back. It took both for new offers.
- `handleAnswer()` refuses an answer to an earlier offer in the same way. Answers say in `answers` which offer they are for.
- Offers say in `after` which description of the other side they were made after, and in `sent` how often they were sent. So an offer that the peer has given up is recognised, and one that only overtook an answer is not refused for good.
- When both sides restart at once and the signalling takes more than 5 s each way, one of the two offers is still used if `onResendOffer()` is registered. `WebRTCMeshManager` registers it once `onReconnectOffer()` is used. Without it an offer counts as lost after 5 s, as before.
- After an offer that cannot be applied, the answer to the own offer is still accepted.

The signalling has to pass on every field of an offer and an answer; the README says what they are for.

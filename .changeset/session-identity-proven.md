---
"@johnhenry/browsermesh-apps": minor
"@johnhenry/browsermesh-transport": minor
---

A `PeerNode` session says whether the peer has proven its identity, and a transport that cannot carry a session leaves none.

- `getSession()`, `listSessions()`, `sessionsFor()` and the third argument of `onIncomingData()` callbacks have `identityProven`. It is `true` for a wsh link and for a WebRTC connection whose peer has signed for it, else `false`. It only informs. It needs this release of the transport package too; with an older one it is `false`.
- `WebRTCTransportAdapter` and `WshLink` have `provenPodId`, and `adoptIncomingSession()` takes `identityProven` from a caller that has checked the peer itself.
- `adoptIncomingSession()` and `connectToPeer()` give an error for a transport that is closed already. Before, its session stayed active for good.
- When a transport throws while the node starts to listen to it, no session stays, and the peer is not left as connected.

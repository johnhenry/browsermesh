---
"@johnhenry/browsermesh-apps": minor
---

`PeerNode.sendTo()` sends messages that are larger than one message of the link (262,144 bytes over WebRTC, 1 MiB over wsh) in pieces, up to 4 MiB. The other node puts them together, so every service gets the message as before: answers of `mesh-rpc`, files, results of `compute`. It works when both peers have this release. A peer with an earlier one is sent no pieces, and the sender gets the error of the link as before, the first time after 5 s. The promise of a large `sendTo()` resolves when the peer has all of it. Small messages that are sent meanwhile arrive before it; `BrowserMeshWebSocket` keeps the order. See "Large messages" in the README. (#565)

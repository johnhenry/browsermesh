---
"@johnhenry/browsermesh-pod": minor
---

`WebSocketTransport` has `refusal`: why the server does not let this pod in on the primary connection (`code: 'REGISTRATION_REFUSED'`, `cause`), else `null`. `refusal.final` is true when the transport has stopped trying. `onPeerRegistered(fn)` tells each time the signalling server says that a pod has registered, also one that is known already, `onPeerAbsent(fn)` each time the server says that one is not there (it left, or a message for it could not be delivered), and `send()` to one peer returns `false` when the message did not leave.

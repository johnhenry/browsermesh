---
"@johnhenry/browsermesh-pod": minor
---

`WebSocketTransport` has `refusal`: why the server does not let this pod in on the primary connection (`code: 'REGISTRATION_REFUSED'`, `cause`), else `null`. `refusal.final` is true when the transport has stopped trying.

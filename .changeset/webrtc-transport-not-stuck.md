---
"@johnhenry/browsermesh-transport": minor
---

`WebRTCTransport` no longer gets stuck. When a step of the handshake fails (the signaler throws, the answer cannot be used or does not come), the promise rejects with that error, the connection is closed, `close` fires, and `connect()` works again.

`handleOffer()` on a transport that is already connecting or connected now rejects and leaves the connection alone. Before, it put an open transport back to `connecting` and never settled. After a close, it makes a new connection.

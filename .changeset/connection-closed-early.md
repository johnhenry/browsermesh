---
"@johnhenry/browsermesh-apps": minor
---

`connectToPeer()` of a `createMeshNode()` node rejects when the connection was closed before it was open.

Another node can close a WebRTC connection right after it is made, for example because its link admission is full. When that came before the check of its identity had ended, `connectToPeer()` resolved with a session without a transport. Nothing ended that session, so `hasActiveSession()` stayed `true`. Now `connectToPeer()` rejects with `code: 'CONNECTION_CLOSED_EARLY'` and leaves no session; `error.bindingFailure` says why if a side did not prove its identity.

- Any other failed negotiation still resolves with a session whose `transport` is `null`. When a connection to that peer opens later, its session replaces that one.
- A connection that closes while `connectToPeer()` goes on is noticed too, at once instead of after the timeout.
- `createWebRTCTransportFactory()` has the option `onClosedEarly`, and `PeerNode` the method `reportClosedEarly()`, for a node that you put together yourself.

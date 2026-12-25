---
"@johnhenry/browsermesh-transport": minor
---

`WebRTCTransport`: `connect()` and `handleOffer()` reject when the connection fails or is closed before the data channel opens. Before, they never settled, although the transport's state was already `closed`. A handshake no longer loses an answer that arrives before `sendOffer()` returns, a data channel that arrives before `sendAnswer()` returns, or candidates that arrive before the remote description (up to 256 are held). `open` fires once per connection.

`close` is fired after the old connection is gone, so its handler can call `connect()` again.

If you call `connect()` or `handleOffer()` without awaiting it, handle its rejection: an unhandled one ends a Node process.

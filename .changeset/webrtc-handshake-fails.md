---
"@johnhenry/browsermesh-transport": patch
---

`WebRTCTransport`: `connect()` and `handleOffer()` reject when the connection fails or is closed before the data channel opens. Before, they never settled, although the transport's state was already `closed`. A handshake no longer loses an answer that arrives before `sendOffer()` returns, a data channel that arrives before `sendAnswer()` returns, or candidates that arrive before the remote description (up to 64 are held). `open` fires once per connection.

If you call `handleOffer()` without awaiting it, handle its rejection.

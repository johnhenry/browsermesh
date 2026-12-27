---
"@johnhenry/browsermesh-pod": patch
---

`WebSocketTransport` keeps the messages that arrive before the first `onMessage()` handler, and hands them to it in order. It is reachable as soon as it has registered, but dropped them until now, so a peer that dialled while the node was still being made lost its offer, and the dial ended after 15 s. It keeps up to 128 messages and 256 KiB (32 messages and 64 KiB from one source), for 30 s; what does not fit is dropped and logged.

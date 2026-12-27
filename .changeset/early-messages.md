---
"@johnhenry/browsermesh-pod": patch
"@johnhenry/browsermesh-apps": patch
---

A peer that dials while a node is still being made gets its connection. `WebSocketTransport` is reachable as soon as it has registered, but dropped every message until something had called `onMessage()`, so the offer was lost and the dial ended after 15 s. It now keeps them for the first handler: up to 128 messages and 256 KiB (32 messages and 64 KiB from one source), for 30 s; what does not fit is dropped and logged. `MeshSignalingChannel` takes over its transport with its first listener and no longer when it is made, so that the messages reach the WebRTC negotiator.

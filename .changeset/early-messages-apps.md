---
"@johnhenry/browsermesh-apps": minor
---

A peer that dials while a node is still being made gets its connection, with a transport that keeps early messages (`WebSocketTransport` of `browsermesh-pod` does from this release on). `MeshSignalingChannel` takes over its transport with its first listener and no longer when it is made, so that the messages reach the WebRTC negotiator.

New in `shareTransport()`: with the option `hold: true` it does not take over the raw transport with the first listener, but when `release()` is called on what it returns, so that all listeners are there for the messages that were kept. `createMeshNode({ enableDht: true })` uses it.

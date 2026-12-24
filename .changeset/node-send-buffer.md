---
"@johnhenry/browsermesh-apps": minor
---

`createMeshNode()` and `createLeanMeshNode()` take `webrtcSendBuffer: { highWaterMark, lowWaterMark?, maxQueuedBytes? }` (bytes), off by default. It is passed to the node's `WebRTCMeshManager` as `sendBuffer`, so every WebRTC connection of the node holds outgoing frames while a data channel's `bufferedAmount` is above `highWaterMark` and resumes, in order, on `bufferedamountlow`. Without the option nothing changes. It needs a `@johnhenry/browsermesh-transport` that has the `sendBuffer` option (the release after 0.13.4); an older transport ignores it.

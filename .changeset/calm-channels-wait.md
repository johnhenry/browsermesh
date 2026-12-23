---
"@johnhenry/browsermesh-transport": minor
---

New `sendBuffer` option on `WebRTCPeerConnection`, `WebRTCMeshManager` and `WebRTCTransport`, off by default: `{ highWaterMark, lowWaterMark?, maxQueuedBytes? }` (bytes). With it, `send()` hands a frame to a data channel only while that channel's `bufferedAmount` is at or below `highWaterMark`; later frames are held in order on this side and sent when the channel fires `bufferedamountlow` (`bufferedAmountLowThreshold` is set to `lowWaterMark`, default 0). Each channel (control, bulk, named) has its own queue, `queuedSends` reports `{ frames, bytes }` still held, and `maxQueuedBytes` makes `send()` throw `Send queue full` instead of holding more. Frames still held when a channel closes are lost with it, as frames in the SCTP send buffer are. Without the option nothing changes: every frame goes straight to `RTCDataChannel.send()`.

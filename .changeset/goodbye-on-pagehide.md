---
"@johnhenry/browsermesh-transport": minor
"@johnhenry/browsermesh-apps": minor
---

A page that goes away for good (closed, reloaded, another address) now closes its WebRTC connections, so its peers hear of it at once. Before, a tab closed in Chromium counted as connected for up to about 30 s on the other side. A page that the browser may keep and show again is left alone.

It is on by default. `closeOnPageHide: false` (`WebRTCTransport`, `WebRTCPeerConnection`, `WebRTCMeshManager`, `TransportFactory`) or `webrtcCloseOnPageHide: false` (`createMeshNode()`) turns it off. Nothing changes on the wire. A message that a page sends in its own `pagehide` handler may be lost with the connection: send it earlier, for example on `visibilitychange`.

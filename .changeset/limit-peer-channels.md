---
"@johnhenry/browsermesh-transport": minor
---

`WebRTCPeerConnection` limits the named channels that the peer opens: 256 at the same time, and only with names that `openChannel()` allows. A channel beyond that is closed at once; the connection and the other channels go on. The new option `maxPeerChannels`, also of `WebRTCMeshManager`, sets another number.

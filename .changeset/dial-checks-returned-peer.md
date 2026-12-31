---
"@johnhenry/browsermesh-core": minor
---

`HandshakeCoordinator`: a peer whose page vanished while it was connected, and is back, gets a new connection at once. Before, `connectToPeer()` returned the dead connection, and offers of the new page were not answered until WebRTC noticed, which takes about 30 s. The signalling server has to announce peers for this, as `browsermesh-servers` does by default.

- `connectToPeer()` can now return a different connection than before. The earlier one is not closed; the result and the `connected` event have it as `previous`.
- Check who the peer is again on a new connection. What was found out over the earlier one does not hold for it: on a signalling server in open mode, a pod id belongs to whoever registers it while it is free.
- If the peer only lost its signalling, one dial takes 3 s and returns the connection that is there. When somebody answers and no connection opens, it takes 10 s.

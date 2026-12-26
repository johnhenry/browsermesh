---
"@johnhenry/browsermesh-apps": patch
---

`CloudStorage`: `get()` does not wait long for a peer that says it has a chunk and does not send it, while another one is ready. After 3 s the next one is asked too, and the first that delivers counts. A holder with known access is asked at once when only peers without it are being asked. The rest of the object then comes from the peer that delivered, so the wait is not paid again for each chunk.

When the store is closed, a `get()` that waits for a chunk ends with an error that says so. `fetchChunk()` of `createChunkReplicationService()` fails at once after that.

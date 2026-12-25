---
"@johnhenry/browsermesh-apps": patch
---

`CloudStorage`: `get()` on a replica now works while the object is still being sent to it over a slow link. Before, at about 0.5 MB/s, it failed with "no connected peer has chunk" or "timed out after 3000ms", because its question waited behind the data.

- A chunk that arrives by the push counts as well. It is checked against its hash, as before.
- The time limits of `createChunkReplicationService()` (`haveQueryTimeoutMs`, `fetchTimeoutMs`) count from the last data of a peer that has access to the bucket, up to 32 times for each peer. Data of a peer without access changes nothing.
- One chunk takes at most 30 s in all (new option `fetchTotalMs`).
- When a peer says that it has the chunk and then does not deliver it, the other peers that said so are tried as well, also when they answered a little later.
- A peer that sends nothing is given up after the same time as before.

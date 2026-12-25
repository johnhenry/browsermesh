---
"@johnhenry/browsermesh-apps": patch
---

`CloudStorage`: `get()` on a replica now works while the object is still being sent to it over a slow link. Before, at about 0.5 MB/s, it failed with "no connected peer has chunk" or "timed out after 3000ms", because its question waited behind the data.

- A chunk that arrives by the push counts as well. It is checked against its hash, as before.
- The time limits of `createChunkReplicationService()` (`haveQueryTimeoutMs`, `fetchTimeoutMs`) count from the last data that the peer sent. After 32 messages with other data they no longer start anew, so a peer cannot hold a `get()` for good.
- A peer that sends nothing is given up after the same time as before.

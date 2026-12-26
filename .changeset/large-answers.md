---
"@johnhenry/browsermesh-apps": patch
---

Values larger than one message between two peers (262,144 bytes over WebRTC):

- `MeshKv` sends a large store in pages. Before, once a store was over the limit, other peers got no change any more, and only `onLog` said so. Peers with an earlier release read the pages. While the pages are on their way to a peer, further changes go out together after them. One value that is over the limit by itself is still not sent, but does not keep the others back.
- An answer that cannot be sent is now an error for the peer that asked, which had to wait for its timeout before. This applies to `createMeshRpcService()` (status 500), `createFileShareService()`, `createTerminalService()`, `createComputeService()`, `createAgentSwarmService()` and `requestSubmitTask()` of `createSwarmService()`. The request has been carried out all the same.
- `createSwarmService()` has a new event `swarm:task-assign-failed` `{ podId, taskId, error }`, for a task that could not be sent to its assignee.

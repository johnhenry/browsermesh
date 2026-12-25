---
'@johnhenry/browsermesh-apps': patch
'@johnhenry/browsermesh-pod': patch
---

A request to another peer now ends with an error when the answer cannot be read. Data that is not base64 (in a page), or an error that is not a text, stopped the timer of the request and then threw, so the caller waited forever. This concerns `CloudStorage` (`get()`), torrents, compute, verification, agent swarm, swarm, orchestrator, escrow, files, terminal, agents, relay, `AppRPC` and pod hosts. `AppRPC.call()` still has no timeout: it waits if no answer comes at all.

- `CloudStorage.get()` asks the next peer that has a chunk if the first one does not deliver it. Before, one peer that said first that it had the chunk could make `get()` fail. A `get()` also ends when the store is closed.
- A relayed connection is closed when a data frame is not base64. In Node those bytes were left out without a sign.
- `createWorkerThreadsRuntime()` and `createPermissionProcessRuntime()`: a hosted module that reported an error or a log line that is not a text ended the host process. Only the first 65,536 characters of a log line are kept. If the answer of a pod cannot be sent (a BigInt, a cycle, too much for the link), the pod host answers with an error at once; before, it said nothing. The same for binary data that would need more memory as JSON than the host has, which ended the host process: send it as base64 text. (A module can still end the host with a signal: only run modules you trust there, as before.)

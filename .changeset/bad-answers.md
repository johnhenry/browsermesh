---
'@johnhenry/browsermesh-apps': patch
'@johnhenry/browsermesh-pod': patch
---

A request to another peer now always ends, whatever that peer answers. An
answer that could not be read (data that is not base64, in a page, or an error
that is not a text) stopped the timer of the request and then threw, so the
caller waited forever. It now gets an error. This concerns `CloudStorage`
(`get()`), torrents, compute, verification, agent swarm, swarm, orchestrator,
escrow, files, terminal, agents, relay and pod hosts.

---
"@johnhenry/browsermesh-discovery": patch
---

`SharedWorkerRelayStrategy` now finds peers with its default worker. Each page started the worker from a new `blob:` URL, and a browser shares a `SharedWorker` only between pages that give the same URL and name, so every page had a worker of its own and `query()` never returned anyone. The default worker is now a `data:` URL, the same in every page.

A page with a Content-Security-Policy needs `worker-src data:` for it (it needed `worker-src blob:` before), or a `createWorkerFn` of its own; nothing changes for a strategy that passes `createWorkerFn`. The default worker's name is now `browsermesh-mesh-relay`. No page could meet another one under the earlier name, so there is no transition to make.

---
"@johnhenry/browsermesh-discovery": patch
---

`SharedWorkerRelayStrategy` now finds peers with its default worker. Each page started the worker from a new `blob:` URL, and a browser shares a `SharedWorker` only between pages that give the same URL and name, so every page had a worker of its own and `query()` never returned anyone. The default worker is now a `data:` URL, the same in every page.

- Its name is `browsermesh-mesh-relay` and a random token that the pages of an origin share through `localStorage` (key `browsermesh-mesh-relay`). A page embedded in another site has a storage of its own there, so it does not meet the pages outside; without the token it would in Firefox. No page could meet another one under the earlier name, so there is no transition to make.
- `start()` now rejects if the default worker does not start. A page with a Content-Security-Policy needs `worker-src data:` for it (it needed `worker-src blob:` before), and the page needs a usable `localStorage`; or pass a `createWorkerFn` of your own. Nothing changes for a strategy that passes `createWorkerFn`. `DiscoveryManager.start()` rejects as a whole on a page whose policy blocks the worker: the strategies after this one are not started, and nothing is announced.
- The worker forgets a page that was closed when the `ttl` of its record has passed since it was last announced.

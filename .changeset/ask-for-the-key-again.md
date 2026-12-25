---
"@johnhenry/browsermesh-apps": patch
---

`CloudStorage`: a lost message no longer locks a granted peer out of a bucket.

A peer asked for the bucket key once, when its first grant arrived. If that request or the answer was lost, every later `put()`, `get()` and `grant()` ended in `CLOUD_STORAGE_KEY_UNAVAILABLE`. A call that waits for the key now asks the bucket's admins again, at most twice a second.

New: `requestKey()` on the API of `createKeyDistributionService`.

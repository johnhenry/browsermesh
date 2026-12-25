---
"@johnhenry/browsermesh-apps": patch
---

`CloudStorage`: two ways a granted peer stayed locked out of a bucket are fixed.

- A peer asked for the bucket key once, when its first grant arrived. If that request or the answer was lost, every later `put()`, `get()` and `grant()` ended in `CLOUD_STORAGE_KEY_UNAVAILABLE`. A call that waits for the key now asks the bucket's admins again, twice a second.
- A peer that an earlier release let make a bucket key of its own kept it, and refused the real one. The key sent by the bucket's founder now replaces it, if the founder is confirmed on that peer (pass `founder`) and no object there was encrypted with the old key. A key that was used is kept, as before.

New: `CloudStorageBackend#importKeyRaw(bytes, { replaceUnused: true })`, `requestKey()` on the API of `createKeyDistributionService`, and a second argument `{ signedBy }` to its `setReceivedKey` callback.

---
"@johnhenry/browsermesh-apps": minor
---

`GrantLog`, `CloudStorage`, `MeshKv`: a resource has one founder, and only the founder's bootstrap record makes a first admin. New `founder` option (a pod id) on all three and on `createGrantLogService`: the creator passes its own pod id, a joining peer the one it was given with the bucket or store name. Without it a peer keeps the first founder it learns of. A record received later never replaces the founder, whatever its `at`; before, the bootstrap with the lowest `at` won. `CloudStorage` stores the founder beside the bucket key, so it is kept over restarts, and sends the key only while the founder it follows is the stored one. Peers that share a bucket should upgrade and pass `founder`.

New: `CloudStorage#founder()` and `MeshKv#founder()` (async, for the invite); `GrantLog` option `founderStore` (`{ load, save }`), `GrantLog#ready()` and `#claimFounder(podId)` (also on the `onReady` API); `CloudStorageBackend#loadFounder()`, `#saveFounder(podId, { replace })` and `#holdsKeyWithoutFounder()`. The guard given to `setKeyCreationGuard()` may return a promise.

**Behaviour changes:**

- Two peers that both call `becomeAdmin()` for the same name before they meet each stay the founder of their own; before, both followed the one with the lowest `at`.
- A peer without `founder` that writes to a bucket nobody granted it yet becomes the founder of its own local bucket, and no longer follows a grant for that name made afterwards. With `founder` such a `put()` waits for the key and then throws `CLOUD_STORAGE_KEY_UNAVAILABLE`.
- A bucket key stored by an earlier release has no founder beside it. That peer reads and writes as before but sends the key to nobody until it is given `founder`, or `becomeAdmin()` is called on the peer that created the bucket.
- The stored founder is an identity. A creator that opens its stored bucket with a new one gets an error from `becomeAdmin()` until it passes `founder` with its own pod id.
- `founder` naming another peer than the stored one, while a bucket key is stored, is refused with `code: 'CLOUD_STORAGE_FOUNDER_MISMATCH'` (from `founder()`, `becomeAdmin()` and `grant()`): two buckets of the same name need a `dbName` each.
- `GrantLog#founder()` returns the founder as soon as it is known, also before its bootstrap record has arrived. `bootstrapAdmin()` adds no record when another founder is known, and `toJSON()` leaves out the bootstrap records of anyone but the founder.

The record and wire formats are unchanged. Earlier releases cannot open a bucket's local storage that holds a founder but no key yet.

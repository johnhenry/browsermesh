---
"@johnhenry/browsermesh-apps": minor
---

`CloudStorage`: a peer that was granted a bucket and wrote to it before the bucket key had been delivered no longer makes a second key. `put()`, and `grant()` by a second admin, created a key whenever none was held; the real one was then refused as different, the peer could not read the bucket, and nobody else could read what it wrote. Now only the peer that created the bucket (the first `becomeAdmin()` in the grant log) creates its key. Elsewhere `put()` and `grant()` wait for the key up to `manifestWaitMs` (`put` takes it per call too, as `get` does) and then throw an `Error` with `code: 'CLOUD_STORAGE_KEY_UNAVAILABLE'`, having stored or granted nothing. `close()` ends such a wait with the same error.

**Behaviour change:** those calls used to succeed at once, so a caller that writes right after being granted access should expect the wait and the error. The peer that created the bucket, and a peer that knows of no admin for it (a local-only bucket), are unaffected. A peer that already stored a key of its own still has it; this change does not replace it.

New: `GrantLog#founder()` (also on the `onReady` API of `createGrantLogService`), the identity that created the resource, and `CloudStorageBackend#setKeyCreationGuard(fn)`, which decides whether the backend may create a key when it holds none. Without a guard a backend behaves as before.

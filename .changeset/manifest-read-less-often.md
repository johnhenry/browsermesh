---
"@johnhenry/browsermesh-apps": patch
"@johnhenry/browsermesh-sync": minor
---

`CloudStorage`: a change to a bucket with many objects takes about half the computing time, and less memory.

Each change read the stored list of objects before it wrote it, so that two tabs do not lose each other's entries. Now it is read only if another tab has written since. That needs `IndexedDBSyncStorage` with the new method `loadOne(id)`; with another storage, or an earlier `browsermesh-sync`, it is read each time as before. The README says for how many objects a bucket is meant.

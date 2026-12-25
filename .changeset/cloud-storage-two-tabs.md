---
"@johnhenry/browsermesh-apps": patch
---

Two `CloudStorage` backends on the same `dbName` no longer lose each other's entries. Each one wrote its whole manifest over what the other had stored since. A save now merges in what is stored first, by the manifest's last-write-wins rule, so a deleted key stays deleted. An open backend sees what another one stored after its own next write or a reload, as before.

The bucket key in use is now always the stored one:

- If two backends store their first object, the second uses the key that the first created instead of writing its own over it.
- `importKeyRaw()` refuses a different key that another backend stored at the same moment, unless `overwrite` is given.
- A key that could not be saved is not used, so a `put` no longer answers `stored: true` for an object that nobody can read after a reload.
- If the storage was cleared while a backend is open, its next `put` stores the key again.

This applies where several backends share an IndexedDB, such as Electron windows, or Node with an IndexedDB implementation. In a plain browser page `CloudStorage` does not work yet (#550).

The read and the write are done under a Web Lock. Where there are no Web Locks, two writes at the same moment can still lose one, and two first writes can each make a key, which leaves the objects of one of them unreadable.

Reload every open tab after updating: one that still runs an older version can write its own key over a new one.

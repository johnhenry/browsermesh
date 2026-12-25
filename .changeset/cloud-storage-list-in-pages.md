---
"@johnhenry/browsermesh-apps": patch
---

A `CloudStorage` bucket with about a thousand objects or more now syncs over WebRTC. The list of its objects was one message, and a data channel takes at most 262,144 bytes in one: 700 small objects worked, with 1,200 `grant()` failed with "Message size exceeds limit" and other peers no longer saw new objects. The list now goes out in pages.

- A list that arrives only in part never deletes anything. If the connection breaks between two pages, the rest is sent when it is back, without another `put()`, after at most 30 seconds.
- After a change, a peer is sent only what it has not confirmed. Before, every `put()` and `delete()` sent the whole list. Entries that another peer wrote are no longer sent along; every receiver refused them.
- One object whose key and metadata alone are too large for a message does not hold up the others. New event of `createManifestSyncService()`: `manifest-sync:entry-not-sent`.
- `manifest-sync:entry-merged` now names only the keys that changed.
- Access is checked before every page.
- New option of its API: `syncWith(peer, { missingOnly: true })`. `syncWith()` to a peer that is neither watched nor has `read` access rejects with `code: 'MANIFEST_SYNC_NO_ACCESS'`: call `watch(peer)` first.

`put()` now answers `durability: 'replicated'` only when a replica has confirmed the object's entry in its list as well. Before, the acknowledged data was enough, also when the list never arrived, and the replica could not find the object.

- `'local-only'` comes with a `reason`, a text that says why.
- A replica with 0.31.0 or earlier does not confirm the list. With such a replica the answer is now always `'local-only'`, also if it got everything.
- A replica gets entries of the list only from the peer that designated it, as before. A `put()` on another peer sends it the data and answers `'local-only'`.
- New event `cloud-storage:replicated` `{ bucket, key, to }`: a replica has the object, also when `put()` answered before that.

A peer with 0.31.0 reads the pages. It does not confirm them, so it is sent the whole list after a change, at most once a second if that is more than one page. Its own list still has to fit one message.

---
"@johnhenry/browsermesh-apps": patch
---

`CloudStorage` objects of more than about 196,000 bytes now reach other peers over WebRTC. Before, `put()` answered `durability: 'local-only'` after 2 seconds, although a replica was connected, and `get()` on another peer failed after 3 seconds. The object was stored in pieces of 256 KiB, and one piece, encrypted and encoded, was larger than the 262,144 bytes that one message over a data channel can have. New objects are stored in pieces of 128 KiB. Peers with 0.31.0 can read them, and new releases read objects stored by 0.31.0.

Larger objects that an earlier release stored do not have to be stored again if both peers have this release: `get()` on another peer then receives their pieces in two parts. A peer with an earlier release can read such an object only after it has been stored again with this one.

Also:

- When a piece cannot be sent, `put()` and `get()` no longer wait for a timeout. `get()` says why it failed.
- At most 8 pieces are on the way to a replica at a time, of all `put()` calls together. A large object could overflow the send queue of a wsh link (4 MiB). If `put()` has answered after its 2 seconds, the rest is still sent while the store is open and the link holds.
- `put()` refuses a key, content type and metadata that are over the limit without any data too, with `code: 'CLOUD_STORAGE_TOO_LARGE'`.
- After a `get()` of an object that is too large to read, the next call on the store works. Before, it failed.

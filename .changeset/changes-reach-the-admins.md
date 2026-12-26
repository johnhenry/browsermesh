---
"@johnhenry/browsermesh-apps": patch
---

`CloudStorage`: what a granted peer changes reaches the peer that granted it.

A `put()` or `delete()` was sent only to the peers that the store itself had granted access. A peer that was granted `write` has usually granted nobody anything, so the owner's list never showed its new objects and kept the ones it had deleted. Now it sends its own changes to the bucket's admins that hold `read`, as soon as it has received its grant, also those made while an admin was away. The messages are the ones used so far, and an admin with an earlier release takes them.

An entry of the list that a peer refuses is now tried again while the store is open, at most 30 s apart, as the peer may not know of the grant yet. Until it accepts one, it is asked with one small entry.

Clocks that differ: a `put()` or `delete()` now takes a later time than the entry that it replaces, also when that one came from a peer whose clock is ahead. Before, it returned `stored: true` and had no effect. An entry that is more than ten years ahead of the receiver's clock is not taken over until it is within that limit: it waits in memory, `manifest-sync:write-rejected` tells of it with the reason `timestamp-too-far-ahead`, and it is not sent again and again.

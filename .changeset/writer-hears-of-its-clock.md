---
"@johnhenry/browsermesh-apps": minor
---

`CloudStorage`: when the clock of the peer that stores an object is more than ten years ahead of the clock of a replica, the replica does not list the object yet. `put()` now answers `durability: 'local-only'` then, with a `reason` that names the clock. It said `'replicated'` before. The new event `cloud-storage:entries-early` names the peer and the objects. The replica needs this release too. (#623)

An entry that is only a little over that limit is taken over as soon as it is within it. When one that is far over it waited too, that took up to a minute.

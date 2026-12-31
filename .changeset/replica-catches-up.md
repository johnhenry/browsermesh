---
"@johnhenry/browsermesh-apps": minor
---

`CloudStorage`: a replica that was away, or whose link broke, is now sent the data that it missed by default. Before, this needed `replicaCatchUp: true`; `replicaCatchUp: false` turns it off.

With many objects this is a lot of data after a replica connects. At most 4 chunks (of up to 128 KiB) are on the way to each replica at a time, and 16 to all, so a `put()` in between does not wait for the rest. The replica needs no new release.

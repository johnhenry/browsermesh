---
'@johnhenry/browsermesh-transport': patch
---

A connection no longer ends for good when a peer dials a third time while its second connection has opened and the proof of the other side's identity on it is still being checked. Until now the second one was closed for the third, although the other side could already be on it and have closed the first. Both are now kept until one of them has proven itself; there are never more than three connections at once (#772).

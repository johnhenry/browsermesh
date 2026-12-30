---
"@johnhenry/browsermesh-core": patch
---

`HandshakeCoordinator`, for a dial that goes on when the peer registers again: a peer that keeps doing so gets the third repeat and those after it only after 1 to 8 s, and an attempt that the peer has answered is not given up any more while this side has lost its own signalling. The README says to accept always the newest offer.

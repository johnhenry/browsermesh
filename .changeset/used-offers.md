---
"@johnhenry/browsermesh-transport": patch
"@johnhenry/browsermesh-apps": patch
---

With an `identity`, a signed offer that has come before no longer takes the place of a connection that is being made: `handleOffer()` throws with `ignored: true`. The offer of the connection that is being made gets the same answer again. The README says what a recorded offer can and cannot do, and that `createMeshNode()` uses identity binding by default.

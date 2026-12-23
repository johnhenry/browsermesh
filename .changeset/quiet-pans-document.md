---
'@johnhenry/browsermesh-primitives': patch
'@johnhenry/browsermesh-apps': patch
'@johnhenry/browsermesh-kernel': patch
---

Documentation fixes. `CapabilityToken` (primitives) does not sign or verify, and its `toJSON()` leaves `signature` out: the README and source comment no longer call it signed. apps: the torrent `authorize` example now returns `.allowed === true` (as written it denied every peer), and the README says that `createMeshNode()` in Node needs a WebRTC implementation. kernel: the README counts 9 error subclasses and describes `Clock` correctly.

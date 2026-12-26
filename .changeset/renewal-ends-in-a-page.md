---
"@johnhenry/browsermesh-apps": patch
---

A page that hosts a realm (`createMeshNode({ realm })`) ends the channel of a renewal itself. It used `setImmediate()`, which only Node has: the grant was renewed, but the channel stayed open until the member closed it.

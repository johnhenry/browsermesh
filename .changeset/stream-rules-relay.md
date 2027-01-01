---
"@johnhenry/browsermesh-apps": patch
---

Mesh relay: when one side closes its socket and will read nothing more, the other side's writes now fail also if that side had finished sending before. Before, they went on without an error until the idle bound, and what was written was dropped. And what was sent before a close arrives in full, also at a side that reads slowly.

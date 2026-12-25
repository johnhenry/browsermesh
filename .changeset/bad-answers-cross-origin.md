---
'@johnhenry/browsermesh-transport': patch
---

`CrossOriginBridge.send()` rejects when the other side answers with an error that is not a text. Before, it never ended.

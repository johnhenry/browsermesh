---
"@johnhenry/browsermesh-apps": patch
---

Two `connectToPeer()` calls for the same peer shortly after each other no longer end without a transport. The second one took the connection from the first, and each then used the answer meant for the other. A call that comes while a dial is under way now joins it: both get the same connection. Each keeps its own time limits, and when one runs out only that call fails. If the dial does not get on, a call that joins it makes it offer again.

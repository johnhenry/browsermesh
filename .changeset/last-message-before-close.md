---
"@johnhenry/browsermesh-transport": patch
---

README: in Node, a message sent right before `close()` can be lost also when the receiver is not busy. Wait for an answer to it before you close.

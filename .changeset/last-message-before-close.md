---
"@johnhenry/browsermesh-transport": patch
---

README: in Node, a message sent right before `close()` can be lost also when the receiver is not busy. Wait for an answer to it before you close. Also: a new connection can rarely stay unopened in WebKit on Linux, so a dial needs a time limit.

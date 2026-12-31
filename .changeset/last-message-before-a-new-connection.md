---
"@johnhenry/browsermesh-transport": patch
---

When the peer dials again on an open connection, the last message sent on the connection before is no longer lost in Node. That connection was closed right after it, and node-datachannel drops a message that was not delivered yet when the close of its channel arrives. It is now closed 1 s later. The side that sends needs this version. The README lists when a message can still be lost.

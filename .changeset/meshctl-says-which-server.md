---
"@johnhenry/browsermesh-meshctl": patch
"@johnhenry/browsermesh-transport": patch
---

`meshctl` says which signalling server or relay it could not reach, and what the relay did (no connection, or the code and reason it closed with). When the signalling server cannot be reached the command now ends: before, it went on connecting in the background and never exited, and it waited without end for a server that accepts the connection and says nothing. An error without a message no longer gives an empty reason.

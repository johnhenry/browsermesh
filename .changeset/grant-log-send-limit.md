---
"@johnhenry/browsermesh-apps": patch
---

Grant log of `CloudStorage`, `MeshKv` and `createGrantLogService()`: a message that never goes out does not hold up the ones after it.

A link that is up can keep a message for as long as its peer does not read. The node waited for that without a limit, and then did not send that peer any grant or revocation, not even after a new connection. Now a new connection ends the wait, and otherwise it ends after 30 seconds and the message is sent again as after any failure. `grant()` and `syncWith()` reject then, with the code `GRANT_LOG_NOT_CONFIRMED`.

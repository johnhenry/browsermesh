---
"@johnhenry/browsermesh-core": patch
---

A dial no longer waits in vain for the answer to an offer whose sender is gone. When a page is reloaded during the handshake and only listens afterwards, `connectToPeer()` on the other side joined the answer to the old page's offer and ended at its timeout. It now asks for a new offer (`request-offer`, as before) once that answer has led to nothing for 5 s.

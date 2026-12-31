---
"@johnhenry/browsermesh-core": patch
---

`HandshakeCoordinator`: a pod that closes a connection and dials again while the other side checks whether that connection is still there gets its new connection when the check is over, after at most 3 s. Before, its request was forgotten when the close arrived later than that, and the dial ran into its timeout of 30 s. (#762)

---
"@johnhenry/browsermesh-core": patch
---

`HandshakeCoordinator.connectToPeer()` now ends at its `timeout` (30 s by default), whatever it is waiting for. Before, the option limited only the choice of the transport. A dial whose only answer belonged to the offer of another tab with the same id could stay pending much longer, and every later call for that peer waited with it.

- The error has `code: 'CONNECTION_TIMEOUT'`, on the side that offers and on the side that waits for an offer. When no answer comes, the message is now usually "Connection timeout" instead of "WebRTC answer timeout".
- The attempt is closed, and the next call starts a new one.
- Calls for the same peer still share one attempt, and each now has its own `timeout`. The attempt is closed when the last one is over.
- A `timeout` over 2,147,483,647 ms, also `Infinity`, counts as that much (about 24.8 days). Before, the side that waits for an offer gave up at once.

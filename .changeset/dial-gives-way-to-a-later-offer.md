---
"@johnhenry/browsermesh-apps": patch
---

WebRTC negotiator: a dial no longer rejects with "Superseded" when the peer starts over while its answer is being applied.

The peer's new offer replaces the connection and opens; the dial now comes back with that one. Before, the side with the higher pod id got the error and a working session, and the side with the lower one ignored the offer, so the peer's own dial timed out.

---
"@johnhenry/browsermesh-transport": patch
---

`WebRTCPeerConnection`: ICE candidates of a renegotiation that arrive before its offer or answer wait for it.

Candidates often overtake the description they belong to. Those of a new connection were held until it came; those of an ICE restart (`reconnect()`) went to the browser at once. Firefox refuses them, and when restarts followed each other quickly the connection could fail or go silent. Now a candidate whose ICE user name is not in the description that the connection has waits for the next one.

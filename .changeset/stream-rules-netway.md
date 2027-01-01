---
"@johnhenry/browsermesh-netway": patch
---

`GatewayBackend`: when a destination has gone, writes to it now fail with every wsh host. A current host says "released", which was taken for a half-close: up to 256 KiB were written to nowhere, and then `write()` waited without end. The same was so if the destination had finished sending before. And a host that states `gateway-lossless-close` is now told when a socket is closed after `end()`; it went on sending until its own idle bound. Every host is told when `halfCloseIdleMs` ends the connection then.

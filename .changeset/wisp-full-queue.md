---
"@johnhenry/browsermesh-egress": patch
---

Wisp: a session whose queue is full of data for destinations that do not take it no longer stops for all its streams. Streams whose destinations take data go on, and the provider still sees CONNECT and CLOSE, so a client can free the session by closing the stuck streams.

For this a session holds up to half of `limits.maxWispQueuedBytes` more while its queue is full: at most 24 MiB with the default, which was 16 MiB. When that is full too, the session reads nothing until a destination takes data or a stream ends, as before.

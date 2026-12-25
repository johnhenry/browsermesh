---
"@johnhenry/browsermesh-egress": patch
---

A Wisp client that follows CONTINUE is no longer closed `0x49` when a fast destination pauses. The figures the provider sends for a stream now add up to at most `2 * limits.wispBufferFrames` frames more than the destination has taken. Before, they added up without a limit while the destination was fast.

A client that sends more frames than it was granted can now be closed `0x49` at the first frame over. Before, it was closed only when `2 * limits.wispBufferFrames` frames were waiting.

The default of `limits.wispBufferFrames` is now 128 (it was 32), because it now limits how fast one TCP stream can upload over a link with a long delay. With 16 KB frames and a round trip of 200 ms, 128 allows about 8 MB/s, and 32 would allow about 1.3 MB/s. With small frames it is less: about 0.9 MB/s with frames of 1,400 bytes. The mesh stream that carries a whole session (`limits.streamWindowBytes`, 256 KiB) allows about 1.3 MB/s there in any case.

The memory of a session is bounded as before by `limits.maxWispQueuedBytes` (8 MiB). When that is full, the session stops reading, for all its streams. Fewer destinations that stop taking data can now fill it: 9 with 16 KB frames, where it took 17. Set `limits.wispBufferFrames` to 64 to keep it at 17.

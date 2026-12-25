---
"@johnhenry/browsermesh-egress": patch
---

A Wisp client that follows CONTINUE is no longer closed `0x49` when a fast destination pauses. The figures the provider sends for a stream now add up to at most `2 * limits.wispBufferFrames` frames more than the destination has taken. Before, they added up without a limit while the destination was fast.

A client that sends more frames than it was granted can now be closed `0x49` at the first frame over. Before, it was closed only when `2 * limits.wispBufferFrames` frames were waiting.

The default of `limits.wispBufferFrames` is now 64 (it was 32), because it now limits how fast one TCP stream can upload with small frames over a link with a long delay. The default of `limits.maxWispQueuedBytes` is now 16 MiB (it was 8 MiB), so that it still takes 17 destinations that never take data, with 16 KB frames, to stop a session. A session can therefore hold twice as much memory.

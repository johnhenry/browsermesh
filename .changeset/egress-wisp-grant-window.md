---
"@johnhenry/browsermesh-egress": patch
---

A Wisp client that follows CONTINUE is no longer closed `0x49` when a fast destination pauses. The figures the provider sends for a stream now add up to at most `2 * limits.wispBufferFrames` frames more than the destination has taken. Before, they added up without a limit while the destination was fast.

That is also the most one TCP stream can have on the way, so on a link with a long delay a single fast upload can be slower than before. Raise `limits.wispBufferFrames` for more.

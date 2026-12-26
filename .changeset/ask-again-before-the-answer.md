---
"@johnhenry/browsermesh-core": patch
---

A dial from the side that answers connects when its first connection closes before the answer is sent.

The dial then asked for another offer, but the other side still waited for the answer to the first one and ignored the request, so the dial ended with its timeout. Now a second request while an offer has no answer makes that side offer once more, after 3 s.

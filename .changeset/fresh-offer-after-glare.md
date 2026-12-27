---
'@johnhenry/browsermesh-apps': patch
---

WebRTC: fixes dials between 0.37.0 and a page that is still on 0.36.0. When such a page was reloaded while it was dialled, dialled by itself, and was then busy for about 1.5 s or more, both dials failed and the pair had no connection for 15 to 17 s. The same could happen when its dial began just as the new offer came in. The dialling side now leaves an offer that it made after the reload alone for 7 s, and then makes a fresh one in place of a copy.

What it costs: when an offer made after the reload is really lost, the next one goes out after 7 s and not after 1.5 s. A page on 0.36.0 that is busy for longer than about 7 s can still fail; with 0.36.0 on both sides, or this version on both, it connects. Ordinary dials from both sides are unchanged, and so is what goes over the wire. (#700)

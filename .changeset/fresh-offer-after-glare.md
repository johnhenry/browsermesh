---
'@johnhenry/browsermesh-apps': patch
---

WebRTC: a page on 0.36.0 that is reloaded while it is dialled, and dials itself just as the fresh offer comes in, could leave the pair without a connection for about 17 seconds. The dialling side now sends another fresh offer there and not the same one again. Ordinary dials from both sides are unchanged, and so is what goes over the wire. (#700)

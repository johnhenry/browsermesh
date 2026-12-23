---
"@johnhenry/browsermesh-apps": patch
---

Connecting again over wsh to a peer that already has a session no longer delivers that peer's messages more than once. Each `connectToPeer(podId, { wsh })` made a new view of the one wsh link and a new session for it, and every view delivers every frame, so after a second call every later message from the peer reached `onIncomingData()` listeners twice (three times after a third). A wsh session stays active while its link redials, so this was reached by simply connecting again after `peer:transport-close`; a realm member that presented its credential a second time to a host holding a newer descriptor was refused `unexpected-frame` because of it. The `wsh` adapter now hands back the transport object the peer's session already uses, so the call returns the existing session; a link closed with `disconnectPeer` still gets a new one.

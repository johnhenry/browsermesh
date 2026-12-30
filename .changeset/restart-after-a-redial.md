---
'@johnhenry/browsermesh-transport': patch
---

WebRTC with node-datachannel: when `createOffer()` began while `reconnect()` was still making its offer, and was then given up with `abandonOffer()`, `reconnect()` returned `null` from then on, so there was no ICE restart until a new dial. It gives out that offer now. (#735)

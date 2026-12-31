---
"@johnhenry/browsermesh-apps": minor
---

New, and off by default: pods can meet through a WebTorrent tracker, without a signalling server of your own: `createMeshNode({ rendezvous: { tracker, topic } })`. Each peer still has to prove its pod id on the connection. The tracker sees the IP address of each member and a hash of the topic, so read the section in the README first, and take a long random topic. With `rendezvous`, `signalingTransport` is optional. It needs the `@johnhenry/browsermesh-transport` release that has `openOffer`. (#506)

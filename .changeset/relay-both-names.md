---
"@johnhenry/browsermesh-transport": minor
---

The default BroadcastChannel name of `ChannelRelay` is now `browsermesh-relay`. Until a later breaking minor drops the earlier default, `clawser-relay`, a relay without a `bcName` sends and listens on both, so pages on this release and pages on an earlier one still hear each other, and each message is delivered once. `relay.config.bcName` reads `browsermesh-relay`.

Nothing changes for a relay that passes a `bcName`: it uses that one channel. If you pass `'clawser-relay'` yourself, or open a `BroadcastChannel` with that name to talk to a relay, change it to `browsermesh-relay` once every page you talk to runs this release or a later one. The copy a relay sends on the earlier channel has an extra field, `alsoOn`.

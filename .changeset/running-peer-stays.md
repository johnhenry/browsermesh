---
'@johnhenry/browsermesh-discovery': patch
---

A peer that is running stays in the results for as long as it runs. Before, it disappeared for others after its `ttl` (30 seconds by default), because every announcement carried the time the record was made (#541).

- `DiscoveryManager#announce` sends the time of each announcement as `discoveredAt`, so receivers on an earlier release see the peer too. The record you passed as `localRecord` is not changed, unless it is an instance of your own subclass.
- `BroadcastChannelStrategy` counts the `ttl` from the moment an announcement arrives, on the receiver's clock. An announcement that is not newer than one already heard from that peer is ignored.
- `RelayStrategy`: a peer is there until the relay says it left, or is missing from a new list. When the connection to the relay is lost, its peers live for their `ttl`.
- `PexStrategy`: a connected peer is there until `removePeer()`, so call that when its connection closes. A peer known through others lives for three exchange intervals (30 seconds at least) after somebody was last connected to it. A `pex-exchange` message has a new optional field, `ages`; earlier releases ignore it.
- `DhtDiscoveryStrategy#query` leaves out a `DiscoveryRecord` whose `ttl` has passed since it was last stored on the node, and returns a `DiscoveryRecord` with the local time in it. The stored value and its signature are not touched. Any other value is returned as before.
- New: `DhtNode#ageOf(key)`, how long ago a key was last stored on the node.

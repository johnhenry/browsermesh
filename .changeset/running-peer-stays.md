---
'@johnhenry/browsermesh-discovery': minor
---

A peer that is running stays in the results for as long as it runs. Before, it disappeared for others after its `ttl` (30 seconds by default), because every announcement carried the time the record was made (#541).

What you may have to change:

- **`PexStrategy`: call `removePeer(id)` when a connection closes.** A connected peer is now there until you do; before, it was forgotten after 30 seconds either way. A peer known through others lives for three exchange intervals (30 seconds at least) after somebody was last connected to it.
- **`DhtDiscoveryStrategy#query` leaves out a record whose `ttl` has passed** since it was last stored on the node. A record that was announced once used to be found for good; announce it again, as a `DiscoveryManager` does, or give it a longer `ttl`. The result is a `DiscoveryRecord` with the local time in it and with the fields your app added. The stored value and its signature are not touched. A value that is not a discovery record is returned as before.
- **`RelayStrategy` follows the relay.** A peer is there until the relay says it left, or sends a list without it; before, it was forgotten 30 seconds after it joined. When the connection to the relay is lost, its peers live for their `ttl`.
- **`ttl` of a `DiscoveryRecord`:** a value that is not a number of 0 or more is now the default, 30 seconds. A record received from another peer lives 24 hours at most after its last sign of life.

Also:

- New: `DhtNode#ageOf(key)`, how long ago a key was last stored on the node.
- `DiscoveryManager#announce` sends the time of each announcement as `discoveredAt`, so receivers on an earlier release see the peer too. The record you passed as `localRecord` is not changed, unless it is an instance of your own subclass.
- `DiscoveryManager` reports a peer as lost only when none of its strategies has it any more. Before, one strategy was enough. A strategy of your own can implement `_current(podId)` to take part.
- `DiscoveryManager#removeStrategy`: what the removed strategy finds afterwards no longer counts, and peers that only it knew are gone after their `ttl`.
- `BroadcastChannelStrategy` counts the `ttl` from the moment an announcement arrives, on the receiver's clock. An announcement that is not newer than one already heard from that peer is ignored.
- A `pex-exchange` message has a new optional field, `ages`; earlier releases ignore it. A connection that throws no longer keeps the list from the others.

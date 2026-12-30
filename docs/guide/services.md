# Core services

`core`, `transport`, `sync` and `discovery` are the services layer: identity and trust management, transport adapters, state synchronisation, and peer discovery. Each needs only `@johnhenry/browsermesh-primitives` from this family, and none requires another. All four need Node 26 or later, and none of their entry points imports a Node built-in at load, so they bundle for a browser.

| Package | `primitives` peer range | Also |
| --- | --- | --- |
| `core` | `>=0.3.0 <1.0.0` | depends on [`@johnhenry/keyvault`](https://github.com/johnhenry/keyvault); `apps` is an optional peer |
| `transport` | `>=0.6.0 <1.0.0` | `@johnhenry/wsh` is an optional peer, needed only for wsh links |
| `sync` | `>=0.2.0 <1.0.0` | |
| `discovery` | `>=0.3.1 <1.0.0` | depends on `shamir-secret-sharing`, loaded when threshold sharing is used |

The module tables below follow each package's own. `core` and `apps` each list the other as an optional peer and load it lazily for one narrow purpose; neither is needed to load the other.

## Core

```sh
npm install @johnhenry/browsermesh-core @johnhenry/browsermesh-primitives
```

```js
import { MeshIdentityManager, MeshKeyring, TrustGraph } from '@johnhenry/browsermesh-core'
```

| Module | Key exports |
| --- | --- |
| identity | `MeshIdentityManager`, `AutoIdentityManager`, `IdentitySelector`, `PodIdentity`, `derivePodId` |
| identity-tools | `IdentityCreateTool`, `IdentityListTool`, `IdentitySwitchTool`, `registerIdentityTools` |
| keyring | `MeshKeyring`, `KeyLink`, `SignedKeyLink`, `SignedKeyUnlink`, `SuccessionPolicy` |
| group-keys | `GroupKeyManager`, `GroupState` |
| peer | `PeerState`, `MeshPeerManager` |
| peer-tools | `MeshPeerToolsContext`, `registerMeshPeerTools` + 30 `BrowserTool` subclasses |
| handshake | `HandshakeCoordinator`, `SignalingClient`, `DirectInputHandshake` |
| acl | `MeshACL`, `ScopeTemplate`, `RosterEntry`, `InvitationToken` |
| capabilities | `CapabilityToken`, `CapabilityChain`, `CapabilityValidator`, `WasmSandbox` |
| trust | `TrustGraph` |
| hardening | `RetryWithBackoff`, `TransportHealthCheck`, `ConnectionPool`, `TransportFailover` |
| identity-base | `IdentityManager`, `compileSystemPrompt`, `detectIdentityFormat` |
| identity-wallet | `IdentityWallet` |

`MeshIdentityManager#verify(publicKeyBytes, signature, data)` and `IdentityWallet#verify(...)` take the `(key, signature, data)` order, as [`PodIdentity.verify()`](primitives.md#breaking-in-020-podidentityverify-takes-webcrypto-argument-order) does. The old order throws a `TypeError` instead of returning `false` (breaking in `core` 0.5.0).

`GroupKeyManager` has a `wireTransport(broadcastFn, subscribeFn)` method; `apps`' [`createPeerNodeTransport(peerNode)`](apps.md#sending-to-peers-wire-format-the-bulk-lane-and-broadcast) builds that pair from a `PeerNode`. `keys.encrypt(bytes, { padding: true })` rounds the plaintext up to a size bucket before sealing; sender and receiver must agree on the setting.

### Two names shared with `primitives`

- `PodIdentity` and `derivePodId` from `core` are the same class and function, re-exported from `primitives`. Import them from either.
- `CapabilityToken` is **not** the same. `core` defines its own class (attenuable, chainable) that shares only the name with `primitives`' `CapabilityToken`. The two have incompatible shapes; choose the import source deliberately.

### Key links from peers are refused unless signed

Breaking across `core` 0.10 and 0.11, for anything that verifies a keyring received from somewhere else:

- `MeshKeyring#verifyCryptoChain(from, to, getPublicKey)` requires every link on the path to be a `SignedKeyLink` signed by both ends, unexpired, in the keyring's `namespace` and not revoked. Unsigned `KeyLink`s are refused unless you pass `{ requireSigned: false }`.
- Links signed before 0.10 no longer verify by default. Load them with `{ acceptLegacyV2: true }` (verification only) and re-sign each with `link.resign(...)`. The oldest signature format is not accepted at all.
- Revoke an edge with `SignedKeyUnlink`. It **requires** an expiry: `SignedKeyUnlink.create(parent, childId, { expires })` throws without one, and `SignedKeyUnlink.forLink(parentIdentity, link)` copies the link's. An unlink should expire no earlier than the link it revokes; if it lapses first, a stale copy of the link is accepted again for as long as the link itself is unexpired.
- Before a capability chain crosses peers, sign it (`CapabilityToken.issue`, `token.attenuateSigned`) and check it on arrival with `chain.verifySignatures(getPublicKey, { rootIssuer })`.

### Signalling

`SignalingClient` speaks the open protocol and the authenticated one of [browsermesh-servers](https://github.com/johnhenry/browsermesh-servers). Give it an `identity` and it answers the server's challenge; `authentication: 'required'` never falls back to an open server. On a plain `ws://` link something in the path can strip the challenge and push a client in the default mode into the open flow, so use `wss://` and `'required'` where that matters. `signaler.isSourceVerified(message)` is the server's statement about a link, not proof about the payload.

`fetchIceServers({ url, token })` fetches time-limited TURN credentials from the server's `/ice-servers`.

`HandshakeCoordinator` lets only the lower pod id of a pair send an offer. Since `core` 0.14.3, when the higher id dials it asks for one: the `onIncomingConnection` listener then receives `offer` as `{ type: 'request-offer' }`, **with no `sdp`**, and `acceptConnection(remotePodId, offer)` sends the offer. Code that reads `offer.sdp` must allow for its absence. If you drive `SignalingClient` yourself, `requestOffer(remotePodId)` sends that request and `onRequestOffer((data, fromPodId) => {})` receives it (it returns an unsubscribe function). A pod on an older release ignores the request.

A new connection can close by itself on the side that answers before it has opened, which happens rarely, in Node. Since `core` 0.16.3 that side says so, and the other one offers again at once. `SignalingClient` does this for you. A signalling client of your own needs two more methods for it, `sendOfferFailed(podId, iceUfrag)` and `onOfferFailed((data, fromPodId) => {})`. Both are optional: without them such a dial ends at its timeout.

When a page is reloaded while the other side dials it, the dial makes a fresh offer, or asks for one, as soon as the signalling server says that the page has registered again. A signalling client of your own needs `onPeerAbsent((podId) => {})` and `onPeerRegistered((podId) => {})` for that, also optional.

### One seed, one identity per realm

`MeshIdentityManager` and `IdentityWallet` can derive an identity per realm from one random 32-byte seed (`createSeed()`, `deriveRealmIdentity(realmId)`, `exportSeed(passphrase)`, `importSeed(record, passphrase)`), so one backup recovers all of them and realms cannot correlate you by key. The seed is extractable: any script in the page can read it while it is loaded. The derived keys are not. This unlinks keys, not IP addresses.

Full reference: [packages/browsermesh-core](../../packages/browsermesh-core/README.md). Every export, by name: [`docs/api/core.md`](../api/core.md).

## Transport

```sh
npm install @johnhenry/browsermesh-transport @johnhenry/browsermesh-primitives
```

```js
import { MeshTransport, WebSocketTransport, StreamMultiplexer } from '@johnhenry/browsermesh-transport'
```

| Module | Key exports |
| --- | --- |
| transport | `MeshTransport`, `MockMeshTransport`, `MeshTransportNegotiator` |
| websocket | `WebSocketTransport`, `WebRTCTransport`, `WebTransportTransport`, `NATTraversal`, `TransportFactory` |
| webrtc | `WebRTCPeerConnection`, `WebRTCMeshManager`, `WebRTCTransportAdapter` |
| webtransport | `WebTransportBridge`, `WebTransportAdapterFactory` |
| relay | `MeshRelayClient`, `MockRelayServer` |
| gateway | `GatewayNode`, `GatewayDiscovery`, `RouteTable` |
| wire-data | `encodeWireData`, `isWireNative` |
| streams | `MeshStream`, `StreamMultiplexer` |
| cross-origin | `CrossOriginBridge`, `CrossOriginHandshake`, `RateLimiter` |
| wsh-bridge | `MeshWshBridge` |
| wsh (subpath `./wsh`) | `WshPeerLinks`, `WshLink`, `WshPodTransport`, `createWshTransportFactory`, `WshServices`, `WshRelay` |
| wisp | `WispTransport` (deprecated; not the standard Wisp protocol, see below) |
| channel-relay | `ChannelRelay` |

**`WispTransport` does not speak the standard [Wisp protocol](https://github.com/MercuryWorkshop/wisp-protocol).** It uses its own framing (a different `CONNECT` payload and close reasons), so it cannot talk to a standard Wisp server or client ([issue #489](https://github.com/johnhenry/browsermesh/issues/489)). The Wisp that [`browsermesh-egress`](egress.md) names is the real protocol, not this. **`WispTransport` is deprecated:** it works as before, nothing in browsermesh uses it, and it will be removed in a later breaking minor of `browsermesh-transport`.

### What `send()` puts on the wire

`RTCDataChannel.send()` and `WebSocket.send()` accept only a string or binary data, and quietly turn anything else into the text `"[object Object]"`. Every transport here therefore sends strings and binary (`ArrayBuffer`, typed arrays, `Blob`) unchanged and any other value as its JSON text, via `encodeWireData()` (`isWireNative()` reports whether a value passes through verbatim). `encodeWireData()` throws a `TypeError` for `undefined` or a function rather than send the text `"undefined"`. The receiving side gets a string; a consumer that wants objects parses it (`apps`' `ctx.onIncomingData()` does). A custom `MeshTransport` should follow the same rule.

`WebRTCTransport.send(data, { channel })` takes `'control'` (the default) or `'bulk'`, and falls back to the control channel when the unordered `mesh-bulk` channel is not open. `PeerNode`, the object that calls it, with `sendTo(pubKey, data, { channel })` and `broadcast()`, lives in `browsermesh-apps`; see [Sending to peers](apps.md#sending-to-peers-wire-format-the-bulk-lane-and-broadcast).

### ICE servers: none by default

`DEFAULT_ICE_SERVERS` is empty. With no STUN or TURN server a peer gathers host candidates only, which is enough for two devices on one network and contacts nobody. Peers behind NAT usually need STUN, and restrictive NATs need TURN: pass `iceServers`. `PUBLIC_STUN_SERVERS` is a ready-made public list if you accept that a public STUN server learns the peer's address on every attempt.

### WebRTC identity binding

A WebRTC connection can be bound to the two pod keys: each side proves its key over the DTLS fingerprints of the session descriptions it applied, so a signalling server that swapped them is detected. It is opt-in at this layer and **on by default in [`createMeshNode()`](apps.md#createmeshnode)**.

### What your signalling has to pass on

Pass on every offer and answer as it is, **with every field**, not only `type` and `sdp`. The other fields say, among other things, which offer an answer is for and how often an offer was sent. An ICE restart (`reconnect()`) needs them to tell an offer that comes late, or twice, from a new one. `handleOffer()` and `handleAnswer()` refuse what came too late with an error that has `ignored: true`: there is nothing to send back.

If both sides may restart at once, register `onResendOffer()` and send what it gives. `WebRTCMeshManager` does it for you when you use `onReconnectOffer()`. The [package README](../../packages/browsermesh-transport/README.md#restarting-ice-and-what-the-signalling-must-pass-on) lists the fields.

### Sealed peer links over wsh

A mesh link can be a [wsh](https://github.com/johnhenry/wsh) session: key login in both directions, a host key the dialler pins to the pod id it meant to reach, and a session sealed end to end, so a relay can neither read nor alter it. The sender of every message on a link is the key wsh authenticated. **Off by default.**

The link code is on its own subpath and needs the optional peer `@johnhenry/wsh` (the floor for links and for `WshServices` and `WshRelay` is in the [version table](../wsh-and-browsermesh.md#versions)). Importing the subpath does not load wsh; it is loaded on the first `listen()` or `connect()`.

```js
import { PodIdentity } from '@johnhenry/browsermesh-primitives'
import { WshPeerLinks } from '@johnhenry/browsermesh-transport/wsh'

const identity = await PodIdentity.generate()
const links = new WshPeerLinks({
  identity,
  relays: ['wss://relay.example/'],              // wsh pipe relay base URL(s)
  authorize: ({ podId }) => allowed.has(podId),  // who may link to this pod. Default: nobody
})
await links.listen()                             // be reachable
await links.connect(otherPodId)                  // reach a peer; redialled if the link is lost
links.on('message', ({ from, data }) => { /* from is the authenticated pod id */ })
await links.send(otherPodId, { hello: 'sealed' })
```

Two browsers cannot listen, so a pod waits at its own rendezvous id on a wsh **pipe relay**, which copies bytes and vouches for nothing. For a `Pod`, `WshPodTransport` (same subpath) is a transport adapter. For the application layer, use [`createMeshNode({ wsh: { relays } })`](apps.md#createmeshnode).

Traps:

- **`authorize` defaults to nobody.** A pod that listens and authorises no one accepts no link.
- **The wsh names are not on the main entry in a browser.** Up to 0.10 the main entry exported `WshPeerLinks`, `WshPodTransport` and the rest. They now resolve from the package root only under the `node` export condition; a browser bundle or an import map must import them from `@johnhenry/browsermesh-transport/wsh`. Import from the subpath everywhere.
- `@johnhenry/browsermesh-transport/wsh-in-process` (`createInProcessPipeRelay`, for tests) has only a `node` condition and cannot be bundled for a browser.
- A wsh that is missing or too old fails at first use with a `WshLinkError` whose code is `WSH_UNAVAILABLE`.

### Smaller things

- `StreamMultiplexer` can close a peer that breaks the stream rules repeatedly (`maxViolations`, opt-in).
- `MeshWshBridge` converts between wsh's hex fingerprints and pod ids for one Ed25519 key. It is duck-typed and nothing in the package constructs it.
- `MockMeshTransport` and `MockRelayServer` are on the main entry; there is no separate testing subpath.

Full reference: [packages/browsermesh-transport](../../packages/browsermesh-transport/README.md). Every export, by name: [`docs/api/transport.md`](../api/transport.md).

## Sync

```sh
npm install @johnhenry/browsermesh-sync @johnhenry/browsermesh-primitives
```

```js
import { MeshSyncEngine, MeshFileTransfer, CollabSession } from '@johnhenry/browsermesh-sync'
```

| Module | Key exports |
| --- | --- |
| sync | `SyncDocument`, `MeshSyncEngine`, `InMemorySyncStorage` |
| storage-indexeddb | `IndexedDBSyncStorage`: durable `save` / `load` / `clear` for `MeshSyncEngine`; `loadOne(id)` (0.6.0) reads one record, or gives `null` |
| delta-sync | `SyncCoordinator`, `DeltaLog`, `DeltaEncoder`, `DeltaDecoder`, `DeltaBranch` |
| migration | `MigrationEngine`, `MigrationPlan`, `DualActiveWindow` |
| files | `MeshFileTransfer`, `ChunkStore`, `FileDescriptor`, `TransferOffer` |
| cidv1 | `computeCidV1`, `buildUnixfsFile`, `buildUnixfsDirectory`, `verifyBlock` |
| storage-indexeddb-chunks | `IndexedDBChunkStore`: the durable counterpart to `ChunkStore`, same interface and the same CIDs; backs `apps`' `CloudStorage` and can be the `chunkStore` of its [torrent service](apps.md#torrent-service-durable-stores-authorization-and-serve-limits) |
| collab | `CollabSession`, `YjsAdapter`, `AwarenessState` |
| collab-bridge | `CollabBridge`, `CollabManager` |
| memory-sync | `AgentMemorySync`, `MemoryEntry`, `ConflictEntry` |

`MigrationEngine` also has `wireTransport(broadcastFn, subscribeFn)`, fed by `apps`' `createPeerNodeTransport()`.

`ChunkStore.computeCid(data)` returns a SHA-256 hex digest by default. `computeCid(bytes, { format: 'cidv1' })` and `buildUnixfsDirectory({ 'index.html': bytes })` produce real IPFS addresses that match `ipfs add -r --cid-version=1 --raw-leaves`. A directory large enough to need HAMT sharding is rejected.

**`YjsAdapter` falls back to a stub without telling you.** It does not bundle or fetch Yjs: its constructor takes an injected module, `new YjsAdapter(docId, { Y })`. Constructed without `Y`, it does not throw. It uses an internal stand-in that has the shape of a Yjs document and none of its merge guarantees. Always pass a real `Y`. Separately, `collab.mjs` marks itself experimental and not yet integrated; know that before depending on `CollabSession`.

Full reference: [packages/browsermesh-sync](../../packages/browsermesh-sync/README.md). Every export, by name: [`docs/api/sync.md`](../api/sync.md).

## Discovery

```sh
npm install @johnhenry/browsermesh-discovery @johnhenry/browsermesh-primitives
```

```js
import { DhtNode, DiscoveryManager, SwarmCoordinator } from '@johnhenry/browsermesh-discovery'
```

| Module | Key exports |
| --- | --- |
| dht | `DhtNode`, `RoutingTable`, `KBucket`, `GossipProtocol` |
| discovery | `DiscoveryManager`, `DiscoveryStrategy`, `ServiceDirectory`, `BroadcastChannelStrategy` |
| naming | `MeshNameResolver`, `NameRecord`, `parseMeshUri` |
| swarm | `SwarmCoordinator`, `LeaderElection`, `TaskDistributor`, `SwimMembership` |
| sw-routing | `MeshFetchRouter`, `parseMeshRequest` |
| stealth | `StealthAgent`, `ShardDistributor`, `ShardCollector` |

- **`BroadcastChannelStrategy` and `pod`'s own discovery are separate implementations.** Running a `DiscoveryManager` beside a `Pod` does not share state or dedupe traffic: they are two independent same-origin announce-and-listen loops unless you bridge them. Reach for `discovery` when you need the DHT, naming or membership layer, which `Pod` does not have.
- **A peer is found while it runs, and for its `ttl` after that.** The `ttl` (30 seconds by default, 24 hours at most for a received record) counts on the receiver's own clock from the last sign of life: an announcement, the relay's member list, an open connection. A manager reports a peer as lost when none of its strategies has it any more. The limits of this, such as background tabs and repeated announcements, are in the [package README](../../packages/browsermesh-discovery/README.md#how-long-a-peer-is-found).
- **`SwarmCoordinator` has no wire of its own.** Membership comes from `SwimMembership`, which you run over your own transport (`sendFn` out, `handleMessage(fromId, msg)` in) and hand to the coordinator: `new SwarmCoordinator(localId, { swim })`. You start and stop SWIM; `swarm.stop()` only unhooks the coordinator. Membership and leader election are unauthenticated.
- **`StealthAgent` is sharding, not secrecy.** By itself it splits a record across holders, who can read their shards. For secrecy derive a key and use the encrypted path: `deriveStealthKey(groupSecret, label)`, `new StealthAgent({ agentId, dhtNode, key })`, `agent.hideEncrypted(state)`. `StealthKeyring` adds rotation; `dealStealthShares` splits a key by threshold.
- **DHT stores can be signed** (`signDhtStore`, a `storePolicy` on the node), so a holder can refuse records it cannot attribute.
- **More strategies and helpers.** `PexStrategy` learns peers from peers you are already connected to (you call `addPeer(id, sendFn)` and `handleMessage(from, msg)`). `SharedWorkerRelayStrategy` finds same-origin peers through a `SharedWorker`; check `supportsSharedWorker()` first, since Android WebView has none, and allow `worker-src data:` if the page has a Content-Security-Policy. The default worker also needs `localStorage`: `start()` rejects if it is not usable or the policy blocks the worker, and `createWorkerFn` lets you pass a worker of your own. Any page of the same origin can register any pod id there, so treat what it finds as a hint where a pod may be, not as proof of who it is. `rsEncode` / `rsDecode` are the Reed-Solomon parity helpers. `createShareHolder`, `createReleaseRequest` and `requestShareRelease` let holders of threshold shares release them to a member on request.
- `MeshFetchRouter` passes binary response bodies through unchanged since `discovery` 0.0.5; before that it ran them through `JSON.stringify()`.

Full reference: [packages/browsermesh-discovery](../../packages/browsermesh-discovery/README.md). Every export, by name: [`docs/api/discovery.md`](../api/discovery.md).

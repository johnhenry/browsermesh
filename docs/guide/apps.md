# Application layer

`@johnhenry/browsermesh-apps` is the top of the stack and by far the largest package: the composition root that turns identity, discovery and transports into a working node, the registry that says what each peer may do, the channels other protocols ride on, and the applications themselves (chat, payments, storage, serverless sites, compute, agent tools, hosted pods).

```sh
npm install @johnhenry/browsermesh-apps @johnhenry/browsermesh-primitives @johnhenry/browsermesh-pod @johnhenry/browsermesh-sync
```

`apps` has no regular dependencies, only peers.

- **Required peers**: `primitives` (`>=0.5.0`), `pod` (`>=0.2.0`) and `sync`. `pod` is imported at load.
- **Optional peers**, installed when you use what needs them: `transport` (`>=0.16.0`) for real WebRTC, WebSocket and wsh wires; `core` (`>=0.5.0`) for identity and trust; `discovery` for the DHT and the `mesh://` router; `kernel`; `netway` for the relay and the network-backed store; `realm` for realms; `@johnhenry/andbox` for the light serverless function executor.

`createMeshNode()` needs `core`, `transport` and `discovery`, so a real node installs all of them:

```sh
npm install @johnhenry/browsermesh-apps @johnhenry/browsermesh-primitives @johnhenry/browsermesh-pod @johnhenry/browsermesh-sync @johnhenry/browsermesh-core @johnhenry/browsermesh-transport @johnhenry/browsermesh-discovery
```

Every peer range has an upper bound of `<1.0.0`. The package needs Node 26 or later and its root entry imports in a browser as it is: nothing Node-only runs from importing it. An optional peer is looked up inside the function that needs it. In a browser, import `@johnhenry/browsermesh-apps/peers/netway` before `CloudStorage` or `createMeshRelayBackend()`, and `.../peers/discovery` before `createMeshDht()`, `createSwarmService()` or `createServerlessFetchRouter()`; `createMeshNode()` does the second one itself, and Node needs neither.

```js
import { createMeshNode, attachService, createMeshProtocolService } from '@johnhenry/browsermesh-apps'
```

## Entry points

The `exports` map lists the root and thirteen subpaths. Anything else (`@johnhenry/browsermesh-apps/peer-payments`, say) does not resolve.

| Import | What it is |
| --- | --- |
| `@johnhenry/browsermesh-apps` | everything |
| `.../lean-node` | `createLeanMeshNode()`: identity, a default-deny registry and WebRTC, nothing else. Not on the root |
| `.../mesh-channel`, `.../protocol-channel`, `.../protocol-stream`, `.../protocol-roots`, `.../channel-advertisement` | the channel layers by themselves, for a small bundle |
| `.../mesh-rpc`, `.../mesh-fetch`, `.../mesh-service`, `.../peer-registry` | the request/response service, `fetch()`-shaped access, the service base, the registry |
| `.../compat` | compatibility names |
| `.../peers/netway`, `.../peers/discovery` | for a browser: make an optional peer available to the functions that need it at once |

`createMeshNode` imports every optional service, so a bundler that follows the root pulls in about a megabyte. A page that only needs to reach one pod should start from `lean-node`.

## What's in here

| Area | Key exports |
| --- | --- |
| Mesh node | `createMeshNode`, `PeerNode`, `PeerRegistry`, `attachService`, `createLinkAdmission`, `MeshRouter` |
| Channels | `createMeshChannelService`, `createMeshProtocolService`, `createStreamLayer`, `createRootAuthorizer` |
| Hosted pods | `createPodHostService`, `createPodHostClient`, `createPodSupervisor`, `planPlacement`, `createPodHostRouter`, `createPodHostGatewayHandler` |
| Sharing | `MeshRelayHost`, `createMeshRelayBackend` (a `VirtualNetwork` shared with granted peers), `ServerSharing` (a local HTTP server shared with granted peers) |
| App runtime | `AppRegistry`, `AppStore`, `AppRPC`, `AppEventBus` |
| Marketplace | `Marketplace`, `MarketplaceIndex`, `ServiceListing`, `SkillMarketplace` |
| Chat | `MeshChat`, `ChatRoom`, `ChatMessage`, `PeerChat` |
| Payments | `PaymentChannel`, `PaymentRouter`, `CreditLedger`, `MultiPartyCreditLedger`, `EscrowManager`, `SimpleEscrowBook` |
| Storage | `CloudStorage` (S3-like, encrypted, replicated object store), `MeshKv` (replicated key-value store) |
| Mesh access | `createMeshRpcService` (request/response transport), `createBrowserMeshFetch` (`fetch()`-shaped mesh access), `BrowserMeshWebSocket` (standard `WebSocket` surface over the mesh) |
| Serverless | `createStaticHandler`, `createFunctionsHandler`, `createAndboxExecutor`, `createProxyHandler`, `createSiteRequestHandler`, `SiteRegistry`: static sites and functions served across mesh peers |
| Compute | `ResourceRegistry`, `ComputeRequest`, `JobQueue`, `TrainingOrchestrator`, `GpuProbe`, `FederatedCompute` |
| Coordination | `ConsensusManager`, `Proposal`, `Ballot`, `MeshScheduler`, `TaskQueue` |
| Orchestration | `MeshOrchestrator` (a `checkAccess()`-gated `MeshService`) and the `meshctl_*` agent tools |
| Agents | `createAgentRuntime` (bring-your-own-LLM tool-calling loop), `BrowserToolRegistry`, `AgentHost`, `AgentClient`, `bridgePeerAgent`, `AgentSwarmCoordinator` |
| Audit | `AuditChain`, `AuditStore`, `detectFork`, `buildMerkleRoot` |
| Peer services | `PeerNode` (`sendTo()` with a bulk lane, `broadcast()`), `createPeerNodeTransport`, `PeerRegistry`, `FileHost`/`FileClient`, `TerminalHost`/`TerminalClient`, `HealthMonitor`/`AutoMigrator`, `TimestampAuthority`, `TorrentManager`, `createTorrentService`, `VerificationQuorum`, `IPFSStore` (also exported as `MeshLocalCidStore`) |
| Observability | `MeshInspector`, `MeshInspectTool`, `TopologyLayout`, `TrustGraphLayout`, `TrustHeatmap`, `observability-bridge` (live event feed from grants/replication/connections) |

`IPFSStore` and `MeshLocalCidStore` are the same class: a mesh-local content-addressed store. Its CIDs are SHA-256 hex digests, not IPFS CIDs, and nothing in it talks to the IPFS network; the alias exists to say so.

## `createMeshNode()`

The composition root: it wires an Ed25519 identity, discovery and a WebRTC negotiator into a booted `PeerNode`. A minimal call needs only a signalling transport, a `{ send(msg), onMessage(cb) }` bus that carries offers, answers and ICE between peers.

```js
import { createMeshNode } from '@johnhenry/browsermesh-apps'

const node = await createMeshNode({ signalingTransport })

node.podId
node.registry.grantCapabilities(peerPodId, ['mesh:link:connect'])
await node.connectToPeer(otherPodId, { webrtc: otherPodId })
```

### In Node: install a WebRTC implementation

Node has no `RTCPeerConnection`. Install one and set the three globals before you connect (a browser needs none of this):

```sh
npm install node-datachannel
```

```js
import { RTCPeerConnection, RTCSessionDescription, RTCIceCandidate } from 'node-datachannel/polyfill'

Object.assign(globalThis, { RTCPeerConnection, RTCSessionDescription, RTCIceCandidate })
```

**A failed negotiation does not reject by default.** `connectToPeer()` on a `createMeshNode()` node logs `peer-node:transport:negotiation-failed` (through `onLog`) and resolves with a session whose `transport` is `null`; `sendTo()` on it then throws `... has no transport.send`. Without the globals above, that is what every WebRTC connection does in Node. Check `session.transport`, or use [`createLeanMeshNode()`](#entry-points), which rejects instead.

```js
const session = await node.connectToPeer(otherPodId, { webrtc: otherPodId })
if (!session.transport) throw new Error('no transport to ' + otherPodId)
```

A dial waits 15 s for the answer and 15 s for the channel by default (`answerTimeoutMs` and `openTimeoutMs` in the third argument). A page that comes up, or is reloaded, in the meantime and only listens gets an offer again when the signalling server says that it is there: only if it had answered before, or the server had said that it was not there, so an offer does not arrive twice at a page that already has it. That needs a server that announces peers (the signalling server of `browsermesh-servers` does, unless `PEER_DISCOVERY=none`; its relay server does not) and a transport with `onPeerRegistered()` and `onPeerAbsent()`, such as `browsermesh-pod`'s `WebSocketTransport`; without them, dial again. The server also does not announce a page whose new connection replaces one that it still has, which can happen in authenticated mode. `answerTimeoutMs` is a hard limit: a dial does not go on past it, also when a fresh offer has just gone out. So a page that was away for more than about 8 s, and has `apps` before 0.37.0 or `pod` before 0.7.0, may be missed; give a longer `answerTimeoutMs`, or dial again. When the signalling server refuses this node, the dial goes on while the transport keeps trying; a transport that has given up for good (`refusal.final` of `browsermesh-pod`'s `WebSocketTransport`) ends it at once, with `code: 'REGISTRATION_REFUSED'` in the rejection of a lean node.

A call for a peer that a dial is under way for (with the same `connectionId`) joins that dial: both get the same connection. Each call keeps its own time limits, and the dial goes on until the last of them has ended. If the dial has not got on for 1.5 s, such a call also makes it offer again, so calling again when you know that the peer is back helps where no server announces it. Calls made in the same moment as the first do not: they count as one, with one offer.

It does reject when the connection was made and closed again before it was open, with `code: 'CONNECTION_CLOSED_EARLY'`: the other node refused it (its link admission is full, for example), or a side did not prove its identity (`error.bindingFailure` then says why, else it is `null`). If the WebRTC stack closed it by itself, the dial makes one more attempt first; node-datachannel does that now and then, and also when the other node refuses the connection. No session stays, so `hasActiveSession()` is `false`. An answer that is refused because its signature does not verify makes no connection, so it still resolves with `transport: null`. If this node was connected to that peer already and the new dial gets no answer, the connection from before is used on: `sendTo()` works again once the dial has failed (not while it is under way).

- **A fresh identity on every call**, unless you pass `identityManager` (one that already holds the identity, for example backed by `core`'s `IndexedDBIdentityStorage`) and `identity: { podId }`.
- **WebRTC identity binding is on by default.** Each side proves its pod key over the DTLS fingerprints, and nothing a peer sends is delivered before its proof verified. A peer on `transport` older than 0.6.0 sends no proof and is closed after `webrtcBindingTimeoutMs` (10 s) with `peer:binding-failed`. `webrtcAllowUnboundPeers: true` accepts such peers, unverified. `webrtcIdentityBinding: false` turns it off.
- **No ICE servers by default.** Pass `iceServers` for peers on different networks; see [Transport](services.md#ice-servers-none-by-default).
- **Sealed links are opt-in**: `wsh: { relays: ['wss://relay.example/'] }` carries links on wsh sessions (needs `@johnhenry/wsh`), and `wsh.require: true` never falls back to another transport. The registry decides who may link: grant `mesh:link:connect`. Then `node.connectToPeer(otherPodId, { wsh: otherPodId })`.
- **`admission`** (opt-in) holds a link from an unknown peer in a restricted state, capped and with a deadline, talking to one handler you supply, until it is promoted or closed. `decide` returns `'allow'`, `'deny'` or `'restrict'`.
- **`realm`** (opt-in, needs `@johnhenry/browsermesh-realm`) makes the node host and join one realm; see [realms](more.md#realm).

## Access control: the registry

`node.registry` is a `PeerRegistry`. Everything in this family that asks "may this peer do that" asks it, and the default answer is no.

```js
registry.grantCapabilities(peerPodId, ['protocol:mcp:open', 'files:*:read'], { expiresAt })
registry.checkAccess(peerPodId, 'files:docs', 'read')   // { allowed: true }: matched the scope files:docs:read
registry.onAccessChange(({ pubKey, kind }) => {})        // kind: 'revoked', 'expired', ...
```

`checkAccess()` returns an object, `{ allowed, ... }`, not a boolean: test `.allowed`. A scope is matched segment by segment, and `*` stands for exactly one segment. A grant with `expiresAt` is announced when it runs out, as a revocation is, and everything that holds a grant open follows those events: relayed connections, protocol channels, WebSocket sessions, wsh links. Access ends when the grant does.

Realm grants are a second source, unioned with the operator's, and honoured only for the realms and roles the host's `realmPolicy` lists. They always expire and are never persisted.

## Channels: what other protocols ride on

Three layers, each on the one below:

- **`createMeshChannelService()`**: a message layer on one link per peer. Requests in both directions, `notify`, progress and cancel per request, native `Uint8Array` values, a negotiated maximum message size, and credit-based flow control, so a reader that stops reading stops the sender. It authorises nothing itself; a handler gets the caller's verified key as `ctx.peer`.
- **`createMeshProtocolService()`**: named, authorised protocols on a channel. A server calls `serveProtocol(name, handler)`, a client calls `openProtocol(peer, name)`, and opening needs the scope `protocol:<name>:open`. Default deny. A channel is closed the moment its grant is revoked.
- **`createStreamLayer(channel, { window, maxStreamBytes, authorize, maxViolations })`**: bodies larger than one message, bounded, backpressured and cancellable. `createRootAuthorizer()` (or `service.api.rootAuthorizer(protocol, { actions })`) adds per-root scopes, `<protocol>:<root>:<action>`, checked on every request.

```js
const protocols = attachService(node, undefined, createMeshProtocolService()).api
protocols.serveProtocol('counter', (channel) => {
  channel.onRequest('add', ({ n }) => ({ total: (total += n) }))
})
node.registry.grantCapabilities(peerPodId, ['protocol:counter:open'])

// the other pod
const channel = await theirProtocols.openProtocol(node.podId, 'counter')
await channel.request('add', { n: 2 })
```

[`ingress`](ingress.md) (protocol `http`), [`egress`](egress.md) (`egress`), [`mcp`](mcp.md) (`mcp`) and [`objects`](more.md#objects) (`objects`) are all protocols on this seam, so each is off for a peer until that peer is granted its `protocol:<name>:open` scope.

## Hosted pods

`createPodHostService({ driver, resource, auditChain })` serves the [pod host protocol](pod.md#hosted-pods-the-pod-host-protocol) to the mesh; `createPodHostClient({ peerNode })` drives it.

- Every verb is checked as `registry.checkAccess(peer, resource, verb)`: the scopes are `pod-host:spawn`, `pod-host:exec` and so on, and each is independent. A denial answers `EACCES` and is audited.
- **A pod belongs to the requester that spawned it.** `send`, `exec`, `snapshot`, `restore` and `drain` also need the requester to have spawned the pod through the service, or a grant on the pod itself (`pod-host/<pod name>:drain`). Ownership is held in memory: after the host restarts, its pods have no owner.
- A requester with `pod-host:status` or `pod-host:list` can see other requesters' pods under the same resource, with `env` values and input redacted. Give tenants separate resources (`resource: 'pod-host:tenant-a'`).
- `describe()` is not gated: a peer has to be able to find out a host exists before asking for a grant.

Around it: `createPodSupervisor()` restarts pods by policy for as long as its process runs, `planPlacement()` chooses a host, `createPodHostRouter()` projects the verbs onto `mesh://` routes, and `createPodHostGatewayHandler()` is a web-standard HTTP handler for callers outside the mesh. The gateway is itself a mesh peer, so the host sees the gateway's key and not the outside caller's. The command line for all of this is [meshctl](meshctl.md).

## Defaults that changed

- **`createProxyHandler()` throws at construction** unless given `checkAccess` or `public: true`, and answers 403 to a caller `checkAccess` does not allow (0.18).
- **`ServerSharing` refuses every peer request when it has no registry.** A request needs `server-share:<name>:request`.
- **`MeshRouter` refuses unsigned routed envelopes** by default.
- **WebRTC identity binding** is on in `createMeshNode()`, as above.

## Mesh-native storage: CloudStorage and MeshKv

`CloudStorage` is a genuine S3-like object store with **no server anywhere** — data lives in each participating peer's own IndexedDB, replicated peer-to-peer over WebRTC:

```js
import { CloudStorage } from '@johnhenry/browsermesh-apps'

const store = new CloudStorage({ bucket: 'my-bucket', node: peerNode, founder: peerNode.podId })
await store.becomeAdmin()
await store.grant(otherPeer.podId, ['read', 'write'])
await store.put('key', data, { contentType: 'text/plain' })
const bytes = await store.get('key') // resolves once synced from any granted peer
```

Content is chunked (128 KiB) and encrypted (AES-256-GCM) before it's ever written to disk or sent over the wire; a signed, replicated grant-log handles multi-peer authorization (no wildcard-peer grant exists — every reader needs an explicit grant); `put()` never blocks or throws on an offline replica, returning `{durability: 'local-only'|'replicated', reason}` instead (`'replicated'`: a replica has the data and finds the object). `MeshKv` is the same CRDT/ACL machinery without chunking or encryption, for small, low-sensitivity shared state: every change sends the whole store to each watching peer, in pages when it is large. One value over about 260,000 bytes does not fit a message over WebRTC and is not sent (`mesh-kv:broadcast-failed` in `onLog`); the others are.

A joining peer passes the pod id of the peer that created the bucket or store: `new CloudStorage({ bucket, founder, node })`, with both values from the invite (`await store.founder()` on the creator). Without `founder` it takes the first one it hears of. See [Joining a bucket](../../packages/browsermesh-apps/README.md#joining-a-bucket-pass-the-founder).

### More than one admin

Since `apps` 0.35.0, `grant()` also tells the other admins, in the background. Admins compare a short digest of their logs when they connect, and each fetches only what it lacks, so one that was away hears of the grants it missed. Before, an admin could refuse the changes of a peer that another admin had let in.

These events tell an admin that something did not work out:

| Event | When | What to do |
| --- | --- | --- |
| `cloud-storage:admin-not-told` (`{ bucket, to, neverAnswered }`), `mesh-kv:admin-not-told` (`{ storeId, to, neverAnswered }`) | The logs of this admin and the connected admin `to` could not be made the same after several tries. It comes once for each connection. The next try is when `to` connects or sends a message, or when something is granted | With `neverAnswered: true` nothing has ever come back from `to`: check that it has opened the store, with `founder`, and that it runs `apps` 0.32.0 or later. Else check that it still has the store open |
| `cloud-storage:grant-held-back`, `mesh-kv:grant-held-back` (since 0.39.0) | A grant does not count: the admin that made it did not know that another one had revoked the same. Also for a `grant()` right after the start, before the logs of the others have come, or of what this admin itself had revoked before its page was loaded again | Call `grant()` again if the access is meant, or `revoke()` if the revocation should hold. Once is enough |
| `cloud-storage:revocation-overridden`, `mesh-kv:revocation-overridden` | Another admin, who knew of your revocation, has granted the same again. The peer has access again | Call `revoke()` again if the revocation should hold |
| `cloud-storage:revocation-ignored`, `mesh-kv:revocation-ignored` | You had been removed as an admin and did not know it yet, so your revocation does not count | Ask an admin to revoke |

The revocation events cover only what was revoked since the store was opened. After a reload nobody is told of those; `grant-held-back` comes again. With `createGrantLogService()` directly, their names start with `grant-log:`.

Update all admins of a bucket or store to 0.39.0 together. Before, the clocks decided: a grant by an admin whose clock was ahead could give a revoked peer its access back. See [the README](../../packages/browsermesh-apps/README.md#cloudstorage-bucket-authorization-and-key-distribution) for what happens with an earlier release among them.

No event does not mean that every admin has the grants. Before `apps` 0.36.0 a store reported an admin that was not told only to `onLog`, and said nothing of one that had never answered.

```js
const store = new CloudStorage({ bucket, founder, node })
store.on('cloud-storage:admin-not-told', ({ to, neverAnswered }) => {
  console.warn('not told:', to, neverAnswered ? '(has never answered)' : '')
})
store.on('cloud-storage:revocation-overridden', ({ pubKey, scopes, by }) => {
  console.warn(pubKey, 'has', scopes, 'again, granted by', by)
})
```

A node that is not known as an admin and offers its log can get a short answer. It learns from it that this node uses the grant log of that resource, and whether this node has no log yet or is getting records. It learns nothing about what is in the log.

### How many objects

A bucket is meant for up to about 10,000 objects: each change writes the whole list of them. For more, use several buckets. With `apps` 0.35.0 and `sync` 0.6.0 a change takes about half the computing time, because the list is read again only if another tab has written since.

## Serverless: static sites and functions across peers

A site's static assets and serverless functions are served by whichever granted peer answers first, not by one browser tab:

```js
import { createStaticHandler, createSiteMeshRpcService, createServerlessFetchRouter } from '@johnhenry/browsermesh-apps'

const staticHandler = createStaticHandler({ store: cloudStorageBucket, public: true, spaFallback: true })
attachService(peerNode, network, createSiteMeshRpcService({ staticHandler }))
```

Requests route static, then functions, then proxy; the first non-null response wins. The function-execution backend is intentionally pluggable and, for the light/default tier, built on `@johnhenry/andbox`'s Worker-isolated JS runtime — **not an adversarial-code sandbox** (Worker-global `fetch`/`WebSocket` are reachable regardless of granted capabilities), appropriate for a site operator's own functions, never arbitrary third-party code. One fresh sandbox is created per invocation and never pooled: concurrent inbound requests are real, and andbox's own Worker-realm sharing plus a timeout-triggered hard-kill can otherwise take down an unrelated concurrent call. A `SiteRegistry` handles multi-peer load-balanced routing (first-fit/round-robin/load-balanced), admin-designated the same way `CloudStorage`'s replica peers are — never auto-discovered.

**Same origin as your app.** `createServerlessFetchRouter()` (and `MeshFetchRouter` in `browsermesh-discovery`, which it returns) answers `mesh://` and `*.mesh.local` requests inside your app's own service worker. That is addressing, not isolation: a peer's HTML or script that your page then renders runs with your app's origin (its storage, cookies and service worker). Route only sites you trust as much as your own code this way, and serve an untrusted peer's site from a separate origin. See [the security reference](../security.md#service-worker-routing-mesh-meshlocal).

## Sending to peers: wire format, the bulk lane, and `broadcast()`

**What goes on the wire.** A real transport (`RTCDataChannel`, `WebSocket`) carries only strings and binary. `PeerNode.sendTo(pubKey, envelopeObject)` and `ctx.sendTo()` hand the transport an object; the transports in `@johnhenry/browsermesh-transport` encode it as JSON text (strings and binary go out unchanged — see [`encodeWireData()`](services.md#what-send-puts-on-the-wire)), and a service receives it back as the parsed object through `ctx.onIncomingData()`. That parse accepts either form, so it works for transports that deliver text and for in-process nodes that pass objects. `PeerNode.onIncomingData()` is the raw bus: it hands subscribers exactly what the transport delivered, so a direct subscriber that wants objects should parse JSON-object text itself. If you write your own transport, make `send()` follow the same rule — forwarding an object to `RTCDataChannel.send()` turns it into the text `"[object Object]"` with no error.

**The bulk lane.** The WebRTC transport opens a second, unordered `mesh-bulk` data channel so a large payload does not sit in front of control traffic. Select it per send:

```js
await peerNode.sendTo(pubKey, envelope, { channel: 'bulk' })             // PeerNode
await ctx.sendTo(pubKey, 'chunk-response', payload, { channel: 'bulk' }) // MeshService ctx
```

`channel` is `'control'` (the default; the transport is then called exactly as before) or `'bulk'`; anything else throws a `TypeError`. It reaches the transport as `send(data, { channel })`. A transport with no bulk lane ignores the option, and the WebRTC transport falls back to its control channel when the bulk channel is not open, so the same code works against an older peer. The chunk-carrying services — chunk replication (`chunk-push`, `chunk-fetch-response`) and the torrent service (`chunk-response`) — already send on the bulk lane; requests and acknowledgements stay on control.

**Sending to everyone.** `PeerNode.broadcast(data, { channel, exclude, concurrency })` sends to every connected peer — one send per peer, at most `concurrency` (default 8) in flight. A peer whose send fails does not stop the others: errors are collected, never thrown.

```js
const { sent, failed } = await peerNode.broadcast({ type: 'hello' }, { exclude: [somePubKey] })
// sent: ['pk1', 'pk2'], failed: [{ pubKey: 'pk3', error: 'Data channel not open' }]
peerNode.on('broadcast', ({ sent, failed }) => { /* fires after each fan-out */ })
```

`exclude` is an array, a `Set`, or a `(pubKey) => boolean` predicate.

**Wiring payments, consensus, migration, and group keys.** `PaymentRouter`, `ConsensusManager`, `MigrationEngine` (`@johnhenry/browsermesh-sync`), and `GroupKeyManager` (`@johnhenry/browsermesh-core`) each take a host-supplied `wireTransport(broadcastFn, subscribeFn)`. `createPeerNodeTransport(peerNode)` builds that pair from a `PeerNode`:

```js
import { createPeerNodeTransport } from '@johnhenry/browsermesh-apps'

const { broadcastFn, subscribeFn } = createPeerNodeTransport(peerNode)
paymentRouter.wireTransport(broadcastFn, subscribeFn)
consensus.wireTransport(broadcastFn, subscribeFn)
```

Messages travel as `{ type: <wire type>, payload, from }`. The `fromPodId` a handler receives is the peer the message actually arrived from, not the envelope's own `from` field, which a remote peer could set to anything. `broadcastFn` never rejects, so it is safe to call fire-and-forget.

## Service factories

Besides the channel, pod-host and torrent services above, these factories make services for `attachService(peerNode, network, factory(options))`. "Registry check" is what the service itself asks `registry.checkAccess()` about an inbound peer, as resource and action; grant it as `resource:action`. A dash means the service makes no registry check of its own.

| Factory | What it does | Registry check |
| --- | --- | --- |
| `createMeshRoutingService` | multi-hop routing, and server sharing when you pass `fetchFn` | shared server: `server-share:<name>`, `request`; routed envelopes are checked by signature |
| `createSwarmService` | SWIM membership, leader election, task hand-off | `swarm`: `join`, `submit-task` |
| `createOrchestratorService` | remote exec, deploy and drain | `orchestrator`: `exec`, `deploy`, `drain` |
| `createAgentSwarmService` | dispatches subtasks to peers' agents (needs `agentProxy`) | `agent-swarm`: `execute` |
| `createComputeService` | runs compute chunks for peers | `compute`: `execute` |
| `createVerificationService` | runs verification jobs for a quorum | `verification`: `execute` |
| `createTerminalService` | remote command execution (needs a `shell`) | `terminal`: `execute` |
| `createFileShareService` | file read, write and delete (needs `fs` to host) | `files`: `read`, `write`, `delete` |
| `createEscrowService` | escrow contracts between peers | `escrow`: `create`; then `escrow:<contractId>` per operation |
| `createMeshKvService` | replicated key-value store (needs `storeId`) | `kv:<storeId>`: `write` |
| `createManifestSyncService` | syncs a bucket's manifest (needs `bucketId`, `cloudStorageBackend`) | `s3:<bucketId>`: `write` |
| `createChunkReplicationService` | pushes and fetches a bucket's chunks (needs `bucketId`, `cloudStorageBackend`) | `s3:<bucketId>`: `write` to push, `read` to fetch |
| `createGrantLogService` | replicates signed grant records (needs `resource`) | - (a record takes effect only if signed by an admin of the resource) |
| `createKeyDistributionService` | hands a resource's key to members | - (a delivery must be signed by a key that holds a grant on the resource) |
| `createMeshWebSocketService` | `WebSocket`-shaped sessions | `accessResource`: `connect`, when you set it; otherwise `onConnection` decides, and with neither every session is refused |
| `createChatService` | peer chat, optionally signed (`signFn`, `verifyFn`) | - |
| `createMarketplaceNetworkService` | answers marketplace searches (needs `marketplace`) | - |
| `createTimestampService` | collects witness timestamps | - |
| `createQuotaReportingService` | records peers' usage reports (needs `enforcer`) | - |
| `createIpfsService` | mesh-local content store; no wire protocol | - |
| `createHealthMonitorService` | heartbeats and failure escalation | - |
| `createMeshKeepaliveService` | transport health checks per connected peer | - |

Options and the `api` each returns are in the [package README](../../packages/browsermesh-apps/README.md) and source comments.

## Torrent service: durable stores, authorization, and serve limits

`createTorrentService()` distributes content in SHA-256-addressed pieces: a downloader fetches each piece from whichever peer holds it, and a finished downloader becomes a seeder. By default everything is in memory and open to any peer that knows the magnet URI. These options change that; all are optional.

```js
import { createTorrentService, attachService } from '@johnhenry/browsermesh-apps'
import { IndexedDBChunkStore } from '@johnhenry/browsermesh-sync'

const torrent = attachService(peerNode, undefined, createTorrentService({
  // Durable pieces and manifests: a seeder that reloads keeps serving.
  chunkStore: new IndexedDBChunkStore({ dbName: 'my-app-pieces' }),
  manifestStore: myManifestStore,
  // Who may fetch what. Return true to allow; false, a throw, or anything else denies.
  authorize: async (fromPubKey, { kind, magnetURI, infoHash, cid, chunkCid }) =>
    registry.checkAccess(fromPubKey, `share:${cid}`, 'read').allowed === true,
  maxConcurrentServes: 16,                // chunk-responses in flight, all peers (0 = unlimited)
  maxConcurrentServesPerPeer: 4,          // ... per requesting peer
  maxBytesPerPeerPerSec: 4 * 1024 * 1024, // served-bytes budget per peer (default 0 = unlimited)
  maxAnnouncesPerPeerPerMinute: 30,       // inbound announces accepted per peer
}))

await torrent.api.ensureLoaded() // after a reload: also restores listTorrents()
const info = await torrent.api.seed('some text') // strings are UTF-8 encoded
```

- **`chunkStore`** is any object with `save(cid, bytes)`, `get(cid)`, `has(cid)`, and `remove(cid)`, each sync or returning a Promise. The in-memory `ChunkStore` and the IndexedDB-backed `IndexedDBChunkStore`, both from `@johnhenry/browsermesh-sync`, fit.
- **`manifestStore`** is `{ get(magnetURI), set(magnetURI, manifest), delete(magnetURI), entries() }` (sync or async). Each manifest is a small JSON-safe record. It is the index of what the node holds, and a node only serves pieces that one of its manifests lists, so persist both stores or neither. `TorrentManager` accepts the same two options (plus `chunkSize`).
- Stores you pass in belong to you: `destroy()` never clears them.
- **`authorize`** runs before every manifest and piece is served; only a strict `true` allows, so return `checkAccess(...).allowed` and not the object `checkAccess()` returns. A refused request gets exactly the reply an unknown one gets (`manifest: null` / `error: 'not-found'`), so a peer cannot probe what exists. `cid` is the SHA-256 hex CID of the whole content; `chunkCid` is set for `kind: 'chunk'`. Omitting `authorize` serves every peer, as before.
- Over a serve cap a requester is told `busy` and downloaders back off and retry. Caps and `authorize` never apply to the downloading side.
- Events: `torrent:chunk-served` and `torrent:chunk-received`, plus `torrent:request-denied` and `torrent:serve-busy`.

## Verify callbacks take the WebCrypto order too

Every signature check in browsermesh takes `(identity, signature, data)`, the same as `crypto.subtle.verify` and [`PodIdentity.verify()`](primitives.md#breaking-in-020-podidentityverify-takes-webcrypto-argument-order). That applies to the callbacks you hand to `apps`:

| Where | Callback shape |
| --- | --- |
| `PaymentChannel` `opts.verifyFn` | `(publicKey, signature, data) => boolean` |
| chat service / `PeerChat` `verifyFn` | `(fromPubKey, signature, data) => boolean` |
| `GrantLog` / key-distribution `wallet.verify` | `(publicKeyBytes, signature, data) => boolean` |
| `TimestampProof.verify(verifyFn)` and `identity.verify` on `TimestampAuthority` | `(signerPodId, signature, data) => boolean` |
| `Attestation.verify(verifyFn)` | `(podId, signature, resultHash) => boolean` |

**Breaking in apps 0.9.0:** `peer-timestamp` previously used `(signature, data, signerPodId)` and `Attestation.verify` used `(podId, resultHash, signature)`. Update those callbacks by swapping the arguments.

An old-order callback used to return `false` for every message, silently, because the library catches errors around callbacks. To make that loud, the `PaymentChannel`, chat, `GrantLog`, and key-distribution paths run a one-time self-test the first time a callback is used (the probe starts when the callback is passed in): the callback is called with a known-good Ed25519 test vector (RFC 8032, test 2) in the new order. If it rejects that but accepts `(publicKey, data, signature)`, a `TypeError` naming the new order is thrown from the call that used it (for example `channel.receive()` or `chat.receiveEnvelope()`), and every later call rejects the same way. A callback that accepts the new order, or that rejects both orders (for example because it looks keys up in a directory the test key is not in), is left alone. The self-test is skipped when `NODE_ENV` is `production`. Because the test vector is fed to your callback once, a spy on `verifyFn` sees one extra call with `Uint8Array` arguments. The `peer-timestamp` paths also throw a `TypeError` if the first argument is a 64-byte signature.

## Ledgers and escrow: four classes, four names

Two pairs of classes used to share a name, and one of each pair was unreachable. Each now has its own name on the root:

| Name | Model | Use it for |
| --- | --- | --- |
| `CreditLedger` | One pod, one balance: `credit`, `debit`, `transfer`, every change an immutable entry | A pod's own balance; what `PaymentRouter.getLedger()` returns |
| `MultiPartyCreditLedger` | One book, a balance per pod: `charge(podId, amount)`, `credit(podId, amount)`, `transfer(from, to, amount)` | A hub that keeps everyone's credits |
| `EscrowManager` | Contracts with conditions, disputes and timeouts. It moves funds through a ledger | Anything that actually holds credits |
| `SimpleEscrowBook` | A flat record: held, then released, refunded or expired. It moves **no** balance | What `PaymentRouter` keeps to mirror `ESCROW_CREATE` wire messages |

By default an inbound `ESCROW_CREATE` is only recorded; it debits nothing. To take real escrows from the wire, give the router a ledger hook: `router.attachEscrowLedger(createMultiPartyLedgerHook(ledger))`. The payer is then the authenticated sender, never a field of the message, and a repeat of the same escrow id is not charged twice.

Full reference: [packages/browsermesh-apps](../../packages/browsermesh-apps/README.md), and for building services on it [`building-mesh-services.md`](../../packages/browsermesh-apps/docs/building-mesh-services.md). The repository's [`examples/`](../../examples/README.md) run most of what is on this page. Every export, by name: [`docs/api/apps.md`](../api/apps.md).

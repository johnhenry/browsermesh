# browsermesh-apps

[![npm version](https://img.shields.io/npm/v/%40johnhenry%2Fbrowsermesh-apps.svg)](https://www.npmjs.com/package/@johnhenry/browsermesh-apps)
[![license](https://img.shields.io/npm/l/%40johnhenry%2Fbrowsermesh-apps.svg)](https://github.com/johnhenry/browsermesh/blob/main/packages/browsermesh-apps/LICENSE)

The application layer of browsermesh. Its main entry is `createMeshNode()`, which wires an identity, discovery and a transport into a booted node. Around it sit the protocol channel that the other service packages build on (`browsermesh-mcp`, `-objects`, `-ingress`, `-egress`), the access registry (`PeerRegistry`: default deny, every grant lives there), and the application modules in the [table below](#modules): marketplace, chat, payments, compute and orchestration, storage and agent tools. The root and 11 subpaths are 12 [entry points](#entry-points).

## Contents

- [Install](#install)
- [Quick start](#quick-start)
- [Entry points](#entry-points)
- [Modules](#modules)
- [GPU compute](#gpu-compute)
- [Connecting a real mesh node: `createMeshNode()`](#connecting-a-real-mesh-node-createmeshnode)
  - [TURN server configuration](#turn-server-configuration)
- [Meeting through a tracker, without a signalling server: `createMeshNode({ rendezvous })`](#meeting-through-a-tracker-without-a-signalling-server-createmeshnode-rendezvous-)
- [Sealed, key-authenticated links: `createMeshNode({ wsh })`](#sealed-key-authenticated-links-createmeshnode-wsh-)
- [Link admission: holding an unknown peer on a restricted link](#link-admission-holding-an-unknown-peer-on-a-restricted-link)
- [Realms: `createMeshNode({ realm })`](#realms-createmeshnode-realm-)
- [Sharing a `VirtualNetwork` with specific peers: mesh relay](#sharing-a-virtualnetwork-with-specific-peers-mesh-relay)
- [Sharing a local HTTP server: `ServerSharing`](#sharing-a-local-http-server-serversharing)
- [Access control: scopes and grant lifetimes](#access-control-scopes-and-grant-lifetimes)
- [CloudStorage bucket authorization and key distribution](#cloudstorage-bucket-authorization-and-key-distribution)
- [CloudStorage: the ergonomic SDK](#cloudstorage-the-ergonomic-sdk)
- [Torrent service: durable stores, authorization and serve limits](#torrent-service-durable-stores-authorization-and-serve-limits)
  - [Downloading: `onManifest`, `onProgress`, concurrency, bounds](#downloading-onmanifest-onprogress-concurrency-bounds)
  - [Using real WebTorrent](#using-real-webtorrent)
- [Ledgers and escrow: which class is which](#ledgers-and-escrow-which-class-is-which)
- [Putting it all together: sync + kernel-gated mesh + relay on one connection](#putting-it-all-together-sync--kernel-gated-mesh--relay-on-one-connection)
- [Sending to peers: wire format, the bulk lane and `broadcast()`](#sending-to-peers-wire-format-the-bulk-lane-and-broadcast)
- [Message channel: `createMeshChannelService`](#message-channel-createmeshchannelservice)
- [Protocol channels, streams and per-root authorisation](#protocol-channels-streams-and-per-root-authorisation)
- [`fetch()`/`WebSocket`-shaped mesh access: `browserMeshFetch` and `BrowserMeshWebSocket`](#fetchwebsocket-shaped-mesh-access-browsermeshfetch-and-browsermeshwebsocket)
  - [`browserMeshFetch`](#browsermeshfetch)
  - [`BrowserMeshWebSocket`](#browsermeshwebsocket)
- [LLM tool-calling: `BrowserToolRegistry` and `createAgentRuntime`](#llm-tool-calling-browsertoolregistry-and-createagentruntime)
  - [IoT tools (opt-in)](#iot-tools-opt-in)
- [Verify argument order (caller-supplied callbacks)](#verify-argument-order-caller-supplied-callbacks)
- [Runtime classes and placement lanes](#runtime-classes-and-placement-lanes)
- [Pod host service: spawning and controlling hosted pods](#pod-host-service-spawning-and-controlling-hosted-pods)
- [Pod supervisor](#pod-supervisor)
- [Pod placement planner](#pod-placement-planner)
- [Pod host over mesh:// and the HTTP gateway](#pod-host-over-mesh-and-the-http-gateway)
- [Provenance](#provenance)
- [TypeScript](#typescript)
- [License](#license)

## Install

```bash
npm install @johnhenry/browsermesh-apps @johnhenry/browsermesh-pod @johnhenry/browsermesh-primitives @johnhenry/browsermesh-sync
```

Needs Node 26 or later. `@johnhenry/browsermesh-pod`, `-primitives` and `-sync` are required peer dependencies. The others are optional peers, each needed only by the modules that import it, so install the ones you use:

| Optional peer | Needed for |
| --- | --- |
| `@johnhenry/browsermesh-core` | the peer registry's parts (`MeshPeerManager`, `TrustGraph`, `MeshACL`), the node, key distribution, hardening and keepalive; the quick start below uses it |
| `@johnhenry/browsermesh-transport` (`>=0.16.0 <1.0.0`) | `createMeshNode()` over WebRTC or a sealed wsh link (0.16.0 is the first release that says for each connection whether the peer has proven its identity) |
| `@johnhenry/browsermesh-discovery` | discovery in `createMeshNode()`, the DHT and swarm modules, `createServerlessFetchRouter()` |
| `@johnhenry/browsermesh-netway` | the relay, marketplace, mesh KV, CloudStorage and quota modules |
| `@johnhenry/browsermesh-kernel` | the kernel-gated mesh capability |
| `@johnhenry/browsermesh-realm` | `createMeshNode({ realm })` |
| `@johnhenry/andbox` | the sandboxed serverless executor |

### In a browser

The package runs in a page, with a bundler or with an import map. A few functions need an optional peer at once, not after an `await`. Node finds it by itself; a page imports it first, once:

| Before you use | Import |
| --- | --- |
| `CloudStorage`, `createCloudStorageBackend()`, `createMeshRelayBackend()` | `import '@johnhenry/browsermesh-apps/peers/netway'` |
| `createMeshDht()`, `createSwarmService()`, `createServerlessFetchRouter()` | `import '@johnhenry/browsermesh-apps/peers/discovery'` |

`createMeshNode()` does the second one itself. Without the import, the function throws an error that names the line to add. Only a page that has the line loads that peer.

## Quick start

Two nodes in one process, on a bus that stands in for a real transport. Bob serves a protocol named `echo`; Alice can open it only because Bob's registry granted her `protocol:echo:open`. This is the seam `browsermesh-mcp`, `-objects`, `-ingress` and `-egress` are written against. A real node comes from [`createMeshNode()`](#connecting-a-real-mesh-node-createmeshnode), and [`examples/`](https://github.com/johnhenry/browsermesh/tree/main/examples) has runnable demonstrations of the modules below.

```js
// runnable
import { PodIdentity } from '@johnhenry/browsermesh-primitives'
import { MeshPeerManager, TrustGraph, MeshACL } from '@johnhenry/browsermesh-core'
import { attachService, createMeshProtocolService, PeerRegistry, protocolScope } from '@johnhenry/browsermesh-apps'

// Two in-process nodes joined by a bus that carries JSON text, as a real transport does.
const nodes = new Map()
async function createNode() {
  const { podId } = await PodIdentity.generate()
  const listeners = new Set()
  const node = {
    podId,
    onIncomingData: (cb) => { listeners.add(cb); return () => listeners.delete(cb) },
    sendTo: async (to, data) => {
      const text = JSON.stringify(data)
      queueMicrotask(() => { for (const cb of nodes.get(to).listeners) cb(podId, text) })
    },
    listeners,
    registry: new PeerRegistry({ localPodId: podId, peerManager: new MeshPeerManager({}), trustGraph: new TrustGraph(), acl: new MeshACL({ owner: podId }) }),
  }
  nodes.set(podId, node)
  return node
}
const [alice, bob] = [await createNode(), await createNode()]
const aliceService = attachService(alice, undefined, createMeshProtocolService()).api
const bobService = attachService(bob, undefined, createMeshProtocolService()).api

// Bob serves a protocol named "echo"; opening it needs the scope protocol:echo:open (default deny).
bobService.serveProtocol('echo', (channel) => channel.onRequest('say', ({ text }) => ({ heard: text })))
bob.registry.grantCapabilities(alice.podId, [protocolScope('echo')])

const channel = await aliceService.openProtocol(bob.podId, 'echo')
console.log(await channel.request('say', { text: 'hello' }))   // { heard: 'hello' }
```

## Entry points

Every export, with its kind, signature and source file, is listed in the [generated API index](https://github.com/johnhenry/browsermesh/blob/main/docs/api/apps.md).

| Import | What it is |
| --- | --- |
| `@johnhenry/browsermesh-apps` | everything: `createMeshNode()`, the registry, the services and the modules in the table below |
| `.../compat` | `BrowserTool` and `BrowserToolRegistry`, the tool base class an agent loop dispatches through |
| `.../mesh-rpc` | bounded request and response RPC over a mesh service |
| `.../mesh-channel` | the message-oriented duplex channel (requests both ways, progress, cancel, credit-based flow control) |
| `.../protocol-channel` | named, authorised protocols on a channel link: the seam layered protocols are written against |
| `.../protocol-stream` | bodies larger than one message, bounded, backpressured and cancellable |
| `.../protocol-roots` | per-root authorisation for a protocol with named roots |
| `.../channel-advertisement` | say, and learn, which protocols a peer serves without opening a link |
| `.../mesh-fetch` | `fetch()`-shaped access to a peer |
| `.../mesh-service` | `attachService` and `MeshService`, the attach convention |
| `.../lean-node` | `createLeanMeshNode`: the smallest connected node, for a page that reaches one pod (about a megabyte less than the root) |
| `.../peer-registry` | `PeerRegistry` on its own |
| `.../peers/netway`, `.../peers/discovery` | for a browser: make an optional peer available to the functions that need it at once (see [In a browser](#in-a-browser)) |

## Modules

| Module | Key Exports |
|--------|-------------|
| apps | `AppRegistry`, `AppStore`, `AppRPC`, `AppEventBus` |
| marketplace | `Marketplace`, `MarketplaceIndex`, `ServiceListing` |
| chat | `MeshChat`, `ChatRoom`, `ChatMessage` |
| payments | `PaymentChannel`, `CreditLedger` (single-owner), `SimpleEscrowBook`, `PaymentRouter` (see [Ledgers and escrow](#ledgers-and-escrow-which-class-is-which)) |
| quotas | `QuotaManager`, `QuotaEnforcer` |
| resources | `ResourceRegistry`, `ComputeRequest`, `ResourceScorer`, `JobQueue` |
| gpu | `TrainingOrchestrator`, `GpuProbe`, `GradientAggregator` |
| scheduler | `MeshScheduler`, `TaskQueue` |
| consensus | `ConsensusManager`, `Proposal`, `Ballot` |
| orchestrator | `MeshOrchestrator` + meshctl BrowserTool subclasses |
| mesh-orchestrator | `createOrchestratorService` (`MeshService` wrapper: real, gated wire dispatch for `execOnPod`/`deploySkill`/`drainPod`, ungated local aggregation for `listPods`/`getPodStatus`/`topPods`) |
| compat | `BrowserTool`, `BrowserToolRegistry` (base class + registry an LLM-drivable agent loop dispatches tool calls through) |
| agent-runtime | `createAgentRuntime` (the LLM tool-calling dispatch loop: bring-your-own `llmFn`, real registry-backed tool execution) |
| mesh-orchestrator-tools | `registerOrchestratorTools`, `createOrchestratorToolRegistry` (wires the 15 real `Meshctl*Tool`s into a `BrowserToolRegistry` against a real, attached `MeshOrchestrator`) |
| audit | `AuditChain`, `AuditStore`, `detectFork`, `buildMerkleRoot` |
| visualizations | `TopologyLayout`, `TrustGraphLayout`, `TrustHeatmap` |
| devtools | `MeshInspector`, `MeshInspectTool` |
| tools | `registerMeshTools` + stream/file/DHT/GPU BrowserTool subclasses; the IoT tools register only when you pass an IoT bridge (see [IoT tools](#iot-tools-opt-in)) |
| peer-agent | `AgentHost`, `AgentClient`, `bridgePeerAgent` |
| peer-agent-swarm | `AgentSwarmCoordinator` |
| peer-chat | `PeerChat` |
| peer-compute | `FederatedCompute`, `FederatedJob` |
| peer-encrypted-store | `EncryptedBlobStore` |
| peer-escrow | `EscrowContract`, `EscrowManager` |
| peer-files | `FileHost`, `FileClient` |
| peer-health | `HealthMonitor`, `AutoMigrator` |
| peer-ipfs | `IPFSStore` (also exported as `MeshLocalCidStore`): a mesh-local content-addressed store. CIDs are SHA-256 hex digests, not IPFS CIDs, and nothing talks to the IPFS network |
| peer-node | `PeerNode` |
| peer-node-transport | `createPeerNodeTransport` |
| peer-payments | `MultiPartyCreditLedger`, `WebLNProvider` |
| peer-registry | `PeerRegistry` |
| peer-join-gate | `createOfferingJoinGate`, `createJoiningJoinGate` (opt-in held join: the offering side approves, the joining side keeps, nothing is added to the registry until both; an approval not kept in 5 minutes runs out; either side can leave. State machines with an injected clock, no UI, no wire) |
| peer-routing | `MeshRouter` (routed envelopes carry the originator's signature, verified by each hop and by the recipient), `ServerSharing` |
| peer-services | `ServiceAdvertiser`, `ServiceBrowser` |
| peer-terminal | `TerminalHost`, `TerminalClient` |
| peer-timestamp | `TimestampAuthority`, `TimestampProof` |
| peer-torrent | `TorrentManager` |
| mesh-torrent | `createTorrentService` (swarm piece exchange as a `MeshService`; injectable durable stores, `authorize` hook, serve caps) |
| peer-verification | `VerificationQuorum`, `Attestation` |
| marketplace-ui | `SkillMarketplace` |
| mesh-relay-host | `MeshRelayHost` |
| mesh-relay-backend | `createMeshRelayBackend` |
| mesh-service | `attachService`, `MeshService` (attach convention) |
| cloud-storage-backend | `createCloudStorageBackend` |
| grant-log | `GrantLog`, `createGrantLogService` |
| key-distribution | `createKeyDistributionService` |
| manifest-sync | `createManifestSyncService` |
| chunk-replication | `createChunkReplicationService` |
| cloud-storage | `CloudStorage`, `CloudStorageNotFoundError` (the ergonomic S3-like SDK) |

## GPU compute

`GradientAggregator.aggregateGPU(device)` runs a real WGSL compute shader
(`src/gpu-kernel.mjs`) to aggregate submitted gradients when given a usable
`GPUDevice` -- one thread per output parameter index, covering both
`aggregate()`'s aggregation strategies (weighted `federated_avg`, unweighted
`sync_allreduce`/`async_parameter_server`) via a uniform flag. The compiled
shader module/pipeline is cached per-device.

It is entirely optional and degrades safely: called with no device, or a
device whose `limits.maxStorageBufferBindingSize` is too small for the
flattened gradient buffer, it falls back to the existing synchronous
`aggregate()` CPU implementation (wrapped in a resolved Promise). That
fallback is exercised unconditionally in `test/gpu.test.mjs` and needs no
GPU -- it is what keeps this package's normal `npm test` green everywhere,
including CI.

`TrainingOrchestrator` accepts an optional `{ gpuDevice }` constructor
option; when supplied, `handleGradientPush()` uses it once a job's
aggregator has every shard's gradient, and stores the result on the job
record (retrievable via `getJobResult(jobId)`, and included in
`getJobStatus()`'s return).

Coverage against a *real* WebGPU implementation (not just the fallback
branch) lives in `test/gpu-real-webgpu/kernel.test.mjs`, gated behind the
optional `webgpu` devDependency, run via `npm run test:real-gpu`
(`REQUIRE_WEBGPU=1 npm run test:real-gpu` to make an absent/non-functional
binding a hard failure rather than a silent skip -- see that file for the
full rationale, which mirrors `browsermesh-transport`'s `test:real-peer`
pattern).

**Headless CI finding**: this tier is deliberately **not** wired into CI
(see `.github/workflows/ci.yml`) -- run it locally/manually via
`npm run test:real-gpu`. Getting a real adapter/device at all took work: on
a bare `ubuntu-latest`-equivalent image with no GPU hardware,
`requestAdapter()` returns `null` -- Dawn's Vulkan backend has no ICD to
talk to at all (`libvulkan.so.1` isn't installed by default, so there's
nothing to even attempt a software fallback through). Installing
`libvulkan1` and `mesa-vulkan-drivers` (Mesa's `llvmpipe`/lavapipe software
rasterizer) does make a real adapter/device available headlessly, and the
shader's actual compute output (both the weighted and unweighted branches)
was verified correct against it, cross-checked against the CPU
`aggregate()` path -- confirmed on a local emulated approximation of that
environment.

But wiring that into an actual CI step and running it against this repo's
real GitHub-hosted `ubuntu-latest` runner surfaced a second problem the
local approximation didn't: a deterministic **native crash** inside the
`webgpu` binding itself, partway through the very first test, right as
`GPUBuffer.mapAsync()`'s cross-thread completion callback fires:

```
Fatal glibc error: pthread_mutex_lock.c:94 (___pthread_mutex_lock): assertion failed: mutex->__data.__owner == 0
```

That's a threading bug in `dawn.node`'s own native code (a pthread mutex
locked from the wrong owning thread), not in this package's WGSL or JS --
and it didn't reproduce locally, most likely because the local
approximation ran the same Ubuntu image under QEMU emulation, which serializes/
slows execution enough to mask a real-hardware timing race. There is no
JS-level try/catch that can turn a native process crash into a clean test
failure, let alone a graceful skip, so this tier cannot be safely made a
required CI check today. It stays a real, valuable, but local-only/manual
verification path until either the upstream binding fixes this, or a
different Node WebGPU binding is adopted.

## Connecting a real mesh node: `createMeshNode()`

`mesh-bootstrap.mjs`'s `createMeshNode(options)` is the composition root that
wires a real Ed25519 identity, discovery, and a real WebRTC transport
negotiator into a booted `PeerNode`. A minimal call needs only an injectable
signaling transport (see `signaling.mjs`) to relay WebRTC offer/answer/ICE
messages between peers:

```js
import { createMeshNode } from '@johnhenry/browsermesh-apps';

const node = await createMeshNode({
  signalingTransport, // a {send(msg), onMessage(cb)} bus -- see signaling.mjs
});
```

### Keeping an identity across reloads: `identity`

In Node, WebRTC needs an implementation: `npm install node-datachannel` and set `RTCPeerConnection`,
`RTCSessionDescription` and `RTCIceCandidate` on `globalThis` from `node-datachannel/polyfill`. Without it, `connectToPeer()`
on this node still resolves, with a session whose `transport` is `null`
([details](https://github.com/johnhenry/browsermesh/blob/main/docs/guide/apps.md#in-node-install-a-webrtc-implementation)).

By default `createMeshNode()` creates a fresh identity on every call. To keep
one key, give it a manager that holds the identity (for example one backed by
`IndexedDBIdentityStorage`, with the pod id remembered by your page) and name it:

```js
const node = await createMeshNode({
  signalingTransport,
  identityManager,                 // already holds the identity
  identity: { podId },             // adopt it; nothing is created
});
```

`options.identity` requires `options.identityManager` and throws if the pod id is
not in it. The adopted identity becomes the manager's default (that is what
`node.podId` reports). `label` is ignored when `identity` is given. Without the
option nothing changes.

### TURN server configuration

**WebRTC identity binding is on by default.** `createMeshNode()` wires the node's
identity into its WebRTC connections: each side proves possession of its pod key
over the DTLS fingerprints of the session descriptions it applied, so a
signalling server that swapped the descriptions is detected and the connection
is closed, and nothing a peer sends is delivered before its proof verified. A
peer on `@johnhenry/browsermesh-transport` older than 0.6.0 sends no proof: its
connection is closed after `webrtcBindingTimeoutMs` (default 10 s) with the
reason `timeout`. The caller's `connectToPeer()` rejects with
`... identity binding failed: timeout`, and the node emits
`peer:binding-failed` (`{ pubKey, transport, connectionId, reason }`) on either
side. To interoperate with such peers anyway, pass
`webrtcAllowUnboundPeers: true` (this node still proves itself; a peer that never
proves itself is accepted and what it sends is unverified; a proof that is sent
and does not verify still closes the connection). `webrtcIdentityBinding: false`
turns it off entirely.

**`webrtcSendBuffer` (off by default) holds frames instead of filling the
browser's send buffer.** `createMeshNode({ webrtcSendBuffer: { highWaterMark,
lowWaterMark?, maxQueuedBytes? } })` (bytes; also on `createLeanMeshNode`) is
passed to the node's `WebRTCMeshManager` as its `sendBuffer` option: a frame
goes to a data channel only while that channel's `bufferedAmount` is at or below
`highWaterMark`, later frames wait in order on this side, and sending resumes
when the channel fires `bufferedamountlow` (`lowWaterMark`, default 0). Without
the option nothing changes: every frame goes straight to `RTCDataChannel.send()`.
It stays off because it brings no lower latency (measured in #491); what it does is
keep the browser's own buffer small during a large burst.
It needs a `@johnhenry/browsermesh-transport` that has the `sendBuffer` option
(the release after 0.13.4); an older transport ignores it. See the transport
README for what the queue does when a channel closes or `maxQueuedBytes` is
reached.

**A page that goes away closes its connections** (`webrtcCloseOnPageHide`, on by default), so that its peers hear of a closed
tab at once and not after up to 30 s. `createMeshNode({ webrtcCloseOnPageHide: false })` turns it off. See
[`closeOnPageHide`](https://github.com/johnhenry/browsermesh/blob/main/packages/browsermesh-transport/README.md#when-the-page-goes-away-closeonpagehide)
for what it does not cover.

**Half-open inbound connections are bounded.** The standing offer handler of
`createWebRTCTransportFactory()` answers every inbound offer, but at most
`maxHalfOpenInbound` (default 64) inbound connections may be connecting (answered,
DataChannel not yet open) at once, and each may stay so for at most
`halfOpenTimeoutMs` (default 60 s) before it is closed. When one more offer
arrives the oldest unfinished connection is closed to make room, so a real peer is
never locked out by stale ones. A renegotiation offer for a connection that is
already open takes no slot. `Infinity` turns either bound off; the live numbers
are on the factory as `halfOpenInbound` (`max`, `timeoutMs`, `count`).
`createMeshNode()` passes both through: `createMeshNode({ maxHalfOpenInbound: 32,
halfOpenTimeoutMs: 30_000 })`. Leave them out and the defaults above apply;
a value the factory refuses (not a positive integer, or not a positive number)
throws a `TypeError` from `createMeshNode()`.

**Two peers dialling each other at once (glare) converge on one connection.**
When `connectToPeer()` has an offer out to a peer and an offer from that peer
arrives, one must give way, and both sides must agree which. The rule is *the
lower pod id's offer wins*: the other side drops its own offer, answers the
winner's, and its `connectToPeer()` resolves with the connection that opens
(about a second, not the answer timeout). Offers carry `glare: 1` so each side
knows the other follows the rule; an offer without it comes from a release that
always gives way, so against one this side's offer wins whatever the ids. A
winner whose offer may never have reached a peer that was not there yet sends
it again once, `GLARE_RESEND_MS` (1.5 s) after it ignored the peer's offer, if
no answer has come. Before this, each side answered the other's offer and
dropped its own, nothing was answered, and both dials ended in their timeouts.
An older peer that dials a newer one at the same moment is answered and linked
whatever the ids (its own `connectToPeer()` may report an answer timeout after
the link is up) and needs no change; two older peers behave as they did.

**One connection, one session; a session ends with its connection.** A peer that
starts over on a connection this side still holds is wired in once: the
negotiator keeps one transport adapter per connection and `PeerNode` one session
per transport object (before, each start added a session and every inbound
message was delivered once per session). The connection before goes on until the
new one may take its place ([a fresh offer on an open
connection](https://github.com/johnhenry/browsermesh/blob/main/packages/browsermesh-transport/README.md#a-fresh-offer-on-an-open-connection)),
and only then the node hears of the restart. When a transport that is finished
(`state === 'closed'`) reports its close, its session is no longer active
(`hasActiveSession`, `sendTo`), and `createMeshChannelService()` closes the link
to that peer (`transport-closed`) unless the peer has another active session. A
transport that drops and redials itself (a wsh link) keeps its session.

By default, `createMeshNode()` gathers **no ICE servers at all** (no STUN,
no TURN) -- host candidates only, which is enough for peers on the same LAN
and discloses nothing to a third party. That's fine for typical NAT, but
peers behind symmetric or restrictive NATs need a STUN and/or TURN server to
connect at all.

Pass standard `RTCIceServer`-shaped entries via `options.iceServers`:

```js
import { createMeshNode } from '@johnhenry/browsermesh-apps';
import { PUBLIC_STUN_SERVERS } from '@johnhenry/browsermesh-transport';

const node = await createMeshNode({
  signalingTransport,
  iceServers: [
    ...PUBLIC_STUN_SERVERS, // opt-in public STUN (see browsermesh-transport's webrtc.mjs)
    { urls: 'turn:turn.example.com:3478', username: 'alice', credential: 's3cr3t' },
  ],
});
```

`iceServers` is merged with `DEFAULT_ICE_SERVERS` via
`@johnhenry/browsermesh-transport`'s `mergeIceServers()` -- the same
extension point `webrtc.mjs` already exposes, reused here rather than
reimplemented:

- Omit the option, or pass `undefined`/`null`, to keep the default (no ICE
  servers).
- Pass a non-empty array (TURN and/or STUN entries) to **add** them
  alongside the defaults; malformed entries (missing `urls`) are silently
  dropped rather than passed through to `RTCPeerConnection`.
- Pass an explicit `iceServers: []` to mean "no ICE servers at all" --
  honoured as given, never replaced by the defaults. This is what this
  package's own `test/real-peer/mesh-bootstrap.test.mjs` uses for a
  hermetic, loopback-only connection in CI.

This reaches the `WebRTCMeshManager` that `createMeshNode()` attaches to the
returned node as `node.meshManager`, and from there every
`WebRTCPeerConnection` it creates.

### DHT discovery: signed stores and a store policy (opt-in)

`createMeshNode({ enableDht: true, dhtBootstrapPeers })` discovers peers through a DHT whose messages ride the signaling
transport. By default a DHT node accepts a store from anyone and the record this node stores is unsigned, as it always was. Two
opt-in options use the discovery package's owned stores (`docs/design/discovery-records.md`, item 3):

```js
createMeshNode({
  enableDht: true, dhtBootstrapPeers,
  dhtSignStores: true,        // the record this node stores is signed with the pod's own key (a seq that rises with every announce)
  dhtStorePolicy: 'owned',    // and this node holds only records that carry a valid proof; 'open' takes unsigned ones too
  dhtStoreLifetimeMs: 86_400_000, // how long a signed store is valid (default 24 h), re-signed with every announce
})
```

A node that does not check ignores the proof and stores the value as it always did, so `dhtSignStores` is safe in a mixed swarm.
`dhtStorePolicy: 'owned'` is the strict one: a record from a node that does not sign is not held there (counted in
`node.dht.dhtNode.storeStats.refused`), so use it among nodes you have upgraded; it needs `dhtSignStores` (the node announces
itself). `createMeshDht({ transport, signStores, identity, storePolicy })` is the same without a node. Both need
`@johnhenry/browsermesh-discovery` 0.7.0 or later and throw with an older one rather than quietly storing unsigned.

### A node for a page that reaches one pod: `createLeanMeshNode()`

`createMeshNode` imports every optional service the package has, so a bundler that follows the package root pulls in about a
megabyte for a page that needs none of them. `@johnhenry/browsermesh-apps/lean-node` is the same composition for the part
every node needs (identity, a default-deny `PeerRegistry`, WebRTC over your signalling transport) and nothing else:

```js
import { createLeanMeshNode, attachService, createMeshProtocolService } from '@johnhenry/browsermesh-apps/lean-node';

const node = await createLeanMeshNode({ signalingTransport, iceServers: [] });   // the options createMeshNode takes that mean the same here
const protocols = attachService(node, undefined, createMeshProtocolService());
await node.connectToPeer(providerPodId, { webrtc: providerPodId });             // rejects with the reason; no half-made session
```

It has no wsh links, discovery strategies (a peer is reached by its pod id) or opt-in services, and it requires WebRTC to
succeed: `connectToPeer` rejects with the negotiation's own error where `createMeshNode`'s default negotiator would fall through to a
session with no transport. Its imports of `-core`, `-discovery` and `-transport` are static and named (they are optional peers of
this package that this entry needs). [`browsermesh-egress`](https://github.com/johnhenry/browsermesh/tree/main/packages/browsermesh-egress)'s `/browser` entry is built on it.

## Meeting through a tracker, without a signalling server: `createMeshNode({ rendezvous })`

Two pods need somebody who passes their first messages on. That can be a WebTorrent tracker instead of a signalling server of
your own. It is **off by default**: without this option a node contacts no tracker.

```js
const node = await createMeshNode({
  rendezvous: {
    tracker: 'wss://tracker.example',  // or an array of them
    topic: 'k3J…a long random text…',  // the same for all members
  },
  iceServers,                          // as always: needed across networks
});
node.onIncomingData((podId, data) => { /* ... */ });
```

Everybody with the same `topic` is a member. The tracker brings members together, two at a time. Each link is a WebRTC session
like any other, and you use it with `sendTo()` and `onIncomingData()`. The node leaves the tracker once it has a link, and
comes back when it has lost it.

**What a tracker sees, and who else can learn it:**

- **The IP address of each member**, and when it comes and goes. So it knows which addresses belong together.
- **A hash of the topic**, not the topic. Who can guess the topic can find the members and join them, so take a long random one
  (for example `crypto.randomUUID()`), and give it only to the members.
- Not the connection details. They are encrypted with a key from the topic. With `seal: false` they are not, and then the
  tracker sees your local addresses too. Use that only for a tracker that refuses the sealed form.
- Each member can see the connection details of the others, and so their IP addresses. `peers` does not change that: it limits
  who gets a link with you, not who sees your address.

**Who a peer is never comes from the tracker.** Each side proves its pod id on the connection, over the certificates in use. A
tracker, or a member, that pretends to be another pod gets no session. That is why the option does not work with
`webrtcIdentityBinding: false`. A member that proves its id is still a stranger: what it may do comes from the registry, and with
`admission` or `realm` it is held first, like every other peer that connects to you.

With `until: 1`, the default, a stranger who knows the topic can be the one link, and the node then leaves the tracker. Give
`peers` if you know who you want to meet: nobody else gets a link then.

| Option | Default | |
| --- | --- | --- |
| `tracker` | required | `wss:` (or `ws:`) address of a WebTorrent tracker, or an array |
| `topic` | required | what the members have in common |
| `until` | `1` | leave the tracker with this many links; `Infinity` to stay |
| `peers` | all | an array of pod ids: link only with these |
| `maxOffers` | `3` | connection offers for each announce, from 1 to 10 |
| `seal` | `true` | encrypt the connection details |
| `onEvent` | | called with `{ type, ... }`: `announced`, `linked`, `link-failed`, `lost`, `offer-dropped` and `answer-dropped` (with a `reason`), `enough-links`, `stopped`, `tracker-error` |

`node.rendezvous.status()` gives `{ state, links, lastAnnounce, lastError }`. `node.rendezvous.stop()` leaves the trackers for
good and keeps the links. `node.shutdown()` ends both.

- With a `signalingTransport` as well, both are in use. Without one, `connectToPeer()` cannot dial over WebRTC.
- A link that was made through a tracker cannot be repaired when the network changes, since nobody passes messages on by then.
  It is lost, and the node meets its peers again through the tracker.
- Needs a `@johnhenry/browsermesh-transport` with open offers (`openOffer`).
- Tested with the reference tracker, `bittorrent-tracker`. Other trackers have not been tried. Public trackers are run by others:
  they can refuse you or go away at any time.

## Sealed, key-authenticated links: `createMeshNode({ wsh })`

Opt in (off by default) to carry mesh links on [wsh](https://github.com/johnhenry/wsh)
sessions: key login in both directions, the host key pinned to the pod id you
meant to reach, and a session sealed end to end so the relay can read and alter
nothing. Needs the optional peer `@johnhenry/wsh` and a wsh pipe relay; see
[`browsermesh-transport`'s README](https://github.com/johnhenry/browsermesh/blob/main/packages/browsermesh-transport/README.md#sealed-peer-links-over-wsh)
and [`docs/security.md`](https://github.com/johnhenry/browsermesh/blob/main/docs/security.md) for what it does and does not
protect.

```js
const node = await createMeshNode({
  signalingTransport,
  wsh: { relays: ['wss://relay.example/'] },   // `require: true` to never fall back to another transport
});
// The registry decides who may link to this node (default deny):
node.registry.grantCapabilities(peerPodId, ['mesh:link:connect']);
await node.connectToPeer(otherPodId, { wsh: otherPodId });
```

**Has the peer proven who it is?** A session says it as `identityProven`: `getSession()`, `listSessions()`, `sessionsFor()`, and the
third argument of `onIncomingData((from, data, { identityProven }) => …)`. It is `true` for a wsh link and for a WebRTC connection of
`createMeshNode()` whose peer has signed for it. It is `false` when only signalling names the peer (`webrtcAllowUnboundPeers`, or a bare
transport passed to `adoptIncomingSession()`), and for a transport that does not say. If you have checked such a peer yourself, pass
`{ identityProven: true }` to `adoptIncomingSession()`. It only informs: the node refuses nothing because of it.

The node's own identity is the wsh identity. An inbound link becomes a
`PeerNode` session under the pod id derived from the key wsh authenticated, so
`fromPubKey` in `onIncomingData()` is that key and every service
(`mesh-rpc`, `mesh-sync`, `mesh-relay`, ...) runs over the link unchanged.
`createWshAuthorizer(registry)`, `createWshAdapterFactory(links)` and
`attachWshLinks({ node, links, negotiator })` are the pieces `createMeshNode`
uses, exported for a hand-built node. `wsh.require` governs outbound
`connectToPeer()`; inbound WebRTC offers are still answered while a WebRTC
signaling bus is wired.

## Link admission: holding an unknown peer on a restricted link

Opt in (off by default; without the option nothing changes). A link whose peer is not yet known can be held in a
**restricted state**: it counts against a cap, has a deadline, talks to ONE handler you supply and to nothing else, and is
then promoted into a normal session or closed. The seam carries no policy and no realm logic: what the frames mean, and who
is let in, is `decide` and `handler`. Design, states and the known gaps:
[`docs/design/link-admission.md`](https://github.com/johnhenry/browsermesh/blob/main/docs/design/link-admission.md); what is and is not protected:
[`docs/security.md`](https://github.com/johnhenry/browsermesh/blob/main/docs/security.md#link-admission).

```js
import { createLinkAdmission, createMeshNode } from '@johnhenry/browsermesh-apps'

const node = await createMeshNode({
  signalingTransport,
  wsh: { relays: ['wss://relay.example/'] },
  admission: {                                  // or an existing `createLinkAdmission()` seam
    decide: ({ peerKey, transport, proven }) => 'restrict',   // 'allow' | 'deny' | 'restrict'
    handler: (link) => {                        // once per restricted link
      link.onFrame((frame) => { /* a JSON text frame arrives as an object */ link.send({ type: 'x:ack' }) })
      // later: link.promote() makes it a normal session; link.close(reason) drops it
    },
    onEvent: (event) => {},                     // restricted, promoted, closed, refused, denied, frame-dropped, ...
    maxRestricted: 8, deadlineMs: 10_000, maxFrameBytes: 16 * 1024,   // the defaults
  },
});
node.admission.stats();                         // restricted now, opened, promoted, closed, refusedFull, deadlines, ...
```

- **`decide({ peerKey, transport, proven })`** returns `'allow' | 'deny' | 'restrict'`, sync or async. A throw, a rejection or
  any other value is `'deny'`. `proven` is true when the link authenticated `peerKey`: always over wsh; over WebRTC only when
  the identity binding verified it (false under `webrtcAllowUnboundPeers` with a peer that sent no proof).
- **`handler({ peerKey, transport, proven, send, onFrame, onClose, promote, close })`** owns the exchange. `promote()` and
  `close()` are one-shot together (the first wins). `link.send(frame)` throws synchronously for a programmer error (the link
  was already promoted; a frame over `maxFrameBytes`, a `RangeError`) and otherwise returns a promise that never rejects:
  `true` once the transport accepted the frame, `false` if it failed or the link is closed (a send after the deadline or after the peer left is `false`, not a throw). A handler may fire and
  forget a send safely, and checks the result only if it needs delivery. Frames over `maxFrameBytes` are dropped before the handler sees them, and
  an outbound frame over it throws. The deadline closes a link that was neither promoted nor closed (`deadline`); a link
  past the cap is refused (`restricted-full`) and never reaches the handler.
- **Over wsh** an unknown peer (one the registry or `wsh.authorize` refuses) is put to `decide` with `transport: 'wsh'`. A
  `restrict` decision logs it in with `endpoint:mesh-admission` instead of `endpoint:mesh`: wsh's own capability check keeps
  it off the mesh endpoint. A restricted link is not a peer (no `peer-up`, nothing in `onIncomingData`, no session) until
  `promote()`. `createWshAdmissionAuthorize(admission, inner, { onEvent })` builds the `authorize` that does this and
  `createMeshNode` uses it.
- **Over WebRTC** an inbound data channel is held until `decide` says so: `allow` adopts it as today, `deny` closes it,
  `restrict` holds it restricted until `promote()`.
- **Fails closed against an older transport.** `{ restricted: true }` is a verdict only a transport that says so understands:
  `WshPeerLinks` calls `authorize(peer, { restricted: true })` and sets `WshPeerLinks.supportsRestrictedAdmission`. A transport
  from before that grants a full `endpoint:mesh` on any truthy verdict, so `createWshAdmissionAuthorize` returns the
  restricted verdict only when the call carries `{ restricted: true }`; otherwise a `restrict` decision is a refusal
  (`onEvent` type `restricted-unsupported`), and `createMeshNode({ admission, wsh })` logs
  `mesh-bootstrap:admission-restricted-unsupported` when the loaded `WshPeerLinks` lacks the flag. With such a transport
  every peer the seam would restrict is refused: upgrade `@johnhenry/browsermesh-transport`. The declared peer range now requires a
  transport that has the flag (0.13.1), so this guards a transport installed outside the range and anyone who calls
  `createWshAdmissionAuthorize` against their own `WshPeerLinks`. `allow` and `deny` behave the
  same with any transport.

Built and tested: the seam (cap, deadline, one-shot promote/close, frame cap, counters), the wsh path over an in-process pipe
relay with real sealed sessions, the WebRTC gate over mock transports, and the fail-closed negotiation. Known gaps (from the
design note): the seam's frame cap applies after decoding, so memory held per restricted wsh link is bounded by the hub's
`maxFrameBytes` (1 MiB), not the seam's 16 KiB; a burst of strangers larger than the waiting halves can leave an honest
dialler unpaired for one relay round trip (the cap does not cover strangers not yet restricted); a local `connectToPeer()`
to a peer whose inbound WebRTC link is held adopts that connection as a caller session; links you dial are never
restricted; registry access re-checks do not cover a restricted link; no realm messages, credentials or grants ship with
the seam (the handler is yours).

## Realms: `createMeshNode({ realm })`

Opt in (off by default; without the option behaviour is unchanged and the realm package is never loaded). A **realm** is a
membership domain: a signed descriptor names the roles, and an issuer-signed credential says a key holds one. A node hosts and
joins ONE realm (one node per realm). Design: [`docs/design/realms.md`](https://github.com/johnhenry/browsermesh/blob/main/docs/design/realms.md); what is and is not
protected: [`docs/security.md`](https://github.com/johnhenry/browsermesh/blob/main/docs/security.md#realms).

`@johnhenry/browsermesh-realm` is published on npm (0.1.x, a preview: the API may change before 1.0), but apps does not depend on it: it is an optional peer dependency,
`import()`ed lazily when `realm` is given (a missing package fails with "the realm option needs
@johnhenry/browsermesh-realm ... install @johnhenry/browsermesh-realm"), the same as the other optional peers. The realm package never imports apps.

```js
const node = await createMeshNode({
  signalingTransport,
  wsh: { relays: ['wss://relay.example/'] },
  realm: {
    pinnedId,                                   // the realm id this node honours (required)
    descriptor,                                 // optional: the signed descriptor text to start from
    credential: undefined,                      // text, or null for the open-mode guest role; or node.realm.setCredential(...) once the key is known
    policy: { [pinnedId]: { roles: { member: ['mesh:link:connect', 'protocol:mcp:open'] } } },   // registry.setRealmPolicy()
    guestTtl: 3600, limits: {},                 // verifier limits (guest grant seconds, frames per link, ...)
    persist: { load: () => text ?? null, save: (text) => {} },   // the descriptor: load() once at boot, save() on every adoption
    autoRenew: { credentialProvider: async () => text, beforeSeconds: 300 },
    onEvent: (event) => {},                     // verifier events (granted, refused, promoted, ...) and the seam's
    timeoutMs: 5000,                            // how long a presentation waits for a peer that may not speak realms
  },
});
```

`node.realm`: `store` (the descriptor store), `verifier`, `policy`, `status()` (`{ realmId, serial, epoch, peers, grants,
autoRenewArmed, ... }`), `setCredential(text | null | undefined)`, `present(podId, { credential?, timeoutMs?, endpoints?, auth? })`
and `renew(podId, credentialText, { timeoutMs? })`, both resolving `{ ok: true, role, notAfter }` or `{ ok: false, reason }`.

- **Host.** The verifier is the handler of the node's link-admission seam (`node.admission`, sized with `maxFrameBytes:
  MIN_SEAM_FRAME_BYTES` so descriptor frames pass), for wsh and WebRTC alike, so the `realm` option excludes `admission`.
  A stranger is `restrict`ed; a peer the registry already lets link (`mesh:link:connect`) is `allow`ed as before. A credential
  whose subject is the key the link proved is turned into a registry realm grant BEFORE the link is promoted, holding the
  role's scopes the `policy` admits (a role must include `mesh:link:connect`, or the access watcher closes the link at its next
  re-check). A higher descriptor epoch revokes older-epoch grants.
- **Dialler.** `present(podId)` registers its listener, connects, then runs the prover, so the host's first frame is not lost; a
  peer that speaks no realm protocol yields `peer-does-not-speak-realms` after `timeoutMs`, and the link is left alone. With a
  `credential` set (text, or `null` for a guest) a plain `node.connectToPeer()` presents on its own (the result is the
  `presented` event of `onEvent` and `status().peers`). A peer that already holds a grant skips the exchange on re-link, so that automatic
  presentation times out harmlessly.
- **Renewal.** A granted peer skips the exchange, so renewal goes over the protocol seam: the node serves a `realm` protocol on
  its `mesh-protocols` service (attached if you did not attach your own; if you did, the protocol is served on yours and the
  peer also needs `protocol:realm:open`). It is open only to a peer that holds a LIVE grant of this realm (no new scope). The
  peer sends the same `realm:*` frames; the verifier's own pipeline checks the subject against the channel's verified peer,
  the serial ordering (an older serial is `stale-serial`) and replaces the grant by (realm, peer, role). Hello, descriptor
  and need-descriptor frames flow too, so a newer descriptor reaches a granted peer; an epoch bump ends the grant, so that peer
  re-links and presents again. `autoRenew` runs ONE timer per realm that re-presents (to every peer due) `beforeSeconds` before
  `notAfter`, and is cleared at shutdown.
- **Persistence.** The app persists: the descriptor through `persist` (`load()` seeds `held`, `save()` follows each adoption;
  a higher `descriptor` than the persisted one is adopted over it) and the sealed seed export itself. Realm grants are never
  persisted: after a restart peers present again.

Built and tested: all of the above over a real wsh link (in-process pipe relay) and over real WebRTC, `meshctl realm` (in
`browsermesh-meshctl`), and runnable coverage in [`examples/26-realm-admission.mjs`](https://github.com/johnhenry/browsermesh/blob/main/examples/26-realm-admission.mjs)
(the exchange step by step, with the lower-level pieces) and [`examples/28-tour.mjs`](https://github.com/johnhenry/browsermesh/blob/main/examples/28-tour.mjs) (a realm in
one app with ingress, egress, mcp, objects and meshctl; guide: [`examples/TOUR.md`](https://github.com/johnhenry/browsermesh/blob/main/examples/TOUR.md)). Not built:
tickets and admitters, federation, several realms on one node, live peer listing.

Two things that are easy to miss:

- **A role that grants MCP tools needs both scopes.** List `mcp:<tool>:list` AND `mcp:<tool>:call`; a role with only `call`
  leaves the tool unlisted: `roles: { member: ['mesh:link:connect', 'protocol:mcp:open', 'mcp:search:list', 'mcp:search:call'] }`.
- **A node without the `realm` option does not get the `mesh-protocols` service attached for it** (only a node with `realm`
  does, to serve renewal). An ingress node, or an egress provider that peers with a realm host, attaches it itself:
  `node.services.get('mesh-protocols') ?? attachService(node, undefined, createMeshProtocolService())`.

## Sharing a `VirtualNetwork` with specific peers: mesh relay

Real-world scenario: your peer already reaches a real local service (e.g. an
S3-compatible emulator, via `@johnhenry/browsermesh-netway`'s `GatewayBackend`
tunneling real TCP through a local `wsh` server) on its own `VirtualNetwork`.
`MeshRelayHost`/`MeshRelayBackend` let you share *that specific access* with
specific, authorized mesh peers over the real WebRTC connection you already
have -- gated per-peer, per-service, per-action, with zero new authorization
machinery.

On the host side (the peer whose `VirtualNetwork` is being shared), either
pass `{ enableRelayHost: true, relayHostNetwork }` to `createMeshNode()`:

```js
import { createMeshNode } from '@johnhenry/browsermesh-apps';

const alice = await createMeshNode({
  signalingTransport,
  enableRelayHost: true,
  relayHostNetwork: aliceNetwork, // alice's own VirtualNetwork
  relayHostServices: { 's3-local': 'tcp://127.0.0.1:9000' },
});
// alice.relayHost.exposeService(name, targetAddress) / .hideService(name)
// are also available for exposing services after boot.
```

or construct a `MeshRelayHost` directly against any booted `PeerNode`. Then
grant specific peers access to specific services via `PeerRegistry`'s
existing capability API -- no new scope grammar, just
`mesh-relay:<service>:connect` (wildcards like `mesh-relay:*:connect` work
too, since `MeshACL`'s scope matching already supports them):

```js
alice.registry.grantCapabilities(bob.podId, ['mesh-relay:s3-local:connect']);
// ...later, to cut Bob off:
alice.registry.revokeCapabilities(bob.podId, ['mesh-relay:s3-local:connect']);
```

On the client side (the peer being granted access), `createMeshRelayBackend()`
builds a `browsermesh-netway` `Backend` -- register it on your own `VirtualNetwork`
under any scheme you like, and connect through the normal API, treating the
service name as the "host":

```js
import { createMeshRelayBackend } from '@johnhenry/browsermesh-apps';
import { VirtualNetwork } from '@johnhenry/browsermesh-netway';

const bobNetwork = new VirtualNetwork();
bobNetwork.addBackend('via-alice', createMeshRelayBackend({ node: bob, relayPeerPubKey: alice.podId }));

const socket = await bobNetwork.connect('via-alice://s3-local'); // refused (ConnectionRefusedError) until granted
```

### Lifetime and limits of relayed connections

A relayed connection lasts only as long as the permission that allowed it:

- The host re-checks every open connection when the registry announces an
  access change (`registry.onAccessChange()`, fired by `revokeCapabilities()`,
  `removePeer()`, `updatePermissions()` and `notifyAccessChange()`), on
  `host.recheck([pubKey])`, and every `recheckIntervalMs`. It does not check
  per packet. Call `notifyAccessChange(pubKey)` (or `host.recheck()`) after
  changing the ACL by a path the registry does not see.
- A connection that is no longer allowed, whose service was hidden
  (`hideService()`), or whose host was detached is closed in both directions:
  no further byte is delivered either way, the peer is sent a `close` frame
  with a reason, and the client socket reports it as `socket.closeReason`
  (`access revoked`, `service hidden`, `service detached`, ...). A connect that
  finishes after one of these is not acknowledged and its socket is closed.
- Flow control uses byte credit per connection: each side advertises a window
  (`highWaterBytes`) in `connect`/`ok`; a sender that has that many bytes
  outstanding stops reading its local socket until credit brings it to
  `lowWaterBytes` or less. Nothing is dropped. Bytes received and not yet
  consumed are capped per connection and per peer; exceeding a cap, or sending
  past the window, closes the connection with a reason (`buffer limit
  exceeded`, `flow control violation`).
- `host.stats()` and `backend.stats()` report `connections`, `bufferedBytes`
  and `inFlightBytes` (the host also per peer), for monitoring.

| Option (`MeshRelayHost`; the client takes the first four and `halfCloseIdleMs`) | Default |
| --- | --- |
| `highWaterBytes` (window per connection; pause point) | 262144 |
| `lowWaterBytes` (resume point) | 65536 |
| `maxBufferedBytesPerConnection` (hard cap) | 1048576 |
| `maxFrameBytes` (largest data frame) | 65536 |
| `maxBufferedBytesPerPeer` (hard cap, host) | 4194304 |
| `maxConnectionsPerPeer` (host) | 16 |
| `recheckIntervalMs` (host; 0 turns the interval off) | 30000 |
| `halfCloseIdleMs` (a half-closed connection nothing moves on is closed; 0 = never) | 300000 |

With `createMeshNode({ enableRelayHost })` pass these as `relayHostOptions`.
The memory held for one connection is bounded by `maxBufferedBytesPerConnection`
plus the service socket's own receive window (`DEFAULT_WINDOW_BYTES` in
`@johnhenry/browsermesh-netway`: 256 KiB per direction by default).

An older peer: it sends no window, so it is never sent `credit` frames and
cannot be paused; it is held to the byte caps and gets a `close` frame (which
it already understands) when a cap or a revocation ends its connection. An
older host answers `ok` without a window; the client then sends no `credit`
frames and holds the host to the byte cap.

**Half-close.** A client that has finished sending (`socket.end()`) still gets
the answer the service sends later, and a service that finishes first still
receives what the client sends after it (this was a full close in both
directions before). `connect` and `ok` carry `halfClose: true`; only when both
sides said so is the end of one side's stream sent as an `end` frame ("no more
from me") instead of a `close`. The connection is over when both sides have
finished, on a `close` (an error, a revocation, a cap, or the application
closing or destroying its socket, which discards the connection), or when it is
half-closed and nothing has moved in either direction for `halfCloseIdleMs`
(then `close` with the reason `idle timeout`, and the slot counted against
`maxConnectionsPerPeer` is free again). An older peer is never sent an `end`: an
older host answers `ok` without `halfClose`, and the client then closes in full
at the end of its stream, as it always did; an older client's `connect` has none,
and the host then closes in full at the end of the service's stream. One
consequence of the new rule between two current peers: a service that never
closes its side when it reads the client's end of stream keeps the connection,
and one of the client's slots, for up to `halfCloseIdleMs` (five minutes), where
it used to be freed at once. With `halfCloseIdleMs: 0`, an application that
writes and never reads can wait for ever after the other side has closed, if
more than about 256 KB of that side's data still waits to be read.

TCP-only for now (`listen()`/`bindDatagram()` on `MeshRelayBackend` are the
inherited `Backend` "not implemented" throws). See
`examples/06-mesh-relay.mjs` for a full runnable walkthrough (in-process
simulated mesh connection) and
`test/real-peer/mesh-relay.test.mjs` for the real-WebRTC, real-TCP proof.

## Sharing a local HTTP server: `ServerSharing`

`ServerSharing` (also wired by `createMeshRoutingService({ fetchFn, registry })`)
lets a peer make requests to an HTTP server you `expose(port, name, opts)`.
What it enforces:

- **Access.** Every request that arrives from a peer must pass
  `registry.checkAccess(peerKey, 'server-share:<name>', 'request')`, i.e. the
  scope `server-share:<name>:request` (wildcards such as
  `server-share:*:request` work, as for `mesh-relay:<service>:connect`).
  `peerKey` is the key of the session the message arrived on, never a field of
  the message. With no registry, every peer request is refused. A direct
  `handleRequest(request)` call with no second argument is an in-process call
  and is not access-checked.
  Share names may not contain `:` or `*`.
  ```js
  host.registry.grantCapabilities(bob.podId, ['server-share:web:request']);
  ```
- **Target.** The upstream URL is built from the configured origin
  (`protocol://hostname:port`) as base. The peer supplies a path and query
  only; it must begin with a single `/`, may not contain a scheme, an
  authority, a backslash, whitespace, a control character or a `#` fragment,
  and after resolution the origin must equal the configured one. Anything else
  is refused with status 400 before anything is sent.
- **Method and headers.** Methods default to `GET, HEAD, POST, PUT, PATCH,
  DELETE, OPTIONS` (`allowedMethods` narrows them). Of the peer's headers only
  `accept`, `accept-language`, `cache-control`, `content-type`, `if-*` and
  `range` are forwarded (`allowedRequestHeaders` adds names); `Host`,
  hop-by-hop headers, `Cookie`, `Authorization`, `Forwarded` and `X-Forwarded-*`
  are never taken from a peer. Headers the sharer sets with
  `expose(port, name, { headers })` are always sent and cannot be overridden.
- **Redirects** are not followed, for any origin; the 3xx response is returned
  to the peer as it is.
- **Sizes.** Defaults: path 2048 characters, 32 headers / 8 KiB of headers,
  request body 1 MiB (`maxRequestBodyBytes`), response body 8 MiB
  (`maxResponseBytes`; a larger response is refused with 502, never truncated),
  30 s per request (`requestTimeoutMs`). Cookies and hop-by-hop headers are
  not passed back to the peer.

`createProxyHandler()` (`serverless-proxy.mjs`) applies the same target rule,
does not follow redirects and bounds the response (`maxResponseBytes`,
`requestTimeoutMs`). It checks who the caller is, like `ServerSharing`:
`createProxyHandler({ targetOrigin, checkAccess })` calls
`checkAccess(req.fromPubKey, resource, 'request')` (resource defaults to
`serverless-proxy:<host>`, or pass `resource`) and answers 403 unless it says
`allowed: true`. With neither `checkAccess` nor `public: true`,
`createProxyHandler()` throws; pass `public: true` for a proxy anyone may use.

## Access control: scopes and grant lifetimes

`PeerRegistry.checkAccess(pubKey, resource, action)` matches the scope
`<resource>:<action>` against a peer's grants segment by segment, for any number
of segments, with `*` standing for one segment (`mesh-relay:*:connect`,
`protocol:counter:*`, `*:*`). The registry's built-in ACL and `MeshACL` use the
same matcher (`matchScope` in `browsermesh-primitives`).

A grant made with `grantCapabilities(peer, scopes, { expiresAt })` is announced
when it runs out, as a revocation is: `registry.onAccessChange(({ pubKey, kind }) => ...)`
gets `kind: 'expired'`. The registry keeps one timer for the nearest expiry (it
is `unref`'d and can be released with `registry.dispose()`); pass
`clock: { now, setTimeout, clearTimeout }` to drive it yourself.
Everything that holds a grant open follows these events: relayed connections,
`createMeshWebSocketService` sessions (`accessResource` / `accessAction`, or the
`onConnection` hook asked again; `recheckOnAccessChange: false` turns that off),
protocol channels, swarm members admitted by the join gate, and wsh links under
the default authorizer (`watchWshAccess()`).

### Realm grants (a separate source, honoured only by host policy)

A realm (see `docs/design/realms.md`) is a membership domain whose credentials say a key holds a role. Its grants do
not go through `grantCapabilities()`: that keeps one expiring token per (peer, scope string) with no record of who
granted it, so a realm's renewal would be ignored, its expiry would cut an operator's permanent grant of the same
scope, an expired realm wildcard would deny a permanent narrow operator grant, its revocation would delete the
operator's identical grant, and a restored registry would honour an expired grant again. `PeerRegistry` therefore has
a second grant source, unioned with the operator's in `checkAccess()`: it allows if the operator's grants allow or a
live realm grant covers the scope. Nothing in it can change an operator grant.

```js
const registry = new PeerRegistry({
  localPodId,
  // Default is no policy: no realm grants anything. The host decides which realms it honours and, per role, the most
  // a role may be granted here. A descriptor's role is only an upper bound.
  realmPolicy: { 'realm-id': { roles: { member: ['protocol:mcp:open', 'files:*:read'] } } },
  onRealmGrantDropped: ({ realmId, peerKey, role, scope, reason }) => log(reason, scope),
})

// serial, notAfter (ms epoch, the registry's clock) and epoch come from the verified credential
registry.grantRealmScopes({ realmId, serial, peerKey, role: 'member', scopes: ['protocol:mcp:open'], notAfter, epoch })
registry.revokeRealmGrants({ realmId, peerKey })        // or { realmId, serial }, or { realmId, belowEpoch: N }
registry.listRealmGrants({ realmId, peerKey })          // live grants, copies; both filters optional
registry.setRealmPolicy(policy)                         // replaces the policy and cuts held grants back to it
```

- `grantRealmScopes()` keeps what the policy admits and returns `{ granted, dropped }`. A realm id or role the policy
  does not list grants nothing (`realm-not-honoured`, `role-not-allowed`); a scope outside the role's allow list is
  dropped (`scope-not-allowed`); `egress:`, `ingress:`, `pod-host` and `wsh-` scopes are dropped
  (`sensitive-scope-not-named`) unless an allow-list pattern that itself begins that way admits them. Each drop goes to
  `onRealmGrantDropped`. A scope that is a wildcard, or has an empty or missing segment (which `matchScope` reads as
  `*`), or fewer than three segments, makes the call throw and grants nothing.
- Renewal: a grant for the same (realm, peer, role) replaces the earlier one whole, so a later `notAfter` extends
  access and scopes the new credential lacks are gone. A grant has to expire (`notAfter` is required) and carries the
  realm `epoch` it was issued under; `revokeRealmGrants({ realmId, belowEpoch })` removes everything older.
- Realm grants are never persisted: `toJSON()` leaves them out and `fromJSON()` restores none, nor the policy. An
  expired grant is dropped by the registry's single expiry timer, which announces it as `kind: 'expired'` like an
  operator grant. Adding, replacing and removing announce `realm-granted`, `realm-replaced` and `realm-revoked`, so
  open links re-check. `removePeer()` drops a peer's realm grants too.

## CloudStorage bucket authorization and key distribution

`grant-log.mjs`'s `GrantLog` (`createGrantLogService()`) is a replicated,
Ed25519-signed append-log of `grant`/`revoke` records per bucket resource
(`s3:<bucketId>`), used to propagate a CloudStorage bucket's access-control
decisions to every peer independently enforcing them (each peer replays the
merged log into its own, unmodified `PeerRegistry.grantCapabilities()`/
`revokeCapabilities()`).

A revocation takes effect at once where it is made, and then every peer that
the log names is told, not only the one that lost access. `revoke()` of
`CloudStorage` and `MeshKv` resolves with
`{ confirmed, unconfirmed: [{ peer, reason, hasAccess }] }`. A peer in
`unconfirmed` may still serve what it holds to the one that lost access. It is
told again until it confirms, and whenever it connects, as long as a store of an
admin that knows of the revocation is open: the log is in memory. Peers with
0.31.0 or earlier apply a revocation but cannot confirm it, so they stay in
`unconfirmed`. With `createGrantLogService()` directly, await
`revocationsConfirmed()` after `revoke()` for the same result.

`syncWith()` of that service sends one log at a time to each peer; a revocation
does not wait for it. It rejects with `code: 'GRANT_LOG_NOT_CONFIRMED'` if a peer
that answered before does not confirm the log, for example because its store is
closed, and so do `grant()` of `CloudStorage` and `MeshKv`. The grant is made
here: call `grant()` again when the store is open. A store that was closed and
opened again asks the founder, and the admins that it had the log from, for it.
An admin identity need not be the pod id of a node (`signedByPodId`): the node
shows its peers a statement signed by that identity. The statement never
expires; only revoking `admin` from the identity ends it. Peers after 0.31.0 take
grants from such a node only if it is newer than 0.31.0 too. `unconfirmed` lists
such an identity as well, with `signsOn`, the node that signs with it: the
identity can also be the pod id of a second device, which was then not told. If it
is no pod id anywhere, you can ignore that entry.

A revocation counts until an admin that knows of it grants again. Each record
names the ones that its signer knew, so the clocks of the admins do not matter
(since 0.39.0). When one admin grants and another one revokes without knowing of
each other, the peer has no access:

- `cloud-storage:grant-held-back` (`{ bucket, pubKey, scopes, by }`) or
  `mesh-kv:grant-held-back` (`{ storeId, pubKey, scopes, by }`) tells every admin
  that has both that the grant, signed by `by`, does not count. If the access is
  meant, call `grant()` again: the admin that gets the event knows the
  revocation, so one call is enough. The event comes once for each grant, and
  again after a reload.
- A `grant()` right after the start can be held back as well, if the revocation
  has not come from the other admins yet. Wait until their logs are here, or
  grant again on the event.
- The log is in memory, so an admin whose page was loaded again has forgotten
  what it revoked. If no other admin is open, its next `grant()` of the same is
  held back by the peers that still hold the revocation. They send it back to the
  admin, which gets the event then: call `grant()` again if the access is meant,
  or `revoke()` if the revocation should hold. This needs a peer with 0.39.0 or
  later that holds it. At most 128 KB come back for one grant; if that is not
  all, the event comes again for the next one.
- If two or more admins changed the same right of the same peer, one of them
  opened its store again and the other one is away, the peers may hold different
  revocations. Then the event can come a second time, and a third `grant()` is
  needed. (With 0.39.0 on the admin that grants, such a grant can stay held back
  on some peers, also after `revoke()` and `grant()`. Update that admin.)
- Two rare cases are left in which a grant has no effect at a peer, and no event
  tells of it. This only ever denies access. One: the admin that grants opened its
  store again, its clock is behind, and the peer still holds back an earlier grant
  of it. By its time that one is the latest, so the peer sends back what that one
  lacks, and not all that the new one lacks. Set the clock. The other: the peer got
  a revocation only from somebody who is no admin. Both end when an admin that has
  the revocation is online and `grant()` is called once more, or when that peer
  opens its store again.
- An admin with 0.39.0 whose clock is behind, and whose page was loaded again, can
  make a revocation that does not count, as another admin granted over an earlier
  one that looks the same. Update the admins, and call `revoke()` again for every
  peer that must stay out.
- When another admin grants again what was revoked here,
  `cloud-storage:revocation-overridden` (`{ bucket, pubKey, scopes, by }`) or
  `mesh-kv:revocation-overridden` (`{ storeId, pubKey, scopes, by }`) tells the
  admin that revoked. That admin knew of the revocation. The event comes once for
  each `revoke()`, and only for what was revoked since the store was opened.

What this does not cover:

- **Admins with 0.38 or earlier.** Update all admins of a bucket or store
  together. An earlier release still goes by the clocks for itself. Its
  revocations are judged by their time here too, and its grants do not count over
  a revocation made with 0.39.0 or later. After the update, call `revoke()` again
  for every peer that must stay out: a revocation from before is judged by its
  time.
- **A peer that passes the log on and leaves out what a revocation knew.** That
  copy still counts, but by its time, so a grant with a later time wins. The peer
  could also keep the whole revocation back, with the same effect. It ends when
  the full record arrives from anybody; a copy never replaces that.
- **Whether a signer was an admin** is still decided by the time in the records.

If the admin that revoked had itself been removed by another admin and did not
know yet, its revocation does not count at all. It is told with
`cloud-storage:revocation-ignored` (`{ bucket, pubKey, scopes }`) or
`mesh-kv:revocation-ignored` (`{ storeId, pubKey, scopes }`), with the same limits.
An admin has to revoke then.

A removed admin may still be able to let somebody in. If you no longer trust an
admin, make a new bucket.

```js
const { unconfirmed } = await store.revoke(peer, ['read', 'write', 'list'])
if (unconfirmed.length > 0) console.warn('not told yet:', unconfirmed)
```

A revocation does not change the bucket's key. The peer that lost access keeps
the key, the entries of the list and the objects that it has. It can also read
another object, a later one too, if it gets both the object's entry and its
data from anywhere: a peer in `unconfirmed`, a member that passes them on, or a
copy of somebody's storage. For data that must stay secret from it whatever the
others do, make a new bucket and grant the remaining peers access to that.

`key-distribution.mjs`'s `createKeyDistributionService()` builds on top of
`GrantLog`'s change notifications: whenever a peer's merged, effective grants
on a bucket go from none to some, a peer that already holds that bucket's
AES-256-GCM key (`cloud-storage-backend.mjs`'s `CloudStorageBackend`) sends it
to the newly-granted peer over a dedicated, signed, point-to-point channel,
encrypted to a companion X25519 key the recipient generates and advertises
for exactly this purpose (Ed25519 identity keys can't do ECDH directly, and
this repo intentionally has no Ed25519-to-X25519 conversion utility -- see
that file's own doc comment for the full writeup, including why the wrap/
unwrap step itself reuses `browsermesh-core`'s existing `wrapKeyForMember()`/
`unwrapKeyForMember()` rather than adding a new crypto primitive).

**Permanent limitation, not a bug to fix later:** revoking a peer's grant
(via `GrantLog.revoke()`) stops *future* key distribution and *future* chunk
replication to that peer, but cannot retroactively erase a key -- or any
plaintext already decrypted with it -- already delivered to that peer before
the revoke. A bucket's AES key is never rotated on revoke anywhere in this
plan. Any since-revoked peer that retained the key (or any chunk ciphertext
plus the key) can still decrypt that data offline, forever. This is a
fundamental property of any scheme that hands symmetric key material to
multiple independent parties -- the same is true of, say, a downloaded S3
object whose bucket policy changes afterward -- not something a future phase
of this plan is expected to close.

## CloudStorage: the ergonomic SDK

`cloud-storage.mjs`'s `CloudStorage` class is the actual developer-facing
surface the whole plan above was building toward:

```js
import { CloudStorage as s3 } from '@johnhenry/browsermesh-apps'
// In a browser, first: import '@johnhenry/browsermesh-apps/peers/netway'
const store = new s3({ bucket: 'my-bucket', node: peerNode, founder: peerNode.podId })
await store.becomeAdmin()                      // bootstrap: this peer owns the bucket
await store.grant(otherPubKey, ['read', 'write'])
const { durability, replicatedTo, reason } = await store.put('key', data) // reason: why 'local-only'
const bytes = await store.get('key')            // falls back to a remote peer request if not held locally
```

It composes `CloudStorageBackend` (local, durable, encrypted-at-rest reads/
writes) with `createGrantLogService()`, `createKeyDistributionService()`,
`createManifestSyncService()`, and `createChunkReplicationService()` — all
four attached via `attachService()` with no `network` required — behind
`put`/`get`/`delete`/`list` plus bucket-admin methods
(`becomeAdmin`/`grant`/`revoke`/`designateReplica`/`effectiveGrants`). See
`src/cloud-storage.mjs`'s own module doc comment for the full design
writeup, including several real gaps the plan's original brief left open and
exactly how each was resolved.

A bucket has one encryption key, made by the peer that created the bucket (its
founder, see below) and delivered to the peers it grants. A
granted peer, or a second admin, that calls `put()`, `get()` or `grant()` before
the key has arrived waits for it up to `manifestWaitMs` (3 s by default; also a
per-call option of `put` and `get`), then gets an `Error` with
`code: 'CLOUD_STORAGE_KEY_UNAVAILABLE'` and nothing has been written or granted:
try again later. While it waits it asks the bucket's admins for the key again, so
one lost message does not lock a peer out. A peer that has no `founder` (below) and has not received any
grant for the bucket yet cannot know that it will: a `put()` there starts a
separate local bucket with its own key, and that peer then follows no other
founder for it.

### In a web page

- **What the encryption covers.** Data is encrypted before it is stored or sent, so a replica without the key cannot read it. The bucket
  key lies unencrypted in IndexedDB, on the same origin as the data. So the encryption does not protect against XSS, against other scripts
  on the origin, or against somebody who has a copy of the browser profile.
- **The storage can be cleared**, by the user or by the browser when space is short, and then the key and the data are gone together. An
  object whose `durability` was `'local-only'` is lost. Ask for `navigator.storage.persist()`, and have a replica (`replicaPeers`) for what
  must not be lost.
- **`durability: 'replicated'`** means that a replica has confirmed the data and has the object in its list, so it can find it. This works
  for objects of every allowed size since the release after 0.31.0, on both peers: a replica with 0.31.0 or earlier does not confirm the
  list, so the answer is `'local-only'`, also if it got everything. A replica gets entries of the list only from the peer that
  designated it: a `put()` on any other peer sends it the data, and answers `'local-only'`. `reason` says why.
- **Who hears of a change.** A `put()` or `delete()` goes to the peers that this one has granted access, and, if this one was granted
  `write` itself, to the admins of the bucket that hold `read`. Other peers do not get it: the admins cannot pass it on. With more than
  one admin, an admin takes the change only when it knows of the grant: `grant()` also tells the other admins it is connected to, in the
  background, and one that was away hears of it when it connects to an admin that knows. An admin that does not take the grants after
  six tries is left alone until something changes; the event `cloud-storage:admin-not-told` (`{ bucket, to, neverAnswered }`) or
  `mesh-kv:admin-not-told` (`{ storeId, to, neverAnswered }`) names it. With `neverAnswered: true` nothing has ever
  come back from that admin since this store was opened. Most often it has not opened the store: it gets the grants when it opens it
  with `founder`; without `founder` it does not ask for them, and gets them with the next connection or grant. An admin that runs 0.31.0
  or earlier is named too, as it does not answer, and may have the grants. And if the link takes no messages, the grants were not sent
  at all. These cannot be told apart. The event comes once for each connection. A node that is not known as an admin and offers its log
  gets a short answer, at most once a second, while this node has no log yet or gets records, and up to 2.5 seconds after. It learns
  from it that this node uses the grant log of this resource and which of the two is the case; a node without a log may also ask it for
  its log. Nothing about what is in the log.
- **Clocks that differ.** The newest entry of a key wins. A write takes a later time than the entry that it replaces, so a peer that has
  an entry can replace it, whatever the clocks say. When two peers write the same key without having heard of each other, the one whose
  clock is ahead wins. Entries more than ten years ahead of a peer's clock are not taken over by it until they are within that limit;
  on the peer that made them, `put()` answers `'local-only'` with a `reason` that names the clock, if that peer is its replica, and the event
  `cloud-storage:entries-early` (`{ bucket, pubKey, keys }`) names the peer and the objects. Peers with an earlier release do not tell.
  `MeshKv` has the same limit, but the peer that wrote does not hear of it.
- **An entry that is ahead of your clock** and that only some peers have wins there over what you write, and `put()` does not tell so. To
  end that, `revoke()` the `write` of the peer that made it. Entries with a later time than the revocation of their writer count as older
  than all others, on every peer as soon as it knows of the revocation, also over what it was sent before. So the newest entry of another
  writer comes back. Without one, the entry stays: a revocation deletes nothing. `revoke()` tells which peers have confirmed; wait for
  them before you grant that peer `write` again. `MeshKv` does the same.
- **What comes back is kept in memory only**, up to 1 MB of entries (not of their data) for each writer. A peer whose store was opened
  anew before the revocation, or that had no room, still has the entry of the revoked peer afterwards, while others have the older one,
  until the writer of the older one sends it again: an admin does when it sends the store the key, any other with its next change to the
  bucket or store. What a peer wrote itself and has lost this way does not come back there. To be sure, write the key. The event
  `cloud-storage:entry-not-kept` (`{ bucket, from, key }`) or `mesh-kv:entry-not-kept` (`{ storeId, from, key }`) tells that there was
  no room.
- **After a lost link** the list is sent again after 1 s, then after 2 s, 4 s and so on, at most 30 s apart. So a peer can lack the last
  changes for up to 30 s after the link is back, or until the next `put()` or `delete()`.
- **`put()` waits 2 s for a replica.** On a slow link it can answer `'local-only'` before all is sent. The rest is still sent while the
  store is open and the link holds, and the event `cloud-storage:replicated` (`{ bucket, key, to }`) tells when a replica has the object:
  `store.on('cloud-storage:replicated', …)`. If the link breaks before that, the rest is sent when the replica is back.
- **A replica catches up**: it is sent later what it missed, because it was away, the link broke, or it was made a
  replica after the objects were stored. This happens when it connects and when it is designated, one run at a time for each replica. It is
  asked first what it has, so only the rest is sent, and `cloud-storage:replicated` tells for each object. A peer sends only objects that
  were `put()` on it, and only to replicas that it designated since the store was opened (`becomeAdmin()` does this for `replicaPeers`).
  With many objects that is a lot of data after a replica connects. It goes out at most 4 chunks (of up to 128 KiB) at a time for each replica, and 16 for
  all, so a `put()` in between does not wait for the rest. A replica that confirms nothing does not hold up the others: chunks that are
  not confirmed within 2 s no longer count for the 16 (up to 32 more), and the replicas whose last transfer failed get their turn one
  after the other, until one confirms something or connects again. `replicaCatchUp: false` turns it off: then only `put()` sends data, and an
  object that a replica missed has to be `put()` again. (Before 0.38.0 it was off by default.) A replica needs no new release for it, except that one with
  0.31.0 or earlier is sent nothing, as it does not confirm the list.
- **`get()` while the object is still being sent** to this peer works too: it takes each chunk as it arrives. It fails when a chunk is
  missing and the peers with access to the bucket send nothing for 3 s (1.5 s if they have sent nothing since it asked), or much else
  but not this chunk. After 30 s it gives a chunk up in any case. When a peer that says it has the chunk does not send it within 3 s, the
  next one is asked too, and the rest of the object comes from the one that delivers. `close()` ends a `get()` that waits with an error.
- **Keep the pod identity.** `createMeshNode()` makes a new one at each call unless you pass one, and after a reload `becomeAdmin()` then
  fails with "is not a current admin". Store it, and pass it to the node:

  ```js
  import { MeshIdentityManager, IndexedDBIdentityStorage } from '@johnhenry/browsermesh-core'

  const identityManager = new MeshIdentityManager({ storage: new IndexedDBIdentityStorage() })
  await identityManager.load()
  if (!identityManager.getDefault()) {
    await identityManager.create('me')
    await identityManager.save()
  }
  const { podId } = identityManager.getDefault()
  const node = await createMeshNode({ identityManager, identity: { podId }, signalingTransport })
  ```

- **A secure context is needed**: https, or localhost. Elsewhere the browser has no `crypto.subtle`.
- **One object can be at most 12 MiB**, less its key, content type and metadata. This holds in Node too. `put()` refuses a larger one with
  `code: 'CLOUD_STORAGE_TOO_LARGE'` and an error that says the exact limit, and stores nothing. Store a larger file in parts, under a key
  each.
- **Objects over 196,000 bytes that 0.31.0 or earlier stored** are in pieces that do not fit one message between peers over WebRTC. Both
  the peer that has the object and the peer that reads it need a later release; then `get()` works and the object need not be stored
  again. A peer that still has an earlier release can read it only after a later release has stored it again.
- **The list of objects** goes to the other peers in pages, so a bucket can have many objects. A key, content type and metadata that take
  more than about 260,000 bytes together do not fit one message over WebRTC. They are sent in pieces (see [Large messages](#large-messages)),
  up to 4 MiB; to a peer with an earlier release, or above that, that one object stays unknown to the other peer (logged as
  `manifest-sync:entry-not-sent`), and all others arrive. A peer that still has 0.31.0 gets the pages too, but cannot send a list of its
  own that is larger than one message.
- **How many objects.** A bucket is meant for up to about 10,000 objects. The list is stored as one record, and each `put()`, `delete()`
  and change from another peer writes all of it, so the time and memory for one change grow with the number of objects: in Node, with a
  storage in memory, about 60 ms of computing and 70 MB for a moment with 10,000 objects, and 320 ms and 300 MB with 50,000. Deleted
  objects stay in the list as a note that they are deleted. For more, use several buckets.
- **A large `MeshKv` store can arrive in part.** Every change sends the whole store, in pages of up to 128 KiB when it is larger. A peer
  that is just checking a changed grant of the sender keeps the last 64 of these messages and drops the ones before. So this needs more
  than 64 pages, which is 4 to 8 MB depending on the size of the entries, at the moment when somebody's access changes. The receiving peer then lacks some entries: `get()` finds
  nothing, or the value from before, and `onLog` says `mesh-kv:message-dropped` there. The sender does not hear of it. The next change that
  the sender makes sends the whole store again and fills the gap. What helps: keep a store well below 4 MB (`CloudStorage` confirms each page and
  does not have this), change access before you write much, and after such a log line let the sender set a key again.

### Joining a bucket: pass the founder

The founder is the peer that created the bucket. Only its `becomeAdmin()`
counts, and every other admin gets that role from it. Tell each joining peer who
it is, together with the bucket name:

```js
// The peer that created the bucket
const invite = { bucket: store.bucket, founder: await store.founder() }

// A joining peer, given the invite over a channel it trusts
const joined = new s3({ ...invite, node: otherPeerNode })
```

`founder` is a pod id. The creator passes its own, as above. Without the option
a peer takes the first founder it learns of: itself, if it calls `becomeAdmin()`
or makes the bucket key, otherwise the one in the first grant log it is sent. So
without it, who is heard first matters. Either way the founder is stored beside
the bucket key and kept: no record that arrives later replaces it, and a restart
does not ask again. A `founder` option that differs from the stored one replaces
it (logged as `grant-log:founder-replaced`), but not while a bucket key is stored:
that key is for the other founder's bucket, so `founder()`, `becomeAdmin()` and
`grant()` reject with `code: 'CLOUD_STORAGE_FOUNDER_MISMATCH'` and no grant is
followed. Two buckets of the same name need a `dbName` each. A peer's own pod id
always replaces it: a creator that comes back with a new identity passes
`founder: node.podId` to go on with its stored bucket, and peers that hold the
key under the old one join again with a new `dbName`.

A bucket key stored by a release that did not keep the founder has none beside
it. That peer goes on reading and writing, but sends the key to nobody until it
is given `founder`, or `becomeAdmin()` is called on the peer that created the
bucket. `MeshKv` and `createGrantLogService()` take `founder` too; a `MeshKv`
store lives in memory, so there pass it on every start.

A granted peer that an earlier release let make a key of its own cannot read the
bucket, and the key it is sent is refused: a stored key is never replaced, because
objects may need it. Such a peer joins again with a new `dbName`. What it wrote
under its own key stays readable under the old one. There is no repair in place
(#518): another tab may be writing with the old key.

Revoking `admin` ends an admin's authority from that point in the log, but the
order of the log is the signers' own clocks and grants already made stay. To cut
off an admin you no longer trust, create a new bucket.

`examples/09-cloud-storage.mjs` is the full story end to end, runnable with
plain `node`. `test/real-peer/cloud-storage.test.mjs` proves the identical
composition over an actual WebRTC connection. **New to building a
mesh-native service yourself?** `docs/building-mesh-services.md` is the
reusable guide this phase (K, the plan's capstone) produced — the
`MeshService` attach contract, the control/data-plane transport split, the
CRDT-manifest-plus-content-addressed-chunk pattern, the signed
GrantLog pattern, and the key-distribution pattern, each with pointers to
the real code, written so the *next* mesh-native service doesn't have to
rediscover these same design questions from scratch.

## Torrent service: durable stores, authorization and serve limits

`createTorrentService()` (`mesh-torrent.mjs`) distributes content in
SHA-256-addressed pieces: a downloader fetches each piece from whichever peer
holds it, and a finished downloader becomes a seeder. By default everything is
in memory and open to any peer that knows the magnet URI. These options change
that; all are optional.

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
  maxConcurrentServes: 16,          // chunk-responses in flight, all peers (0 = unlimited)
  maxConcurrentServesPerPeer: 4,    // ... per requesting peer
  maxBytesPerPeerPerSec: 4 * 1024 * 1024, // served-bytes budget per peer (default 0 = unlimited)
  maxAnnouncesPerPeerPerMinute: 30, // inbound announces accepted per peer
}))

await torrent.api.ensureLoaded() // after a reload: also restores listTorrents()
const info = await torrent.api.seed('some text')   // strings are UTF-8 encoded
```

- **`chunkStore`** is any object with `save(cid, bytes)`, `get(cid)`,
  `has(cid)` and `remove(cid)`, each sync or returning a Promise. The in-memory
  `ChunkStore` and the IndexedDB-backed `IndexedDBChunkStore` from
  `@johnhenry/browsermesh-sync` both fit; the service is tested against both.
- **`manifestStore`** is `{ get(magnetURI), set(magnetURI, manifest),
  delete(magnetURI), entries() }` (sync or async). Each manifest is a small
  JSON-safe record. It is the index of what the node holds, and a node only
  serves pieces that one of its manifests lists, so persist both stores or
  neither. `TorrentManager` accepts the same two options (plus `chunkSize`).
- Stores you pass in belong to you: `destroy()` never clears them.
- **`authorize`** runs before every manifest and piece is served. A refused
  request gets exactly the reply an unknown one gets (`manifest: null` /
  `error: 'not-found'`), so a peer cannot probe what exists. `cid` is the
  SHA-256 hex CID of the whole content; `chunkCid` is set for `kind: 'chunk'`.
- Over a serve cap a requester is told `busy` (whatever it asked for) and
  downloaders back off and retry. Caps and `authorize` never apply to the
  downloading side.
- Events: `torrent:chunk-served`, `torrent:chunk-received` (as before), plus
  `torrent:request-denied`, `torrent:serve-busy` and `torrent:download-failed`.

### Downloading: `onManifest`, `onProgress`, concurrency, bounds

```js
const { data, info } = await torrent.api.download(magnetURI, {
  peers: [seederPubKey],
  // Awaited once the manifest is known and BEFORE any piece is requested or
  // stored: a quota gate. Return false (or throw) to abort; nothing is fetched.
  onManifest: async (manifest) => manifest.size <= await myQuota.remaining(),
  // Once per piece: { received, total, bytes, size, cid, from } (from is null
  // for a piece already in the local store). A throw in here is logged only.
  onProgress: ({ received, total, bytes, size }) => bar.set(bytes / size),
  concurrency: 4, // pieces in flight, 1-32; 1 is strictly sequential
})
```

- **`onManifest(manifest)`** gets a copy with `magnetURI`, `infoHash`, `name`,
  `size`, `chunkSize`, `chunkCids`, `cid`. Returning `false` rejects the download
  with `err.code === 'manifest-rejected'`; a throw or rejection propagates as
  is; any other return value lets it proceed.
- **`concurrency`** defaults to the service's `downloadConcurrency` (4). Each
  provider is still held to its own serve caps: a `busy` answer is retried with
  backoff (`busyRetries`, `busyBackoffMs`) rather than failing the download.
- **Cleanup.** If a download fails after storing some pieces, the pieces that
  call wrote itself, and that no held torrent lists, are removed again, so a host
  that accounts for storage stays consistent. Pieces already in the store before
  the download are never touched.
- **Remote manifests are bounded.** A manifest another peer announces or sends
  is ignored (and its sender recorded as nobody's provider) unless it lists at
  most `maxManifestChunks` pieces (default 16384), declares at most
  `maxManifestSize` bytes (default unlimited), has only 64-hex SHA-256 piece
  CIDs, and has a piece count that matches its size (`ceil(size / chunkSize)`).
  At most `maxRemoteManifests` (default 64) are remembered: the least recently
  used is forgotten together with the providers recorded only for its pieces. A
  manifest an in-flight download is using is never evicted.

### Using real WebTorrent

`TorrentManager` and `createTorrentService()` never load anything from the
network. For real BitTorrent swarming give them the library:

```js
import WebTorrent from 'webtorrent'
createTorrentService({ webtorrent: WebTorrent })       // the class: built and destroyed for you
createTorrentService({ webtorrent: new WebTorrent() }) // or a client of your own, left running on destroy()
```

`window.WebTorrent` / `globalThis.WebTorrent` is still picked up when present.
With neither, `available` is `false` and the in-memory mesh-native path is used
(the one `createTorrentService()` serves from anyway). Earlier releases
imported `webtorrent` from `esm.sh` on first use, which hangs offline and fails
under a strict CSP; that import is gone.

## Ledgers and escrow: which class is which

Four classes cover two ideas, and each public name belongs to exactly one:

| Name | Module | Model | Use it for |
| --- | --- | --- | --- |
| `CreditLedger` | `payments.mjs` | **Canonical ledger.** One pod, one balance: `credit(amount, from)`, `debit(amount, to)`, `transfer(peerLedger, amount)`, every change an immutable entry. | A pod's own balance; what `PaymentRouter.getLedger()` returns; what the replicated/consensus path assumes. |
| `MultiPartyCreditLedger` | `peer-payments.mjs` | One book, a balance per pod: `charge(podId, amount)`, `credit(podId, amount)`, `transfer(from, to, amount)`, `calculateCost()`, events. | A hub that keeps everyone's credits (a compute marketplace). Formerly also called `CreditLedger`. |
| `EscrowManager` | `peer-escrow.mjs` | **Canonical escrow.** Contracts with conditions (`result_hash_match`, `attestation_quorum`, `manual_approval`, timeouts), `dispute()`, a `mutateLedger` hook, `createEscrowService()` for the wire. It moves funds through a ledger. | Anything that actually holds credits. `createMeshNode({ enableEscrow })` uses it. |
| `SimpleEscrowBook` | `payments.mjs` | A flat record: `held` then `released`/`refunded`/`expired`. No conditions, no disputes, and it moves **no** balance. | What `PaymentRouter.getEscrow()` keeps to track `ESCROW_CREATE` wire messages. Formerly also called `EscrowManager`. |

`EscrowManager` accepts either ledger: with a `CreditLedger` it calls
`debit()`/`credit()` (that ledger has one balance, so use it when the local pod
is the payer, or pass `mutateLedger` to account for a counterparty); with a
`MultiPartyCreditLedger` it calls `charge()`/`credit()` so payer and payee each
move their own balance. `PaymentRouter`'s `SimpleEscrowBook` stays a wire
mirror and is a separate book from an `EscrowManager` you create, but the router
can see both: `router.attachEscrowManager(manager)` makes `router.listEscrows(podId?)`
and `router.getEscrowById(id)` return one normalized view (`source: 'wire'` or
`'manager'`), and the escrow sweeper also expires the manager's due contracts.
By default an inbound `ESCROW_CREATE` is still only recorded in the book; it does
not debit anything (the payer is a remote pod). To have it create a real,
funded contract, opt in with `router.attachEscrowManager(manager, { delegateWire: true })`:
the sending pod becomes the payer and the manager debits it, so the manager
needs a per-pod ledger (a `MultiPartyCreditLedger`, or a `mutateLedger` hook
that debits that pod; a single-owner `CreditLedger` would debit the local
balance whoever sent the message). A payer who cannot fund the amount, or a
malformed message, creates nothing, and the escrow is not also mirrored into the
book (`listEscrows()` shows it once, as `source: 'manager'`).

**Ledger hook (`attachEscrowLedger`).** The preferred way to take real escrows
from the wire is to give the router the ledger as a hook, the shape
`EscrowManager` already accepts: `router.attachEscrowLedger((op, amount, podId, memo) => ..., opts)`
(`'debit'` must throw or reject when the balance is short, so nothing is held;
`'credit'` pays or refunds). The documented default shape is a per-pod ledger:
`attachEscrowLedger(createMultiPartyLedgerHook(multiPartyLedger))` (see
`examples/20-escrow-over-the-wire.mjs`). Nothing is on by default, and with no
hook the `SimpleEscrowBook` mirror behaves exactly as before. With a hook:

- the payer is the **authenticated sender** (the `fromPodId` your transport wiring
  passes, which must be the link's verified identity or a routed envelope's
  verified originator, never a message field); a `payerPodId` in the message that
  differs is refused (`payer-mismatch`) before any ledger call;
- the message's `escrowId` is the request id: a repeat from the same sender is
  answered with the first outcome and not charged again (ids remembered:
  `maxRemembered`, default 10000; a failed attempt is not remembered, so it can be
  retried);
- an escrow is taken only for this pod as payee unless `acceptPayee` says
  otherwise (a broadcast addressed to another pod debits nobody here);
- bounds: `maxAmount` (1,000,000), `maxMemoBytes` (256), `maxTimeoutMs` (30 days),
  escrow id `[A-Za-z0-9_.:-]{1,128}`;
- the subscriber resolves `{ ok: true, escrowId }` or `{ ok: false, code }`, and
  `router.handleEscrowCreate(payload, peer)` rejects with an `EscrowWireError`
  carrying the same named `code` (`payer-mismatch`, `bad-amount`,
  `amount-too-large`, `memo-too-large`, `ledger-refused`, ...);
- every refusal is reported to `onAudit` as `{ type: 'escrow-create-refused', reason, peer, escrowId }`
  (a repeat as `escrow-create-duplicate`). Events carry no amount and the router
  logs none; note that `EscrowManager` itself logs the amount of a created
  contract through its `onLog` at `info`, which this router leaves unset.

## Putting it all together: sync + kernel-gated mesh + relay on one connection

Every composition layer above (`enableSync`, a `Kernel` wired via
`createMeshKernel({ peerNode })`, and `enableRelayHost`) attaches to the
*same* `PeerNode` independently -- nothing about wiring one requires or
excludes the others, and each dispatches on `PeerNode`'s shared
`onIncomingData()` bus, filtering by its own `envelope.type` (`'mesh-sync'`,
`'mesh-relay'`; the kernel's `caps.mesh` view is unfiltered -- see below).

`test/real-peer/full-pipeline.test.mjs` proves all three actually compose on
one live, real WebRTC connection: CRDT sync converges, a kernel tenant's
`caps.mesh.send()`/`onReceive()` moves real bytes, and a mesh-relay round
trip completes, all interleaved on the same `PeerNode` pair, with no
envelope-type collisions or dispatch corruption between them.
`examples/07-full-mesh-pipeline.mjs` is the same story narrated for a human
reader (in-process simulated connection, like `06`).

One property worth knowing if you wire a kernel mesh capability alongside
sync/relay: `Kernel#meshFor()`'s `onReceive` is **not** scoped by
`envelope.type` the way `MeshSyncBinding`/`MeshRelayHost` are -- a kernel
tenant's `caps.mesh.onReceive` callback sees every inbound payload on the
connection, including `mesh-sync`/`mesh-relay`-typed envelopes not meant for
it (harmless -- those envelopes are just plain objects with a `.type` field
tenant code can filter on itself if it cares, but worth knowing rather than
assuming the view is pre-filtered).

## Sending to peers: wire format, the bulk lane and `broadcast()`

**What goes on the wire.** A real transport (`RTCDataChannel`, `WebSocket`)
carries only strings and binary. `PeerNode.sendTo(pubKey, envelopeObject)` and
`ctx.sendTo()` hand the transport an object; the transports in
`@johnhenry/browsermesh-transport` encode it as JSON text (strings and binary
go out unchanged -- see `encodeWireData()` there), and a service receives it
back as the parsed object through `ctx.onIncomingData()`. That parse accepts
either form, so it works for transports that deliver text and for in-process
nodes that pass objects. `PeerNode.onIncomingData()` is the raw bus: it hands
subscribers exactly what the transport delivered, so a direct subscriber that
wants objects should parse JSON-object text itself (every raw subscriber in this
package -- mesh-sync, the relay host and backend, the pod-host service,
`BrowserMeshWebSocket`, `createPeerNodeTransport` -- does, through one shared
`decodeWireData`; a test fails if a new one does not). If you write your own
transport, make `send()` follow the same rule -- forwarding an object to
`RTCDataChannel.send()` turns it into the text `"[object Object]"` with no
error.

**The bulk lane.** The WebRTC transport opens a second, unordered `mesh-bulk`
data channel so a large payload does not sit in front of control traffic.
Select it per send:

```js
await peerNode.sendTo(pubKey, envelope, { channel: 'bulk' })   // PeerNode
await ctx.sendTo(pubKey, 'chunk-response', payload, { channel: 'bulk' }) // MeshService ctx
```

`channel` is `'control'` (the default; the transport is then called exactly as
before) or `'bulk'`; anything else throws a `TypeError`. It reaches the
transport as `send(data, { channel })`. A transport with no bulk lane ignores
the option, and the WebRTC transport falls back to its control channel when the
bulk channel is not open, so the same code works against an older peer. The
chunk-carrying services -- chunk replication (`chunk-push`,
`chunk-fetch-response`) and the torrent service (`chunk-response`) -- already
send on the bulk lane; requests and acknowledgements stay on control. Use it in
your own service for any payload that is large or arrives in a burst.

### Large messages

One message over WebRTC may have 262,144 bytes, and over a wsh link 1 MiB. `PeerNode.sendTo()` and `ctx.sendTo()` cut a larger one into
pieces, up to 4 MiB, and the node of the peer puts it together again, so every service gets it as one message. You need not turn it on.

- **The promise** of such a `sendTo()` resolves when the peer has all of the message. It rejects with the `code` `MESSAGE_TOO_LARGE` above
  4 MiB, and with `LARGE_MESSAGE_LOST` if the connection ends before that, the peer started over, does not take it, or takes no piece for
  30 s. It is not sent again by itself. (After `LARGE_MESSAGE_LOST` the peer may have it all the same, if only its last answer was lost.)
- **Peers with an earlier release** are sent no pieces. The node asks once per connection, when it first has something large. An earlier
  release does not answer (an application there that listens with `onIncomingData()` gets one message that it does not know,
  `{ type: "mesh:large", kind: "ask", v: 1 }`), and after 5 s the message goes to the link whole. The link refuses it, with the same error as before. Later
  ones get the error at once.
- **Order.** Smaller messages that are sent meanwhile do not wait, so they arrive before the large one. If the order matters, `await` the
  large one first. `BrowserMeshWebSocket` keeps the order by itself.
- **Memory.** At most four pieces of 128 KiB of a message are on their way without an answer, and at most 8 MiB of unfinished messages
  from one peer are held, over all of its connections. More is refused. A message that stops halfway is dropped after 30 s.
  The 8 MiB are for each peer and add up over all of them, so a node that accepts strangers should also limit how many peers it has.
- A `Blob` is not cut: use its `arrayBuffer()`. For whole files take the file transfer or `CloudStorage`; both send them in chunks.
- Each service keeps its own limits, for example 1 MiB for a body of `mesh-rpc`.

**Sending to everyone.** `PeerNode.broadcast(data, { channel, exclude, concurrency })`
sends to every connected peer -- one send per peer, at most `concurrency` (default
8) in flight. A peer whose send fails does not stop the others: errors are
collected, never thrown.

```js
const { sent, failed } = await peerNode.broadcast({ type: 'hello' }, { exclude: [somePubKey] })
// sent: ['pk1', 'pk2'], failed: [{ pubKey: 'pk3', error: 'Data channel not open' }]
peerNode.on('broadcast', ({ sent, failed }) => { /* fires after each fan-out */ })
```

`exclude` is an array, a `Set` or a `(pubKey) => boolean` predicate.

**Wiring payments, consensus, migration and group keys.** `PaymentRouter`,
`ConsensusManager`, `MigrationEngine` (`@johnhenry/browsermesh-sync`) and
`GroupKeyManager` (`@johnhenry/browsermesh-core`) each take a host-supplied
`wireTransport(broadcastFn, subscribeFn)`. `createPeerNodeTransport(peerNode)`
builds that pair from a `PeerNode`:

```js
import { createPeerNodeTransport } from '@johnhenry/browsermesh-apps'

const { broadcastFn, subscribeFn } = createPeerNodeTransport(peerNode)
paymentRouter.wireTransport(broadcastFn, subscribeFn)
consensus.wireTransport(broadcastFn, subscribeFn)
```

Messages travel as `{ type: <wire type>, payload, from }`. The `fromPodId` a
handler receives is the peer the message actually arrived from, not the
envelope's own `from` field, which a remote peer could set to anything.
`broadcastFn` never rejects, so it is safe to call fire-and-forget.

`test/real-peer/wire-envelope.test.mjs` runs all three over a real
`RTCPeerConnection` pair (`npm run test:real-peer`).

## Message channel: `createMeshChannelService`

`mesh-rpc` is HTTP-shaped (`{ method, path, headers, body }` in, a status out,
a JSON body of at most 1 MiB) and stays exactly as it is. A second service,
`createMeshChannelService()` (`mesh-channel.mjs`, also `@johnhenry/browsermesh-apps/mesh-channel`),
sits beside it on its own envelope type for protocols that need a message
layer. Over one link per peer it gives both sides:

- requests in both directions (ids are per direction), `notify`, and
  `ctx.progress(value)` per request;
- cancel per request: the callee's handler gets `ctx.signal`; the caller's
  late results are dropped;
- native `Uint8Array` values anywhere in a message (a small self-contained
  codec; base64 only carries chunks inside the JSON envelope and is not part
  of the API);
- a negotiated maximum message size, enforced from a message's first chunk
  (its announced length), before anything is assembled, and locally before
  anything is sent;
- credit-based flow control in bytes: a sender may have at most the receiver's
  `window` of unconsumed bytes in flight, so a slow reader bounds a sender's
  memory (and a reader that stops stops the sender);
- `maxInflight` requests per peer, a `close()` that rejects every pending
  request, and the caller's verified identity (`ctx.peer`, the key the session
  is bound to; never a field of the message) in every handler.

```js
const a = attachService(nodeA, undefined, createMeshChannelService())
const b = attachService(nodeB, undefined, createMeshChannelService({
  // Runs the moment the link exists, before any request can arrive on it.
  onLink(link) {
    link.onRequest('read', async ({ path }, { peer, signal, progress }) => {
      // authorise `peer` yourself, e.g. ctx.registry.checkAccess(peer, ...)
      await progress({ chunk: new Uint8Array(4) })
      return { data: new Uint8Array(10) }
    })
  },
}))
const link = await a.api.open(nodeB.podId)
const { data } = await link.request('read', { path: 'x' }, { signal, onProgress })
```

Like `mesh-rpc`, it does not authorise anything itself. Compatibility: the
first thing sent to a peer is one `hello`; a peer that does not run the
service ignores it and `open()` rejects with `MeshChannelError`
(`code -32000`, `reason 'unsupported'`) after `handshakeTimeoutMs`; pass
`peerSupports(peer)` to refuse without sending even that. Every frame now also
carries the link's session id (`sid`): a frame for another link than the one a
peer holds (the late close of a link that was replaced) is dropped, a frame with
no `sid` (an older peer's) is accepted as before, and a peer that predates the
field ignores it. When the node reports that the transport to a peer closed and
the peer has no other active session, the link to it closes at once. See
`examples/17-mesh-channel.mjs` and the module comment in `mesh-channel.mjs`
for the wire frames, the memory model and the error codes.

## Protocol channels, streams and per-root authorisation

`createMeshProtocolService()` (`protocol-channel.mjs`) puts named, authorised
protocols on a channel link: a server registers `serveProtocol(name, handler)`,
a client calls `openProtocol(peer, name)`, and opening needs the scope
`protocol:<name>:open` (default deny). A layered protocol is written against the
small channel interface (`request`, `notify`, `onRequest`, `onNotification`,
`onMessage`, `onClose`, `peer`, `maxMessageBytes`) and runs unchanged over the
mesh, an in-memory duplex or anything else that satisfies
`assertProtocolChannel`.

**Streams** (`protocol-stream.mjs`, also `@johnhenry/browsermesh-apps/protocol-stream`):
`createStreamLayer(channel)` moves a body larger than one message, bounded,
backpressured and cancellable.

```js
const streams = createStreamLayer(channel, {
  window: 256 * 1024,      // bytes of one stream the receiver will hold unread (and grants the writer)
  maxStreamBytes: 2 ** 30, // the most one stream may carry
  authorize: (meta, { peer }) => roots.assert(peer, meta.root, 'write'), // before the open is answered
})
streams.onStream(async (reader, { meta, peer }) => {
  for await (const chunk of reader) sink.write(chunk)   // each read hands credit back
})

const w = await streams.open({ root: 'inbox', name: 'big.bin' }, { signal })
await w.write(bytes)   // waits for credit; a reader that stops reading stops the writer at one window
await w.end()          // or w.abort(reason); reader.cancel(reason) from the other end
await streams.sendBody(readableStreamOrAsyncIterable, meta)   // also bytes; reader.bytes({ maxBytes }); reader.toReadableStream()
```

The receiver grants a byte window when a stream opens and the reader returns
credit as it consumes chunks (the same credit scheme as the link, one level up
and per stream), so memory per stream is bounded by the window whatever the
writer does, and a stalled stream does not hold the link or other requests on
the channel. A writer that ignores its credit, sends out of sequence or past
`maxStreamBytes` is cut off (`stream-violation`, `stream-too-large`); a closed
channel fails every stream (`channel-closed`). Stream frames are ordinary
notifications and one `stream.open` request, so a peer that does not run the
layer answers -32601 and nothing else is sent to it.

By default a peer that keeps breaking those rules loses one stream at a time and
can go on for ever. Pass `maxViolations` (a positive whole number) to give each
peer a budget, counted across all of its streams: every rule a stream breaks
(data out of sequence, past its credit, past the chunk or stream size, without
bytes) and every open this end refuses for a reused or invalid id or for being
past `maxStreams` is one. More than the budget cuts the peer off: every stream
fails with `stream-abuse`, `onAbuse(reason, violations)` is called once, later
opens are refused (`stream-abuse`) and nothing else it sends is processed or
answered. `streams.violations` and `streams.abused` report the state. Receive-side
only: no frame on the wire changes, so an older peer is unaffected, and a peer that keeps the
rules is never counted. Off unless given.

```js
const streams = createStreamLayer(channel, { maxViolations: 16, onAbuse: () => channel.close() })
```

**Per-root authorisation** (`protocol-roots.mjs`): a protocol with several named
roots (`docs`, `logs`, ...) asks the registry about the root a request names, for
the channel's verified peer, on every request. The scope is
`<protocol>:<root>:<action>` (`objects:docs:get`), default deny, with the
registry's wildcards (`objects:*:get`, `objects:docs:*`), expiry and revocation
(the next request is refused).

```js
const roots = service.api.rootAuthorizer('objects', { actions: ['get', 'call', 'set'] })
channel.onRequest('get', roots.guard(({ root, path }) => read(root, path), { action: 'get', root: p => p.root }))
registry.grantCapabilities(peer, ['protocol:objects:open', ...roots.scopes('docs', ['get'])])
roots.can(peer, 'docs', 'set')            // false
roots.allowed(peer, allRoots, 'get')      // the roots this peer may read
```

`createRootAuthorizer({ protocol, check })` takes any `check(peer, resource, action)`.
Root and action names cannot carry scope syntax (no `:` or `*`). An open stream or
subscription was authorised when it started; call `can()` again where a long-lived
one needs it.

## `fetch()`/`WebSocket`-shaped mesh access: `browserMeshFetch` and `BrowserMeshWebSocket`

Two web-standard-API-shaped wrappers over a mesh connection, so existing
code that already expects `fetch(url) -> Response` or `new WebSocket(url)`
can reach a mesh-addressable pod (`mesh://podId/path`) without learning
`PeerNode`'s raw `sendTo()`/`onIncomingData()` API. Both are built on
`mesh-rpc.mjs`'s `createMeshRpcService()`, a general-purpose request/response
transport over the same `ctx.sendTo()`/`ctx.onIncomingData()` convention
every `MeshService` in this family uses (attach it via
`attachService(peerNode, network, createMeshRpcService({ onRequest }))`, or
pass it through `createMeshNode({ services: [...] })`).

**Authorization boundary, stated explicitly because it's easy to miss:**
neither transport checks `registry.checkAccess()` against any fixed
resource/scope -- a general-purpose RPC/duplex channel has no fixed resource
to check a scope against. Deciding what `{method, path}` combinations (for
`browserMeshFetch`) or which `(fromPubKey, path)` connections (for
`BrowserMeshWebSocket`) are allowed is the *responding pod's own*
`onRequest`/`onConnection` handler's job, the same way a real HTTP server's
application code owns its own authorization, not its TCP/TLS transport
layer.

### `browserMeshFetch`

`createBrowserMeshFetch(api, { bodyMode: 'http' })` accepts standard HTTP body
types and sends their exact bytes, including native multipart form headers.
Passing a `Request` also selects that behavior. The default `bodyMode:
'structured'` retains the original JSON-oriented convention: JSON-looking
string inputs are parsed before the handler receives them. Both modes preserve
binary responses and return null bodies for HEAD and status 204, 205 or 304.
The factory runs in browsers without Node globals. Mesh IDs remain case
sensitive; prefer `mesh://` addresses when representing cryptographic IDs,
since ordinary HTTP URL hostname handling can lowercase them.

This is bounded, buffered RPC rather than a streaming HTTP tunnel. The default
body cap is 1 MiB; `maxBodyBytes` can narrow the fetch adapter's upload cap and
the RPC service's request/response cap. A request or an answer that is larger
than one message of the link is sent in pieces (see [Large messages](#large-messages)).
If the other peer is on an earlier release, the limit of the link applies:
262,144 bytes for a whole message over WebRTC, so about 190,000 bytes in a
binary body. A request over the limit rejects. When the answer is over it, the
caller gets status 500 with the body `{ error: 'the answer could not be sent: ...' }`;
the handler has run. Large file transfer needs chunking or a streaming transport.

`createMeshRpcService()` accepts `maxInflight` (64), `maxIncoming` (64),
`maxIncomingPerPeer` (8), `maxBodyBytes` (1 MiB), and `requestTimeoutMs`
(10 seconds). Call `api.request(peer, request, { signal, timeoutMs })` to cancel
or bound an individual call. Handlers receive `signal`; only the original
caller may cancel their work. A matching response ID from another peer is
ignored. Cancel and timeout end local waiting and request remote cancellation;
they do not undo side effects or force a handler that ignores its signal to
stop. An unfinished handler continues to count against receiver admission.

Top-level `Uint8Array`, other array-buffer views and `ArrayBuffer` bodies use
the additive wire field `bodyEncoding: 'base64'`; plain JSON bodies keep their
previous wire shape. Binary calls and remote cancellation require updated
responders; older responders still support existing structured calls. This
transport supplies no resource grants: handlers must authorize the caller.

`createBrowserMeshFetch(meshRpcApi) -> (url, init) => Promise<Response>` binds
once to a live `mesh-rpc` service's `api` (the `{ request }` object
`attachService()` returns as `.api`) and hands back a plain function whose
call signature matches real `fetch(url, init)` exactly -- so it can be
dropped in anywhere something expects "a fetch-shaped function", with no
adapter:

```js
import { attachService, createMeshRpcService, createBrowserMeshFetch } from '@johnhenry/browsermesh-apps'

// on the peer being called:
attachService(bobNode, undefined, createMeshRpcService({
  onRequest: async ({ method, path, body }) => {
    if (method === 'GET' && path === '/status') return { status: 200, body: { ok: true } }
    return { status: 404, body: { error: 'not found' } }
  },
}))

// on the calling peer:
const { api } = attachService(aliceNode, undefined, createMeshRpcService({}))
const browserMeshFetch = createBrowserMeshFetch(api)

const res = await browserMeshFetch('mesh://bob-pod-id/status')
const data = await res.json() // { ok: true }
```

Error-vs-reject semantics deliberately match real `fetch()`, not a Service
Worker interceptor's "always resolve some Response" convention: a malformed
`mesh://`/`*.mesh.local` URL throws a `TypeError` *synchronously*, before any
Promise exists; a responding pod's `onRequest` throwing or returning a
non-2xx `status` still resolves a genuine `Response` (status/headers/body
shaped from whatever it returned); only a transport-level failure -- no
matching response within the timeout, or the peer being unreachable --
*rejects* the returned promise, matching what a real network-level `fetch()`
failure means.

### `BrowserMeshWebSocket`

A class implementing the standard `WebSocket` *instance* surface
(`readyState`, `onopen`/`onmessage`/`onerror`/`onclose`,
`addEventListener`/`removeEventListener`, `send()`, `close()`) over a
persistent mesh envelope channel. **One real, deliberate deviation from the
standard constructor:** `new WebSocket(url)` needs no extra arguments
because a browser's networking stack is an ambient, process-wide resource --
there is no mesh equivalent, so `new BrowserMeshWebSocket(url, opts)`
requires `opts.peerNode` (anything exposing `podId`, `sendTo()`,
`onIncomingData()` -- a real `PeerNode` satisfies this). Everything else
matches the standard instance shape as closely as this transport allows.

```js
import { BrowserMeshWebSocket, attachService, createMeshWebSocketService } from '@johnhenry/browsermesh-apps'

// on the peer accepting connections -- the ONLY side that needs a MeshService
// attached; a client-role BrowserMeshWebSocket subscribes directly to its
// own peerNode and needs nothing pre-attached:
attachService(bobNode, undefined, createMeshWebSocketService({
  onConnection: (fromPubKey, path) => path === '/chat', // accept/reject policy lives here
  onIncomingConnection: (session) => {
    session.onmessage = (event) => session.send(`echo: ${event.data}`)
  },
}))

// on the connecting peer:
const socket = new BrowserMeshWebSocket('mesh://bob-pod-id/chat', { peerNode: aliceNode })
socket.onopen = () => socket.send('hello')
socket.onmessage = (event) => console.log(event.data) // 'echo: hello'
```

The accept/reject handshake is `createMeshWebSocketService({ onConnection })`'s
job entirely: `onConnection(fromPubKey, path) -> boolean|Promise<boolean>`
decides per inbound connection attempt. No `onConnection` registered means
every inbound connection is rejected (the safe default -- an "open door" is a
worse default than an RPC transport's "not implemented" 501). A rejected
attempt fires the connecting side's `onerror` then `onclose` with code
`4403`; a connection that never gets a response within the open timeout
(10s default) closes with code `1006`, mirroring real `WebSocket`'s own
abnormal-closure code. `send()` throws `InvalidStateError` both before OPEN
*and* after CLOSE -- the latter a deliberate deviation from the WHATWG spec
(which silently drops a post-close `send()`), judged a worse default for
mesh code than a loud, discoverable throw. `close()` is a one-directional
notification, not a two-phase closing handshake -- there's no TCP-level
half-open state to model over a persistent mesh envelope channel. See
`src/mesh-websocket.mjs`'s module doc comment for the full wire-protocol and
binary-encoding (base64-over-JSON) writeup.

`examples/08-mesh-fetch-websocket.mjs` runs both APIs together end to end
(request/response, and a duplex exchange including both the accept and
reject halves of the handshake) over a simulated in-process connection.

**Considered, deferred:** extending this same "web-standard-API-shaped
wrapper" treatment to `WebTransport`/`RTCDataChannel` was evaluated and
deliberately not scoped here -- see `browsermesh-fetch-websocket.md`'s own
"Considered, deferred" section for the reasoning (mostly: avoid adding more
unconsumed wrapper surface before these two have a real caller).

## LLM tool-calling: `BrowserToolRegistry` and `createAgentRuntime`

A second, deliberately different composition pattern from `MeshService`:
where `MeshService`/`attachService()` (above) is "how a capability attaches
to a `PeerNode`," `BrowserTool`/`BrowserToolRegistry`/`createAgentRuntime`
is "how you expose local OR mesh-backed capabilities to an LLM-driven agent
loop." `compat.mjs`'s `BrowserToolRegistry` holds any number of `BrowserTool`
instances (`register`/`get`/`list`/`listSpecs`/`unregister`); `agent-runtime.mjs`'s
`createAgentRuntime({registry, llmFn})` is the actual conversation loop —
**browsermesh never calls a real LLM API itself** (no Anthropic/OpenAI SDK
dependency anywhere in this family); `llmFn(messages, toolSpecs) ->
{content?, toolCalls?}` is a required, caller-supplied callback, matching
`mesh-compute.mjs`'s `executeFn`/`mesh-agent-swarm.mjs`'s `agentProxy`
"bring your own X" precedent.

`mesh-orchestrator-tools.mjs`'s `registerOrchestratorTools()` is the worked
example of wiring a *mesh-backed* capability into this pattern: it
constructs `orchestrator.mjs`'s 15 real `Meshctl*Tool`s
(`meshctl_pods`/`meshctl_status`/`meshctl_exec`/`meshctl_deploy`/
`meshctl_top`/`meshctl_compute`/`meshctl_expose`/`meshctl_drain`, plus issue
#185 §8a item 4's hosted-pods control surface five —
`meshctl_spawn`/`meshctl_snapshot`/`meshctl_restore`/`meshctl_hosted_pods`/
`meshctl_hosts`) against a real, attached `mesh-orchestrator.mjs` service,
so an LLM-requested `meshctl_exec` tool call really dispatches through that
service's `checkAccess()`-gated wire protocol to a real remote peer.
`createMeshNode({enableAgentRuntime: true, enableOrchestrator: true})` wires
all of this for you, returning `node.toolRegistry` pre-populated and ready
to drive `createAgentRuntime({registry: node.toolRegistry, llmFn})`.

`examples/11-agent-tool-calling.mjs` runs the original eight end to end over
two real `createMeshNode()` peers, with a deterministic test `llmFn`. See
`docs/building-mesh-services.md`'s own "`BrowserTool`/`BrowserToolRegistry`/
agent runtime" section for the full design writeup, including two real bugs
found while building it and the recommended DI pattern for new tools going
forward.

### `meshctl_*` tools for hosted pods (issue #185 §8a item 4)

The five hosted-pods tools project `pod-host-service.mjs`'s eight-verb
control surface (see "Pod host service" below) into the same
`BrowserTool` shape, each calling straight through to `MeshOrchestrator`'s
own `spawnPod`/`snapshotPod`/`restorePod`/`listHostedPods`/`listPodHosts`
methods — which already dispatch over `pod-host-service.mjs`'s own mesh
protocol and are already gated by the target HOST's own
`checkAccess()`, independently of `mesh-orchestrator.mjs`'s
`RISKY_ACTIONS` gate that `meshctl_exec`/`meshctl_deploy`/`meshctl_drain`
use:

| Tool | Args | Calls |
| --- | --- | --- |
| `meshctl_spawn` | `{host, name, lane?, run, limits?, caps?, env?, budget?, restart?}` | `spawnPod()` |
| `meshctl_snapshot` | `{host, name}` | `snapshotPod()` |
| `meshctl_restore` | `{host, name}` | `restorePod()` |
| `meshctl_hosted_pods` | `{host}` | `listHostedPods()` |
| `meshctl_hosts` | `{}` | `listPodHosts()` |

**Auto host selection** (`meshctl_spawn` with `host: 'auto'`, or omitted):
the orchestrator "proposes, the host accepts" — it picks exactly one host
and never silently retries a different one after a refusal (an `EACCES`,
or any other `PodHostDriverError`, is reported as-is). Selection prefers
`listComputeCandidates()` (the same descriptor list `meshctl_compute`
reads), narrowed to hosts advertising `runtime:<lane>` and preferring one
with `availability: 'online'`. An ISOLATE-lane host has no `exec` by lane
definition, so it only appears in that list when spawn hosts are requested
(see "Spawn-only hosts and the compute scorer" below), which selection does;
if the registry exposes no candidates, selection falls back to
`listPodHosts()`, which reads the same runtime-registry peers directly. `MeshOrchestrator#listPodHosts()` is new
read-only bookkeeping this item adds: runtime-registry peers carrying a
`metadata.podHost` entry (i.e. anything projected through
`podHostRuntimePeer()`), returned as `{podId, lane, verbs, runtimeClasses,
shellBackend, resource, capabilities, hostedBy}`.

**Error mapping**: each tool's `error` field turns a `PodHostDriverError`
code into a lane-aware message rather than the raw errno-shaped code —
`ELANE` on `snapshot`/`restore` against an isolate host reads "isolate
pods cannot snapshot/restore; Durable Object hibernation is automatic, not
a verb you drive" (the same mapping the docs/hosted-pods.md §8a lane table
documents), `EACCES` names the host and the verb that was denied, and so
on for `ENOENT`/`EEXIST`/`ENOTSUP`/`ETIMEDOUT`/`EBUSY`.

**The `meshctl` text-command grammar** (`registerMeshctlBuiltins()`) grew
five subcommands matching the new tools one-for-one, usable from any shell
wired to `MeshOrchestrator`:

```
meshctl spawn <host|auto> <name> --lane <lane> --kind <kind> --ref <ref> [--entry <entry>]
meshctl snapshot <host> <name>
meshctl restore <host> <name>
meshctl hosted <host>
meshctl hosts
```

`examples/15-agent-spawns-hosted-pod.mjs` runs the whole story end to end:
a deterministic `llmFn` calls `meshctl_hosts`, then `meshctl_spawn` with
`host: 'auto'`, then `meshctl_hosted_pods`, `meshctl_snapshot`,
`meshctl_restore`, and finally the pre-existing `meshctl_drain` to drain
the host pod itself — composing the five new tools with the original
eight.

**Item 6's supervisor tools** (`meshctl_supervise`/`meshctl_supervised`,
and the `meshctl supervise`/`meshctl supervised` text commands) bring the
tool count to 15. `meshctl_supervise` accepts the same args as
`meshctl_spawn` plus `restart`/`links`, and calls
`orchestrator.getSupervisor()` then that supervisor's own `supervise()` —
see "Pod supervisor" above.

### IoT tools (opt-in)

`registerMeshTools()` registers the stream, file, DHT and GPU tools (12). The
three IoT tools need an implementation this package does not ship, so they are
registered only when you pass one, and the agent never sees tools that could
only fail:

```js
registerMeshTools(registry, multiplexer, fileTransfer, {
  iotBridge,      // enables iot_list and iot_send
  iotTelemetry,   // enables iot_telemetry
})
```

The duck types (also `IoTBridgeLike` / `IoTTelemetryLike` typedefs in `tools.mjs`):

```js
iotBridge = {
  // filter is undefined, or { protocol?, capability? }
  listDevices(filter) { return [{ deviceId, name, protocol, capabilities: ['read', 'write'] }] },
  async send(deviceId, payload) { /* deliver; throw or reject on failure */ },
}
iotTelemetry = {
  query(deviceId, since, until) { return [{ ts: 1700000000000, value: 21.5 }] }, // oldest first
  getStats(deviceId) { return { min, max, avg, count, last } /* or null when no samples */ },
}
```

A bridge or telemetry object missing one of those methods makes
`registerMeshTools()` throw a `TypeError` instead of failing later inside a tool.

## Verify argument order (caller-supplied callbacks)

Every signature check in browsermesh takes `(identity, signature, data)`, the
same as `crypto.subtle.verify`. This applies to the callbacks you hand in:

| Where | Callback shape |
|-------|----------------|
| `PaymentChannel` `opts.verifyFn` | `(publicKey, signature, data) => boolean` |
| chat service / `PeerChat` `verifyFn` | `(fromPubKey, signature, data) => boolean` |
| `GrantLog` / key-distribution `wallet.verify` | `(publicKeyBytes, signature, data) => boolean` |
| `TimestampProof.verify(verifyFn)` and `identity.verify` on `TimestampAuthority` | `(signerPodId, signature, data) => boolean` |
| `Attestation.verify(verifyFn)` | `(podId, signature, resultHash) => boolean` |

**BREAKING (apps 0.9.0):** `peer-timestamp` previously used
`(signature, data, signerPodId)` and `Attestation.verify` used
`(podId, resultHash, signature)`. Update those callbacks; swap the arguments.

An old-order callback used to return `false` for every message, silently,
because the library catches errors around callbacks. To make that loud, the
`PaymentChannel`, chat, `GrantLog` and key-distribution paths run a one-time
self-test the first time a callback is used (the probe is started when the
callback is passed in): the callback is called with a known-good Ed25519 test
vector (RFC 8032, test 2) in the new order. If it rejects that but accepts
`(publicKey, data, signature)`, a `TypeError` naming the new order is thrown
from the call that used it (for example `channel.receive()` or
`chat.receiveEnvelope()`), and every later call rejects the same way. A
callback that accepts the new order, or that rejects both orders (for example
it looks keys up in a directory the test key is not in), is left alone. The
self-test is skipped when `NODE_ENV` is `production`. Because the test vector
is fed to your callback once, spies on `verifyFn` see one extra call with
`Uint8Array` arguments.

The `peer-timestamp` paths also throw a `TypeError` if the first argument is a
64-byte signature.

## Runtime classes and placement lanes

[Issue #185](https://github.com/johnhenry/browsermesh/issues/185) ("Hosted
pods") proposes running `Pod` outside the browser, on a host someone else
operates, in one of two isolation lanes that the orchestrator places work
across. This package's WP4 slice wires the *vocabulary* and the
`ResourceScorer`/`execOnPod()` placement logic those lanes need; it does
**not** implement the placement RPC itself (spawning or restoring a hosted
pod) -- that is issue #185's WP2 (isolate pod host) and WP3 (microVM pod
host), separate deliverables.

`resources.mjs` exports two frozen constants naming the lanes:

| `RUNTIME_CLASS` | Meaning | Boundary | Good for |
| --- | --- | --- | --- |
| `'browser'` | A tab/iframe/worker pod the user owns | n/a (same trust domain) | everything today's mesh already does |
| `'node'` | A `ServerPod`-style Node process | OS process | shell, filesystem, native modules |
| `'isolate'` | A V8 isolate (workerd / Durable Object) | Language-level (V8) | JS/Wasm skills, agents, CRDT replicas |
| `'microvm'` | A Firecracker microVM running `ServerPod` | Hardware (KVM) | `execOnPod` shell commands, native binaries |

`ISOLATION` names the lane a `ComputeRequest` can require:
`'any'` (default), `'isolate'`, or `'microvm'`.

A `ResourceDescriptor` advertises which lanes it supports as
`runtime:<class>` capability strings (e.g. `'runtime:isolate'`), the same
convention `preferRuntimeClass` already used for
`runtime:<preferRuntimeClass>`. `runtimePeerToComputeDescriptor()` in
`orchestrator.mjs` derives these from a runtime-registry peer's
`metadata.runtimeClasses`, and also copies `metadata.hostedBy` onto the
descriptor's own `hostedBy` field -- the podId of the lane host a hosted
pod is a `child` of (issue #185 §7: "hosted pods are child-role pods of the
host pod").

### `ComputeRequest` placement fields

- `moduleType` now also accepts `'shell'` (alongside the existing `'wasm'`
  and `'js'`), for jobs that are a shell command rather than a
  wasm/js module.
- `constraints.isolation` (default `'any'`) is the request's lane
  requirement: `'any'` lets the scorer prefer a lane without requiring it;
  `'isolate'`/`'microvm'` hard-require that lane.
- Both are validated at construction time and round-trip through
  `toJSON()`/`fromJSON()`.

### `ResourceScorer` rules

`ResourceScorer.score()` applies the isolation lane **before** any of the
existing scoring (`preferRuntimeClass`, memory headroom, CPU, bandwidth --
all unchanged):

1. **Hard zero for `moduleType: 'shell'`** unless the descriptor advertises
   `runtime:microvm` -- a shell command can only ever run in a microVM pod,
   regardless of `constraints.isolation`.
2. **Hard zero when `constraints.isolation` is `'isolate'` or `'microvm'`**
   unless the descriptor advertises the matching `runtime:<isolation>`
   capability.
3. **`+25` lane preference when `constraints.isolation` is `'any'`**:
   `js`/`wasm` jobs get `+25` for `runtime:isolate`; `shell` jobs get `+25`
   for `runtime:microvm` (this is the same condition as rule 1's gate, so a
   shell job that clears the hard gate always gets the bonus too).

`ResourceScorer.lane(request)` is a static helper that reports the
*effective* lane for a request without consulting any descriptor --
`{ required, preferred }`, where `required` is set for a hard requirement
(explicit `isolation` or `moduleType: 'shell'`) and `preferred` is set when
`isolation` is `'any'` and the module type implies a lane. Useful for
logging/audit without re-deriving the scorer's own branching.

### `execOnPod()` isolate guard

Dispatching `execOnPod()` against a pod whose only advertised runtime class
is `'isolate'` (no `'microvm'`/`'node'`/`'browser'` class and no
`shellBackend`) is rejected before any remote dispatch: it records a
`remote_exec_denied` audit entry (`reason: 'isolate runtime cannot execute
shell commands'`, `layer: 'runtime'`, mirroring the existing
`remote_deploy_denied` record shape) and returns
`{ exitCode: 126, output: 'pod runtime "isolate" cannot execute shell
commands; use deploySkill or a microvm pod' }` instead of silently
dispatching a command the pod has no way to run. Use `deploySkill()`
(isolate pods can receive deployed skill code) or target a `'microvm'` pod
for shell execution.

### Placement audit vocabulary

`orchestrator.mjs` exports `PLACEMENT_AUDIT`, naming the placement
lifecycle this and future work packages write to the audit chain:
`placement_requested`, `placement_denied`, `placement_started`,
`placement_ready`, `placement_evicted` -- mirroring the existing
`remote_deploy_*`/`remote_exec_*`/`remote_compute_*` record families.
`MeshOrchestrator#recordPlacement(kind, details)` writes one through the
same `#recordAudit` path those use. The pod host service below is what
actually writes through it today, from both sides of a placement.

## Pod host service: spawning and controlling hosted pods

`createPodHostService()` is the gated, audited mesh service for **hosted
pods** — pods running on a machine someone else operates ([issue
#185](https://github.com/johnhenry/browsermesh/issues/185),
[`docs/hosted-pods.md`](https://github.com/johnhenry/browsermesh/blob/main/docs/hosted-pods.md)). It serves one
lane-agnostic verb set:

```
spawn   status   send   exec   snapshot   restore   drain   list
```

The protocol itself — the verbs, the podspec, the lifecycle state machine,
the wire envelopes, the error codes — is plain data in
`@johnhenry/browsermesh-pod`'s `host-protocol.mjs`, deliberately *outside*
this package so a Worker or a microVM guest can import it without the app
runtime. What lives here is everything that needs a `PeerNode`:
`PeerRegistry.checkAccess()`, the `AuditChain`, and the orchestrator's
`PLACEMENT_AUDIT` vocabulary.

Every later surface is a projection of this one service: `mesh://` routes,
`meshctl` LLM tools, an external CLI, a supervisor. None of them should
re-implement access control, validation or audit.

### Hosting: attach the service

```js
import { attachService, createPodHostService } from '@johnhenry/browsermesh-apps'
import { InMemoryPodHostDriver } from '@johnhenry/browsermesh-pod'

const handle = attachService(peerNode, undefined, createPodHostService({
  driver: new InMemoryPodHostDriver({ lane: 'node' }),  // or a real lane driver
  resource: 'pod-host',        // ACL resource every verb is checked against
  auditChain,                  // optional; writes PLACEMENT_AUDIT records
  hostLabel: 'alice-laptop',
  statusTimeoutMs: 5000,       // how long a spawn waits for driver.status(); Infinity: no limit
}))

handle.api.describe()
// { podId, lane: 'node', verbs: [...8], runtimeClasses: ['node'],
//   shellBackend: 'pty', deploymentSupport: { canDeploy: true },
//   capabilities: ['pod-host', 'exec'], resource: 'pod-host', hostLabel }

handle.api.runtimePeer()   // the runtime-registry peer shape the orchestrator reads
```

The `driver` is any object implementing `PodHostDriver` (a JSDoc typedef,
not a base class). Three exist today:

| Driver | Lane | Where |
| --- | --- | --- |
| `InMemoryPodHostDriver` | configurable (default `node`) | `@johnhenry/browsermesh-pod` — tests, examples, the reference implementation |
| `createVmPodDriver(vmPodHost)` | `microvm` | `spikes/vm-pod-host/src/driver.mjs` — Firecracker, via WP3's `VmPodHost` |
| `createIsolatePodDriver({baseUrl})` | `isolate` | `spikes/isolate-pod-host/src/driver.mjs` — workerd/Durable Objects, over HTTP |

### Driving: the client

```js
import { createPodHostClient } from '@johnhenry/browsermesh-apps'

const client = createPodHostClient({ peerNode, timeoutMs: 10_000 })

await client.spawn(hostPubKey, {
  name: 'transcoder',
  lane: 'microvm',
  run: { kind: 'command', ref: '/usr/bin/ffmpeg' },
  limits: { vcpus: 2, memMib: 512 },
  caps: ['net', 'fs'],
  budget: { credits: 25 },
  restart: { policy: 'on-failure', maxRestarts: 3 },
})

await client.exec(hostPubKey, 'transcoder', ['ffmpeg', '-version'])
await client.snapshot(hostPubKey, 'transcoder')
await client.restore(hostPubKey, 'transcoder')
await client.drain(hostPubKey, 'transcoder', { cascade: true })
await client.list(hostPubKey)
await client.describe(hostPubKey)

client.onEvent((hostPubKey, event) => {
  // event.kind is 'lifecycle' | 'log' | 'exit'
})
client.close()
```

One client talks to any number of hosts; responses are correlated by
`requestId`, so several verbs can be in flight at once. A request with no
answer inside `timeoutMs` rejects with `PodHostDriverError` / `ETIMEDOUT`,
and a remote `{code, message}` is rethrown as a local `PodHostDriverError`
— so `err.code === 'EACCES'` reads the same whether the refusal came from
the local driver or six hops away.

`MeshOrchestrator` wraps the four placement-shaped verbs and writes the
requester half of the audit trail itself:

```js
const orchestrator = new MeshOrchestrator({ peerNode, auditRecorder, podHostClient })
await orchestrator.spawnPod(hostPodId, spec)   // placement_requested → placement_ready
await orchestrator.snapshotPod(hostPodId, 'transcoder')  // placement_evicted
await orchestrator.restorePod(hostPodId, 'transcoder')   // placement_requested → placement_ready
await orchestrator.listHostedPods(hostPodId)
```

`podHostClient` is optional — one is built lazily from `peerNode` on first
use.

### Gating

Every verb is checked as `registry.checkAccess(pubKey, resource, verb)`,
i.e. the scope grammar is `pod-host:spawn`, `pod-host:exec`, … A denial
answers `EACCES`, emits `pod-host:denied` on the service's event bus, and
writes a `placement_denied` audit record. Verbs are independent: granting
`pod-host:status` does not grant `pod-host:exec`. A host serving several
tenants gives each its own resource (`resource: 'pod-host:tenant-a'`)
rather than trying to express tenancy inside one scope.

A scope applies to every pod under the resource, so within one resource a
requester holding `pod-host:status` or `pod-host:list` can read the others'
pods. What it reads is limited: `env` values and `run.input` in a pod's
`spec` are returned as `"[redacted]"` (the names stay) to every requester
except the one that spawned that pod through this service; a pod the service
did not spawn is redacted for everyone.

**A pod belongs to the requester that spawned it.** The verb on the resource is
necessary but not sufficient: `send`, `exec`, `snapshot`, `restore` and `drain`
on an existing pod also need the requester to have spawned it through this
service, or an explicit grant on the pod itself, whose resource is
`<resource>/<pod name>` (for example
`registry.grantCapabilities(carol, ['pod-host/web:drain'])`; a grant of the
verb on the resource alone does not delegate). A pod the service did not spawn
(made directly on the driver, or before the service restarted: ownership is
held in memory) has no owner and needs such a grant. A name the driver does
not know still answers `ENOENT`. `status` of another's pod still works, with
its `env` values and input redacted, and registers no interest in the pod's
events (its log and lifecycle events go only to the owner and to requesters
granted something on the pod). A refusal answers `EACCES`, emits
`pod-host:denied` and writes a `placement_denied` record. Separate resources
remain the way to keep tenants' scopes apart.

Who gets a pod's events is asked again for every event: a requester that no
longer holds a verb on the host, or neither owns the pod nor holds a verb on it,
is sent none. The earlier owner of a name that is used again has no part in the
new pod, from the moment the spawn begins. Nor does the new owner see the `env`
values and `run.input` of the earlier pod; until the driver has the new one, its
other verbs answer `EBUSY`. A spawn of a name that has a pod is refused with
`EEXIST` before the driver is asked to start it, and so is the second of two
spawns of one name at the same time. A spawn asks the driver's `status()` first: if that takes longer than
`statusTimeoutMs` it fails with `ETIMEDOUT`, and if it fails with anything but
`ENOENT`, the request fails with it.

The last requester that spawned a name keeps it after the pod is gone. A pod
that the host then starts itself, directly on the driver, under that name is
that requester's too: use a name of your own for such a pod.

`describe()` is **not** gated, and travels on its own `pod-host:describe`
envelope rather than as a ninth verb: it returns only what the host would
publish in its announce metadata anyway, and a peer has to be able to find
out a host exists before it can ask to be granted anything on it.

### Which lane can do what

```js
import { POD_LANE_VERBS, laneSupports } from '@johnhenry/browsermesh-pod'
```

| Lane | `spawn` | `status` | `send` | `exec` | `snapshot` | `restore` | `drain` | `list` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `isolate` | ✓ | ✓ | ✓ | `ELANE` | `ELANE` | `ELANE` | ✓ | ✓ |
| `microvm` | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| `node` | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| `browser` | ✓ | ✓ | ✓ | `ELANE` | `ELANE` | `ELANE` | ✓ | ✓ |

`ELANE` means "this lane structurally cannot" (a V8 isolate has no shell);
`ENOTSUP` means "this driver did not implement an otherwise lane-compatible
verb" (WP3's `VmPodHost` has no message path yet, so the microvm driver
answers `send` with `ENOTSUP`). The distinction matters to a caller
deciding whether to retry elsewhere or give up on the whole lane.

### Observability and audit

The service's `attachService()` handle emits `pod-host:request`,
`pod-host:denied`, `pod-host:completed` and `pod-host:event`. With an
`auditChain`, the host writes `placement_requested` / `placement_started` /
`placement_ready` / `placement_denied` / `placement_evicted`. The requester
writes its own records through `MeshOrchestrator#recordPlacement()`: the two
chains are independent, with independent authors, by design — a host's audit
log is not evidence to the requester and vice versa.

### Spawn-only hosts and the compute scorer

`runtimePeerToComputeDescriptor()` only returns a compute descriptor for peers
whose capabilities include `shell`/`exec`/`tools`. An isolate-lane pod host has
no `exec` by definition, so `listComputeCandidates()` and
`selectComputeTarget()` do not return it by default, and nothing that needs a
shell (`runComputeTask()`, `execOnPod()`) can be routed to it.

For *placement* (choosing where to spawn a pod) pass
`{ includeSpawnHosts: true }`: `listComputeCandidates(constraints, { includeSpawnHosts: true })`
and `selectComputeTarget({ includeSpawnHosts: true, ... })` then also return
pod hosts that serve `spawn` but have no shell. Such a descriptor carries
`spawn` and `runtime:<lane>` but never `compute`, and `selectComputeTarget()`
only returns one while the scorer rates it above zero for the request (a
`shell` module, or a lane it does not offer, never falls through to it).
`pickAutoHost()` uses this, so an isolate host is now found by candidate
scoring rather than by the `listPodHosts()` fallback (kept for registries that
do not expose candidates).

A runnable end-to-end walkthrough is
[`examples/13-pod-host-service.mjs`](https://github.com/johnhenry/browsermesh/blob/main/examples/13-pod-host-service.mjs).

## Pod supervisor

`createPodSupervisor()` (`pod-supervisor.mjs`) is [issue
#185](https://github.com/johnhenry/browsermesh/issues/185)'s item 6: the
last row of the control-surface table, `restart` policy + `status`/`spawn`/
`drain` in a loop. The precedent is OTP, three ideas composed rather than
reinvented:

- **links** — parent/child pod relationships that cascade on drain (a
  general form of [§7](https://github.com/johnhenry/browsermesh/blob/main/docs/hosted-pods.md#7-identity-trust-and-what-hosting-cannot-promise)'s
  "hosted pods are child-role pods of the host").
- **monitors** — be told when a pod you care about dies, without taking
  responsibility for it.
- **supervisors** — `podspec.restart` (`host-protocol.mjs`) finally gets an
  implementation.

**The one rule that matters: a restart is a NEW `spawn` request the host
may refuse.** Every (re)spawn goes through `orchestrator.spawnPod()` (the
gated `PodHostClient` round trip, which also writes the requester-side
`PLACEMENT_AUDIT` trail for free) or, with no orchestrator, straight
through an injected `PodHostClient` — never the driver directly, never
bypassing `pod-host-service.mjs`'s gate.

```js
import { createPodSupervisor } from '@johnhenry/browsermesh-apps'

const supervisor = createPodSupervisor({ orchestrator }) // or { client, peerNode }

const { ref } = await supervisor.supervise(hostPodId, {
  name: 'worker', lane: 'node', run: { kind: 'command', ref: '/bin/worker' },
  restart: { policy: 'on-failure', maxRestarts: 3, backoffMs: 1000 },
})

supervisor.monitor(ref, ({ ref, event }) => console.log(ref.name, event.kind, event.data))
supervisor.on('supervisor:restarted', ({ ref, attempt, host }) => { /* ... */ })

await supervisor.drain(ref, { cascade: true })  // children first, depth-first, then ref itself
supervisor.stop()                               // clears every pending backoff timer
```

Everything is event-driven by default — the `PodHostClient`'s own
`onEvent()` (`lifecycle`/`log`/`exit`) and, for host loss, the `PeerNode`'s
`'peer:disconnect'` signal, synthesizing `{reason: 'host-lost',
restartable: true}` for every pod that host was running. An opt-in,
slow `reconcileIntervalMs` sweep is a safety net for an event that never
arrives, not the primary mechanism. `links.parent`/`links.detachOnParentExit`
on the podspec (`host-protocol.mjs`) imply a `link()` call at `supervise()`
time; `drain(parent, {cascade: true})` drains every descendant depth-first
(grandchildren, then children, then the parent) and emits
`supervisor:cascade` with the full order.

`AutoMigrator` (`peer-health.mjs`) already does "move work when a peer
degrades" for the MESH-PEER population; this does the analogous thing for
the HOSTED-POD population. They watch different signals and move different
things, so a mesh using both gets whole-peer failover from one and
single-pod supervision from the other with no overlap.

`MeshOrchestrator#getSupervisor()` lazily builds one supervisor per
orchestrator, and `drainPod(hostPodId)` consults it (without creating one
it didn't need) to cascade-drain every pod that host supervises before the
pre-existing mesh-peer drain logic runs. `meshctl_supervise`/
`meshctl_supervised` (`orchestrator.mjs`) are the LLM-tool and
`meshctl supervise`/`meshctl supervised` the text-command projections —
see [`packages/browsermesh-meshctl`'s README](https://github.com/johnhenry/browsermesh/blob/main/packages/browsermesh-meshctl/README.md#supervision)
for the external-CLI surface, and
[`examples/16-supervised-hosted-pods.mjs`](https://github.com/johnhenry/browsermesh/blob/main/examples/16-supervised-hosted-pods.mjs)
for a runnable walkthrough (crash a pod twice, watch backoff and two
restarts, then drain the parent with cascade).

## Pod placement planner

`planPlacement()`, `HostHealth`, `PlacementLedger` and `createHostPool()`
(`pod-placement.mjs`) are the pure half of choosing where a hosted pod goes
([issue #185](https://github.com/johnhenry/browsermesh/issues/185) §6). No
clock and no timers are used: time is passed in, and a restart delay is a
number the caller schedules, so every rule is unit-tested against fake lane
drivers (`InMemoryPodHostDriver`) without sleeping. They are additive:
nothing calls them unless you do.

**In the orchestrator.** `MeshOrchestrator#placePod(spec, { requesterId, policy })`
and `meshctl_spawn` with a `constraints` object (and `meshctl pods spawn auto
--requester <pubKey> --min-boundary <b>`) choose the host through
`planPlacement()`. The requester's trust is read from the local trust graph
(`PeerRegistry#getTrust()`): trusted only at or above `0.8` (configurable with
`placement.trustThreshold`) or the local pod itself; no requester, no trust
graph or no usable value is `untrusted`, which is placed only behind a
`language` or `hardware` boundary that the HOST states in `describe()` (new
`boundary` field; a host that does not state one counts as `none`). A podspec
`budget` is refused unless `placement.budgetCheck` accepts it, the
per-requester pod quota (`policy.perRequesterMaxPods`) is checked before any
host is looked at, and each decision is audited (`placement_requested` with
`phase: 'decision'` listing the requester, its trust, the chosen host and every
rejection code, or `placement_denied`). `releasePlacement(host, name)` gives a
drained pod's reservation back. Callers that pass no constraints
(`spawnPod()`, `meshctl_spawn` and `meshctl pods spawn auto` as before) never
reach the planner.

```js
import { createHostPool, PLACEMENT_BOUNDARY } from '@johnhenry/browsermesh-apps'

const pool = createHostPool({
  hosts: [
    { id: 'edge-1', driver: isolateDriver, boundary: PLACEMENT_BOUNDARY.LANGUAGE, capacity: { pods: 200, memMib: 4096 } },
    { id: 'kvm-1', driver: microvmDriver, boundary: PLACEMENT_BOUNDARY.HARDWARE, capacity: { pods: 20, vcpus: 16, memMib: 16384 } },
  ],
  policy: { perRequesterMaxPods: 5 },
})
const { hostId, status } = await pool.spawn(podspec, { requester: { id: 'alice' } })
```

Hard rules, in the order they are checked (each rejected host reports a
`code` and a `reason`): `lane` (the podspec's lane), `verb` (serves `spawn`),
`draining`, `health` (unhealthy hosts are skipped until their cooldown ends,
then probed once), `avoided`, `boundary`, `caps` (every `caps` entry in the
podspec), `capacity` (pods, vcpus, MiB against what is already reserved). A
requester over `perRequesterMaxPods` is refused before any host is looked at.
Ranking among the hosts that pass: headroom, health (degraded and probing
hosts rank lower), an optional `preferHost`, then host id, so the answer does
not depend on input order.

**Isolation boundary.** A host states how strongly it separates a pod from
the host. Requesters are untrusted unless they say otherwise, and an
untrusted requester is only placed behind `language` or `hardware`
(`policy.minBoundary` raises the floor for everyone). This only refuses to
place untrusted work where a host says there is no boundary; it does not
create one, and it cannot check the host's claim.

| Boundary | What it is today | What it does not stop | Untrusted requesters |
| --- | --- | --- | --- |
| `none` | `worker_threads`: same process | everything | never placed |
| `process` | a child process under Node's permission model | a hostile module (Node calls the model a safeguard, not a sandbox); same user and kernel | never placed |
| `language` | a V8 isolate: `createIsolatedVmRuntime()` (in the host's own process) or `workerd` (in a process of its own) | a V8 bug. In the host's process that is a bug in the host itself; `workerd` confines it to the worker process | placed (a host operator who will not accept a V8 bug reaching the host process should require `hardware` through `policy.minBoundary`) |
| `hardware` | a microVM (Firecracker); never run on a real host yet | a hypervisor or kernel bug, side channels | placed |

**The host still decides.** A host's refusal (`EACCES`, `EBUSY`, ...) is final
for that spawn. Only a transport-level failure (`ETIMEDOUT`) can move a spawn
to the next host, and only with `maxAttempts` above its default of 1. Failures
count against the host's `HostHealth`.

`pool.drainHost(id)` stops placing on a host and moves its pods
make-before-break; a pod that cannot be re-placed is left running and
reported in `failed`. `pool.handleExit({ hostId, name, exit })` applies the
restart policy shared with the supervisor (`decideRestart()`: never restart a
drain, exponential backoff from the podspec's `backoffMs`, give up at
`maxRestarts`) and returns `{ restart, delayMs, run }`; `run()` re-places the
pod on a host other than the one that failed.

## Pod host over mesh:// and the HTTP gateway

[Issue #185](https://github.com/johnhenry/browsermesh/issues/185) control-surface
item 3: an HTTP-shaped view of the pod host service above, two ways --
`pod-host-routes.mjs` projects the eight verbs onto `mesh://` routes for
mesh peers, and `pod-host-gateway.mjs` fronts the same client with a real
Node HTTP server for callers who aren't on the mesh at all. Neither
re-implements access control, validation or audit -- see below for exactly
how each reuses `pod-host-service.mjs`'s gate.

### The route table

| Method | Path | Verb |
| --- | --- | --- |
| `GET` | `/pods` | `list` |
| `POST` | `/pods` | `spawn` (body = podspec) |
| `GET` | `/pods/:name` | `status` |
| `POST` | `/pods/:name/send` | `send` |
| `POST` | `/pods/:name/exec` | `exec` |
| `POST` | `/pods/:name/snapshot` | `snapshot` |
| `POST` | `/pods/:name/restore` | `restore` |
| `DELETE` | `/pods/:name` | `drain` (`?cascade=true`) |
| `GET` | `/host` | `describe` (ungated, like the envelope protocol's `pod-host:describe`) |

Status mapping: `ok` → 200 (201 for `spawn`, 204 for `drain` -- no body, per
HTTP's own rule); `EINVAL` → 400; `EACCES` → 403; `ENOENT` → 404; `EEXIST` →
409; `ELANE` → 405 with an `Allow` header listing the verbs the driver's
lane supports; `ENOTSUP` → 501; `ETIMEDOUT` → 504; `EBUSY` → 409; anything
else → 500. Bodies are JSON `{ok, result}` or `{ok: false, error: {code,
message}}`. `matchPodHostRoute(method, pathname) -> {verb, params}|null`
and `POD_HOST_ROUTES` are exported for anything that wants to reuse the
table itself.

### Mounting the router on `mesh://`

`browserMeshFetch('mesh://<podId>/path')` is answered, host-side, by
whatever `onRequest` a peer attached via `createMeshRpcService({onRequest})`
(see "`fetch()`/`WebSocket`-shaped mesh access" above) -- that slot was
already fully composable, so no change to `mesh-fetch.mjs`/`mesh-rpc.mjs`
was needed to mount this router there:

```js
import {
  attachService, createMeshRpcService,
  createPodHostRouter, createPodHostMeshRpcHandler,
} from '@johnhenry/browsermesh-apps'

const router = createPodHostRouter({ driver, registry: peerNode.registry })
attachService(peerNode, undefined, createMeshRpcService({
  onRequest: createPodHostMeshRpcHandler(router),
}))
```

`createPodHostRouter({driver|api, registry, resource?, onLog?})`'s `route(request)
-> Promise<Response|null>` is shaped exactly like `@johnhenry/browsermesh-discovery`'s
`MeshFetchRouter.route()` -- useful on its own (e.g. for tests), and reused
unmodified by the HTTP gateway below. **`registry` (`peerNode.registry`) is
required and cannot be defaulted or derived from `api`**: `createPodHostService()`'s
`attach()` returns an `api` with `driver`/`resource`/`describe()` but no
gated-dispatch method, so routing straight through `api.driver` would bypass
`checkAccess()` entirely. This router instead calls
`registry.checkAccess(pubKey, resource, verb)` itself, exactly where
`pod-host-service.mjs`'s own `handleRequest()` does -- never create a second
code path around that gate.

`podHostFetch(hostPodId, {fetch})` is the matching client, "control from
within" for code that would rather call fetch-shaped methods than build
`pod-host:*` envelopes by hand:

```js
import { createBrowserMeshFetch, podHostFetch } from '@johnhenry/browsermesh-apps'

const browserMeshFetch = createBrowserMeshFetch(meshRpcApi) // bound to YOUR peerNode
const pods = podHostFetch(hostPodId, { fetch: browserMeshFetch })

await pods.spawn({ name: 'alpha', lane: 'node', run: { kind: 'command', ref: '/bin/echo' } })
await pods.exec('alpha', ['echo', 'hi'])
await pods.drain('alpha', { cascade: true })
```

### The HTTP gateway: control from outside the mesh

`createPodHostGatewayHandler({client|peerNode, resolveHost, auth})` is a
plain `(req: Request) => Promise<Response>` handler -- Web-standard only, so
it runs in a Worker, Deno, or (via `serveNodeGateway()`) Node's `node:http`.
Paths are `/hosts/:hostPodId/pods...` (plus `GET /hosts`, listing the hosts
`resolveHost` knows about), mapped onto the identical route table above.

**Identity caveat, worth repeating because it's easy to miss:** the gateway
is itself a mesh peer. `checkAccess()` on the remote host sees the
*gateway's own* mesh identity (`client`'s pubKey), never whoever made the
HTTP request -- exactly like an API gateway in front of a backend that
trusts mTLS client certs, where the backend sees the gateway's cert, not the
original caller's. Because of this, `auth(req) -> {ok, pubKey?}` is a
REQUIRED argument -- there is no default-open gateway -- and deciding who
gets to use the gateway's mesh identity, and how (bearer token, mTLS
terminated upstream, a signed JWT...), is entirely the **operator's**
responsibility; this package has no opinion on the scheme:

```js
import {
  createPodHostClient, createPodHostGatewayHandler, serveNodeGateway,
} from '@johnhenry/browsermesh-apps'

const client = createPodHostClient({ peerNode: gatewayPeerNode })
const handler = createPodHostGatewayHandler({
  client,
  resolveHost: { alice: aliceHostPodId }, // token in the URL -> real pubKey
  auth: (req) => {
    const token = (req.headers.get('authorization') || '').replace('Bearer ', '')
    return { ok: token === process.env.GATEWAY_TOKEN }
  },
})

const gateway = await serveNodeGateway({ handler, port: 0 })
// POST http://127.0.0.1:<port>/hosts/alice/pods, Authorization: Bearer <token>
await gateway.close()
```

`serveNodeGateway()` `await import('node:http')`s lazily, so this module
stays reachable from the package root's `export *` graph without breaking
in a browser bundle merely by being imported.

A runnable end-to-end walkthrough of both transports against the same host
is
[`examples/14-pod-host-over-mesh-fetch.mjs`](https://github.com/johnhenry/browsermesh/blob/main/examples/14-pod-host-over-mesh-fetch.mjs).

## Provenance

Extracted from a private monorepo (previously `packages/browsermesh-apps`), where it was manually published to npm, unscoped, as `browsermesh-apps@0.1.0` (2026-07-17) with no CI ever automating that publish. This is its first release as part of the `@johnhenry/browsermesh` monorepo; the version restarts at `0.0.0` per family convention.

## TypeScript

This package ships no type declarations (it is plain ESM source). Each module's exports carry doc comments in source.

## License

MIT

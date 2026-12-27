# browsermesh-pod

[![npm version](https://img.shields.io/npm/v/%40johnhenry%2Fbrowsermesh-pod.svg)](https://www.npmjs.com/package/@johnhenry/browsermesh-pod)
[![license](https://img.shields.io/npm/l/%40johnhenry%2Fbrowsermesh-pod.svg)](https://github.com/johnhenry/browsermesh/blob/main/packages/browsermesh-pod/LICENSE)

Pod base class for browser execution contexts with Ed25519 identity, BroadcastChannel discovery, and peer messaging.

A Pod is any browser execution context (window, iframe, worker, service worker) that can execute code, receive messages, and be discovered/addressed. This package provides the standalone base class with zero framework dependencies.

Pods automatically generate an Ed25519 cryptographic identity, detect their execution context, discover same-origin peers via BroadcastChannel, and establish roles (autonomous, child, peer).

## Contents

- [Why this exists](#why-this-exists)
- [Used by](#used-by)
- [Install](#install)
- [Quick start](#quick-start)
- [Boot sequence](#boot-sequence)
- [Boot options](#boot-options)
- [API](#api)
  - [Getters](#getters)
  - [Methods](#methods)
  - [Events](#events)
  - [Subclass hooks](#subclass-hooks)
- [Runtime Convenience Functions](#runtime-convenience-functions)
- [Pod Kinds](#pod-kinds)
- [Capabilities](#capabilities)
- [Wire Protocol](#wire-protocol)
- [Who sent this message?](#who-sent-this-message)
- [WebSocketTransport (relay-backed)](#websockettransport-relay-backed)
- [Running a Pod outside the browser](#running-a-pod-outside-the-browser)
- [Pod host protocol](#pod-host-protocol)
  - [Browser lane drivers](#browser-lane-drivers)
- [InjectedPod](#injectedpod)
- [TypeScript](#typescript)
- [Provenance](#provenance)
- [License](#license)

## Why this exists

A mesh needs *something* to be the addressable unit -- the thing with an identity, a place in the topology, and a lifecycle other peers can observe. In a browser that unit is naturally an execution context (a tab, an iframe, a worker), but the platform gives you no way to ask "who else is running near me" or "am I a top-level window or something a parent spawned." `Pod` is that missing base class: it generates an identity, classifies its own context (`window`, `iframe`, `worker`, `service-worker`, ...), runs a 6-phase boot sequence to find and be found by same-origin peers, and gives every higher-level package in this monorepo (and outside it) a stable `podId`/`role`/`peers` surface to build on, without dragging in any framework or transport of its own. It depends on nothing but `browsermesh-primitives`, deliberately -- boot and identity should work the same whether or not a mesh transport, sync engine, or kernel is present.

## Used by

`@johnhenry/browsermesh-embed`'s `EmbeddedPod` extends `Pod` directly, layering a `sendMessage`/message-log widget on top of the same boot sequence and peer discovery this package provides -- see that package's README for what it adds.

## Install

```bash
npm install @johnhenry/browsermesh-pod @johnhenry/browsermesh-primitives
```

`browsermesh-primitives` is a peer dependency: it provides the Ed25519 identity (`PodIdentity`), so install it alongside.

## Quick start

```js
// runnable
import { Pod, EventEmitterTransport } from '@johnhenry/browsermesh-pod'

// In a browser a Pod finds same-origin peers over BroadcastChannel by
// itself. Elsewhere you hand it a transport: here, an in-process bus.
const bus = EventEmitterTransport.createBus()

const alice = new Pod()
const bob = new Pod()
await alice.boot({ transport: new EventEmitterTransport(bus), discoveryTimeout: 200 })
await bob.boot({ transport: new EventEmitterTransport(bus), discoveryTimeout: 200 })

console.log(alice.podId)           // base64url hash of alice's Ed25519 public key
console.log(alice.kind, alice.role) // execution context and role
console.log(alice.peers.has(bob.podId)) // true: discovered during boot

bob.on('message', (msg) => console.log('bob received:', msg.payload))
alice.send(bob.podId, { text: 'hello' }) // to one peer
// alice.broadcast({ text: 'hello everyone' }) // to all peers

await new Promise((resolve) => setTimeout(resolve, 50))
await alice.shutdown()
await bob.shutdown()
```

## Boot sequence

The 6-phase boot sequence runs automatically when you call `pod.boot()`:

| Phase | Name | Action |
|-------|------|--------|
| 0 | Install Runtime | Generate Ed25519 identity, detect kind & capabilities |
| 1 | Install Listeners | Attach message handlers, call `_onInstallListeners()` hook |
| 2 | Self-Classification | Detect parent/opener relationships |
| 3 | Parent Handshake | Send `POD_HELLO` to parent/opener, wait for `POD_HELLO_ACK` |
| 4 | Peer Discovery | Announce on BroadcastChannel, collect peer responses |
| 5 | Role Finalization | Determine role, call `_onReady()` hook, emit `'ready'` event |

State transitions: `idle -> booting -> ready -> shutdown`

## Boot options

```js
await pod.boot({
  identity,           // PodIdentity — skip generation, reuse existing
  discoveryChannel,   // string — BroadcastChannel name (default: 'pod-discovery')
  handshakeTimeout,   // number — ms to wait for parent ACK (default: 1000)
  discoveryTimeout,   // number — ms to wait for peer responses (default: 2000)
  globalThis,         // object — override globalThis (for testing)
  sign,               // boolean — sign outgoing messages with the pod key (default: true)
  allowUnsigned,      // boolean — accept unsigned pod:message / pod:rpc-response (default: per transport, see "Who sent this message?")
  trust,              // 'same-origin' | 'untrusted' — overrides the transport's own `trust`
  window,             // { sources?, parent?, origins?, targetOrigin? } — which windows may post to this pod (default: none, see "Who may post to the window?")
})
```

## API

Every export, with its kind, signature and source file, is listed in the [generated API index](https://github.com/johnhenry/browsermesh/blob/main/docs/api/pod.md).

### Getters

| Getter | Type | Description |
|--------|------|-------------|
| `podId` | `string \| null` | Base64url Ed25519 public key hash |
| `identity` | `PodIdentity \| null` | Ed25519 key pair wrapper |
| `capabilities` | `PodCapabilities \| null` | Detected runtime capabilities |
| `kind` | `PodKind \| null` | Execution context classification |
| `role` | `PodRole` | `'autonomous'`, `'child'`, or `'peer'` |
| `state` | `PodState` | `'idle'`, `'booting'`, `'ready'`, or `'shutdown'` |
| `peers` | `Map<string, object>` | Copy of known peers (podId -> info) |

### Methods

| Method | Signature | Description |
|--------|-----------|-------------|
| `boot` | `async boot(opts?)` | Run 6-phase boot sequence |
| `shutdown` | `async shutdown(opts?)` | Broadcast goodbye, close channels, clear peers |
| `send` | `send(targetPodId, payload)` | Send message to a specific peer |
| `broadcast` | `broadcast(payload)` | Send message to all peers (address: `'*'`) |
| `on` | `on(event, cb)` | Register event listener |
| `off` | `off(event, cb)` | Remove event listener |
| `toJSON` | `toJSON()` | Serializable snapshot of pod state |

### Events

| Event | Data | When |
|-------|------|------|
| `phase` | `{ phase, name }` | Each boot phase starts |
| `ready` | `{ podId, kind, role }` | Boot completes |
| `shutdown` | `{ podId }` | Pod shuts down |
| `error` | `{ phase, error }` | Boot phase fails |
| `peer:found` | `{ podId, kind }` | New peer discovered |
| `peer:lost` | `{ podId }` | Peer departed |
| `message` | `{ type, from, to, payload, ts }` | Incoming message |

### Subclass hooks

| Hook | Phase | Description |
|------|-------|-------------|
| `_onInstallListeners(g)` | 1 | Install additional message handlers |
| `_onReady()` | 5 | Boot complete callback |
| `_onMessage(msg)` | -- | Handle incoming targeted message |

## Runtime Convenience Functions

```js
import { installPodRuntime, createRuntime, createClient, createServer } from '@johnhenry/browsermesh-pod'

// Create and boot a pod (createRuntime is an alias)
const pod = await installPodRuntime({ context: globalThis })

// Lightweight client with short discovery timeout
const client = await createClient({ discoveryTimeout: 500 })

// Server-oriented pod with longer timeouts
const server = await createServer({ discoveryTimeout: 5000 })
```

## Pod Kinds

`detectPodKind(globalThis)` returns one of:

| Kind | Detection |
|------|-----------|
| `service-worker` | `instanceof ServiceWorkerGlobalScope` |
| `shared-worker` | `instanceof SharedWorkerGlobalScope` |
| `worker` | `instanceof WorkerGlobalScope` |
| `worklet` | `instanceof AudioWorkletGlobalScope` |
| `server` | No `window`, `document`, or worker global scope — plain Node.js, including a Firecracker microVM guest. Note: inside workerd/Cloudflare Workers the global is an instance of `ServiceWorkerGlobalScope`, so an isolate-hosted pod reports `service-worker`, not `server`. See [Running a Pod outside the browser](#running-a-pod-outside-the-browser). |
| `iframe` | `window !== window.parent` |
| `spawned` | `window.opener` is set |
| `window` | Default (top-level window) |

## Capabilities

`detectCapabilities(globalThis)` returns:

```js
{
  messaging: { postMessage, messageChannel, broadcastChannel, sharedWorker, serviceWorker },
  network:   { fetch, webSocket, webTransport, webRTC },
  storage:   { indexedDB, cacheAPI, opfs },
  compute:   { wasm, sharedArrayBuffer, offscreenCanvas },
}
```

## Wire Protocol

| Constant | Value | Purpose |
|----------|-------|---------|
| `POD_HELLO` | `'pod:hello'` | Discovery announcement |
| `POD_HELLO_ACK` | `'pod:hello-ack'` | Discovery response |
| `POD_GOODBYE` | `'pod:goodbye'` | Graceful departure |
| `POD_MESSAGE` | `'pod:message'` | Inter-pod message |
| `POD_RPC_REQUEST` | `'pod:rpc-request'` | RPC call |
| `POD_RPC_RESPONSE` | `'pod:rpc-response'` | RPC result |

Message factories: `createHello()`, `createHelloAck()`, `createGoodbye()`, `createMessage()`, `createRpcRequest()`, `createRpcResponse()`.

## Who sent this message?

A receiver never takes the sender's identity from a field the sender or a relay
wrote (`from`, a relay's `source`). For `pod:message`, `pod:rpc-request` and
`pod:rpc-response` addressed to this pod (or `'*'`):

- **Signed messages** (what a pod sends by default): the message carries the
  sender's public key `pk`, a session id `sid`, a counter `seq` and a signature
  `sig` over `"browsermesh/pod-message/v1\n"` + the canonical JSON (sorted keys)
  of sender, recipient, type, body, `ts`, `pk`, `sid` and `seq`. The receiver
  checks that `from` equals the pod id of `pk` (SHA-256 of the raw key,
  base64url), that the signature verifies, and that `(sid, seq)` has not been
  accepted before. A relay that rewrites, re-addresses or adds to the message
  invalidates it; only the signed fields are delivered. The delivered message
  has `authenticated: true`.
- **Replay**: a sliding window of the last 64 sequence numbers per sender
  session (4 sessions per sender, 1024 senders, in memory) refuses a copy of a
  message already accepted and tolerates mild reordering. Clocks are not used
  (`ts` is signed but not checked). A copy of a message from a session the
  receiver has forgotten, or sent to a receiver that restarted, is not
  recognised.
- **Links that authenticate the peer**: a transport may call its handler with
  `(msg, { peerId })` where `peerId` is the identity the link itself verified.
  The sender is then `peerId`, and a message whose `from` differs is dropped.
- **Unsigned messages** (older peers): accepted only where `allowUnsigned`
  allows, and delivered with `authenticated: false`. Default: accepted from a
  transport whose `trust` is `'same-origin'` (`BroadcastChannelTransport`,
  `EventEmitterTransport`, `NullTransport`) and from messages posted to the
  window; **refused** from every other transport, including
  `WebSocketTransport` (`trust` is `'untrusted'`) and custom adapters that do
  not declare `trust`. An unsigned `pod:rpc-request` is never accepted. A
  message that carries a signature must verify whatever `allowUnsigned` is.
  Set `allowUnsigned: true` to take unsigned messages from older peers across a
  relay (their sender is then only a claim); `false` to refuse them everywhere.
- Refused messages are counted by reason in `pod.dropped` (`unsigned`,
  `unsigned-rpc`, `malformed`, `sender-mismatch`, `bad-signature`, `replay`) and
  announced as a `message:dropped` event `{ reason, type }`.

Same-origin delivery over `BroadcastChannel` keeps working, signed or not. The
trust there is the origin: any script of the origin can post to the channel
under any pod id, and signatures do not separate scripts that share an origin.

`send()` and `broadcast()` return a promise (signing is asynchronous): await it
before relying on the message having reached the transport. Payloads must be
JSON-compatible. A pod booted with an identity that cannot sign (`{ podId }`)
sends unsigned.

What this does and does not protect, end to end across several hops: a signed
message gives integrity and origin authenticity that the forwarding peers
cannot forge. It gives no confidentiality; a peer that forwards a message can
read it. Encrypted transport is tracked in issue #273 and is not part of this
change.

**Discovery messages are attributable.** `pod:hello`, `pod:hello-ack` and
`pod:goodbye` are signed with the same scheme and the same session counter as
the messages above (the signed fields are `type`, `podId`, `kind`,
`capabilities`, `to`, `targetPodId`, `ts`, `pk`, `sid` and `seq` as each type
has them). A pod enters the peer list only when the key that signed its hello
or ack is the pod id it names; the entry says `authenticated: true` and records
the session id (`sid`). A goodbye is honoured only from the pod it names, only
for the session that said hello, and an unsigned goodbye never removes an entry
that a signature proved. A link that authenticates its peer (`meta.peerId`)
stands in for the signature, and `WshPodTransport` hands the pod a goodbye
under the link's identity when a link goes down.

What a relay or signalling server says about who is connected (`peers`,
`peer-joined`, `peer-left`, and the `source` of a relayed frame) is only a hint
of whom to greet. `WebSocketTransport` sends a hello to a hinted pod but sends
any other broadcast only to pods whose signed hello or ack verified
(`transport.verifiedPeers`); a pod the relay invents never becomes a peer and
never receives a broadcast.

Older pods (0.2.0) send unsigned hellos. They are admitted by the same
`allowUnsigned` rule as unsigned messages: by default only over a same-origin
transport (and the window), listed with `authenticated: false`; **refused over
a relay or a custom adapter** (counted as `unsigned`, event `message:dropped`
with type `pod:hello`) unless `allowUnsigned: true`. A pod on 0.2.0 still
accepts the signed hellos of this version (it ignores the extra fields). Two
pods over a relay need this version on both sides, or `allowUnsigned: true` on
the newer one. Same-origin `BroadcastChannel` keeps working signed or not; the
trust there is the origin, and any script of the origin can announce or retire
a pod.

A signed hello proves that the key spoke at some time, not that it is online
now: a relay can replay one from a session this pod has forgotten.

### Who may post to the window?

A page that can reach this pod's window (any frame, any opener, any page that
holds a reference) can `postMessage` to it. The pod therefore listens to
**no window by default**: a `message` event is refused (counted as
`window-source`, event `message:dropped`) unless it comes from a window the pod
was told about. Configure that with `boot({ window })`:

```js
await pod.boot({
  window: {
    parent: true,                          // the embedding parent (iframe) or the opener (spawned window)
    sources: [iframe.contentWindow],       // exact Window objects, compared with event.source
    origins: ['https://app.example'],      // exact origins, compared with event.origin ('null' only if listed)
  },
})
```

A message must match every constraint given. With none given nothing is
accepted. What an accepted window sends is still checked as before: a signature
must verify, and an unsigned message is delivered with `authenticated: false`
(refused with `allowUnsigned: false`). The `window` option never makes an
unsigned message trusted; it decides who is heard at all.

The hello that a child posts to its parent goes to `window.targetOrigin`
(default: the sole entry of `origins`, otherwise `'*'`), and only a configured
parent window can answer it, so a child without `window: { parent: true }`
never becomes `role: 'child'`.

**Older behaviour:** before this option, any window could post to a pod and be
heard (unsigned, by default). A page that relied on that now sets `window`.
`bootHostedPod()` (the browser-lane child) sets `window: { parent: true }`: the
driver that spawned it is its only sender.

## WebSocketTransport (relay-backed)

`BroadcastChannelTransport` only reaches same-origin tabs. `WebSocketTransport` is the adapter that lets a `Pod` run anywhere a WebSocket client exists — a Node process, a browser, or a V8 isolate (workerd / Cloudflare Workers) — and still join the mesh, by speaking the `browsermesh-servers` relay/signaling wire protocol (`register`/`registered`, `relay`/`relayed`, `peers`/`peer-joined`/`peer-left`, `ping`/`pong`, `error`). This is what unlocks "hosted pods" (see [issue #185](https://github.com/johnhenry/browsermesh/issues/185)): a pod running on a machine someone else operates, reachable over the same relay a browser tab would use.

```js
import { Pod, WebSocketTransport } from '@johnhenry/browsermesh-pod'
import { PodIdentity } from '@johnhenry/browsermesh-primitives'

// Pod generates its own identity during boot() unless one is supplied; the
// transport needs the same podId up front to register with the relay, so
// generate (or load) the identity first.
const identity = await PodIdentity.generate()

const transport = new WebSocketTransport({
  url: 'wss://relay.example.com',
  podId: identity.podId,
  // WebSocket: globalThis.WebSocket is used by default; inject your own
  // (e.g. the `ws` package, or a fake) for testing or non-browser runtimes
  // that don't expose a global WebSocket.
  peersFromSignaling: true,
  signalingUrl: 'wss://signaling.example.com',
})

const pod = new Pod()
await pod.boot({ identity, transport })
```

Key properties, driven directly by the relay server's shape:

- **Point-to-point only.** The relay server forwards `{type:'relay', target, envelope}` to exactly one registered peer — it has no broadcast primitive. `send(msg)` relays point-to-point when `msg.to` names a specific peer, and fans a `to`-less (or `to: '*'`) message like discovery's `hello`/`goodbye` out point-to-point to every peer id the transport currently knows about (`get knownPeers`).
- **`knownPeers` has two sources**: every podId seen as the sender of a `relayed` envelope, and — when `peersFromSignaling: true` and `signalingUrl` is set — a second WebSocket connection to the signaling server that consumes its `peers` snapshot plus `peer-joined`/`peer-left` events. Seeding from signaling matters for discovery specifically: without it, two freshly-registered pods' first `hello` broadcasts have nobody to fan out to.
- **Reconnects with exponential backoff** (`reconnect: { baseMs: 250, maxMs: 10000, maxAttempts: Infinity }` by default) and re-registers on reconnect; `ready` is `false` while disconnected, and `close()` clears all pending timers.
- **Wire encoding** follows the same rule as `@johnhenry/browsermesh-transport`'s `encodeWireData()`: each relay/signaling frame is sent as exactly one JSON text, with the pod message nested inside as an object (never as a pre-encoded string, so nothing is double-encoded). Inbound frames may be text or binary (`ArrayBuffer`/typed array, read as UTF-8); a `Blob` frame cannot be read synchronously and is ignored.
- **Protocol note**: the relay/signaling servers' wire protocol uses `target`/`source` field names for forwarding, not `to`/`from` — `WebSocketTransport` speaks the servers' real field names and only remaps to `from` on the Pod message shape when delivering to `onMessage()`.

### Authenticated signalling (protocol 2)

The `browsermesh-servers` signalling server can run in `AUTH_MODE=authenticated`: it sends each connection a single-use challenge and registers a pod only when the pod id is the hash of the Ed25519 key that signs the server's origin, the pod id and the nonce. A client that does not speak that protocol is refused (`protocol-unsupported`). In open mode (the default) any id is accepted and every peer is stamped `verified: false`.

Give the transport an `identity` and it speaks both:

```js
import { PodIdentity } from '@johnhenry/browsermesh-primitives'
const identity = await PodIdentity.generate()
const transport = new WebSocketTransport({
  url: 'wss://signal.example.org',
  protocol: 'signaling',
  podId: identity.podId,   // must equal identity.podId
  identity,
})
await transport.open()
transport.registration     // { mode: 'authenticated', verified: true }
```

- **Against an authenticated server** it answers the challenge with a signature over the origin of the URL it was configured with (`origin` overrides it for a server reached under another name; the origin named in the challenge is never used), so a proof cannot be relayed to another server. Reconnects answer a fresh challenge.
- **Against an open-mode or older server** (no challenge ever arrives) it registers as before after `challengeWaitMs` (default 2000). `authentication: 'required'` never falls back and rejects `open()` with a `SignalingAuthError` (`code: 'no-challenge'`); `'off'` never signs.
- **Without an identity** against an authenticated server `open()` rejects with `SignalingAuthRequiredError` (`code: 'auth-required'`) and the transport does not retry a refusal that cannot change (`protocol-unsupported`, `no-challenge`, `bad-signature`, `pod-id-mismatch`, ...). Other refusals carry the server's own `code` (`bad-nonce`, `challenge-expired`, ...).
- **Server stamps.** `serverVerifiedPeers` lists the pods the server itself stamped verified, and each delivered message carries `relaySourceVerified` (true only for a literal `true` from the server). This is the server's word about a link: such a pod is still a hint, not a broadcast recipient (`verifiedPeers` still needs the pod's own signed hello or ack). Open-mode and older servers read as unverified.
- **More than one connection per pod.** In authenticated mode the server lets one verified pod hold several connections (`MAX_CONNECTIONS_PER_POD`, default 2), delivers a message for it to the newest, and when a connection is displaced it sends `{ type: 'error', code: 'replaced', reconnect: false, message }` and closes it 4409 `replaced`. The transport does **not** reconnect a displaced connection (that would displace another in turn): it sets `transport.replaced` (`{ kind, message }`), calls the handlers of `transport.onReplaced(fn)`, and leaves the decision to the application (`open()` again to rejoin). A 4409 close with reason `replaced` is enough even if the error frame was lost. Any other close reconnects as before, and an open-mode or older server's 4409 `podId already registered` is unchanged: `open()` rejects with that message and the loser keeps retrying. In both cases `transport.refusal` says why the server does not let the pod in (`code: 'REGISTRATION_REFUSED'`, `cause`), and its `final` is true when the transport has stopped trying; it is `null` again after a registration. `transport.onPeerRegistered(fn)` calls `fn(podId)` each time the signalling server says that another pod has registered, also one that is known already (it was reloaded, or came back), and `transport.onPeerAbsent(fn)` each time the server says that one is not there (it left, or a message for it could not be delivered); `transport.send()` to one peer returns `false` when the message did not leave. A pod that uses the same server for its primary connection and for `signalingUrl` keeps both connected and receives each message once, whichever is the newest.
- Only the signalling dialect (`protocol: 'signaling'` and the `signalingUrl` connection) is affected; the relay dialect is unchanged. Security note: a client in `auto` mode can be pushed into the open flow by something that strips the challenge from an unprotected `ws://` link; use `wss://` and `authentication: 'required'` where that matters.

See `examples/12-hosted-pod-over-websocket.mjs` in the monorepo root for a full runnable example (two pods discovering each other and exchanging a message over a simulated relay, no network required).

## Running a Pod outside the browser

`Pod` (`src/pod.mjs`) is runtime-agnostic: it imports only `PodIdentity` from
`@johnhenry/browsermesh-primitives` plus its own sibling modules. Everything
browser-specific lives in the pluggable `transport`/`discovery` adapters and
in feature-detected capability flags, not in the core class. This section
spells out exactly what a non-browser host needs to provide, verified
against this package's source (see
[`docs/hosted-pods.md`](https://github.com/johnhenry/browsermesh/blob/main/docs/hosted-pods.md) at the monorepo root for
the full design and how this fits into hosted-pod lanes).

### Exact runtime requirements

A default `pod.boot()` call (no `window`/`document` present, so
`detectPodKind()` returns `'server'`) needs:

| Requirement | Why | Always runs, or conditional? |
| --- | --- | --- |
| `crypto.subtle` — Ed25519 `generateKey` | `PodIdentity.generate()` | Always, unless `opts.identity` is passed in |
| `crypto.subtle` — `exportKey('raw')` + SHA-256 `digest` | `derivePodId()` | Always, as part of `PodIdentity.generate()` |
| `btoa` / `atob` | `encodeBase64url()`/`decodeBase64url()` | Always — every `podId` derivation calls these |
| `setTimeout` | `TransportDiscovery.start()`'s discovery-timeout wait | Whenever a real (non-`Null`) transport/discovery pair is used |
| `TextEncoder`/`TextDecoder`, `structuredClone` | *(not actually used by this package)* | N/A — see note below |

`crypto.subtle.sign`/`verify` are also available on `PodIdentity` but are
**not** called during `boot()` itself — only when application code
explicitly signs or verifies data.

**Note on `TextEncoder`/`TextDecoder` and `structuredClone`:** despite
sometimes being cited as `Pod` runtime requirements, neither is used
anywhere in this package's source. `TextEncoder`/`TextDecoder` appear only
in `browsermesh-primitives`' wire-format module, which `Pod` does not
import; `structuredClone` appears only in a primitives test helper. If your
host environment is missing them, `Pod` itself still works — you'd only hit
a problem if you separately use the primitives wire format or that test
helper. All three (plus `btoa`/`atob`) are present in Node ≥18, browsers,
and `workerd`, so this is unlikely to matter in practice — it's called out
here so the requirement list stays exactly as narrow as the code.

None of this requires `window`, `document`, `navigator`, `indexedDB`,
`fetch`, `WebAssembly`, `RTCPeerConnection`, or `SharedArrayBuffer` — those
are only probed, never required, by `detectCapabilities()`.

### A sealed, key-authenticated adapter

`WshPodTransport` in `@johnhenry/browsermesh-transport` implements this
contract over wsh (a mesh link that is key-authenticated in both directions and
sealed end to end, off by default). It stamps every inbound message's `from`
with the key the session authenticated and drops a message that names another
sender, so the shared conformance suite is told to name that id (`senderId`).
It also calls the pod's message handler as `handler(msg, { peerId })` with that
key, which a pod treats as a link-authenticated sender (see "Who sent this
message?"): a message over a wsh link is accepted without a per-message
signature as that peer, and pods that sign by default interoperate with it too.
See [`docs/security.md`](https://github.com/johnhenry/browsermesh/blob/main/docs/security.md).

### The `TransportAdapter` and `DiscoveryAdapter` contracts

Pass `opts.transport` and `opts.discovery` to `boot()` to run `Pod` anywhere
these two interfaces can be implemented:

```ts
interface TransportAdapter {
  readonly ready: boolean
  open(): Promise<void>
  close(): Promise<void>
  send(msg: object): void                       // no-op before open(), never throws
  onMessage(handler: (msg: object, meta?: { peerId?: string }) => void): void
  readonly trust?: 'same-origin' | 'untrusted'  // absent means 'untrusted'; see "Who sent this message?"
}

interface DiscoveryAdapter {
  start(): Promise<void>
  stop(opts?: { silent?: boolean }): Promise<void>
  onPeerDiscovered(handler: (peer: { podId: string, kind?: string }) => void): void
  onPeerLost(handler: (peer: { podId: string }) => void): void
  onMessage(handler: (msg: object) => void): void   // non-discovery messages pass through
}
```

Every `TransportAdapter` implementation in this package (and any you write)
is expected to satisfy the shared conformance suite in
`test/helpers/transport-conformance.mjs` — see
`test/transport-conformance.test.mjs` for how the three built-in adapters
are wired into it.

### Worked example: `EventEmitterTransport` + `NullDiscovery` in Node

This mirrors the composition a server-side `Pod` subclass would use to run
a pod in plain Node with no browser APIs at all — an in-process
`EventEmitterTransport` shared bus stands in for a real network transport,
and `NullDiscovery` skips the hello/ack handshake since there's nothing to
discover on a bus you fully control yourself:

```js
import { Pod } from '@johnhenry/browsermesh-pod'
import { EventEmitterTransport, NullTransport } from '@johnhenry/browsermesh-pod'
import { NullDiscovery } from '@johnhenry/browsermesh-pod'

// A shared in-process bus standing in for a real network (relay, WebSocket, …)
const bus = EventEmitterTransport.createBus()

class NodePod extends Pod {
  _onMessage(msg) {
    console.log(`[${this.podId}] received`, msg.payload)
  }
}

const alpha = new NodePod()
const beta = new NodePod()

await alpha.boot({
  transport: new EventEmitterTransport(bus),
  discovery: new NullDiscovery(),
})
await beta.boot({
  transport: new EventEmitterTransport(bus),
  discovery: new NullDiscovery(),
})

// NullDiscovery doesn't run the hello/ack protocol, so peers aren't
// auto-discovered — address pods directly once you know their podId:
alpha.send(beta.podId, { text: 'hello from alpha' })
```

Swap `NullDiscovery` for a `TransportDiscovery` wired to the same
`EventEmitterTransport` if you want real hello/ack peer discovery over the
bus instead of addressing pods by a `podId` you already have out of band.
To actually leave the process — reaching a pod hosted in a separate Node
process, a V8 isolate, or a Firecracker microVM guest — swap the transport
for one that crosses a real network boundary (a `WebSocketTransport`
speaking to a relay/signaling server; see `docs/hosted-pods.md` at the
monorepo root for that design). Until such a transport lands, `Pod` running
server-side is confined to one process, same as `EventEmitterTransport`
always has been.

> [!WARNING]
> **`node:vm` and `worker_threads` are NOT security boundaries.** Node's own
> `node:vm` docs say so explicitly, and `worker_threads` share the host
> process's memory space and OS permissions. Use them to pack multiple
> *trusted* pods into one process to save memory — never to run a
> stranger's code. If you need to run code from an untrusted party, that
> belongs in a real isolation boundary: a V8 isolate (`workerd`/Cloudflare
> Workers + Durable Objects) or a Firecracker microVM. See
> `docs/hosted-pods.md`'s "isolate pod" and "microVM pod" lanes for the two
> supported designs.

## Pod host protocol

`src/host-protocol.mjs` is the plain-data half of the **hosted-pods control
surface** ([issue #185](https://github.com/johnhenry/browsermesh/issues/185)):
one lane-agnostic verb set that every way of driving a hosted pod — the
mesh service in `@johnhenry/browsermesh-apps`, `mesh://` routes, `meshctl`
tools, an external CLI, a supervisor — projects.

It lives *here*, not in `browsermesh-apps`, so the two places a hosted pod
actually runs (a Worker / Durable Object, a microVM host agent) can import
the verbs, the podspec validator and the wire shapes without pulling in the
app runtime. Zero dependencies, no browser-only globals, no `node:` imports.

### The verbs

| Verb | Payload | Returns | Notes |
| --- | --- | --- | --- |
| `spawn` | a **podspec** (below) | pod status | `EEXIST` if the name is live |
| `status` | `{name}` | pod status | `ENOENT` if unknown |
| `send` | `{name, to?, payload}` | driver-defined | delivers a message to the pod |
| `exec` | `{name, command, timeoutMs?}` | `{stdout, stderr, code}` | `ELANE` on isolate; on browser it means "evaluate script in the page", not a shell — see [Browser lane drivers](#browser-lane-drivers) |
| `snapshot` | `{name}` | pod status | `ELANE` on isolate/browser |
| `restore` | `{name}` | pod status | `ELANE` on isolate/browser |
| `drain` | `{name, cascade?}` | pod status | ends at `gone` |
| `list` | `{}` | pod status[] | every pod the host tracks |

`validateVerbRequest(verb, payload)` returns `{ok: true, value}` with the
payload normalized (`exec`'s `command` is always a `string[]`; `drain`'s
`cascade` is always a boolean) or `{ok: false, errors: string[]}`. A string
`command` becomes a *single-element* argv — it is deliberately not
shell-split; pass `['sh', '-c', '…']` when a shell is really wanted.

Which lane can do what is static, not a runtime surprise — `POD_LANE_VERBS`
and `laneSupports(lane, verb)` say so up front:

| Lane | `spawn` | `status` | `send` | `exec` | `snapshot` | `restore` | `drain` | `list` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `isolate` | ✓ | ✓ | ✓ | `ELANE` | `ELANE` | `ELANE` | ✓ | ✓ |
| `microvm` | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| `node` | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| `browser` | ✓ | ✓ | ✓ | ✓* | `ELANE` | `ELANE` | ✓ | ✓ |

\* lane-capable (a tab has a JS realm to evaluate in, even with no shell);
whether a given browser-lane *driver* implements it is separate — see
[Browser lane drivers](#browser-lane-drivers).

`POD_LANE`'s strings are identical to `RUNTIME_CLASS` in
`@johnhenry/browsermesh-apps`' `resources.mjs`, so a host's lane is also the
`runtime:<class>` capability the `ResourceScorer` matches on. They are
duplicated rather than imported on purpose (this package must stay
importable from a Worker); if one gains a lane, add it to both.

### The podspec

```js
import { validatePodSpec } from '@johnhenry/browsermesh-pod'

const { ok, value, errors } = validatePodSpec({
  name: 'greeter',                                 // [A-Za-z0-9][A-Za-z0-9._-]{0,63}
  lane: 'isolate',                                 // optional — defaulted from run.kind
  run: { kind: 'skill', ref: 'greeter', entry: 'main.mjs', input: { seed: 1 } },
  limits: { vcpus: 1, memMib: 128, timeoutMs: 30_000 },
  caps: ['net', 'mesh'],                           // KERNEL_CAP strings
  env: { LOG_LEVEL: 'info' },
  budget: { credits: 10, currency: 'bmc' },
  restart: { policy: 'on-failure', maxRestarts: 3, backoffMs: 500 },
  labels: { team: 'core' },
  links: { parent: 'greeter-supervisor', detachOnParentExit: false },
})
```

Only two defaults are ever applied: `lane` (`isolate` for a `skill`/`module`
run, `microvm` for `command`/`rootfs`) and `restart.policy` (`'never'`).
Optional sections that were absent stay absent, so a driver can tell "no
limits asked for" from "limits asked for, all defaults". **Unknown keys are
an error**, at every level — a mistyped `limits.memMB` that silently did
nothing would be a quota bug nobody notices until the bill.

`links` (issue #185 item 6, the supervisor) declares this pod's place in a
parent/child tree: `links.parent` names the pod that should drain this one
when *it* drains (cascade), `links.hostedBy` optionally records the pod
host for the same bookkeeping a `ResourceDescriptor.hostedBy` already does
at the resource layer, and `links.detachOnParentExit` (default `false`)
opts a child with `restart.policy: 'always'` out of being drained when its
parent exits — it keeps running and restarting on its own instead. None of
this is enforced by `validatePodSpec()` beyond shape (strings, booleans);
the cascade/restart behavior itself lives in `@johnhenry/browsermesh-apps`'
`pod-supervisor.mjs`.

### Lifecycle

`POD_LIFECYCLE` matches `docs/hosted-pods.md` §5.3 and adds a terminal
`gone`; `POD_LIFECYCLE_TRANSITIONS` is the frozen `from -> to[]` map and
`canTransition(from, to)` the predicate drivers enforce with:

```
cold → booting → registered ⇄ serving
                 registered → paused → snapshotted → restoring → registered
                 registered → draining → cold | gone
```

Every non-terminal state may also jump straight to `gone` — a host losing
its VMM or isolate is not a graceful drain but still has to be reportable.

### Wire messages

`createHostRequest(verb, payload, {requestId?})`,
`createHostResponse(requestId, {ok, result?, error?})` and
`createHostEvent(kind, data)` build the three JSON-safe envelopes
(`pod-host:request` / `pod-host:response` / `pod-host:event`). Event kinds
are `lifecycle`, `log` and `exit`. Errors travel as `{code, message}` with
`code` one of `POD_HOST_ERROR`: `EACCES`, `ENOENT`, `EEXIST`, `EINVAL`,
`ENOTSUP`, `ELANE`, `ETIMEDOUT`, `EBUSY`. `ELANE` means "this lane
structurally cannot"; `ENOTSUP` means "this driver did not implement an
otherwise lane-compatible verb".

### The `PodHostDriver` interface

A driver is **any object** with these members — a typedef, not a base class,
so a Worker, a Firecracker host agent and an in-memory fake can all be one
without inheriting anything:

```js
{
  lane,                                  // a POD_LANE value
  capabilities(),                        // -> { verbs: string[] }
  spawn(spec), status(name), send(name, msg),
  exec(name, argv, opts), snapshot(name), restore(name),
  drain(name, opts), list(),             // all Promise-returning
  onEvent(fn),                           // optional; returns unsubscribe
}
```

A verb the driver cannot serve must reject with a `PodHostDriverError`
carrying `ELANE` or `ENOTSUP`; `createUnsupportedDriverMethod(verb, lane)`
builds exactly such a method so a partial driver still has all eight.

`InMemoryPodHostDriver` is the complete reference driver: a `Map` of fake
pods running the real state machine, every verb implemented, an injectable
`exec` (default: echo the argv), and `onEvent()` fan-out. Tests, examples
and every later control surface use it when they need a host that behaves
correctly without a workerd process or a KVM box behind it.

```js
import { InMemoryPodHostDriver } from '@johnhenry/browsermesh-pod'

const driver = new InMemoryPodHostDriver({ lane: 'node' })
driver.onEvent((event) => console.log(event.kind, event.data))

await driver.spawn({ name: 'alpha', lane: 'node', run: { kind: 'command', ref: '/bin/echo' } })
await driver.exec('alpha', ['echo', 'hi'])   // { stdout: 'echo hi', stderr: '', code: 0 }
await driver.snapshot('alpha')               // -> paused -> snapshotted
await driver.restore('alpha')                // -> restoring -> registered
await driver.drain('alpha')                  // -> draining -> gone, exit {reason: 'drained', restartable: false}
await driver.crash('alpha', { code: 1 })     // TEST-ONLY -> gone, exit {reason: 'crashed', restartable: true}
```

Every `EXIT` event's `data` matches `PodHostExitEventData`: `{ name, code?,
reason?: 'drained'|'crashed'|'host-lost'|'evicted', restartable }` — see
`host-protocol.mjs`'s own doc comment on `POD_HOST_EVENT_KIND`. A
supervisor (`@johnhenry/browsermesh-apps`' `pod-supervisor.mjs`) is the
first consumer that actually branches on `reason`/`restartable` rather than
just logging the event.

The gated, audited mesh service that speaks this protocol over a `PeerNode`
is `createPodHostService()` in `@johnhenry/browsermesh-apps` — see that
package's "Pod host service" README section.

### Hibernating pods: `createHibernatingDriver()`

`createHibernatingDriver(innerDriver, { idleMs, wakeTimeoutMs, discoveryWindowMs, store, ... })` wraps any
`PodHostDriver`. A pod idle for `idleMs` is drained to a record in a `HibernationStore` (podspec and `podId`) and
reports `state: 'cold'`, `sleeping: true`; a `send`, `exec` or `deliver()` boots it again (`inner.spawn(spec, {wake})`),
sharing one boot between concurrent callers, within `wakeTimeoutMs`. `status`, `list` and `drain` never wake it, and a
sleep sends no `exit` event. Memory does not survive (use `snapshot`/`restore` where the lane has them). Nothing is on
by default: you construct the wrapper and call `sweep()` (or `start()` with `sweepIntervalMs`). Time is injectable.
See [hosted pods, 4.4](https://github.com/johnhenry/browsermesh/blob/main/docs/hosted-pods.md#44-hibernation-cold-boot-as-sleep) for the full behaviour and bounds.

### Browser lane drivers

The browser lane (`POD_LANE.BROWSER`) has three drivers, documented in full
with a diagram in `docs/hosted-pods.md` §8b. The one THIS package ships —
`createInPageDriver()` — needs nothing beyond what a page already has:

```js
import { createInPageDriver, bootHostedPod } from '@johnhenry/browsermesh-pod'

// On the pod page itself (podUrl), the whole bootstrap is:
await bootHostedPod() // reads its name from window.name / #name=…, boots a Pod,
                       // announces readiness over BroadcastChannel

// On the host tab:
const driver = createInPageDriver({
  podUrl: 'https://example.com/pod.html',
  spawnKind: 'iframe', // or 'window' | 'worker'
})
await driver.spawn({ name: 'worker-1', lane: 'browser', run: { kind: 'module', ref: 'pod' } })
await driver.send('worker-1', { payload: { hi: true } })
await driver.drain('worker-1')
```

It answers `spawn`/`status`/`send`/`drain`/`list`; `exec`/`snapshot`/
`restore` are `ENOTSUP` — a parent tab has no safe way to evaluate code in
a child it spawned, and no durable freeze/thaw of a page's JS heap exists
yet. The other driver trades that safety story for more setup:

| Driver | Where | `exec` |
| --- | --- | --- |
| In-page (above) | here | `ENOTSUP` |
| CDP (remote debugging protocol) | `spikes/browser-pod-host` | real `Runtime.evaluate`, gated like any exec |

**Trust caveat:** a tab is not a privilege boundary against the page it
hosts. For a hosted pod whose code you do not trust, use the CDP driver
inside a Lane B microVM, not the in-page driver — see §8b's "Trust
caveat".

### Runtime lane driver: `PodRuntime` and `createRuntimeLaneDriver()`

`createRuntimeLaneDriver({ runtime, modules })` builds a `PodHostDriver`
(`spawn`/`status`/`send`/`drain`/`list`) over any `PodRuntime`: the narrow
adapter that actually runs a module. The driver owns what must not depend on
the runtime: podspec validation; which modules may run (a host-side catalog
of names to absolute paths, never a path from the requester); which
environment variables a pod may be given (`NODE_*`, `LD_*`, `DYLD_*`, `UV_*`
and `OPENSSL_*` are refused, because they change how code is loaded or how
limits apply); admission limits (`maxPods`, `maxMemMib`); the lifecycle
state machine and its events. A runtime declares a `boundary`
(`none`/`process`/`language`/`hardware`), and one that claims `lane:
'isolate'` is refused unless the boundary is `language` or `hardware`.

Three runtimes ship, from `@johnhenry/browsermesh-pod/node-runtimes` (the
package root stays free of `node:` imports):

| Runtime | Boundary | What it limits | What it does NOT stop |
| --- | --- | --- | --- |
| `createWorkerThreadsRuntime()` | `none` | heap (`resourceLimits`), environment (only what the podspec names), termination | everything else: the module can read and write any file, open any connection, start processes, and share the host's memory. `worker_threads` is not a security boundary |
| `createPermissionProcessRuntime()` | `process` | the above, plus the Node permission model: read access to only the entry file and the hosted module, no write, no network, no child processes or workers | a determined hostile module: Node's own documentation calls the permission model a safeguard, not a sandbox. Same user and kernel as the host, so it can send signals: `process.kill()` ends the host process too |
| `createIsolatedVmRuntime()` | `language` | one V8 isolate per pod (the `isolated-vm` addon, an **optional** dependency): no `require`, `process`, filesystem, network, timers or `WebAssembly`; a heap limit and a per-call time limit enforced by the isolate, a breach disposing it and reporting `oom` or `timeout`; the module only from the catalog and importing nothing; only JSON strings and one log callback cross | it runs **in the host's process**: a V8 or addon memory-safety bug is a bug in the host, which can reach everything the host can. The heap limit is a guideline (2 to 3 times is possible). No cumulative CPU budget |

The first two are advertised as the `node` lane, and the placement planner in
`@johnhenry/browsermesh-apps` only gives them work from requesters the
operator trusts. The isolate runtime claims `lane: 'isolate'`. `isolated-vm`
is a native addon: an install without a compiler or a prebuilt binary for the
platform still works, and `isolatedVmAvailability()` says whether the addon
loaded (`createIsolatedVmRuntime()` throws an error with code
`ERR_ISOLATED_VM_UNAVAILABLE` and the reason when it did not). It needs
`isolated-vm` 7.x on Node 26 (prebuilt binaries ship for macOS arm64 and Linux
x64/arm64, glibc and musl). Its tests pass with the prebuilt binary on macOS arm64
(Node 26.10), on Linux arm64 and x64 (glibc; Node 26.0.0 and 26.13) and on Linux
arm64 musl (Alpine), without an install script or a compiler. It does not need
`--no-node-snapshot` on Node 26, and you should not pass it: with the flag the
process sometimes aborts at exit with an `isolated-vm` assertion (about 1 run in
10 of the isolate test file on Linux arm64; none in 165 runs without it). Setting
`REQUIRE_ISOLATED_VM=1` makes that test file fail, instead of skipping, when the
addon does not load (CI sets it). A `workerd`
runtime (`spikes/isolate-pod-host`) implements the same `PodRuntime` interface.

```js
import { createRuntimeLaneDriver } from '@johnhenry/browsermesh-pod'
import { createPermissionProcessRuntime } from '@johnhenry/browsermesh-pod/node-runtimes'

const driver = createRuntimeLaneDriver({
  runtime: createPermissionProcessRuntime(),
  modules: { greeter: '/srv/pods/greeter.mjs' }, // export async function handle(payload, ctx)
  maxPods: 20,
  maxMemMib: 256,
})
await driver.spawn({ name: 'g1', lane: 'node', run: { kind: 'module', ref: 'greeter' }, limits: { memMib: 64 } })
await driver.send('g1', { payload: { hello: 'world' } }) // { delivered: true, reply }
```

What `handle()` returns must be JSON if it goes to another peer, or if the pod runs in a process: a pod host
(`createPodHostService()`) answers with an error if it is not (a BigInt, a cycle), or is too much for the link. Return
binary data as base64 text. A `Uint8Array` arrives as an object with a key for each byte, and a large one is refused.

## InjectedPod

Lightweight subclass for Chrome extension injection or bookmarklet use. Adds page text extraction, structured data extraction, and a visual overlay indicator.

```js
import { InjectedPod } from '@johnhenry/browsermesh-pod'

const pod = new InjectedPod({ extensionBridge: chrome.runtime.connect() })
await pod.boot()

console.log(pod.pageContext)    // { url, title, origin, favicon }
console.log(pod.extractText())  // visible page text
```

## TypeScript

Ships declarations for both entry points: `types` points at `src/index.d.ts`, and `./node-runtimes` has `src/node-runtimes.d.ts`.

## Provenance

Previously maintained as an independent, standalone repository and published to npm, unscoped, as `browsermesh-pod@0.2.1` (initial release `0.1.0`, 2026-03-15), with its own CI already wired up (tests, CodeQL, dependency review). Imported into the `@johnhenry/browsermesh` monorepo via `git subtree` -- preserving its full commit history -- and rescoped to `@johnhenry/browsermesh-pod`; the version restarts at `0.0.0` per family convention.

## License

MIT

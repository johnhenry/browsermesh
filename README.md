# browsermesh

[![CI](https://github.com/johnhenry/browsermesh/actions/workflows/ci.yml/badge.svg)](https://github.com/johnhenry/browsermesh/actions/workflows/ci.yml)
[![license](https://img.shields.io/npm/l/%40johnhenry%2Fbrowsermesh-primitives.svg)](LICENSE)

Peer-to-peer mesh networking for browsers and Node: pods with Ed25519 identities find each other, link over WebRTC,
WebSocket or a sealed [wsh](https://github.com/johnhenry/wsh) session, and share state, files, tools and network access
under grants the holder of a resource writes. It is 17 npm packages, versioned independently; take only the ones you
need.

Documentation: [opensource.johnhenry.me/browsermesh](https://opensource.johnhenry.me/browsermesh/), and the index in
[`docs/README.md`](docs/README.md). Start with [`docs/getting-started.md`](docs/getting-started.md) and
[`docs/concepts.md`](docs/concepts.md).

## Install

Node 26 or later, or a current browser. Packages are ES modules and ship source, so there is no build step.

```bash
npm install @johnhenry/browsermesh-pod @johnhenry/browsermesh-primitives
```

`browsermesh-pod` needs `browsermesh-primitives` as a peer; most other packages name their peers in their own README.
Install the packages from "Which package do I need" below.

## Quick start

Two pods boot on a shared in-process bus, find each other with the real discovery handshake, and one sends the other a
message. Swap the bus for a `WebSocketTransport`, a `BroadcastChannelTransport` or a `browsermesh-transport` link to run
it across tabs or machines.

```js
// runnable
import { Pod, EventEmitterTransport } from '@johnhenry/browsermesh-pod'

// An in-process bus stands in for a real transport, so this runs in Node.
const bus = EventEmitterTransport.createBus()
const alice = new Pod()
const bob = new Pod()
await alice.boot({ transport: new EventEmitterTransport(bus), discoveryTimeout: 200 })
await bob.boot({ transport: new EventEmitterTransport(bus), discoveryTimeout: 200 })

// Boot ran the HELLO/HELLO_ACK handshake, so each pod knows the other.
console.log(alice.peers.has(bob.podId)) // true

bob.on('message', (msg) => {
  console.log(msg.payload.text) // hello from alice
  alice.shutdown()
  bob.shutdown()
})
alice.send(bob.podId, { text: 'hello from alice' })
```

This is [`examples/02-two-pods-discover-and-message.mjs`](examples/02-two-pods-discover-and-message.mjs) without its
assertions. [`docs/getting-started.md`](docs/getting-started.md) goes on from here, and
[`docs/concepts.md`](docs/concepts.md) defines pod, pod id, link, mesh node, grant and the other terms.

## Which package do I need

| I want to | Install | Start at |
| --- | --- | --- |
| Sign messages, or give a context an identity | `browsermesh-primitives` | [README](packages/browsermesh-primitives/README.md) |
| Have two tabs, workers or processes find each other and talk | `browsermesh-pod` (and `browsermesh-primitives`) | [README](packages/browsermesh-pod/README.md) |
| Link two nodes over WebRTC or WebSocket, or end to end over wsh | `browsermesh-transport` | [README](packages/browsermesh-transport/README.md) |
| Run a whole mesh node (peers, trust, services) with one call | `browsermesh-apps` (`createMeshNode()`) | [README](packages/browsermesh-apps/README.md) |
| Keep state in sync between peers | `browsermesh-sync` | [README](packages/browsermesh-sync/README.md) |
| Open sockets and streams between peers | `browsermesh-netway` | [README](packages/browsermesh-netway/README.md) |
| Answer real HTTP requests with a pod | `browsermesh-ingress` | [README](packages/browsermesh-ingress/README.md) |
| Let a pod lend its network (TCP, UDP, fetch, name lookups) to peers | `browsermesh-egress` | [README](packages/browsermesh-egress/README.md) |
| Serve a page's tools, or objects, to another pod | `browsermesh-mcp`, `browsermesh-objects` | [mcp](packages/browsermesh-mcp/README.md), [objects](packages/browsermesh-objects/README.md) |
| Run and control pods outside a browser | `browsermesh-meshctl` (CLI), `browsermesh-apps` | [meshctl](packages/browsermesh-meshctl/README.md), [hosted pods](docs/hosted-pods.md) |
| Say who belongs to a mesh, with signed credentials | `browsermesh-realm` | [README](packages/browsermesh-realm/README.md) |
| Put a pod-backed workspace on a web page | `browsermesh-embed` | [README](packages/browsermesh-embed/README.md) |

The other packages are the layers these sit on: `browsermesh-core` (identity and peer management),
`browsermesh-discovery`, `browsermesh-kernel` (tenants, capabilities, resource tables) and `browsermesh-priority-mux`.
The full list is the next section.

## Packages

| Package | Description |
| --- | --- |
| [`@johnhenry/browsermesh-primitives`](packages/browsermesh-primitives) | Wire format, Ed25519 identity, CRDTs, capabilities, trust, ACL |
| [`@johnhenry/browsermesh-netway`](packages/browsermesh-netway) | BSD-socket-style virtual networking (streams, datagrams, listeners, policy) |
| [`@johnhenry/browsermesh-pod`](packages/browsermesh-pod) | Pod base class: identity, discovery, peer messaging for any execution context |
| [`@johnhenry/browsermesh-core`](packages/browsermesh-core) | Identity, crypto, peer management, and trust primitives layer |
| [`@johnhenry/browsermesh-transport`](packages/browsermesh-transport) | Stream multiplexing and transport adapters |
| [`@johnhenry/browsermesh-priority-mux`](packages/browsermesh-priority-mux) | Application-level priority scheduling for single-stream transports |
| [`@johnhenry/browsermesh-sync`](packages/browsermesh-sync) | State and file sync (delta sync, memory sync, transfer offers) |
| [`@johnhenry/browsermesh-discovery`](packages/browsermesh-discovery) | Peer discovery |
| [`@johnhenry/browsermesh-apps`](packages/browsermesh-apps) | App/agent runtime: marketplace, resources, consensus, payments, quotas, GPU, audit |
| [`@johnhenry/browsermesh-objects`](packages/browsermesh-objects) | wsh's remote-object layer (values, events, handles, callbacks) over a protocol channel, authorised per root and per action |
| [`@johnhenry/browsermesh-kernel`](packages/browsermesh-kernel) | Tenant/capability kernel: resource tables, byte streams, services, clock, tracing |
| [`@johnhenry/browsermesh-meshctl`](packages/browsermesh-meshctl) | External CLI for the hosted-pods control surface -- `meshctl` is itself a pod (the `meshctl` command; spawns, lists, sends to and drains pods on the hosts that allow it, over a sealed relay link or WebRTC) |
| [`@johnhenry/browsermesh-embed`](packages/browsermesh-embed) | Thin widget for embedding a browsermesh-pod-backed workspace on a page |
| [`@johnhenry/browsermesh-mcp`](packages/browsermesh-mcp) | A page's WebMCP tools served over a protocol channel to another pod, with per-tool grants and the approval kept with the page |
| [`@johnhenry/browsermesh-ingress`](packages/browsermesh-ingress) | Real HTTP in, a mesh pod answers: a bounded request forwarder (library and `browsermesh-ingress` CLI) from an HTTP listener to the one pod a mapping names |
| [`@johnhenry/browsermesh-egress`](packages/browsermesh-egress) | A pod lends its network access to peers that hold a grant: TCP connections, UDP flows, fetches (the provider is the HTTP client) and name lookups to destinations the operator allows, with budgets, audit and revocation; a netway backend for the consumer and a `browsermesh-egress` command |
| [`@johnhenry/browsermesh-realm`](packages/browsermesh-realm) | **Published on npm (0.1.0; a preview, the API may change before 1.0).** Realms: signed realm descriptors, root rotation, roles, issuer-signed credentials and the issuer ledger, as pure functions (design: [`docs/design/realms.md`](docs/design/realms.md)) |

## Transports

How two pods can be linked, and what each link gives you. The honest version,
written from the source, is [`docs/security.md`](docs/security.md).

| Link | Package | Reaches | Encrypted against a relay | Peer key checked | On by default |
| --- | --- | --- | --- | --- | --- |
| `BroadcastChannelTransport` | `browsermesh-pod` | same-origin tabs | n/a (no relay) | no | yes (browsers) |
| `WebSocketTransport` (relay protocol) | `browsermesh-pod` | any runtime with a WebSocket, through a relay | no (TLS only with `wss://`) | no | no |
| `WebSocketTransport`, `WebTransportTransport` | `browsermesh-transport` | browsers, through a server | no (TLS only) | no | in the default preference order |
| `WebRTCTransport` | `browsermesh-transport` | browser to browser, through a signaling relay | DTLS; signaling is not signed with the pod key | no for the bare transport class; **yes in `createMeshNode()`**, which binds identity by default (each side proves its pod key over the DTLS fingerprints, and a peer that sends no proof is closed; `webrtcIdentityBinding: false` turns it off) | first in the default preference order |
| **wsh link** (`WshPeerLinks`, `WshPodTransport`) | `browsermesh-transport` | browser to browser or Node, through a wsh pipe relay | **yes: sealed end to end** | **yes: both directions, bound to the pod id, host key pinned** | **no, opt in** (`createMeshNode({ wsh })`, `'wsh'` in a negotiator's `preferenceOrder`, or `require: 'wsh'` to never fall back) |

The wsh link is a mesh link carried on a sealed, key-authenticated
[wsh](https://github.com/johnhenry/wsh) session. Design and threat model:
[`docs/design/wsh-peer-link.md`](docs/design/wsh-peer-link.md). Adopting it:
[`docs/migration-wsh-peer-link.md`](docs/migration-wsh-peer-link.md). Example:
`npm run example:18`.

## Examples

[`examples/`](examples/) has 28 self-contained, runnable demonstrations, in
order of dependency: the five foundational packages first (real
identity/signing, two Pods discovering and messaging each other, a
virtual-network loopback stream, kernel capability enforcement, CRDT sync
convergence), then the mesh services built on them (relay, fetch and
WebSocket over a mesh, cloud storage, KV, agent tool calling), hosted pods,
the protocol channel and wsh peer link, and HTTP ingress and network egress, and a tour that wires the newer
packages together in one app ([`examples/TOUR.md`](examples/TOUR.md)).
Run one with `npm run example:01` to `npm run example:28`, or all of them, in order, with
`npm run examples`; `examples/README.md` says what each covers.

## Honest limitations

- **A revoked peer can still read data it already decrypted.**
  `browsermesh-apps`' `CloudStorage` distributes a bucket's AES-256-GCM key
  to each granted peer over a signed, point-to-point channel; revoking a
  grant (`GrantLog.revoke()`) stops *future* key distribution and chunk
  replication, but there is no key rotation on revoke anywhere in the
  design. A since-revoked peer that retained the key -- or any chunk
  ciphertext plus the key -- can still decrypt that data offline,
  indefinitely. This is a fundamental property of handing symmetric key
  material to multiple independent parties (the same is true of a
  downloaded S3 object after a bucket policy changes), not a gap a future
  phase closes. See `packages/browsermesh-apps/README.md`'s CloudStorage
  section.
- **Concurrent writes to the same key resolve silently, with no merge.**
  `browsermesh-apps`' `LWWMap` (used by both `CloudStorage`'s manifest sync
  and `MeshKv`) resolves conflicting writes by caller-supplied timestamp,
  with ties broken by whichever `nodeId` string sorts greater -- no
  server-clock arbitration, no per-field merge, no surfaced conflict. Two
  peers writing different content to the same key "at the same time"
  produce one silent winner. This mirrors un-versioned S3's own default
  behavior and is a stated, permanent limitation, not a backlog item. See
  `packages/browsermesh-apps/docs/building-mesh-services.md` §7.

## Development

npm workspaces + Turborepo. No build step — every package ships plain ESM
source (`main`/`exports` point directly at `src/index.mjs`).

```bash
npm install
npm test          # turbo run test across all packages
npm run examples  # run the runnable examples/ (see examples/README.md)
npm run test:browser  # the mesh in a real browser (Playwright; see tests/browser/README.md)
```

`test:browser` needs a browser once: `npx playwright install --with-deps chromium`.

## Releasing

Main is the release branch. Add a changeset with each change that should ship
(`npx changeset`). On every push to `main`, `changesets/action` opens or updates
a `chore: version packages` PR; merging it runs `scripts/staggered-publish.sh`,
which publishes each workspace in dependency order (versions already on npm are
skipped), and the action then pushes a tag and creates a GitHub Release per
published package. Pushes with no pending changesets publish nothing. Do not
create tags or GitHub Releases by hand: no workflow listens for them. To re-run
a partial publish, use "Run workflow" on `release.yml` (Actions tab) against
`main`. `ci.yml`'s `workflow-lint` job keeps the publish workflow on this model.

## Related projects

- [**wsh**](https://opensource.johnhenry.me/wsh/): authenticated, capability-scoped remote access to a machine or a
  page over WebTransport or WebSocket. The sealed wsh link, `browsermesh-objects`, `browsermesh-mcp` and others build on
  it; see [`docs/wsh-and-browsermesh.md`](docs/wsh-and-browsermesh.md).
- [**browsermesh-servers**](https://github.com/johnhenry/browsermesh-servers): the signalling and relay servers the
  WebSocket and WebRTC transports connect to; it also serves wsh's pipe relay.
- [**dialback**](https://opensource.johnhenry.me/dialback/): a WebSocket HTTP proxy agent. Its optional
  `dialback/browsermesh` module replaces its shared-secret transport with per-agent Ed25519 identity, built on
  [`browsermesh-netway`](packages/browsermesh-netway) and [`browsermesh-primitives`](packages/browsermesh-primitives)
  (both optional peers on its side).
- [**keyvault**](https://github.com/johnhenry/keyvault): a WebCrypto key vault that turns a human secret into keys and
  seals small secrets with them.
- [**andbox**](https://opensource.johnhenry.me/andbox/): a sandboxed JavaScript runtime with Worker isolation, RPC and
  timeouts.
- [**raijin**](https://opensource.johnhenry.me/raijin/): a browser-native mesh rollup framework; it shares the
  `sign`/`verify` argument order with `browsermesh-primitives`.

## Provenance

The 11 packages this repository started with were previously scattered over separate repositories; they follow the
`@johnhenry/*` scope-migration convention (imported packages restart their version at `0.0.0`). See each package's own
README for its specific prior-publish history.

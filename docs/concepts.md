# Concepts

The terms this repository uses, in the order you meet them. The spellings are `browsermesh`, `wsh`, `Wisp`, `pod id` and
`WebMCP`. The wsh side of the shared terms (host, client, session, channel, gateway, operator, sealed session) is in
[wsh's glossary](https://github.com/johnhenry/wsh/blob/main/docs/reference/api.md#glossary); how the two projects fit
is in [`wsh-and-browsermesh.md`](wsh-and-browsermesh.md).

## Who

**Pod.** One execution context that has an identity, can receive messages and can be addressed: a window, an iframe, a
worker, a service worker, or a Node process. The `Pod` class (`browsermesh-pod`) makes an identity, classifies its own
context, boots, and finds same-origin or relayed neighbours. A pod's role is `autonomous`, `child` or `peer`.

**Pod id.** The name of a pod: `base64url(SHA-256(raw Ed25519 public key))`. It is derived, not assigned, so whoever
holds a pod id and a public key can check that they match, and two pods never need a directory to agree who is who. See
[`PodIdentity`](../packages/browsermesh-primitives/README.md).

**Fingerprint.** wsh's name for the same hash, written in hex. `podIdToFingerprint` and `fingerprintToPodId` convert
between the two, so one key can be a pod in the mesh and a login for a wsh host. Not to be confused with the
share-code fingerprint, which is the first 140 bits of a pod id and is printed next to a join code.

**Mesh node.** A pod plus everything needed to take part in a mesh: a registry, a transport negotiator, discovery and
the application services. `createMeshNode()` in `browsermesh-apps` builds one; `PeerNode` is the class underneath.

**Realm.** A signed description of one mesh and who may be in it: a descriptor with a root key, roles, and credentials
issued by authorised issuers, with root rotation. A node created with a realm exchanges credentials with a peer over
a `realm` protocol and takes the grants of the peer's role into its registry. A preview: see [`browsermesh-realm`](../packages/browsermesh-realm/README.md) and
[`design/realms.md`](design/realms.md) for what is built.

**Hosted pod.** A pod that runs outside a browser, in a V8 isolate, a Firecracker microVM or a plain Node process, and
is started and controlled by a pod host. A host answers eight verbs (spawn, status, send, exec, snapshot, restore, drain,
list) from peers it has granted. [`hosted-pods.md`](hosted-pods.md) is the design, and `meshctl` is the command line.

## How pods connect

**Transport.** Code that moves bytes between two contexts: `BroadcastChannelTransport` (same-origin tabs),
`WebSocketTransport` (through a relay), `WebRTCTransport`, `WebTransportTransport`. The table in
[the README](../README.md#transports) says which encrypt and which check the peer's key.

**Link.** An established connection between two nodes, over some transport. A link has a peer, which is a key once the
link is authenticated, and carries everything else: messages, sync, channels. A new link can start in a restricted state
until its peer is known (see [`design/link-admission.md`](design/link-admission.md)). The **wsh link** is a link carried
on a sealed, key-authenticated wsh session; it is opt-in.

**Relay.** A server that passes bytes between peers that cannot reach each other directly. The WebSocket relay and
signalling servers are in [browsermesh-servers](https://github.com/johnhenry/browsermesh-servers); wsh's pipe relay is
the sealed variant, which cannot read what it carries. Relays are untrusted by design: the question for any link is
whether the traffic is encrypted against the relay and whether the peer key is checked, and the README's table answers it.

**Discovery.** How a pod learns who else is there: the `HELLO` and `HELLO_ACK` exchange at boot, plus
`browsermesh-discovery` for records stored in the mesh.

**Protocol channel.** A small interface (`send`, `request`, `notify`, `onRequest`, `onClose`) that a layered protocol is
written against once and then runs over any carrier: a mesh channel, a wsh endpoint. Opening one is authorised per
protocol. Remote objects (`browsermesh-objects`) and WebMCP tools (`browsermesh-mcp`) are protocols on it. See
[`protocol-channel.md`](protocol-channel.md).

## Who may do what

**Scope.** A string `<namespace>:<resource>:<action>` that names one permission, for example `objects:window:get` or
`egress:dns:example.com:resolve`. Scopes are compared segment by segment, a missing or empty segment counts as `*`, and a
shorter scope covers what is beneath it.

**Grant.** A scope given to a peer by the holder of the resource, optionally with an expiry. Nothing is allowed until it
is granted. The mesh never grants machine rights (a shell, files, a gateway) from trust alone.

**Registry.** The table of peers and their grants a node keeps (`PeerRegistry`). `grantCapabilities` adds a grant,
`checkAccess` asks whether a peer holds one, and a revocation takes effect on the next check. It is the single place the
services of a node consult.

**Capability.** A permission held by a key or a tenant. In wsh, the `capabilities="..."` of an `authorized_keys` line; in
the mesh, a scope in a registry; in the kernel, an entry in a tenant's capability set (`KERNEL_CAP`). The three
notations overlap on a few forms, and [`capability-notation.md`](capability-notation.md) says which.

**Tenant and kernel.** `browsermesh-kernel`'s unit of isolation inside a pod: a tenant gets only the capabilities it was
created with, plus its own resource table, byte streams and clock.

**Egress and ingress.** Ingress is real HTTP arriving at a listener and answered by one pod a mapping names
(`browsermesh-ingress`). Egress is a pod lending its network to a peer that holds a per-destination grant:
TCP, UDP, fetch and name lookup (`browsermesh-egress`). A Wisp opt-in carries the Wisp protocol over the same channel.

## Where it is written down

| Topic | Page |
| --- | --- |
| What each package protects, from the source | [`security.md`](security.md) |
| Two notations side by side | [`capability-notation.md`](capability-notation.md) |
| Layered protocols | [`protocol-channel.md`](protocol-channel.md) |
| Running pods outside a browser | [`hosted-pods.md`](hosted-pods.md) |
| Design pages | [`docs/README.md`](README.md) |

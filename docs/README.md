# Documentation index

## Start here

[`getting-started.md`](getting-started.md) (an install to two pods talking, in four steps) and
[`concepts.md`](concepts.md) (pod, pod id, link, mesh node, registry, grant, scope, realm and the other terms). The
[root README](../README.md) says which package you need. Per package: each `packages/*/README.md`; for building services,
`packages/browsermesh-apps/docs/`.

## Guides

Reader-oriented walkthroughs of the packages, in the order to read them. Each says what the package is for, how to use it, and
what to watch for, and links the package README for the full reference.

- [`guide/tutorial.md`](guide/tutorial.md): two pods boot, discover each other and exchange one signed message, in plain Node.
- [`guide/primitives.md`](guide/primitives.md): identity, session certificates, capabilities, CRDTs (`browsermesh-primitives`) and
  the virtual network with its backends (`browsermesh-netway`).
- [`guide/pod.md`](guide/pod.md): the `Pod` base class, signed messaging, transports, the pod host protocol, and the embed widget.
- [`guide/services.md`](guide/services.md): `core`, `transport`, `sync` and `discovery`: identity and trust, WebRTC, WebSocket and
  sealed wsh links, state sync, and peer discovery.
- [`guide/apps.md`](guide/apps.md): `createMeshNode()`, the peer registry and its grants, protocol channels, storage, serverless sites,
  payments and hosted pods.
- [`guide/ingress.md`](guide/ingress.md), [`guide/egress.md`](guide/egress.md), [`guide/mcp.md`](guide/mcp.md),
  [`guide/meshctl.md`](guide/meshctl.md): HTTP in, a pod's network lent to peers, a page's tools over the mesh, and the command
  line for hosted pods.
- [`guide/more.md`](guide/more.md): remote objects, realms (a preview) and priority scheduling for one ordered connection.
- [`guide/kernel.md`](guide/kernel.md): the capability-secure microkernel, a sibling of the mesh stack.
- [`guide/upgrading.md`](guide/upgrading.md): breaking changes and changed defaults since the 2026-10-07 releases, by package and
  version.

- [`wsh-and-browsermesh.md`](wsh-and-browsermesh.md): wsh and browsermesh together: which package needs which wsh, where they
  meet, how a capability and a key are written in both, how to run objects across the mesh, what is not shared, and what is
  not verified.
- [`migration-wsh-peer-link.md`](migration-wsh-peer-link.md): adopting a mesh link carried on a sealed wsh session.
- [`hosted-pods.md`](hosted-pods.md): running a `Pod` outside the browser: the lanes, the control surface, placement and
  the state of each follow-up.

## Reference

- [`api/README.md`](api/README.md): every export of every package, by name, kind and source file; generated.
- [`security.md`](security.md): what each package protects and does not, written from the source; the status of every
  package; how each claim is verified.
- [`capability-notation.md`](capability-notation.md): wsh key capabilities and mesh scopes, side by side, and where they
  differ.
- [`protocol-channel.md`](protocol-channel.md): the seam for layered protocols over a mesh channel, how a protocol is
  opened and authorised, and how the remote-object layer is mounted on it.

## Design

Each page opens with a status line: Built (the package and the version it arrived in), Partly built, Proposed or Not built.

- Built:
  - [`design/wsh-peer-link.md`](design/wsh-peer-link.md): a mesh link carried on a sealed wsh session
    (`browsermesh-transport`).
  - [`design/wsh-over-mesh.md`](design/wsh-over-mesh.md): a pod serving or dialling a wsh session over a mesh channel, and
    a pod relaying a wsh session for a peer under a per-target grant.
  - [`design/wsh-services-on-a-pod.md`](design/wsh-services-on-a-pod.md): letting a stock wsh client use a pod's objects
    and MCP tools, off by default and permitted only by the pod's registry grants.
  - [`design/mcp-over-mesh.md`](design/mcp-over-mesh.md): a page's WebMCP tools reachable from another browser over a
    protocol channel (`browsermesh-mcp`).
  - [`design/http-ingress.md`](design/http-ingress.md): real HTTP in, a mesh pod answers (`browsermesh-ingress`).
  - [`design/egress.md`](design/egress.md): a pod lends its network access to peers under per-destination grants
    (`browsermesh-egress`); the design as written, with what replaced it.
  - [`design/egress-wisp.md`](design/egress-wisp.md): the Wisp protocol over the egress channel (`browsermesh-egress`).
  - [`design/link-admission.md`](design/link-admission.md): a restricted state for links whose peer is not yet known.
  - [`design/tracker-rendezvous.md`](design/tracker-rendezvous.md): two pods meeting through a WebTorrent tracker, opt-in
    (`browsermesh-apps`); not tried with other trackers than the reference one.
  - [`design/routed-confidentiality.md`](design/routed-confidentiality.md): sealing of messages routed through other peers.
  - [`design/stealth-threshold.md`](design/stealth-threshold.md): threshold key sharing for StealthAgent
    (`browsermesh-discovery`, opt-in).
  - [`design/discovery-records.md`](design/discovery-records.md): shard checksums, shard parity, who may store, and
    on-demand release of key shares in `browsermesh-discovery`; all off by default.
- Partly built:
  - [`design/realms.md`](design/realms.md): signed realm descriptors, roles and credentials (`browsermesh-realm`); no realm
    is enforced by a running node yet.
  - [`design/hosted-pods-firecracker.md`](design/hosted-pods-firecracker.md): the microVM lane driver; never booted a real VM.
  - [`design/hosted-pods-security-review.md`](design/hosted-pods-security-review.md): what a hosted pod can reach on its
    host, per lane, with a "not defended" list.
  - [`design/hosted-pods-open-decisions.md`](design/hosted-pods-open-decisions.md): the numbered hosted-pods decisions and
    their state; the options moved to issue #185.

## Operations

- [`runbook-firecracker-kvm.md`](runbook-firecracker-kvm.md): the checklist for the microVM lane on a Linux/KVM host: exact
  commands, expected output, what to report. The ordered steps are also on issue #221.

# Documentation index

## Start here

[`getting-started.md`](getting-started.md) (an install to two pods talking, in four steps) and
[`concepts.md`](concepts.md) (pod, pod id, link, mesh node, registry, grant, scope, realm and the other terms). The
[root README](../README.md) says which package you need. Per package: each `packages/*/README.md`; for building services,
`packages/browsermesh-apps/docs/`.

## Guides

- [`wsh-and-browsermesh.md`](wsh-and-browsermesh.md): wsh and browsermesh together: which package needs which wsh, where they
  meet, how a capability and a key are written in both, how to run objects across the mesh, what is not shared, and what is
  not verified.
- [`migration-wsh-peer-link.md`](migration-wsh-peer-link.md): adopting a mesh link carried on a sealed wsh session.
- [`hosted-pods.md`](hosted-pods.md): running a `Pod` outside the browser: the lanes, the control surface, placement and
  the state of each follow-up.

## Reference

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

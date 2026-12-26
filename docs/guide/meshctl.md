# meshctl

`@johnhenry/browsermesh-meshctl` is the command line for [hosted pods](apps.md#hosted-pods). It is itself a pod: it has an Ed25519 identity, links to a pod host, and asks for the eight verbs of the [pod host protocol](pod.md#hosted-pods-the-pod-host-protocol). A host does for it exactly what the host's registry granted its pod id. It also has an offline half, `meshctl realm`, for creating realms and signing credentials.

```sh
npm install -g @johnhenry/browsermesh-meshctl
meshctl --help
```

Node only, 26 or later. `primitives`, `pod`, `core` and `apps` are required peers, installed with it. Two more are needed only for a real mesh, and one only for realms:

```sh
# for --wsh-relay (a sealed link through a relay) and --signaling (WebRTC)
npm install -g @johnhenry/browsermesh-transport @johnhenry/wsh
# for `meshctl realm ...`
npm install -g @johnhenry/browsermesh-realm
```

`--signaling` also needs `node-datachannel`. In a project, install without `-g` and run `npx @johnhenry/browsermesh-meshctl`.

## Quick start

With no network, against two in-process demo hosts:

```sh
meshctl hosts --loopback
meshctl pods spawn auto --lane node --name hello --kind command --ref /bin/echo --loopback
```

Against a real host. Its operator grants your pod id the verbs you need, so print it first:

```sh
meshctl identity
meshctl hosts --wsh-relay wss://relay.example.com --host <host-pod-id>
meshctl pods list <host-pod-id> --wsh-relay wss://relay.example.com
```

## Output and exit codes

Every command prints **exactly one JSON document on stdout**: pretty when stdout is a terminal, compact otherwise. `--json` forces compact, `--pretty` forces pretty, and `--quiet` silences diagnostic logging on stderr.

```jsonc
// success, on stdout
{ "ok": true, "result": { } }
// failure, always on stderr
{ "ok": false, "error": { "code": "EACCES", "message": "not authorized for 'pod-host:spawn'" } }
```

The one exception is `watch`, which streams one JSON object per line until interrupted and prints the summary document last.

| Code | Meaning |
| --- | --- |
| 0 | ok |
| 1 | a failure not listed below (`EEXIST`, `EINVAL`, `EBUSY`, ...) |
| 2 | usage error, caught before anything touches the mesh |
| 3 | `EACCES`: not authorised for that verb on that host; or the host did not allow this identity to link (`WSH_REFUSED`) |
| 4 | `ENOENT`: no such pod, or no such `--spec` file |
| 5 | `ELANE` / `ENOTSUP`: the lane cannot do this verb, or the driver does not implement it |
| 6 | `ETIMEDOUT`: the host did not answer within `--timeout` |

`meshctl hosts` reports a failed host in that host's own entry and exits 0 if at least one host answered. Since 0.3.0 it exits non-zero when **every** listed host failed; before that it exited 0 even then.

## Identity

`meshctl` keeps its identity in `--identity <file>`, by default `~/.config/browsermesh/meshctl-identity.json`, created on first run with mode 0600. Without a persisted identity every invocation would be a different stranger with no grants.

**The identity file is a plaintext JWK.** Anyone who can read it is that pod. Realm keys are handled differently (below).

## Reaching a host

Every command except `identity`, `vm` and `realm` needs one of these:

- **`--loopback`**: an in-process mesh with two demo hosts, `isolate-host` and `node-host`, on which `meshctl` is granted every verb. The hosts and any pods on them live only as long as that one process. A second `meshctl --loopback` cannot see a pod the first one spawned.
- **`--wsh-relay <wss://...>`** (repeatable): a sealed, key-authenticated [wsh link](services.md#sealed-peer-links-over-wsh) through a pipe relay. No signalling server and no WebRTC, so a host behind a strict NAT is reachable. The relay sees ciphertext only. `meshctl` pins the host to the pod id you asked for.
- **`--signaling <ws://...>`**: joins a mesh through a signalling server and connects over WebRTC. With `--wsh-relay` as well, the sealed link is tried first.

For `--wsh-relay`, the host must be a pod that listens on the same relay and has granted your pod id two things: the link itself, and the verbs.

```js
// on the host
const node = await createMeshNode({ signalingTransport, wsh: { relays: ['wss://relay.example.com/'] } })
node.registry.grantCapabilities(meshctlPodId, ['mesh:link:connect', 'pod-host:spawn', 'pod-host:status', 'pod-host:list', 'pod-host:drain'])
```

In real mode a `<host>` argument is always the host's pod id. There is no label and no discovery: pass `--host <podId>` (repeatable) for the commands that consider every known host (`hosts`, `pods spawn auto`).

## Commands

| Command | What it does |
| --- | --- |
| `identity` | prints `podId`, `label`, `identityPath`, `created`. No mesh connection |
| `hosts` | describes every known host: lane, verbs, runtime classes |
| `host describe <host>` | describes one host |
| `pods list <host>` | every pod the host tracks |
| `pods spawn <host\|auto> --name <n> --lane <l> --kind skill\|module\|rootfs\|command --ref <r>` | spawns a pod. Also `--entry`, `--input <json>`, `--limits <json>`, `--caps a,b`, `--env K=V`, `--restart never\|on-failure\|always`, and `--spec <file.json>` for a base podspec that the other flags override |
| `pods status <host> <name>` | one pod's lifecycle state |
| `pods send <host> <name> --payload <json> [--to <podId>]` | delivers a message to a pod |
| `pods exec <host> <name> -- <argv...>` | runs `argv` in a pod (`ELANE` on the isolate lane) |
| `pods snapshot` / `pods restore <host> <name>` | freeze and thaw (lane-dependent) |
| `pods drain <host> <name> [--cascade]` | stops a pod |
| `pods supervise <host\|auto> ...` | the flags of `spawn`, plus `--max-restarts`, `--backoff <ms>`, `--parent <name>`; restarts the pod by policy |
| `pods supervised` | the pods this session's supervisor tracks |
| `pods crash <host> <name>` | `--loopback` only: makes the demo host report a crash, to watch a restart |
| `watch <host>` | streams the host's pod events as NDJSON until interrupted |
| `realm ...` | realms, below |
| `vm ...` | needs a checkout of the repository; from the npm package it exits 2 |

Global flags: `--loopback`, `--wsh-relay <url>`, `--signaling <url>`, `--relay <url>`, `--identity <file>`, `--host <ref>`, `--timeout <ms>` (default 10000; since 0.3.0 it also bounds the wsh dial), `--json`, `--pretty`, `--quiet`, `--help`.

`pods spawn auto` picks a host that offers `--lane` and prints which one and how it was chosen. With `--requester <pubKey>` or `--min-boundary` the placement planner decides instead.

## Realms

`meshctl realm` is the operator and member front end for [realms](more.md#realm). It works on **local files only**, with no network: local key custody and offline signing. It grants nothing on anyone's host; a host decides what a realm's role may do.

```text
meshctl realm create <name> [--mode open|invite] [--authority-less] [--ttl 7d] [--issuer-ttl 365d]
meshctl realm issue  <realm> --role <r> (--pod-id <id> | --public-key <key>) [--ttl 7d] [--out <file>]
meshctl realm revoke <realm> --serial <n> | --epoch
meshctl realm rotate <realm>
meshctl realm ledger <realm>
meshctl realm join   <descriptor-file|text> [--id <realm id>] [--credential <file>]
meshctl realm ls
meshctl realm inspect <realm>
meshctl realm export <realm> [--descriptor | --credential <serial>] [--out <file>]
```

- **The root key is the realm's whole authority** and is never stored in the clear. `create` seals the root and one issuer key with [`@johnhenry/keyvault`](https://github.com/johnhenry/keyvault) under a passphrase.
- **The passphrase never comes from argv.** Use `--passphrase-env <VAR>` or `--passphrase-file <path>`. The file must be yours and mode 0600, and a symlink is refused. A `--passphrase` flag is a usage error.
- **Only the root signs descriptors; only an issuer signs credentials.** So `issue` never touches the root: move `root.key.json` off the machine that issues, and `issue` keeps working while `revoke` and `rotate` answer `EREALM_NO_KEY`.
- **Revocation is eventual.** A peer keeps honouring a credential until it adopts the new descriptor or the credential expires.
- **`join` without `--id` trusts the first descriptor it is given.** Pass `--id` when you know the realm id.
- `join` makes this machine a separate identity per realm, so two realms cannot correlate it by key. Each needs its own backup.
- Files live under `--realm-dir` (default `~/.config/browsermesh/realms/`), owner-only.
- `realm invite` is not implemented and exits 2. There is no `realm leave`, and no command to renew an issuer.

## Limits

- **Supervision lasts only as long as the process.** `pods supervise` followed by the command exiting supervises nothing afterwards. `watch` is the long-running command that keeps a supervisor alive.
- **No host discovery.** You need the host's pod id.
- **`meshctl` never listens.** A host cannot reach it except on the connection it opened.
- **`--relay` carries no pod-host traffic.** That relay dialect is readable by the relay, so only `--wsh-relay` is used for requests.
- **`watch` can miss short-lived pods.** It polls the host's list every 250 ms to learn of new pods; one that spawns and drains faster than that is not seen.
- **How far it has been run.** The commands are tested against in-process hosts. The sealed relay path has been run once against a deployed relay and a pod host with the in-memory driver (2026-11-25). It has not been run against a host backed by a real VM or isolate runtime, and the WebRTC path (`--signaling`) is wired but was not exercised end to end.

Full reference: [packages/browsermesh-meshctl](../../packages/browsermesh-meshctl/README.md). The design of hosted pods: [`docs/hosted-pods.md`](../hosted-pods.md). Every export, by name: [`docs/api/meshctl.md`](../api/meshctl.md).

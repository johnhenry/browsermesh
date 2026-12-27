# browsermesh-meshctl

[![npm version](https://img.shields.io/npm/v/%40johnhenry%2Fbrowsermesh-meshctl.svg)](https://www.npmjs.com/package/@johnhenry/browsermesh-meshctl)
[![license](https://img.shields.io/npm/l/%40johnhenry%2Fbrowsermesh-meshctl.svg)](https://github.com/johnhenry/browsermesh/blob/main/packages/browsermesh-meshctl/LICENSE)

A command-line client for **hosted pods**: pods that run on a machine someone
else operates (a Node process, a microVM, an isolate, a browser tab). `meshctl`
is itself a pod: it boots its own mesh identity, joins the mesh, and issues the
same `pod-host:request` envelopes the in-mesh `createPodHostClient()` uses. It
spawns, lists, sends to, snapshots and drains pods on the hosts that allow it.
There is no separate admin API: `meshctl` has no more authority over a host
than any other granted peer does, and a host decides, per verb, what this
identity may do. The one thing it can hold beyond its own identity is a
**realm's signing keys** ([Realms](#realms)); that admin half is local key
custody and offline signing, and it grants nothing on anyone else's host.

> **Status.** The commands are tested in full against in-process hosts
> (`--loopback`), and the sealed relay path (`--wsh-relay`) against the
> in-process pipe relay and a real pod-host service, and it has been run once
> against a deployed pod host over `--wsh-relay` (2026-11-25: `hosts`, `host
> describe`, `pods spawn`, `status`, `send`, `list` and `drain` answered, and an
> identity the host had not allowed was refused with `WSH_REFUSED`, exit 3). The
> host was a minimal one (the in-memory driver, not a real VMM), so the lanes'
> real runtimes are not covered by that run. The WebRTC path (`--signaling`) is wired but has
> not been exercised end to end. Read [What is not supported](#what-is-not-supported)
> before relying on it.

## Contents

- [Install](#install)
- [Quick start](#quick-start)
- [Why this exists](#why-this-exists)
- [The `cf`-style JSON contract](#the-cf-style-json-contract)
- [Exit codes](#exit-codes)
- [Identity](#identity)
- [Transports](#transports)
- [Commands](#commands)
- [Realms](#realms)
- [`vm`: a different animal](#vm-a-different-animal)
- [What is not supported](#what-is-not-supported)
- [Peer dependencies](#peer-dependencies)
- [TypeScript](#typescript)
- [License](#license)

## Install

Needs Node 26 or later.

```bash
npm install -g @johnhenry/browsermesh-meshctl
meshctl --help
```

The mesh packages it drives are peer dependencies (`browsermesh-apps`, `-core`,
`-pod`, `-primitives`); npm installs them with it. Two are optional, and you
need them only for a real mesh:

```bash
# for --wsh-relay (a sealed link through a relay) and --signaling (WebRTC)
npm install -g @johnhenry/browsermesh-transport @johnhenry/wsh
```

`--signaling` also needs `node-datachannel` (the native WebRTC binding,
optional in the transport package). In a project instead of globally:
`npm install @johnhenry/browsermesh-meshctl` and run `npx meshctl`.

## Quick start

With no network at all, against two in-process demo hosts:

```bash
meshctl hosts --loopback
meshctl pods spawn auto --lane node --name hello --kind command --ref /bin/echo --loopback
```

Each command prints one JSON document, `{ "ok": true, "result": ... }`: the first lists the two demo hosts and the verbs
each lane supports, the second spawns a pod on the node-lane host (see [the JSON contract](#the-cf-style-json-contract)).

Against a real host you are allowed to use (its operator grants your pod id the
verbs you need; print yours with `meshctl identity`):

```bash
meshctl identity
meshctl hosts --wsh-relay wss://relay.example.com --host <host-pod-id>
meshctl pods list <host-pod-id> --wsh-relay wss://relay.example.com
```

## Why this exists

`packages/browsermesh-pod/src/host-protocol.mjs` defines the eight
lane-agnostic pod-host verbs (`spawn`, `status`, `send`, `exec`, `snapshot`,
`restore`, `drain`, `list`) as plain data; `packages/browsermesh-apps/src/
pod-host-service.mjs` is the gated, audited service that speaks them over a
mesh. Everything after that -- `mesh://` routes, `meshctl` LLM tools, an
external CLI, a supervisor -- is a projection of that one service
(`docs/hosted-pods.md` §8a, "Everything else is a projection"). This
package is that projection for an operator sitting at a terminal: it never
re-implements access control, podspec validation, or verb dispatch, it just
calls `createPodHostClient()`.

## The `cf`-style JSON contract

Every `meshctl` command prints **exactly one JSON document to stdout**,
Cloudflare's newer `cf` CLI's convention: pretty-printed when stdout is a
TTY, compact otherwise, so a human gets something readable and a script
piping output gets one `JSON.parse()`-able line without having to strip
ANSI or guess where the data starts. `--json` forces compact (even on a
TTY); `--pretty` forces pretty (even off one).

```jsonc
// success
{ "ok": true, "result": <command-specific JSON> }
// failure -- always on STDERR, never stdout
{ "ok": false, "error": { "code": "EACCES", "message": "not authorized for 'pod-host:spawn'" } }
```

`--quiet` suppresses `meshctl`'s own diagnostic logging (connection
progress, `vm`'s host-pod log lines) on stderr -- it never affects stdout,
which only ever carries the one JSON document (or, for `watch`, the NDJSON
event stream described below).

The one deliberate exception is `meshctl watch <host>`: it streams one
compact JSON object per line (NDJSON) as `pod-host:event`s arrive, until
`SIGINT`, and only then prints the usual `{ok, result}` summary document as
its last line. A log stream is not a single document by nature; forcing it
into one would mean buffering indefinitely.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | ok (for `hosts`: at least one listed host answered; see below) |
| 1 | generic failure (anything not listed below -- e.g. `EEXIST`, `EINVAL`, `EBUSY`) |
| 2 | usage error (bad flags/args, caught before anything touches the mesh) |
| 3 | `EACCES` -- not authorized for that verb on that host (or, over `--wsh-relay`, the host did not allow this identity to link: `WSH_REFUSED`) |
| 4 | `ENOENT` -- no such pod (or, for `--spec`, no such file) |
| 5 | `ELANE` / `ENOTSUP` -- the lane structurally can't do this verb, or this driver doesn't implement it |
| 6 | `ETIMEDOUT` -- the host, or a server on the way to it, never answered within `--timeout` |

`meshctl hosts` prints one entry per host and reports a failed host in its own entry (`error: { code, message }`), so a
single refused or silent host does not hide the others. Its exit code says whether anything worked: **0 if at least one
host answered; if every listed host failed, the exit code they share (3 if all were refusals such as `WSH_REFUSED`, 6 if
all timed out, and so on), or 1 when they failed in different ways.** The document is printed either way, on
stdout; when no host answered, stderr also gets an error document with each host's reason. Before this
rule `hosts` exited 0 even when every host refused, so a script that checked only the exit code missed "nothing worked".

Every `POD_HOST_ERROR` code from `host-protocol.mjs` round-trips as
`error.code` in the JSON document regardless of which exit code it maps
to, so a caller that wants the fine-grained reason (`ELANE` vs. `ENOTSUP`,
both exit 5) still has it.

## Identity

`meshctl` persists its own Ed25519 identity (as a JWK) to
`--identity <file>`, default `~/.config/browsermesh/meshctl-identity.json`
(mode `0600`, directory `0700`), created on first run. It reuses
`@johnhenry/browsermesh-core`'s `MeshIdentityManager` for the
export/import round trip rather than hand-rolling it -- the same call
`spikes/isolate-pod-host/src/identity-jwk.mjs` makes for a Durable
Object's storage, just against a file instead of `ctx.storage`.

```bash
npx meshctl identity
# {"ok":true,"result":{"podId":"...","label":"meshctl","identityPath":"/Users/you/.config/browsermesh/meshctl-identity.json","created":false}}
```

A host only ever grants capabilities to a `podId` -- without a persisted
identity, every invocation would be a different, ungranted stranger.

## Transports

How `meshctl` reaches a host. Every command except `identity` and `vm` (see
below) needs `--loopback`, or `--wsh-relay`, or `--signaling` (the last two can
be combined):

- **`--loopback`** -- an in-process mesh with no network at all: `meshctl`
  boots its own `PeerNode`, plus (by default) two demo hosts --
  `isolate-host` (lane `isolate`) and `node-host` (lane `node`) -- each
  running `InMemoryPodHostDriver`, linked to `meshctl` over a minimal
  in-memory duplex transport (the same pattern `examples/
  13-pod-host-service.mjs` uses). `meshctl`'s identity is granted every
  verb each lane supports on every demo host automatically. `<host>`
  arguments accept either the host's podId or its label (`isolate-host`/
  `node-host`).

  **Hosts, and any pods on them, live only as long as that one `meshctl`
  process.** `InMemoryPodHostDriver` is in-memory by design -- there is no
  way for a second `meshctl --loopback` invocation to see a pod the first
  one spawned. `--loopback` is for a single script, an example, a test, or
  interactively poking at the verb set -- not a standing demo host.

- **`--signaling <ws://...> [--relay <ws://...>]`** -- joins a real mesh.
  `--signaling` points at a `browsermesh-servers/signaling`-compatible
  WebSocket server and is used to bootstrap real WebRTC connections
  (`@johnhenry/browsermesh-transport`'s `WebRTCMeshManager` +
  `MeshTransportNegotiator`, the same pieces `@johnhenry/browsermesh-apps`'s
  `createMeshNode()` wires together). `--relay` optionally opens a second
  connection to a relay server; it is opened and closed correctly but
  deliberately **not used for pod-host traffic** (that relay is not sealed)
  -- see [Known limitations](#what-is-not-supported).

- **`--wsh-relay <wss://...>`** (repeatable) -- reaches a host through a
  pipe relay over a **sealed, key-authenticated wsh link**
  (`@johnhenry/browsermesh-transport/wsh`'s `WshPeerLinks`; needs that
  package, 0.11 or later, and its peer `@johnhenry/wsh`). It works on its own:
  no signalling server, no WebRTC, so a host behind symmetric NAT with no TURN
  is reachable through the relay. The pod id the host claims must be the hash
  of the key wsh authenticated, meshctl pins the host to the pod id it asked
  for, and the relay sees ciphertext only (who connects to which rendezvous id
  and when, not what is said). With `--signaling` as well, the sealed link is
  tried first and WebRTC is the fallback. On its own, a link that cannot be
  made is the end of the connect: it never becomes a session on anything else.
  The host decides who may link: a host that has not allowed this identity
  refuses it (`WSH_REFUSED`, exit 3).

  The signalling server may run in authenticated mode (it requires the pod id
  to be the hash of the key that signs a challenge). `meshctl` registers with
  its persisted identity, so such a server accepts it; against an open-mode or
  older server (which sends no challenge) it joins as before after waiting up
  to one second for one. `createRealMeshSession` takes `signalingAuthentication`
  (`'auto'`, `'required'` -- never fall back, `'off'`) and
  `signalingChallengeWaitMs`.

  Real-mode `<host>` arguments are always the host's podId (pubKey) --
  there is no label indirection, and no built-in discovery. Pass
  `--host <pubKey>` (repeatable) for any command that considers every
  known host (`hosts`, `pods spawn auto`).

`meshctl` deliberately does **not** call `@johnhenry/browsermesh-apps`'s
`createMeshNode()` directly for the real path: that helper always mints a
*fresh* identity via `wallet.createIdentity(label)`, which would silently
defeat identity persistence (a host's grant to `meshctl` would be
worthless on the next run). `src/real-mesh.mjs` inlines the same core
wiring `createMeshNode()` does, built around the already-loaded,
persisted identity instead.

## Commands

```
meshctl <group> <cmd> [args] [flags]
```

| Command | Notes |
| --- | --- |
| `identity` | No mesh connection. Prints `podId`/`label`/`identityPath`/`created`. |
| `hosts` | Describes every known host: `lane`, `verbs`, `runtimeClasses`, `shellBackend`, `deploymentSupport`. |
| `host describe <host>` | Describes one host. |
| `pods list <host>` | Every pod the host tracks (tombstones included). |
| `pods spawn <host\|auto> --name <n> --lane <l> --kind skill\|module\|rootfs\|command --ref <r> [--entry <e>] [--input <json>] [--limits <json>] [--caps a,b] [--env K=V...] [--restart never\|on-failure\|always] [--spec <file.json>]` | `--spec` reads a base podspec from disk; every other flag then overrides the matching key. `auto` picks a host by `--lane` -- see below. |
| `pods status <host> <name>` | One pod's lifecycle state. |
| `pods send <host> <name> --payload <json> [--to <podId>]` | Deliver a message to a pod. |
| `pods exec <host> <name> -- <argv...>` | Run `argv` inside a pod (lane-dependent: `ELANE` on `isolate`/`browser`). |
| `pods snapshot <host> <name>` | Freeze a pod to durable storage (lane-dependent). |
| `pods restore <host> <name>` | Thaw a snapshotted pod (lane-dependent). |
| `pods drain <host> <name> [--cascade]` | Stop a pod, notifying peers. |
| `pods supervise <host\|auto> --name <n> --kind <k> --ref <r> [--lane <l>] [--restart never\|on-failure\|always] [--max-restarts n] [--backoff ms] [--parent <name>]` | Same flags as `pods spawn`, plus restart policy and link-to-parent. Spawns under a `PodSupervisor` kept alive for this session -- see [Supervision](#supervision) below. |
| `pods supervised` | Lists every pod this session's supervisor is tracking: `ref`, `host`, `state`, `restarts`. |
| `pods crash <host> <name> [--code n]` | **Dev-only, `--loopback` only.** Forces the loopback host's in-memory driver to report the pod crashed, to demo a restart without waiting for a real failure. Refuses in `mode: 'real'`. |
| `watch <host>` | Streams `pod-host:event`s as NDJSON until `SIGINT`, interleaved with this session's own `supervisor:*` events for pods supervised on that host. |
| `vm ...` | A different connection model entirely -- [see below](#vm-a-different-animal). |

**Global flags**, valid everywhere: `--loopback`, `--signaling <ws://...>`,
`--relay <ws://...>`, `--identity <file>`, `--host <ref>` (repeatable),
`--timeout <ms>` (default 10000), `--json`, `--pretty`, `--quiet`,
`--help`/`-h`.

### `pods spawn auto`

Picks a host offering `--lane` without the caller naming one. It prefers
`MeshOrchestrator#selectComputeTarget()`'s real scoring
(`preferRuntimeClass: lane`) over every known host's `describe()` --
cheap, since those `describe()` calls are made anyway -- and prints which
host was chosen and `chosenVia` (`'orchestrator'` or `'lane-match'`).

An **isolate**-lane host never advertises the `compute` capability the
orchestrator's scorer requires (it has no `exec`, by design --
`pod-host-service.mjs`'s own documented limitation), so `auto --lane
isolate` always falls back to directly matching `describe().lane`. For
`microvm`/`node` hosts (which do advertise `compute`), the orchestrator
path runs first.

### Supervision

`meshctl pods supervise`/`pods supervised`/`pods crash` project issue
#185 item 6's `PodSupervisor` (`@johnhenry/browsermesh-apps`'s
`pod-supervisor.mjs`) onto this CLI. The OTP precedent: **links** cascade a
drain from parent to child, **monitors** watch a pod's lifecycle without
owning it, and **supervisors** apply a `restart` policy by re-issuing
`spawn` -- and that restart is a NEW `spawn` request the host may refuse,
same as everywhere else in this control surface.

The supervisor lives on the `MeshctlSession` (`connect.mjs`'s
`withSupervisor()`), lazily built on first `getSupervisor()` call and
stopped when the session closes. Concretely, that means it only keeps
restarting a pod while the PROCESS (or, in a test driving several commands
through one in-process session, that session) that ran `pods supervise`
stays open -- a `pods supervise` immediately followed by the CLI exiting
supervises nothing after the fact. `meshctl watch <host>` is the
long-running command that keeps a session (and therefore its supervisor)
alive to actually observe restarts happen.

**Re-placement and who it is done for.** `pods supervise auto` with `--requester <pubKey>` and/or `--min-boundary`
hands placement to the placement planner, and so does every restart of that pod: a restart is placed under the
requester recorded when the pod was supervised, with that requester's trust read from this CLI's trust graph, never
under meshctl's own identity and never with wider rights than the requester has. With only `--min-boundary` the
requester is none, which counts as untrusted. If the requester's rules no longer allow any host (its trust fell, a
boundary is no longer met), the supervisor stops with the named reason `replacement-refused:<plan code>` and spawns
nothing; a shortage of room (`EBUSY`) is retried like any restart, within `--max-restarts`. Without either flag
nothing changes: `auto` picks as it always did, and a restart stays on its host.

```
meshctl pods supervise node-host --name web --kind command --ref /bin/sh \
  --lane node --restart on-failure --max-restarts 3 --backoff 1000 --loopback
meshctl pods supervised --loopback
meshctl pods crash node-host web --loopback   # dev-only: demo a restart
```

## Realms

A **realm** is a membership and policy domain: an id, a root authority, rendezvous information and a set of roles
(design: `docs/design/realms.md` in the repository). `meshctl realm ...` is its operator and member front end. It works
on **local files only** (no mesh connection, no network): the admin half is **local key custody and offline signing**,
and it grants nothing on anyone else's host (a host decides what a realm's role may do, with its own policy). It needs
the optional peer `@johnhenry/browsermesh-realm`; without it, `meshctl realm ...` exits 2 and says `npm install
@johnhenry/browsermesh-realm`, and every other command works as before.

```
meshctl realm create <name> [--mode open|invite] [--authority-less] [--ttl 7d] [--issuer-ttl 365d]
                            [--rendezvous <json|file>] [--roles <json|file>]
meshctl realm issue  <realm> --role <r> (--pod-id <id> | --public-key <key>) [--ttl 7d] [--out <file>]
meshctl realm revoke <realm> --serial <n> | --epoch
meshctl realm rotate <realm>
meshctl realm ledger <realm>
meshctl realm join   <descriptor-file|text> [--id <realm id>] [--credential <file>]
meshctl realm ls
meshctl realm inspect <realm>
meshctl realm export <realm> [--descriptor | --credential <serial>] [--out <file>]
meshctl realm invite ...                       # not implemented in v1: exits 2, EREALM_NOT_IMPLEMENTED
```

`<realm>` is the realm id, an id prefix of six or more characters, or its name. Every command prints one JSON document,
as everywhere in meshctl. Commands that act on an existing realm echo its id as `realm`; `create`, `join` and `inspect`
return a summary object (`id`, `name`, `mode`, `form`, `serial`, `epoch`, `ttl`).

| Command | Needs | Result (besides `realm`) |
| --- | --- | --- |
| `create` | passphrase (not with `--authority-less`) | `realmDir`, `descriptor` (the signed text, public), `root`/`issuer` (`publicKey`, `file`), both `null` for `--authority-less` |
| `issue` | passphrase, the issuer key | `credential` (text), `serial`, `subject` (pod id), `role`, `notBefore`, `notAfter` (whole seconds), `epoch`, `issuer`, `verified` |
| `revoke` | passphrase, the **root** key | `action` (`serial` or `epoch`), `descriptorSerial`, `epoch`, `revoked`, `descriptor` |
| `rotate` | passphrase, the root key | `descriptorSerial`, `chainLength`, `root` (`publicKey`, `previous`), `descriptor` |
| `ledger` | | `nextSerial`, `entries`, `revoked` |
| `join` | | `adopted`, `pinned` (`given`/`computed`), `identity` (`podId`, `publicKey`, `file`, `created`), `credential` or `null` |
| `ls` | | `realms[]` with `holds` (`root`, `issuers`) and `member` |
| `inspect` | | `descriptor`, `custody`, `ledger`, `profile`, `note` |
| `export` | | `descriptor`, or `serial` and `credential` |

### Key custody

The **root key is the realm's whole authority**, so unlike meshctl's own identity file (a plaintext JWK) it is never
stored in the clear. `create` makes a fresh root and (unless `--authority-less`) one **issuer** key, and **seals** both
with `@johnhenry/keyvault` (`seal(pkcs8, passphrase, { type: 'browsermesh-realm-root', header })`: AES-GCM under a
PBKDF2-derived key, the type, KDF parameters and header authenticated). A key is unsealed only for the one signing call
that needs it, imported **non-extractable**, and the decrypted buffer is zeroed; the root key is never printed and
`export` never returns it. (JavaScript cannot wipe a string or a `CryptoKey`, so this is best effort.)

The passphrase is **never taken from argv**. Commands that sign accept exactly:

- `--passphrase-env <VAR>`: the name of an environment variable holding it, or
- `--passphrase-file <path>`: a file holding it (one trailing newline is ignored). The file must belong to you and be
  mode `0600`, or the command refuses (`EREALM_PASSPHRASE_FILE_MODE`, exit 3). It is opened once and checked and read through
  that one descriptor (no check-then-read race), and a **symlink is refused** (`O_NOFOLLOW`; give the real path).

An unset or empty passphrase, both options together, or a `--passphrase` flag is a usage error (exit 2); a wrong one is
`EREALM_BAD_PASSPHRASE` (exit 3). `--authority-less` realms have no keys and need none. One passphrase seals the root
and the issuer of a realm.

**Who signs what.** Only the **root** signs descriptors, so `revoke` (a new descriptor), `rotate` and anything that
changes the issuers need the root. Only an **issuer** signs credentials, so `issue` needs the issuer key and never
touches the root: keep the root off the machine that issues (move `root.key.json` out of the realm directory; `issue`
keeps working, `revoke` and `rotate` say `EREALM_NO_KEY`). The issuer key lives one year by default (`--issuer-ttl`);
there is no command yet to replace or renew an issuer (see below).

`issue` allocates the serial from the realm's **one ledger**, shared by the root and the issuer key this machine holds,
so serials never collide (`descriptor.revoked` is a flat list of serials with no issuer, so serials are per ledger).
It verifies its own output with `verifyCredential` before printing and records the serial in the ledger. A credential's
`subject` is the member's **pod id** (the hash of its public key), because that is all a link exposes to the exchange.
Give exactly one of `--pod-id <id>` (used as is) or `--public-key <key>` (converted to its pod id); meshctl never
guesses which a bare string is, and the old `--key` is refused. Ledger entries, `export` and `inspect` show the subject
(pod id) the same way.

`revoke --serial` adds the serial to `descriptor.revoked` and re-signs at `serial + 1`; `revoke --epoch` raises the
epoch (every credential of the older epoch stops verifying) and also bumps the serial. Eventual revocation: a peer keeps
honouring a credential until it adopts the new descriptor, or until `notAfter`. `rotate` makes a new root, a rotation
statement signed by the old root and countersigned by the new, and a new descriptor; the realm id does not change and a
fresh verifier that knows only the id accepts the chain. The retired root key file is replaced. A compromised *current*
root ends the realm; rotation limits aging, not compromise (design note 5.1).

### Files

`--realm-dir <dir>` (default `~/.config/browsermesh/realms/`) holds one directory per realm id, owner-only (`0700`
directories, `0600` files):

```
<realm-dir>/<realm id>/
  descriptor.json        the signed descriptor text, exactly as signed
  ledger.json            the issuer ledger (where keys are held)
  root.key.json          sealed root key (only where it is held)
  issuer.key.json        sealed issuer key
  issued/<serial>.json   credentials issued here
  profile/identity.json  this machine's own identity for the realm (a JWK, 0600, like the global identity file)
  profile/credentials/<serial>.json
```

### Joining, and one identity per realm

`join` verifies the descriptor against the pinned realm id (`--id`, or, without it, the id the descriptor claims, which
trusts the first descriptor you were given: pass `--id` when you know the id) and refuses anything that does not
verify; it never needs the network. A newer descriptor of a realm already held is adopted only if it verifies and its
serial is higher. `join` also makes this machine's **identity for that realm**: in v1 an independent random Ed25519
key per realm, stored in the realm's `profile/` (mode `0600`), so two realms cannot correlate this machine by its key.
To get a credential: `realm join <descriptor>` (prints `identity.podId` and `identity.publicKey`), you send the **pod id** (or the public key) to the issuer, who runs
`realm issue --pod-id <pod id>` (or `--public-key <key>`), then `realm join <descriptor> --credential <file>` verifies it (including that its subject, a pod id, is this
identity's pod id) and stores it.

**Follow-up:** the design derives per-realm keys from one seed (HKDF, one backup recovers every realm). The derivation
exists in `browsermesh-core`, but wiring a seed into meshctl is not done: today each realm identity needs its own backup.

### Limits, stated plainly

- **`inspect` cannot list live peers.** meshctl keeps no session between invocations, so `inspect` shows the stored
  descriptor, the custody (public keys only) and the local profile, and its `note` says so.
- **There is no `realm leave`.** With no roster it has no protocol meaning: a member deletes its realm directory (or
  just `profile/`).
- **`realm invite` is not implemented.** There is no keyless credential in v1, so no tickets and no admitters; the
  command exists only to answer `EREALM_NOT_IMPLEMENTED` (exit 2) and point at key-bound `realm issue`.
- No command to replace or renew an issuer, and no `--valid-until`; both need a root-signed descriptor change and are
  not built.
- A rotation writes the new sealed root, then the descriptor, then retires the old key; if it stops in between, the next
  command finds the key the stored descriptor names.

Error codes: `EUSAGE` (2), `EREALM_NOT_IMPLEMENTED` (2), `EREALM_AMBIGUOUS` (2), `EREALM_BAD_PASSPHRASE` (3),
`EREALM_PASSPHRASE_FILE_MODE` (3), `EREALM_NO_KEY` (3), `EREALM_NOT_FOUND` (4), `ENOENT` (4), `EREALM_VERIFY` (1),
`EREALM_EXISTS` (1), `EREALM_CORRUPT` (1).

## `vm`: a different animal

**`vm` needs a repository checkout, and is not available from the npm
package.** It drives `spikes/vm-pod-host` in a checkout of
[johnhenry/browsermesh](https://github.com/johnhenry/browsermesh), which is not
published. Everything else works without a checkout; in the installed package
`meshctl vm ...` exits 2 (`EUSAGE`) and says so.

`meshctl vm <spawn|exec|snapshot|restore|drain|status> ... [--dry-run]`
talks to a **local** `VmPodHost` directly (`spikes/vm-pod-host`'s
Firecracker driver) -- no `--loopback`/`--signaling`, no identity, no
`PeerNode` at all. `pods` goes over the mesh to a host someone else is
running; `vm` IS the host, running in this same process, for operating
directly on a microVM pod host box (or, everywhere else, its `--dry-run`
demo mode: no real Firecracker/jailer/`/dev/kvm` needed, every planned
host command and Firecracker API call is recorded and printed instead of
executed).

This folds `spikes/vm-pod-host/src/cli.mjs`'s operator CLI under `meshctl`
by **importing its functions** (`demoSpawnOpts`, `runSpawn`, `runExec`,
`runSnapshot`, `runRestore`, `runDrain`, `runStatus`), not reimplementing
them -- `src/vm-bridge.mjs` is the glue, the spike's own `cli.mjs` stays a
thin wrapper around the exact same functions for its own standalone use,
and the spike's own test suite (`spikes/vm-pod-host/test/`) stays green.

## What is not supported

- **`vm` needs a repository checkout** (above): it is absent from the
  installed package.
- **One real run, against a minimal deployed host.** The commands are
  tested against in-process hosts and the sealed relay path against an
  in-process pipe relay and a real pod-host service. The sealed relay path has
  also been run once against a deployed relay and pod host (the in-memory
  driver, behind an HTTPS reverse proxy): every verb above answered, and an
  identity the host had not allowed was refused. It has not been run against a
  host backed by a real VMM or isolate runtime, nor over `--signaling`.
- **No host discovery.** Real-mode `<host>` arguments are pod ids, and
  `--host <podId>` lists the hosts a command considers. There is no
  directory to ask.
- **`meshctl` never listens.** Nothing can open a link to it; a host cannot
  call it back except on the connection it opened.
- **`--relay` is not load-bearing, on purpose.** It opens and closes a
  second `WebSocketTransport` (relay mode) cleanly, and nothing in the
  pod-host request path uses it. That relay dialect is readable by the relay
  and its `register` frame proves no key, so it is not a link meshctl would
  send pod-host traffic over. The relay path is `--wsh-relay` (above): a
  sealed, key-authenticated link, and only that. Accepting an unsealed relay
  path instead would be a decision for the owner, not a default.
- **The automated tests of `--wsh-relay` use the in-process pipe relay.** The
  one run against a deployed relay is the manual run described above. In the
  tests the pipe relay, the wsh handshake and the sealed session are
  the real ones; the relay's WebSocket is the in-process one from the transport
  package. The host must be a pod that listens on the same relay
  (`createMeshNode({ wsh: { relays } })`) and allows this identity to link
  (`mesh:link:connect` in its registry) as well as granting it the pod-host
  verbs. meshctl itself never listens: nothing can open a link to it.
- **The WebRTC path was wired, not exercised end to end.** Real WebRTC
  connectivity needs `node-datachannel`'s native binding.
  `test/real-mesh-wiring.test.mjs` verifies the wiring (a `PeerNode`
  carrying the *persisted* identity's podId, the signaling transport
  opening/registering/closing, `--relay` opening its own transport, the
  full `main()` chain not hanging) against a fake, in-process signaling
  transport -- the same guard pattern `packages/browsermesh-apps/test/
  real-peer/mesh-bootstrap.test.mjs` uses elsewhere in this monorepo. The
  `--loopback` path is exercised fully, against two real `InMemoryPodHostDriver`
  hosts (isolate + node lanes), through every one of the eight verbs.
- **`watch` can only forward events for pods it knows to ask about.** The
  wire protocol has no "subscribe to every pod on this host" primitive --
  a host only forwards events for pods a requester named in some prior
  request. `watch` polls `list()` and calls `status()` on any new pod
  name it hasn't seen yet (every 250ms by default) to register interest
  without changing pod state; a pod that spawns and drains faster than
  that poll interval can still be missed.

## Peer dependencies

Matches how `@johnhenry/browsermesh-apps` declares its own workspace
peers: `@johnhenry/browsermesh-primitives`, `@johnhenry/browsermesh-pod`,
`@johnhenry/browsermesh-core`, `@johnhenry/browsermesh-apps` (0.18 or later)
are required; `@johnhenry/browsermesh-transport` (0.11 or later, the release
with the `/wsh` subpath) and `@johnhenry/wsh` are optional peers, needed only
for the real-mesh paths (`--wsh-relay`, `--signaling`). Without them, those
flags say what is missing and the other commands still work. The same goes for
`@johnhenry/browsermesh-realm`, an optional peer needed only by `meshctl realm ...`. `@johnhenry/keyvault`, which seals realm keys, is an ordinary dependency. The lower bounds
are the releases that carry what `meshctl` calls; they are not tested against
older releases.

## TypeScript

Every export, with its kind, signature and source file, is listed in the [generated API index](https://github.com/johnhenry/browsermesh/blob/main/docs/api/meshctl.md).

This package ships no type declarations. It is a command line; its library entry (`src/index.mjs`) is for tests and embedding.

## License

MIT

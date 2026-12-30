# Objects, realms & priority-mux

Three packages that each do one thing. All need Node 26 or later to install, import no Node built-ins, and run in a browser and in Node.

## Objects

`@johnhenry/browsermesh-objects` carries [wsh](https://github.com/johnhenry/wsh)'s remote-object layer over a [protocol channel](apps.md#channels-what-other-protocols-ride-on). A pod exposes named roots; another pod reaches them by path (`await remote.app.counter.value`), with values, events, handles and one-way callbacks.

```sh
npm install @johnhenry/browsermesh-objects @johnhenry/browsermesh-apps @johnhenry/wsh
```

`apps` (`>=0.21.0`) and `@johnhenry/wsh` (`>=0.49.0`) are required peers.

```js
import { attachService, createMeshProtocolService, protocolScope } from '@johnhenry/browsermesh-apps'
import { exposeObjectsOnMesh, openObjectsOnMesh } from '@johnhenry/browsermesh-objects'
import { on } from '@johnhenry/wsh/objects'

// host
const host = attachService(node, undefined, createMeshProtocolService())
const objects = exposeObjectsOnMesh(host, {
  roots: { app },
  allow: { get: ['app.title', 'app.counter.**'], call: ['app.counter.inc'], on: ['app.bus@ready'] },
  watch: node.registry.onAccessChange.bind(node.registry), // end a session when a grant is revoked or expires
})
node.registry.grantCapabilities(peerPodId, [protocolScope('objects'), 'objects:app:get', 'objects:app:call'])

// consumer
const { roots, close } = await openObjectsOnMesh(service, hostPodId)
await roots.app.title
await roots.app.counter.inc(1)
await on(roots.app.bus, 'ready', (data) => {})   // refused: the grant has no objects:app:on
```

Two authorisations apply to every operation, and both must allow it:

- **wsh's allow-lists** (`allow`): what the host offers at all, by path.
- **The registry's grants** for the channel's verified peer: `protocol:objects:open` to open, then `objects:ROOT:get`, `objects:ROOT:call`, `objects:ROOT:set` and `objects:ROOT:on`, per root and per action.

Things to know:

- `on` is not `get`. A peer granted only `objects:app:get` is refused a subscription.
- A request is judged when it arrives, so a revoked grant refuses the next one. An open subscription or callback is judged again at every delivery; pass `watch` to close the session as soon as the registry announces the change.
- **It is not a sandbox.** A `call` runs the host application's function with the caller's arguments and the application's authority. List only the functions you would hand to that peer.
- The helpers that work on references (`get`, `set`, `call`, `on`, `off`, `snapshot`, `describe`) are wsh's, from `@johnhenry/wsh/objects`.

`exposeObjectsOnMesh()` returns `{ protocol, authorizer, stop(), sessions(), stats() }`; `openObjectsOnMesh()` returns `{ roots, channel, peer, close() }` and rejects with `ObjectsOnMeshError` (`reason: 'not-served'`) for a peer that does not serve the protocol.

Full reference: [packages/browsermesh-objects](../../packages/browsermesh-objects/README.md). Every export, by name: [`docs/api/objects.md`](../api/objects.md).

## Realm

`@johnhenry/browsermesh-realm` is the pure logic of **realms**. A realm is a membership domain: a signed descriptor names the roles, and an issuer-signed credential says a key holds one.

**It is a preview.** It is published as 0.1.x, and the API may change before 1.0. Tickets, admitters, federation and live peer listing are not built.

```sh
npm install @johnhenry/browsermesh-realm @johnhenry/browsermesh-primitives
```

`primitives` (`>=0.8.0`) is the only peer. The package has no I/O, no network and no clock of its own: every function takes plain objects and a `now`.

```js
// runnable
import { PodIdentity } from '@johnhenry/browsermesh-primitives'
import { publicKeyOf, createDescriptor, signDescriptor, verifyDescriptor,
         issueCredential, verifyCredential, checkSubject } from '@johnhenry/browsermesh-realm'

const root = await PodIdentity.generate()
const issuer = await PodIdentity.generate()
const member = await PodIdentity.generate()
const now = Math.floor(Date.now() / 1000)   // whole seconds

const d = await createDescriptor({
  name: 'my realm',
  root: { key: await publicKeyOf(root) },
  issuers: [{ key: await publicKeyOf(issuer), notAfter: now + 86400 }],
  roles: { guest: ['protocol:mcp:open'], member: ['mcp:search:list', 'mcp:search:call'] },
})
const { text } = await signDescriptor(d, root)
const v = await verifyDescriptor(text, { pinnedId: d.id, now })   // { ok, descriptor, chainLength } | { ok: false, reason }

const { text: cred } = await issueCredential({ realm: d.id, subject: member.podId, role: 'member', serial: 1,
                                               notBefore: now, notAfter: now + 3600, epoch: d.epoch }, issuer)
const c = await verifyCredential(cred, v.descriptor, { now })
console.log(v.ok, c.ok, checkSubject(c, member.podId).ok)   // true true true: the last is the key the link proved
```

Beyond issuing and verifying a credential, the package exports:

- **Root rotation**: `createRotation(fields, outgoing, successor)` (or `signRotation` then `countersignRotation`), checked with `verifyRotation` and `verifyChain`.
- **Ledger**: `createLedger()` allocates serials and records revocations; `revokedSerials({ now })` feeds the descriptor's `revoked` list; `export()` and `importLedger(text)` save and restore it. It is in memory only.
- **Stale-credential tracking**: `createCredentialTracker()` refuses an older serial or epoch than one it has seen.
- **Open realms with no authority**: `createAuthorityless` / `verifyAuthorityless`, one `guest` role and no signature. No node joins one yet: `createMeshNode({ realm })` takes signed descriptors only and answers `wrong-form`. For an open realm that nodes can join, use one with a root key.
- **The exchange over a link**: `createDescriptorStore`, `createRealmVerifier` and `createRealmProver`.

Things to know:

- **Verifiers do not throw on hostile input.** They return `{ ok: false, reason, detail }`. Builders throw a `RealmError` with a stable `code`.
- **Times are whole seconds.** The registry takes milliseconds; the caller multiplies.
- **A role's scope is written out in full**, `ns:resource:action`. A `*`, an empty segment, or fewer than three segments is rejected even when correctly signed.
- **The realm id is the hash of the first root key**, so rotating the root does not change it. Pin the id; a descriptor is checked against it.
- **A credential is always for a key.** There is no keyless credential, so no invitation tickets.
- **A realm grants nothing on a host by itself.** The host's `realmPolicy` says which realms it honours and the most a role may be granted there. See [the registry](apps.md#access-control-the-registry).

Where it is used: [`createMeshNode({ realm })`](apps.md#createmeshnode) wires the exchange into a node, and [`meshctl realm`](meshctl.md#realms) creates realms and signs credentials from the command line.

Full reference: [packages/browsermesh-realm](../../packages/browsermesh-realm/README.md). Design: [`docs/design/realms.md`](../design/realms.md). Every export, by name: [`docs/api/realm.md`](../api/realm.md).

## Priority-mux

`@johnhenry/browsermesh-priority-mux` keeps a large send from delaying a small urgent one on a connection that has only one ordered stream, such as a WebSocket. It chunks messages and interleaves the chunks by priority. No dependencies.

```sh
npm install @johnhenry/browsermesh-priority-mux
```

```js
// runnable
import { PriorityMux } from '@johnhenry/browsermesh-priority-mux'

// adapter: anything shaped { send(bytes), on(event, cb), close?() }.
// Two ends of an in-memory pipe stand in for a WebSocket here.
function pipe() {
  const handlers = [{}, {}]
  const end = (me, other) => ({
    send: (bytes) => queueMicrotask(() => handlers[other].message?.(bytes)),
    on: (event, cb) => { handlers[me][event] = cb },
    close() {},
  })
  return [end(0, 1), end(1, 0)]
}
const [left, right] = pipe()
const mux = new PriorityMux(left, { chunkSize: 1024 })
const peer = new PriorityMux(right, { chunkSize: 1024 })

peer.on('message', (data, meta) => console.log(meta.priority, data.type ?? `${data.blob.length} bytes`))

mux.send({ blob: 'x'.repeat(100_000) }, { priority: 'low' })
mux.send({ type: 'ping' }, { priority: 'high' })   // arrives first, though queued second

await new Promise((resolve) => setTimeout(resolve, 200))
```

- Options: `chunkSize` (16384), `tiers` (`['high', 'normal', 'low']`), `starvationGuardInterval` (8), `priorityOf(data)`, `defaultPriority` (`'normal'`), `scheduleFn`.
- `send()` returns `{ msgId, total, priority }`. Bytes, strings and JSON values come out the other end as what was sent, and a message is never delivered in part.
- Every eighth drain slot goes to the lowest non-empty tier, so a flood of high-priority sends cannot starve it.
- **Both ends must run the mux.** What goes on the wire is its own binary frames, not your messages.
- The parts are exported too: `PriorityScheduler`, `Reassembler`, `splitIntoChunks`, `encodeChunkFrame` / `decodeChunkFrame` and `encodeEnvelope` / `decodeEnvelope`.
- It borrows the idea of favouring short messages from Homa. It does not implement Homa's wire protocol or congestion control.

`browsermesh-transport`'s adapters have the shape the mux expects. A WebRTC link does not need it: that transport already has a separate [bulk lane](apps.md#sending-to-peers-wire-format-the-bulk-lane-and-broadcast).

Full reference: [packages/browsermesh-priority-mux](../../packages/browsermesh-priority-mux/README.md). Every export, by name: [`docs/api/priority-mux.md`](../api/priority-mux.md).

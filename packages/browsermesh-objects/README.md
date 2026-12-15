# browsermesh-objects

[![npm version](https://img.shields.io/npm/v/%40johnhenry%2Fbrowsermesh-objects.svg)](https://www.npmjs.com/package/@johnhenry/browsermesh-objects)
[![license](https://img.shields.io/npm/l/%40johnhenry%2Fbrowsermesh-objects.svg)](https://github.com/johnhenry/browsermesh/blob/main/packages/browsermesh-objects/LICENSE)

[wsh](https://github.com/johnhenry/wsh)'s remote-object layer (`@johnhenry/wsh/objects`: values, events,
handles, one-way callbacks) over a browsermesh protocol channel. A pod exposes named roots; another pod reaches
them by path (`await remote.app.counter.value`), under two authorisations: wsh's allow-lists (what the host
offers, by path) and the host's `PeerRegistry` grants for the channel's verified peer (what this peer may do,
per root and per action).

Peer dependencies: `@johnhenry/wsh` `>=0.49.0` (the floor and the reason for it are in the
[version table](https://github.com/johnhenry/browsermesh/blob/main/docs/wsh-and-browsermesh.md#versions)) and
`@johnhenry/browsermesh-apps` `>=0.21.0` (the protocol channel and `createRootAuthorizer`).
Nothing is served unless `exposeObjectsOnMesh` is called, and nothing is allowed without a grant.

## Install

```bash
npm install @johnhenry/browsermesh-objects @johnhenry/browsermesh-apps @johnhenry/wsh
```

Needs Node 26 or later. `@johnhenry/wsh` and `@johnhenry/browsermesh-apps` are peer dependencies. The quick start also uses `@johnhenry/browsermesh-primitives` and `@johnhenry/browsermesh-core` (the node and its registry); install them alongside.

## Quick start

Two nodes in one process on a bus that stands in for a real transport (the longer version, with events, revocation and a stranger refused, is [`examples/19-wsh-objects-over-protocol-channel.mjs`](https://github.com/johnhenry/browsermesh/blob/main/examples/19-wsh-objects-over-protocol-channel.mjs)). The host offers one root, and the client reads and calls it only because the host's registry granted it.

```js
// runnable
import { PodIdentity } from '@johnhenry/browsermesh-primitives'
import { MeshPeerManager, TrustGraph, MeshACL } from '@johnhenry/browsermesh-core'
import { attachService, createMeshProtocolService, PeerRegistry, protocolScope } from '@johnhenry/browsermesh-apps'
import { exposeObjectsOnMesh, openObjectsOnMesh } from '@johnhenry/browsermesh-objects'

// Two in-process nodes on a bus that carries JSON text, standing in for a real transport.
const nodes = new Map()
async function createNode() {
  const { podId } = await PodIdentity.generate()
  const listeners = new Set()
  const node = {
    podId, listeners,
    onIncomingData: (cb) => { listeners.add(cb); return () => listeners.delete(cb) },
    sendTo: async (to, data) => {
      const text = JSON.stringify(data)
      queueMicrotask(() => { for (const cb of nodes.get(to).listeners) cb(podId, text) })
    },
    registry: new PeerRegistry({ localPodId: podId, peerManager: new MeshPeerManager({}), trustGraph: new TrustGraph(), acl: new MeshACL({ owner: podId }) }),
  }
  nodes.set(podId, node)
  return node
}
const [host, client] = [await createNode(), await createNode()]
const hostService = attachService(host, undefined, createMeshProtocolService())
const clientService = attachService(client, undefined, createMeshProtocolService())

// The host offers one root, `app`. Two authorisations apply to every operation: this allow-list (what the host
// offers, by path), then the registry grant of the channel's verified peer.
const app = { title: 'inbox', counter: { value: 3, inc(n = 1) { app.counter.value += n; return app.counter.value } } }
const objects = exposeObjectsOnMesh(hostService, {
  roots: { app },
  allow: { get: ['app.title', 'app.counter.**'], call: ['app.counter.inc'] },
})
host.registry.grantCapabilities(client.podId, [protocolScope('objects'), 'objects:app:get', 'objects:app:call'])

const { roots, close } = await openObjectsOnMesh(clientService, host.podId)
console.log(await roots.app.title)                  // inbox
console.log(await roots.app.counter.inc(4))         // 7
close()
objects.stop()
```

## Exposing a real node's objects

The same calls on nodes you already have (`node`, `service`), with an event source and a revocation watcher:

```js
import { attachService, createMeshProtocolService, protocolScope } from '@johnhenry/browsermesh-apps'
import { exposeObjectsOnMesh, openObjectsOnMesh } from '@johnhenry/browsermesh-objects'
import { on, set } from '@johnhenry/wsh/objects'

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

## API

Every export, with its kind, signature and source file, is listed in the [generated API index](https://github.com/johnhenry/browsermesh/blob/main/docs/api/objects.md).

- `exposeObjectsOnMesh(target, opts)` returns `{ protocol, authorizer, stop(), sessions(), stats() }`.
  `target` is a mesh service (`attachService(node, undefined, createMeshProtocolService())`, or its `.api`) or a
  channel factory `(accept) => stop` for any other protocol host (then `authorizer` is required).
  Options: `roots`, `allow`, `handles`, `eventFields`, `limits` (wsh's, unchanged), `protocol` (default
  `'objects'`: also the prefix of the scopes), `authorizer` (a `createRootAuthorizer`; default: the service's own,
  backed by its registry), `watch` (`registry.onAccessChange.bind(registry)`), `versions`, `maxPendingSends`.
- `openObjectsOnMesh(channel | service, peer, opts)` returns `{ roots, channel, peer, close() }`. With a service
  the channel is opened here (`protocol`, `timeoutMs`); a peer that does not serve it gives an
  `ObjectsOnMeshError` (`reason: 'not-served'`, or `'unsupported'` for a version it cannot speak).
- The helpers that work on references (`get`, `set`, `call`, `on`, `off`, `snapshot`, `describe`, `use`, `release`)
  are wsh's, from `@johnhenry/wsh/objects`.
- `actionFor(op)`, `OBJECT_ACTIONS`, `whoFor(podId)`, `duplexOverChannel(channel)` are exported for hosts that
  build their own plumbing.

## Which grant each operation needs

| Operation | Action | Scope |
| --- | --- | --- |
| read a value, `describe`, `snapshot` | `get` | `objects:ROOT:get` |
| `call`, `construct`, a call that passes callbacks (they are arguments of the call) | `call` | `objects:ROOT:call` |
| `set` | `set` | `objects:ROOT:set` |
| subscribe to an event source | `on` | `objects:ROOT:on` |
| an operation through a handle, including a subscription to an event source reached through one (wsh 0.51) | the action of the operation, on the path that produced the handle | as above |
| `rootDescription` (typed remotes, wsh 0.51) | any action on the root; what is described is narrowed to the actions held | none of the root's actions: refused |
| anything this table does not name | refused | |

Opening the protocol needs `protocol:objects:open`. The scopes use the registry's wildcards (`objects:*:get`,
`objects:app:*`) and expiry. A peer is told of the roots it can use on some action, no others. `on` is not `get`:
a peer granted only `objects:app:get` is refused a subscription.

## Identity

The caller is the channel's verified peer: a pod id, the key the session is bound to, never a field of a message.
It is handed to the layer in `who.podId`; `who.username` and `who.fingerprint` stay `null` (a pod id is not a wsh
key fingerprint, and the layer is never told it is). All decisions are made from `who.podId` (see `src/who.mjs`).

## Revocation and bounds

- A request is judged when it arrives: revoking or expiring a grant refuses the very next one.
- What a peer holds open is judged again: an event subscription needs `on` and a callback needs `call`, at every
  delivery; a peer that has lost one has the session closed and the listener taken out of the host's source. With
  `watch` this happens when the registry announces the change; without it, at the next delivery.
- Losing `protocol:objects:open` closes the channel through the protocol host.
- Events and callbacks leave through the mesh channel's credit. A reader that stops reading makes wsh's bounded
  queue (`maxQueuedEvents`) fill and then drop events, counted: the next event delivered says how many were lost
  before it (`info.dropped`). Responses are bounded too: a peer that keeps asking and never reads is cut off once
  `maxPendingSends` (default 256) writes wait for credit (`stats().closedSlow`).
- A result larger than the channel's `maxMessageBytes` (or wsh's `maxValueBytes`) is refused by name, not sent.
- Handles: wsh's table (`maxHandles`, default 64) is per channel, refused when full, released on
  `release(handle)` and when the session ends.

## Older peers and versions

Nothing new is put on the wire: the layer's messages travel as raw messages of the protocol `objects` (the name
is `protocol`). A peer that has not got the protocol, or has no protocol support at all, answers the open with
-32601; nothing else is sent to it. The layer's own feature list (`events`, `callbacks`, `handles`) is how a client
knows what a host supports, as in wsh.

## Not a sandbox

An allow-list of paths means what it says only because nothing but cloneable values cross. A `call` runs the host
application's function with the caller's arguments, with the application's authority. List the functions you would
hand to that peer; see wsh's README ("Threat model of `values` mode").

## TypeScript

This package ships no type declarations. The helpers that work on references (`get`, `set`, `call`, `on`, ...) come from `@johnhenry/wsh/objects`.

## License

MIT

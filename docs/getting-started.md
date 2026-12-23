# Getting started

This page takes you from an install to two pods talking, then through the three ideas the rest of the repository builds
on: identity, grants and links. Every code block marked `// runnable` is run as written against this workspace.
Terms are defined in [`concepts.md`](concepts.md).

You need Node 26 or later. In a browser the same code runs without the Node-only parts (the in-process bus below is
replaced by `BroadcastChannel` or a relay).

```bash
npm install @johnhenry/browsermesh-pod @johnhenry/browsermesh-primitives
```

## 1. Two pods talking

A pod is one execution context with an identity: a tab, a worker, a Node process. `boot()` makes its key, finds its
neighbours and gives it a pod id. Here two pods share an in-process bus, so no network is involved, and the discovery
handshake that runs is the real one.

```js
// runnable
import { Pod, EventEmitterTransport } from '@johnhenry/browsermesh-pod'

const bus = EventEmitterTransport.createBus()
const alice = new Pod()
const bob = new Pod()
await alice.boot({ transport: new EventEmitterTransport(bus), discoveryTimeout: 200 })
await bob.boot({ transport: new EventEmitterTransport(bus), discoveryTimeout: 200 })

console.log(alice.peers.has(bob.podId)) // true

bob.on('message', (msg) => {
  console.log(msg.from === alice.podId, msg.payload) // true { text: 'hello from alice' }
  alice.shutdown()
  bob.shutdown()
})
alice.send(bob.podId, { text: 'hello from alice' })
```

To reach pods in other tabs, give `boot()` a `BroadcastChannelTransport`; to reach other machines, a `WebSocketTransport`
pointed at a relay (see [`browsermesh-pod`](../packages/browsermesh-pod/README.md)). To link nodes over WebRTC, or over
a sealed wsh session, use [`browsermesh-transport`](../packages/browsermesh-transport/README.md). The
[transport table](../README.md#transports) says what each link protects.

## 2. Identity: a key, and a name made from it

A pod id is the SHA-256 of the pod's Ed25519 public key, written in base64url. Nobody assigns it, and anyone can check
that a key matches it. Signatures prove who sent a message, and `verify` takes the public key, the signature and then the
data, like `crypto.subtle.verify`.

```js
// runnable
import { PodIdentity, derivePodId } from '@johnhenry/browsermesh-primitives'

const alice = await PodIdentity.generate()
const data = new TextEncoder().encode('hello mesh')
const signature = await alice.sign(data)

console.log(await PodIdentity.verify(alice.keyPair.publicKey, signature, data)) // true
const forged = new TextEncoder().encode('hello MESH')
console.log(await PodIdentity.verify(alice.keyPair.publicKey, signature, forged)) // false
console.log((await derivePodId(alice.keyPair.publicKey)) === alice.podId) // true
```

[Example 01](../examples/01-identity-and-signed-messages.mjs) adds the binary wire format.

## 3. Grants: nothing is allowed until someone says so

A pod holds a registry of what each peer may do, as scopes of the form `<namespace>:<resource>:<action>`
(`objects:window:get`, `egress:tcp:example.com:443:connect`). A peer has no scope until the holder of the resource grants
one, and a check compares segment by segment, with `*` matching a whole segment. Below the mesh, the kernel applies the
same default-deny rule to code running inside a pod: a tenant has only the capabilities it was created with.

```js
// runnable
import { Kernel, KERNEL_CAP, requireCap, CapabilityDeniedError } from '@johnhenry/browsermesh-kernel'

const kernel = new Kernel()
const trusted = kernel.createTenant({ capabilities: [KERNEL_CAP.CLOCK] })
const restricted = kernel.createTenant({ capabilities: [] })

requireCap(trusted.caps, KERNEL_CAP.CLOCK) // passes
try {
  requireCap(restricted.caps, KERNEL_CAP.CLOCK)
} catch (err) {
  console.log(err instanceof CapabilityDeniedError) // true
}
kernel.close()
```

For peer scopes (`PeerRegistry.grantCapabilities`, `checkAccess`) see
[`browsermesh-apps`](../packages/browsermesh-apps/README.md) and, for how they relate to wsh's key capabilities,
[`capability-notation.md`](capability-notation.md).

## 4. A whole node

The packages above are layers. `createMeshNode()` in [`browsermesh-apps`](../packages/browsermesh-apps/README.md) wires
identity, discovery, a registry, WebRTC and the application services into one node, given a signalling transport.
Node has no WebRTC of its own: see [In Node: install a WebRTC implementation](guide/apps.md#in-node-install-a-webrtc-implementation).
[Example 28](../examples/TOUR.md) is a tour that uses most of the newer packages in one program.

## Where to go next

| You want | Read |
| --- | --- |
| The terms | [`concepts.md`](concepts.md) |
| Which package for which job | [the README's table](../README.md#which-package-do-i-need) |
| Runnable demonstrations, in order of dependency | [`examples/README.md`](../examples/README.md) |
| What is protected and what is not | [`security.md`](security.md) |
| Running pods outside a browser | [`hosted-pods.md`](hosted-pods.md) |
| Using wsh and browsermesh together | [`wsh-and-browsermesh.md`](wsh-and-browsermesh.md) |

# Pod & embed

A **pod** is any execution context that can run code, receive messages, and be discovered and addressed: a window, an iframe, a worker, a service worker, a Node process, a V8 isolate. `@johnhenry/browsermesh-pod` is the base class. `@johnhenry/browsermesh-embed` is a small widget built on it.

## Pod

```sh
npm install @johnhenry/browsermesh-pod @johnhenry/browsermesh-primitives
```

`browsermesh-primitives` is a **peer dependency** (`>=0.2.0 <1.0.0`); it provides the Ed25519 identity. The package ships TypeScript declarations and needs Node 26 or later. Its root entry imports no Node built-ins and runs in a browser, in Node and in workerd.

```js
import { Pod } from '@johnhenry/browsermesh-pod'

const pod = new Pod()
await pod.boot()

pod.podId   // base64url SHA-256 of the Ed25519 public key
pod.kind    // 'window', 'worker', 'iframe', 'server', ...
pod.role    // 'autonomous', 'peer', or 'child'
pod.peers.size

pod.on('message', (msg) => console.log(msg.from, msg.payload, msg.authenticated))

await pod.send(otherPodId, { text: 'hello' })
await pod.broadcast({ text: 'hello everyone' })

await pod.shutdown()
```

`send()` and `broadcast()` return a promise, because signing is asynchronous. Await it before relying on the message having reached the transport. Payloads must be JSON-compatible.

### Boot

`pod.boot()` runs six phases: generate an identity, attach listeners, detect a parent or opener, hand-shake with it (`POD_HELLO` / `POD_HELLO_ACK`), discover peers, settle the role. State moves `idle`, `booting`, `ready`, `shutdown`.

```js
await pod.boot({
  identity,           // reuse a PodIdentity instead of generating one
  transport,          // a transport adapter (default: BroadcastChannel)
  discoveryChannel,   // BroadcastChannel name (default 'pod-discovery')
  handshakeTimeout,   // ms to wait for a parent's ack (default 1000)
  discoveryTimeout,   // ms to wait for peers (default 2000)
  sign,               // sign outgoing messages with the pod key (default true)
  allowUnsigned,      // accept unsigned messages (default depends on the transport, below)
  trust,              // 'same-origin' | 'untrusted': overrides the transport's own
  window,             // which windows may post to this pod (default: none, below)
  globalThis,         // override globalThis, for tests
})
```

`createClient({ discoveryTimeout: 500 })` and `createServer({ discoveryTimeout: 5000 })` are two ready-made shapes. `installPodRuntime()` (alias `createRuntime()`) creates and boots a pod in one call.

### Who sent a message

A receiver never takes the sender from a field the sender or a relay wrote.

- **Signed** (the default): a message carries the sender's public key, a session id, a counter and a signature. The receiver checks that `from` is the pod id of that key, that the signature verifies, and that it has not accepted this counter before. The delivered message has `authenticated: true`. A relay that rewrites or re-addresses it invalidates it.
- **Unsigned** (older peers): delivered with `authenticated: false`, and only where `allowUnsigned` allows. By default that is a same-origin transport (`BroadcastChannelTransport`, `EventEmitterTransport`, `NullTransport`) and the window. It is **refused** from `WebSocketTransport` and from a custom adapter that does not declare `trust`. An unsigned RPC request is never accepted.
- **Refused messages** are counted by reason in `pod.dropped` (`unsigned`, `unsigned-rpc`, `malformed`, `sender-mismatch`, `bad-signature`, `replay`, and `window-source` for a window message from a source `window` did not allow) and announced as a `message:dropped` event.

Discovery is signed the same way: a pod enters `pod.peers` only when the key that signed its hello is the pod id it names.

What this gives and does not give:

- Integrity and origin, which a forwarding peer cannot forge. **No confidentiality**: whoever forwards a message can read it. For a sealed link use a [wsh peer link](services.md#transport).
- On a `BroadcastChannel` the trust is the origin. Any script of the origin can post under any pod id; signatures do not separate scripts that share an origin.
- Replay protection is a window of recent counters held in memory. A copy sent to a receiver that restarted is not recognised.
- Two pods across a relay need a current, signing version on both sides, or `allowUnsigned: true` on the newer one, in which case the sender is only a claim.

### Who may post to the window

By default a pod listens to **no** window. A page that expects `postMessage` from a parent, an opener or an iframe says which:

```js
await pod.boot({
  window: {
    parent: true,                       // the embedding parent, or the opener
    sources: [iframe.contentWindow],    // exact Window objects
    origins: ['https://app.example'],   // exact origins
  },
})
```

A message must match every constraint given. The option decides who is heard at all; it never makes an unsigned message trusted. A child without `window: { parent: true }` never becomes `role: 'child'`. Before this option any window could post to a pod and be heard.

### Discovery over `BroadcastChannel` is same-origin only

The default transport reaches peers in the same origin and nowhere else. That is a security boundary, not something to work around with a wider channel name. To reach further, give `boot()` another transport.

### Other transports

- **`WebSocketTransport`** speaks the relay and signalling protocol of [browsermesh-servers](https://github.com/johnhenry/browsermesh-servers), so a pod can run anywhere a WebSocket client exists. It is point to point: a broadcast is fanned out to the pods whose signed hello verified. Its `trust` is `'untrusted'`. Give it an `identity` and it answers an authenticated server's challenge; `authentication: 'required'` refuses to fall back to an open server. Other pods can send to it as soon as it has registered: what arrives before the first `onMessage()` handler is kept for that handler, up to 128 messages and 256 KiB (32 messages and 64 KiB from one source) and for 30 s, so a pod or node that takes the transport over a little later misses nothing.
- **`EventEmitterTransport`** with **`NullDiscovery`** runs pods in one Node process with no network. The [tutorial](tutorial.md) uses it.
- **`WshPodTransport`**, in [`browsermesh-transport/wsh`](services.md#transport), is the sealed, key-authenticated adapter.

A custom adapter implements `send`, `onMessage` and `close`, and should declare `trust`.

### Hosted pods: the pod host protocol

A hosted pod runs on a machine someone else operates. The package carries the plain-data half of the control surface, with no dependencies, so a Worker or a host agent can import it without the application layer: eight verbs (`spawn`, `status`, `send`, `exec`, `snapshot`, `restore`, `drain`, `list`), a podspec validator, and the driver interface.

Which lane supports which verb is static (`POD_LANE_VERBS`, `laneSupports(lane, verb)`): an `isolate` has no `exec`, `snapshot` or `restore` and answers `ELANE`; `microvm` and `node` have all eight; `browser` has `exec` (it evaluates script in the page, not a shell) and no snapshots.

Drivers in the package: `InMemoryPodHostDriver` (a reference and test driver), `createHibernatingDriver()` (pods that sleep and wake on a message), `createRuntimeLaneDriver({ runtime, modules })`, and browser lane drivers. `@johnhenry/browsermesh-pod/node-runtimes` is a **Node-only** subpath (it imports `node:worker_threads`, `node:child_process` and others) with `createIsolatedVmRuntime()`, which needs the optional `isolated-vm` package.

Since 0.3.0 a hosted pod has an owner, and a verb from another pod is refused. The service that serves these verbs to the mesh is in [`browsermesh-apps`](apps.md#hosted-pods); the command line for them is [meshctl](meshctl.md).

### Subclassing

Three hooks extend a pod without re-implementing boot: `_onInstallListeners(g)` (phase 1), `_onReady()` (boot complete), `_onMessage(msg)` (a targeted incoming message). `InjectedPod`, exported from this package, is the reference subclass: built for a browser extension or a bookmarklet, it adds page text extraction and a visual overlay.

Full reference, including the hosted-pod drivers and the provenance of the package: [packages/browsermesh-pod](../../packages/browsermesh-pod/README.md). The design and state of hosted pods are in [`hosted-pods.md`](../hosted-pods.md). Every export, by name: [`docs/api/pod.md`](../api/pod.md).

## Embed

```sh
npm install @johnhenry/browsermesh-embed @johnhenry/browsermesh-pod
```

`embed` declares `pod` as a peer dependency (`>=0.0.0 <1.0.0`) and needs Node 26 or later to install; it is meant for a browser.

`EmbeddedPod` extends `Pod` with a small chat widget and a lazily attached **agent slot**. The widget is built in a shadow root inside the container element. The package depends on no particular agent: an agent is any object with `sendMessage(text, opts)`, `getEventLog().query({ type })` and `run()`.

```html
<div id="my-agent"></div>
```

```js
import { EmbeddedPod } from '@johnhenry/browsermesh-embed'

const pod = new EmbeddedPod({
  containerId: 'my-agent',
  agent: myAgent,
  theme: { accent: '#7c3aed' },   // --bm-accent, --bm-bg, --bm-fg
})

pod.on('response', (msg) => console.log(msg))

const { content, toolCalls } = await pod.sendMessage('Summarize this page')
```

- If the container exists when the pod is constructed, the widget mounts by itself. Otherwise call `pod.mount()` once it does.
- With no `containerId` the widget renders into `#browsermesh`.
- `sendMessage()` throws if no agent is attached. Pass `agent`, or call `pod.setAgent(agent)`.
- `BrowsermeshEmbed` is exported as an alias of `EmbeddedPod`. The alias under the package's earlier name was removed in 0.2.0. See [Upgrading](upgrading.md).

Full reference: [packages/browsermesh-embed](../../packages/browsermesh-embed/README.md). Every export, by name: [`docs/api/embed.md`](../api/embed.md).

# HTTP ingress

`@johnhenry/browsermesh-ingress` lets an ordinary HTTP client reach a pod. An ingress process listens for HTTP, maps each request to one pod, and carries it over the mesh as protocol `http` on a [protocol channel](apps.md#channels-what-other-protocols-ride-on). The pod, which may be a browser tab, answers with a `Response`.

```sh
npm install @johnhenry/browsermesh-ingress @johnhenry/browsermesh-apps
```

Needs Node 26 or later to install. `apps` (`>=0.21.0`) is a peer dependency. The package also installs a `browsermesh-ingress` command.

| Entry | Contents | Runs in |
| --- | --- | --- |
| `@johnhenry/browsermesh-ingress` | `createMeshIngress`, `serveHttpOnMesh`, `fromSiteHandler`, `declineRequest`, `requireLinkKey`, the name table | anywhere with `Request` and `Response`: a browser, Node, a Worker |
| `@johnhenry/browsermesh-ingress/node` | `listenNode` (imports `node:http`, `node:net`) | Node |

It is a request forwarder. It is not a CDN (nothing is cached), not a file server (it holds no content), and not an egress proxy (it never fetches a URL).

## The two ends

**The ingress** (the machine with the public address):

```js
import { attachService, createMeshProtocolService } from '@johnhenry/browsermesh-apps'
import { createMeshIngress } from '@johnhenry/browsermesh-ingress'
import { listenNode } from '@johnhenry/browsermesh-ingress/node'

const service = attachService(node, undefined, createMeshProtocolService())
const ingress = createMeshIngress({
  service,                                  // or `node`, to have one attached
  resolve: (request) =>
    new URL(request.url).host === 'app.example.test' ? { peer: appPodId } : null,
  methods: ['GET', 'HEAD', 'POST'],         // every method by default; a list narrows it
  onAudit: (record) => console.log(record), // { peer, host, method, status, reason?, requestBytes, responseBytes, durationMs }
})
const { port, close } = await listenNode(ingress, { port: 8080, host: '127.0.0.1', trustProxy: false })

// In a Worker or Deno there is no listener to start:
//   export default { fetch: (request) => ingress.handle(request, { clientAddress }) }
```

`createMeshIngress()` returns `{ handle(request, { clientAddress }), expect(podId), readiness(), whenReady(), stats(), close() }`.

**The pod** (the provider):

```js
import { serveHttpOnMesh } from '@johnhenry/browsermesh-ingress'

const served = serveHttpOnMesh(service, async (request, { peer, signal, client }) => new Response('hello'), {
  allowFrom: [ingressPodId],           // required: nothing is served to a pod that is not named
  methods: ['GET', 'HEAD', 'POST'],    // optional: every method by default
  maxBodyBytes: 8 * 1024 * 1024,       // optional: 32 MiB by default
})
node.registry.grantCapabilities(ingressPodId, ['protocol:http:open'])   // the registry grant is required too

// later: await served.stop()
```

The handler is a function or `{ fetch }`. `peer` is the ingress's pod id, taken from the channel and never from a header. `signal` aborts when the client goes away or the deadline passes. `fromSiteHandler()` adapts an `apps` site handler.

A pod is served to an ingress only when **both** are true: the ingress is in `allowFrom`, and the pod's registry grants it `protocol:http:open`. Both default to nobody.

## The security model

**An ingress operator serves content they do not control**, to clients who are anyone. The ingress translates and limits:

- An answer is accepted only from the pod the mapping names. A channel bound to another pod is a 502 `provider-pin-mismatch`; a pod with no direct link is a 502 `provider-unreachable`.
- Everything a provider sends is filtered: no `Set-Cookie`, no redirect off the origin, no header outside an allow-list, and a forced `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'; sandbox`, `X-Content-Type-Options: nosniff` and `Cache-Control: no-store`.
- Every dimension is bounded (see the defaults).

**The operator is in the path.** TLS ends in front of the listener, so whoever runs the ingress can read every request and response, change either, answer instead of the pod, or send a request to another pod. There is no end-to-end confidentiality between the HTTP client and the pod against the ingress operator, and no setting adds it. Use an ingress you run, or one whose operator you would trust as a reverse proxy. A pod can sign its responses (`sign` on the provider, `verifyResponse` on the ingress) and an application can encrypt its own payloads; neither hides the metadata.

**One origin per pod is your job.** Two pods behind one hostname share cookies, storage and script reach in a browser. Give each pod its own hostname. The command refuses two different pods under one hostname.

## Traps

- **Every method and request bodies are on by default** (breaking in 0.8). A public address exposes whatever the pod's handler accepts for `POST`, `PUT`, `DELETE` and the rest. For read-only serving, set `methods: ['GET', 'HEAD']` or `--allow-methods GET,HEAD`. `CONNECT`, `TRACE` and `TRACK` are never carried.
- **The pod does not see the request "as if served directly".** It gets the method, the target, the body, an allow-list of headers and the ingress's pod id. It does not get the visitor's `Host`, `Cookie` or `Authorization` unless the operator names them in `forwardHeaders`, nor the visitor's address unless `forwardClientAddress` is set.
- **Cross-site writes.** `Origin`, `Referer` and the `Sec-Fetch-*` headers are forwarded by default so a pod can refuse a write from another site's page. A client that is not a browser can set them to anything.
- **No TLS.** The listener speaks plain HTTP and binds `127.0.0.1`. Put TLS in front. The command refuses a non-loopback `--listen` unless you pass `--public` together with `--tls-terminated-in-front`.
- **Direct links only.** Routed (multi-hop) delivery does not carry `http`.
- **WebSocket upgrades are not bridged**: 426.
- **Pod ids on the command line**: write `--map=HOST=PODID`, with the `=`. A pod id is base64url and can begin with `-`.
- **Stopping a provider**: `await served.stop()` before closing the node, or the notice that tells the ingress its requests are over can be lost with the link. `stop({ graceMs })` lets requests in flight finish first.
- Every failure the ingress itself produces carries an `x-browsermesh-ingress-reason` header (`no-mapping`, `forbidden`, `provider-timeout`, `body-too-large` and so on), which tells an ingress failure from a pod's own response.

## Defaults

| Rule | Default |
| --- | --- |
| Listener bind | `127.0.0.1` |
| Request body | streamed; 32 MiB at the ingress (`--max-body`) and 32 MiB at the pod (`maxBodyBytes`); over it is a 413 |
| Response | 8 MiB (`maxResponseBytes`) |
| Whole request | 30 s (`timeoutMs`); with a body, 5 min (`uploadTimeoutMs`); then 504 |
| In flight | 64 total, 8 per client, 16 per provider |
| Rate | 120 per minute per client, 600 per provider |
| Uploads in flight | 4 per pod link; the next waits in a queue of 8 for up to 2 s, then 503 |
| Link wait | 5 s for a pod the ingress was told to expect; any other pod fails at once |
| Headers and target | 64 headers, 16 KiB, 2048 characters |
| Redirects | never followed; a `Location` off the origin is a 502 |
| Audit record | pod, host, method, status, reason, bytes, duration; never paths, queries or bodies |

## Readiness and names

`ingress.expect(podId)` tells the ingress to dial a pod at start and keep it dialled; a request that arrives before the link is up waits for it (up to the link wait). `ingress.readiness()` returns `{ ready, peers: { up, total } }`, and `listenNode(ingress, { readyPath: '/_ready' })` answers that path with 200 or 503. Off unless asked for.

An operator can also let pods claim their own names under a zone, instead of mapping hostnames by hand (off by default): `createNameTable({ zone, allow: registryAllow(node.registry) })` and `serveIngressNames(service, names)` on the ingress, `openNameClient(service, ingressPodId)` then `client.claim('app')` on the pod. A pod needs `protocol:ingress-names:open` and `ingress:name:<label>:claim`. A name is held while the claiming channel is up and for 30 s after it drops.

## The command

```sh
browsermesh-ingress --listen 127.0.0.1:8080 --signaling wss://signal.example \
  --map=app.example.test=<podId>
```

It joins the mesh as a pod, prints its pod id (the id a provider names in `allowFrom` and grants `protocol:http:open`), and serves. It needs the optional `node-datachannel` package to reach any pod.

| Option | Meaning |
| --- | --- |
| `--listen HOST:PORT` | where to listen (default `127.0.0.1:8080`) |
| `--signaling URL` | the signalling server the node joins (`wss://`, or `ws://` to loopback) |
| `--map HOST[/PREFIX]=PODID[#SERVICE]` | serve this pod for this host (repeatable); `#SERVICE` names one of several services on the pod |
| `--allow-methods LIST` | `*` (default) or a comma-separated list |
| `--max-body SIZE` | request body cap (default `32m`; `unlimited` lifts it) |
| `--max-uploads N`, `--upload-queue DURATION`, `--upload-queue-max N` | uploads in flight per pod (4), and the wait for a slot (2 s, 8) |
| `--timeout DURATION`, `--upload-timeout DURATION` | whole-request deadlines (30 s, 5 min) |
| `--link-wait DURATION` | wait for a mapped pod's link (5 s; `0` turns it and the dialling at start off) |
| `--ready-path PATH` | answer `GET PATH` with 200 once every mapped pod is linked |
| `--auth bearer:FILE` | require `Authorization: Bearer <token in FILE>` on every request |
| `--identity FILE` | the ingress's identity file, created on first run with mode 0600 |
| `--config FILE` | the same options as JSON; flags win |
| `--names-zone ZONE`, `--names-allow PODID=LABELS` | let named pods claim names under a zone; also `--names-deny`, `--names-max`, `--names-max-per-pod`, `--names-hold` |
| `--public`, `--tls-terminated-in-front` | both are needed for a listen address that is not loopback |
| `--allow-shared-origin` | allow different pods under path mappings of one hostname (not recommended) |

Exit status: 0 after `--help`, 2 on bad input, 1 if the node cannot start.

## Not built

WebSocket upgrades, routed delivery, TLS passthrough (which would let the pod terminate TLS so the operator relays bytes it cannot read), HTTP/2 and HTTP/3 listeners, request trailers, a bytes-per-second bound, caching and compression.

Full reference, including signed requests and responses, several services on one pod, and the table of every failure: [packages/browsermesh-ingress](../../packages/browsermesh-ingress/README.md). Design: [`docs/design/http-ingress.md`](../design/http-ingress.md). Every export, by name: [`docs/api/ingress.md`](../api/ingress.md).

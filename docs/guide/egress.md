# Network egress

`@johnhenry/browsermesh-egress` is the reverse of [ingress](ingress.md). A pod that has sockets (a **provider**, usually a Node process) opens connections on behalf of a peer that has none (a **consumer**, usually a browser tab), to the destinations the provider's operator granted and no others. It runs as protocol `egress` on a [protocol channel](apps.md#channels-what-other-protocols-ride-on).

```sh
npm install @johnhenry/browsermesh-egress @johnhenry/browsermesh-apps @johnhenry/browsermesh-netway
```

Needs Node 26 or later to install. `apps` (`>=0.21.0`) and `netway` (`>=0.3.0`) are peers; `@johnhenry/wsh` (`>=0.69.0`) is an optional peer that only the Node provider needs. The package also installs a `browsermesh-egress` command.

| Entry | Contents | Runs in |
| --- | --- | --- |
| `@johnhenry/browsermesh-egress` | `createMeshEgress` (provider), `connectEgress` (consumer), `wispWebSocketClass`, `EgressError` | browser, Node |
| `@johnhenry/browsermesh-egress/browser` | `createEgressNode`: identity, signalling and a lean node for a page that only consumes | browser |
| `@johnhenry/browsermesh-egress/node` | `nodeDialer` (imports `node:net`, `node:tls`, `node:http` and others; needs `@johnhenry/wsh`) | Node |

It is not an open proxy, a VPN or a SOCKS server. Nothing is lent until an operator creates and starts a provider, and then only to peers that hold a grant for the destination they ask for.

## Before you run a provider

- **Your address is what destinations see.** Complaints, blocks and legal notices about what a consumer did go to whoever runs the provider.
- **A grant is trust in a pod key, not in a person.** Grant narrowly, for a short time, to a named peer.
- **For TCP and UDP the provider carries bytes and does not read them.** For TLS it sees the destination, sizes and timing. For a protocol with no TLS it carries everything in the clear.
- **The fetch form is a different promise: the provider is the HTTP client.** It terminates TLS, so it sees the URL, the headers (an `Authorization` header included), the request body and the response in plaintext, and could alter the response. Give a fetch grant only to a peer you would trust with that.
- **A granted destination that is itself a proxy or a relay** passes the consumer on to whatever it forwards.
- Stopping the provider drops every connection. There is no resume.

## Provider

```js
import { attachService, createMeshProtocolService } from '@johnhenry/browsermesh-apps'
import { createMeshEgress } from '@johnhenry/browsermesh-egress'
import { nodeDialer } from '@johnhenry/browsermesh-egress/node'

const service = attachService(node, undefined, createMeshProtocolService())
const egress = createMeshEgress({
  service,
  registry: node.registry,                // the grants are the registry's
  ...nodeDialer({ allowPrivate: [] }),    // { dial, dialUdp, resolve, exchange }
  sets: { 'package-hosts': ['registry.npmjs.org:443', '*.alpinelinux.org:80,443'] },
  unattended: true,                       // or an `indicator`: start() needs one of the two
  onAudit: (record) => console.log(record),
})
egress.start()                            // off until this

node.registry.grantCapabilities(consumerPodId, [
  'protocol:egress:open',                          // may open the channel at all
  'egress:tcp:registry.npmjs.org:443:connect',     // one host, one port
  'egress:set:package-hosts:connect',              // anything the operator's set lists
  'egress:dns:registry.npmjs.org:resolve',         // a lookup is its own grant
  'egress:http:registry.npmjs.org:443:fetch',      // the fetch form: the provider sees the request
  'egress:udp:time.example.org:123:send',          // UDP datagrams to one host and port
])
```

`start()` throws unless you passed an `indicator` (something that shows a person the provider is on) or `unattended: true`. The provider returns `{ start(), stop(), recheck(peer?), stats(), connections, started }`.

## Consumer

```js
import { connectEgress } from '@johnhenry/browsermesh-egress'

const link = await connectEgress(consumerService, providerPodId)   // pinned to that pod

const socket = await link.connect('registry.npmjs.org', 443)       // a netway StreamSocket
await socket.write(bytes)
const chunk = await socket.read()                                  // null at the end
await socket.end()                                                 // half-close

const addresses = await link.lookup('registry.npmjs.org')
const res = await link.fetch('https://registry.npmjs.org/left-pad') // a Response; the provider sees it
const flow = await link.udp('time.example.org', 123)
await flow.send(datagram)
const reply = await flow.read()

// or route a netway VirtualNetwork through it
net.addBackend('tcp', link.asBackend())
await net.connect('tcp://registry.npmjs.org:443')
```

A page that only consumes does not need the application layer's full node:

```js
import { createEgressNode } from '@johnhenry/browsermesh-egress/browser'

const egress = await createEgressNode({ signaling: 'wss://signal.example/signaling' })
console.log(egress.podId)                          // what the provider's operator grants
const link = await egress.connect(providerPodId)
const res = await link.fetch('https://registry.example/v2/')
await egress.close()
```

That entry bundles to about 270 kB, against about 1.4 MB for a node built from the `apps` root. Pass `identity` to keep one pod id across reloads; otherwise the id changes on every load and so do the grants it needs. `connect()` rejects with an `EgressError` whose code says what to tell the person (`provider-not-found`, `provider-not-authorized`, `provider-timeout` and so on).

To install for such a page without the native optional packages (`node-datachannel`, `isolated-vm`), use `--omit=optional` and name the family packages the page needs: `apps`, `netway`, `core`, `discovery`, `transport`, `pod`, `primitives`.

## Scopes

| Scope | Allows |
| --- | --- |
| `protocol:egress:open` | opening the channel at all |
| `egress:tcp:HOST:PORT:connect` | TCP to that host and port (`PORT` may be `*`) |
| `egress:dns:NAME:resolve` | looking that name up |
| `egress:http:HOST:PORT:fetch` | the fetch form to that origin |
| `egress:udp:HOST:PORT:send` | UDP datagrams to that host and port |
| `egress:set:NAME:connect` / `fetch` / `send` | the same, for anything the operator's set `NAME` lists |
| `egress:wisp:open` | opening Wisp sessions; each Wisp stream still needs one of the grants above |

## Traps

- **A grant for a name does not cover its address.** A guest operating system looks a name up and then connects to the address, which no grant for the name covers (`no-grant`). Either the provider sets `connectByResolvedAddress: true` (it then accepts a connect to an address its own lookup returned to that consumer for a granted name), or the consumer passes `mapAddresses` to `connectEgress`.
- **A lookup needs its own grant.** `egress:tcp:...` does not imply `egress:dns:...`.
- **A wildcard host is refused** (`wide-not-acknowledged`) unless the provider was created with `wide: { acknowledge: 'any-public-address' }`. On the command line that is two flags every time, and the config file cannot turn it on.
- **Private, loopback, link-local and metadata addresses are refused**, wide mode included, unless the operator lists a range in `allowPrivate`.
- **IPv4 only.** An IPv6 literal is not accepted, and a name resolves to IPv4 addresses.
- **No chaining.** A pod id as a destination is refused (`chaining-refused`).
- **Mail ports (25, 465, 587) and UDP port 53 are blocked** by default.
- **Fetch serves `GET` and `HEAD` only** unless the operator widens `fetchMethods`.
- **Direct links only**, as with ingress.
- **Changing the command's grants needs a restart.**
- A refusal for a missing grant is returned before any lookup, so a consumer cannot use the provider to probe names.

## Budgets

| Limit | Default |
| --- | --- |
| Open connections | 16 per consumer, 64 in total |
| Connection attempts | 120 a minute per consumer, 600 in total |
| Lookups | 30 a minute per consumer |
| Bytes | 64 MiB per connection; 1 GiB per consumer per 24 hours |
| Time | 15 s to connect; 5 min idle; 1 h per connection |
| Fetch | 1 MiB request body, 8 MiB response, 30 s, 5 redirects |
| UDP | datagrams up to 1472 bytes; replies bounded by what the flow sent |

There is a byte budget, not a bytes-per-second rate.

## Wisp

[Wisp](https://github.com/MercuryWorkshop/wisp-protocol) multiplexes TCP streams over one connection, and browser libraries that need raw sockets speak it. Since 0.4.0 a provider can carry a Wisp session over the egress channel. It is **off at two levels**: the operator turns it on (`createMeshEgress({ wisp })`, or a `wisp` block in the config file), and each grant opts in (`egress:wisp:open`).

```js
const socket = await link.wisp()               // a WebSocket-shaped object
const WispSocket = wispWebSocketClass(link)    // for a Wisp client that only takes a URL
```

Every Wisp stream is authorised and budgeted as a `connect` would be. The provider sees, and could alter, anything that is not encrypted inside a stream, and learns every destination.

## The command

```sh
browsermesh-egress --config grants.json --signaling wss://signal.example --identity ./egress-identity.json
browsermesh-egress --config grants.json --dry-run
```

```json
{
  "grants": [
    {
      "peer": "<the consumer's pod id>",
      "scopes": ["egress:tcp:registry.npmjs.org:443:connect", "egress:dns:registry.npmjs.org:resolve"],
      "expiresAt": "2027-06-30T00:00:00Z"
    }
  ],
  "sets": { "package-hosts": ["registry.npmjs.org:443", "*.alpinelinux.org:80,443"] },
  "limits": { "maxFetchResponseBytes": 33554432 }
}
```

It joins a signalling server under a persistent identity, prints its pod id, applies the grants and prints one line per audit event. It needs the optional `node-datachannel` package and `@johnhenry/wsh`.

| Option | Meaning |
| --- | --- |
| `--config FILE` | grants, sets, limits and the Wisp ceiling, as JSON |
| `--allow PODID=SCOPE[,SCOPE]` | one more grant (repeatable); the protocol scope is added for you |
| `--set NAME=ENTRY[,ENTRY]` | a named destination set, entries as `host:ports` |
| `--signaling URL`, `--identity FILE` | the signalling server; the identity file (created on first run, mode 0600) |
| `--allow-private CIDR`, `--deny CIDR` | private space a granted destination may resolve to (default none); addresses always refused |
| `--fetch-methods LIST` | methods the fetch form serves (default `GET,HEAD`) |
| `--audit-urls MODE` | `none` (default: path length only), `path`, `full` |
| `--identify-consumers` | tell destinations which pod asked (a header on fetches) |
| `--connect-by-resolved-address` | see the first trap above |
| `--keep-alive-ms N` or `off` | ping each consumer (default 5000; gone after 3 silent intervals) |
| `--wide --acknowledge-wide any-public-address` | let a wildcard grant reach any public address |
| `--json` | print each audit record as one JSON line |
| `--dry-run` | say in sentences what each peer could do, and exit; starts nothing and touches no key |

Only this package's exact scopes are accepted in a grant: a broad `egress:*` is refused, and so is a typo, an `expiresAt` in the past, or a set that does not exist. Exit status: 0 after `--help` or `--dry-run`, 2 on bad input, 1 if the node cannot start. Audit lines never carry a payload, a header or, by default, a path.

## Not built

Connection reuse and HTTP/2 in the fetch form, IPv6 destinations, and UDP in a guest network backend.

Full reference, including every refusal code, signed requests, liveness and the wire format: [packages/browsermesh-egress](../../packages/browsermesh-egress/README.md). Design: [`docs/design/egress.md`](../design/egress.md). Every export, by name: [`docs/api/egress.md`](../api/egress.md).

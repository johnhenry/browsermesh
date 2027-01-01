# @johnhenry/browsermesh-egress

## 0.6.9

## 0.6.8

## 0.6.7

## 0.6.6

## 0.6.5

## 0.6.4

## 0.6.3

### Patch Changes

- a9545b8: README: the `npx` examples name the package, `npx @johnhenry/browsermesh-egress`. The short name works only where the package is installed.

## 0.6.2

### Patch Changes

- 4556b24: A time in milliseconds that is longer than a timer can wait (2147483647 ms, about 24.8 days) no longer takes effect at once.

  Timeouts, grace times, idle limits, retry delays and intervals such as `stop({ graceMs })`, `requestTimeoutMs`, `connectTimeoutMs` and `idleMs` were given to `setTimeout()` as they are, and a timer that is too long fires after 1 ms. They now wait as long as a timer can. Options that take `Infinity` work with it where they fired at once before; options that refuse it still do.

## 0.6.1

### Patch Changes

- 550ea7b: Types: `EgressBackend.resolve()` takes any string as record type, as netway's `Backend` does, so a strict type check without `skipLibCheck` passes. At run time nothing changes: a type other than `'A'` is rejected with `bad-request`.
- e9a194d: Wisp: a session whose queue is full of data for destinations that do not take it no longer stops for all its streams. Streams whose destinations take data go on, and the provider still sees CONNECT and CLOSE, so a client can free the session by closing the stuck streams.

  For this a session holds up to half of `limits.maxWispQueuedBytes` more while its queue is full: at most 24 MiB with the default, which was 16 MiB. When that is full too, the session reads nothing until a destination takes data or a stream ends, as before.

## 0.6.0

### Minor Changes

- f1aa7c6: Wisp runs on the shared Wisp core, `@johnhenry/wsh/wisp`, instead of this package's own guard, session and codec.

  **What you may have to change**

  - The optional peer `@johnhenry/wsh` is now `>=0.70.0 <1.0.0` (it was `>=0.55.0`).
  - A provider with Wisp on needs the core: `createMeshEgress({ wispCore })`. `nodeDialer()` returns it, so a provider that spreads `nodeDialer()` into its options changes nothing, and neither does the command line. A provider with its own `dial` imports `wispCore` from `@johnhenry/browsermesh-egress/node`; without it `start()` throws.
  - A custom `dial` has to say which `address` it reached. A Wisp stream whose dial does not is refused.

  The entries a page loads still contain no wsh. Grants, caps, budgets, refusal codes, close codes and audit records are the same, except:

  - `wisp.classifyAddress` can only narrow: the core judges the dialled address with wsh's classifier in any case.
  - When `rulesFor` answers differently for a later session of the same peer, the new caps apply to all of the peer's sessions. Each session keeps the ports and UDP it was opened with.
  - The idle cut can come up to a second after `idleTimeout`.
  - A destination socket that arrives after `connectTimeoutMs` is closed. It was left open before.
  - `perHost` counts one address as one, however it is written.
  - When a CONNECT is wrong in more than one way, the order of the checks decides its close code, and the order changed: port 0 is now `0x48` (it was `0x41`), and a host that is no destination on a port that is not allowed can be `0x41` where it was `0x48`, or the other way round.
  - A UDP CONNECT to a provider with UDP off is now in the audit and the refusal counters. The client is told `0x48`, as before.
  - An empty UDP datagram from a destination is not passed on to the client.
  - `limits.wispBufferFrames: 1` acts as 2.
  - A CONNECT whose host is not UTF-8 closes that stream (`0x41`) instead of the session.
  - A CLOSE or a DATA frame on stream 0 ends the session `bad-frame`. The first was a goodbye and the second was ignored.
  - Bytes after a CLOSE's reason or a CONTINUE's count are ignored.

### Patch Changes

- c2e5e3e: A grant that goes while its request is still being checked or dialled no longer opens a connection. The provider now asks for the grant again right before and right after every dial (`connect`, `fetch` with each redirect, `udp`, and Wisp TCP and UDP streams). If it is gone, the provider closes the socket and refuses with `no-grant` (Wisp: `0x48`), also when the dial itself failed. Before, such a connection stayed open until the next recheck (`recheckIntervalMs`, 30 seconds by default).

  The same goes for a Wisp session whose opt-in (`egress:wisp:open`) goes while `verifyRequest` is awaited, and for `lookup`: if the DNS grant goes while the name is being looked up, the answer is `no-grant`. Before, the addresses were still sent.

- 8a51610: A Wisp client that follows CONTINUE is no longer closed `0x49` when a fast destination pauses. The figures the provider sends for a stream now add up to at most `2 * limits.wispBufferFrames` frames more than the destination has taken. Before, they added up without a limit while the destination was fast.

  A client that sends more frames than it was granted can now be closed `0x49` at the first frame over. Before, it was closed only when `2 * limits.wispBufferFrames` frames were waiting.

  The default of `limits.wispBufferFrames` is now 64 (it was 32), because it now limits how fast one TCP stream can upload with small frames over a link with a long delay. The default of `limits.maxWispQueuedBytes` is now 16 MiB (it was 8 MiB), so that it still takes 17 destinations that never take data, with 16 KB frames, to stop a session. A session can therefore hold twice as much memory.

- 3a1298b: The fetch form refuses a URL, or a redirect to one, that names port 0 (`http://host:0/`) with `bad-destination`, as `connect` and `udp` do. Before, such a request was judged by its grant and then failed to connect.
- 62c44da: `node-datachannel` 0.33.7 or later. Earlier versions occasionally failed a WebRTC handshake with `certificate verify failed`, because it could start before the remote fingerprint was stored.

## 0.5.0

### Minor Changes

- 7bb9128: `createEgressNode` (`@johnhenry/browsermesh-egress/browser`) takes the identity in two more forms, so a page can keep its pod key where no script can read it: `identity: { keyPair }`, an Ed25519 `CryptoKeyPair` whose private key may be non-extractable (generate it with `extractable: false` and keep the `CryptoKey` in IndexedDB), and `identity: { signer }`, `{ publicKey, sign(data) }` for a key that lives elsewhere. `identity: { privateKeyJwk }` and no identity work as before. With a non-extractable key pair or a signer, `egress.identityManager.export(podId)` throws `IdentityNotExportableError`: the page keeps the key pair or the signer and passes it again on the next load. Giving two forms at once is a `TypeError`.

  The two new forms need the `MeshIdentityManager#adopt` method of `@johnhenry/browsermesh-core` (released together with this); with an older core they throw an error that says so, and `privateKeyJwk` is unaffected. `browser.d.ts` has the new types (`EgressNodeIdentity`, `EgressIdentitySigner`).

### Patch Changes

- e391d96: Documentation only, no behaviour change.

  - discovery: the README says `MeshFetchRouter` answers `mesh://` and `*.mesh.local` on the app's own origin (addressing, not isolation) and points to serving an untrusted peer's site from a separate origin.
  - apps: the README's contents list names every section.
  - meshctl: the README no longer says both that `--wsh-relay` was run against a deployed relay and that it was not; the automated tests use the in-process relay, and the one deployed run was manual.
  - transport: the two module rows that sat outside the API table are back in it, and the note about the root's `node` shim says it is still present in 0.13.
  - egress: "the example below" now points at the example, which is above.
  - apps, discovery: source comments no longer cite a file path on a development machine.

## 0.4.1

### Patch Changes

- 31e4c2c: Documentation: each README links the generated API index for its package, which lists every export with its kind, signature and source file. The `browsermesh-netway` module comment now imports from the scoped package name.
- 04b3582: Documentation: every link in a package README is now an absolute GitHub URL, so the links to the guides, design pages, examples and other packages work on the npm page (a repository-relative link is dead there). `browsermesh-egress` documents `--connect-by-resolved-address` and `--keep-alive-ms` in its command line section, and `browsermesh-realm`'s README title no longer repeats the scope.
- dd0beb7: Documentation: each README now follows one order (what it is, Install, a runnable Quick start, reference, TypeScript, License) and says which peer packages it needs. The `browsermesh-apps` install line names its required peers (`pod`, `primitives`, `sync`) and lists the optional ones by what needs them, and its README leads with the entry points. `browsermesh-meshctl` gets an npm version badge. The package descriptions are corrected: `browsermesh-apps` now says what its main entry is, `browsermesh-egress` names UDP, fetch and Wisp as well as TCP and name lookups, and the project name is lower case in prose.

## 0.4.0

### Minor Changes

- e26f631: Wisp over the egress channel (#487). A provider can carry Wisp sessions (versions 1 and 2) for peers it grants, so a browser library that speaks Wisp reaches the network through that peer. Off at two levels: the operator turns it on (`createMeshEgress({ wisp })`, or a `wisp` block in `grants.json`) and each grant opts in (`egress:wisp:open`, or `"wisp": true` or a block in the grant). Every Wisp CONNECT also needs the TCP grant a `connect` needs; streams follow the relay policy format's `streamRules` (ports 80 and 443 by default, mail ports never, UDP off, public addresses only judged on the address dialled, caps and an idle cut), count against egress's budgets, and stop with `provider.wisp.kill()`. The consumer gets `link.wisp()` (a WebSocket-shaped session) and `wispWebSocketClass(link)`. New refusal `wisp-not-granted`, budget `wisp-sessions-per-consumer`, end reasons `bad-frame` and `killed`, and limits `maxWispSessionsPerConsumer`, `wispBufferFrames`, `maxWispFrameBytes` and `maxWispQueuedBytes`. The provider sees, and could alter, what is not encrypted inside a Wisp stream, and learns every destination. Protocol `egress` stays version 1 (the `wisp` request is additive).

## 0.3.4

## 0.3.3

## 0.3.2

### Patch Changes

- 4af3c21: The READMEs now say these packages are tested against `@johnhenry/wsh` up to 0.57.0. Nothing in the code of these four changed and every peer range is unchanged: none needs the half-close rule that 0.57 added. The egress package gained tests for a consumer that finishes sending and keeps reading (an answer two seconds later, a large one, a destination that finishes first, both sides finishing, a silent half-closed consumer ended by `idleMs`), and its README says what bounds a half-closed connection; the transport's wsh link ends when it reads the peer's end of stream, and a test now pins that.

## 0.3.1

### Patch Changes

- 34687ff: The README no longer lists "an adapter example" as not built: `examples/local-listener.mjs` (in the repository) is a Node consumer that listens on a loopback port and carries each connection through `connectEgress` to a granted destination, with a grants file for the `browsermesh-egress` command. Documentation only; nothing in the package's code changed.

## 0.3.0

### Minor Changes

- b2144a1: What the first real consumer (a container engine in a browser tab) found, issue #379. Protocol `egress` is still version 1 and
  everything is additive or negotiated: a 0.1.1 or 0.2.0 peer is answered exactly as before, and an older peer is never sent a
  message it would mis-handle (the README has the table of what an older peer does for each change).

  - **Response headers.** The fetch form's response allow-list adds `www-authenticate`, `link`, `docker-distribution-api-version`,
    `docker-content-digest` and the `ratelimit-*` / `x-ratelimit-*` headers (still bounded in count and size; never `set-cookie`).
    A header that carries a URL the consumer will act on is the provider's word; the consumer's request to it needs its own grant.
  - **Names and addresses.** New `connectByResolvedAddress` provider option (off by default): a `connect` to an address the
    provider's OWN lookup returned for that consumer, under its `dns` grant, for `addressMemoryMs` (10 minutes) and at most
    `maxRememberedAddresses` (256) per link, is decided by the consumer's TCP grant for the name; it is dialled as it is, through
    the same address guard, with no second lookup. New `mapAddresses` consumer option (off by default) and `createAddressMemory`:
    works against any provider by asking for the name when an address is refused `no-grant`.
  - **Liveness.** A `ping` request on the channel from each end (every 5 s; gone after 3 silent intervals, so about 15 s; set with
    `keepAlive: { intervalMs, misses }` or `false`), answered `{ ok: true }`. An older peer answers method-not-found, which counts as
    an answer. A dead provider ends the consumer's link `provider-gone` and everything open with that code; a dead consumer's channel
    is closed and its connections and budgets freed (`egress-consumer-gone` in the audit, `gone` in `stats()`). The link has
    `closeReason`, `whenClosed` and `onClose(cb)` with the reasons in `CLOSE_REASONS` (`closed` stays a boolean).
  - **A browser entry.** `@johnhenry/browsermesh-egress/browser`: `createEgressNode({ signaling })` and `node.connect(providerPodId)`
    build the identity, the signalling connection and a lean mesh node (about 267 kB minified instead of about 1.46 MB for the apps
    package root recipe; a test bundles it and pins the size). It needs `@johnhenry/browsermesh-apps` `>=0.25.0`. The package is
    marked `sideEffects: false`.
  - **Open failures.** New link codes `provider-not-found`, `provider-refused` and `signalling-unreachable` (and `provider-gone`);
    `provider-unreachable` stays the catch-all for what none of them names.
  - **Docs.** README: installing for a page that only consumes (what `engines`, `node-datachannel` and `isolated-vm` bring and how to
    leave them out), a worked example of grants for pulling from public registries through the fetch form, names and addresses,
    liveness, compatibility with 0.2.0, and that UDP in a guest kernel's network backend is upstream.

## 0.2.0

### Minor Changes

- 6c78ae8: Add the fetch form, UDP and a command line to the egress package. Everything is additive on protocol `egress` version 1: a
  0.1.1 consumer is answered exactly as before, and a 0.1.1 provider answers the two new request methods method-not-found, which
  this consumer reports as `provider-no-form`.

  - `link.fetch(input, init)`: a fetch-shaped call that returns a `Response`, for what CORS blocks. The provider is the HTTP
    client, so it sees the request and the response in plaintext; the form has its own scope per destination origin
    (`egress:http:<host>:<port>:fetch`, `egress:http:<host>:*:fetch`, `egress:set:<name>:fetch`) and is offered only when the
    provider is given an `exchange` (`nodeDialer().exchange`). Redirects are followed by the provider only to destinations the
    consumer also holds a fetch grant for, and each hop is address-checked again; headers are allow-lists in both directions;
    GET and HEAD by default (`fetchMethods`); the body is streamed with backpressure; new limits `maxFetchRequestBytes` (1 MiB),
    `maxFetchResponseBytes` (8 MiB), `maxFetchDurationMs` (30 s), `maxRedirects`, `maxHeaderBytes`, `headersTimeoutMs`; the audit
    carries the length of the path and query, and `auditUrls: 'path' | 'full'` adds them.
  - `link.udp(host, port)`: one flow per destination (`egress:udp:<host>:<port>:send`, `egress:udp:<host>:*:send`,
    `egress:set:<name>:send`) over a datagram socket connected to the address that was checked (`nodeDialer().dialUdp`). Per-flow and
    per-consumer budgets (datagrams, bytes, idle, rate), replies bounded by what the consumer sent, port 53 refused for every
    grant (`blockedUdpPorts`), silent drops counted in `stats().udp`.
  - `browsermesh-egress`: a command that runs a provider from a JSON grants file (`--allow`, `--set`, `--dry-run`, an audit line
    per event); wide mode needs `--wide --acknowledge-wide any-public-address` and cannot be turned on from the file.
  - `nodeDialer()` now also returns `dialUdp` and `exchange` (and takes `ca` for the fetch form's `https:`).
  - New refusal codes `bad-url`, `method-not-allowed`, `redirect-refused`, `too-many-redirects`, `bad-response`, `not-offered`, link
    codes `provider-no-form` and `datagram-too-large`, budget names `fetch-request-bytes` and `udp-flows-per-consumer`, end reason
    `datagram-budget`.

## 0.1.1

## 0.1.0

### Minor Changes

- 3e5fcdd: A new package: a pod lends its network access to peers that hold a grant.

  `createMeshEgress({ service, registry, dial, resolve, sets?, wide?, blockedPorts?, limits?, onAudit?, onMeter?, ... })` is the provider: off until `start()` (which needs an `indicator` or `unattended: true`), it serves a new protocol `egress` (version 1) on the protocol channel to the peers that hold `protocol:egress:open`, and for each request asks its registry about that destination: `egress:tcp:<host>:<port>:connect`, `egress:tcp:<host>:*:connect`, `egress:set:<name>:connect` (operator-written sets of exact hosts, `*.suffix`, IPv4 blocks and port lists) and, for a name lookup, `egress:dns:<name>:resolve`. `connectEgress(service, providerPodId)` is the consumer (browser-safe: no `node:` import): `link.connect(host, port)` resolves with a netway `StreamSocket` (half-close, backpressure end to end), `link.lookup(name)` returns IPv4 addresses and tells a name that does not exist from a failure, and `link.asBackend()` is a netway `Backend` for `VirtualNetwork.addBackend('tcp', ...)`.

  - The address a destination resolves to is checked after resolution, by wsh's address guard (`@johnhenry/wsh/address-guard`, 0.55.0) behind the `dial` and `resolve` options (`nodeDialer()` on `@johnhenry/browsermesh-egress/node`): resolved once, every answer classified, the checked address dialled. Private, loopback, link-local, unique-local, carrier-NAT and metadata space stay refused; only the operator's `allowPrivate`, for destinations a grant names, admits private space, and a peer's grant never does. A name whose answers mix a permitted and a refused address is refused whole.
  - Nothing is on by default. A wildcard grant is refused (`wide-not-acknowledged`) unless the operator wrote `wide: { acknowledge: 'any-public-address' }`, and then reaches public destinations only. Mail submission ports (25, 465, 587) are blocked, and stay blocked in wide mode.
  - Budgets, each named in its refusal or end reason: connections per consumer (16) and in all (64), connection attempts per minute (120 per consumer, 600 in all), lookups per minute (30), 64 MiB per connection, 1 GiB per consumer per 24 hours, 15 s to connect, 5 min idle, 1 h total. Revoking a grant ends that consumer's live connections at once. No chaining through a second egress. `onAudit` (who, destination, address class, bytes each way, duration, outcome; never contents) and `onMeter` (the same counts without a destination).
  - Stable refusal codes, exported as `REFUSAL_CODES`, `BUDGET_NAMES`, `END_REASONS` and `LINK_CODES` and listed in the README.

  Not in this version yet: the fetch form, UDP, a command-line provider and the browser spec. Nothing on the wire changes for existing packages: a peer that does not serve `egress` answers the open with `unknown-protocol` and is sent nothing else.

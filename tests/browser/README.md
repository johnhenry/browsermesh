# Real-browser tests

`npm run test:browser` runs the mesh in a real browser (Playwright). Everything
else in this repository tests layers that need a network or an
`RTCPeerConnection` against an in-memory duplex or a mock; this suite is the
counterweight (issue #270).

```bash
npm ci
npx playwright install --with-deps chromium   # once; CI does this
npm run test:browser                          # Chromium
BM_BROWSERS=firefox,webkit npm run test:browser
```

Locally you may point Playwright at a browser you already have with
`PLAYWRIGHT_BROWSERS_PATH`; the version must match `@playwright/test`.

## How it works

- `server.mjs` is a dependency-free `node:http` server. It serves
  `packages/*/src` as plain ES modules, with an import map mapping each
  `@johnhenry/browsermesh-*` name to its entry file. No bundler.
- Every response carries a strict Content-Security-Policy with no
  `unsafe-eval`, no `unsafe-inline` and no `wasm-unsafe-eval` (the inline
  import map is allowed by a per-response nonce), plus COOP/COEP. A test
  proves eval is blocked, and every test fails on any CSP violation, page error
  or console error.
- The same server hosts `/relay`, `/signaling` and `/echo` WebSockets that
  speak the `browsermesh-servers` wire protocol. The real servers live in the
  sibling repository, so this is an in-repo test double, over a real socket.
  Two servers on two ports share one hub: two origins, one relay.
- `harness/bm.mjs` is the in-page side (`window.bm`). Tests orchestrate two
  pages, usually in two separate browser contexts, and wait with
  `page.waitForFunction` on synchronous predicates only. No wall-clock counts.

## Verified in a real browser

(How this fits with what is verified elsewhere, layer by layer:
[`docs/security.md`](../../docs/security.md#what-is-verified-how).)

- Ed25519 identity: generate, sign, verify across two browsers (WebCrypto).
- Pod discovery and messaging over BroadcastChannel, and invisibility across
  two origins.
- A real WebRTC data channel between two contexts through local signalling
  (host candidates over loopback, no STUN): open, both directions, 200 KB
  message, ordered burst, close, reconnect, ICE-restart renegotiation.
- The window message channel across two origins: a top page that listens to one
  frame accepts it and refuses another window of the same origin and a window of
  its own origin; a pod with no `window` option accepts nothing from any window.
  (`window-channel.spec.mjs`; the harness page is framed only when its URL asks
  for it with `?frame-src=` / `?frame-ancestors=`, otherwise it keeps
  `frame-ancestors 'none'`.)
- Pod messaging through the WebSocket relay, and the transport package's
  `WebSocketTransport` (text and 1 MiB binary).
- WebRTC identity binding on a real `RTCPeerConnection` (`webrtc-binding.spec.mjs`): both sides prove
  their pod key over the DTLS fingerprints read from real SDP, and the connection stays bound through an
  ICE restart; a peer that sends no proof is closed after the timeout with reason `timeout`; and with a
  signalling server that swaps the session descriptions for an attacker's, the connection is closed
  (`bad-signature`), while the same attack without binding goes unnoticed (the control). The attacker is a
  page with two `RTCPeerConnection`s of its own, handed every offer/answer/ICE frame by the test double
  (`hub.intercept`); it relays what crosses the data channel and cannot make a proof of its own.
  Passes in Chromium and Firefox; WebKit does not open a data channel in the local run (it also fails
  `webrtc.spec.mjs` there).
- mesh-rpc / `browserMeshFetch` and CRDT convergence over the real data channel.
- The message channel and the protocol seam (`createMeshProtocolService`) over the real data channel
  (`protocol-channel.spec.mjs`, #272): default deny and the `protocol:<name>:open` scope, the verified peer
  handlers see (the session's, not a message field), requests with a 900 KB binary result chunked across
  messages, progress, notifications, cancel (the callee's handler sees its `AbortSignal`), revocation closing
  the channel at once and a later grant reopening it, and credit-based flow control (a reader that stops
  reading holds the sender at one window; catching up delivers every message).
- The transport's main entry without wsh (`transport-no-wsh.spec.mjs`): a page whose import map has no
  `@johnhenry/wsh*` entry (`/?import-map=no-wsh`) imports `@johnhenry/browsermesh-transport` and requests no wsh
  module; the wsh features load only from the `/wsh` subpath.
- wsh's remote-object layer over a protocol channel (`@johnhenry/browsermesh-objects`, `objects.spec.mjs`):
  default deny, each operation judged by its own action (a peer granted `get` and `call` is refused `set`
  and a subscription), a 200 KB result chunked across messages, events in order, a one-way callback, a
  handle that never widens its path, revoking a subscription's grant ending the session at once and
  detaching the host's listener, and a reader that stops reading making the host drop events with every drop
  counted. The harness serves wsh's transport-neutral object core from `node_modules` (`/vendor/wsh/`).
- MCP across the mesh (`mcp-over-mesh.spec.mjs`, `docs/design/mcp-over-mesh.md`): one page registers WebMCP
  tools through wsh's capture shim and serves them on a protocol channel, another browser context lists and
  calls them over the real data channel. Default deny, per-tool list/call grants, revocation at once, a
  consequential tool asking the serving page (not the caller), a hostile result delivered as inert text with
  the untrusted label, cancel reaching the tool's signal, list-changed. wsh's browser-safe `page` entry is
  served from `node_modules` for this (`/vendor/wsh/`), the one third-party module the harness serves; the
  default DOM dialog of that bridge is not used (the harness answers with its own `prompt`).
- A page that goes away (`page-end.spec.mjs`, #576): the other end hears of a closed tab and of a reload within 3 s.
- A fresh offer for a connection that is open (`fresh-offer.spec.mjs`): a page that was reloaded without closing its connection is
  back, with and without identity binding, and an offer that does not come from the peer leaves the connection as it is. It prints
  how long the way back takes.
- The `sendBuffer` option on a browser's own data channel (`send-buffer.spec.mjs`, #491): a 4 MiB burst arrives whole and in
  order with the option off and on; on, part of it is held on the page's side, the channel's buffer stays at the high-water
  mark and one frame at most, and `bufferedamountlow` drains the rest. The times it prints are a reading, not a check.
- A page that answers real HTTP (`@johnhenry/browsermesh-ingress`, `ingress.spec.mjs`, `docs/design/http-ingress.md`):
  the page serves a `(Request) => Response` handler on the protocol `http`, the ingress and a Node listener run in
  the test process (a real `node-datachannel` peer for the page's own `RTCPeerConnection`, signalled through
  `/signaling`), and a real HTTP client talks to the listener. Default deny then a grant then a revocation, the
  verified ingress pod id as the only identity the handler sees, a POST body and a 600 KB answer in chunks, a
  page's cookie, policy and redirect not reaching the client, and a client that hangs up aborting the handler.
- A page as the consumer of a lent network (`@johnhenry/browsermesh-egress`, `egress.spec.mjs`,
  `docs/design/egress.md`): the egress provider runs in the test process on a real `node-datachannel` peer, the page
  asks it for TCP, a fetch and UDP, and the destinations are local servers. The protocol is refused until granted
  and every destination is refused by name until granted; granted, the bytes the destination sees are the bytes the page
  wrote, the fetch carries no cookie either way, and the audit has no payload. The provider's address guard (the operator
  lists only `127.0.0.1`) refuses another loopback address, the metadata address and a private one **even with a grant**,
  and refuses a redirect to the metadata address; the mail ports and a wildcard grant stay refused; a revocation takes
  effect on the next request, and a page that cancels a big body stops the destination.
- The handshake between a page and a peer in the test process (`node-peer.mjs`, `node-peer.spec.mjs`), which the two
  specs above use: a data channel that does not open is recorded (the states, candidates and DTLS state of both ends) as
  `handshake-1.json`. In Firefox a silent stall like #528 is then tried once more, and CI keeps the record also when that
  passes. A stall in another browser, a second one, and a signalling step that throws at either end fail the test.
- One realm identity from one seed (`realm-derivation.spec.mjs`): the pinned vector in every browser, and, through the core package,
  the same identity again after a reload from the sealed seed that the page had stored (#479).
- Two pages that meet through a tracker, with no signalling server (`tracker-rendezvous.spec.mjs`, #506): each proves its pod id,
  the tracker sees no pod id and no address in what they send, and one that swaps the answer gets no link. The tracker is a test double.
- The full node in a page (`realm-node.spec.mjs`, #479): `createMeshNode` from the apps package root, which no other
  spec loads, boots under the strict policy with the `realm` option (the realm package imported lazily, the signed
  descriptor made in the test process and handed in as text) and `node.realm` holds the descriptor; without the option
  the realm package is never fetched.
- Pages that join a realm over the real data channel (`realm-join.spec.mjs`, #479), host and members each a page with the full
  node, the credentials issued in the test process: a member is admitted, opens the protocol of its role and is refused another
  one; without a credential, or with somebody else's, a page is refused. A stranger that presents nothing is held on a restricted
  link, counts against `maxRestricted`, and is dropped at the deadline. A renewal replaces the grant; when the credential runs
  out, its serial is revoked or a new epoch comes, the grant and the open channel end. In open mode a page joins as a guest. The
  open realm there has a root key: a node does not take a descriptor of the authority-less form.
- The six modules of the apps package that need an optional peer or a mesh URL at once (`optional-peers.spec.mjs`, #550), each used
  between two peers: a `CloudStorage` put and get over real IndexedDB, the relay backend, the DHT, the swarm, a mesh WebSocket and a
  serverless fetch. Without the `peers/...` import, the error names it. `createMeshNode()` with the DHT and the swarm needs no import.
- `CloudStorage` between a page and a peer in Node (`cloud-storage.spec.mjs`, #561): 1 MB each way over a real data channel, pushed to
  a replica and fetched.
- `SharedWorkerRelayStrategy` with its default worker (`shared-worker.spec.mjs`): two pages of one origin end up on the
  same `SharedWorker` and find each other; a page of another origin does not, nor does a page of that origin embedded in
  another site. Only these pages get `worker-src data:`; on a page without it `start()` rejects. Firefox runs with
  partitioned storage (`network.cookie.cookieBehavior` 5, what it ships), which Playwright turns off.
- Examples 01, 02 and 05 unmodified in a page (their own transports stay
  simulated).
- The packages load and run under the strict policy above.

## Not verified here

- Anything needing STUN/TURN, NAT traversal, or a non-loopback network.
- The real `browsermesh-servers` relay/signalling (a test double stands in).
- WebTransport, GPU, service workers.
- Firefox and WebKit run in CI as allowed-to-fail legs.
- WebKit and WebRTC: WebKit replaces a host ICE candidate's address with a
  random `<uuid>.local` name that only multicast DNS can resolve, so two
  contexts could not connect (ICE never started) and the four data-channel
  tests timed out. Playwright's WebKit has no switch for this (Chromium and
  Firefox get one in `playwright.config.mjs`); WebKit stops hiding addresses
  while media capture is active, so under WebKit the harness grants the
  microphone and keeps a capture stream open while a connection is negotiated
  (`exposeHostCandidates()` in `fixtures.mjs`). That relies on Playwright's
  WebKit mock capture device, not on a real microphone, and it makes WebKit's
  candidates plain addresses rather than the obfuscated ones a real page
  would send, so what the WebKit legs prove is the data channel, not WebKit's
  default candidate privacy.

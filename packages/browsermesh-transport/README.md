# browsermesh-transport

[![npm version](https://img.shields.io/npm/v/%40johnhenry%2Fbrowsermesh-transport.svg)](https://www.npmjs.com/package/@johnhenry/browsermesh-transport)
[![license](https://img.shields.io/npm/l/%40johnhenry%2Fbrowsermesh-transport.svg)](https://github.com/johnhenry/browsermesh/blob/main/packages/browsermesh-transport/LICENSE)

WebSocket, WebRTC, WebTransport, relay, and streaming adapters for browsermesh.

## Why this exists

A mesh peer needs to move bytes to another peer, but browsers offer several incompatible ways to do that (WebRTC data channels, plain WebSockets, WebTransport) with wildly different connection-setup, NAT-traversal, and reliability characteristics -- and no single one works in every environment. `browsermesh-transport` exists so the rest of the mesh doesn't have to care which one is in play: `MeshTransportNegotiator`/`TransportFactory` try each candidate in a preferred order (`webrtc` → `wsh-wt` → `wsh-ws`) and hand back one object shaped like `MeshTransport`, regardless of which underlying protocol won. `WebRTCMeshManager` handles the harder WebRTC-specific problem of multiple independent connections per peer; `GatewayNode`/`RouteTable` and `MeshRelayClient` cover routing through and relaying via a gateway when a direct connection isn't possible. It depends only on `browsermesh-primitives`, for the shared `MESH_TYPE`/`MESH_ERROR` types its transports and streams report.

## Used by

`@johnhenry/browsermesh-apps` treats this package as an optional peer, reaching for it lazily: `webrtc-negotiator.mjs` `import()`s `WebRTCTransportAdapter` at connection time, and `mesh-bootstrap.mjs` does the same to wire a real transport negotiator into `createMeshNode()`. `@johnhenry/browsermesh-priority-mux` is a different kind of companion -- it has no hard dependency on this package at all, but is purpose-built to wrap this package's `WebSocketTransport` (or anything shaped the same way) with application-level priority scheduling, since a WebSocket -- unlike the `WebRTCTransport` here, which gets a second data channel almost for free -- is one ordered byte stream with no way to stop a bulk transfer from blocking an urgent message behind it. See `browsermesh-priority-mux`'s README for the full rationale.

## Install

```bash
npm install @johnhenry/browsermesh-transport @johnhenry/browsermesh-primitives
```

## Quick start

`MeshTransport` is the base class the negotiator hands back (`connect`, `send`, `onMessage`, `close`), and `MockMeshTransport` is its in-memory form, so this runs anywhere:

```js
// runnable
import { MockMeshTransport } from '@johnhenry/browsermesh-transport'

const a = new MockMeshTransport()
const b = new MockMeshTransport()
a.pair(b) // whatever one sends, the other receives

await a.connect('mock://a')
await b.connect('mock://b')

b.onMessage((data) => console.log('b received:', data))
a.send({ type: 'ping', n: 1 })

a.close()
b.close()
```

To pick the best available transport between two peers, use `MeshTransportNegotiator` or `TransportFactory` (order: WebRTC, then wsh over WebTransport, then wsh over WebSocket). The concrete classes (`WebSocketTransport`, `WebRTCTransport`, `WebTransportTransport`) take their configuration in the constructor and report events through `on(event, callback)`; see the sections below.

`close()` of a WebRTC transport takes effect at once on this side. The connection below stays until the peer has let it go, at most 3 s, so
that the peer hears of it also when a packet is lost. When both sides close at the same moment, it stays for the 3 s. In Node, a `process.exit()` right after `close()` cuts that short: the peer is
told one time only, and when that packet is lost it notices when ICE gives up, after 20 to 40 s. Better let the process end by itself.

A `createOffer()` on a connection that is open starts a new one. The one before it stays until the new one is open, so that what the peer sends
until it answers still arrives (with an `identity`, only if the peer had proven its id on that connection). When the new one is open, nothing more is
delivered from the one before: the order is kept, and a message that was still on its way there is lost. At most one connection is
kept like this for a peer. You cannot send on it: `send()` works again when the new connection is open. If the new one never opens, for example because nobody answers, make another offer.

## Bundling for the browser

The main entry (`@johnhenry/browsermesh-transport`, `src/index.mjs`) is bundlable for a browser with
`@johnhenry/wsh` **absent**: nothing it reaches imports a `@johnhenry/wsh` specifier or a Node-only module,
and its only bare specifier is the `@johnhenry/browsermesh-primitives` peer. A test pins that
(`test/main-entry-graph.test.mjs` reads the import graph the way a bundler does), and the browser suite loads
the entry in a page whose import map has no wsh at all (`tests/browser/transport-no-wsh.spec.mjs`). So an
application that never uses wsh needs no stub, no alias and no peer: leave `@johnhenry/wsh` uninstalled.

What needs wsh lives behind its own subpath, imported only by code that uses it:

| You use | Import from | Needs `@johnhenry/wsh` |
| --- | --- | --- |
| wsh peer links (`WshPeerLinks`, `WshLink`, `createWshTransportFactory`), `WshPodTransport` | `@johnhenry/browsermesh-transport/wsh` | 0.45 or later, on the first `connect()` / `listen()` |
| wsh services over a mesh channel, the relaying pod (`WshServices`, `WshRelay`, `connectWshServicesOverMesh`, `connectWshServicesViaRelay`) | `@johnhenry/browsermesh-transport/wsh` | 0.50 or later, on first use |
| the in-process test relay (`createInProcessPipeRelay`) | `@johnhenry/browsermesh-transport/wsh-in-process` (Node only) | any wsh with the pipe relay |

`@johnhenry/wsh` is an optional peer (`"*"`: any version satisfies it, so a consumer that pins an older wsh for
another reason does not get a second, nested copy). The floors above are checked when the feature is used, and a
wsh that is missing or too old fails there with a `WshLinkError` whose code is `WSH_UNAVAILABLE`. Importing
`/wsh` never loads wsh: its modules import it lazily with literal specifiers, so a bundler can split it out and a
page that never links over wsh never fetches it. `./wsh-in-process` has only a `node` export condition: a
bundler for the browser cannot resolve it (it fails clearly, instead of pulling wsh's Node-only pipe relay in).

### Moving off the old names (0.10 and earlier)

Up to 0.10 the main entry also re-exported `WshPeerLinks`, `WshLink`, `WshLinkError`, `createWshTransportFactory`,
`rendezvousId`, `initiatorWins`, `resolveCredential`, `LINK_USERNAME_PREFIX`, `usernameForPodId`, `WshServices`,
`servicesRendezvousId`, `WSH_SERVICES_GRANTS`, `wshObjectActionFor`, `connectWshServicesOverMesh`, `WshRelay`,
`WSH_RELAY_PROTOCOL`, `connectWshServicesViaRelay` and `WshPodTransport`. For one release (0.11) they still resolve
from the package root **where the `node` export condition applies** (Node, and a bundler built for Node), so a
Node program keeps working unchanged. Anywhere else (a bundler or import map for the browser, a vendored copy of
`src/`) the root no longer carries them: import them from `@johnhenry/browsermesh-transport/wsh`. The root's
`node` shim is still there in 0.13 and a later release removes it; change the import before then. Everything else on the main entry is
unchanged (`MeshWshBridge`, `encodeFrame`, `FrameDecoder`, `WshFrameError`, `podIdToFingerprint`,
`fingerprintToPodId` and `podIdFromRawKey` stay), and `TransportFactory.create('wsh', { links, peerPodId })` now
builds the link through `links.link(peerPodId)` instead of importing it.

## What `send()` puts on the wire

`RTCDataChannel.send()` and `WebSocket.send()` accept only a string or binary
and quietly turn anything else into the text `"[object Object]"`. Every
transport here therefore sends strings and binary (`ArrayBuffer`, typed arrays,
`Blob`) unchanged and any other value as its JSON text (`encodeWireData()`; it
throws a `TypeError` for `undefined` or a function rather than send the text
`"undefined"`). The receiving side gets a string; a consumer that wants objects
parses it (`@johnhenry/browsermesh-apps`' `ctx.onIncomingData()` does). A custom
`MeshTransport` should follow the same rule.

`WebRTCTransport.send(data, { channel })` takes `'control'` (default) or
`'bulk'` and falls back to control when the bulk channel is not open.

### One transport, one connection

`connect()` and `handleOffer()` resolve when the data channel is open. When a step fails (the signaler throws, the answer cannot be used
or does not come, a second, different answer comes and the channel is not open 2 s later (`error.code` is then `'WEBRTC_TWO_ANSWERS'`), the connection closes (with `'WEBRTC_CLOSED_EARLY'` if that is by itself, within 3 s after the offer or answer of the peer was there)), they reject, the connection is closed and `close` fires; `connect()` can then be called again,
also in the `close` handler.

`handleOffer()` on a transport that is connecting or connected is refused, and the connection it has is left alone. When two pods offer to
each other at the same time (glare), choosing one of the offers is not the transport's job: `HandshakeCoordinator` in
`@johnhenry/browsermesh-core` does it, and gives each negotiation its own transport.

An answer goes to `sendAnswer()` as `{ type, sdp, answers }`: `answers` is the `ice-ufrag` of the offer it is for. Pass it on with the
rest. `connect()` ignores an answer that names another offer, for example one from before the page was reloaded. An answer without
`answers`, from an older release, is taken as before.

### Restarting ICE, and what the signalling must pass on

`reconnect()` gives an offer for the connection that exists. Send it to the peer, give it to `handleOffer()` there, and the answer to
`handleAnswer()` here. **Pass both on as they are, with every field.** `renegotiation` says that the offer is for the existing connection,
`glare` that this side can tell which of two offers counts when both sides make one at once, `answers` which offer an answer is for, and
`repeated` that it was given before. In an offer, `after` names the description of the other side that it was made after, and `sent`
counts how often it was sent: they tell an offer that comes late from one that still waits. Without `glare` each side takes the other for
an earlier release that gives way: when both restart at once, neither does until the offers have been sent three times.

`handleOffer()` and `handleAnswer()` refuse what came late or lost against the own offer. The error has `ignored: true`, and there is
nothing to send back. An offer that comes a second time gets the same answer again. One that was taken for an old one by mistake counts
again when the peer has sent it three times more.

If both sides may restart at once, register `onResendOffer()` (`WebRTCMeshManager` does it for you when `onReconnectOffer()` is used) and
send what it gives. An offer that has waited for more than 5 s then still counts, so signalling that is slower than that works too.

Both sides also need each other's new ICE candidates. When a restart cannot reach the peer, Firefox ends the connection after about 5 s
although the old path still works (seen in 159); Chromium goes on with the old path.

### A new connection that never opens

Rarely, two sides do not connect although all was passed on correctly, so give a dial a time limit and dial again after it. Seen with
plain `RTCPeerConnection`s, without this package, in Playwright's WebKit on Linux: 177 of 92,629, with twelve pairs connecting at a time.
Chromium and Firefox had none. Whether Safari does it was not checked.

### The last message before a close

If the last messages before `close()` matter, wait for the other side's answer to them before you close. A peer that runs in Node with
`node-datachannel` loses messages that are still waiting when the close of the channel arrives. That happens when its event loop is busy
(measured with 0.33.7: a message sent 100 ms before the close, to a receiver that was busy for 300 ms, never arrived), but also when it is
not: with `close()` right after `send()`, the last message was lost in 20 of 300 tries, with 5 ms between them in none of 300. If you
cannot wait for an answer, a pause before `close()` makes the loss rarer, but it is not enough when the receiver is busy for longer.

The sending side loses messages too, in browsers as well: what has not left within the 3 s after `close()` is lost. Most of a large send
right before `close()` arrives in Chromium; up to 0.15.0 only the first messages did (measured: 1 to 5 of 128). Do not
count on it: only the other side's answer says that all has arrived.

## Holding a stream peer to the rules (opt-in)

`StreamMultiplexer` hands every inbound frame to its stream as it arrives and,
by default, checks nothing about what the peer sends: a peer that ignores the
credit it was granted, skips sequence numbers or keeps opening streams past the
limit is simply answered. Pass `maxViolations` (a positive whole number) and the
multiplexer enforces the rules a conforming peer already keeps, counts each
breach, and cuts the peer off once there are more of them than the budget:

```js
const mux = new StreamMultiplexer({ maxViolations: 16 })
mux.onAbuse((reason, count) => link.close())   // called once; every stream is already cancelled
```

Counted (the frame is dropped): data beyond the credit granted for the stream
(`grantCredits()` returns credit as the reader consumes), out of sequence on an
ordered stream, larger than `maxChunkSize`, or beyond `maxStreamSize`; a credit
grant that is not a positive whole number or goes past the credit limit; a
duplicate open, an open past `maxConcurrentStreams` (still refused with
`FLOW_CONTROL`, as before) or announcing more credit than the limit; and a
frame for a stream that does not exist (still answered, as before). After the
budget is spent nothing from the peer is processed or answered. `violations` and
`abused` report the state. Receive-side only: no frame changes, so an older
peer is unaffected, and a peer that keeps the rules is never counted. Off by
default, because an existing peer that overran its credit would start losing
frames.

The credit-window flow control, bounded buffers and violation handling of the
protocol channel (`browsermesh-apps`' `mesh-channel` and `protocol-stream`)
are separate and unchanged. A binary frame format for a raw data channel is not
part of this package.

## Binding a WebRTC connection to the pod identities (opt-in)

Offer and answer travel through signalling, and a server on that path can swap
them. Pass `identity` (a `PodIdentity`) to `WebRTCPeerConnection` (or to
`WebRTCMeshManager`, which hands it to every connection) and each side proves
possession of its pod key, on the control data channel, over a transcript that
contains both pod ids and the DTLS fingerprints of **both** session
descriptions (`identity-binding.mjs`: `extractDtlsFingerprints`,
`bindingTranscript`, `createBindingProof`, `verifyBindingProof`; signed bytes
are `"browsermesh/webrtc-binding/v1\n"` plus canonical JSON, with the signer's
role included so a proof cannot be reflected). The proof carries the public
key, which must hash to `remotePodId`, the pod id claimed in signalling.

- The connection becomes `connected` (and `send()` works) only after the peer's
  proof verified; before that only the proof frame is accepted, and anything
  else is dropped and counted (`droppedUnbound`), except what the peer sends after its proof while that proof is still
  being checked: up to 64 messages are held and delivered in order once it verified, and discarded if it does not.
  `bound` is true afterwards.
- A proof that does not verify (swapped description, key that is not the claimed
  pod, reflected or replayed proof) closes the connection and reports an
  `identity binding failed: <reason>` error through `onError()`;
  `bindingFailure` holds the reason.
- A peer that sends no proof is closed after `bindingTimeoutMs` (default
  10000). With `requirePeerBinding: false` such a peer (an older build) is
  accepted unbound (`bound` stays false), while a proof that fails is still
  fatal. A peer that has proven its key once has to do so on every connection
  that replaces the one it was proven on, also with this option.
- The proof is about one connection. A renegotiation (an ICE restart, a new
  track, in either direction) must name the same DTLS fingerprints as the
  peer's description the connection was set up with, signed or not. One that
  names others is refused: `handleOffer()` / `handleAnswer()` throw,
  `descriptionFailure` is `other-certificate`, and the connection goes on as
  it was. A peer with a new certificate (a page that was loaded again) sends a
  fresh offer, see below.
- Nothing changes without `identity`. An older peer that receives the proof
  frame sees one extra JSON message of type `mesh:bind` on the control channel.
  `createMeshNode()` of `@johnhenry/browsermesh-apps` enables it by default.

### A fresh offer on an open connection

A page that was loaded again sends a fresh offer, for which a new connection is
made. An offer comes through signalling, and a signature on it does not say
when it was made. So the open connection goes on while the new one is made, and
`isOpen`, `send()`, `state` and `bound` are about the open one, until

- the new one has proven the key of the peer (with an `identity`), or
- the new one is open and the one before is dead: its channel is closed, or its
  state is `failed`, or `disconnected` for longer than `disconnectedGraceMs`.
  This is for a peer that proves nothing (no `identity`, or
  `requirePeerBinding: false` and an older peer).

A connection that is not open yet is replaced at once. A signed offer that has
come before replaces nothing, see below.

If the open one closes first, the instance goes on with the new one and
reports no close. A peer that proves nothing and went away without a word (a
crash, a lost network) is therefore back only once this side has noticed that,
about 10 s in Chromium (5 s until `disconnected`, and `disconnectedGraceMs`);
one that proves its key is back at once.

What comes on the new connection before is held (1000 messages, 4 MiB) and
delivered then, in order. A new connection that has not taken over after 30 s,
or fails, or fails the proof, is given up, and the open one is not touched.
`replacing` is a promise for how that ends (`true`: taken over), or `null`.
`onReplaced(cb)` says that it has happened, before anything of the new one is
delivered; `onStateChange()` reports `connecting` and `connected` then, as for
every new connection.

The side that dialled again may use the new connection a moment before the other
one does. With an `identity` it therefore goes on receiving on the connection
before, until the other side closes it or for 2 s, and what that side sends in
between is delivered. Such a message can arrive after the first ones on the new
connection. Nothing is sent on the old connection then, and nothing reports it.
The other side closes it 1 s after its last message there.

A message sent in that moment is still lost:

- if the peers prove nothing (no `identity`);
- if the side that dialled runs 0.20.0 or older: it does not receive on the old
  connection at all;
- if the other side starts to use the new connection more than 2 s after the
  one that dialled;
- in Node, if the event loop of the receiving side is blocked for more than
  about 1 s just then: node-datachannel drops a message that was not delivered
  yet when the close of its channel arrives;
- in Node, if the other side runs 0.21.0 or older: it closes the old connection
  right after its last message, and that one message is lost in about 1 of 40
  new dials under constant sending.

### Signed session descriptions, verified before they are applied

The proof above is checked once the connection is up, so a description the
signalling path changed has already been applied by then. With an `identity`,
every offer and answer this side produces (the first one and an ICE-restart
renegotiation alike) also carries `auth`, a signature made with the pod key
(`signDescription`, `verifyDescription`, `descriptionTranscript`; signed bytes
are `"browsermesh/webrtc-description/v1\n"` plus canonical JSON of the kind,
the signer's and the addressee's pod ids, the SHA-256 of the exact text, its
DTLS fingerprints and, for an answer, the SHA-256 of the offer it answers). A
description that arrives with `auth` is verified against `remotePodId`
**before** `setRemoteDescription` is called; one that does not verify makes
`handleOffer()` / `handleAnswer()` throw (`offer from <pod> refused:
bad-signature`), leaves the RTCPeerConnection untouched, and sets
`descriptionFailure`. `descriptionVerified` is `true` after a verified
description.

- Additive: `auth` is one extra field next to `type` and `sdp`, which an older
  peer ignores; a peer without an `identity` adds nothing. A description that
  arrives **unsigned** (an older peer) is applied and `descriptionVerified` is
  `false`; the proof on the connection still binds it.
- `requireSignedDescription: true` (also accepted by `WebRTCMeshManager`)
  refuses an unsigned description (`unsigned`). Off by default, since it would
  refuse every peer that predates the field. Once a signed description of the
  peer has verified on a `WebRTCPeerConnection`, an unsigned one is refused
  there either way.
- The signalling path must forward the whole description object, not just
  `sdp`; `browsermesh-apps`' signalling channel already does.
- Not covered: freshness. A recorded offer can be sent again to the pod it was
  addressed to. Only its maker can complete the connection, so it cannot take
  the place of the peer, and an open connection stays. But it replaces a
  connection that is not open yet, and a second connection that is being set up
  beside an open one. Each recording can do that only once, as long as the pod
  remembers it; the memory is lost when the page is loaded again. An offer that
  is remembered and would replace something again makes `handleOffer()` throw
  with `ignored: true`. (The offer of the connection that is being made gets
  the same answer again.) This does not stop somebody who has many different
  old offers or sends a very large number of signed offers, nor unsigned offers
  where the peer is accepted without a signature (an earlier release, or
  binding off).

### An offer to a peer that is not known yet

Some signalling picks the peer for you, for example a tracker: you learn who
answered only from the answer. For that there is the open offer:

```js
const conn = new WebRTCPeerConnection({ localPodId, identity, openOffer: true }) // no remotePodId
const description = await conn.createOffer()
const { candidates } = await conn.gatherCandidates()
// ... send { from: localPodId, description, candidates }, and get the same from whoever answers
await conn.handleAnswer(answer.description, { from: answer.from })
for (const candidate of answer.candidates) conn.addIceCandidate(candidate)
```

- `remotePodId` is `null` until an answer is applied, and stays the same after
  that. An answer that is refused leaves the offer open for another one.
- **`from` is only a claim.** Anybody who sees the offer can answer it under
  any pod id. With an `identity` the peer has to prove that pod id on the
  connection, as always. Without one, you do not know who it is.
- The offer carries no `auth`, since that names the addressee. A peer with
  `requireSignedDescription: true` refuses it. The answer is signed as usual.
- The answering side needs nothing special: it reads who offers from the
  message, and gives that as its `remotePodId`.

`gatherCandidates({ timeoutMs = 5000 })` works on every connection, and is for
signalling that takes one message each way. It waits until all ICE candidates
are known and returns `{ candidates, complete }`. After `timeoutMs` you get
those that are known by then, with `complete: false`. They belong to the
description that this side gave out last, also when that is the answer to a
[fresh offer on an open connection](#a-fresh-offer-on-an-open-connection).

### The certificate in use

With `identity`, once the control channel is open the connection also compares
the certificate it actually uses with the fingerprint the peer's own session
description named (the one the proof covers): `remoteCertificateFingerprints(pc,
algorithms)` reads it from `RTCDtlsTransport.getRemoteCertificates()` or, where
that is missing, from the `certificate` entry of `getStats()`, and
`certificateMatches(expected, seen)` compares. A different certificate closes
the connection (`bindingFailure` is `certificate-mismatch`) before it is
reported bound. `certificateCheck` says what happened: `'matched'`,
`'mismatch'`, `'unavailable'` (this browser exposes no certificate, so nothing
was compared; the connection still works and relies on the browser's own DTLS
check), or `null` (off, no identity, or not run yet). `checkCertificate: false`
turns the check off; `requireCertificateCheck: true` also refuses a connection
whose certificate cannot be read (off by default, since it would refuse every
connection in a browser that does not expose it). The check sends nothing, so
an older peer is unaffected. Chromium exposes the certificate through
`getStats()` (checked in the browser tests: `'matched'`); `node-datachannel`
returns an empty buffer and no certificate stats, so it reports
`'unavailable'`; Firefox and WebKit have not been checked here and are expected
to report `'unavailable'` or `'matched'` (their CI legs report, they do not
gate). An empty certificate buffer is treated as "not exposed", never compared.

This is verified here with an in-memory duplex and fixed vectors; it has not
been run over a real `RTCPeerConnection` in a browser (see issue #270).

## ICE servers: none by default, and why

`DEFAULT_ICE_SERVERS` is empty. With no STUN or TURN server a peer gathers
host candidates only, which is enough for two devices on the same network and
contacts nobody. A public STUN server learns the peer's public IP address, and
that it is about to pair with someone, on every connection attempt; a library
should not make that choice for an application, so it is opt-in.

Peers on different networks (behind NAT) usually need a STUN server, and
restrictive NATs need TURN. Supply your own:

```js
const mesh = new WebRTCMeshManager({
  localPodId,
  iceServers: [
    { urls: 'stun:stun.example.com:3478' },
    { urls: 'turn:turn.example.com:3478', username, credential },
  ],
});
```

If you accept the disclosure, `PUBLIC_STUN_SERVERS` is a ready-made public
list (`iceServers: [...PUBLIC_STUN_SERVERS]`). An explicit `iceServers: []`
is honoured as "none". When a connection with no ICE servers fails, a note
explaining the above is logged once per process (through `onLog` if given,
otherwise `console.warn`).

## TURN-only pods: `iceTransportPolicy`

By default a pod that has configured a TURN server still gathers host and
server-reflexive candidates, so its public IP reaches every peer it negotiates
with. To avoid that, pass `iceTransportPolicy: 'relay'`; the browser then
gathers only relayed (TURN) candidates:

```js
const mesh = new WebRTCMeshManager({
  localPodId,
  iceServers: [{ urls: 'turns:turn.example.com:443', username, credential }],
  iceTransportPolicy: 'relay',
});
```

It is accepted by `WebRTCPeerConnection`, `WebRTCMeshManager`, `WebRTCTransport`
(also as `config.iceTransportPolicy`) and `TransportFactory` (a default for the
`'webrtc'` transports it creates), and forwarded verbatim to
`RTCPeerConnection`. `'relay'` with no `turn:`/`turns:` entry in `iceServers`
throws at construction, because relay-only gathering without a TURN server
yields zero candidates and the connection would just hang. Leaving the option
out keeps the browser default (`'all'`).

## When the page goes away: `closeOnPageHide`

In a browser, a WebRTC connection is closed when its page goes away for good: the tab is closed, the page is reloaded, or it
goes to another address (`pagehide`). The peer then hears of it within milliseconds. Otherwise, a tab that is closed in
Chromium counts as connected for up to about 30 s on the other side.

- **On by default**, for `WebRTCTransport`, `WebRTCPeerConnection` and `WebRTCMeshManager`. `closeOnPageHide: false` turns it off;
  `TransportFactory` passes it on to the transports it makes.
- **A page that may come back is left alone.** The browser can keep a page to show it again when the user goes back
  (`event.persisted`). Its connections stay as they are, and the peer hears nothing until ICE gives up.
- **Your page gets no `close` event for it**, so a handler that connects again does not run in a page that is going away.
- **Nothing sent in `pagehide` is sure to arrive.** Send what the peer needs earlier, for example on `visibilitychange`.
- **It does not cover a crash, a lost network or a laptop that is closed.** Those still take until ICE gives up.
- **In WebKit it may do nothing for a closed tab.** `pagehide` was not seen there when the test closed a tab. The peer mostly heard
  of it at once anyway, but with one way of closing (Playwright's `runBeforeUnload`) not within 60 s, with or without this option.

Nothing new goes over the wire: every release of the peer understands it.

## Size-bucket padding and send jitter (opt-in)

A relay that only sees ciphertext still learns exact payload sizes, which for
short agent messages distinguishes message types. Padding rounds each message
up to a bucket size (`padTo()`/`unpad()` in `@johnhenry/browsermesh-primitives`;
default buckets 256 / 1024 / 4096 / 16384 bytes, larger payloads round up to a
multiple of 16384). It is off by default. Hiding sizes from a relay requires
padding *inside* the end-to-end seal:

- **Group-key envelopes** (`@johnhenry/browsermesh-core`):
  `groupKeys.encrypt(bytes, { padding: true })` and
  `groupKeys.decrypt(ct, iv, epoch, { padding: true })`.
- **`WebSocketTransport`** (what talks to a relay): `new WebSocketTransport({ url,
  padding: true })` sends every frame as a binary frame padded to a bucket
  (text and binary round-trip; both ends must enable it) and `jitterMs: 50`
  adds a random 0..50 ms delay to each send, order preserved. A transport-level
  frame is visible to whoever terminates the WebSocket, so on its own this
  hides sizes from network observers, not from the relay; combine it with
  padding inside the seal for relay-blind payloads.

Constant-rate cover traffic is deliberately not provided.

## Sealed peer links over wsh

A mesh link can be a [wsh](https://github.com/johnhenry/wsh) session: key login
in both directions, a host key the dialler pins to the pod id it meant to
reach, a login bound to the connection, and a session sealed end to end so a
relay can neither read nor alter it. A pod's Ed25519 key is its wsh identity
and the pod id a peer claims must be the hash of the key wsh authenticated, so
the sender of every message on a link is that key. **Off by default**; nothing
changes for code that does not ask for it. Design and threat model:
[`docs/design/wsh-peer-link.md`](https://github.com/johnhenry/browsermesh/blob/main/docs/design/wsh-peer-link.md); what is and
is not protected: [`docs/security.md`](https://github.com/johnhenry/browsermesh/blob/main/docs/security.md).

Import the link code from `@johnhenry/browsermesh-transport/wsh` and install the optional peer,
`npm install @johnhenry/wsh` (0.45 or later for links, 0.50 or later for the services; tested against 0.54.1 to 0.62.1; a link ends when it reads the peer's end of stream, so wsh 0.57's half-close rule, which keeps a half-closed gateway connection open until both sides have finished or five minutes pass, does not hold a link open). wsh 0.54 closes a host connection that has not logged in 60 s after the host accepted it. A host half waiting at a relay is accepted long before anyone pairs with it, so from wsh 0.54.1 the link and services accept each waiting half with `waitForPeer` (the half dials with `?paired=1` and wsh counts the 60 s from the relay's paired signal, or from the peer's first byte on a relay that predates the signal): a half that waits is not closed, and a peer that pairs and never logs in is. With an older wsh the hosts for those halves are created with `loginTimeoutMs: 0` instead (a mesh channel keeps wsh's 60 s default either way). It is
imported lazily on the first `listen()` / `connect()`, so a page that never
uses a wsh link loads none of it. See [Bundling for the browser](#bundling-for-the-browser).

Between two browsers neither can listen, so a pod that wants to be reached
waits at its own rendezvous id on a wsh **pipe relay** (a relay that copies
bytes and vouches for nothing; `createPipeRelay` in `@johnhenry/wsh/pipe-relay`)
and a pod that wants to reach it dials that id:

```js
import { PodIdentity } from '@johnhenry/browsermesh-primitives'
import { WshPeerLinks } from '@johnhenry/browsermesh-transport/wsh'

const identity = await PodIdentity.generate()
const links = new WshPeerLinks({
  identity,                                   // or { podId, signer } for a key held elsewhere
  relays: ['wss://relay.example/'],           // pipe relay base URL(s)
  authorize: ({ podId }) => allowed.has(podId), // who may link to this pod. Default: nobody
})
await links.listen()                          // be reachable
await links.connect(otherPodId)               // reach a peer; redialled if the link is lost
links.on('message', ({ from, data }) => { /* `from` is the authenticated pod id */ })
await links.send(otherPodId, { hello: 'sealed' })   // resolves when the stream accepted it
```

**For a `Pod`**: `WshPodTransport` is a `TransportAdapter`, so a `Pod` uses it
unchanged. `from` is set to the authenticated key and a message that names
another sender is dropped.

```js
const transport = new WshPodTransport({ identity, relays, authorize, peers: [otherPodId] })
await pod.boot({ identity, transport })
```

**For `PeerNode`** (mesh-rpc, mesh-sync, mesh-relay and the rest): use
`createMeshNode({ wsh: { relays } })` from `@johnhenry/browsermesh-apps`, or
register the adapter yourself:

```js
negotiator.registerAdapter('wsh', createWshTransportFactory(links))   // endpoint = the peer's pod id
```

### Admitting an unknown peer: `admission` and `{ restricted: true }`

`authorize` normally answers `true`, `false` or `{ expires }`. It may also answer **`{ restricted: true }`**, and the hub
then takes an `admission` option, a seam with `admit({ peerKey, transport, proven, channel })` (`createLinkAdmission()` in
`@johnhenry/browsermesh-apps` is one). A restricted peer is logged in with `endpoint:mesh-admission` instead of
`endpoint:mesh` (the host serves a second endpoint of that name, so wsh's capability check keeps it off the mesh endpoint).
Its link is not a peer: no `peer-up`, no `message`, nothing in `peers()`. Its frames go to the seam, and `channel.adopt()`
promotes it into a normal link. A restricted verdict with no `admission` configured is a refusal (`no-admission`), and a
dialler whose `mesh` endpoint is refused by policy opens `mesh-admission`. Design:
[`docs/design/link-admission.md`](https://github.com/johnhenry/browsermesh/blob/main/docs/design/link-admission.md).

`authorize` is called as `authorize(peer, { restricted: true })`. The second argument is a capability flag meaning "this
transport understands the restricted verdict", and `WshPeerLinks.supportsRestrictedAdmission` is `true`. An authorizer that
can return a restricted verdict should do so only when it was told so: a transport from before this granted a full
`endpoint:mesh` on any truthy verdict, and `createWshAdmissionAuthorize` in `@johnhenry/browsermesh-apps` refuses instead
when the flag is missing. Existing authorizers ignore the extra argument.

### Selection

`'wsh'` is a `TRANSPORT_TYPES` member but is in no default preference order.
Opt in by listing it (`new MeshTransportNegotiator({ preferenceOrder: ['wsh',
'webrtc'] })`) or by requiring it: `new MeshTransportNegotiator({ require: 'wsh'
})`, or `negotiate(endpoints, auth, { require: 'wsh' })`. With `require` only
the wsh adapter is tried and its failure is the failure, **never a fallback to
an unsealed transport**. There is no setting that makes a wsh link plain:
sealing is always on and checked after login.
`TransportFactory.create('wsh', { links, peerPodId })` returns an unconnected
`WshLink`.

### What the link does

- **Frames**: `u32 length | u8 kind | payload` on one named endpoint (`mesh`);
  `maxFrameBytes` (default 1 MiB) is checked on the header, before the payload
  is buffered.
- **Backpressure**: writes wait for the endpoint's credit window; `send()`
  resolves when the stream accepted the frame. Pending sends queue up to
  `maxQueuedBytes` (default 4 MiB), then reject with `WSH_BACKPRESSURE`. A slow
  reader (a handler that returns a promise, or `pause(podId)`) stalls its sender
  at a bounded amount.
- **Simultaneous dial**: if two pods dial each other at once, exactly one link
  survives, the one the lower pod id initiated; nothing is reported as down.
- **Liveness and reconnect**: the wsh client pings and closes on a missed pong
  (`keepAlive`); a kept peer is redialled with backoff (`reconnect`), a refusal
  or host key mismatch stops it.
- **Errors**: `WshLinkError` with a stable `code` (`WSH_HOSTKEY_MISMATCH`,
  `WSH_REFUSED` with `reason`, `WSH_NOT_SEALED`, `WSH_UNREACHABLE`,
  `WSH_SEAL_FAILED`, `WSH_FRAME_TOO_LARGE`, `WSH_BAD_FRAME`, `WSH_BACKPRESSURE`,
  `WSH_CLOSED`, `WSH_UNAVAILABLE`). The listening side gets wsh's `onRefused`
  reasons through the `refused` event (plus `identity-mismatch`).

### Testing without a network

```js
import { createInProcessPipeRelay } from '@johnhenry/browsermesh-transport/wsh-in-process'
const env = await createInProcessPipeRelay()      // wsh's real pipe relay, in this process
new WshPeerLinks({ identity, relays: ['wss://relay.invalid'], WebSocket: env.WebSocket, authorize })
// env.recorded holds every byte the relay copied; env.tap can alter them; env.dropAll() ends every pipe
```

It is a separate subpath, with only a `node` export condition, because it imports wsh's pipe relay, which has a
Node-only listener a browser bundle must not follow.

### Bundle size

Measured with esbuild (minified, browser, code splitting, `@johnhenry/browsermesh-primitives`
external), size of what is added:

| | raw | gzip |
| --- | ---: | ---: |
| a page that imports only `MeshTransportNegotiator` / `WebSocketTransport` (no wsh link): added to the main chunk | +0.56 kB | +0.16 kB |
| a page that imports `WshPeerLinks`: the link code in the main chunk | 21.1 kB | 7.8 kB |
| lazy, dialling role (`@johnhenry/wsh` client): shared wsh core + client | 170.6 kB | 52.8 kB |
| lazy, listening role (`@johnhenry/wsh/memory`): shared wsh core + host | 237.4 kB | 74.5 kB |
| lazy, both roles | 259.2 kB | 82.9 kB |
| lazy, only where WebCrypto has no ML-KEM (`@noble/post-quantum`) | +19.2 kB | +7.6 kB |

The wsh chunks load on the first `connect()` / `listen()`; a page that never
links over wsh never fetches them. These are one-off measurements of wsh 0.45.0,
not a budget this repository enforces.

## API

Every export, with its kind, signature and source file, is listed in the [generated API index](https://github.com/johnhenry/browsermesh/blob/main/docs/api/transport.md).

The package root exports these modules:

| Module | Key Exports |
|--------|-------------|
| transport | `MeshTransport`, `MockMeshTransport`, `MeshTransportNegotiator` |
| websocket | `WebSocketTransport`, `WebRTCTransport`, `WebTransportTransport`, `NATTraversal`, `TransportFactory` |
| wire-data | `encodeWireData`, `isWireNative` |
| webrtc | `WebRTCPeerConnection`, `WebRTCMeshManager`, `WebRTCTransportAdapter` |
| webtransport | `WebTransportBridge`, `WebTransportAdapterFactory` |
| relay | `MeshRelayClient`, `MockRelayServer` |
| gateway | `GatewayNode`, `GatewayDiscovery`, `RouteTable` |
| streams | `MeshStream`, `StreamMultiplexer` |
| cross-origin | `CrossOriginBridge`, `CrossOriginHandshake`, `RateLimiter` |
| wsh-bridge | `MeshWshBridge` (syncs a `WshKeyStore` with a `MeshIdentityManager`; the link layer does not use it) |
| wsh-frames | `encodeFrame`, `FrameDecoder`, `WshFrameError`, `DEFAULT_MAX_FRAME_BYTES` |
| wsh-links (subpath `@johnhenry/browsermesh-transport/wsh`) | `WshPeerLinks`, `WshLink`, `WshLinkError`, `createWshTransportFactory`, `rendezvousId` |
| wsh-services (subpath `/wsh`) | `WshServices`, `servicesRendezvousId`, `WSH_SERVICES_GRANTS` (a stock wsh client may use a pod's objects and MCP tools: off by default, permitted only by the registry; needs `@johnhenry/wsh` 0.50 or later; see `docs/design/wsh-services-on-a-pod.md`) |
| wsh-relay (subpath `/wsh`) | `WshRelay`, `connectWshServicesViaRelay` |
| wsh-pod-transport (subpath `/wsh`) | `WshPodTransport` (a `Pod` `TransportAdapter`) |
| wsh-in-process (subpath `@johnhenry/browsermesh-transport/wsh-in-process`, **Node only**) | `createInProcessPipeRelay` (tests and examples) |
| channel-relay | `ChannelRelay` (without a `bcName` it uses the BroadcastChannel `browsermesh-relay` and also the earlier default, `clawser-relay`, so pages on older releases still hear it; the earlier name will be dropped in a later breaking minor) |

`@johnhenry/browsermesh-transport/wsh` re-exports every `wsh-*` module above (the two that need no wsh as well).
See [Bundling for the browser](#bundling-for-the-browser).

## TypeScript

No bundled declarations: the package has no `types` entry, so TypeScript reports the module as untyped (implicit `any`) unless you declare it yourself.

## Provenance

Extracted from an earlier monorepo, where it was published to npm unscoped as `browsermesh-transport@0.1.0` (2026-07-17). This is its first release as part of the `@johnhenry/browsermesh` monorepo; the version restarts at `0.0.0` per family convention.

## License

MIT

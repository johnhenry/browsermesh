# Egress Wisp: the Wisp protocol over the egress channel, to a granted provider

Status: **Built** (`@johnhenry/browsermesh-egress`, since 0.4.0). Approved (comment on #488); implemented for [#487](https://github.com/johnhenry/browsermesh/issues/487) in `@johnhenry/browsermesh-egress` behind the relay policy format's field names. Since [#490](https://github.com/johnhenry/browsermesh/issues/490) it runs on the shared core, `@johnhenry/wsh/wisp`. Written
2026-12-12 against `main` (`@johnhenry/browsermesh-egress` 0.3.4, `@johnhenry/browsermesh-apps` protocol channel and stream
layer) and `@mercuryworkshop/wisp-js` 0.5.4. It builds on two wsh designs:

- the shared relay policy format, [johnhenry/wsh#364](https://github.com/johnhenry/wsh/issues/364) (design PR
  [johnhenry/wsh#365](https://github.com/johnhenry/wsh/pull/365): `spec/relay-policy.md`, `$defs/streamRules`);
- the transport-neutral Wisp core and its guard, [johnhenry/wsh#363](https://github.com/johnhenry/wsh/issues/363) (design PR
  [johnhenry/wsh#366](https://github.com/johnhenry/wsh/pull/366): `spec/wisp-core.md`).

Statements about today's code were checked in the files named. Everything else is a proposal.

## 0. The short version

1. **Framing:** a Wisp session is **one egress stream pair** on the existing `egress` protocol channel, opened by a new request
   method `wisp`. That is the same pattern as a UDP flow, but each frame carries a 4-byte length and one Wisp frame. It stays
   protocol `egress` version 1 (the change is additive, as `fetch` and `udp` were). It is not a data channel per session and
   not a new protocol.
2. **Backpressure, from the top down:** Wisp CONTINUE per Wisp stream (client to provider); the session's `down` stream
   credit, playing the part of `bufferedAmount` (provider to client); the stream layer's 256 KiB window per stream; the mesh
   channel's link credit; and at the bottom the data channel. The WebRTC sender does not read `bufferedAmount` today; that is
   a separate fix, proposed below.
3. **Off by default, twice:** the provider offers Wisp only when its operator configures it, and each grant opts in
   (`wisp: true` or a block in `grants.json`; the scope `egress:wisp:open` in the registry). Without the opt-in, `wisp` is
   refused `wisp-not-granted`.
4. **Peers and destinations stay as they are:** the grant's `peer` (a pod id, the channel's verified key) names who. **Every
   Wisp CONNECT needs the same TCP grant a `connect` needs** (exact, any-port, a set, or a wildcard with wide mode
   acknowledged), so Wisp changes the carrier, not what a peer may reach.
5. **Policy:** `grants.json` gains a provider-level `wisp` block and a per-grant `wisp` block, both #364's `streamRules`
   (`ports`, `udp`, `addresses`, `caps`). The stricter value of each field wins. Mail ports and UDP 53 stay refused, and Wisp
   streams are public addresses only.
6. **Docs say plainly:** the provider sees, and could alter, plain traffic; only TLS inside the stream protects it; the provider
   learns every destination.

## 1. What exists today

- **Egress v1** (package README, "Wire"): a protocol channel `egress` with requests `connect`, `resolve`, `fetch`, `udp`,
  `ping` and the notification `end`. A TCP connection is two protocol streams, `down` (provider to consumer, opened before the
  answer) and `up` (consumer to provider, opened after it). A UDP flow is the same pair carrying datagram frames (a 2-byte
  length, then the payload; `wire.mjs` `encodeDatagram`, `createFrameReader`).
- **Grants are registry scopes** (`egress:tcp:<host>:<port>:connect`, `egress:udp:...:send`, `egress:dns:<name>:resolve`,
  `egress:http:...:fetch`, `egress:set:<name>:...`). The provider checks them in `authorise()` (`provider.mjs`), and refuses a
  wildcard grant `wide-not-acknowledged` unless the operator wrote `wide: { acknowledge: 'any-public-address' }`.
  `blockedPorts` (25, 465, 587) and `blockedUdpPorts` (53) apply to every grant.
- **The command's `grants.json`** (`src/cli/args.mjs`): `{ grants: [{ peer, scopes, expiresAt? }], sets?, limits?,
  blockedPorts?, blockedUdpPorts? }`. An unknown key is refused, wide mode is flags only, and a pod id must be a pod id.
- **The channel underneath** (`browsermesh-apps`): the mesh channel has a 4 MiB credit window per link and carries bytes base64
  inside JSON envelopes (`mesh-channel.mjs`). The stream layer (`protocol-stream.mjs`) gives each stream its own window (256
  KiB by default; egress sets `limits.streamWindowBytes`), returned as the reader consumes, so a stalled stream holds neither the
  link nor the other streams.
- **The WebRTC transport** (`browsermesh-transport/src/webrtc.mjs`) opens a control channel, a bulk channel, and extra named
  channels on request (`openChannel(name)`, label `mesh-x:<name>`). No source file in the transport reads `bufferedAmount`.
- **An older Wisp in this repository** (removed since, #519): `browsermesh-transport/src/wisp-client.mjs` and `wisp.mjs`. Its framing is not the Wisp
  protocol's (its CONNECT payload is `host NUL port`, and its close reasons are `0x00`-`0x05` where the protocol uses
  `0x41`-`0x49`), so it cannot talk to a standard Wisp client or server. This design does not use it (open question 7).

## 2. Channel framing

### Options

| | (a) A data channel per Wisp session | (b) A new protocol `wisp`, frames as raw channel messages | **(c) An egress stream pair per Wisp session (chosen)** | (d) No wire change: translate Wisp to `connect` in the page |
| --- | --- | --- | --- | --- |
| What crosses the link | Wisp frames as binary data channel messages, as over a WebSocket | each frame one `{ $p: 'wisp', b }` message | a `wisp` request, then frames with a length prefix on a `down`/`up` stream pair | ordinary egress `connect` streams |
| Carriers | direct WebRTC only | every carrier of the protocol channel | every carrier of the protocol channel, including the wsh peer link of #485 | every carrier |
| Authorisation | a second path outside the channel: no `protocol:egress:open`, no registry re-check per message | a second protocol to grant and keep in step with egress's grants | egress's own: `protocol:egress:open`, re-checked on every message, plus the opt-in and the TCP grants | egress's own |
| Accounting, keep-alive, revocation, audit | rebuilt | rebuilt | egress's own | egress's own |
| Backpressure | `bufferedAmount` directly | the link's credit only: one stalled session can fill the link | a window per session (the stream layer), so a stalled session holds nothing else | per stream |
| Envelope cost | none (binary) | base64 in JSON | base64 in JSON | base64 in JSON |
| Who enforces Wisp caps (streams per session, per host) | provider | provider | provider, through #363's guard | nobody (the provider sees only connects) |

### Decision: (c)

- One authorisation path. The opt-in, the TCP grants, wide mode, `allowFrom`, `deny`, `verifyRequest`, revocation and expiry
  are all checked where they are checked today, against the channel's verified peer.
- It runs wherever the egress channel runs, so it needs nothing extra when #485 lets a provider be reached over a wsh peer link.
- The stream layer gives each session its own window, which is exactly the isolation a multiplexed Wisp session needs.
- It is the house pattern: a UDP flow is already "a request, then a stream pair of length-prefixed frames".

What it costs: the base64-in-JSON envelope (about a third more bytes on the link), and two layers of flow control (CONTINUE
inside stream credit). If measurements show the envelope matters, (a) can be added later **as a carrier negotiated inside the
`wisp` request** (`carrier: 'datachannel'`, direct WebRTC only), keeping authorisation in the egress channel (open question 1).
(d) is rejected because the provider would never run the shared guard or the shared policy (#363, #364), Wisp's own caps could
not be enforced, and every page would carry its own translation layer.

### Wire (additive to protocol `egress` version 1)

```
request  wisp   { cid, hops: 0, nonce?, sig? }
                -> { ok: true, maxFrameBytes, bufferFrames } | { ok: false, code, budget?, detail? }
stream   meta { cid, kind: 'down' }   provider -> consumer, opened BEFORE the answer
stream   meta { cid, kind: 'up' }     consumer -> provider, opened after the answer
         each stream carries frames: a 4-byte big-endian length, then one Wisp frame (maxFrameBytes at most, 65536 by default)
         the Wisp session starts with the provider's frames (v2 INFO, then CONTINUE), exactly as over a WebSocket
notify   end    { cid, reason }       provider -> consumer, before it aborts a session it ended (revoked, killed, idle, budget)
```

- `cid` is the consumer's, as for `connect`. `hops: 0` keeps "no chaining". `nonce` and `sig` are signed like other requests
  (`signedRequestBytes` with `form: 'wisp'`, and no host or port).
- A frame length of 0 or above `maxFrameBytes` ends the session (`bad-frame`).
- **Compatibility:** an older provider answers `wisp` with method-not-found, and the consumer reports `provider-no-form`, as it
  does for `fetch` and `udp`. An older consumer never sends `wisp`. The protocol version stays 1. A test pins 0.3.4's messages
  and runs against the published 0.3.4 in both directions, as the 0.1.1 and 0.2.0 compatibility tests do.

### Inside the session

The provider runs a Wisp server session, wsh#363's `createWispServer`, over `framedStreamTransport` (the stream
pair). Each Wisp CONNECT goes through the guard (section 3.3). The page runs any Wisp client it likes through a
WebSocket-shaped object (section 6), because a Service Worker cannot intercept a WebSocket and existing Wisp clients expect one.

## 3. Backpressure: CONTINUE, stream credit and `bufferedAmount`

From the top down, one direction at a time.

**Client to provider (the page uploads).**

1. **Wisp CONTINUE, per Wisp stream.** The provider grants each TCP stream `bufferFrames` DATA frames (64 by default, sent in
   the `wisp` answer and in the session's first CONTINUE). It counts a frame consumed when the destination socket's write
   completes, and sends the next CONTINUE once half the grant is consumed. A destination that stops reading therefore stops
   that one Wisp stream within one grant, without stalling the others. A client that sends past its grant gets the stream closed
   `0x49`.
2. **The session's `up` stream.** The provider reads `up` only as fast as it routes frames, so a provider that has queued
   `maxQueuedBytes` (16 MiB) for a session, and half as much again beside it, stops returning credit, and the page's writes
   wait. In between it still handles CONNECT and CLOSE, and data for destinations with nothing waiting (#553).
3. **The link and the data channel**, below (shared with the other direction).

**Provider to client (the page downloads).**

1. **`down` credit plays the part of `bufferedAmount`.** In #363's transport interface, `framedStreamTransport.bufferedAmount`
   is the number of bytes waiting on the `down` stream's write promise, and the stream layer resolves that promise only when
   the page has granted credit. The provider reads destination sockets only while that is below `highWater` (1 MiB), and pauses
   all of the session's sockets above it, resuming them round-robin on drain. A page that stops reading stops every destination
   of that session within the 256 KiB stream window plus `highWater`.
2. **The stream window** (256 KiB per stream) and **the link window** (4 MiB per peer) bound what is in flight.

**Under both: the data channel's own `bufferedAmount`.** The mesh channel sends a frame whenever it has link credit, and the
WebRTC transport hands it to `RTCDataChannel.send` without looking at `bufferedAmount`, so up to one link window can sit in the
browser's SCTP send buffer. That is bounded (4 MiB), but it adds latency and memory for every protocol, not only Wisp. Proposal:
a separate issue for the transport to hold frames above a `bufferedAmount` high-water mark and resume on `bufferedamountlow`.
Wisp does not depend on it (open question 2).

**In the page.** The WebSocket-shaped object the page's Wisp client uses reports, as its own `bufferedAmount`, the bytes it has
queued for `up` that the stream layer has not taken yet. A Wisp client that watches `bufferedAmount` (most do) slows down on its
own, and CONTINUE does the rest.

**UDP** streams in a session have no CONTINUE, as the protocol says. They keep egress's UDP rules: datagrams over the rate, over
the size or over the reply credit are dropped and counted.

## 4. The grant opt-in, and how a grant names its peer

### Off by default, at two levels

1. **The provider.** Wisp is offered only when the operator gives `createMeshEgress` a `wisp` option, or when the command's
   file has a `wisp` block or any grant with `wisp`. Otherwise `wisp` is answered `not-offered`, as `fetch` is without an
   `exchange`.
2. **Each grant.** A peer may open a session only if it holds the scope **`egress:wisp:open`**. The command grants it for a
   grant with `wisp: true` or a `wisp` block. A peer without it is refused **`wisp-not-granted`**, after `protocol:egress:open`
   and before anything else. That refusal is a new code, a clear reason as the issue asks; it reveals that the provider speaks
   Wisp, which the method-not-found of an older provider reveals as well. A holder of only a wildcard grant (`egress:*`, `*`) is
   refused `wide-not-acknowledged` unless wide mode is on, as for every other form.

The opt-in is a registry scope, not only a file field, so an embedder that grants live (without the command) can grant and
revoke it, give it an `expiresAt`, and have `recheck()` end a session whose opt-in is gone (`revoked`).

### Who: the grant's `peer`

A grant names its peer by pod id: the SHA-256 of the peer's Ed25519 key, base64url. That is the same hash as a wsh fingerprint,
so it is #364's `allowedKeys`. The provider compares it with the protocol channel's **verified** peer, never with a field of a
message. `allowFrom` and `deny` narrow as they do today. A `wisp` block never names a peer: #364's `streamRules` has no
who-fields, and the schema refuses them there.

### Where: the grant's TCP and UDP scopes

**A Wisp CONNECT is authorised exactly like a `connect` request** with the same host and port: `authorise(peer, host, kind,
port, 'connect')`, meaning an exact grant, an any-port grant, a set, or a wildcard grant with wide mode acknowledged. Then the
operator's `deny`, the blocked ports, the address guard and the budgets apply. So:

- `wisp: true` adds **no** destination. A peer that holds `egress:wisp:open` and `egress:tcp:registry.npmjs.org:443:connect`
  reaches `registry.npmjs.org:443` over Wisp, and nothing else.
- "The internet on 443 for this container" is `egress:tcp:*:443:connect` with `--wide --acknowledge-wide any-public-address`,
  as it is today for `connect`. Wisp never becomes a way around wide mode.
- A Wisp UDP stream needs `udp: true` in the effective block, an `egress:udp:...:send` scope for the destination, and a
  provider `dialUdp`. Port 53 stays refused (name lookup is `resolve`, with its own grant and rate).
- Hosts follow egress's destination rules: lowercase DNS names and canonical IPv4 literals. An IPv6 literal or a legacy IPv4
  spelling is closed `0x41` before any rule is asked.
- **A guest that connects by address** (it resolved the name itself) is the case `connectByResolvedAddress` exists for: the
  session rides the consumer's own link, so the provider's memory of what its own lookup returned on that link applies to Wisp
  CONNECTs as to `connect`. Wisp has no lookup frame, so the page answers its guest's DNS through `link.lookup` (`egress:dns:`
  grants); a Wisp UDP stream to port 53 stays refused.

## 5. The policy-format extension of `grants.json`

```json
{
  "wisp": { "ports": [443], "caps": { "total": 64, "perClient": 16 } },
  "grants": [
    {
      "peer": "<the consumer's pod id>",
      "scopes": ["egress:tcp:registry.npmjs.org:443:connect", "egress:dns:registry.npmjs.org:resolve"],
      "expiresAt": "2027-01-31T00:00:00Z",
      "wisp": { "caps": { "perClient": 8, "bytesPerConnection": 268435456, "idleTimeout": 120 } }
    },
    { "peer": "<another pod id>", "scopes": ["egress:tcp:deb.debian.org:80:connect"], "wisp": true }
  ]
}
```

- **Top-level `wisp`** (optional): the provider's ceiling, a #364 `streamRules` block (`ports`, `udp`, `addresses`, `caps`).
  Absent, it is #364's defaults: ports 80 and 443, UDP off, public only, the default caps.
- **`grants[].wisp`** (optional): `true` (the ceiling as it is) or a `streamRules` block that narrows it for that peer. Absent
  means no Wisp for that grant: this is the opt-in.
- **Combining:** for each field the stricter value wins. Ports are the intersection, with the mail ports removed. UDP only when
  both say `true`. Addresses are `["public"]`, the only value. Each cap is the smaller of the two. `caps.total` means something
  only provider-wide, so in a grant block it is refused (exit 2, saying why); that is one answer to #364's open question 6.
- **With the existing limits:** each Wisp stream is also a connection for egress's budgets (`maxConnectionsPerConsumer`,
  `maxConnections`, `connectRate`, `maxBytesPerConsumer`, and `maxBytesPerConnection` and `maxDurationMs` per stream). So a peer's
  open Wisp streams are at most `min(perClient, maxConnectionsPerConsumer)`, and Wisp opens no hole in a budget. New limits:
  `maxWispSessionsPerConsumer` (2), `wispBufferFrames` (64), `maxWispFrameBytes` (65536), `maxWispQueuedBytes` (16 MiB).
- **Validation:** a block that does not validate against #364's `streamRules` (an unknown field, a who-field, a zero cap, a bad
  range) refuses the file at start, as an unknown key does today. Egress's own parser says why, as it is
  what a page can load, and the core's parser reads the rules a session runs under; both run `spec/relay-policy.vectors.json`'s `streamRules` vectors from the `@johnhenry/wsh` dev dependency.
- **The library:** `createMeshEgress({ wisp: { rules, rulesFor(podId) } })`. `rules` is the ceiling and `rulesFor` returns a
  peer's block (or `true`). The command builds both from the file. The opt-in itself is the registry scope (section 4).
- **`--dry-run`** says it in sentences: "`<peer>` may open Wisp sessions (at most 8 streams, 256 MiB per session, two idle
  minutes); each stream needs a TCP grant: registry.npmjs.org:443. This machine sees, and could alter, what is not encrypted
  inside those streams."

## 6. The page side

```js
const link = await connectEgress(...)
const socket = await link.wisp({ signal })   // a WebSocket-shaped object: binaryType, readyState, send, close, bufferedAmount,
                                             // onopen/onmessage/onclose/onerror and addEventListener; protocol 'wisp-v2'
```

- For a Wisp client that accepts a socket object, pass `socket`. For one that only takes a URL, `wispWebSocketClass(link)`
  returns a constructor that ignores the URL and opens a session, to hand to the client in place of `WebSocket`.
- One `link.wisp()` is one session. Its streams are the client's, and it ends with the link, a revocation, `stop()`, or an idle
  session.

## 7. Docs: the provider sees, and could alter, plain traffic

The README's "What running a provider means for you" gains this item, and the Wisp section and `docs/security.md`'s egress
row say the same:

> **With Wisp on for a peer, you carry its raw TCP streams, and you see, and could alter, everything that is not encrypted
> inside them.** Wisp gives the peer a socket, not privacy from you. For a plain protocol (HTTP on port 80, an unencrypted
> database or mail protocol) your machine reads, and could change, every byte in both directions. Only TLS, or other
> encryption the peer runs inside the stream, protects the contents from you. Even then you learn every destination it
> connects to (name or address, and port), when, and how much it sends. The audit records destinations, never contents.

And for the page author, in the consumer section:

> **The provider sees, and could alter, plain traffic.** Use TLS inside the stream for anything that matters. Even with TLS,
> the provider learns every destination you connect to, when, and how much you send.

## 8. Relation to #485, #483, and the wsh designs

- **#485 (reach the provider over a wsh peer link, `--wsh-relay`).** A Wisp session is a stream pair on the egress protocol
  channel, so it rides whatever carries that channel: WebRTC today, the wsh peer link when #485 lands, with no Wisp-specific
  work. Over a peer link the bottom layer is a relay's WebSocket rather than a data channel, and its backpressure is the
  relay's (`bufferedAmount` against the pipe relay's high-water mark). This is the main reason for choosing (c) over a data
  channel per session.
- **#483 (egress grants run wsh's hostport vectors as a stricter host class).** Wisp CONNECT hosts go through the same grant
  matcher as `connect`. When #483 makes that matcher run wsh's vectors as egress's declared class (no suffix wildcards in
  grants, no IPv6, `*` only with wide mode acknowledged), Wisp follows with no change. #364's `destinations` field is not used in
  egress (destinations are scopes), so its host class and egress's never meet in one file.
- **wsh#363 (the core).** Built (#490): the frames, the session and the guard are the core's. Egress keeps the transport
  (`framedStreamTransport`) and a layer that runs one core guard per peer, with egress's grants in `authorizeDestination`, its
  budgets in `reserve` and its checked dial in `dialHost`. The core comes in through the `./node` entry, so a page's entry has no
  wsh. The `@johnhenry/wsh` peer floor is 0.70.0 (`dialHost` came with 0.69.0).
- **wsh#364 (the format).** Section 5 is the egress side of its `streamRules`, and its mapping table is #364's
  "How it maps to browsermesh-egress's `grants.json`".

## 9. Test plan

In `packages/browsermesh-egress/test/wisp*.test.mjs` (`node:test`, in memory, the provider and consumer over a real protocol
channel and stream layer), unless said otherwise.

**Required by #487:**

- a granted peer opens a session and moves data; a peer refused by `allowFrom`, and a peer with no grant at all;
- **off by default:** a provider with no `wisp` option answers `not-offered`; a grant without the opt-in is refused
  `wisp-not-granted`; a peer holding only a wildcard grant without wide mode is refused `wide-not-acknowledged`;
- a Wisp CONNECT with and without a TCP grant for that host and port (`no-grant` becomes `0x48`); a set grant; a wildcard grant
  with wide mode;
- ports inside and outside the effective block (the intersection of ceiling and grant); 25, 465 and 587 refused whatever is
  listed;
- private, loopback, link-local and metadata targets refused, as literals and as names that resolve to them; a name that resolves
  public then private on a second lookup (one lookup, the checked address dialled); IPv6 literals and legacy IPv4 spellings
  `0x41`;
- UDP refused unless the block, a UDP scope and `dialUdp` all allow it; UDP to port 53 always refused;
- each cap: `perClient` (over two sessions), `total`, `streamsPerConnection`, `bytesPerConnection`, `perHost`, and the idle cut
  for a stream and for an empty session (injected clock); the existing budgets counting Wisp streams;
- the kill switch: `stop()` and the indicator's stop end every session and stream (`end` notification, then the streams), and a
  revoked opt-in or TCP grant ends them `revoked` on `recheck()`.

**Framing and backpressure:** a zero-length or oversized frame ends the session; a page that stops reading pauses the destination
within the stream window plus `highWater`; a destination that stops reading stops CONTINUE and so the client within one grant; a
client that ignores its grant gets `0x49`; one stalled session does not stall another on the same link; memory bounds asserted.

**Compatibility:** the published 0.3.4 consumer against the new provider and the reverse (method-not-found becomes
`provider-no-form`; nothing new is sent to an older peer); 0.3.4's messages pinned.

**Policy file:** `grants.json` with top-level and per-grant blocks (valid, invalid, a who-field in a block, `caps.total` in a
grant block, an unknown field); `--dry-run` sentences; the `streamRules` vectors from wsh.

**Interoperability:** a Wisp client built on wisp-js's codec in the page, through `link.wisp()`, against the provider, v2 and v1,
4 MiB each way with every byte checked.

**Real peers and browsers:** `test/real-peer/` (node-datachannel, serialised as the other real-peer suites), a Wisp session over
real WebRTC moving 4 MiB each way; `tests/browser/egress.spec.mjs` extended with a page whose Wisp client goes through
`wispWebSocketClass(link)` to a Node provider, in Chromium, Firefox and WebKit.

**Docs:** the README scopes table gains `egress:wisp:open` (its `docs.test.mjs` checks that table), the defaults table gains the
new limits, and `docs/security.md`'s status facts are refreshed.

## 10. Questions the design asked

Settled by the approval on #488 and the implementation; the egress README has the built defaults.

1. **Framing:** an egress stream pair per session (this design), with a data channel carrier negotiated later only if the
   envelope cost is measured to matter, or a data channel per session from the start?
2. **`bufferedAmount` in the WebRTC transport:** file the transport fix (hold frames above a high-water mark, resume on
   `bufferedamountlow`) as its own issue now?
3. **The opt-in scope name:** `egress:wisp:open`, or something else (`egress:wisp:session`)?
4. **Wisp streams count against egress's existing budgets** (this design), or only against the Wisp caps?
5. **`caps.total` in a grant block:** refused (this design) or ignored with a warning? (The same question is #364's open
   question 6.)
6. **Defaults:** `maxWispSessionsPerConsumer` 2, `wispBufferFrames` 64, `maxWispFrameBytes` 64 KiB, `maxWispQueuedBytes` 16 MiB?
7. **The older `wisp-client.mjs` / `wisp.mjs` in browsermesh-transport,** whose framing is not the Wisp protocol's: deprecate them,
   fix them to the protocol, or leave them and say so in that package's README? (Deprecated in #489, removed in #519.)

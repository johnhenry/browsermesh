# Tracker rendezvous: two pods meet through a WebTorrent tracker

Status: **Partly built**, approved, off by default. For [#506](https://github.com/johnhenry/browsermesh/issues/506). Done: steps 1
and 2 of section 9, the open offer and `gatherCandidates()` in `browsermesh-transport` and `createMeshNode({ rendezvous })` in
`browsermesh-apps`. Open: a run in real browsers, and with other trackers. Written 2026-12-23 against `main` (`@johnhenry/browsermesh-apps`
0.30.4, `@johnhenry/browsermesh-transport` 0.13.4) and `bittorrent-tracker` 11.2.3, the reference tracker, which is in the
development tree through the devDependency `webtorrent`.

Statements about today's code and about the reference tracker were checked in the files and tests named. Everything else is
a proposal. Two spike tests back the checked statements and are cited by name below:

- `packages/browsermesh-apps/test/tracker-rendezvous-spike.test.mjs` (in `npm test`): plain WebSockets against a local
  `bittorrent-tracker` server;
- `packages/browsermesh-apps/test/real-peer/tracker-rendezvous-spike.test.mjs` (in `npm run test:real-peer`): two real WebRTC
  peers that link through that tracker.

Their helpers (`test/helpers/tracker-rendezvous-spike.mjs`) are test code, not an API.

## 0. The short version

1. **What it is:** an opt-in second carrier for the WebRTC offer and answer. Two pods that share no browsermesh signalling
   server announce to the same WebTorrent tracker under the same topic, and the tracker relays one offer and one answer
   between them. `mesh-dht.mjs` says today that a rendezvous from nothing "is infrastructure this repo does not have"; a
   tracker is that infrastructure, run by someone else or self-hosted.
2. **Where it lives:** `createMeshNode({ rendezvous: { tracker, topic } })` in `browsermesh-apps`. No new export in
   `browsermesh-discovery`: a tracker carries session descriptions, which is signalling, and signalling and the identity
   binding live in apps.
3. **Trust is unchanged.** The tracker is a carrier that may read, drop, replay or swap what it relays. The identity
   binding (`webrtcIdentityBinding`, each side proves its pod key over the DTLS fingerprints) is the anchor, exactly as with
   a signalling server. A peer met this way is a stranger to the registry: default deny, or held by link admission.
4. **Two legs, no trickle.** The tracker gives an offer one answer and nothing after it. Each side gathers its ICE
   candidates first and sends them with its description.
5. **Sealed by default.** The description and candidates are sealed under a key derived from the topic and carried in the
   `sdp` field. The tracker sees an info hash, addresses and opaque strings.
6. **Every member offers; a member answers only an offer meant for it** (section 4), and announces `stopped` once linked.
7. **One thing the code cannot do yet** (section 5): an offerer does not know who will answer, and `WebRTCPeerConnection`
   needs the peer's pod id when it is constructed. The proposal is an additive "open offer" in `browsermesh-transport`.
   This is the main point for the owner.

## 1. Topic, info hash, peer id

- A node joins a **topic**: any string (a realm id, a room name, a shared secret).
- `info_hash = first 20 bytes of SHA-256("browsermesh-topic-v1" || 0x00 || UTF-8(topic))`. The domain string keeps a topic
  from ever equalling a real torrent's info hash. Pinned in the spike: topic `realm-test-topic` gives
  `0a69aed78d84cd6867468361c22aa057edc7a4dd`.
- `peer_id`: 20 random bytes, new for every tracker session and never derived from the pod id, so a tracker cannot link
  two sessions of one pod by it.
- The tracker and anyone who scrapes it can see the info hash. Anyone who can guess the topic can compute it, join, and
  derive the seal key (section 3). So a topic that is meant to be private must be unguessable: at least 128 bits of
  randomness, or a low-entropy secret passed through a slow KDF first. Proposal: `topic` is used as given, and the
  documentation says this; a `topicFromPassphrase(passphrase, salt)` helper (PBKDF2 through `@johnhenry/keyvault`, which
  core already depends on) is a follow-up, not part of the first slice.

Checked: the reference tracker refuses an `info_hash` or `peer_id` that is not 20 bytes with a `failure reason`, and members
of another info hash are handed nothing (unit spike).

## 2. The exchange

The WebSocket tracker protocol, as the reference server implements it (`bittorrent-tracker/server.js`,
`_onWebSocketRequest`, read for this note):

- A member announces `{ action: 'announce', info_hash, peer_id, event, numwant, offers: [{ offer: { type, sdp }, offer_id }] }`.
- The tracker picks up to `offers.length` **other** members of the swarm at random and sends each **one** of the offers, with
  the offerer's `peer_id`.
- A member answers with `{ action: 'announce', info_hash, peer_id, to_peer_id, offer_id, answer: { type, sdp } }`, and the
  tracker sends that to `to_peer_id`.

There is no third message: no way to send a candidate after the answer. So:

- The **offerer** creates its connection and offer, waits for ICE gathering to finish (bounded: proposal 5 s, then it sends
  what it has), and sends `{ description, candidates }` as one payload.
- The **answerer** applies the offer and the candidates, creates its answer, gathers the same way, and sends
  `{ description, candidates }` back.
- The offerer applies the answer and the candidates. From here it is an ordinary connection: the data channel opens, the
  identity binding runs over it, and the session is adopted the way an inbound signalled session is.

Checked on two real peers (real-peer spike): the link opens, both sides report `bound`, and after both announce `stopped`
and the tracker is shut down a message still crosses. In that run the sealed offer was 2075 characters with 5 host
candidates and the sealed answer 2143.

`WebRTCPeerConnection` has no "gathering finished" signal today (its `onIceCandidate` drops the end-of-candidates event),
so the spike waits until no candidate has arrived for 300 ms. The implementation should wait on
`icegatheringstatechange` instead; that is a small additive change in `browsermesh-transport`.

With the default `iceServers` (none) a pod gathers host candidates only, which is enough on one machine or one LAN. Two
pods on different networks need STUN or TURN servers from the caller, as with a signalling server today.

## 3. The seal

By default the payload is sealed and the result goes in the `sdp` field:

```
key     = HKDF-SHA-256(ikm = UTF-8(topic), salt = empty, info = "browsermesh-topic-v1 seal") -> AES-256-GCM
box     = "bm1." + base64url(nonce(12) || AES-GCM(key, nonce, JSON(payload), aad = info_hash || leg))
leg     = "offer" | "answer"
payload = { v: 1, from: <pod id>, to?: <pod id>, ts: <ms>, description: { type, sdp, ... }, candidates: [...] }
```

- `aad` ties a box to its topic and to its leg: an answer cannot be replayed as an offer, or into another topic.
- `from` is the sender's pod id. It is a claim until the identity binding proves it; it tells the receiver which key the
  binding must verify.
- `ts` lets a receiver drop a box older than a few minutes (proposal: 2 minutes either way), which bounds what a tracker
  gains by replaying one.

What the seal is for: the tracker, and anyone watching it, sees neither SDP nor candidates (so no LAN addresses and no DTLS
fingerprints). What it is not: authentication. Every holder of the topic can open and make boxes. Who a peer is comes from
the binding; what it may do comes from the registry.

`seal: false` sends the description JSON in the clear, for a tracker that insists on real SDP. Then the tracker and every
member see each other's candidates, and the documentation must say so.

Checked (unit spike): the reference tracker passes the `sdp` string through byte for byte on both legs. It does not look
inside: a 48 KiB string, text that is not SDP, and every UTF-16 code unit below 0x800 arrive as sent. A box with one
character changed, a box for another topic or info hash, and a box for the other leg do not open.

Not checked: any other tracker. A tracker that parses or length-limits `sdp` would break the sealed form; the option above
is the fallback, and section 7 lists a run against other trackers before this is called built.

## 4. Who offers, who answers

Checked (unit spike), all on the reference tracker:

- The tracker, not the offerer, picks the recipients: with two offers and two other members each gets a different one;
  with one offer and two other members exactly one gets it. The offerer is never handed its own offer.
- An offer announced while nobody else is in the swarm is **dropped**, not kept for the next arrival. So it is the later
  arrival's offer that reaches the member already there.
- Seeder or leecher makes no difference to this tracker (`left: 0` to `left: 0` is relayed). Other trackers may never
  hand a seeder to a seeder; not checked.
- `stopped` takes a member out: it is handed no more offers.

Proposed rules:

1. **Every member offers.** Every announce carries up to `maxOffers` fresh offers (proposal: 3; the reference client caps
   itself at 5 and the reference server at 82). Members announce as leechers (`left: 1`), the case every tracker serves.
2. **A member answers an offer only if it is meant for it**, which means all of:
   - it opens under the topic key as an `offer` (or parses, with `seal: false`) and `v` is known;
   - `from` is not this pod, and `ts` is fresh;
   - `to` is absent, or is this pod's id;
   - this pod is not already linked to `from`, and is not already negotiating with it through this carrier or the
     signalling server. If both sides have offers in flight to each other, the existing glare rule decides (the lower pod
     id's offer wins, `webrtc-negotiator.mjs`), so the two carriers cannot produce two links.
   Anything else is dropped without an answer and without an error: the tracker sent it, nobody is to blame.
3. **An unanswered offer expires** (proposal: 50 s, the reference client's figure) and its connection is closed. Inbound
   half-open connections are already bounded (`maxHalfOpenInbound`, `halfOpenTimeoutMs`).
4. **`stopped` once linked.** When the node holds `until` links made through the tracker (proposal: default 1, since one
   link into a mesh is enough for discovery and relay to find the rest), it announces `stopped` and closes the socket.
   It re-announces only if it falls below `until` again.
5. **The tracker's pace is the pace.** The node re-announces at the `interval` the tracker returns, never sooner than
   `min interval`, backs off exponentially on a `failure reason` or a closed socket, and uses a new `peer_id` for a new
   session.

Public trackers apply their own limits (members per address in a swarm, announces per minute, a minimum interval). None
was measured for this note; rule 5 is the behaviour that respects them without knowing them.

## 5. Open point: the offerer does not know who will answer

Decided and built: option A below. An open offer is not signed, since a signature would have to name the peer. So a peer with
`requireSignedDescription` refuses it; the proof on the connection is what counts. The text below is from before.

Checked in `packages/browsermesh-transport/src/webrtc.mjs`: `WebRTCPeerConnection` takes `remotePodId` in its constructor
and it cannot be changed; a signed offer names it (`signDescription({ kind, peerPodId: remotePodId, ... })`); and the
binding proof names the offerer's and the answerer's pod ids. `WebRTCMeshManager.connectToPeer(remotePodId)` is keyed by it
too.

Under a tracker the offerer learns its peer only when the answer arrives (`from`, inside the seal). The real-peer spike
steps around this: the test tells the offerer the answerer's pod id. A real member cannot know it.

Options:

- **A. An open offer in `browsermesh-transport` (recommended).** A connection may be created with no `remotePodId`; it is
  set exactly once, from the answer's `from`, before the answer is applied. The binding then runs as today and names both
  pod ids, so the trust anchor is unchanged: a tracker that swaps descriptions still fails the proof. Additive (a new
  option; existing callers always pass `remotePodId`), a minor of transport, and apps raises its transport floor.
  A signed offer cannot name a peer it does not know: an open offer would be signed over the info hash instead, or
  `requireSignedDescription` would be refused together with `rendezvous`. That choice is the owner's.
- **B. Known peers only.** `rendezvous: { tracker, topic, peers: [podId] }`: the node offers only to pod ids it was given,
  with `to` set. No transport change. But the tracker still picks who receives each offer, so in a swarm of n an offer
  reaches its target with probability 1/(n - 1); it works for two pods that already know each other's ids and not much
  beyond.

Recommendation: A, with B's `peers` filter kept as an option on top (a node may want only certain peers). B alone could
ship first as a slice, since it needs nothing from transport.

Second, smaller point: `createMeshNode` throws without `signalingTransport` today (`mesh-bootstrap.mjs`). A node that has
only a tracker needs `signalingTransport` to become optional when `rendezvous` is given. Additive.

## 6. The option

```js
const node = await createMeshNode({
  rendezvous: {
    tracker: 'wss://tracker.example',   // or an array; required
    topic,                              // required; see section 1 for what makes it private
    seal: true,                         // default
    maxOffers: 3,                       // per announce
    until: 1,                           // links through the tracker before `stopped`
    peers: undefined,                   // optional: answer and offer only for these pod ids
    onEvent: (event) => {},             // announced, offer-dropped (with the reason), linked, stopped, tracker-error
  },
  iceServers: [...],                    // as today; needed across networks
})
node.rendezvous.status()                // { state, links, lastAnnounce, lastError }
await node.rendezvous.stop()
```

Off unless given: a node without the option opens no socket to any tracker and announces nothing. The module is imported
lazily (`await import()`), so a node without the option does not load it. It uses the platform `WebSocket` (browsers, Node 22 and later) and WebCrypto only: no new
dependency, and not the `webtorrent` or `bittorrent-tracker` client. `createLeanMeshNode` does not get the option in the
first slice.

A session made this way reaches the node as an inbound WebRTC session does today (`adoptIncomingSession`), with
`transport: 'webrtc'` and the binding's verdict. With `admission` or `realm` given, the peer is decided or held by link
admission before it is adopted, as any other inbound WebRTC peer is.

## 7. What the tracker and others can see or do

| Who | Sees | Can do | What stops it mattering |
| --- | --- | --- | --- |
| The tracker | each member's IP address and port, the info hash, `peer_id`s, when members come and go, the size of each box | drop, delay, replay or swap offers and answers; lie about the swarm | the binding (a swapped description fails the proof); `ts` (replay); nothing stops a tracker from refusing service |
| The tracker, with `seal: false` | all of the above, and every SDP and candidate | the same | the binding still holds; privacy of candidates is gone |
| Anyone who scrapes the tracker | that an info hash has members, and how many | join, if they can guess the topic | an unguessable topic |
| Anyone who knows the topic | every box they are handed: pod ids, candidates, fingerprints | offer and answer as themselves | the registry: a linked stranger has no grant (default deny), or is held and dropped by link admission |
| A member | the candidates of the members it is paired with | nothing more than any peer | as for any WebRTC peer |

The tracker learns which addresses share a topic. That is inherent in using one, and the documentation must say it
plainly next to the option.

## 8. Test plan

Done, as spikes (section 0 names the files):

- the info hash derivation, pinned; the seal opening only for its topic, info hash and leg;
- the reference tracker passing opaque strings, picking recipients, dropping a lone offer, honouring `stopped`;
- two real peers linking through it with the binding verified, and the link outliving the tracker.

For the implementation, tests first:

1. Two `createMeshNode({ rendezvous })` nodes with no shared signalling link through a local tracker; each side's session
   reports the binding verified (issue #506, first "done when").
2. A tracker that swaps a description for an attacker's is detected: the existing binding test
   (`tests/browser/webrtc-binding.spec.mjs`'s attacker), with the tracker as the carrier (second "done when").
3. A tracker that alters, replays (stale `ts`) or misdirects (`to` another pod) a box: no answer, an `offer-dropped` event
   with the reason, no link, no error thrown.
4. Both members offering at once to each other: one link, by the glare rule.
5. Off by default: a node without the option opens no socket (a tracker that counts connections sees none).
6. `stopped` after `until` links; re-announce after a link is lost; the tracker's `interval` honoured; backoff after a
   `failure reason`.
7. With `admission`: a stranger from the tracker is held and dropped at the deadline.
8. The open offer in transport (section 5, A): unit tests for the late pod id (set once; a second answer from another pod
   refused), and a real-peer run.
9. A real-browser spec: two pages, a tracker double on the harness server, under the strict policy.
10. Before the status here says Built: a manual run against at least two other tracker implementations, recorded in this
    page, since everything above is the reference server.

## 9. Order of work, after approval

1. Transport: the gathering-finished signal, and the open offer (section 5, A). Minor.
2. Apps: `src/tracker-rendezvous.mjs` (the tracker socket, the seal, the rules of section 4) and the `rendezvous` option,
   with tests 1 to 7. Minor; raises the transport floor.
3. The browser spec (test 9), the documentation (the option, and section 7's table in `docs/security.md`), an example.
4. Test 10, then the status line.

## 10. For the owner

- Section 5: the open offer (A), known peers only (B), or both. And what `requireSignedDescription` means for an open offer.
- Section 1: is "the topic is used as given, and must be unguessable to be private" acceptable for the first slice, with
  the passphrase helper later?
- Section 4: the defaults (`maxOffers: 3`, `until: 1`, offers expire after 50 s, `ts` window of 2 minutes).
- Section 3: sealed by default with `seal: false` as the escape, as approved on the issue; say if the escape should not
  exist at all.

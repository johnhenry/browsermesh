# Changelog

## 0.22.1

### Patch Changes

- cda34d7: A connection no longer ends for good when a peer dials a third time while its second connection has opened and the proof of the other side's identity on it is still being checked. Until now the second one was closed for the third, although the other side could already be on it and have closed the first. Both are now kept until one of them has proven itself; there are never more than three connections at once (#772).
- 8db142c: `WshPeerLinks.disconnect()` reports `peer-down` at once also if the peer has just left and a dial to it is still out.
- 1a33cbf: `WshPeerLinks`: when two pods dial each other at the same time, `peer-up` is reported once. It could come twice, without a `peer-down` between them. In a rarer case `peer-down` came although the peer was connected. And after `disconnect()`, `peer-down` no longer waits for a dial that is still out.

## 0.22.0

### Minor Changes

- 3be3de0: `WebRTCPeerConnection` limits the named channels that the peer opens: 256 at the same time, and only with names that `openChannel()` allows. A channel beyond that is closed at once; the connection and the other channels go on. The new option `maxPeerChannels`, also of `WebRTCMeshManager`, sets another number.

### Patch Changes

- 11be83b: `WebRTCPeerConnection.openChannel()` no longer throws "already open" for a name whose channel the other side has just closed.
- 193dd29: When the peer dials again on an open connection, the last message sent on the connection before is no longer lost in Node. That connection was closed right after it, and node-datachannel drops a message that was not delivered yet when the close of its channel arrives. It is now closed 1 s later. The side that sends needs this version. The README lists when a message can still be lost.
- 6f0e9ae: README: in Node, a message sent right before `close()` can be lost also when the receiver is not busy. Wait for an answer to it before you close. Also: a new connection can rarely stay unopened in WebKit on Linux, so a dial needs a time limit.
- cdaeee4: `WebRTCPeerConnection.openChannel()` now also works on the side that answered. Before, the side that made the offer never saw such a channel, nor what was sent on it. The fix is on the side that made the offer, so that side has to update: a peer on 0.21.0 or earlier that made the offer still does not see a channel that this version opens, and the sender gets no error.
- e692d5c: `WebRTCPeerConnection.reconnect()` returns `null` while an offer of the peer is being answered, as documented. Before, it could reject with the browser's `InvalidStateError` in that moment.
- 6e595b4: `WebRTCPeerConnection.reconnect()` waits until 200 ms after this side has answered an ICE restart of the peer. In Firefox, a connection that restarted again at once was often ended.
- 11be83b: When a peer that has dialled again restarts ICE at the moment when its new connection takes the place of the one before, `handleOffer()` answers that restart. Before, it could reject with "Superseded" or "Cannot answer a renegotiation offer", and the restart was lost until the peer tried again.
- 93ab6f3: With an `identity`, a signed offer that has come before no longer takes the place of a connection that is being made: `handleOffer()` throws with `ignored: true`. The offer of the connection that is being made gets the same answer again. The README says what a recorded offer can and cannot do, and that `createMeshNode()` uses identity binding by default.

## 0.21.0

### Minor Changes

- db18b20: A fresh offer for a WebRTC connection that is open no longer ends that connection at once. It goes on until the new one has proven the identity of the peer or, for a peer that proves nothing, until the open one is dead. New on `WebRTCPeerConnection`: `replacing`, a promise for whether the new connection takes over, and `onReplaced()`. `abandonOffer()` now also goes back to the connection before when the offer was answered but led to no connection. `@johnhenry/browsermesh-apps` reports `peer:transport-restart` only once the new connection is in use. Update both packages together: an earlier `browsermesh-apps` on the new transport can report the restart too early. With an identity, the side that dialled again goes on receiving on the connection before until the other side closes it, for 2 s at most, so that nothing sent in between is lost; such a message can arrive after the first ones on the new connection. Nothing changes in what goes over the wire, and peers on earlier versions connect as before.

### Patch Changes

- 7c006b3: `gatherCandidates()` right after an ICE restart, by `reconnect()` or in the answer to one of the peer, waits for the new candidates. It could return those from before the restart, with `complete: true`. After `abandonOffer()` it gives those of the connection that is in use again. (#766)

## 0.20.0

### Minor Changes

- 5e94c98: A page that goes away for good (closed, reloaded, another address) now closes its WebRTC connections, so its peers hear of it at once. Before, a tab closed in Chromium counted as connected for up to about 30 s on the other side. A page that the browser may keep and show again is left alone.

  It is on by default. `closeOnPageHide: false` (`WebRTCTransport`, `WebRTCPeerConnection`, `WebRTCMeshManager`, `TransportFactory`) or `webrtcCloseOnPageHide: false` (`createMeshNode()`) turns it off. Nothing changes on the wire. A message that a page sends in its own `pagehide` handler may be lost with the connection: send it earlier, for example on `visibilitychange`.

- 17ec93e: `WebRTCPeerConnection` can make an offer before it is known who will answer, for signalling that picks the peer, such as a tracker: `openOffer: true` instead of `remotePodId`, and then `handleAnswer(answer, { from })`. The peer still has to prove its pod id on the connection. New for signalling that takes only one message each way: `gatherCandidates()` waits for all ICE candidates. Nothing changes for connections that do not use them, except that `handleAnswer()` with a `from` other than `remotePodId` is refused. (#506)

## 0.19.0

### Minor Changes

- bb3a609: **Breaking:** `WispTransport` is removed, with the `wisp-client.mjs` module behind it. It was deprecated in 0.14.0. It used its own framing and never spoke the standard Wisp protocol. For the real protocol use [Wisp in `@johnhenry/browsermesh-egress`](https://github.com/johnhenry/browsermesh/blob/main/docs/guide/egress.md#wisp), or `@johnhenry/wsh/wisp`.

## 0.18.1

### Patch Changes

- 1082344: WebRTC with node-datachannel: when `createOffer()` began while `reconnect()` was still making its offer, and was then given up with `abandonOffer()`, `reconnect()` returned `null` from then on, so there was no ICE restart until a new dial. It gives out that offer now. (#735)
- a0d29be: WebRTC: `reconnect()` works again after signing its offer had failed, and an offer of the peer that cannot be used no longer makes this side forget a restart that is still to go out. In both cases it returned `null` until a new dial. (#740)

## 0.18.0

### Minor Changes

- 79d2057: WebRTC: when a node that is connected dials the same peer again and that dial gets no answer, it can send on the connection from before again. Until now `sendTo()` threw until another dial had worked. `WebRTCPeerConnection` has a new method for this, `abandonOffer()`: it gives up the offer of `createOffer()` and puts the open connection from before back in use. `sendTo()` prefers a session with a transport to one that a failed dial left without. The fix in `apps` needs this version of `transport`. (#715)

## 0.17.2

### Patch Changes

- 653aec3: WebRTC: a connection that is open, and on which the proof of the peer's identity is still being checked, is no longer closed when this side makes two more offers just then. The peer counted itself as closed for good. (#701)

## 0.17.1

### Patch Changes

- 4fc48c1: WebRTC: when two connected peers both dial each other again at about the same time, the connection before the new one stayed open on both sides, and nothing closed it. `createOffer()` still leaves that connection for what the peer sends until it answers; it is closed now when the new one is open, or with the whole connection. At most one is kept. What the peer sends on it until then is delivered (with an `identity` it was dropped, and now it counts if the peer had proven its id there), and when the peer closes it, that no longer counts as an error or the end of the new one. (#701)

## 0.17.0

### Minor Changes

- 2418fb2: `WebRTCPeerConnection.createOffer({ replace: true })` closes the attempt before it if that never opened. Without the option nothing changes: the earlier RTCPeerConnection stays until the peer lets go of it.

  Of two fresh offers of one peer that arrive together, the later one is used. They are checked side by side, and the earlier one could take its place when its signature took longer to check; the peer was then left with an answer to an offer it had given up.

## 0.16.4

### Patch Changes

- 00dd74f: A page that is reloaded while it dials no longer uses the answer to the offer from before the reload: `WebRTCTransport` puts the `ice-ufrag` of the offer into its answer (`answers`), and `connect()` ignores an answer that names another offer. Before, that dial needed at least 2 s more and a second offer. Peers on an older release work as before. Signalling of your own should pass the whole answer object on, not only `type` and `sdp`.
- 980fbe9: `meshctl` says which signalling server or relay it could not reach, and what the relay did (no connection, or the code and reason it closed with). When the signalling server cannot be reached the command now ends: before, it went on connecting in the background and never exited, and it waited without end for a server that accepts the connection and says nothing. An error without a message no longer gives an empty reason.
- e39a832: `meshctl` refuses a `--signaling` or `--relay` address with a wrong scheme or a `#` part as a usage error (exit 2) that names the option, as `--wsh-relay` did for a wrong scheme. Usage errors about a server address name only its scheme and host.

## 0.16.3

### Patch Changes

- 843a053: A dial connects when the connection of the side that answers closes by itself before its answer is sent, whichever side dials.

  The side that offered waited for that answer until the dial timed out. Now the other side tells it which offer failed (`SignalingClient.sendOfferFailed()` and `onOfferFailed()`), and it offers once more at once. `offeredIceUfrag` of a `WebRTCTransport` names the offer that it sent.

- 2eba6ba: An ICE restart offer that arrives with a wrong `after` or `sent` no longer makes the receiver refuse the right one for good: it counts again after the peer has sent it three times.
- 28f469c: `WebRTCPeerConnection`: an ICE restart offer that the signalling delivers twice, or late, no longer ends the connection in Firefox.

  - `handleOffer()` gives the same answer again for the offer it answered last (with `repeated: true`), and refuses an older one: the error has `ignored: true`, and there is nothing to send back. It took both for new offers.
  - `handleAnswer()` refuses an answer to an earlier offer in the same way. Answers say in `answers` which offer they are for.
  - Offers say in `after` which description of the other side they were made after, and in `sent` how often they were sent. So an offer that the peer has given up is recognised, and one that only overtook an answer is not refused for good.
  - When both sides restart at once and the signalling takes more than 5 s each way, one of the two offers is still used if `onResendOffer()` is registered. `WebRTCMeshManager` registers it once `onReconnectOffer()` is used. Without it an offer counts as lost after 5 s, as before.
  - After an offer that cannot be applied, the answer to the own offer is still accepted.

  The signalling has to pass on every field of an offer and an answer; the README says what they are for.

- 9a07419: `WebRTCPeerConnection.reconnect()` in Node works on the side that answered the connection, and always settles.

  `createOffer()` of `node-datachannel` never settles on that side, so `reconnect()` stayed open for good, and every later one there declined. Now the offer is made. When the peer's offer comes while the own one is made, `reconnect()` resolves with `null` at once. Nothing changes in browsers.

## 0.16.2

### Patch Changes

- e982c27: `WebRTCPeerConnection` and `WebRTCTransport`: a remote ICE candidate over 4096 characters (as JSON) is not held until its description lands. A usual one has a few hundred.
- b9339b5: `WebRTCPeerConnection`: an ICE restart that both sides start at the same moment ends with one of the two offers, not with two answers that fit neither.

  In Firefox the connection died of that. Both sides compare the two offers: one is kept, and the other side takes it and answers. `handleOffer()` refuses the peer's offer when the own one is kept; the error has `ignored: true`, and there is nothing to send back. An offer from an earlier release gives way, as that release always takes the offer it gets.

  An offer that has no answer is given out again: by `WebRTCMeshManager.onReconnectOffer()` one second after the peer's was ignored (for a single connection: `onResendOffer()`), and by `reconnect()` after five seconds. Until now `reconnect()` declined for good then.

## 0.16.1

### Patch Changes

- f59e1b0: `WebRTCPeerConnection`: ICE candidates of a renegotiation that arrive before its offer or answer wait for it.

  Candidates often overtake the description they belong to. Those of a new connection were held until it came; those of an ICE restart (`reconnect()`) went to the browser at once. Firefox refuses them, and when restarts followed each other quickly the connection could fail or go silent. Now a candidate whose ICE user name is not in the description that the connection has waits for the next one.

- 8173e5c: `WebRTCPeerConnection.addIceCandidate()`: a candidate that arrives after the connection has closed is ignored (`false`) instead of throwing.

  Code that calls it in a message handler without `try`/`catch` met an uncaught error then. Before the first offer it still throws, as documented; the negotiator of `browsermesh-apps` now logs that as `webrtc-negotiator:ice-add-failed`.

## 0.16.0

### Minor Changes

- 32120b8: A `PeerNode` session says whether the peer has proven its identity, and a transport that cannot carry a session leaves none.

  - `getSession()`, `listSessions()`, `sessionsFor()` and the third argument of `onIncomingData()` callbacks have `identityProven`. It is `true` for a wsh link and for a WebRTC connection whose peer has signed for it, else `false`. It only informs. It needs this release of the transport package too; with an older one it is `false`.
  - `WebRTCTransportAdapter` and `WshLink` have `provenPodId`, and `adoptIncomingSession()` takes `identityProven` from a caller that has checked the peer itself.
  - `adoptIncomingSession()` and `connectToPeer()` give an error for a transport that is closed already. Before, its session stayed active for good.
  - When a transport throws while the node starts to listen to it, no session stays, and the peer is not left as connected.

### Patch Changes

- a77a5b1: `WebRTCPeerConnection` with an `identity`: what a peer has proven counts for the one connection it was proven on.

  - A renegotiation offer, and the answer to one, must name the same DTLS fingerprints as the peer's description the connection was set up with. One with others is refused (`handleOffer()` and `handleAnswer()` throw, `descriptionFailure` is `other-certificate`), and the connection goes on as it was. ICE restarts and new tracks keep the certificate, so nothing changes for them. A peer that starts over sends a fresh offer, as before, and proves its key again.
  - Once a signed description of the peer has verified, an unsigned one is refused on that connection, also without `requireSignedDescription`. Your signalling must forward the whole description object, as the README says.
  - When an offer replaces a connection, a check of the connection before it that is still running no longer has an effect on the new one. A `handleOffer()`, `createOffer()` or `reconnect()` whose connection was replaced meanwhile rejects, with `superseded: true` on the error; in browsers it could wait for ever.
  - With `requirePeerBinding: false`, a peer that has proven its key once has to do so again on every connection that replaces that one. So on the same `WebRTCPeerConnection` object it cannot go back to a transport before 0.6.0.
  - A session description with a fingerprint line that cannot be read counts as one without a fingerprint.

  Without an `identity`, only the third point changes something.

- eb1f9e3: `CrossOriginHandshake.initiate()` takes the origin as a URL too, for example `https://a.test/`. Before, the slash at the end made it time out, although the other side had answered. Something that names no one origin (`'*'`, `'null'`, `'a.test'`) now gives an error at once instead of a timeout. `registerPeer()` does both since 0.15.0.
- 4556b24: A time in milliseconds that is longer than a timer can wait (2147483647 ms, about 24.8 days) no longer takes effect at once.

  Timeouts, grace times, idle limits, retry delays and intervals such as `stop({ graceMs })`, `requestTimeoutMs`, `connectTimeoutMs` and `idleMs` were given to `setTimeout()` as they are, and a timer that is too long fires after 1 ms. They now wait as long as a timer can. Options that take `Infinity` work with it where they fired at once before; options that refuse it still do.

## 0.15.2

### Patch Changes

- 0b5ddfd: README: what has not left within the 3 s after `close()` of a WebRTC connection is lost, on the sending side and in browsers too.

## 0.15.1

### Patch Changes

- df0d7f8: `WebRTCTransport` and `WebRTCPeerConnection`: `close()` now reaches the peer also when a packet is lost. Before, the connection was dropped at once, its close went out one time only, and without it the peer noticed after 20 to 40 s. Now the connection below stays until the peer has let it go, at most 3 s (the whole 3 s when both sides close at the same moment). For the caller nothing changes: the transport is closed at once and takes no more messages. A Node process can take up to 3 s longer to end by itself after a `close()`.
- 7cbe8b8: README: wait for an answer to the last message before you `close()` a WebRTC connection. A busy peer in Node can lose what was sent right before the close.

## 0.15.0

### Minor Changes

- 26a59b2: `CrossOriginBridge` takes an answer only from the window that it asked, at the origin of the peer; from a target that is no window, only at the origin of the peer. Request ids are random. `CrossOriginHandshake.initiate()` takes the acknowledgement only from the window it was sent to. `registerPeer()` takes the origin of a URL (`https://a.test/` is `https://a.test`) and refuses what names no one origin: `'*'`, `'null'` (the origin of every sandboxed frame without `allow-same-origin`), and text that is no URL. `createInPageDriver()` sends to a pod only while its frame or window is at the origin of `podUrl`.
- 62c44da: `WebRTCTransport`: `connect()` and `handleOffer()` reject when the connection fails or is closed before the data channel opens. Before, they never settled, although the transport's state was already `closed`. A handshake no longer loses an answer that arrives before `sendOffer()` returns, a data channel that arrives before `sendAnswer()` returns, or candidates that arrive before the remote description (up to 256 are held). `open` fires once per connection.

  `close` is fired after the old connection is gone, so its handler can call `connect()` again.

  If you call `connect()` or `handleOffer()` without awaiting it, handle its rejection: an unhandled one ends a Node process.

- 17eab7e: `WebRTCTransport` no longer gets stuck. When a step of the handshake fails (the signaler throws, the answer cannot be used or does not come), the promise rejects with that error, the connection is closed, `close` fires, and `connect()` works again.

  `handleOffer()` on a transport that is already connecting or connected now rejects and leaves the connection alone. Before, it put an open transport back to `connecting` and never settled. After a close, it makes a new connection.

### Patch Changes

- a377290: `CrossOriginBridge.send()` rejects when the other side answers with an error that is not a text. Before, it never ended.
- 09e614c: `HandshakeCoordinator.connectToPeer()` connects when the first answer it gets belongs to an earlier offer, for example because the page was reloaded while that answer was on its way. Before, the dial failed 2 s after the right answer had come, and only the next one connected. Now the same dial sends a new offer then, as long as its `timeout` has not passed; from the second time on after a random pause of up to 3 s, so that two tabs with the same id do not keep offering in step. For this, `WebRTCTransport.connect()` rejects with `error.code` `'WEBRTC_TWO_ANSWERS'` in that case. The messages are unchanged. The repair needs this release on both sides.
- e9fe12b: `HandshakeCoordinator`: a side that closes a connection and dials again at once connects. Before, its message could arrive before the close, was ignored, and the dial timed out after 30 s. The other side now remembers the message and announces it as `incoming` when it learns that the peer closed, so an offer can be announced twice. After a close of its own it drops what it remembered.

  An offer that comes while another offer of the same peer is being answered no longer ends that handshake at once: the handshake gets 400 ms. When its ICE is connected by then, it gets one second, or on a slow network six times as long as ICE took, up to 3 s. So a peer whose page reloads during a handshake can wait that much longer for its new connection: up to one second on a fast network, up to 3 s on a slow one. When the signalling server vouched for the sender of the first offer and not of the new one, the wait is up to 3 s. Offers without a usable SDP are refused, offers that were already replaced are ignored, and a peer gets at most four new connections per second, for its newest offer. With a signalling server that neither stamps nor checks who sends (`sourceVerified` is missing), somebody who sends offers under a peer's id from before a dial can keep that dial from connecting: with an offer about every 400 ms or faster on a fast network, and with fewer on a slow one.

  `WebRTCTransport.connect()` rejects 2 s after a second, different answer if the data channel has not opened by then. Before, it waited until the connection failed, about 40 s. A `close` callback of `WebRTCTransport` gets `{ local }`: true when `close()` was called on this side. `getStats().iceState` is the state at the time of the call, and `getStats().iceConnectedMs` is how long ICE took on the side that answered.

- 4a4f2fc: `HandshakeCoordinator.connectToPeer()` tries once more when a new connection closes by itself right after the answer. This happens rarely with `node-datachannel`. Before, the dial failed, or waited until its timeout. The new attempt uses the time that is left of the dial. `WebRTCTransport` marks such an error with `code: 'WEBRTC_CLOSED_EARLY'`. Both packages are needed for it. With an older release on the other side, such a dial can fail at its timeout instead of at once.

  `onIncomingConnection()` can be called twice for one peer in this case. Count connections at the `connected` event.

## 0.14.0

### Minor Changes

- 7264eff: New `sendBuffer` option on `WebRTCPeerConnection`, `WebRTCMeshManager` and `WebRTCTransport`, off by default: `{ highWaterMark, lowWaterMark?, maxQueuedBytes? }` (bytes). With it, `send()` hands a frame to a data channel only while that channel's `bufferedAmount` is at or below `highWaterMark`; later frames are held in order on this side and sent when the channel fires `bufferedamountlow` (`bufferedAmountLowThreshold` is set to `lowWaterMark`, default 0). Each channel (control, bulk, named) has its own queue, `queuedSends` reports `{ frames, bytes }` still held, and `maxQueuedBytes` makes `send()` throw `Send queue full` instead of holding more. Frames still held when a channel closes are lost with it, as frames in the SCTP send buffer are. Without the option nothing changes: every frame goes straight to `RTCDataChannel.send()`.
- 4dcfca9: **Breaking:** the deprecated `clawser_debug` localStorage key no longer turns on the debug log of caught errors. Set `browsermesh_debug` to `'true'` instead. The `clawserDebug` global, an alias of `browsermeshDebug`, is removed too, and `browsermeshDebug.disable()` no longer clears the old key.
- faf9777: The default BroadcastChannel name of `ChannelRelay` is now `browsermesh-relay`. Until a later breaking minor drops the earlier default, `clawser-relay`, a relay without a `bcName` sends and listens on both, so pages on this release and pages on an earlier one still hear each other, and each message is delivered once. `relay.config.bcName` reads `browsermesh-relay`.

  Nothing changes for a relay that passes a `bcName`: it uses that one channel. If you pass `'clawser-relay'` yourself, or open a `BroadcastChannel` with that name to talk to a relay, change it to `browsermesh-relay` once every page you talk to runs this release or a later one. The copy a relay sends on the earlier channel has an extra field, `alsoOn`.

### Patch Changes

- e391d96: Documentation only, no behaviour change.

  - discovery: the README says `MeshFetchRouter` answers `mesh://` and `*.mesh.local` on the app's own origin (addressing, not isolation) and points to serving an untrusted peer's site from a separate origin.
  - apps: the README's contents list names every section.
  - meshctl: the README no longer says both that `--wsh-relay` was run against a deployed relay and that it was not; the automated tests use the in-process relay, and the one deployed run was manual.
  - transport: the two module rows that sat outside the API table are back in it, and the note about the root's `node` shim says it is still present in 0.13.
  - egress: "the example below" now points at the example, which is above.
  - apps, discovery: source comments no longer cite a file path on a development machine.

- 7bb9128: `WispTransport` is deprecated. It, and the `wisp-client.mjs` module behind it (`WispClient`, `WispStream`, the frame helpers and constants), use their own framing, not the standard Wisp protocol, and nothing in browsermesh uses them. Nothing changes in this release: the export is still there and behaves as before, now marked `@deprecated` in the source and in the README. It will be removed in a later breaking minor. For the real protocol use `@johnhenry/browsermesh-egress` (Wisp sessions) or `@johnhenry/wsh/wisp`.

## 0.13.4

### Patch Changes

- 31e4c2c: Documentation: each README links the generated API index for its package, which lists every export with its kind, signature and source file. The `browsermesh-netway` module comment now imports from the scoped package name.
- 7c9490e: Documentation and metadata. Each README now follows one order (what it is, Install, Quick start, guides, API, TypeScript, Provenance, License) and has a quick start that runs as written. `kernel` and `netway` now declare their existing `index.d.ts` through `types` and an exports `types` condition, so TypeScript finds the declarations. `core`, `discovery`, `embed`, `sync` and `transport` gain `keywords`.
- 04b3582: Documentation: every link in a package README is now an absolute GitHub URL, so the links to the guides, design pages, examples and other packages work on the npm page (a repository-relative link is dead there). `browsermesh-egress` documents `--connect-by-resolved-address` and `--keep-alive-ms` in its command line section, and `browsermesh-realm`'s README title no longer repeats the scope.

## 0.13.3

### Patch Changes

- c163a2b: Concurrent dialers against one host no longer run past their timeout (#431).

  - `WshPeerLinks` dialling: a dial the relay closes at once because no host half is waiting for it (every half at the host's rendezvous id is taken while the host refills) is now retried with jittered backoff inside `connectTimeoutMs`, so a burst of operators is served as the host refills its halves instead of failing `WSH_UNREACHABLE`. The whole dial, retries included, stays within `connectTimeoutMs`.
  - `meshctl --wsh-relay`: `--timeout` now also bounds the dial (it is passed as `connectTimeoutMs`). Before, only each request used it and the dial waited the link layer's 15 s default, so a dialler held at the relay outlived `--timeout`. An explicit `wsh: { connectTimeoutMs }` still wins.

- c7808c1: Importing the package no longer prints Node's "ExperimentalWarning: localStorage is not available because --localstorage-file was not provided" on stderr. The debug-flag reader now inspects the `localStorage` property descriptor first and only calls Node's getter when `--localstorage-file` is set (or in a browser); data-property polyfills are still honoured.

## 0.13.2

### Patch Changes

- f9045d5: A peer that speaks the moment its connection is up is no longer unheard. With identity binding on (the default), a peer that has sent its proof and then sends a frame at once (the opening frame of a channel it opens, as a pod does when it starts again against a running ingress) was dropped and counted in `droppedUnbound` whenever this side had not finished verifying that proof: the other side verifies this side's proof first, so it is up and talking before this side is. In transport, `WebRTCPeerConnection` now holds what a peer sends after its proof and before the proof verified (up to 64 messages), delivers it in order once the proof verified, and discards it if the proof does not verify; a message that arrives before any proof is still dropped and counted, as before. In apps, the negotiator makes the transport adapter before the connection can carry a frame (for an answered offer and for a dial), so the held messages have a listener to reach, and for a peer that starts over on a connection this node still holds, what the new connection carries is held until the node has been told of the restart, so the restart can never end the link the new connection has just opened. Nothing is added to the wire and no option or default changes. An older peer is served as before; an older transport under this apps still drops what arrives before the proof verified.

## 0.13.1

### Patch Changes

- 21ef78b: `WshPeerLinks` calls `authorize(peer, { restricted: true })`: the second argument says the transport understands the `{ restricted: true }` verdict, so an authorizer can refuse instead of returning it to a transport that would grant a full link. New `WshPeerLinks.supportsRestrictedAdmission = true`. Existing authorizers ignore the extra argument.

## 0.13.0

### Minor Changes

- 8a062dd: `WshPeerLinks`: `authorize` may return `{ restricted: true }`, and a new `admission` option takes a seam (`admit({ peerKey, transport, proven, channel })`). A restricted peer is logged in with `endpoint:mesh-admission` instead of `endpoint:mesh`, its link is not a peer (no `peer-up`, no `message`) and its frames go to the seam until `adopt()` promotes it. A dialler whose `mesh` endpoint is refused by policy opens `mesh-admission`. `true`, `false` and `{ expires }` verdicts and the default (nobody) are unchanged. See `docs/design/link-admission.md`.

## 0.12.3

### Patch Changes

- 4af3c21: The READMEs now say these packages are tested against `@johnhenry/wsh` up to 0.57.0. Nothing in the code of these four changed and every peer range is unchanged: none needs the half-close rule that 0.57 added. The egress package gained tests for a consumer that finishes sending and keeps reading (an answer two seconds later, a large one, a destination that finishes first, both sides finishing, a silent half-closed consumer ended by `idleMs`), and its README says what bounds a half-closed connection; the transport's wsh link ends when it reads the peer's end of stream, and a test now pins that.

## 0.12.2

### Patch Changes

- e26b7e4: The READMEs now say these packages are tested against `@johnhenry/wsh` up to 0.56.1. Nothing in the code changed and every peer range is unchanged: none of these packages uses a wsh forward, so nothing here needs what 0.56 added.

## 0.12.1

### Patch Changes

- fd64dd0: Adopt wsh 0.54.0. wsh now closes a host connection that has not completed its login 60 seconds after the host accepted
  it. The wsh link (`WshPeerLinks`) and `WshServices` accept a host half at a pipe relay when it connects, long before a peer
  pairs with it, so with that default every idle half would have been closed and re-opened each minute; their hosts for
  those halves are now created with `loginTimeoutMs: 0` (no deadline between connecting to the relay and the peer's first
  message, which is what they had before). A mesh protocol channel keeps wsh's default, since its peer logs in as soon as it
  opens it. Nothing new is sent on the wire and an older wsh ignores the option. `browsermesh-mcp` and `browsermesh-objects`
  are tested against wsh 0.54.0 (documentation only).
- 3f46714: Use wsh 0.54.1's `accept(socket, { waitForPeer })` for the host halves that wait at a pipe relay. `WshPeerLinks` and
  `WshServices` accept a waiting half when it reaches the relay, long before a peer pairs with it. They no longer switch the
  login deadline off for those hosts: each half is accepted with `waitForPeer`, so wsh's 60 second login deadline starts when
  the peer arrives (the relay's paired signal, requested by dialling the half with `?paired=1`, or the peer's first byte when
  that comes first or the relay predates the signal). A half that waits is neither refused nor closed however long it waits,
  and a peer that pairs and then does not log in is closed at the deadline. A relay that predates the signal ignores
  `?paired=1`; the first byte then starts the clock, and a peer that arrives and sends nothing is not bounded by the login
  deadline there. With an older wsh (`@johnhenry/wsh/pipe-relay` has no `watchPairing`) the hosts for those halves keep
  `loginTimeoutMs: 0`, as before; the optional peer range stays `*`. Nothing new is required of the peer. The in-process test
  relay (`@johnhenry/browsermesh-transport/wsh-in-process`) passes the paired signal on. `browsermesh-mcp` and
  `browsermesh-objects` are tested against wsh 0.54.1 (documentation only).

## 0.12.0

### Minor Changes

- e556ca3: With an `identity`, a WebRTC connection now also compares the certificate it actually uses (read from
  `RTCDtlsTransport.getRemoteCertificates()` or the `certificate` entry of `getStats()`) with the fingerprint the peer's own
  session description named, before it is reported bound; a different certificate closes it (`bindingFailure`
  `certificate-mismatch`). `certificateCheck` reports `matched`, `mismatch` or `unavailable` (the browser exposes nothing, so
  nothing is claimed). New exports `remoteCertificateFingerprints` and `certificateMatches`; new options `checkCertificate`
  (default on, only with `identity`) and `requireCertificateCheck` (default off). Nothing is sent, so an older peer is
  unaffected.
- a99f5b9: With an `identity`, every WebRTC offer and answer (renegotiations included) now carries `auth`, a signature made with the
  pod key over the kind, both pod ids, the exact description text and its DTLS fingerprints (an answer also covers the offer
  it answers). A description that arrives with `auth` is verified against the peer's key before it is applied; one that does
  not verify makes `handleOffer()` / `handleAnswer()` throw and leaves the connection untouched (`descriptionFailure`,
  `descriptionVerified`). New exports `signDescription`, `verifyDescription`, `descriptionTranscript`; new option
  `requireSignedDescription` (default off: an unsigned description from an older peer is still applied, and the proof on the
  connection still binds it). The only wire addition is the extra `auth` field, which an older peer ignores.
- e5b85e0: `StreamMultiplexer` accepts `maxViolations` (off unless given): the rules a peer must keep on what it sends are then
  enforced and counted (data within the credit granted, in sequence on ordered streams, within the chunk and stream size
  limits; credit grants that are positive whole numbers within the credit limit; no duplicate opens, no opens past the
  concurrency limit, no frames for streams that do not exist), a frame that breaks one is dropped, and a peer that breaks
  more than the budget is cut off: every stream is cancelled, `onAbuse` is called once, and nothing further from it is
  processed or answered. New `violations`, `abused` and `onAbuse()`. Receive-side only: no frame on the wire changes, so an
  older peer is unaffected, and behaviour without `maxViolations` is as before.

### Patch Changes

- bfc4133: Follow wsh 0.52.0's numbering of the gateway failure codes. In netway's `GATEWAY_ERROR`, `TIMEOUT` is now `8` and
  `GATEWAY_DISABLED: 5` is new (the rest are unchanged: 1 to 4, `CLOSED` 6, `QUEUE_FULL` 7). `GatewayBackend` throws a
  received 8 as an `OperationTimeoutError`, like its own operation timeout. A received 5 is read as "the gateway is
  disabled, or a timeout from an older gateway" and its `ConnectionRefusedError` says so, because the Rust server has
  always sent 5 for a disabled gateway and a Node gateway at wsh 0.51.0 or earlier sent 5 for a timeout. netway itself
  sends no failure code. Compatibility: a netway peer on the previous version reads an 8 from a gateway as a code it does
  not know (it throws a `ConnectionRefusedError` with the host's message and `(code: 8)`, no more), and a peer on the
  previous version, and a gateway at 0.51.0 or earlier, still use 5 for a timeout, which the new version reads as
  described above (netway has no code of its own to send, so the only senders are gateways).
  `browsermesh-mcp`, `browsermesh-objects` and `browsermesh-transport` are tested against wsh 0.52.0 (documentation only).

## 0.11.0

### Minor Changes

- 4fa5f2a: The transport's main entry no longer reaches wsh, so an application that does not use wsh can bundle or vendor it for a browser.

  - The wsh peer links, services, relaying pod and pod transport (`WshPeerLinks`, `WshLink`, `WshLinkError`, `createWshTransportFactory`, `WshServices`, `WshRelay`, `WshPodTransport`, `connectWshServicesOverMesh`, `connectWshServicesViaRelay` and the rest of `wsh-links`, `wsh-services`, `wsh-relay`, `wsh-pod-transport`) now live at the new subpath `@johnhenry/browsermesh-transport/wsh`. The import graph of the main entry holds no `@johnhenry/wsh` specifier and no Node-only module; a test pins it, and the browser suite imports the entry in a page whose import map has no wsh.
  - `TransportFactory.create('wsh', { links, peerPodId })` builds the link through `links.link(peerPodId)` instead of importing the link class.
  - `./wsh-in-process` (the Node-only test relay) now has only a `node` export condition; a bundler for the browser cannot resolve it.
  - `podIdToFingerprint`, `fingerprintToPodId` and `podIdFromRawKey` stay on the main entry (re-exported from primitives).
  - The optional peer range for `@johnhenry/wsh` is now `*`, so a consumer that pins another wsh for its own reasons no longer gets a second, nested copy. The versions the features need (0.45 for links, 0.50 for services) are reported at use as a `WSH_UNAVAILABLE` error.

  Nothing is removed for one release. What an existing importer must change: code that imports the names above from `@johnhenry/browsermesh-transport` keeps working wherever the `node` export condition applies (Node, a bundler built for Node) through a shim; anywhere else (a bundler or import map for the browser, a vendored copy of `src/`) import them from `@johnhenry/browsermesh-transport/wsh` now. The shim is removed in the next minor, so move those imports before then. Importing `@johnhenry/browsermesh-transport/wsh-in-process` from a browser build never worked in practice and is now refused at resolution.

  `@johnhenry/browsermesh-apps` imports `WshPeerLinks` from the new subpath, falling back to the package root for a transport older than 0.11.

## 0.10.0

### Minor Changes

- 37beb45: A relaying pod (a mesh `--via`): `WshRelay` carries another pod's sealed wsh session to a target without being able to read it, and `connectWshServicesViaRelay(service, relayPod, target, credentials)` dials through it with the real wsh client, pinning the target's host key (a pod id for a pod). Off unless constructed. A requester needs `protocol:wsh-relay:open` and `wsh-relay:<target>:open` for the exact target (a pod id, or a name the operator mapped to a pipe relay URL and rendezvous id; never an address the requester supplies); a wildcard target is refused unless `wideTargets: true`. Bounds: `maxSessions` (default 2), a byte budget, a time budget and an idle timeout per session; refusals and ends are named and audited (pod ids, target, bytes, duration; never content); a relayed session is not relayed onward; revoking the grant ends it at once.

  `WshServices` takes `acceptVia`: pod ids of relaying pods allowed to carry a key that is not their own (default empty, so nothing changes unless listed). Nothing is added to the mesh link: `wsh-relay` is one more protocol name.

## 0.9.0

### Minor Changes

- 64ac674: `WshServices` can be served to a mesh peer over a protocol channel (wsh 0.50's `@johnhenry/wsh/duplex`), not only through a pipe relay: `services.serveChannel(channel)`, `services.serveOnMesh(service, { protocol })` and, for the dialling side, `connectWshServicesOverMesh(service, peer, credentials)` (the real wsh client, the pod id pinned as the host key, sealed). Off unless called; objects and MCP only, as over a relay. Opening the channel is `protocol:wsh:open` in the registry (default deny); the existing services grants are asked on top; the key that logs in must be the channel's verified peer's own (a login for another key is refused as `not-the-channel-peer`). Nothing is added to the mesh link: `wsh` is one more protocol name.

  `WshServices` now needs `@johnhenry/wsh` 0.50 (it was 0.49): the registry, not a capability named on the key, opens its two channels (`authorizesItself`), so the `mcp:*` capability it used to give every key at wsh's level is gone. The peer range of the package is unchanged (the rest of it still works from 0.45).

### Patch Changes

- 1363a42: Adopt `@johnhenry/wsh` 0.49.0.

  - transport: `WshServices` starts a session (audit, `sessions`, indicator) when wsh reports the session sealed, not at login. A plain client that passes login on the sealed-only host was audited as a session and shown to the person although it was served nothing; now it is only a `refused` audit. The per-tool grants go through wsh's `permits` hook (`mcp-tool` for listing, `mcp-call` for running) instead of a wrapper around the handler, and the duplicate calls-per-minute count is gone (wsh's own bound applies). `WshServices` needs wsh 0.49 or later (the rest of the package still works from 0.45); results carry wsh's `wsh/untrusted` label only. The tests use `@johnhenry/wsh/testing`'s in-process relay; the `wsh-in-process` subpath is unchanged.
  - primitives: no behaviour change. `ssh-keys.mjs` is now run against `@johnhenry/wsh/identity` in a test (valid inputs, strictness cases and the written differences).
  - netway: no behaviour change. `GATEWAY_ERROR` is checked against wsh's exported `GATEWAY_FAIL_TABLE` and its doc says code 5 is a timeout in the Node gateway and "gateway disabled" in the Rust server.

## 0.8.0

### Minor Changes

- 818e4fd: Add `WshServices`: a stock wsh client may use a pod's objects and MCP tools. Off unless the embedder constructs and starts it; it listens at its own rendezvous id, apart from the mesh link host, as a sealed wsh host that serves only the `mcp` and `wsh-objects` rpc channels. A key is admitted only by the pod's registry grants for its pod id (`wsh-services:open`, then `protocol:mcp:open` / `protocol:objects:open`, then per request `mcp:<tool>:list|call` and `objects:<root>:get|call|set|on`); a revocation or an expiry ends the session. The mesh link host is unchanged. Needs `@johnhenry/wsh` 0.48 or later when started.

### Patch Changes

- 8433d52: One conversion between a pod id and a wsh fingerprint, and explicit OpenSSH public key interop (#334).

  primitives: `podIdToFingerprint` / `fingerprintToPodId` (the same 32 bytes in base64url and in hex; strict about length and encoding), `openSSHPublicKeyFromRaw`, `rawPublicKeyFromOpenSSH` (exactly one `ssh-ed25519` key: options, other key types and non-canonical or multi-line input are refused), `podIdFromOpenSSHPublicKey`, `authorizedKeysLine`, and on `PodIdentity` `toOpenSSHPublicKey()` and `toAuthorizedKeysLine({ capabilities, expires, comment })`. `capabilities` is required (an empty list is a key that may do nothing) and characters that could end an option or the line are refused. Nothing calls any of this by default, nothing reads or writes a key file, and only public keys cross (there is no OpenSSH private key parser). See `docs/security.md`, "One key in both worlds".

  transport: `podIdToFingerprint`, `fingerprintToPodId` and `podIdFromRawKey` are no longer implemented here; the names are still exported from the package and are now the primitives functions, so the repository has one conversion. These functions need `@johnhenry/browsermesh-primitives` >= 0.6.0: the peer range must be raised to match in the version bump (it cannot be installed ahead of the release).

  Additive. A `fingerprintToPodId` / `podIdToFingerprint` that was given something that is not a canonical 32 byte value used to accept a non-canonical final base64url character; it is now refused.

- 41c3cad: The optional peer `@johnhenry/wsh` is `>=0.45.0 <1.0.0` instead of `^0.45.0` (#334).

  For a 0.x version `^0.45.0` means 0.45 only, so any current wsh was a peer conflict. The wsh link tests (116) and the sealed link example were run against wsh 0.45.0, 0.46.0, 0.46.1, 0.47.0 and 0.48.0 and pass on each; nothing newer has been tried. No code changed.

## 0.7.0

### Minor Changes

- 4e71bfa: `createMeshNode()` wires the node's identity into its WebRTC connections, so the identity binding proof runs by default: each side proves possession of its pod key over the DTLS fingerprints of the session descriptions it applied, and a signalling server that swaps the descriptions is detected and the connection closed. `requirePeerBinding` is true (nothing a peer sends is delivered before its proof verified). New options: `webrtcIdentityBinding` (default `true`; `false` turns it off), `webrtcAllowUnboundPeers` (default `false`; the named opt-out for interop with peers on transport older than 0.6.0) and `webrtcBindingTimeoutMs` (default 10000).

  A peer that sends no proof (transport older than 0.6.0) is closed after the binding timeout, with the reason `timeout`. The reason now reaches the application: the caller's `connectToPeer()` rejects with `... identity binding failed: timeout` as soon as the connection is closed (it used to wait out the open timeout and say only that the channel did not open), and `PeerNode` emits `peer:binding-failed` (`{ pubKey, transport, connectionId, reason }`) on both sides (new `PeerNode#reportBindingFailure`, new `onBindingFailure` option of `createWebRTCTransportFactory`). Transport: `WebRTCMeshManager#bindingPolicy` reports whether binding is enabled and how it is applied.

  Breaking default: connections between a node from this release and a peer on transport older than 0.6.0 no longer come up unless `webrtcAllowUnboundPeers: true` (or `webrtcIdentityBinding: false`). Peers on 0.6.0 or later already send and check the proof when given an identity, so two nodes from this release interoperate with no configuration. `@johnhenry/browsermesh-apps` now asks for `@johnhenry/browsermesh-transport` `>=0.6.0` as a peer. Verified on a real `RTCPeerConnection` in Chromium and Firefox (see `tests/browser/README.md`); no problem was found in how the DTLS fingerprints are read from real session descriptions.

### Patch Changes

- 505c215: Defaults that still carried the project's earlier name now use `browsermesh`: the default identity's display and full names (the earlier short aliases stay), the embed widget's default container id (`#browsermesh`; an existing `#clawser` element is still found when `#browsermesh` does not exist, and an explicit `containerId` is never replaced) and the channel relay's default sender. The `ChannelRelay` BroadcastChannel name and the discovery SharedWorker name keep their earlier values on purpose, because they are rendezvous points between pages that may run different releases; both are documented in the code.
- 0341de6: Discovery messages (`pod:hello`, `pod:hello-ack`, `pod:goodbye`) are now signed with the same scheme as other pod messages, and a peer list entry exists only for a key that proved itself. A goodbye is honoured only from the peer it names (for the session that said hello), or from the link that peer was on going down. What a relay or signalling server reports about peers (`peers`, `peer-joined`, `peer-left`, a relayed frame's `source`) is a hint of whom to greet: `WebSocketTransport` sends a hello to a hinted pod and any other broadcast only to pods whose signed hello or ack verified (new `verifiedPeers`, `confirmPeer()`, `forgetPeer()`). Peers carry `authenticated` and `sid`.

  Breaking default: over a relay or a custom adapter, an unsigned hello from a pod on 0.2.0 is now refused (counted as `unsigned`), so such a pod no longer joins the peer list or receives broadcasts. Set `allowUnsigned: true` on the newer pod to keep accepting them (listed with `authenticated: false`); same-origin transports keep accepting them by default. Signed hellos are accepted by 0.2.0 pods, which ignore the added fields.

  `@johnhenry/browsermesh-transport`: `WshPodTransport` now hands the pod the goodbye it synthesises when a link goes down under the link's identity (`{ peerId }`), so a pod on this release honours it. A pod on an older release is unaffected.

- 450e5d4: Identifiers that match a response to a request, or name a connection, are now 128 random bits from `crypto.getRandomValues` (apps: mesh-rpc, the routing proxy, orchestrator, compute, agent swarm, verification, timestamp witnesses, swarm join and submit, escrow, chunk replication, torrent, mesh-websocket and mesh-relay connections; transport: stream ids; pod: hosted-pod request ids). There is no `Math.random` or clock-and-counter fallback any more: where the platform has no CSPRNG, creating the id throws an error that says so. The modules that patched `crypto.randomUUID` with a `Math.random` version when it was missing no longer do. Escrow contract and dispute ids are random as well.

  Every response is matched on the peer as well as the id: orchestrator, compute, agent swarm, verification, escrow, swarm join and submit, chunk fetch and "have" answers, timestamp witnesses (a peer that was not asked is not counted) and mesh-websocket sessions (an envelope for a connection id is taken only from the peer at the other end). mesh-rpc, the routing proxy, torrent pieces and manifests, files and terminal already did.

  No wire change: the id is an opaque string to the peer that echoes it. A peer on an older release answers with whatever id it was sent. Ids are no longer of the form `<podId>:<time>:<counter>`; anything that parsed them should not.

## 0.6.0

### Minor Changes

- 404e5be: Optional identity binding for WebRTC connections. Pass `identity` (a `PodIdentity`) to `WebRTCPeerConnection` or `WebRTCMeshManager` and each side proves possession of its pod key, on the control data channel, over a transcript of both pod ids and the DTLS fingerprints of both session descriptions. The proof's key must hash to the pod id claimed in signalling. The connection is `connected` and accepts application messages only after the peer's proof verifies; a failing proof closes the connection and is reported through `onError()` (`bindingFailure`). A peer that sends no proof is closed after `bindingTimeoutMs` (default 10000) unless `requirePeerBinding: false`. New exports from `identity-binding.mjs`: `extractDtlsFingerprints`, `bindingTranscript`, `createBindingProof`, `verifyBindingProof`.

  Nothing changes without `identity`. An older peer receiving the proof sees one extra `mesh:bind` JSON message on the control channel. Verified with an in-memory duplex and fixed vectors, not over a real browser `RTCPeerConnection` (issue #270).

- ee77776: Add a wsh peer-link transport: a mesh link carried on a sealed, key-authenticated wsh session (#273).

  `WshPeerLinks` makes a pod reachable (a wsh host waiting at the pod's own rendezvous id on a wsh pipe relay) and reaches other pods (a wsh client that pins the host key to the pod id it meant to reach, logs in with the pod's Ed25519 key, seals the session, and opens one named endpoint). The pod id a peer claims must be the hash of the key wsh authenticated, so the sender of every message on a link is that key and never a field of the message. The host decides who may link through an `authorize` callback (default: nobody) and grants the key only the mesh endpoint. Frames are length prefixed with a maximum enforced on the header, sends honour the endpoint's flow control through a bounded queue, a lost link is redialled with backoff, and when two pods dial each other at once exactly one link survives (the one the lower pod id initiated).

  - New: `WshPeerLinks`, `WshLink` (a per-peer transport shaped like the other mesh transports), `WshPodTransport` (a `Pod` `TransportAdapter`), `createWshTransportFactory`, `createInProcessPipeRelay` (for tests and examples; the `@johnhenry/browsermesh-transport/wsh-in-process` subpath, kept out of the main entry so browser bundles do not follow it into wsh's Node-only relay listener), `encodeFrame` / `FrameDecoder`, `WshLinkError`, and the pod id / wsh fingerprint conversions.
  - `'wsh'` is added to `TRANSPORT_TYPES`. It is not in any default preference order: nothing changes for code that does not ask for it. `MeshTransportNegotiator` takes a `require` option (constructor, or third argument of `negotiate()`): only that adapter is tried and its failure is the failure, so `require: 'wsh'` never falls back to an unsealed transport. `TransportFactory.create('wsh', { links, peerPodId })` returns an unconnected link.
  - `MeshWshBridge` converts with the same two functions (no behaviour change for valid input; malformed input now throws a `TypeError`).
  - `@johnhenry/wsh` (`^0.45.0`) is an optional peer dependency, imported lazily on first use.

  A peer that has no wsh transport is unaffected: it never sees a wsh dial, and two pods without `require` can still link over any other transport they share.

- a81ccac: Wire the sealed wsh peer link through the peer layer (#273).

  - `createMeshNode({ wsh: { relays, ... } })` opts a node in (off unless given). The node's own identity is the wsh identity, a peer may link to it only if the registry grants `mesh:link:connect` (override with `wsh.authorize`), and `node.connectToPeer(podId, { wsh: podId })` reaches a peer. The listening side's inbound link is adopted as a `PeerNode` session under the pod id derived from the key wsh authenticated, so `fromPubKey` is that key and mesh-rpc, mesh-sync, mesh-relay and every other service run over it unchanged. `wsh.require: true` makes wsh the only transport `connectToPeer()` uses; a failed wsh link is then a failed connect.
  - New exports: `createWshAuthorizer(registry)`, `createWshAdapterFactory(links)`, `attachWshLinks({ node, links, negotiator })`, `WSH_LINK_RESOURCE`, `WSH_LINK_ACTION`.
  - `PeerNode.connectToPeer()` rethrows a negotiation failure when its negotiator was told to require a transport (`MeshTransportNegotiator` `require`), instead of falling through to a session with no transport. Without `require` nothing changes.
  - `MeshTransportNegotiator` gains a `required` getter (the transport type it was told to require, or `null`); `createHardenedNegotiator()` forwards it.

### Patch Changes

- 0504296: When a WebRTC connection fails and no ICE servers are configured, log a one-time note explaining that only host candidates were tried and how to supply `iceServers` (or opt in to `PUBLIC_STUN_SERVERS`). The README now documents why no third-party STUN server is used by default. The default itself (no ICE servers) is unchanged.
- 15d5f74: File headers, comments, log tags, READMEs and examples no longer carry the name of the private monorepo this code was extracted from. No behaviour change, with these naming additions: `BrowsermeshEmbed` is the primary export of `@johnhenry/browsermesh-embed` and `ClawserEmbed` stays as a deprecated alias; the debug switch is now the `browsermesh_debug` localStorage key and the `[browsermesh:silent-catch]` console prefix, and the old `clawser_debug` key still works as a deprecated alias.

## 0.5.1

### Patch Changes

- f7837d6: Preserve FIFO delivery when jitter timer callbacks fire out of order under load. Readiness now drains a send queue rather than allowing each timer to send independently; closing clears the queue and all timers.

## 0.5.0

### Minor Changes

- 6c85935: Multiple named data channels over one negotiated WebRTC connection (#115). `WebRTCPeerConnection#openChannel(name, { ordered, maxRetransmits, maxPacketLifeTime })`, `closeChannel(name)` and `channels` add independent SCTP streams (no new ICE/DTLS handshake); `send(data, { channel: name })` addresses them (no fallback to control for an unknown or closed name), the remote adopts them automatically, and `onMessage` callbacks receive the channel name as a second argument. `WebRTCTransportAdapter` forwards these, and `PeerNode.sendTo` / `broadcast` accept a named channel the session's transport has opened. Open named channels only to peers on a build that has this: older builds adopt an unrecognised label as their control channel.

## 0.4.1

### Patch Changes

- 38a87ce: Raise the `@johnhenry/browsermesh-primitives` peer range to `>=0.3.0 <1.0.0` and import `padTo` / `unpad` by name. Padding (primitives 0.3.0) no longer needs a runtime "primitives too old" check; an older primitives is now rejected by the peer range instead (#231). Also makes the `TransportHealthCheck` and `startAutoSync` tests deterministic with mock timers (#232).
- 03989a4: Fix three-pod meshes where one link came up one-way and a pod ended with no sessions (#224). `WebRTCTransport` now acts only on answers and ICE candidates from its own remote peer, applies an answer once, and unsubscribes from the shared signaler when it closes; before, every in-flight negotiation on a pod applied every peer's answer to its own `RTCPeerConnection`. `SignalingClient#on`, `onOffer`, `onAnswer` and `onIceCandidate` now return an unsubscribe function (they returned `undefined`). A signaler that does not report who a message is from keeps working unchanged.

## 0.4.0

### Minor Changes

- 774e86e: - `iceTransportPolicy` (`'all' | 'relay'`) is now accepted by `WebRTCPeerConnection`, `WebRTCMeshManager`, `WebRTCTransport` and `TransportFactory` and forwarded to `RTCPeerConnection`, so TURN-only pods never gather host or server-reflexive candidates. `'relay'` without a `turn:`/`turns:` server throws at construction. New exports `hasTurnServer()` and `resolveIceTransportPolicy()`.
  - `WebSocketTransport` gains opt-in `padding` (size-bucketed binary frames, both ends must enable it) and `jitterMs` (random per-send delay, order preserved). Both default off.
  - `padding` needs `@johnhenry/browsermesh-primitives` >= 0.3.0 and throws a clear error otherwise; the peer range is unchanged.

## 0.3.3

### Patch Changes

- 14485f6: Fixes browsermesh#208. `WebRTCTransport`, `WebSocketTransport` and `WebTransportTransport` (in `websocket.mjs`) handed whatever they were given straight to the platform. `RTCDataChannel.send()` and `WebSocket.send()` only take a string or binary, and silently turn anything else into the text `"[object Object]"`, so every envelope object `PeerNode.sendTo()` and every `MeshService` sent over a real session arrived as garbage.

  `send()` on those three classes now sends strings and binary unchanged and any other value as its JSON text, the same rule `WebRTCPeerConnection.send()` already followed. `WebRTCPeerConnection.send()` uses the same helper, so it no longer turns an `ArrayBuffer` or typed array into `"{}"`.

  The rule is exported as `encodeWireData()` (with `isWireNative()`) so a custom transport can follow it. It throws a `TypeError` for a value with no JSON form (`undefined`, a function) instead of sending the text `"undefined"`.

## 0.3.2

### Patch Changes

- Peer range on `@johnhenry/browsermesh-primitives` is now `>=0.2.0 <1.0.0`, so it no longer admits primitives 0.1.x, whose `PodIdentity.verify` takes `(publicKey, data, signature)`.

## 0.3.1

### Patch Changes

- Part of browsermesh#183: removed an internal engineering note that had
  leaked into `MeshWshBridge`'s (`src/wsh-bridge.mjs`) published source
  comments -- it referenced an unrelated private codebase by name and
  included internal implementation-status notes not appropriate for a
  public package. Two stale, non-existent relative type-import paths in the
  same file's JSDoc (pointing at files that don't exist in this repo) were
  also fixed to plain `{*}` annotations, matching the constructor's own
  untyped parameters -- this package doesn't depend on `@johnhenry/wsh` or
  `@johnhenry/browsermesh-core`, so a concrete type import was never
  resolvable here anyway. No behavior change; `MeshWshBridge`'s actual
  technical documentation (the hex/base64url key-format bridging it does)
  is preserved, just rewritten without the leaked references.

## 0.3.0

### Minor Changes

- 6ba7b98: Multiple independent connections per peer (issue #116). Previously `WebRTCMeshManager.connectToPeer()` hard-deduped by `remotePodId` alone, so a peer already connected to could never get a second, independently-negotiated `RTCPeerConnection` -- and `PeerNode`, `webrtc-negotiator.mjs`'s signaling correlation, and `mesh-hardening.mjs`'s per-peer retry/failover/metrics scoping all assumed the same one-connection-per-peer shape.

  All of that is now additive and opt-in via a `connectionId` (defaults to `'default'`, so every existing call site is unaffected):

  - `WebRTCMeshManager.connectToPeer(remotePodId, { connectionId })` opens (or returns) an independent `RTCPeerConnection`, with its own ICE/STUN/DTLS negotiation and its own reconnect backoff. New `getConnectionsFor()`; `getConnection()`, `hasConnection()`, `listConnections()`, `closePeer()`, `broadcast()`, `getAllConnectionStats()` all became connectionId-aware.
  - `webrtc-negotiator.mjs` and `signaling.mjs` thread `connectionId` through the offer/answer/ICE exchange so two concurrent negotiations with the same peer never cross-route an answer or candidate.
  - `PeerNode.connectToPeer()`/`adoptIncomingSession()` tag the session they create with `connectionId`; `sendTo()`/`hasActiveSession()` accept an optional `connectionId` to address a specific one instead of always falling back to "most recently created". New `PeerNode.sessionsFor(pubKey)`.
  - `mesh-hardening.mjs`'s `endpointsKey(endpoints, auth)` folds `auth.connectionId` into its key. Without this fix a second `connectToPeer()` call with a different `connectionId` silently reused the first call's cached `TransportFailover` and reconnected _that_ connection instead of ever negotiating its own -- a real bug on the hardened path, not just a missing feature.
  - `@johnhenry/browsermesh-core`'s `ConnectionPool.add(peerId, transport, { purpose })` / `acquire(peerId, { purpose, select })` gained a real selector, answering the issue's second open question ("no way to request 'the connection for purpose X'").

## 0.2.0

### Minor Changes

- `WebRTCPeerConnection` (webrtc.mjs) and `WebRTCTransport` (websocket.mjs) now open a second `RTCDataChannel` (`'mesh-bulk'`, unordered but reliable) alongside the original `'mesh'` channel, on the SAME already-negotiated `RTCPeerConnection` -- a second SCTP stream, not a second ICE/DTLS handshake. Previously every kind of traffic (chat, file transfer, sync, agent RPC, consensus votes) shared the one `'mesh'` channel, so a large file-transfer chunk queued on it blocked every other message's delivery order behind it.

  `send(data, { channel })` is the new opt-in: `'control'` (default, unchanged behavior for every existing call site) or `'bulk'`. New `isBulkOpen` getter.

  No version negotiation was added, and none is needed: reads are channel-agnostic (a message fires the same `onMessage`/`'message'` callbacks regardless of which channel it arrived on) and a `'bulk'` send silently falls back to the control channel when the bulk channel doesn't exist -- which is exactly what happens when the remote peer is running an older, single-channel build. Verified against real `RTCPeerConnection`s in both skew directions (old offerer/new answerer, and new offerer/old answerer) in `test/real-peer/dual-channel.test.mjs`.

## 0.1.1

### Patch Changes

- Peer dependency ranges were all ">=0.0.0", which accepts any version including a future incompatible major. They are now bounded at both ends: at least the version actually required, and below 1.0.0.

  browsermesh-apps declared core, transport and discovery as required peers but never imports any of them at runtime; every reference is a JSDoc type import, and the objects themselves are injected by the caller (discovery and transportNegotiator are optional and guarded at every use; wallet is required but supplied by the consumer, who therefore already has core). Since npm 7 installs peer dependencies automatically, that made installing apps pull in three packages it only needs for types. They are marked optional in peerDependenciesMeta.

## 0.1.0

### Minor Changes

- DEFAULT_ICE_SERVERS is now empty. It was Google STUN, so every pairing attempt disclosed the device public IP to a third party, and mergeIceServers([]) returned Google anyway. Anyone relying on the default for NAT traversal must now configure a STUN or TURN server explicitly.

  state gains a failed value. A remotely-failed handshake reports failed in every browser and never closed (measured on WebKit, Chromium 153, Firefox 155), and only the closed branch moved the state, so a dead connection reported connecting forever with isOpen never going false.

  Remote ICE candidates arriving before the remote description are now held and applied instead of discarded. A peer gathers in 1-2ms while an answer crosses a signaling server, so on a real network that was all of them.

  The relay client re-announces its capabilities after an auto-reconnect, so a peer does not silently become undiscoverable after a transient drop.

## 0.0.0

Extracted from a private monorepo and imported into the `@johnhenry` npm scope as part of the browsermesh monorepo consolidation. Previously published unscoped as `browsermesh-transport@0.1.0` (2026-07-17, manual publish, never CI-automated). Per family convention, the version restarts at 0.0.0 on scope import.

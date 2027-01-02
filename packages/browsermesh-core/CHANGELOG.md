# Changelog

## 0.17.2

### Patch Changes

- 1fd1135: Uses `@johnhenry/keyvault` 0.2, which needs Node 26, as this package already does. The records are the same, so saved identities, seeds and realm keys open as before.

## 0.17.1

### Patch Changes

- ee9772e: `HandshakeCoordinator`: when an application does not close the earlier connections with a peer that comes back again and again (`previous`), at most three stay open: the two oldest and the newest. There was no limit.

## 0.17.0

### Minor Changes

- 54447dc: `HandshakeCoordinator`: a peer whose page vanished while it was connected, and is back, gets a new connection at once. Before, `connectToPeer()` returned the dead connection, and offers of the new page were not answered until WebRTC noticed, which takes about 30 s. The signalling server has to announce peers for this, as `browsermesh-servers` does by default.

  - `connectToPeer()` can now return a different connection than before. The earlier one is not closed; the result and the `connected` event have it as `previous`.
  - Check who the peer is again on a new connection. What was found out over the earlier one does not hold for it: on a signalling server in open mode, a pod id belongs to whoever registers it while it is free.
  - If the peer only lost its signalling, one dial takes 3 s and returns the connection that is there. When somebody answers and no connection opens, it takes 10 s.

- 074b37c: `HandshakeCoordinator`: when the signalling server says that a page has left (`peer-gone`), an offer of the page that follows it is answered at once. Before, it waited until the answer to the page that is gone had had its time, 0.4 to 3 s. Nothing ends because of that word, as a page can lose its signalling and live on. `SignalingClient` has `onPeerGone()` for it. Servers that do not send it work as before.

### Patch Changes

- 525f3f6: `HandshakeCoordinator`: a pod that closes a connection and dials again while the other side checks whether that connection is still there gets its new connection when the check is over, after at most 3 s. Before, its request was forgotten when the close arrived later than that, and the dial ran into its timeout of 30 s. (#762)

## 0.16.7

### Patch Changes

- b948eee: `HandshakeCoordinator`: a dial goes on when the page of the other side is reloaded during the handshake, or comes only after the dial has begun. When the signalling server says that the peer has registered again, the side that offers makes a fresh offer, and the side that waits for an offer asks for one again. Until now such a dial ended at its timeout, or needed 5 s more. `SignalingClient` has `onPeerAbsent()` and `onPeerRegistered()` for this; a signalling client without them works as before.
- dd97cd6: `HandshakeCoordinator`, for a dial that goes on when the peer registers again: a peer that keeps doing so gets the third repeat and those after it only after 1 to 8 s, and an attempt that the peer has answered is not given up any more while this side has lost its own signalling. The README says to accept always the newest offer.

## 0.16.6

### Patch Changes

- b1fa24e: A dial fails at once when the signalling server refuses the registration, for example with `podId already registered`: `connectToPeer()` rejects with `code: 'REGISTRATION_REFUSED'`, and `cause` is what the server said. Before, it waited for its whole timeout. `SignalingClient` has `refusal` and `onRegistrationRefused()` for the same. A connection that is already being made goes on.
- 9b09eeb: A dial no longer waits in vain for the answer to an offer whose sender is gone. When a page is reloaded during the handshake and only listens afterwards, `connectToPeer()` on the other side joined the answer to the old page's offer and ended at its timeout. It now asks for a new offer (`request-offer`, as before) once that answer has led to nothing for 5 s.
- da61f3f: README: what a slow handshake costs when the side that waits for the offer dials.

## 0.16.5

### Patch Changes

- 00dd74f: A page that is reloaded while it dials no longer uses the answer to the offer from before the reload: `WebRTCTransport` puts the `ice-ufrag` of the offer into its answer (`answers`), and `connect()` ignores an answer that names another offer. Before, that dial needed at least 2 s more and a second offer. Peers on an older release work as before. Signalling of your own should pass the whole answer object on, not only `type` and `sdp`.

## 0.16.4

### Patch Changes

- 3ca9ced: WebKit on Linux sometimes refuses to make an Ed25519 or X25519 key ([WebKit bug 307095](https://bugs.webkit.org/show_bug.cgi?id=307095)); it is now asked up to five times, and `probeEd25519Support()` and `probeX25519Support()` no longer keep a `false` that comes only from such a refusal.

## 0.16.3

### Patch Changes

- 843a053: A dial connects when the connection of the side that answers closes by itself before its answer is sent, whichever side dials.

  The side that offered waited for that answer until the dial timed out. Now the other side tells it which offer failed (`SignalingClient.sendOfferFailed()` and `onOfferFailed()`), and it offers once more at once. `offeredIceUfrag` of a `WebRTCTransport` names the offer that it sent.

- c2ad8df: A dial connects also when the connection of the side that answers closes by itself just after its answer was sent. The side that offered hears of it and offers once more at once, instead of waiting until ICE gives up.

## 0.16.2

### Patch Changes

- 4556b24: A time in milliseconds that is longer than a timer can wait (2147483647 ms, about 24.8 days) no longer takes effect at once.

  Timeouts, grace times, idle limits, retry delays and intervals such as `stop({ graceMs })`, `requestTimeoutMs`, `connectTimeoutMs` and `idleMs` were given to `setTimeout()` as they are, and a timer that is too long fires after 1 ms. They now wait as long as a timer can. Options that take `Infinity` work with it where they fired at once before; options that refuse it still do.

## 0.16.1

### Patch Changes

- 450cef6: README: the messages of an app's own signalling client must arrive in the order in which they were called.

## 0.16.0

### Minor Changes

- 84ea850: `HandshakeCoordinator` makes a new connection after a WebRTC connection has closed. Before, the next `connectToPeer()` returned the closed transport, because `WebRTCTransport` has `on('close')` and no `onClose()`.

  A lost answer no longer blocks a pair. The answering side gives up after 35 s, or answers a new offer from the same peer in place of the old one, on one connection at a time. Before, it waited without end and every later dial timed out.

### Patch Changes

- dd5b434: `HandshakeCoordinator.connectToPeer()` now ends at its `timeout` (30 s by default), whatever it is waiting for. Before, the option limited only the choice of the transport. A dial whose only answer belonged to the offer of another tab with the same id could stay pending much longer, and every later call for that peer waited with it.

  - The error has `code: 'CONNECTION_TIMEOUT'`, on the side that offers and on the side that waits for an offer. When no answer comes, the message is now usually "Connection timeout" instead of "WebRTC answer timeout".
  - The attempt is closed, and the next call starts a new one.
  - Calls for the same peer still share one attempt, and each now has its own `timeout`. The attempt is closed when the last one is over.
  - A `timeout` over 2,147,483,647 ms, also `Infinity`, counts as that much (about 24.8 days). Before, the side that waits for an offer gave up at once.

- 09e614c: `HandshakeCoordinator.connectToPeer()` connects when the first answer it gets belongs to an earlier offer, for example because the page was reloaded while that answer was on its way. Before, the dial failed 2 s after the right answer had come, and only the next one connected. Now the same dial sends a new offer then, as long as its `timeout` has not passed; from the second time on after a random pause of up to 3 s, so that two tabs with the same id do not keep offering in step. For this, `WebRTCTransport.connect()` rejects with `error.code` `'WEBRTC_TWO_ANSWERS'` in that case. The messages are unchanged. The repair needs this release on both sides.
- e9fe12b: `HandshakeCoordinator`: a side that closes a connection and dials again at once connects. Before, its message could arrive before the close, was ignored, and the dial timed out after 30 s. The other side now remembers the message and announces it as `incoming` when it learns that the peer closed, so an offer can be announced twice. After a close of its own it drops what it remembered.

  An offer that comes while another offer of the same peer is being answered no longer ends that handshake at once: the handshake gets 400 ms. When its ICE is connected by then, it gets one second, or on a slow network six times as long as ICE took, up to 3 s. So a peer whose page reloads during a handshake can wait that much longer for its new connection: up to one second on a fast network, up to 3 s on a slow one. When the signalling server vouched for the sender of the first offer and not of the new one, the wait is up to 3 s. Offers without a usable SDP are refused, offers that were already replaced are ignored, and a peer gets at most four new connections per second, for its newest offer. With a signalling server that neither stamps nor checks who sends (`sourceVerified` is missing), somebody who sends offers under a peer's id from before a dial can keep that dial from connecting: with an offer about every 400 ms or faster on a fast network, and with fewer on a slow one.

  `WebRTCTransport.connect()` rejects 2 s after a second, different answer if the data channel has not opened by then. Before, it waited until the connection failed, about 40 s. A `close` callback of `WebRTCTransport` gets `{ local }`: true when `close()` was called on this side. `getStats().iceState` is the state at the time of the call, and `getStats().iceConnectedMs` is how long ICE took on the side that answered.

- 4a4f2fc: `HandshakeCoordinator.connectToPeer()` tries once more when a new connection closes by itself right after the answer. This happens rarely with `node-datachannel`. Before, the dial failed, or waited until its timeout. The new attempt uses the time that is left of the dial. `WebRTCTransport` marks such an error with `code: 'WEBRTC_CLOSED_EARLY'`. Both packages are needed for it. With an older release on the other side, such a dial can fail at its timeout instead of at once.

  `onIncomingConnection()` can be called twice for one peer in this case. Count connections at the `connected` event.

## 0.15.0

### Minor Changes

- 7bb9128: `MeshIdentityManager#adopt(source, label, opts?)`: register an identity whose key already exists, without reading the private key. `source` is a `PodIdentity`, an Ed25519 `CryptoKeyPair` (the private key may be non-extractable, for example one a page keeps in IndexedDB) or a signer `{ publicKey, sign(data) }` (`opts.check: true` makes one test signature). The pod id is derived from the public key; a `PodIdentity` whose `podId` does not match its key is refused, and adopting a pod id the manager already holds returns the identity it holds. Logged as `identity:adopt`.

  For an identity whose private key cannot be read (an adopted non-extractable key pair or signer, and a derived realm identity), `export(podId)` now throws the new `IdentityNotExportableError` (`code: 'IDENTITY_NOT_EXPORTABLE'`, exported from the package root) where it used to reject with WebCrypto's own error, and `save()` skips it and logs `identity:save:skipped` (derived realm identities were already skipped). Identities made by `create()`, `import()` and `load()` export and save exactly as before.

- 4dcfca9: **Breaking:** the deprecated `clawser_debug` localStorage key no longer turns on the debug log of caught errors. Set `browsermesh_debug` to `'true'` instead.

## 0.14.3

### Patch Changes

- 212fed1: `HandshakeCoordinator.connectToPeer()` reaches a pod that is online and only listening whichever way the two ids sort (#507). Only the lower id of a pair may send an offer, so a call from the higher id used to wait for an offer nobody had a reason to send, and timed out. It now asks for one.

  - The request arrives at the listening pod as an ordinary `incoming` event whose `offer` is `{ type: 'request-offer' }`; passing it to `acceptConnection()` sends the offer. A listener that reads `offer.sdp` must allow for its absence. A pod that does not accept sends nothing.
  - The tie-break is unchanged, and a request for a pair that is already negotiating or connected is ignored, so two pods that dial at once still end with one connection.
  - On the wire it is `{ type: 'signal', signal: 'request-offer' }`, which existing signalling servers forward. A pod on an older release ignores it and the call times out, as before.
  - New on `SignalingClient`: `requestOffer(podId)` and `onRequestOffer(cb)`.
  - A rejected promise returned by a coordinator listener (such as `acceptConnection()` failing) is logged instead of becoming an unhandled rejection.

## 0.14.2

### Patch Changes

- 31e4c2c: Documentation: each README links the generated API index for its package, which lists every export with its kind, signature and source file. The `browsermesh-netway` module comment now imports from the scoped package name.
- 7c9490e: Documentation and metadata. Each README now follows one order (what it is, Install, Quick start, guides, API, TypeScript, Provenance, License) and has a quick start that runs as written. `kernel` and `netway` now declare their existing `index.d.ts` through `types` and an exports `types` condition, so TypeScript finds the declarations. `core`, `discovery`, `embed`, `sync` and `transport` gain `keywords`.
- 04b3582: Documentation: every link in a package README is now an absolute GitHub URL, so the links to the guides, design pages, examples and other packages work on the npm page (a repository-relative link is dead there). `browsermesh-egress` documents `--connect-by-resolved-address` and `--keep-alive-ms` in its command line section, and `browsermesh-realm`'s README title no longer repeats the scope.

## 0.14.1

### Patch Changes

- c7808c1: Importing the package no longer prints Node's "ExperimentalWarning: localStorage is not available because --localstorage-file was not provided" on stderr. The debug-flag reader now inspects the `localStorage` property descriptor first and only calls Node's getter when `--localstorage-file` is set (or in a browser); data-property polyfills are still honoured.

## 0.14.0

### Minor Changes

- 9b9ce74: A realm seed and per-realm identities, the first prerequisite of realms (`docs/design/realms.md`, 5.10). Additive: no existing method, record format or stored data changes.

  - **Seed.** `MeshIdentityManager` (and `IdentityWallet`) can `createSeed()`, `setSeed(bytes)` and hold a random 32-byte seed. The seed is extractable by decision, so one backup recovers every realm identity; any script running in the page can read it while it is loaded.
  - **Derivation.** `deriveRealmIdentity(realmId)` derives a non-extractable Ed25519 identity with HKDF-SHA-256 (empty salt, `info = "browsermesh/realm/v1 identity " + realmId`). The same seed and realm id always give the same key; different realm ids give unrelated keys. It registers like any other identity, so it can be passed to `createMeshNode`'s `identity` option. Pinned by a test vector that the browser spec also checks. Existing random identities cannot be derived.
  - **Backup.** `exportSeed(passphrase)` / `importSeed(text, passphrase)` use a `@johnhenry/keyvault` record of type `browsermesh-realm-seed` with an authenticated `{ fmt, label, createdAt }` header. Failures are a `RealmSeedError` whose `code` is the keyvault code (`bad_passphrase`, `wrong_type`, `corrupt`, `unsupported`).
  - **Fallback.** `createRealmIdentity(realmId, { derive: false })` makes an independent random key for a browser that cannot derive. It is not recoverable from the seed.
  - `save()` now skips derived identities (they are non-extractable and come back from the seed); it would otherwise throw on them.

## 0.13.0

### Minor Changes

- e70ce8b: The signalling clients honour a displaced connection.

  The signalling server now lets a verified pod hold several connections (default 2), delivers a message for it to the newest, and when it displaces one it sends `{ type: 'error', code: 'replaced', reconnect: false, message }` and closes it 4409 `replaced`. `WebSocketTransport` (pod) and `SignalingClient` (core) do not reconnect a displaced connection (that would displace another in turn). The transport sets `replaced` and calls the handlers of the new `onReplaced(fn)`; the client fires a `replaced` event and sets `replaced`; the application decides whether to connect again. A 4409 close with reason `replaced` is enough even if the error frame was lost. Other closes reconnect as before, and an open-mode or older server's 4409 `podId already registered` behaves exactly as it did.

  A pod that uses the same signalling server for its primary connection and for `signalingUrl` now keeps both connected and receives each message once: when the primary is a signalling connection, a `signal` frame delivered on the secondary connection (the server sends to the newest) is handled like one on the primary.

  Older servers send none of the new frames, so nothing changes against them.

## 0.12.0

### Minor Changes

- 76f59fa: The signalling clients speak the signalling server's authenticated registration (protocol 2).

  `SignalingClient` (core) and `WebSocketTransport` (pod, signalling dialect and the `signalingUrl` connection) take an `identity` (a `PodIdentity`, whose `podId` must be the pod id). Against a server in authenticated mode they answer its single-use challenge with a signature over the origin of the URL they were configured with, the pod id and the nonce, so the server can tie the pod id to the key that proves it. Against an open-mode or older server, which sends no challenge, they register as before after a bounded wait (`challengeWaitMs`, default 2000). `authentication: 'required'` never falls back; `'off'` never signs; `origin` overrides the signed origin for a server reached under another name.

  Without an identity, against a server that requires protocol 2, they fail with a named `SignalingAuthRequiredError` (and the transport stops retrying a refusal that cannot change). Other refusals are a `SignalingAuthError` carrying the server's own `code`. With no `identity` the existing behaviour is unchanged: `SignalingClient.connect()` still resolves on open (set `waitForRegistration: true` to have it reject on a refusal), and nothing new is sent to a server that does not offer the challenge.

  What the server says about a link is surfaced without being promoted: `registration` (`{ mode, verified }`), `SignalingClient.isSourceVerified(message)`, and on `WebSocketTransport` `serverVerifiedPeers` and a `relaySourceVerified` field on each delivered message (true only for a literal `true` set by the server). A server-verified pod is still a hint: it is not a broadcast recipient, which still needs the pod's own signed hello or ack. Open-mode and older servers read as unverified.

  `fetchIceServers({ url | signalingUrl, token })` (core) fetches the server's time-limited ICE servers, sending the token as a Bearer header only (never over plain `http` to a non-loopback host, never across a redirect).

  An older peer is unaffected: nothing is added to the open-mode register frame, and the relay dialect is unchanged.

## 0.11.2

### Patch Changes

- 505c215: Defaults that still carried the project's earlier name now use `browsermesh`: the default identity's display and full names (the earlier short aliases stay), the embed widget's default container id (`#browsermesh`; an existing `#clawser` element is still found when `#browsermesh` does not exist, and an explicit `containerId` is never replaced) and the channel relay's default sender. The `ChannelRelay` BroadcastChannel name and the discovery SharedWorker name keep their earlier values on purpose, because they are rendezvous points between pages that may run different releases; both are documented in the code.

## 0.11.1

### Patch Changes

- 15d5f74: File headers, comments, log tags, READMEs and examples no longer carry the name of the private monorepo this code was extracted from. No behaviour change, with these naming additions: `BrowsermeshEmbed` is the primary export of `@johnhenry/browsermesh-embed` and `ClawserEmbed` stays as a deprecated alias; the debug switch is now the `browsermesh_debug` localStorage key and the `[browsermesh:silent-catch]` console prefix, and the old `clawser_debug` key still works as a deprecated alias.

## 0.11.0

### Minor Changes

- 5f82fe4: **BREAKING (0.x):** `SignedKeyUnlink` now requires a signed `expires`, and v1 unlinks are no longer accepted (johnhenry/browsermesh#262). Supersedes the "optional" wording of the previous changeset.

  - The signed payload domain is now `"browsermesh/keyunlink/v2\n"` and always includes `expires`. `SignedKeyUnlink.create()` throws without `expires`; `SignedKeyUnlink.forLink(parent, link)` copies the link's expiry (pass `{ expires }` for a link that never expires).
  - An unlink without `expires`, or signed under the v1 domain, fails `verify()`, is refused by `applyUnlink()`, and is dropped by `MeshKeyring.fromJSON()` (reported in `keyring.droppedRevocations` with a reason) rather than crashing.
  - `MeshKeyring` drops expired revocations from `listRevocations({ now })`, `toJSON()` and `fromJSON()`; new `pruneRevocations(now)`; `isRevoked(link, now)` ignores expired ones. A stale link arriving after its unlink lapsed is accepted only while the link itself is unexpired, so give an unlink an `expires` at least as late as its link's.

  Migration: re-issue any stored or relayed unlinks with `SignedKeyUnlink.create(..., { expires })` or `forLink()`.

- aa7ae58: `SignedKeyUnlink` takes an optional signed `expires` (ms epoch, same convention as `SignedKeyLink`), and `MeshKeyring` drops recorded revocations once they expire (johnhenry/browsermesh#262).

  - `SignedKeyUnlink.create(parent, childId, { expires })` and `SignedKeyUnlink.forLink(parent, link)`, which copies the link's expiry and namespace. `unlink.expires` and `unlink.isExpired(now)`.
  - `expires` is in the canonical payload only when set, so existing unlinks keep their exact signed bytes and verify unchanged (the `keyunlink/v1` domain is kept). Changing or removing `expires` breaks the signature.
  - `listRevocations({ now })`, `toJSON()` and `fromJSON()` omit expired revocations; new `pruneRevocations(now)`; `isRevoked(link, now)` ignores expired ones; `applyUnlink` records nothing for an already-expired unlink. A stale link arriving after its unlink lapsed is accepted only while the link itself is unexpired, so give an unlink an `expires` at least as late as its link's.

## 0.10.0

### Minor Changes

- a4b8e9c: Harden `MeshKeyring` and capability chains for use across peers. **Breaking** for unsigned chains, v1/v2-signed links and the keyring's serialised shape.

  - `verifyCryptoChain()` refuses unsigned `KeyLink`s on the path (`reason: 'unsigned'`). Pass `{ requireSigned: false }` for a purely local graph. Failures now also report `reason` (`no-path`, `expired`, `revoked`, `namespace`, `unsigned`, `bad-signature`).
  - `SignedKeyLink` signs `"browsermesh/keylink/v3\n"` + sorted-key canonical JSON of every field, including a new optional `namespace`. `MeshKeyring` takes a `namespace` option and only accepts links and unlinks for it, so a link cannot be replayed into another keyring. The v1 `a|b|c|d` fallback and `legacySignedPayload` are removed.
  - New `SignedKeyUnlink`: a revocation the parent signs, which serialises and can be relayed. `MeshKeyring#applyUnlink()` verifies and records it, removes the edge, and returns the child's descendants, which lose authority derived through it. A revoked link is refused by `addVerifiedLink()` and `verifyCryptoChain()` even if it arrives after the unlink. `unlink()` remains local only.
  - `executeSuccession()` is now async. A `transfer` needs `{ links, getPublicKey }`: successor-signed `SignedKeyLink`s, one per child, with the same relation and no wider scope or expiry. They are all verified before anything changes. `{ localOnly: true }` keeps the old unsigned re-linking, which `verifyCryptoChain()` refuses.
  - `CapabilityToken`s can be signed by their issuer (`CapabilityToken.issue()`, `token.sign()`, `token.attenuateSigned()`) over `"browsermesh/capability/v1\n"` + canonical JSON, which binds `parentId` and `depth`. `CapabilityChain#verifySignatures(getPublicKey, { rootIssuer })` also requires each delegation to be issued by its parent's holder. Unsigned tokens work as before and keep their JSON shape.
  - `MeshKeyring#toJSON()` returns `{ v: 3, namespace, links, revocations }` instead of a bare array. `fromJSON()` still reads the array. An older reader given the new shape fails to load it; it does not misread it.

  Migration: links signed by 0.5–0.9 (v2 payload) stop verifying. While migrating, open the keyring with `{ acceptLegacyV2: true }` (verification only, namespace-less links only). Find old links with `link.signatureVersion(parentPub, childPub) === 2` and re-sign them with `link.resign(parentIdentity, childIdentity, { namespace })`. Re-create v1-signed links.

## 0.9.0

### Minor Changes

- 22d25fe: `VaultIdentityStorage` and encrypted identity export/import now use `@johnhenry/keyvault` instead of hand-rolled PBKDF2/AES-GCM helpers.

  KDF change: new records are written with keyvault's current default (PBKDF2-SHA256, 600,000 iterations, up from 310,000), and the KDF parameters are authenticated along with the record.

  Compatibility:

  - Existing records still open: 310,000-iteration records, records written before `kdf`/`iterations` were recorded, and passphrases containing Unicode (read exactly as typed, with no normalisation, as before).
  - When an old record is unlocked successfully, `VaultIdentityStorage.load()` re-encrypts it with the current defaults and writes it back (best effort: a failed write-back does not fail the unlock).
  - Stored shape changes: `encryptedPrivateKey` is now a keyvault record (`{ v, t, kdf: { name, iterations, salt }, iv, ct }`) rather than `{ kdf, iterations, salt, iv, ciphertext }`. An older browsermesh-core reading a record written by this version refuses it with `Unsupported key derivation function` before attempting any decryption; it does not misread it. Upgrade every reader of a shared store before the first write by the new version.
  - `MeshIdentityManager.export(podId, passphrase)` returns a keyvault record with `encrypted: true`; `import()` reads both this and the old envelope.
  - Errors are unchanged: a wrong passphrase rejects with a `DOMException` named `OperationError` (the `VaultError` is on `cause`), and empty/`undefined`/non-string passphrases are still refused.

## 0.8.0

### Minor Changes

- 938d210: `HandshakeCoordinator` now forwards ICE configuration to the WebRTC transports it creates (#248). New constructor options `iceServers` and `iceTransportPolicy` are the defaults for `connectToPeer`, `acceptConnection` and `connectViaToken`; per-call values override them (`connectToPeer(id, { iceServers, iceTransportPolicy })`, new third argument `acceptConnection(id, offer, opts)`, new third argument `connectViaToken(token, factory, opts)`; a token's own `iceServers` sit between the per-call value and the default). ICE settings are passed to the transport as `iceServers` / `iceTransportPolicy` (previously only a `config.iceServers` shape the real `WebRTCTransport` ignored, and nothing at all on the answer side), so `iceTransportPolicy: 'relay'` with TURN entries no longer throws. With no ICE configuration, behaviour is unchanged.

## 0.7.1

### Patch Changes

- 38a87ce: Raise the `@johnhenry/browsermesh-primitives` peer range to `>=0.3.0 <1.0.0` and import `padTo` / `unpad` by name. Padding (primitives 0.3.0) no longer needs a runtime "primitives too old" check; an older primitives is now rejected by the peer range instead (#231). Also makes the `TransportHealthCheck` and `startAutoSync` tests deterministic with mock timers (#232).
- 03989a4: Fix three-pod meshes where one link came up one-way and a pod ended with no sessions (#224). `WebRTCTransport` now acts only on answers and ICE candidates from its own remote peer, applies an answer once, and unsubscribes from the shared signaler when it closes; before, every in-flight negotiation on a pod applied every peer's answer to its own `RTCPeerConnection`. `SignalingClient#on`, `onOffer`, `onAnswer` and `onIceCandidate` now return an unsubscribe function (they returned `undefined`). A signaler that does not report who a message is from keeps working unchanged.

## 0.7.0

### Minor Changes

- 774e86e: - `GroupKeyManager.encrypt()`/`decrypt()` take an opt-in `padding` option (and the constructor a default) that pads plaintext to a size bucket before sealing, so ciphertext length reveals only the bucket. Off by default.
  - The `stealth_save` / `stealth_restore` tools called `agent.saveState()` / `agent.restoreState()`, which `StealthAgent` does not have, so they always failed. They now call `hide()` / `reconstitute()` (a duck-typed agent exposing `saveState`/`restoreState` still works). The false "threshold-encrypted" wording is gone: the shards are not encrypted, and the tool descriptions say so.
  - `padding` needs `@johnhenry/browsermesh-primitives` >= 0.3.0 and throws a clear error otherwise; the peer range is unchanged.

## 0.6.0

### Minor Changes

- dd418b0: Fix the `torrent_seed`, `ipfs_store` and `ipfs_retrieve` agent tools (#195, #196).

  - `torrent_seed` takes an `encoding` parameter, `"text"` (default) or `"base64"`, and decodes `data` to bytes before seeding. Before, the string went straight to the manager and was seeded as zero bytes. The result now names the magnet URI and byte size. Invalid base64 is rejected.
  - `ipfs_store` takes the same `encoding` parameter and reports `Stored with CID: <cid> (<n> bytes)` instead of `[object Object]`.
  - `ipfs_retrieve` returns the content as UTF-8 text, or as base64 (with an explicit `encoding` field) when the bytes are not text, instead of a JSON byte-index object. An optional `encoding` parameter forces `"text"` or `"base64"`.
  - The `ipfs_*` tool descriptions now say the store is mesh-local with SHA-256 hex CIDs.

## 0.5.0

### Minor Changes

- BREAKING: `MeshIdentityManager.verify` and `IdentityWallet.verify` now take `(publicKey, signature, data)`, the same order as `crypto.subtle.verify` and `PodIdentity.verify`; they previously took `(publicKey, data, signature)`. Swap the last two arguments at every call site. An old-order call (64-byte `data` with a non-64-byte `signature`) throws a `TypeError` naming the new order instead of silently returning `false`.

## 0.4.0

### Minor Changes

- c452f21: Follow `PodIdentity.verify`'s new `(publicKey, signature, data)` order internally. `MeshIdentityManager.verify(publicKeyBytes, data, signature)` and the wallet's `verify` keep their existing signatures. The `browsermesh-primitives` peer range is raised to `>=0.2.0`, since this release requires the new order.

## 0.3.1

### Patch Changes

- Part of browsermesh#183: `engines.node` republished at its real floor.

  `engines.node` was bumped from `>=24.0.0` to `>=26.0.0` in a previous
  commit but never actually published -- the currently-published
  `browsermesh-core@0.3.0` tarball still declares `>=24.0.0`, while sibling
  `@johnhenry/browsermesh-primitives` is already published requiring
  `>=26.0.0`. Since this package peer-depends on `browsermesh-primitives`,
  its published `engines.node` was already inaccurate for anyone actually
  able to install it. This release publishes the already-correct
  `>=26.0.0` value that's been sitting in the tree.

## 0.3.0

### Minor Changes

- 6ba7b98: Multiple independent connections per peer (issue #116). Previously `WebRTCMeshManager.connectToPeer()` hard-deduped by `remotePodId` alone, so a peer already connected to could never get a second, independently-negotiated `RTCPeerConnection` -- and `PeerNode`, `webrtc-negotiator.mjs`'s signaling correlation, and `mesh-hardening.mjs`'s per-peer retry/failover/metrics scoping all assumed the same one-connection-per-peer shape.

  All of that is now additive and opt-in via a `connectionId` (defaults to `'default'`, so every existing call site is unaffected):

  - `WebRTCMeshManager.connectToPeer(remotePodId, { connectionId })` opens (or returns) an independent `RTCPeerConnection`, with its own ICE/STUN/DTLS negotiation and its own reconnect backoff. New `getConnectionsFor()`; `getConnection()`, `hasConnection()`, `listConnections()`, `closePeer()`, `broadcast()`, `getAllConnectionStats()` all became connectionId-aware.
  - `webrtc-negotiator.mjs` and `signaling.mjs` thread `connectionId` through the offer/answer/ICE exchange so two concurrent negotiations with the same peer never cross-route an answer or candidate.
  - `PeerNode.connectToPeer()`/`adoptIncomingSession()` tag the session they create with `connectionId`; `sendTo()`/`hasActiveSession()` accept an optional `connectionId` to address a specific one instead of always falling back to "most recently created". New `PeerNode.sessionsFor(pubKey)`.
  - `mesh-hardening.mjs`'s `endpointsKey(endpoints, auth)` folds `auth.connectionId` into its key. Without this fix a second `connectToPeer()` call with a different `connectionId` silently reused the first call's cached `TransportFailover` and reconnected _that_ connection instead of ever negotiating its own -- a real bug on the hardened path, not just a missing feature.
  - `@johnhenry/browsermesh-core`'s `ConnectionPool.add(peerId, transport, { purpose })` / `acquire(peerId, { purpose, select })` gained a real selector, answering the issue's second open question ("no way to request 'the connection for purpose X'").

## 0.2.2

### Patch Changes

- Fixed `SignalingClient`'s wire protocol against the real deployed signaling server (`browsermesh-servers/signaling`): `send()` sent a `to` field, but the server's forwarding logic reads `target` (confirmed directly against that server's source — a `to` field is silently ignored, and every real offer/answer/ice-candidate message was rejected with `"forwarded messages require a target field"`). Also: the receiving side (`#fire()`) preferred a self-declared `from` field over the server's own `source` attribution (stamped from the actual authenticated WebSocket connection a message arrived on) — `from` is never validated by the server before forwarding, so trusting it let any peer claim to be anyone. Now prefers `source`, falling back to `from` only for non-forwarded direct server messages. Same root-cause pattern as this session's other fixes: the test suite's mock server was shaped to match the buggy `to`/`from` fields instead of the real protocol.

## 0.2.1

### Patch Changes

- Fixed `mesh_scheduler_submit`'s `ScheduledTask` import: it reached across to the sibling `@johnhenry/browsermesh-apps` package via a monorepo-relative path (`../../browsermesh-apps/src/scheduler.mjs`) that only ever resolved inside this workspace — every standalone consumer (installing both packages via npm, e.g. via esm.sh) hit `ERR_MODULE_NOT_FOUND` on every real invocation. Now a lazy `import('@johnhenry/browsermesh-apps')`, matching the established lazy-optional-peer pattern (`@johnhenry/andbox` in `browsermesh-apps`'s own `serverless-executor-andbox.mjs`). `@johnhenry/browsermesh-apps` is now declared as an optional peer dependency. Added a regression test exercising the real import and real `ScheduledTask` shape — the existing tests only checked tool registration, never the actual call.

## 0.2.0

### Minor Changes

- Add `BrowserToolRegistry` to `compat.mjs`, alongside `BrowserTool`. Referenced in JSDoc type imports across `identity-tools.mjs`/`peer-tools.mjs` (and `@johnhenry/browsermesh-apps`'s `tools.mjs`) for a long time, but never actually defined anywhere — those files' existing `register(tool)` calling convention already matched the real class once it existed, so no other changes were needed. `register(tool)` duck-types the tool (a working `.spec` getter with a non-empty `.name`, plus a `.execute` function) rather than an `instanceof` check, since `@johnhenry/browsermesh-apps` vendors its own separate, structurally-identical `BrowserTool` for standalone use — the same reasoning `compat.mjs`'s own header comment already gives for avoiding hard class-identity assumptions. Duplicate-name registration throws rather than silently overwriting. `get(name)`/`list()`/`listSpecs()`/`unregister(name)` round out the API — `listSpecs()` returns the OpenAI-function-calling-shaped `.spec` array a real LLM tool-calling integration would need.

## 0.1.1

### Patch Changes

- Peer dependency ranges were all ">=0.0.0", which accepts any version including a future incompatible major. They are now bounded at both ends: at least the version actually required, and below 1.0.0.

  browsermesh-apps declared core, transport and discovery as required peers but never imports any of them at runtime; every reference is a JSDoc type import, and the objects themselves are injected by the caller (discovery and transportNegotiator are optional and guarded at every use; wallet is required but supplied by the consumer, who therefore already has core). Since npm 7 installs peer dependencies automatically, that made installing apps pull in three packages it only needs for types. They are marked optional in peerDependenciesMeta.

## 0.1.0

### Minor Changes

- WasmSandbox.execute() no longer invents its CPU figure. It used Math.random() and enforced the policy budget against that, so usage.cpuMs was noise and the absence of a Policy violation throw meant nothing. load() now takes the executor that actually runs the module, and execute() returns { result, cpuMs, executed }.

  MeshKeyring.fromJSON() now dispatches on the serialised shape, so a restored keyring carrying signed links actually verifies them. A keyring that previously round-tripped as valid without running any cryptography can now report invalid.

  An encrypted identity export can be imported again, and attenuation actually narrows the resource scope.

## 0.0.1

### Patch Changes

- Fix escrow_create/escrow_release/torrent_seed tools calling the wrong manager API

  Found during a 2026-08-28 feature audit of the private monorepo this code was extracted from: `escrow_create`/`escrow_release`
  called `EscrowManager.createEscrow()`/`.releaseEscrow()`, which don't exist —
  the real methods are `.create(opts)`/`.release(contractId)`. `torrent_seed`
  called `TorrentManager.seed(name, data)`, but `seed(data, opts)` takes the
  file content first — the filename was silently being seeded as the torrent's
  actual content. All three tools threw or misbehaved on every real invocation.
  Added regression tests exercising `execute()` against a duck-typed fake
  matching each manager's real public API (the existing tests only checked
  tool _registration_, never the actual call, which is why this shipped
  unnoticed).

## 0.0.0

Extracted from a private monorepo and imported into the `@johnhenry` npm scope as part of the browsermesh monorepo consolidation. Previously published unscoped as `browsermesh-core@0.1.0` (2026-07-17, manual publish, never CI-automated). Per family convention, the version restarts at 0.0.0 on scope import.

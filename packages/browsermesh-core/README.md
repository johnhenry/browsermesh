# browsermesh-core

[![npm version](https://img.shields.io/npm/v/%40johnhenry%2Fbrowsermesh-core.svg)](https://www.npmjs.com/package/@johnhenry/browsermesh-core)
[![license](https://img.shields.io/npm/l/%40johnhenry%2Fbrowsermesh-core.svg)](https://github.com/johnhenry/browsermesh/blob/main/packages/browsermesh-core/LICENSE)

Identity, crypto, peer management, and trust primitives for browsermesh.

## Why this exists

`browsermesh-primitives` gives you an Ed25519 keypair and a bare capability token; it has no opinion about *peers* -- who you've seen, how much you trust them, or what they're currently allowed to do. `browsermesh-core` is the layer that turns raw identity primitives into a working peer model: `MeshIdentityManager`/`IdentityWallet` manage which identity is active, `MeshPeerManager`/`PeerState` track who's been seen and when, `TrustGraph` accumulates trust edges into a transitive score, and `MeshACL`/`CapabilityChain`/`CapabilityValidator` turn a raw `CapabilityToken` into an actual access decision. It sits directly on `browsermesh-primitives` and nothing else -- every downstream package that needs to answer "is this peer who they say they are, and are they allowed to do this" builds on `browsermesh-core` rather than reimplementing peer/trust bookkeeping itself.

## Install

```bash
npm install @johnhenry/browsermesh-core @johnhenry/browsermesh-primitives
```

## Quick start

```js
// runnable
import { MeshIdentityManager, TrustGraph } from '@johnhenry/browsermesh-core'

// Identities: create one, sign with it, verify against its public key.
const identities = new MeshIdentityManager()
const alice = await identities.create('alice')
const bob = await identities.create('bob')

const data = new TextEncoder().encode('hello')
const signature = await identities.sign(alice.podId, data)
const publicKey = await identities.getPublicKeyBytes(alice.podId)
console.log(await identities.verify(publicKey, signature, data)) // true

// Trust: alice trusts bob, and the graph scores trust along a path.
const trust = new TrustGraph()
trust.addEdge(alice.podId, bob.podId, 0.9, ['chat'])
console.log(trust.getTrustLevel(alice.podId, bob.podId)) // 0.9
console.log(trust.isTrusted(alice.podId, bob.podId, 'chat')) // true
```

## Cross-package relationship

- **Depends on** `@johnhenry/browsermesh-primitives` (required) -- `identity.mjs`, `acl.mjs`, `keyring.mjs`, and `trust.mjs` all import their base types (`PodIdentity`, capability/wire-format primitives) from there.
- **Used by** `@johnhenry/browsermesh-apps` (optional peer) -- `peer-registry.mjs` types its registry against `MeshPeerManager`/`TrustGraph`/`MeshACL`, and several modules (`mesh-hardening.mjs`, `mesh-keepalive.mjs`, `key-distribution.mjs`) lazily `import()` this package at runtime for `RetryWithBackoff`, `TransportFailover`, `TransportHealthCheck`, `MetricsRegistry`, and the `wrapKeyForMember`/`unwrapKeyForMember` key-wrapping helpers used by CloudStorage's key-distribution service.
- **Optionally reaches back into** `@johnhenry/browsermesh-apps` itself -- `peer-tools.mjs` lazily `import()`s `ScheduledTask` from `browsermesh-apps` when a peer tool needs to schedule follow-up work. This is a genuine (narrow, optional-on-both-sides) circular relationship: neither package requires the other to load, but each reaches into the other for one specific, lazily-imported piece.

## Per-realm identities from one seed

One identity per realm, so realms cannot correlate you by key. All of them derive from one random 32-byte seed, so one
backup recovers every realm identity (design: `docs/design/realms.md`, 5.10). The methods are on `MeshIdentityManager`
and `IdentityWallet`.

```js
const mgr = new MeshIdentityManager()
mgr.createSeed()                                    // or mgr.setSeed(bytes32)
const id = await mgr.deriveRealmIdentity('my-realm-id') // non-extractable Ed25519, registered like any identity
const backup = await mgr.exportSeed('a long passphrase') // keyvault record, type 'browsermesh-realm-seed'

const fresh = new MeshIdentityManager()
await fresh.importSeed(backup, 'a long passphrase')
const same = (await fresh.deriveRealmIdentity('my-realm-id')).podId === id.podId // true

// Fallback for a browser that cannot derive: an independent random key. NOT recoverable from the seed.
await mgr.createRealmIdentity('my-realm-id', { derive: false })
```

The key is HKDF-SHA-256 over the seed (empty salt, `info = "browsermesh/realm/v1 identity " + realmId`, 32 bytes) used as
an Ed25519 private key. Different realm ids give unrelated keys. `importSeed` rejects with a `RealmSeedError` whose `code`
is the keyvault code (`bad_passphrase` also covers a modified record or header, `wrong_type`, `corrupt`, `unsupported`);
an empty passphrase throws `TypeError`. `save()` skips derived identities, which come back from the seed.

Trade-offs, accepted by decision:

- The seed is **extractable**, so any script that can run in the page can read it while it is loaded. The derived identity
  keys are not extractable. Export the seed only under a passphrase.
- Derived keys unlink **keys** across realms. They do not hide an IP address or what a relay sees.
- Random identities that already exist cannot be derived, and neither can external-signer identities.

## Adopting a key that already exists

`MeshIdentityManager#adopt(source, label, opts?)` registers an identity without ever reading its private key. `source` is
a `PodIdentity`, an Ed25519 `CryptoKeyPair` (the private key may be non-extractable, for example one a page generated with
`extractable: false` and keeps in IndexedDB), or a signer `{ publicKey, sign(data) }` for a key that lives elsewhere (the
shape `PodIdentity.fromSigner()` takes; `opts.check: true` makes one test signature).

```js
// runnable
import { MeshIdentityManager } from '@johnhenry/browsermesh-core'

const keyPair = await crypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify']) // non-extractable
const mgr = new MeshIdentityManager()
const { podId } = await mgr.adopt(keyPair, 'page-key')
const signature = await mgr.sign(podId, new TextEncoder().encode('hello'))
console.log(podId.length, signature.length) // 43 64

try { await mgr.export(podId) } catch (err) { console.log(err.code) } // IDENTITY_NOT_EXPORTABLE
```

The pod id is derived from the public key; a `PodIdentity` whose `podId` does not match its key is refused, and adopting a
pod id the manager already holds returns the identity it holds. An adopted identity signs like any other and can be the
node's identity (`createMeshNode({ identityManager, identity: { podId } })`). Where the private key cannot be read (a
non-extractable key, a signer, a derived realm identity), `export(podId)` throws `IdentityNotExportableError`
(`code: 'IDENTITY_NOT_EXPORTABLE'`) and `save()` skips the identity (logged as `identity:save:skipped`): keep the key pair
or the signer yourself and adopt it again after a reload.

## Verifying key links and capabilities from peers

- `MeshKeyring#verifyCryptoChain(from, to, getPublicKey)` requires every link
  on the path to be a `SignedKeyLink` signed by both ends, unexpired, in the
  keyring's `namespace` and not revoked. Unsigned `KeyLink`s (from `link()`)
  are refused unless you pass `{ requireSigned: false }`.
- `SignedKeyLink`s sign `"browsermesh/keylink/v3\n"` + sorted-key canonical
  JSON, including an optional `namespace`. Give the keyring and its links the
  same namespace (`new MeshKeyring({ namespace })`,
  `SignedKeyLink.create(p, c, rel, { namespace })`) so a link issued for one
  keyring is refused by another.
- Revoke an edge with `SignedKeyUnlink.create(parentIdentity, childId)` and
  `keyring.applyUnlink(unlink, parentPub)`. Unlinks serialise, can be relayed
  to peers, and cut off every descendant of the child. `unlink()` is local only.
- A `SignedKeyUnlink` REQUIRES a signed `expires` (ms epoch, like
  `SignedKeyLink`): `SignedKeyUnlink.create(p, childId, { expires })` throws
  without one, or use `SignedKeyUnlink.forLink(parentIdentity, link)`, which
  copies the link's expiry and namespace (pass `{ expires }` for a link that
  never expires). It signs `"browsermesh/keyunlink/v2\n"` + canonical JSON.
  **v1 unlinks (no `expires`) are no longer accepted**: `verify` is false,
  `applyUnlink` throws, and `MeshKeyring.fromJSON` drops them (listed with a
  reason in `keyring.droppedRevocations`). Once an unlink expires the keyring
  stops counting it: `listRevocations({ now })`, `toJSON()` and `fromJSON()`
  drop it, `pruneRevocations(now)` drops them explicitly and returns the
  count, and `applyUnlink` records nothing for an already-expired one. Rule:
  an unlink should expire no earlier than the link it revokes (what `forLink`
  does). If it expires sooner, the revocation lapses and a stale copy of the
  link is accepted again, but only while the link itself is unexpired;
  `verifyCryptoChain` always refuses an expired link.
- `executeSuccession(primary, { links, getPublicKey })` with a `transfer`
  policy needs successor-signed replacement links (`{ localOnly: true }` keeps
  the old unsigned behaviour).
- Before a capability chain crosses peers, sign it (`CapabilityToken.issue`,
  `token.attenuateSigned`) and check it on arrival with
  `chain.verifySignatures(getPublicKey, { rootIssuer })`.

**Migrating links signed before 0.10 (v2 payload).** They no longer verify by
default. To migrate, load them into a keyring with `{ acceptLegacyV2: true }`
(verification only, never for signing), find them with
`link.signatureVersion(parentPub, childPub) === 2`, and re-sign each with
`link.resign(parentIdentity, childIdentity, { namespace })`. v1
(`a|b|c|d`) signatures are no longer accepted at all; re-create those links.

## Authenticated signalling (protocol 2)

The `browsermesh-servers` signalling server can run in `AUTH_MODE=authenticated`: it sends each connection a single-use challenge and registers a pod only when the pod id is the hash of the Ed25519 key that signs the server's origin, the pod id and the nonce. A client that does not speak it is refused (`protocol-unsupported`); in open mode every peer is stamped `verified: false`.

`SignalingClient` speaks both. Give it an `identity` (a `PodIdentity`, whose `podId` must be `localPodId`):

```js
const signaler = new SignalingClient({ url: 'wss://signal.example.org', localPodId: identity.podId, identity })
await signaler.connect()        // resolves on `registered`; rejects with the server's refusal
signaler.registration           // { mode: 'authenticated', verified: true }
signaler.onOffer((data, from) => {
  if (signaler.isSourceVerified(data)) { /* the server vouched for `from` */ }
})
```

- With an identity it answers the challenge, signing the origin of `url` (or `origin`, for a server reached under another name; never the origin the challenge names). Against an open-mode or older server, which sends no challenge, it registers as before after `challengeWaitMs` (default 2000). `authentication: 'required'` never falls back (`SignalingAuthError`, `code: 'no-challenge'`); `'off'` never signs.
- Without an identity against an authenticated server it fails with `SignalingAuthRequiredError` (`code: 'auth-required'`). By default such a client keeps the old behaviour (`connect()` resolves on open) and the refusal is announced as an `auth-error` event and `lastAuthError`; pass `waitForRegistration: true` to have `connect()` reject instead. With an identity `connect()` waits for `registered` by default. Other refusals carry the server's own `code` (`bad-nonce`, `challenge-expired`, `bad-pod-id`, `bad-key`, `bad-signature`, `pod-id-mismatch`).
- `isSourceVerified(message)` is true only when the server stamped `sourceVerified: true` on a forwarded message (it overwrites whatever the sender put there). It is the server's statement about the link, not proof about the peer's payload; open-mode and older servers read as false.
- **Displaced connections.** In authenticated mode one verified pod may hold several connections (the server's `MAX_CONNECTIONS_PER_POD`, default 2); past the limit the oldest is sent `{ type: 'error', code: 'replaced', reconnect: false }` and closed 4409 `replaced`. `SignalingClient` never reconnects by itself; it fires a `replaced` event (`client.on('replaced', (notice) => ...)`) and sets `client.replaced`, and calling `connect()` again is the application's decision. A 4409 `replaced` close alone is enough. An open-mode or older server's 4409 `podId already registered` is no `replaced` (an ordinary `error` event, and then `onRegistrationRefused`; `connect()` rejects with it when it waits for registration).
- A client in `auto` mode can be pushed into the open flow by something that strips the challenge from an unprotected `ws://` link; use `wss://` and `authentication: 'required'` where that matters.

`fetchIceServers({ url | signalingUrl, token })` calls the server's `GET /ice-servers`, which answers only a caller that sends `Authorization: Bearer <ICE_API_TOKEN>` or is the same origin as the server, and returns time-limited TURN credentials. The token is sent as a header only, never over plain `http` to a non-loopback host, and a redirect is never followed with it. Failures are named: `ice-unauthorized`, `ice-rate-limited`, `ice-bad-response`, `ice-insecure-token`. Pass the result as `iceServers` to `HandshakeCoordinator`.

## Dialling through `HandshakeCoordinator`

Either pod can call the other; the one that is called only has to listen:

```js
coordinator.onIncomingConnection(({ remotePodId, offer }) => {
  if (isWelcome(remotePodId)) return coordinator.acceptConnection(remotePodId, offer)
})
```

Only the lower pod id of a pair ever sends an offer, so two pods that dial each other at once end with one connection. When the higher id calls, it asks the other pod for its offer: the listener above then receives `offer` as `{ type: 'request-offer' }` (no `sdp`), and `acceptConnection()` sends the offer. A pod that does not accept sends nothing, and the caller times out.

The request travels as `{ type: 'signal', signal: 'request-offer' }`, which existing signalling servers already forward. A pod on a release that predates it ignores it: the higher id's call then times out unless that pod dials too, as it always did. If you pass a signalling client of your own, its `requestOffer()` and `sendAnswer()` messages must reach the other pod in the order in which they were called: a request that arrives after the answer counts as a sign that the connection was lost, and a slow one is then replaced.

When a connection closes, the coordinator forgets it, and the next `connectToPeer()` makes a new one, also when you call it in the transport's own `close` handler.

When a message is lost, both sides give up by themselves. The side that offered gives up 30 s after its offer if no answer has come. The side that answered gives up after 35 s without a connection, or when a different offer comes from the same peer: that offer is then answered in place of the first. So a second dial connects. An answer that comes after the offering side gave up is ignored. If it comes while that side is dialling again, for example because its page was reloaded in the meantime, it is told from the right one by the ICE user name fragment of the offer, which `WebRTCTransport` puts into the answer (`answers`), and is not used. An answer from an older release, or through signalling that passes on only `type` and `sdp`, does not say that, and is used. The connection cannot come up then. When the right answer comes too, the coordinator waits 2 s, and then the same dial sends a new offer, as long as its `timeout` has not passed. When that happens again, it first pauses for a random time of up to 3 s, so that two tabs with the same id do not keep offering in step. This needs this release on both sides, and the `WebRTCTransport` of the same release: an older answering side ignores the new offer, and with an older transport the dial fails after the 2 s.

In Node, a new connection rarely closes by itself right after the answer. A dial then tries once more, in the time that is left, whichever side dials. When only the side that answered notices, and it dials, the other side offers again 3 s after the answer. When a connection closes by itself on the side that answers before it has opened, that side says so (`{ type: 'signal', signal: 'offer-failed', iceUfrag }`), and the other side offers again at once, whichever side dials. A signalling client of your own needs `sendOfferFailed(podId, iceUfrag)` and `onOfferFailed((data, fromPodId) => {})` for it; without them the dial ends at its timeout. So `onIncomingConnection()` can be called twice for one peer: count connections at the `connected` event. This needs this release on both sides, and the `WebRTCTransport` of the same release: an older answering side ignores the new offer, and an older offering side does not make one, so the dial then fails at its timeout.

The answering side does not let every offer end the answer under way. An offer without a usable SDP is refused, and a dial that waits for the real offer does not fail because of one that came first. A different offer takes over only after the first has had 400 ms. When its ICE is connected by then, it has one second, or on a slow network six times as long as ICE took, up to 3 s. ICE needs one round trip, so this protects the first connection only while a round trip takes less than 400 ms: on a slower network, two tabs with the same id that dial at the same time end each other's first attempts, and one connects only after some of the pauses above, which can take 10 to 25 s. A peer gets at most four new connections per second, one at a time, and of the offers that wait only the newest counts. An offer that was replaced is not answered again. When the signalling server vouched for the sender of the first offer (`sourceVerified`), an offer without that takes over only after 3 s. With a signalling server that neither stamps nor checks who sends (`sourceVerified` is missing), somebody who sends offers under a peer's id from before a dial can keep that dial from connecting: with an offer about every 400 ms or faster on a fast network, and with fewer on a slow one.

A signalling server can say that a page has left (`peer-gone`, with the `sourceSession` that it stamps on forwarded messages). An offer of the page that came after it then takes over at once instead of waiting its 400 ms to 3 s. An offer that the server vouched for still gives way to one without that only after 3 s. The word is a hint, as a page can lose its signalling and live on: it ends neither a connection nor the attempt under way. For your own use there is `signalingClient.onPeerGone((podId, session) => {})`; do not close a connection because of it. With a server that does not send it, everything is as described above.

A peer can go away while its offer is being answered, for example because its page is reloaded, and be back without knowing of that offer. A dial that waits for this answer asks the peer for a new offer 5 s after the answer began (at once, if that was longer ago), and again after pauses of 10 s, 20 s and so on. When ICE is connected but took more than about 0.8 s, it waits six times as long as ICE took, up to 10 s. The peer needs a release that knows the request. A peer that is only slow offers again at most once for it. This has a price: when the side that waits for the offer dials, and the handshake needs more than about 5 s, it is started over once and takes about 5 s longer, so a dial with a short `timeout` of its own can fail where it connected before. The default of 30 s leaves room for that. An application that is slow to accept can hear `onIncomingConnection()` more than once. This does not help when the connection was already open: it counts as connected until WebRTC notices.

A dial also goes on when the signalling server says that the peer left and has registered again, or that it was not there when it was dialled and has come since. Then what the dial had sent is lost, and it sends it once more 0.2 s after the peer has registered: the side that offers makes a fresh offer, the other side asks for one. If the peer had answered, it may have lost only its signalling, so that attempt has 3 s from the answer first. `onIncomingConnection()` hears it again if it is still the same page: count connections at the `connected` event, and **always accept the newest offer**. The dial has given up the earlier one, so an application that accepts only the first lets it run into its timeout. If the peer registers again and again, the third repeat and those after it wait 1 to 8 s. Nothing is needed on the peer's side, but the server has to announce peers. It does not with `PEER_DISCOVERY=none`, and not when a new connection of a pod replaces one that the server still has; the dial then goes on as described above. A signalling client of your own needs `onPeerAbsent((podId) => {})` and `onPeerRegistered((podId) => {})` for it.

**A peer that vanished while it was connected, and is back.** A page that is gone without a close counts as connected for up to about 30 s. If the signalling server has said since then that the peer left and registered again, the next `connectToPeer()` does not simply return that connection. It makes another one beside it, and resolves with that when it opens. So does an offer of the peer that you accept.

- **The earlier connection is not closed**, as a new one proves nothing about it. The result, and the `connected` event, have it as `previous`. Close it once you know that the new one is with the same peer. If you do not, the two oldest and the newest stay open; the coordinator closes the others.
- **Check who the peer is again.** What you found out over the earlier connection does not hold for the new one: with an open-mode server a pod id belongs to whoever registers it while it is free, so the next dial after a pod has left the server can reach somebody else. An authenticated server gives an id only to the holder of its key.
- **A peer that only lost its signalling** still has the connection and makes no other one. The dial then returns the one that is there, after 3 s, and later dials do so at once.
- **When somebody answers but no connection opens**, the dial returns the one that is there after 10 s. The new one can still open later: the `connected` event tells.
- **A peer that never left the server** costs nothing: the dial returns the connection at once, as before.
- **A peer that is gone and not back** still looks connected until WebRTC notices.

A side that closes and dials again at once can be faster than its own close. The other side then still counts as connected; it remembers the newest offer, or request for one. If the other side turns out to have closed the connection within the next 5 s, or the connection breaks, it is announced to `onIncomingConnection()` like a new one, so an offer can be announced twice. Accept it to connect again. When this side closes the connection, what was remembered is dropped. For this the transport has to say who closed: `WebRTCTransport` passes `{ local }` to its `close` callbacks.

`connectToPeer(id, { timeout })` ends at `timeout` ms (30 s without the option), whatever it is waiting for. It then rejects with `code: 'CONNECTION_TIMEOUT'`, and its attempt is closed, so the next call starts a new one. Two tabs with the same id are one case where that matters: a tab that got the answer to the other tab's offer has an answer, but no connection can come from it. Calls for the same peer share one attempt. Each has its own time, and the attempt is closed when the last one is over.

When the signalling server refuses the registration (for example `podId already registered` in open mode), a dial whose offer, or request for one, was sent on that connection rejects at once with `code: 'REGISTRATION_REFUSED'`; `cause` is what the server said. So does every new dial that needs the server, until you call the client's `connect()` again, which it never does by itself. A connection that is already being made goes on, and the side that offers can still dial a direct endpoint (`endpoints`). `SignalingClient` says the same in `refusal` and to `onRegistrationRefused((error) => {})`; a signalling client of your own needs both for this, else such a dial ends at its timeout.

## Padding group-key envelopes

`GroupKeyManager.encrypt()` leaks the exact plaintext length to anything that
sees the ciphertext (a relay, for instance). Pass `padding` to round the
plaintext up to a size bucket before sealing it:

```js
const { ciphertext, iv, epoch } = await keys.encrypt(bytes, { padding: true });
const back = await keys.decrypt(ciphertext, iv, epoch, { padding: true });
```

`padding: true` uses buckets of 256 / 1024 / 4096 / 16384 bytes (larger
payloads round up to a multiple of 16384); `{ buckets: [...] }` picks your own;
`new GroupKeyManager({ ..., padding })` sets the default. Ciphertexts are then
`bucket + 16` bytes. Sender and receiver must agree on the setting (the padded
plaintext is not self-describing). Off by default; no cover traffic or timing
protection is provided.

## API

Every export, with its kind, signature and source file, is listed in the [generated API index](https://github.com/johnhenry/browsermesh/blob/main/docs/api/core.md).

The package root exports these modules. A second entry point, `@johnhenry/browsermesh-core/compat`, exports the `BrowserTool` and `BrowserToolRegistry` shims that the tool classes below extend when used standalone (`BrowserTool#execute()` throws "not implemented" by design).

| Module | Key Exports |
|--------|-------------|
| identity | `MeshIdentityManager`, `AutoIdentityManager`, `IdentitySelector`, `PodIdentity`, `derivePodId` |
| identity-tools | `IdentityCreateTool`, `IdentityListTool`, `IdentitySwitchTool`, `registerIdentityTools` |
| keyring | `MeshKeyring`, `KeyLink`, `SignedKeyLink`, `SignedKeyUnlink`, `SuccessionPolicy` |
| group-keys | `GroupKeyManager`, `GroupState` |
| peer | `PeerState`, `MeshPeerManager` |
| peer-tools | `MeshPeerToolsContext`, `registerMeshPeerTools` + 30 BrowserTool subclasses |
| handshake | `HandshakeCoordinator`, `SignalingClient`, `DirectInputHandshake` |
| acl | `MeshACL`, `ScopeTemplate`, `RosterEntry`, `InvitationToken` |
| capabilities | `CapabilityToken`, `CapabilityChain`, `CapabilityValidator`, `WasmSandbox` |
| trust | `TrustGraph` |
| hardening | `RetryWithBackoff`, `TransportHealthCheck`, `ConnectionPool`, `TransportFailover` |
| identity-base | `IdentityManager`, `compileSystemPrompt`, `detectIdentityFormat` |
| identity-wallet | `IdentityWallet` |

## TypeScript

No bundled declarations: the package has no `types` entry, so TypeScript reports the module as untyped (implicit `any`) unless you declare it yourself.

## Provenance

Extracted from an earlier monorepo, where it was published to npm unscoped as `browsermesh-core@0.1.0` (2026-07-17). This is its first release as part of the `@johnhenry/browsermesh` monorepo; the version restarts at `0.0.0` per family convention.

## License

MIT

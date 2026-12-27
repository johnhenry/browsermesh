# Changelog

## 0.10.2

### Patch Changes

- 3ca9ced: WebKit on Linux sometimes refuses to make an Ed25519 or X25519 key ([WebKit bug 307095](https://bugs.webkit.org/show_bug.cgi?id=307095)); it is now asked up to five times, and `probeEd25519Support()` and `probeX25519Support()` no longer keep a `false` that comes only from such a refusal.

## 0.10.1

### Patch Changes

- 4556b24: A time in milliseconds that is longer than a timer can wait (2147483647 ms, about 24.8 days) no longer takes effect at once.

  Timeouts, grace times, idle limits, retry delays and intervals such as `stop({ graceMs })`, `requestTimeoutMs`, `connectTimeoutMs` and `idleMs` were given to `setTimeout()` as they are, and a timer that is too long fires after 1 ms. They now wait as long as a timer can. Options that take `Infinity` work with it where they fired at once before; options that refuse it still do.

## 0.10.0

### Minor Changes

- 93727ff: A peer that is running stays in the results for as long as it runs. Before, it disappeared for others after its `ttl` (30 seconds by default), because every announcement carried the time the record was made (#541).

  What you may have to change:

  - **`PexStrategy`: call `removePeer(id)` when a connection closes.** A connected peer is now there until you do; before, it was forgotten after 30 seconds either way. A peer known through others lives for three exchange intervals (30 seconds at least) after somebody was last connected to it.
  - **`DhtDiscoveryStrategy#query` leaves out a record whose `ttl` has passed** since it was last stored on the node. A record that was announced once used to be found for good; announce it again, as a `DiscoveryManager` does, or give it a longer `ttl`. The result is a `DiscoveryRecord` with the local time in it and with the fields your app added. The stored value and its signature are not touched. A value that is not a discovery record is returned as before.
  - **`RelayStrategy` follows the relay.** A peer is there until the relay says it left, or sends a list without it; before, it was forgotten 30 seconds after it joined. When the connection to the relay is lost, its peers live for their `ttl`.
  - **`ttl` of a `DiscoveryRecord`:** a value that is not a number of 0 or more is now the default, 30 seconds. A record received from another peer lives 24 hours at most after its last sign of life.

  Also:

  - New: `DhtNode#ageOf(key)`, how long ago a key was last stored on the node.
  - `DiscoveryManager#announce` sends the time of each announcement as `discoveredAt`, so receivers on an earlier release see the peer too. The record you passed as `localRecord` is not changed, unless it is an instance of your own subclass.
  - `DiscoveryManager` reports a peer as lost only when none of its strategies has it any more. Before, one strategy was enough. A strategy of your own can implement `_current(podId)` to take part.
  - `DiscoveryManager#removeStrategy`: what the removed strategy finds afterwards no longer counts, and peers that only it knew are gone after their `ttl`.
  - `BroadcastChannelStrategy` counts the `ttl` from the moment an announcement arrives, on the receiver's clock. An announcement that is not newer than one already heard from that peer is ignored.
  - A `pex-exchange` message has a new optional field, `ages`; earlier releases ignore it. A connection that throws no longer keeps the list from the others.

### Patch Changes

- f80320e: `SharedWorkerRelayStrategy` now finds peers with its default worker. Each page started the worker from a new `blob:` URL, and a browser shares a `SharedWorker` only between pages that give the same URL and name, so every page had a worker of its own and `query()` never returned anyone. The default worker is now a `data:` URL, the same in every page.

  - Its name is `browsermesh-mesh-relay` and a random token that the pages of an origin share through `localStorage` (key `browsermesh-mesh-relay`). A page embedded in another site has a storage of its own there, so it does not meet the pages outside; without the token it would in Firefox. No page could meet another one under the earlier name, so there is no transition to make.
  - `start()` now rejects if the default worker does not start. A page with a Content-Security-Policy needs `worker-src data:` for it (it needed `worker-src blob:` before), and the page needs a usable `localStorage`; or pass a `createWorkerFn` of your own. Nothing changes for a strategy that passes `createWorkerFn`. `DiscoveryManager.start()` rejects as a whole on a page whose policy blocks the worker: the strategies after this one are not started, and nothing is announced.
  - The worker forgets a page that was closed when the `ttl` of its record has passed since it was last announced.

## 0.9.0

### Minor Changes

- 4dcfca9: **Breaking:** the deprecated `clawser_debug` localStorage key no longer turns on the debug log of caught errors. Set `browsermesh_debug` to `'true'` instead.

### Patch Changes

- e391d96: Documentation only, no behaviour change.

  - discovery: the README says `MeshFetchRouter` answers `mesh://` and `*.mesh.local` on the app's own origin (addressing, not isolation) and points to serving an untrusted peer's site from a separate origin.
  - apps: the README's contents list names every section.
  - meshctl: the README no longer says both that `--wsh-relay` was run against a deployed relay and that it was not; the automated tests use the in-process relay, and the one deployed run was manual.
  - transport: the two module rows that sat outside the API table are back in it, and the note about the root's `node` shim says it is still present in 0.13.
  - egress: "the example below" now points at the example, which is above.
  - apps, discovery: source comments no longer cite a file path on a development machine.

## 0.8.1

### Patch Changes

- 31e4c2c: Documentation: each README links the generated API index for its package, which lists every export with its kind, signature and source file. The `browsermesh-netway` module comment now imports from the scoped package name.
- 7c9490e: Documentation and metadata. Each README now follows one order (what it is, Install, Quick start, guides, API, TypeScript, Provenance, License) and has a quick start that runs as written. `kernel` and `netway` now declare their existing `index.d.ts` through `types` and an exports `types` condition, so TypeScript finds the declarations. `core`, `discovery`, `embed`, `sync` and `transport` gain `keywords`.
- 04b3582: Documentation: every link in a package README is now an absolute GitHub URL, so the links to the guides, design pages, examples and other packages work on the npm page (a repository-relative link is dead there). `browsermesh-egress` documents `--connect-by-resolved-address` and `--keep-alive-ms` in its command line section, and `browsermesh-realm`'s README title no longer repeats the scope.

## 0.8.0

### Minor Changes

- bff088e: Fix three bugs (#434). Minor, because `SwimMembership` gains options (`maxPiggyback`, `retransmitMultiplier`, `maxQueuedUpdates`), `SwarmCoordinator` gains `stop()`, and the gossip behaviour changes.

  - `SwimMembership` now disseminates updates SWIM-style: each update rides up to `ceil(retransmitMultiplier * ceil(log2(n + 1)))` messages (default multiplier 3), least-transmitted first, at most `maxPiggyback` (default 8) per message, then is retired; updates a pod learns are passed on, and a message from an unknown peer introduces it. Seeds in a chain now converge. The wire format and the precedence rules are unchanged.
  - `SwarmCoordinator` (given `swim`) now drops a member on SWIM `left` as well as `dead`, brings it back on a higher-incarnation `alive`, chains callbacks already set on the SWIM instance, and has `stop()` to unhook.
  - Importing the package no longer prints Node's `ExperimentalWarning` about `localStorage`.

## 0.7.0

### Minor Changes

- 34687ff: The DHT that `createMeshNode({ enableDht })` runs can now store under the pod's own key and check what it is sent, both opt-in.

  - **discovery:** `DhtDiscoveryStrategy` takes `storePolicy` (handed to its `DhtNode`), `now`, `signStore(key, record)` (called by `announce` to sign the record it stores; a signer that throws stores nothing) and `onStoreRefused`; `strategy.storePolicy` and `dhtNode.storePolicy` report what is in force. With none of them the strategy is what it was.
  - **apps:** `createMeshNode({ enableDht, dhtSignStores, dhtStorePolicy, dhtStoreLifetimeMs })` and `createMeshDht({ signStores, identity, storePolicy, storeLifetimeMs })`. `dhtSignStores` signs the record the node announces with the pod's key (a `seq` that rises with every announce, an expiry 24 h ahead by default); `dhtStorePolicy: 'open' | 'owned'` makes this node check the stores it receives (`'owned'` holds only records that carry a valid proof, and needs `dhtSignStores`). Off by default. A node that does not check ignores the proof, so signing is safe in a mixed swarm; an `'owned'` node does not hold a record from a node that does not sign. With an older discovery package that ignores these options, `createMeshDht` throws instead of quietly storing unsigned.

## 0.6.0

### Minor Changes

- af7d3ab: Who may store under which DHT key. A `DHT_STORE` message may carry an optional proof `auth` (`signDhtStore`: the writer's Ed25519 key, a `seq`, an absolute expiry, and a signature over the key, the canonical value digest, `seq` and expiry); the stored value is unchanged, so readers of older nodes see what they always saw. `DhtNode` takes an opt-in `storePolicy`: in `mode: 'open'` an unsigned store is accepted as before unless the key is owned, and a verified proof owns a pod-id key (only that pod), a `stealth:<id>:shard3:<n>` key or an agent-anonymous 64-hex key (the first valid signer); in `mode: 'owned'` every store needs a proof and any key outside `openPrefixes` is owned by its first signer. An owned key is replaced only by its owner with a higher `seq`, and an entry never outlives its signed expiry. Bounded, named refusals (`value-too-large`, `store-full`, `writer-quota`, `rate-limited`, `lifetime-too-long`, `expired`, `stale-seq`, `owned-key`, `not-key-owner`, `unsigned-store`, `bad-auth`, `malformed`), counted in `storeStats` and passed to `onRefuse` with a short hash of the key and never the value. A node without a policy is unchanged (its `store()` now returns `{ stored: true }`); with one, a store answers with a promise and a ping reply carries `caps`. `StealthAgent` gains `ownedStores` (with an identity and shard format 3): each shard of an anonymous agent is stored under its own writer key derived from the identity (`deriveWriteSigner`, which refuses a non-deterministic signer), so the keys are unchanged and unlinked, group members who hold the lookup nonce can read but not store, and a refused store throws `store-refused`. New exports: `signDhtStore`, `verifyDhtStore`, `dhtStoreSigningBytes`, `deriveWriteSigner`, `canonicalJson`, `classifyStoreKey`, `podIdOfPublicKey`, `DHT_STORE_REFUSALS`, `DhtAuthError`.
- 6f993d0: Shard format 3, part one: a real checksum. `StealthAgent` takes `shardFormat` (`2` by default, which writes exactly what it always wrote; `3`, or `[2, 3]` to write both), `readFormats` (default `[2, 3]`) and the async `hideAsync()` / `reconstituteAsync()`. A format 3 shard record carries `checksum: "s256." + base64url(SHA-256(...))`, the whole digest over the shard's bytes, index, threshold, total, parity code and state length (no agent id, so an anonymous record names nothing). On the unsigned path it is a real corruption check where the character-code sum was not; on the signed path it is checked before the signature, so damage (`stats.shardCorrupt`) and a signer the reader does not trust (`shardBadSignature`) are counted apart, and the signature covers it instead of a separate data digest. Format 3 records are stored under different DHT keys (`stealth:<agentId>:shard3:<i>`, or the `lookup/3` label for anonymous keys), so an older peer never reads one and never mis-verifies it; a reader takes the newest complete write across both formats. Exports `stealthShardChecksum`. The synchronous `hide()` keeps writing format 2 and throws `async-required` if `shardFormat` includes 3.
- 6f993d0: Shard format 3, part two: Reed-Solomon parity. With `shardFormat` including 3 the state is cut into byte shards and `totalShards - threshold` parity shards of a systematic Reed-Solomon erasure code over GF(2^8) (polynomial 0x11d, Cauchy matrix), so any `threshold` of `totalShards` valid shards rebuild the state, data shards included: the defaults 3 of 5 survive two lost shards where the old XOR parity survived one data shard. `parity: 'xor'` keeps the old single-loss parity under the new checksum. A format 3 state also carries its byte length (a trailing NUL is no longer stripped) and must be well-formed UTF-8 text of at most 8 MiB in at most 64 shards; refusals are `not-well-formed`, `state-too-large`, `too-many-shards`. New exports `rsEncode`, `rsDecode`, `ParityError`, `MAX_RS_SHARDS`. Protects against lost shards, not forged ones, and is separate from the Shamir key sharing. No new dependency: the arithmetic is in the package, with the GF(2^8) table checked against the published QR code field values and the parity checked against a second implementation in the tests.
- a8b7057: On-demand share release round for threshold-shared group secrets. A group member asks the share holders for their shares when it needs the secret (`requestShareRelease`), instead of only holding shares dealt up front. A holder (`createShareHolder`, over the protocol channel named by `stealthReleaseChannel(agentId)`, `stealth:<agentId>:share:release`) answers only members of its roster: the request is signed by the member, bound to one holder, a time and a nonce, and names the agent only by a hash tag. A holder checks size and version, addressee and freshness, a per-requester rate limit, the signature, a replay cache, membership (before it looks at the tag, so a non-member learns nothing about what it holds), the epoch floor (`minEpoch`, `retire()`), and an optional `approve` hook; it answers with its signed share sealed to the requester (X25519, HKDF, AES-256-GCM) and signed by the holder, or a named refusal (`RELEASE_REFUSALS`). The reader verifies every share against the dealer, `minEpoch` and `holders`, stops at the threshold, and reports released, refused and unreachable holders; fewer than `t` valid shares throws `below-threshold` with those counts. Shares and the existing threshold module are unchanged (`v: 1`), the messages are new, and a peer that does not run the channel is simply unreachable. Off by default: nothing sends or answers a release request unless the application wires it. New exports: `createShareHolder`, `requestShareRelease`, `createReleaseRequest`, `createReleaseResponse`, `stealthReleaseChannel`, `stealthReleaseTag`, `RELEASE_REFUSALS`.

## 0.5.0

### Minor Changes

- b1b179f: Opt-in threshold sharing of the StealthAgent group secret (`dealStealthShares`, `reconstructStealthSecret`,
  `verifyStealthShare`, `thresholdEpochKeys`): the owner pod deals a fresh 32-byte secret `t`-of-`n` (Shamir over GF(2^8),
  through the audited `shamir-secret-sharing` library, a new dependency loaded on first use), signs each share over
  agent, group, epoch, index, holder and threshold, and holders recombine it from any `t` valid shares. Fewer than `t`
  shares recombine nothing; a share that was altered, relabelled or dealt by a dealer the reader does not name is refused
  and counted; epochs are never mixed, and `minEpoch` and `holders` refuse the shares of an earlier epoch or of a member
  who left. Off by default and separate from `StealthAgent`: no shard record, DHT key or envelope changes, so an older
  peer is unaffected. Design, threats and what is not protected: `docs/design/stealth-threshold.md`.

## 0.4.0

### Minor Changes

- 9963cac: `StealthAgent` can sign its shards and store them under keys that do not name the agent (#230).

  With an `identity` option (a `PodIdentity`), every shard the agent stores is signed (Ed25519, over the agent, the DHT key it lives under, its index, the write's sequence number, its content and the lookup nonce) and every shard it reads is verified: `hideSigned()` / `reconstituteSigned()` / `tryReconstituteSigned()` / `isRecoverable()`, and `hideEncrypted()` / `reconstituteEncrypted()` / `tryReconstituteEncrypted()` do the same. A shard that does not verify, is signed by a key the agent does not trust (its own, plus `trustedKeys`), or belongs to an older write is refused and counted in `stats`; the newest complete write is used. A shard with no signature (an older peer) is refused unless `allowUnsigned: true`. An agent with an identity throws `async-required` from the synchronous `hide()` / `reconstitute()` / `isViable()` rather than write or read unsigned by accident.

  With a `lookupNonce` (derive it with the new `deriveStealthLookupNonce(groupSecret, agentId, epoch)`) the DHT keys are `hex(SHA-256(agentId, nonce, index))` and the stored records carry no agent id, shard id or public key, so a DHT observer without the nonce cannot link a key to the agent or one agent's shards to each other by key.

  Opt-in: an agent without `identity` behaves exactly as before, including what it writes to the DHT. Agents with an identity read an unsigned shard as refused by default; that is the one default to know about when moving an existing agent to an identity (`allowUnsigned: true` reads old shards, or re-`hide` once). Shards are still plaintext slices unless the encrypted methods are used; threshold sharing of the key is not built (see the design note and the follow-up issue).

## 0.3.1

### Patch Changes

- 505c215: Defaults that still carried the project's earlier name now use `browsermesh`: the default identity's display and full names (the earlier short aliases stay), the embed widget's default container id (`#browsermesh`; an existing `#clawser` element is still found when `#browsermesh` does not exist, and an explicit `containerId` is never replaced) and the channel relay's default sender. The `ChannelRelay` BroadcastChannel name and the discovery SharedWorker name keep their earlier values on purpose, because they are rendezvous points between pages that may run different releases; both are documented in the code.
- 50835f4: `DhtNode` takes an optional `now` clock (default `Date.now`) that its stored values expire against, so TTL expiry can be driven without waiting. `MeshRouter` announces a routed message that ran out of TTL as a `drop` event with reason `ttl-expired` (it was only logged before).

## 0.3.0

### Minor Changes

- aaa4903: `StealthAgent` gains an opt-in `keyring` option (`StealthKeyring`): sealed state uses a v2 envelope with a key id (so keys rotate with overlap), a sequence number and issue time (older state is refused as replayed, `maxAgeMs` refuses stale state), and the agent id and message type as AES-GCM associated data, with a per-key message budget. New `sealStealthMessage` / `openStealthMessage` / `StealthError`, `tryReconstituteEncrypted()` (a quiet, counted failure for peers without the key, plaintext or foreign state) and `stats`. The single-`key` v1 path and the plaintext `hide()` / `reconstitute()` are unchanged. The README now states what StealthAgent hides and from whom; threshold key sharing is documented as a design only.

### Patch Changes

- 15d5f74: File headers, comments, log tags, READMEs and examples no longer carry the name of the private monorepo this code was extracted from. No behaviour change, with these naming additions: `BrowsermeshEmbed` is the primary export of `@johnhenry/browsermesh-embed` and `ClawserEmbed` stays as a deprecated alias; the debug switch is now the `browsermesh_debug` localStorage key and the `[browsermesh:silent-catch]` console prefix, and the old `clawser_debug` key still works as a deprecated alias.

## 0.2.1

### Patch Changes

- e2b4758: Share browser-safe mesh address parsing through primitives and discovery, retaining case-sensitive IDs and query strings. Remove the Node-only mesh-fetch factory path. Add explicit HTTP body mode and Request input with bounded byte-preserving uploads, native multipart headers, cancellation and correct HEAD/bodyless responses, while retaining the default structured JSON-body convention. HTTP bodies are buffered, not streamed.

## 0.2.0

### Minor Changes

- dbb35b7: Opt-in AES-256-GCM payload encryption for `StealthAgent` (#230, first half). New `deriveStealthKey(groupSecret, groupId)` (HKDF-SHA-256, one key per discovery group), `encryptStealthState` / `decryptStealthState` (random IV, agent id as AAD), and `StealthAgent#hideEncrypted()` / `#reconstituteEncrypted()` with a `key` constructor option. Plain `hide()` / `reconstitute()` are unchanged. Threshold key sharing, signed shards and anonymous DHT keys remain open in #230.

## 0.1.0

### Minor Changes

- 774e86e: `StealthAgent` / `ShardCollector`: the parity shards are now actually used. `reconstitute()` recovers from the loss of one data shard (previously any missing shard threw). Docs and comments no longer imply encryption: the shards are plaintext slices plus XOR parity, keyed by agent id, with a non-cryptographic checksum; encrypt the state yourself before `hide()` if it is sensitive.

## 0.0.6

### Patch Changes

- Peer range on `@johnhenry/browsermesh-primitives` is now `>=0.2.0 <1.0.0`, so it no longer admits primitives 0.1.x, whose `PodIdentity.verify` takes `(publicKey, data, signature)`.

## 0.0.5

### Patch Changes

- `sw-routing.mjs`'s `MeshFetchRouter.route()` got its first real caller (`@johnhenry/browsermesh-apps`'s new `serverless-fetch.mjs`, part of BrowserMesh Serverless), which surfaced a real, previously-latent bug: a non-string `result.body` was always `JSON.stringify()`'d before building the `Response`, silently mangling a `Uint8Array`/`ArrayBuffer` into a `{"0":..,"1":..}` object dump instead of real bytes — never caught before because nothing called this router for real. Fixed to pass binary bodies straight to `new Response()`, which accepts `BufferSource` natively.

## 0.0.4

### Patch Changes

- Documentation only: corrected `sw-routing.mjs`'s stale `STATUS: INTEGRATED — wired into the pod lifecycle` header comment now that `parseMeshRequest()`/`MeshFetchRouter` has a real caller — `@johnhenry/browsermesh-apps`'s `browserMeshFetch()` reuses `parseMeshRequest()` directly. No code/behavior change in this package.

## 0.0.3

### Patch Changes

- `RelayStrategy#connect()`'s 10s WebSocket-connection-timeout guard was never captured, cleared, or unref'd, so it kept the event loop alive for the full 10s after every connection attempt, success or failure, not just genuine timeouts. The handle is now cleared in both the `onopen` success path and the `onerror` path.

## 0.0.2

### Patch Changes

- Peer dependency ranges were all ">=0.0.0", which accepts any version including a future incompatible major. They are now bounded at both ends: at least the version actually required, and below 1.0.0.

  browsermesh-apps declared core, transport and discovery as required peers but never imports any of them at runtime; every reference is a JSDoc type import, and the objects themselves are injected by the caller (discovery and transportNegotiator are optional and guarded at every use; wallet is required but supplied by the consumer, who therefore already has core). Since npm 7 installs peer dependencies automatically, that made installing apps pull in three packages it only needs for types. They are marked optional in peerDependenciesMeta.

## 0.0.1

### Patch Changes

- Feature-detect the platform floors instead of crashing on them.

## 0.0.0

Extracted from a private monorepo and imported into the `@johnhenry` npm scope as part of the browsermesh monorepo consolidation. Previously published unscoped as `browsermesh-discovery@0.1.0` (2026-07-17, manual publish, never CI-automated). Per family convention, the version restarts at 0.0.0 on scope import.

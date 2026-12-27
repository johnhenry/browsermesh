# Upgrading

Migration notes for code written against the 2026-10-07 releases (`primitives` 0.2.0, `apps` 0.11.0): what changed in a way that
can break a caller, a default someone relied on, or an import path. Each package keeps its full history in its own
`CHANGELOG.md`; this page collects the changes you have to act on. The version a note names is the release that made the
change, so a table row applies when you move from an earlier release of that package to that one or later. Dates are the
dates of the release tags; a release with no tag is marked as before 2026-10-07.

## From the 2026-10-07 releases

If you are upgrading from then:

- **Seven new packages**: `ingress`, `egress`, `mcp`, `meshctl`, `objects`, `realm`, `priority-mux`. See [the README](../../README.md#which-package-do-i-need).
- **Every package needs Node 26.** `kernel`, `netway` and `embed` used to say 24.
- **`pod` signs its messages and its discovery.** An unsigned message from a transport that is not same-origin is refused by default, `send()` and `broadcast()` return promises, and a pod accepts `postMessage` from no window until told which. See [Pod](pod.md#who-sent-a-message).
- **`createMeshNode()` binds WebRTC connections to pod keys by default.** Each side proves its pod key over the DTLS fingerprints; a peer on `transport` older than 0.6.0 no longer connects unless you allow unbound peers. See [the application layer](apps.md#createmeshnode).
- **`apps` requires `pod`** as well as `primitives` and `sync`.
- **`transport`'s wsh exports moved to a subpath**, `@johnhenry/browsermesh-transport/wsh`. See [Transport](services.md#transport).
- **`core`'s keyring refuses unsigned and old-format links by default**, and a signed unlink needs an expiry. See [Core](services.md#core).
- **The duplicate class names in `apps` are gone**: `MultiPartyCreditLedger` and `SimpleEscrowBook` are now exported under their own names. See [Ledgers and escrow](apps.md#ledgers-and-escrow-four-classes-four-names).
- **`embed`'s primary export is `BrowsermeshEmbed`** (an alias of `EmbeddedPod`), and its default container is `#browsermesh`. The export and the default element id under the package's earlier name no longer work since `embed` 0.2.0.
- **The debug switch** that `core`, `apps`, `discovery` and `transport` read is the `browsermesh_debug` `localStorage` key, and their silent-catch console prefix is `[browsermesh:silent-catch]`. The earlier key no longer works since `apps` 0.31.0, `core` 0.15.0, `discovery` 0.9.0 and `transport` 0.14.0.

The `PodIdentity.verify(publicKey, signature, data)` argument order from `primitives` 0.2.0 still stands; see
[primitives](primitives.md#breaking-in-020-podidentityverify-takes-webcrypto-argument-order) and the first row below.

## Breaking changes and changed defaults, by release

| Package and release | Date | What changed | What to do |
| --- | --- | --- | --- |
| `primitives` 0.2.0 | before 2026-10-07 | `PodIdentity.verify()` takes `(publicKey, signature, data)`, the order of `crypto.subtle.verify`; it took `(publicKey, data, signature)`. An old-order call throws a `TypeError` | Swap the last two arguments at every call site |
| `core` 0.5.0 | before 2026-10-07 | `MeshIdentityManager#verify()` and `IdentityWallet#verify()` take the same new order | Swap the last two arguments |
| `apps` 0.9.0 | before 2026-10-07 | The verify callbacks you hand to `apps` take `(identity, signature, data)`; `TimestampProof.verify` and `Attestation.verify` changed order. A callback that only accepts the old order makes the call that used it throw a `TypeError` naming the new order | Swap the arguments in your callbacks; see [the callback table](apps.md#verify-callbacks-take-the-webcrypto-order-too) |
| `apps` 0.13.0 | 2026-10-07 | `MultiPartyCreditLedger` and `SimpleEscrowBook` are exported under their own names; `CreditLedger` and `EscrowManager` are one implementation each | Import the class you meant; see [the table of four](apps.md#ledgers-and-escrow-four-classes-four-names) |
| `core` 0.10.0 and 0.11.0 | 2026-10-24 | `verifyCryptoChain()` requires every link to be a `SignedKeyLink` signed by both ends; links signed before 0.10 do not verify by default; `SignedKeyUnlink` needs an expiry | Re-sign old links (`acceptLegacyV2: true` loads them for verification only); give every unlink an expiry. See [Core](services.md#key-links-from-peers-are-refused-unless-signed) |
| `transport` 0.6.0 | 2026-11-23 | WebRTC identity binding exists (opt in at this layer); the wsh peer link is added | Pass `identity` to turn binding on; see [WebRTC identity binding](services.md#webrtc-identity-binding) |
| `pod` 0.3.0 | 2026-11-24 | Discovery messages are signed and a peer enters `pod.peers` only for a key that proved itself; an unsigned hello over a relay or a custom adapter is refused; a pod listens to no window unless told; hosted pods have owners | Update the pods on both sides, or set `allowUnsigned: true` on the newer one; pass `window: { parent: true }` where a page expects its parent; spawn a pod through the same requester that later drives it, or grant on the pod itself. See [Pod](pod.md) |
| `netway` 0.3.0 | 2026-11-24 | `GATEWAY_ERROR.TIMEOUT` is `8` (it was `5`) and `GATEWAY_DISABLED` is `5`, following wsh's numbering | Compare against the constants, not the numbers. A received `5` is read as "the gateway is disabled, or a timeout from an older gateway" |
| `transport` 0.11.0 | 2026-11-24 | The wsh classes (`WshPeerLinks`, `WshPodTransport`, `WshServices`, `WshRelay` and the rest) are on `@johnhenry/browsermesh-transport/wsh`; the main entry keeps them only under the `node` export condition | Import from the subpath everywhere. `.../wsh-in-process` has only a `node` condition |
| `apps` 0.18.0 | 2026-11-24 | WebRTC identity binding is on in `createMeshNode()`; `createProxyHandler()` throws unless given `checkAccess` or `public: true`; a grant with `expiresAt` is announced when it runs out, and protocol channels, WebSocket sessions and wsh links follow revocations and expiries | Pass `webrtcAllowUnboundPeers: true` only for peers on `transport` older than 0.6.0; give the proxy handler an access check. See [`createMeshNode()`](apps.md#createmeshnode) and [Defaults that changed](apps.md#defaults-that-changed) |
| `ingress` 0.8.0 | 2026-11-27 | Every HTTP method and a streamed request body are on by default; `Origin`, `Referer` and `Sec-Fetch-*` are forwarded to the pod by default | For read-only serving set `methods: ['GET', 'HEAD']` or `--allow-methods GET,HEAD`. See [Traps](ingress.md#traps) |
| `meshctl` 0.3.0 | 2026-11-27 | `meshctl hosts` exits non-zero when every listed host failed (it exited 0); `--timeout` also bounds the wsh dial | A script that checked only the exit code now sees the failure. See [Output and exit codes](meshctl.md#output-and-exit-codes) |
| `apps` 0.31.0, `core` 0.15.0, `discovery` 0.9.0, `sync` 0.5.0, `transport` 0.14.0 | 2026-12-24 | The earlier `localStorage` debug key is removed | Set `browsermesh_debug` to `'true'` |
| `embed` 0.2.0 | 2026-12-24 | The export under the package's earlier name is removed. With no `containerId`, the widget renders only into `#browsermesh`, not into an element with the earlier default id | Import `BrowsermeshEmbed` or `EmbeddedPod`. Rename the element, or pass its id as `containerId`; without either there is no widget and no error |
| `transport` 0.14.0 | 2026-12-24 | `WispTransport` is deprecated, with the `wisp-client.mjs` module behind it. It still works as before, and never spoke the standard Wisp protocol | Use [Wisp in `egress`](egress.md#wisp), or `@johnhenry/wsh/wisp` |
| `apps` 0.31.0 | 2026-12-24 | A `CloudStorage` bucket or `MeshKv` store has one founder. Without the `founder` option a peer keeps the first one it learns of | Pass `founder`, the pod id of the peer that created the bucket or store; the creator passes its own. See [CloudStorage and MeshKv](apps.md#mesh-native-storage-cloudstorage-and-meshkv) |
| `apps` 0.32.0 | 2026-12-26 | `CloudStorage`, `createCloudStorageBackend()`, `createMeshRelayBackend()`, `createMeshDht()`, `createSwarmService()` and `createServerlessFetchRouter()` work in a browser; they threw there | In a page, import `@johnhenry/browsermesh-apps/peers/netway` or `.../peers/discovery` once before you use them. See [which one](apps.md) |
| `apps` 0.32.0 | 2026-12-26 | `CloudStorage.revoke()` and `MeshKv.revoke()` resolve with `{ confirmed, unconfirmed }` also when a peer cannot be reached; they rejected | Read `unconfirmed`. Those peers are told when they connect |
| `apps` 0.32.0 | 2026-12-26 | `CloudStorage.put()` answers `'replicated'` only when the replica can find the object too. A replica on 0.31.0 or earlier always gives `'local-only'` | Update the replicas; `reason` says why it is `'local-only'` |
| `discovery` 0.10.0 | 2026-12-26 | `PexStrategy` keeps a connected peer until you remove it; `SharedWorkerRelayStrategy` starts its worker from a `data:` URL | Call `removePeer(id)` when a connection closes; allow `worker-src data:` in a Content-Security-Policy |
| `egress` 0.6.0 | 2026-12-26 | The optional peer `@johnhenry/wsh` is `>=0.70.0`; a provider with Wisp needs `wispCore` | Update wsh. `nodeDialer()` returns `wispCore`; a provider with its own `dial` imports it from `@johnhenry/browsermesh-egress/node`. See [Wisp](egress.md#wisp) |
| `transport` 0.16.0 | 2026-12-26 | **Security**, [GHSA-v3fv-vvw3-f2fm](https://github.com/johnhenry/browsermesh/security/advisories/GHSA-v3fv-vvw3-f2fm): what a peer has proven counts only for the connection it was proven on | Update every peer, together with `ingress` 0.9.5 and `egress` 0.6.2: earlier ones keep an affected `transport` of their own |
| `apps` 0.33.0 | 2026-12-26 | **Security**, [GHSA-39xj-54g4-5f2v](https://github.com/johnhenry/browsermesh/security/advisories/GHSA-39xj-54g4-5f2v): a peer with `write` could keep a key of a `CloudStorage` bucket or `MeshKv` store from being changed. Needs `transport` 0.16.0 | Update every peer. If a key is affected, revoke the peer's `write`, wait until `revoke()` reports the others as confirmed, then write the key again |
| `apps` 0.34.0 | 2026-12-26 | `connectToPeer()` of a `createMeshNode()` node rejects with `code: 'CONNECTION_CLOSED_EARLY'` when the WebRTC connection was closed before it was open, as when the other node refuses it. It resolved with a session without a transport, which stayed for good | Catch it where you call `connectToPeer()`. Other failed negotiations still resolve: check `session.transport`. See [`createMeshNode()`](apps.md#createmeshnode) |
| `transport` 0.16.3, `core` 0.16.3 | 2026-12-26 | Fixes for dials and ICE restarts that failed. `apps` accepts earlier versions of both, so updating `apps` alone does not bring them. An offer and an answer have new fields | Update `apps`, `core`, `transport` and `sync` together, on every peer. If you wrote the signalling yourself, pass on every field of an offer and an answer. See [Transport](services.md#what-your-signalling-has-to-pass-on) |
| `apps` 0.35.0 | 2026-12-26 | `grant()` of `CloudStorage` and `MeshKv` also tells the other admins. New events say when an admin was not told, and when a revocation was overridden or ignored | If a bucket or store has more than one admin, update all of them, and look at the events. See [More than one admin](apps.md#more-than-one-admin) |

Two kinds of change are not in the table because no caller has to act: new options that are off by default (link
admission, the Wisp lane of `egress`, signed DHT stores) and fixes. They are in each package's changelog.

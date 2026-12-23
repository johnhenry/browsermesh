# Primitives & networking

import Install from '../../../components/Install.astro';

`@johnhenry/browsermesh-primitives` and `@johnhenry/browsermesh-netway` are the two packages the rest either depends on or connects through. Both have no dependencies, are plain ES modules, and run the same in a browser and in Node 26 or later.

## Primitives

```sh
npm install @johnhenry/browsermesh-primitives
```

```js
// runnable
import { PodIdentity, VectorClock, ORSet } from '@johnhenry/browsermesh-primitives'

// Ed25519 identity
const identity = await PodIdentity.generate()
console.log(identity.podId) // base64url SHA-256 of the public key

const data = new TextEncoder().encode('hello mesh')
const sig = await identity.sign(data)
// Argument order is (publicKey, signature, data), the same as
// crypto.subtle.verify. Resolves true for a good signature.
const ok = await PodIdentity.verify(identity.keyPair.publicKey, sig, data)
console.log(ok) // true

// CRDTs merge across peers instead of conflicting
const clockA = new VectorClock()
clockA.increment('node-a')
const clockB = new VectorClock()
clockB.increment('node-b')
const merged = clockA.merge(clockB)
console.log(merged.toJSON()) // both nodes counted

const set = new ORSet()
set.add('item', identity.podId)
console.log(set.has('item')) // true
```

### What's in here

- **Identity**: `PodIdentity` (sign and verify, and several ways to build one, below), `derivePodId(publicKey)`, `encodeBase64url(bytes)` / `decodeBase64url(str)`
- **Session certificates and revocation**: `createSession`, `createSessionProof`, `verifyPeerCredential`, `revokeSessionCertificate`, `retireIdentity`, `receiveRevocation`, `MemoryRevocationStore`
- **Key agreement and sealing**: `generateAgreementKeyPair`, `createKeyStatement`, `verifyKeyStatement`, `sealToStatement`, `openSealed` (X25519, HKDF-SHA-256, AES-256-GCM; a statement binds an X25519 key to a pod id for at most 24 hours)
- **One key, three names**: `podIdToFingerprint` / `fingerprintToPodId` (a pod id and wsh's hex fingerprint of the same key), `identity.toOpenSSHPublicKey()`, `identity.toAuthorizedKeysLine({ capabilities, expires, comment })`. Public keys only: there is no OpenSSH private key parser
- **Share codes**: `generateShareCode`, `formatShare`, `parseShareInput`, `podIdMatchesShareFingerprint`: a short code plus a fingerprint of the key that made it, so whoever joins can check who answered
- **Wire format**: `MESH_TYPE`, `messageTypeRegistry`, `encodeMeshMessage(msg)` / `decodeMeshMessage(bytes)`, `parseMeshRequest(url)` for `mesh://` addresses
- **Capabilities**: `CapabilityToken` (a scoped, expiring container; it does not sign or verify), `parseScope` / `matchScope`
- **Trust**: `createTrustEdge`, `computeTransitiveTrust(edges, source, target)`: a weighted trust graph, not an allow-list
- **ACL**: `ACLEngine`, `Permission`, `AccessGrant`, `matchResourcePattern` (glob-style), `grantFromToken`
- **CRDTs**: `VectorClock`, `LWWRegister`, `GCounter`, `PNCounter`, `ORSet`, `RGA`, `LWWMap`. All support `merge()`, `toJSON()`, `fromJSON()`
- **Padding**: `padTo(bytes)` / `unpad(padded)` round a payload up to a size bucket (256, 1024, 4096, 16384 by default). Pad before sealing; padding ciphertext hides nothing
- **Strict canonical JSON**: `canonicalJson(value)`, `parseCanonical(text)`, `domainSigningBytes(domain, text)`: a deterministic encoding another language can reproduce byte for byte. Integers only; floats, `-0`, `undefined`, Dates and `Uint8Array` are rejected
- **Test utilities**: `DeterministicRNG`, `LocalChannel` / `createLocalChannelPair()`, `TestMesh`

`LWWMap`'s `value`, `toJSON()`, `keys()`, `values()` and `entries()` yield keys in sorted order, not insertion order, so replicas that have converged serialize identically and a hash or signature over `JSON.stringify(map.value)` agrees across peers.

### Where the private key lives

`PodIdentity` can be built from a key the page can never read, or from a signer that holds the key somewhere else. Every signature goes through one `sign()`.

```js
await PodIdentity.generate()                          // extractable key
await PodIdentity.generate({ extractable: false })    // usable, never readable by the page
await PodIdentity.fromJwk(jwk)                        // non-extractable unless { extractable: true }
await PodIdentity.fromPkcs8(bytes, { publicKey })     // PKCS#8 has no public half: pass it
await PodIdentity.fromCryptoKeyPair(storedKeyPair)    // e.g. a pair loaded from IndexedDB
await PodIdentity.fromSigner({ publicKey, sign })     // the key is in a vault, token, extension...
```

`identity.exportPrivateKey()` is the only way a private key leaves, and it rejects unless the identity was made exportable. The signer shape `{ publicKey, sign(data) }` is the one `@johnhenry/wsh` takes, so one signer object serves both libraries.

### Session certificates

Use the long-lived identity key once per session, to certify a short-lived session key, and sign traffic with that.

```js
import { createSession, createSessionProof, verifyPeerCredential, MemoryRevocationStore }
  from '@johnhenry/browsermesh-primitives'

const { session, certificate } = await createSession(identity, {
  scope: ['chat:*:read'],   // required; [] grants nothing, ['*'] is everything
  ttlSeconds: 3600,         // default 1 h; verifiers cap it at 24 h by default
})
const proof = await createSessionProof(session, challenge)

// the verifier
const peer = await verifyPeerCredential(certificate, {
  now: Date.now(),
  revocations: new MemoryRevocationStore(),
  expectedIdentity: knownPodId,
  requireScope: 'chat:room1:read',
  proof: { challenge, signature: proof },
})
// { identityKey, podId, sessionKey, scope, serial, notBefore, notAfter }; throws CredentialError otherwise
```

A certificate proves the identity authorised that session key. It does not prove the sender holds it: pass a `proof`, or verify message signatures against `peer.sessionKey`. A chain is exactly one certificate long. An empty scope grants nothing.

Revocation (`revokeSessionCertificate`, `retireIdentity`) only reaches peers that hear of it. A peer that is offline or not forwarding keeps accepting a certificate until it expires, so keep lifetimes short. On an open network give `MemoryRevocationStore` a `filter`, because anyone can mint identities and sign statements for them.

### Capability tokens and ACL grants are two models

Nothing converts between them implicitly.

| | `CapabilityToken` | `AccessGrant` / `ACLEngine` |
| --- | --- | --- |
| Shape | `scopes: ['namespace:resource:action']`, `issuer`, `subject`, `expiresAt` (seconds) | `permissions: [{ resource: 'mesh://ns/resource', actions }]`, `grantee`, `conditions` |
| Signed | not by the class: you sign and verify it | no, it is local state |
| Revocable | no, it only expires | yes, plus `maxUses`, time windows, usage counting |
| Lives | with the holder, handed to a peer | in the enforcing pod |

A token is the portable thing you hand to another pod. Grants are the local, revocable policy a pod keeps. **`CapabilityToken` is an unsigned container.** It stores an optional `signature` that you give its constructor, has no `sign()`, `verify()` or `fromJSON()`, and `toJSON()` leaves the signature out. So the issuer signs the JSON (for example with `PodIdentity`), sends the signature beside it, and the receiver verifies it before trusting the token. Then, to enforce it and keep revocation, `acl.addGrant(grantFromToken(token))`. **`grantFromToken` does not verify the token.**

`core` exports a different class that is also called `CapabilityToken`; see [Core](services.md#core).

### Breaking in 0.2.0: `PodIdentity.verify()` takes WebCrypto argument order

`PodIdentity.verify(publicKey, signature, data)` matches `crypto.subtle.verify('Ed25519', publicKey, signature, data)`. Before 0.2.0 it took `(publicKey, data, signature)`. Because an Ed25519 signature is always 64 bytes, `verify()` recognises the old order (a 64-byte `data` with a `signature` that is not 64 bytes) and **throws a `TypeError` instead of returning `false`**, so a caller that was not updated fails loudly.

Everything built on `primitives` follows the same order: `core`'s `MeshIdentityManager#verify()` and `IdentityWallet#verify()` (breaking in `core` 0.5.0), the verification callbacks you hand to `browsermesh-apps` (see [the application layer](apps.md#verify-callbacks-take-the-webcrypto-order-too)), and [`dialback/browsermesh`](https://github.com/johnhenry/dialback)'s handshake. Any other code that calls `PodIdentity.verify()` positionally needs its last two arguments swapped.

Full reference: [packages/browsermesh-primitives](../../packages/browsermesh-primitives/README.md). Every export, by name: [`docs/api/primitives.md`](../api/primitives.md).

## Netway

```sh
npm install @johnhenry/browsermesh-netway
```

Socket-shaped abstractions for code that has no sockets: `StreamSocket` (TCP-like), `DatagramSocket` (UDP-like), `Listener`. They run in memory, or go out through a backend.

```js
// runnable
import { VirtualNetwork, CAPABILITY } from '@johnhenry/browsermesh-netway'

const net = new VirtualNetwork()

const listener = await net.listen('mem://localhost:8080')
const client = await net.connect('mem://localhost:8080')
const server = await listener.accept()

await client.write(new TextEncoder().encode('hello'))
const chunk = await server.read() // Uint8Array: "hello"
console.log(new TextDecoder().decode(chunk))

// A view of the network restricted to some capabilities
const sandbox = net.scope({ capabilities: [CAPABILITY.LOOPBACK] })
await sandbox.connect('mem://localhost:8080') // allowed
await sandbox.connect('tcp://example.com:80').catch((err) => console.log(err.name)) // PolicyDeniedError

await net.close()
```

The capability tags are `CAPABILITY.TCP_CONNECT`, `TCP_LISTEN`, `UDP_SEND`, `UDP_BIND`, `DNS_RESOLVE`, `LOOPBACK` and `ALL`.

### Streams have backpressure

Since 0.1.0 each direction of a `StreamSocket` has a receive window (256 KiB by default; `StreamSocket.createPair({ windowBytes })`). `write()` resolves only once the peer's window has taken every byte, and reading returns credit, so a reader that never reads stops its writer.

- `end()` is a half-close: this side sends no more and can still read.
- `close()` lets the peer read what was already accepted, then see the end.
- `destroy(err)` makes the peer's reads reject with `err`.
- `read()` resolves `null` at the end of the stream.
- `readable` and `writable` are Web Streams views.

A write larger than the window reaches the reader in window-sized pieces. **One `read()` is not one message**; a protocol on top must frame its own.

`new VirtualNetwork({ maxBufferedBytes })` caps the bytes held unread or unsent across the sockets its `connect()` handed out, and refuses new connections with `BufferLimitError` while the cap is reached. Off by default.

### Backends: where "virtual" stops meaning "in memory"

`net.listen` and `net.connect` dispatch on the URL scheme to a backend, and the backend decides whether traffic leaves the process:

- `LoopbackBackend`: `mem://` and `loop://`, in memory only
- `GatewayBackend`: real TCP and DNS through a [wsh](https://github.com/johnhenry/wsh) host. You give it a wsh client; netway imports nothing from wsh
- `ServiceBackend`: `svc://`, routed through a service registry
- `FsServiceBackend`: filesystem service routing
- `ChaosBackendWrapper`: wraps any of the above with latency, drops and partitions, for testing retry logic

Add your own with `net.addBackend(scheme, backend)`. [`browsermesh-egress`](egress.md) provides one that sends `tcp://` through a peer that granted it.

`mem://localhost:8080` and `tcp://example.com:80` look like the same kind of address and have different reach and trust. Nothing at the `connect()` call site says which backend you are on except the scheme.

### What `GatewayBackend` does and does not do

- **Flow control follows the host.** Against a wsh host that states the `gateway-credit` feature, each direction is metered: writes go out only as far as the host's credit allows, and a consumer that stops reading stops the origin. Against a host without the feature, data from the host is queued without a window and the socket is closed once 1024 chunks are queued unread.
- **Half-close (0.4.0, wsh 0.57).** `end()` sends "no more from me" and an answer that arrives later is still delivered. The host's half-close ends your reads and leaves your writes working. A half-closed connection that nothing moves on is ended after `halfCloseIdleMs` (default 300000; `0` is never). **Close or `end()` a socket when you read its end of stream**: an application that never does now holds the connection, and a slot on the host, until that bound.
- **UDP is send-only.** `sendDatagram` sends one datagram and closes the flow; a reply is not read, and `bindDatagram` throws.
- **Failure codes** follow wsh's numbering. `GATEWAY_ERROR.TIMEOUT` is `8` (it was `5` before netway 0.3.0) and is thrown as `OperationTimeoutError`. A received `5` is a `ConnectionRefusedError` that reads "the gateway is disabled, or a timeout from an older gateway".

Full reference: [packages/browsermesh-netway](../../packages/browsermesh-netway/README.md). Every export, by name: [`docs/api/netway.md`](../api/netway.md).

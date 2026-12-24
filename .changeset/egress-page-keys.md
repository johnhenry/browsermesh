---
"@johnhenry/browsermesh-egress": minor
---

`createEgressNode` (`@johnhenry/browsermesh-egress/browser`) takes the identity in two more forms, so a page can keep its pod key where no script can read it: `identity: { keyPair }`, an Ed25519 `CryptoKeyPair` whose private key may be non-extractable (generate it with `extractable: false` and keep the `CryptoKey` in IndexedDB), and `identity: { signer }`, `{ publicKey, sign(data) }` for a key that lives elsewhere. `identity: { privateKeyJwk }` and no identity work as before. With a non-extractable key pair or a signer, `egress.identityManager.export(podId)` throws `IdentityNotExportableError`: the page keeps the key pair or the signer and passes it again on the next load. Giving two forms at once is a `TypeError`.

The two new forms need the `MeshIdentityManager#adopt` method of `@johnhenry/browsermesh-core` (released together with this); with an older core they throw an error that says so, and `privateKeyJwk` is unaffected. `browser.d.ts` has the new types (`EgressNodeIdentity`, `EgressIdentitySigner`).

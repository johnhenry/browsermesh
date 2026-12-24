---
"@johnhenry/browsermesh-core": minor
---

`MeshIdentityManager#adopt(source, label, opts?)`: register an identity whose key already exists, without reading the private key. `source` is a `PodIdentity`, an Ed25519 `CryptoKeyPair` (the private key may be non-extractable, for example one a page keeps in IndexedDB) or a signer `{ publicKey, sign(data) }` (`opts.check: true` makes one test signature). The pod id is derived from the public key; a `PodIdentity` whose `podId` does not match its key is refused, and adopting a pod id the manager already holds returns the identity it holds. Logged as `identity:adopt`.

For an identity whose private key cannot be read (an adopted non-extractable key pair or signer, and a derived realm identity), `export(podId)` now throws the new `IdentityNotExportableError` (`code: 'IDENTITY_NOT_EXPORTABLE'`, exported from the package root) where it used to reject with WebCrypto's own error, and `save()` skips it and logs `identity:save:skipped` (derived realm identities were already skipped). Identities made by `create()`, `import()` and `load()` export and save exactly as before.

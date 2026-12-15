# @johnhenry/browsermesh-realm

## 0.1.1

### Patch Changes

- 31e4c2c: Documentation: each README links the generated API index for its package, which lists every export with its kind, signature and source file. The `browsermesh-netway` module comment now imports from the scoped package name.
- 04b3582: Documentation: every link in a package README is now an absolute GitHub URL, so the links to the guides, design pages, examples and other packages work on the npm page (a repository-relative link is dead there). `browsermesh-egress` documents `--connect-by-resolved-address` and `--keep-alive-ms` in its command line section, and `browsermesh-realm`'s README title no longer repeats the scope.
- dd0beb7: Documentation: each README now follows one order (what it is, Install, a runnable Quick start, reference, TypeScript, License) and says which peer packages it needs. The `browsermesh-apps` install line names its required peers (`pod`, `primitives`, `sync`) and lists the optional ones by what needs them, and its README leads with the entry points. `browsermesh-meshctl` gets an npm version badge. The package descriptions are corrected: `browsermesh-apps` now says what its main entry is, `browsermesh-egress` names UDP, fetch and Wisp as well as TCP and name lookups, and the project name is lower case in prose.

## 0.1.0

### Minor Changes

- e64262c: First release of `@johnhenry/browsermesh-realm`, a preview. Realms for browsermesh as pure functions over strict canonical JSON and Ed25519: signed realm descriptors with root rotation (countersigned, first-seen fork rule), roles with fully written-out scopes, issuer-signed credentials with clamped lifetimes and a monotonic tracker, the issuer ledger, an authority-less open form, and the realm exchange (frames, descriptor store, verifier and prover, duck-typed over a channel and a registry), with language-neutral test vectors. `browsermesh-apps` (`createMeshNode({ realm })`) and `browsermesh-meshctl` (`realm` commands) use it through optional peer dependencies. Not built yet: tickets and admitters, federation between realms, live peer listing. The API may change before 1.0.

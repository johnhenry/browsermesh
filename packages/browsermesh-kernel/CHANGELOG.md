# Changelog

## 0.2.4

### Patch Changes

- 4556b24: A time in milliseconds that is longer than a timer can wait (2147483647 ms, about 24.8 days) no longer takes effect at once.

  Timeouts, grace times, idle limits, retry delays and intervals such as `stop({ graceMs })`, `requestTimeoutMs`, `connectTimeoutMs` and `idleMs` were given to `setTimeout()` as they are, and a timer that is too long fires after 1 ms. They now wait as long as a timer can. Options that take `Infinity` work with it where they fired at once before; options that refuse it still do.

## 0.2.3

### Patch Changes

- 9168059: Documentation fixes. `CapabilityToken` (primitives) does not sign or verify, and its `toJSON()` leaves `signature` out: the README and source comment no longer call it signed. apps: the torrent `authorize` example now returns `.allowed === true` (as written it denied every peer), and the README says that `createMeshNode()` in Node needs a WebRTC implementation. kernel: the README counts 9 error subclasses and describes `Clock` correctly.

## 0.2.2

### Patch Changes

- 31e4c2c: Documentation: each README links the generated API index for its package, which lists every export with its kind, signature and source file. The `browsermesh-netway` module comment now imports from the scoped package name.
- 7c9490e: Documentation and metadata. Each README now follows one order (what it is, Install, Quick start, guides, API, TypeScript, Provenance, License) and has a quick start that runs as written. `kernel` and `netway` now declare their existing `index.d.ts` through `types` and an exports `types` condition, so TypeScript finds the declarations. `core`, `discovery`, `embed`, `sync` and `transport` gain `keywords`.
- 04b3582: Documentation: every link in a package README is now an absolute GitHub URL, so the links to the guides, design pages, examples and other packages work on the npm page (a repository-relative link is dead there). `browsermesh-egress` documents `--connect-by-resolved-address` and `--keep-alive-ms` in its command line section, and `browsermesh-realm`'s README title no longer repeats the scope.

## 0.2.1

### Patch Changes

- 15d5f74: File headers, comments, log tags, READMEs and examples no longer carry the name of the private monorepo this code was extracted from. No behaviour change, with these naming additions: `BrowsermeshEmbed` is the primary export of `@johnhenry/browsermesh-embed` and `ClawserEmbed` stays as a deprecated alias; the debug switch is now the `browsermesh_debug` localStorage key and the `[browsermesh:silent-catch]` console prefix, and the old `clawser_debug` key still works as a deprecated alias.

## 0.2.0

### Minor Changes

- `caps.net` was a bare boolean marker — tenant code could check whether networking was allowed, but got no actual usable network object, unlike `caps.mesh`, which already returns a real, capability-scoped view.

  `Kernel` now accepts an optional, duck-typed `network` constructor option (a `VirtualNetwork` or anything shaped like `{ scope({capabilities, policy}) }`), and `Kernel#networkFor(tenantId, {capabilities})` mirrors `meshFor()`'s shape exactly: returns `null` when no provider is wired, otherwise delegates to the provider's `scope()` to hand back a real, policy-checked `ScopedNetwork`. `buildCaps()` wires `caps.net` to `networkFor()` the same way `caps.mesh` already wires to `meshFor()`, falling back to the historical bare `true` marker when no provider exists. Capability tags default to `['loopback']` (never unscoped `ALL`) unless a tenant explicitly opts into a wider set via `createTenant()`'s new `networkCapabilities` option, so granting `NET` never silently hands out unscoped network access.

## 0.1.0

### Minor Changes

- `ResourceTable.get()`/`getTyped()`/`drop()` previously took only a handle string, so any code holding the shared kernel reference could access or destroy another tenant's resource by guessing its sequential handle (`res_1`, `res_2`, ...), even though `owner` was already tracked per-entry.

  They now accept an optional `expectedOwner` param that, when supplied, must match the stored owner or throws the new `ResourceOwnershipError` (`EOWNERSHIP`). Omitting `expectedOwner` preserves the old ambient/ownership-blind behavior for trusted kernel-internal callers (e.g. `destroyTenant`'s cleanup sweep).

  `Kernel#resourcesFor(tenantId)` returns a `{get, getTyped, drop}` view that auto-binds `expectedOwner` to `tenantId`, so tenant-facing code can no longer reach another tenant's resource by handle. The raw `kernel.resources` getter stays for backward compat and kernel-internal use.

- `buildCaps()`'s `caps.mesh` was previously a bare `true` marker with nothing real behind it. `Kernel` now accepts an optional `mesh` constructor option (a duck-typed provider shaped like `{ sendTo, onIncomingData, registry: { checkAccess } }`) and exposes `Kernel#meshFor(tenantId)`, mirroring `resourcesFor(tenantId)`: a tenant granted `KERNEL_CAP.MESH` gets a frozen `{ send, onReceive }` view — not the raw peer API — with every send/receive gated by the provider's `registry.checkAccess(peerId, 'mesh', 'send'|'receive')`, so a tenant can only reach peers the registry has actually authorized. Denied access throws the new `MeshAccessDeniedError` (`EMESHDENIED`). Tenants without `KERNEL_CAP.MESH` still get no `caps.mesh` at all, and kernels constructed without a `mesh` option keep the pre-existing bare boolean marker, so existing callers that only check truthiness are unaffected.

  `browsermesh-kernel` keeps zero dependency on any `@johnhenry/browsermesh-*` package — the `mesh` option is duck-typed, not an imported class. `src/index.d.ts` also gains type declarations for `ResourceOwnershipError`/`expectedOwner` and `meshFor()`/`MeshAccessDeniedError`, which had fallen out of sync.

## 0.0.0

Extracted from a private monorepo and imported into the `@johnhenry` npm scope as part of the browsermesh monorepo consolidation. Previously published unscoped as `browsermesh-kernel@0.1.0` (2026-07-17, manual publish, never CI-automated). Per family convention, the version restarts at 0.0.0 on scope import.

# @johnhenry/browsermesh-priority-mux

## 0.0.3

### Patch Changes

- bb3a609: **Breaking:** `WispTransport` is removed, with the `wisp-client.mjs` module behind it. It was deprecated in 0.14.0. It used its own framing and never spoke the standard Wisp protocol. For the real protocol use [Wisp in `@johnhenry/browsermesh-egress`](https://github.com/johnhenry/browsermesh/blob/main/docs/guide/egress.md#wisp), or `@johnhenry/wsh/wisp`.

## 0.0.2

### Patch Changes

- 31e4c2c: Documentation: each README links the generated API index for its package, which lists every export with its kind, signature and source file. The `browsermesh-netway` module comment now imports from the scoped package name.
- 7c9490e: Documentation and metadata. Each README now follows one order (what it is, Install, Quick start, guides, API, TypeScript, Provenance, License) and has a quick start that runs as written. `kernel` and `netway` now declare their existing `index.d.ts` through `types` and an exports `types` condition, so TypeScript finds the declarations. `core`, `discovery`, `embed`, `sync` and `transport` gain `keywords`.
- 04b3582: Documentation: every link in a package README is now an absolute GitHub URL, so the links to the guides, design pages, examples and other packages work on the npm page (a repository-relative link is dead there). `browsermesh-egress` documents `--connect-by-resolved-address` and `--keep-alive-ms` in its command line section, and `browsermesh-realm`'s README title no longer repeats the scope.

## 0.0.1

Initial release.

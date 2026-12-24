# Changelog

## 0.2.0

### Minor Changes

- 2de5f0d: **Breaking:** two names from earlier releases, deprecated until now, are removed.

  - The `ClawserEmbed` export is gone. Import `BrowsermeshEmbed` or `EmbeddedPod` instead; all three were the same class.
  - With no `containerId`, the widget renders only into `#browsermesh`. It no longer falls back to an element with the id `clawser`. Rename the element, or pass `containerId: 'clawser'`. A page that does neither gets no widget and no error, as with any missing container.

## 0.1.3

### Patch Changes

- 31e4c2c: Documentation: each README links the generated API index for its package, which lists every export with its kind, signature and source file. The `browsermesh-netway` module comment now imports from the scoped package name.
- 7c9490e: Documentation and metadata. Each README now follows one order (what it is, Install, Quick start, guides, API, TypeScript, Provenance, License) and has a quick start that runs as written. `kernel` and `netway` now declare their existing `index.d.ts` through `types` and an exports `types` condition, so TypeScript finds the declarations. `core`, `discovery`, `embed`, `sync` and `transport` gain `keywords`.
- 04b3582: Documentation: every link in a package README is now an absolute GitHub URL, so the links to the guides, design pages, examples and other packages work on the npm page (a repository-relative link is dead there). `browsermesh-egress` documents `--connect-by-resolved-address` and `--keep-alive-ms` in its command line section, and `browsermesh-realm`'s README title no longer repeats the scope.

## 0.1.2

### Patch Changes

- 505c215: Defaults that still carried the project's earlier name now use `browsermesh`: the default identity's display and full names (the earlier short aliases stay), the embed widget's default container id (`#browsermesh`; an existing `#clawser` element is still found when `#browsermesh` does not exist, and an explicit `containerId` is never replaced) and the channel relay's default sender. The `ChannelRelay` BroadcastChannel name and the discovery SharedWorker name keep their earlier values on purpose, because they are rendezvous points between pages that may run different releases; both are documented in the code.

## 0.1.1

### Patch Changes

- 15d5f74: File headers, comments, log tags, READMEs and examples no longer carry the name of the private monorepo this code was extracted from. No behaviour change, with these naming additions: `BrowsermeshEmbed` is the primary export of `@johnhenry/browsermesh-embed` and `ClawserEmbed` stays as a deprecated alias; the debug switch is now the `browsermesh_debug` localStorage key and the `[browsermesh:silent-catch]` console prefix, and the old `clawser_debug` key still works as a deprecated alias.

## 0.1.0

### Minor Changes

- Fixed a blocking bus-shadowing bug: `EmbeddedPod` declared its own private `#listeners`/`on`/`off`/`emit`, shadowing `Pod`'s own private bus. Because JS private fields aren't polymorphic, `Pod`'s internal `_emit('peer:found', ...)` (and `'ready'`/`'peer:lost'`/`'message'`/`'error'`/`'shutdown'`) always wrote into `Pod`'s listener map, while a host's `pod.on(...)` registered into `EmbeddedPod`'s separate, dead map — peer/lifecycle events never reached anything. `on()`/`off()` are now inherited directly from `Pod`, and a single public `emit(event, data)` calls the protected `_emit()`. `sendMessage()` now actually emits the `'response'` event its own README already documented but never fired.

- Added the real widget: vanilla DOM into the existing `containerId` config contract (not a Web Component), using `container.attachShadow({mode:'open'})` for CSS isolation. New `src/dom.mjs` (skeleton, theming via `--bm-accent`/`--bm-bg`/`--bm-fg` CSS custom properties, status line, message log, input form), kept separate from `index.mjs`. `index.mjs` gains an idempotent `mount()` that auto-runs from the constructor when the container already exists, or is callable explicitly for SPA "container created later" cases. The widget is driven entirely off `Pod`'s real state/events.

## 0.0.1

### Patch Changes

- Peer dependency ranges were all ">=0.0.0", which accepts any version including a future incompatible major. They are now bounded at both ends: at least the version actually required, and below 1.0.0.

  browsermesh-apps declared core, transport and discovery as required peers but never imports any of them at runtime; every reference is a JSDoc type import, and the objects themselves are injected by the caller (discovery and transportNegotiator are optional and guarded at every use; wallet is required but supplied by the consumer, who therefore already has core). Since npm 7 installs peer dependencies automatically, that made installing apps pull in three packages it only needs for types. They are marked optional in peerDependenciesMeta.

## 0.0.0

Extracted from a private monorepo and imported into the `@johnhenry` npm scope as part of the browsermesh monorepo consolidation. Previously published unscoped as `clawser-embed@0.1.1` (2026-07-17, manual publish, never CI-automated). Per family convention, the version restarts at 0.0.0 on scope import.

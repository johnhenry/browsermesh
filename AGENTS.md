# Agent playbook

npm workspaces monorepo, 17 packages under `packages/`, Node >= 26,
`node:test` throughout, orchestrated with Turborepo. No build step — every
package ships plain ESM source (`main`/`exports` point directly at
`src/index.mjs`).

`CLAUDE.md` in this directory is a symlink to this file.

## Workspace structure and build order

Packages are declared in `package.json`'s `workspaces` array. Foundational
packages other packages build on:

| Package | Role |
| --- | --- |
| [`@johnhenry/browsermesh-primitives`](packages/browsermesh-primitives) | Wire format, Ed25519 identity, CRDTs, capabilities, trust, ACL |
| [`@johnhenry/browsermesh-netway`](packages/browsermesh-netway) | BSD-socket-style virtual networking (streams, datagrams, listeners, policy) |
| [`@johnhenry/browsermesh-pod`](packages/browsermesh-pod) | Pod base class: identity, discovery, peer messaging for any execution context |

Higher-level packages that sit on top of those:

| Package | Role |
| --- | --- |
| [`@johnhenry/browsermesh-core`](packages/browsermesh-core) | Identity, crypto, peer management, trust primitives layer |
| [`@johnhenry/browsermesh-transport`](packages/browsermesh-transport) | Stream multiplexing and transport adapters (WebRTC + WebSocket) |
| [`@johnhenry/browsermesh-priority-mux`](packages/browsermesh-priority-mux) | Application-level priority scheduling for single-stream transports |
| [`@johnhenry/browsermesh-sync`](packages/browsermesh-sync) | State and file sync (delta sync, memory sync, transfer offers) |
| [`@johnhenry/browsermesh-discovery`](packages/browsermesh-discovery) | Peer discovery |
| [`@johnhenry/browsermesh-kernel`](packages/browsermesh-kernel) | Tenant/capability kernel: resource tables, byte streams, services, clock, tracing |
| [`@johnhenry/browsermesh-apps`](packages/browsermesh-apps) | App/agent runtime: marketplace, resources, consensus, payments, quotas, GPU, audit |
| [`@johnhenry/browsermesh-objects`](packages/browsermesh-objects) | wsh's remote-object layer over a protocol channel, authorised per root and per action |
| [`@johnhenry/browsermesh-meshctl`](packages/browsermesh-meshctl) | External CLI for the hosted-pods control surface (`meshctl`, itself a pod; peer-depends on apps, core, pod, primitives, optionally transport, wsh and realm for its `realm` commands). Published on npm; the sealed relay path (`--wsh-relay`) has been run once against a minimal deployed pod host, `--signaling` (WebRTC) and VMM-backed hosts are still unrun (see its README's Status) |
| [`@johnhenry/browsermesh-embed`](packages/browsermesh-embed) | Thin widget for embedding a browsermesh-pod-backed workspace on a page |
| [`@johnhenry/browsermesh-mcp`](packages/browsermesh-mcp) | A page's WebMCP tools over a protocol channel (peer-depends on wsh and apps) |
| [`@johnhenry/browsermesh-ingress`](packages/browsermesh-ingress) | Real HTTP in, a mesh pod answers: request forwarder and CLI (peer-depends on apps) |
| [`@johnhenry/browsermesh-egress`](packages/browsermesh-egress) | A pod lends its network to peers under per-destination grants: TCP, UDP, a fetch form (the provider is the HTTP client and sees it) and name lookup, consumer with a netway backend, a `browsermesh-egress` CLI (peer-depends on apps and netway; the Node dialer on wsh's address guard) |
| [`@johnhenry/browsermesh-realm`](packages/browsermesh-realm) | **Published on npm (0.1.0; a preview, the API may change before 1.0).** Realms: signed realm descriptors, root rotation, roles, issuer-signed credentials and the issuer ledger, as pure functions (design: [`docs/design/realms.md`](docs/design/realms.md)); peer-depends on primitives only |

Packages version independently (see `RELEASING.md`); the root
`package.json` version is only the release marker.

**`browsermesh-core` and `browsermesh-apps` have a narrow, intentional
circular relationship**, not shown by the strict top-down ordering above:
`browsermesh-core` lazily `import()`s `ScheduledTask` from
`browsermesh-apps` in `peer-tools.mjs`, and `browsermesh-apps` lazily
`import()`s several `browsermesh-core` exports across
`mesh-hardening.mjs`/`mesh-keepalive.mjs`/`key-distribution.mjs`/
`mesh-bootstrap.mjs`. Both directions are optional peerDependencies and
both imports are lazy (`await import()`, never a static top-level import),
so neither package requires the other to load -- see
`packages/browsermesh-core/README.md`'s "Cross-package relationship"
section for the full accounting. This is why both packages'
`peerDependencies` name each other.

## The verification loop (before every push)

```bash
npm install
npm test               # turbo run test --concurrency=4, all workspaces, then the docs checks
                       # (scripts/*.test.mjs: see "Documentation guardrails" below;
                       #  refresh docs/security.md's facts with `node scripts/status-facts.mjs --write`
                       #  and the API index with `npm run docs:api`)
npm run test:docs      # only the docs checks, a few seconds: iterate with this
npm run test:real-peer  # real WebRTC peers — serialised, see below
npm run test:real-gpu   # real headless-Chrome GPU tests, browsermesh-apps only
npm run examples        # run the runnable examples/ (see examples/README.md)
npm run test:browser    # real Chromium, real WebRTC/WebSocket, strict CSP (tests/browser/README.md)
```

There is no `npm run build` — packages ship source directly.

## Documentation guardrails

`npm run test:docs` runs every `scripts/*.test.mjs`, and CI runs it through `npm test`.
A docs change is done when it passes. What each one enforces:

| Check | Fails when |
| --- | --- |
| `docs-links.test.mjs` | A relative link or `#anchor` in any tracked `*.md` does not resolve. A package README (rendered on npm, away from the repository) has any repo-relative link: write `https://github.com/johnhenry/browsermesh/blob/main/...` (`tree` for a directory). |
| `docs-tables.test.mjs` | A line starting with `\|` in any tracked `*.md` is not part of a table (usually a blank line in the middle of one). |
| `docs-runnable.test.mjs` | A JS block whose first line is `// runnable` (root README, `docs/getting-started.md`, `docs/guide/*`, package READMEs) does not run as written or exit 0 within 30 s. A block that needs a network or a relay starts with `// runnable-exempt: <reason>` instead; the reason is required. Every package README except meshctl's (shell commands) must have a runnable Quick start. |
| `docs-facts.test.mjs` | A package or example count in prose is wrong; an example lacks its `example:NN` script or README row; the root changelog misses a package; a package README quotes a peer floor below `peerDependencies`; a documented `import { x } from '@johnhenry/browsermesh-...'` names something the entry point does not export; a flag in `--help` of `browsermesh-ingress`, `browsermesh-egress` or `meshctl` is missing from its README. |
| `readme-conventions.test.mjs` | A package README lacks the `# browsermesh-<name>` title, the npm and license badges, or one `## Install`, `## Quick start` and a last `## License` in that order; `package.json` lacks a description, keywords, homepage, repository directory, license, engines or `files`; a package with `src/index.d.ts` does not declare `types`. |
| `api-index.mjs --check` (in `api-index.test.mjs`) | `docs/api/` is stale, or the count of undocumented exports grows. |
| `design-status.test.mjs`, `wsh-boundary.test.mjs`, `status-facts.test.mjs` | A design page has no status line; the wsh peer table is wrong; `docs/security.md`'s generated facts are stale. |
| `changeset-check.test.mjs` | Its logic is wrong. In CI, on a pull request, `scripts/changeset-check.mjs` fails when a package's `README.md` or a published `package.json` field changed and no changeset names the package. |

A README or published-metadata change reaches npm only with a changeset, so add a
patch changeset (`npm run changeset`) for each package whose README or metadata you touch.

## Repo-specific gotchas

- **`test:real-peer` is deliberately excluded from `turbo run test
  --concurrency=4`.** It used to stall under concurrent machine load (6 of 40
  runs after a heavy run, 2 of 3 with two at once) and is run serialised, on
  its own, in CI. If you touch
  `packages/browsermesh-transport/test/real-peer/` or
  `packages/browsermesh-apps`'s real-peer suite, run `test:real-peer`
  directly rather than relying on the default `npm test`.
  With `node-datachannel` 0.33.7 the stall no longer showed (#495; hosted
  runner, 4 cores, Node 26.15.0, December 2026): 0 of 320 runs failed or
  stalled.

  `@johnhenry/browsermesh-transport` ([run 51928810716](https://github.com/johnhenry/browsermesh/actions/runs/51928810716)):

  | Condition | Runs | Failed | Stalled | Fastest / median / slowest run | Highest load before a run |
  | --- | --- | --- | --- | --- | --- |
  | idle | 40 | 0 | 0 | 49.0 / 49.2 / 49.4 s | 1 |
  | paired (40 rounds of two at once) | 80 | 0 | 0 | 50.6 / 50.7 / 51.0 s | 1.2 |
  | after-heavy | 40 | 0 | 0 | 50.1 / 50.3 / 50.5 s | 3 |

  `@johnhenry/browsermesh-apps` ([run 51933627084](https://github.com/johnhenry/browsermesh/actions/runs/51933627084)):

  | Condition | Runs | Failed | Stalled | Fastest / median / slowest run | Highest load before a run |
  | --- | --- | --- | --- | --- | --- |
  | idle | 40 | 0 | 0 | 19.1 / 19.4 / 19.6 s | 1.5 |
  | paired (40 rounds of two at once) | 80 | 0 | 0 | 20.4 / 20.9 / 21.3 s | 3.4 |
  | after-heavy | 40 | 0 | 0 | 19.8 / 20.0 / 20.2 s | 3.3 |

  The slowest run of the apps suites took 2.2 s longer than the fastest, so no
  handshake in them can have taken much longer than that; timed one by one on
  another machine, each took under 0.2 s. The timeouts in the mesh-relay suite
  are therefore 10 s instead of 30 s. 0 of 40 still allows a failure rate of up
  to about 7 % per condition, so the serialisation and `REQUIRE_REAL_PEER=1`
  stay. To measure again, for example after a `node-datachannel` update, start
  the `Real-peer load measurement` workflow
  (`.github/workflows/real-peer-load.yml`) from the Actions tab; it runs
  `scripts/real-peer-load.mjs`.
- **`REQUIRE_REAL_PEER=1`** makes a missing `node-datachannel` native binding
  fail loudly instead of silently skipping the real-peer suite. CI sets it —
  a skipped suite reports success, which hides a broken install.
- **GPU tests** (`test:real-gpu`, `browsermesh-apps`) drive a real headless
  Chrome+Xvfb instance sharing the machine's one GPU. These tests need
  exclusive use of a GPU-backed headless Chrome; do not run two at once.
- **`node-datachannel` version pin**: the real-peer handshake flake was
  several `libdatachannel` bugs. One was fixed in `node-datachannel` 0.33.4;
  another, a DTLS handshake that starts before the remote fingerprint is
  stored and fails with `certificate verify failed`, in 0.33.6 (#543). Keep
  the floor at 0.33.7 or higher. Do not pin it to a source build: the package ships prebuilt
  per-platform addons, so a git pin installs cleanly and silently loads the
  old binary. Check what actually loads, not what the install printed.

## New-package definition of done

Adding a package under `packages/` means all of the following, not just
`npm init`. This is what every existing package does; the repo has no
`tsconfig.json` anywhere and no build step.
- `package.json` with `main` and `exports` pointing directly at the plain ESM
  source (`src/index.mjs`), a `files` array (`src`, `LICENSE`, `README.md`, plus
  `bin` where there is a CLI), `"engines": { "node": ">=26.0.0" }` matching the
  root, `"license": "MIT"`, and `repository` with `directory`
  (`packages/browsermesh-<name>`).
- A `LICENSE` file in the package directory.
- The package is picked up by the root `workspaces` glob (`packages/*`); no
  edit is needed there. Put it in the tables above, in dependency order.
- Tests under `test/*.test.mjs` run by `node:test`, with a `test` script in the
  package, so `turbo run test` runs it.
- `README.md` with the npm-version and license badge row, a short
  statement of what the package is, an `## Install` section and a `## License`
  section (model: `packages/browsermesh-core/README.md`). A provenance note
  only for a package imported from elsewhere. The root README and this file's
  package tables each get a row.
- For a public package: an entry in `scripts/staggered-publish.sh` after every
  workspace package it depends on (`scripts/publish-list.test.mjs` checks this),
  and a changeset (`npm run changeset`) so the release PR makes its first
  `CHANGELOG.md` entry. A private package (`"private": true`) is not in that
  list, and says in its README that it is private and unpublished.
- A row for it in `docs/security.md`'s status table, and a refresh of the
  generated facts block (`node scripts/status-facts.mjs --write`);
  `npm run test:docs` fails if a package has no row.

## Releases

See `RELEASING.md`. Packages version independently and are released with
Changesets (`npm run changeset`, `npm run version-packages`,
`npm run release` / `npm run release:staggered`); tags are
`<package-name>@<version>` (see `RELEASING.md`; `v<version>` tags are
historical).

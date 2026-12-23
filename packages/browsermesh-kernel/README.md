# browsermesh-kernel

[![npm version](https://img.shields.io/npm/v/%40johnhenry%2Fbrowsermesh-kernel.svg)](https://www.npmjs.com/package/@johnhenry/browsermesh-kernel)
[![license](https://img.shields.io/npm/l/%40johnhenry%2Fbrowsermesh-kernel.svg)](https://github.com/johnhenry/browsermesh/blob/main/packages/browsermesh-kernel/LICENSE)

Capability-secure browser microkernel: resource handles, ByteStreams, IPC,
service mesh, structured tracing, chaos engineering, and tenant isolation —
zero npm dependencies, pure ES modules.

## Install

```bash
npm install @johnhenry/browsermesh-kernel
```

## Quick start

```js
// runnable
import { Kernel, KERNEL_CAP, requireCap } from '@johnhenry/browsermesh-kernel'

const kernel = new Kernel()

// Two tenants with different grants.
const trusted = kernel.createTenant({ capabilities: [KERNEL_CAP.CLOCK, KERNEL_CAP.RNG] })
const restricted = kernel.createTenant({ capabilities: [KERNEL_CAP.RNG] })

requireCap(trusted.caps, KERNEL_CAP.CLOCK) // granted: returns
try {
  requireCap(restricted.caps, KERNEL_CAP.CLOCK)
} catch (err) {
  console.log(err.name) // CapabilityDeniedError
}

// Resources are handles owned by a tenant. A tenant-scoped view refuses
// handles that belong to someone else.
const handle = kernel.resources.allocate('note', { text: 'hello' }, trusted.id)
console.log(kernel.resourcesFor(trusted.id).get(handle).value) // { text: 'hello' }
try {
  kernel.resourcesFor(restricted.id).get(handle)
} catch (err) {
  console.log(err.name) // ResourceOwnershipError
}

kernel.destroyTenant(trusted.id)
kernel.destroyTenant(restricted.id)
kernel.close()
```

## Cross-package relationship

`browsermesh-kernel` has zero npm dependencies, including on other packages in this monorepo -- `kernel.mjs`/`caps.mjs` have no static or dynamic import of anything outside this package. Two relationships exist anyway, both deliberately duck-typed rather than hard dependencies:

- `Kernel#networkFor()` accepts any object shaped like `@johnhenry/browsermesh-netway`'s `VirtualNetwork` and wraps it in a `ScopedNetwork` to hand a sandboxed tenant its `caps.net` view -- a real, wired integration point, but one that works with any conforming object, not specifically `browsermesh-netway`'s class.
- `@johnhenry/browsermesh-apps`'s `kernel-mesh.mjs` lazily `import()`s this package's `Kernel` at runtime (an optional peer) to gate a tenant's mesh capability (`caps.mesh`) behind kernel-enforced permissions, composable alongside sync and mesh-relay on the same `PeerNode` -- see `browsermesh-apps`'s README, "Putting it all together."

## API

Every export, with its kind, signature and source file, is listed in the [generated API index](https://github.com/johnhenry/browsermesh/blob/main/docs/api/kernel.md).

The package exports these modules, all re-exported from the package root:

| Module | Key Exports |
|--------|-------------|
| constants / errors | `KERNEL_DEFAULTS`, `KERNEL_CAP`, `KERNEL_ERROR`, `KernelError` + 9 subclasses |
| resource-table | `ResourceTable` — handle-based `res_N` resource allocation |
| byte-stream | `BYTE_STREAM`, `isByteStream`, `asByteStream`, `createPipe`, `pipe`, `devNull`, `compose` |
| clock / rng | `Clock` (real time by default; `Clock.fixed()` for tests), `RNG` (seeded xorshift128+) |
| caps | `buildCaps`, `requireCap`, `CapsBuilder` — capability enforcement |
| message-port | `KernelMessagePort`, `createChannel` — IPC |
| service-registry | `ServiceRegistry` — `svc://` service lookup with `onLookupMiss` |
| tracer | `Tracer` — ring-buffer, `AsyncIterable` trace event stream |
| logger | `Logger`, `LOG_LEVEL` |
| chaos | `ChaosEngine` — fault injection |
| env | `Environment` — immutable env vars |
| signal / stdio | `SIGNAL`, `SignalController` (TERM/INT/HUP + `AbortSignal`), `Stdio` |
| kernel | `Kernel` — the facade tying every subsystem together |

## TypeScript

Ships declarations: `types` points at `src/index.d.ts`.

## Provenance

Extracted from an earlier monorepo, where it was published to npm unscoped as `browsermesh-kernel@0.1.0` (2026-07-17). This is its first release as part of the `@johnhenry/browsermesh` monorepo; the version restarts at `0.0.0` per family convention.

In its original host application it underpinned workspace tenants, shell pipes, MCP service registration, provider cost tracing, sandboxed code execution and daemon IPC, all as opt-in hooks that are no-ops when the kernel is not active.

## License

MIT

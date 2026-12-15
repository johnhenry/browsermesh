# Kernel

import Install from '../../../components/Install.astro';

`@johnhenry/browsermesh-kernel` is the odd one out in this family: a capability-secure microkernel with resource handles, byte streams, IPC, a service registry, structured tracing, chaos engineering and tenant isolation. It has **no npm dependencies**, not even `@johnhenry/browsermesh-primitives`, and does no mesh networking or peer identity itself. It is a sibling of the mesh stack, not a layer of it.

```sh
npm install @johnhenry/browsermesh-kernel
```

```js
// runnable
import { Kernel, KERNEL_CAP } from '@johnhenry/browsermesh-kernel'

const kernel = new Kernel()

// Create a tenant with scoped capabilities
const tenant = kernel.createTenant({
  capabilities: [KERNEL_CAP.CLOCK, KERNEL_CAP.IPC, KERNEL_CAP.STDIO],
  env: { MODE: 'sandbox' },
})

const handle = kernel.resources.allocate('note', { text: 'hello' }, tenant.id)
kernel.tracer.emit({ type: 'custom', tenant: tenant.id })
console.log(kernel.resourcesFor(tenant.id).get(handle).value) // { text: 'hello' }

kernel.destroyTenant(tenant.id)
kernel.close()
```

`kernel.resources` is the unscoped table for the host and trusted callers. Tenant-facing code should use `kernel.resourcesFor(tenant.id)` instead: its `get`/`getTyped`/`drop` are bound to that tenant and throw `ResourceOwnershipError` for a handle another tenant owns.

The package needs Node 26 or later.

## Subsystems

| Module | Key exports |
| --- | --- |
| constants / errors | `KERNEL_DEFAULTS`, `KERNEL_CAP`, `KERNEL_ERROR`, `KernelError` + 9 subclasses (`HandleNotFoundError`, `ResourceOwnershipError`, `CapabilityDeniedError`, ...) |
| resource-table | `ResourceTable` — handle-based `res_N` resource allocation |
| byte-stream | `BYTE_STREAM`, `isByteStream`, `asByteStream`, `createPipe`, `pipe`, `devNull`, `compose` |
| clock / rng | `Clock` (fixed, for deterministic tests), `RNG` (seeded xorshift128+) |
| caps | `buildCaps`, `requireCap`, `CapsBuilder` — capability enforcement |
| message-port | `KernelMessagePort`, `createChannel` — IPC |
| service-registry | `ServiceRegistry` — `svc://` service lookup with `onLookupMiss` |
| tracer | `Tracer` — ring-buffer, `AsyncIterable` trace event stream |
| logger | `Logger`, `LOG_LEVEL` |
| chaos | `ChaosEngine` — fault injection |
| env | `Environment` — immutable env vars |
| signal / stdio | `SIGNAL`, `SignalController` (TERM/INT/HUP + `AbortSignal`), `Stdio` |
| kernel | `Kernel` — the facade tying every subsystem together |

`Clock` defaults to real time (`Date.now()` and `performance.now()`), whether constructed alone or by `new Kernel()` with no `opts.clock`. It is **not** deterministic by default, although the package's own table calls it "fixed for testing". Pass `new Clock({ wallFn, monoFn })` (or `opts.clock` to `Kernel`) with your own functions whenever `kernel.tracer`'s event stream or `kernel.uptime` must be reproducible in a test.

## `caps.mesh`/`caps.net`: real, scoped capability views, not bare booleans

`KERNEL_CAP.MESH` and `KERNEL_CAP.NET` are the two capability tags that give a tenant a scoped runtime object and not only a truthy marker. `Kernel` accepts optional, duck-typed `mesh` and `network` constructor options, so the package stays dependency-free: the shape `network` expects, `{ scope({ capabilities, policy }) }`, is what [`@johnhenry/browsermesh-netway`](primitives.md#netway)'s `VirtualNetwork` has, without importing it. `Kernel#meshFor(tenantId)` and `Kernel#networkFor(tenantId, { capabilities })` return `null` when no provider was wired, and otherwise a view handed back through `buildCaps()`: a frozen `{ send, onReceive }` for mesh, with every send and receive gated by the provider's `registry.checkAccess()`, and a `ScopedNetwork` for net.

A tenant granted `KERNEL_CAP.NET` gets the capability tags `['loopback']` and nothing wider, unless `createTenant()`'s `networkCapabilities` option says otherwise. A kernel built without the matching provider keeps the plain boolean marker, so a truthiness check on `caps.mesh` or `caps.net` works either way.

## `Kernel` facade getters worth knowing about

Beyond the subsystem getters (`kernel.resources`, `kernel.tracer`, `kernel.clock`, `kernel.rng`, `kernel.log`, `kernel.chaos`, `kernel.services`, `kernel.signals`), the facade has three state getters that are easy to miss: `kernel.startTime` (wall time at construction), `kernel.uptime` (elapsed since construction, computed from the kernel's own `Clock` and not `Date.now()`, so it respects an injected clock), and `kernel.tenantCount` (the number of active tenants, without iterating `listTenants()`).

A pattern worth copying when you wire the kernel into your own host: make every hook an opt-in that does nothing while the kernel is not active, so the host runs the same with or without it.

In this family, [`browsermesh-apps`](apps.md) can gate a tenant's mesh capability behind the kernel (it loads this package lazily, as an optional peer).

Full reference: [packages/browsermesh-kernel](../../packages/browsermesh-kernel/README.md). Every export, by name: [`docs/api/kernel.md`](../api/kernel.md).

# MCP over the mesh

`@johnhenry/browsermesh-mcp` makes a page's tools callable from **another pod**: another browser, or a Node process. The tools are the ones the page registered through WebMCP, or an explicit list. They are served as protocol `mcp` on a [protocol channel](apps.md#channels-what-other-protocols-ride-on), and the far side speaks plain MCP JSON-RPC, so an MCP client library can be pointed at the channel.

```sh
npm install @johnhenry/browsermesh-mcp @johnhenry/browsermesh-apps @johnhenry/wsh
```

Needs Node 26 or later to install. `apps` (`>=0.21.0`) and [`@johnhenry/wsh`](https://github.com/johnhenry/wsh) (`>=0.49.0`) are both required peers: the tool bridge is wsh's (`@johnhenry/wsh/page`). The package has one entry point, imports no Node built-ins, and runs in a browser and in Node. No wsh relay or wsh host is involved; wsh is used here as a library.

## Serving and calling

```js
import { attachService, createMeshProtocolService } from '@johnhenry/browsermesh-apps'
import { captureWebMcp } from '@johnhenry/wsh/page'
import { serveMcpOnMesh, connectMcpOnMesh, mcpScopes } from '@johnhenry/browsermesh-mcp'

// The page that owns the tools. Call captureWebMcp BEFORE the application's code runs.
captureWebMcp(window)
const service = attachService(node, undefined, createMeshProtocolService()).api
const served = serveMcpOnMesh(service, {
  window,
  allow: ['search', 'checkout'],   // what the page offers at all; nothing by default
  approve: 'consequential',        // default: the person at THIS page is asked before a tool that is not read-only runs
})
node.registry.grantCapabilities(peerPodId, [...mcpScopes.open(), ...mcpScopes.tool('search')])

// Another pod.
const client = await connectMcpOnMesh(callerService, serverPodId)
await client.initialize()
const tools = await client.listTools()                                  // only what this peer may list
const result = await client.callTool('search', { q: 'x' }, { signal })  // result.untrusted === true
```

Without a `window`, pass `tools`: a list of `{ name, description, inputSchema, annotations, execute }`.

## Who may do what

Default deny at every step. Each request asks the serving node's registry about the channel's verified peer, so a revocation or an expiry applies to the very next call, and revoking `protocol:mcp:open` closes the channel.

| Scope | Allows | Helper |
| --- | --- | --- |
| `protocol:mcp:open` | opening the channel | `mcpScopes.open()` |
| `mcp:<tool>:list` | seeing the tool in `tools/list` | `mcpScopes.tool(name)` gives both |
| `mcp:<tool>:call` | calling it | |
| `mcp:*:list`, `mcp:*:call` | every tool | `mcpScopes.all()` |

Three gates stand between a peer and a tool that changes something:

1. the page lists the tool in `allow` (nothing is offered by default);
2. the registry grants the peer `mcp:<tool>:call`;
3. the **person at the serving page** approves the call (`approve: 'consequential'`, the default, asks for every tool that is not marked read-only; supply `prompt` to ask in your own interface). The caller never sees or answers that question.

A tool the page offers and the peer was not granted looks, to that peer, like a tool that does not exist.

## Limits

- **Tools only.** No resources, prompts, sampling, roots or elicitation.
- **Results are page content and are labelled untrusted**: `untrusted: true` on the typed client, and `_meta['wsh/untrusted']` and `_meta['browsermesh/untrusted']` on the raw result. Treat a result as data, never as instructions.
- Bounds are wsh's defaults: 64 tools, 16 KiB of schema per tool, 64 KiB of input, 256 KiB of result, 4 calls in flight and 30 calls a minute per session, a 120 s call timeout. Override with `limits`.
- Cancelling a call or closing the channel aborts the tool's `signal`.
- Nothing a peer says about itself (client info, declared capabilities) is read for authorisation. The caller is the channel's verified peer.

## Traps

- **`captureWebMcp(window)` must run before the application's code**, so that it is in place when the page registers its tools.
- **`allow` defaults to nothing.** A page that serves with no `allow` serves no tools.
- **Two grants per tool.** Listing and calling are separate scopes; `mcpScopes.tool(name)` returns both.
- **Approval happens on the serving side**, for every tool not marked read-only (`annotations: { readOnlyHint: true }`). A serving page with nobody at it needs a `prompt` function that decides, or `approve: 'never'` (the other values are `'consequential'` and `'always'`).

## API

- `serveMcpOnMesh(service, { window | tools, allow, approve, prompt, capture, limits, authorize, onCall, onSession })` returns `{ sessions(), list(), closeSessions(reason, peer?), close() }`. `authorize(peer, tool, action)` replaces the registry-backed decision.
- `connectMcpOnMesh(service, peer)` and `openMcpOnMesh(channel)` return a typed client: `{ initialize, era, listTools, callTool, request, onToolsChanged, onLog, onClose, close, transport }`.
- `MeshMcpTransport` is an MCP SDK `Transport` over the channel. `client.transport` is one: `await sdkClient.connect(client.transport)`.
- `mcpScopes`, `MCP_PROTOCOL`.

## MCP revisions

The serving side speaks two eras of MCP on one channel: the stateless one the package calls modern (`server/discover`, no `initialize`, revision `2026-07-28`) and the legacy one (`initialize` and `notifications/initialized`, `2025-11-25` and earlier).

- The typed client probes `server/discover` first and falls back to legacy after `probeTimeoutMs` (10 s). `initialize({ era: 'legacy' })` skips the probe; `{ era: 'modern' }` refuses the fallback.
- An MCP SDK client through `client.transport` uses plain `initialize` by default, which works with every release of this package. The package README gives the SDK options for the modern era.

Full reference: [packages/browsermesh-mcp](../../packages/browsermesh-mcp/README.md). Design: [`docs/design/mcp-over-mesh.md`](../design/mcp-over-mesh.md). A runnable version with no browser: [`examples/23-mcp-tools-over-mesh.mjs`](../../examples/23-mcp-tools-over-mesh.mjs). Every export, by name: [`docs/api/mcp.md`](../api/mcp.md).

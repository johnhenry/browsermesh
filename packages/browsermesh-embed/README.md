# browsermesh-embed

[![npm version](https://img.shields.io/npm/v/%40johnhenry%2Fbrowsermesh-embed.svg)](https://www.npmjs.com/package/@johnhenry/browsermesh-embed)
[![license](https://img.shields.io/npm/l/%40johnhenry%2Fbrowsermesh-embed.svg)](https://github.com/johnhenry/browsermesh/blob/main/packages/browsermesh-embed/LICENSE)

Embeddable agent-backed workspace pod — drop an interactive agent into any
web app.

`EmbeddedPod` extends `@johnhenry/browsermesh-pod`'s `Pod` with a minimal
messaging API (`sendMessage`, `on`/`off`/`emit`), a lazy-attached agent slot,
and a real vanilla-DOM widget rendered into `config.containerId`'s element,
so a host app can wire up its own agent implementation and drive it through
a stable embedding surface. The agent is duck-typed (`sendMessage`,
`getEventLog().query()`, `run()`) — this package has no dependency on any
specific agent implementation.

## Install

```bash
npm install @johnhenry/browsermesh-embed @johnhenry/browsermesh-pod
```

## Quick start

```js
// runnable
import { EmbeddedPod } from '@johnhenry/browsermesh-embed'

// Any object with sendMessage(), getEventLog().query() and run() is an agent.
// This one answers every message with a fixed reply.
const events = []
const agent = {
  sendMessage: (text) => events.push({ type: 'user', text }),
  getEventLog: () => ({ query: ({ type }) => events.filter((e) => e.type === type) }),
  run: async () => ({ status: 1, data: 'Here is a summary.' }),
}

// In a page, add <div id="my-agent"></div> first: if the element exists, the
// widget mounts on construction; otherwise call pod.mount() once it does.
// Outside a browser, mount() is a no-op and the pod still works.
const pod = new EmbeddedPod({
  containerId: 'my-agent',
  agent,
  theme: { accent: '#7c3aed' },
})

// 'response' fires with the same object sendMessage() resolves with.
pod.on('response', (msg) => console.log('event:', msg.content))

const { content, toolCalls } = await pod.sendMessage('Summarize this page')
console.log(content, toolCalls) // Here is a summary. []
```

`config.agent` accepts any object implementing `sendMessage(text, opts)`,
`getEventLog().query({ type })`, and `run()`; see `src/index.mjs` for the
exact contract `sendMessage()` relies on.

## API

Every export, with its kind, signature and source file, is listed in the [generated API index](https://github.com/johnhenry/browsermesh/blob/main/docs/api/embed.md).

`EmbeddedPod` extends `Pod` (all of `Pod`'s getters, `on`/`off` and lifecycle events apply).

- `new EmbeddedPod(config)`: `config` takes `containerId` (default `browsermesh`), `agent`, `provider`, `model`, `tools`, and `theme` (`accent`, `bg`, `fg`).
- `pod.mount()`: render the widget into the container; idempotent, and a no-op without a DOM.
- `pod.sendMessage(text, opts)`: send text to the agent and resolve `{ content, toolCalls, usage, model }` (`error: true` when the run failed); also emits `'response'`.
- `pod.setAgent(agent)` / `pod.agent`: attach or read the agent.
- `pod.mounted`, `pod.config`: state and a copy of the resolved config.
- `pod.emit(event, data)`: emit on the same bus `on` listens to.
- Exports: `EmbeddedPod`, `BrowsermeshEmbed` (alias), `ClawserEmbed` (deprecated alias, see below).

## Widget

Calling `mount()` (or just constructing `EmbeddedPod` when the container
element already exists in the DOM) attaches an open shadow root
(`container.attachShadow({ mode: 'open' })`) to the configured container and
renders a small self-contained widget into it: a status line
(state/role/live peer count, reactive to `Pod`'s own `'ready'`,
`'peer:found'`, and `'peer:lost'` events), a scrollable message log (user
turns, agent turns with tool-call chips, and inline error entries — never an
uncaught rejection), and an input+submit form wired to `sendMessage()`.
`mount()` is idempotent and safe to call from Node/SSR contexts where
`document` doesn't exist (it's simply a no-op there). It is *not* a
`customElements`/Web Component — it renders directly into the existing
`containerId` contract, using the shadow root purely for CSS isolation.

Colors are themeable via `config.theme` (or the shadow DOM's CSS custom
properties directly): `--bm-accent`, `--bm-bg`, `--bm-fg`. `theme: {}` (or
omitting it entirely) falls back to sane defaults.

## Backward compatibility

`BrowsermeshEmbed` is exported as an alias of `EmbeddedPod`. The earlier
`ClawserEmbed` export is a deprecated alias of `BrowsermeshEmbed`, kept for
callers migrating from an earlier naming.

With no `containerId` the widget renders into `#browsermesh`. A page written
for an earlier release, whose element is still `#clawser`, keeps working: when
`#browsermesh` does not exist and `#clawser` does, that one is used (and
`config.containerId` says so). An explicit `containerId` is never replaced.

## TypeScript

No bundled declarations: the package has no `types` entry, so TypeScript reports the module as untyped (implicit `any`) unless you declare it yourself.

## Provenance

Extracted from an earlier monorepo, where it was published to npm unscoped (0.1.1, 2026-07-17). This is its first release as part of the `@johnhenry/browsermesh` monorepo; the version restarts at `0.0.0` per family convention.

## License

MIT

---
"@johnhenry/browsermesh-primitives": patch
"@johnhenry/browsermesh-netway": patch
"@johnhenry/browsermesh-pod": patch
"@johnhenry/browsermesh-core": patch
"@johnhenry/browsermesh-transport": patch
"@johnhenry/browsermesh-sync": patch
"@johnhenry/browsermesh-discovery": patch
"@johnhenry/browsermesh-kernel": patch
"@johnhenry/browsermesh-priority-mux": patch
"@johnhenry/browsermesh-embed": patch
---

Documentation and metadata. Each README now follows one order (what it is, Install, Quick start, guides, API, TypeScript, Provenance, License) and has a quick start that runs as written. `kernel` and `netway` now declare their existing `index.d.ts` through `types` and an exports `types` condition, so TypeScript finds the declarations. `core`, `discovery`, `embed`, `sync` and `transport` gain `keywords`.

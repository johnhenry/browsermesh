---
"@johnhenry/browsermesh-apps": patch
"@johnhenry/browsermesh-ingress": patch
"@johnhenry/browsermesh-egress": patch
"@johnhenry/browsermesh-mcp": patch
"@johnhenry/browsermesh-objects": patch
"@johnhenry/browsermesh-meshctl": patch
"@johnhenry/browsermesh-realm": patch
---

Documentation: each README now follows one order (what it is, Install, a runnable Quick start, reference, TypeScript, License) and says which peer packages it needs. The `browsermesh-apps` install line names its required peers (`pod`, `primitives`, `sync`) and lists the optional ones by what needs them, and its README leads with the entry points. `browsermesh-meshctl` gets an npm version badge. The package descriptions are corrected: `browsermesh-apps` now says what its main entry is, `browsermesh-egress` names UDP, fetch and Wisp as well as TCP and name lookups, and the project name is lower case in prose.

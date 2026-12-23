---
'@johnhenry/browsermesh-apps': patch
'@johnhenry/browsermesh-discovery': patch
'@johnhenry/browsermesh-egress': patch
'@johnhenry/browsermesh-meshctl': patch
'@johnhenry/browsermesh-transport': patch
---

Documentation only, no behaviour change.

- discovery: the README says `MeshFetchRouter` answers `mesh://` and `*.mesh.local` on the app's own origin (addressing, not isolation) and points to serving an untrusted peer's site from a separate origin.
- apps: the README's contents list names every section.
- meshctl: the README no longer says both that `--wsh-relay` was run against a deployed relay and that it was not; the automated tests use the in-process relay, and the one deployed run was manual.
- transport: the two module rows that sat outside the API table are back in it, and the note about the root's `node` shim says it is still present in 0.13.
- egress: "the example below" now points at the example, which is above.
- apps, discovery: source comments no longer cite a file path on a development machine.

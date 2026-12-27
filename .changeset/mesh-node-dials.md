---
"@johnhenry/browsermesh-apps": patch
---

A dial of `createMeshNode()` and `createLeanMeshNode()` outlives a reload of the other page. The offer went out once, so when that page was reloaded during the dial and only listened afterwards, `connectToPeer()` ended without a transport after 15 s. The offer is now sent again when the signalling server says that the page has registered, and a page that had answered before gets a fresh one. An offer that did not leave, because the transport was not registered, goes out when it is. When the signalling transport says that it has given up for good (`refusal.final`), the dial fails at once instead of after 15 s; while it is refused and still trying, a dial that fails says so.

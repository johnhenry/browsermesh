---
"@johnhenry/browsermesh-apps": patch
---

A dial of `createMeshNode()` and `createLeanMeshNode()` outlives a reload of the other page. The offer went out once, so when that page was reloaded during the dial and only listened afterwards, `connectToPeer()` ended without a transport after 15 s. The offer is now sent again every 3 s until the connection is open, and a page that has started over gets a fresh one in the time that is left. When the signalling transport says that it has given up for good (`refusal.final`), the dial fails at once instead of after 15 s; while it is refused and still trying, a dial that fails says so.

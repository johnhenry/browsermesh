---
"@johnhenry/browsermesh-apps": minor
---

`CloudStorage`, `createCloudStorageBackend()`, `createMeshRelayBackend()`, `createMeshDht()`, `createSwarmService()`, `createServerlessFetchRouter()` and `BrowserMeshWebSocket` work in a browser. Before, they threw there, because they found their optional peer with Node's `require()`.

In a page, import the peer once before you use them: `import '@johnhenry/browsermesh-apps/peers/netway'` for the first three, `import '@johnhenry/browsermesh-apps/peers/discovery'` for the next three. `createMeshNode()` does the second one itself. `BrowserMeshWebSocket` needs no optional peer any more. Nothing changes in Node.

`CloudStorage` and the encrypted store no longer try to load `node:crypto` in a page. A strict content security policy reported that.

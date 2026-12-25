---
"@johnhenry/browsermesh-apps": minor
---

`CloudStorage`, `createCloudStorageBackend()`, `createMeshRelayBackend()`, `createMeshDht()`, `createSwarmService()`, `createServerlessFetchRouter()` and `BrowserMeshWebSocket` work in a browser. Before, they threw there, because they found their optional peer with Node's `require()`.

In a page, import the peer once before you use them: `import '@johnhenry/browsermesh-apps/peers/netway'` for the first three, `import '@johnhenry/browsermesh-apps/peers/discovery'` for the next three. `createMeshNode()` does the second one itself. `BrowserMeshWebSocket` needs no optional peer any more. Nothing changes in Node.

`CloudStorage` and the encrypted store no longer try to load `node:crypto` in a page. A strict content security policy reported that.

In a page, `CloudStorage` stored an object of about 130,000 bytes or more, but `get()` failed with "Maximum call stack size exceeded". Objects of any allowed size now come back; those that are already stored can be read too. The relay backend, the encrypted store and the timestamp proofs had the same fault.

`CloudStorage.put()` refuses an object that is too large, with `code: 'CLOUD_STORAGE_TOO_LARGE'` and the limit (12 MiB, less the key, content type and metadata). Before, it failed with "Socket is closed", and later calls on that store failed too.

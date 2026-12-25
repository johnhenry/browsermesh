/**
 * `import '@johnhenry/browsermesh-apps/peers/netway'` before `CloudStorage`, `createCloudStorageBackend()` or
 * `createMeshRelayBackend()` in a browser. It needs `@johnhenry/browsermesh-netway`. Node does not need this import.
 */
import * as netway from '@johnhenry/browsermesh-netway'
import { provideOptionalPeer } from '../internal/optional-peers.mjs'

// Named, not the whole namespace, so that a bundler can leave out the rest.
provideOptionalPeer('netway', {
  Backend: netway.Backend,
  StreamSocket: netway.StreamSocket,
  ConnectionRefusedError: netway.ConnectionRefusedError,
})

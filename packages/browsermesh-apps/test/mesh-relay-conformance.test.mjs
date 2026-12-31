/**
 * The byte-stream rules of wsh's `spec/stream.md` (wsh issue 359), with the kit of `@johnhenry/wsh/testing`, through the mesh relay
 * (MeshRelayHost and createMeshRelayBackend). Both ends are StreamSockets: the application's and the service's.
 *
 * Not stated, and so not run: S5 (a StreamSocket has no `release()`).
 *
 * Run:
 *   node --import ./test/_setup-globals.mjs --test test/mesh-relay-conformance.test.mjs
 */
import { describe, it } from 'node:test'
import { runStreamConformance } from '@johnhenry/wsh/testing'
import { DEFAULT_WINDOW_BYTES, VirtualNetwork } from '@johnhenry/browsermesh-netway'
import { MeshPeerManager, TrustGraph, MeshACL } from '@johnhenry/browsermesh-core'

import { PeerRegistry } from '../src/peer-registry.mjs'
import { MeshRelayHost } from '../src/mesh-relay-host.mjs'
import { createMeshRelayBackend } from '../src/mesh-relay-backend.mjs'
import { RELAY_FLOW_DEFAULTS } from '../src/internal/relay-flow.mjs'
import { streamSocketDuplex } from '../../browsermesh-netway/test/stream-duplex.mjs'

function node(podId, other) {
  const listeners = new Set()
  return {
    podId,
    listeners,
    onIncomingData(cb) { listeners.add(cb); return () => listeners.delete(cb) },
    async sendTo(_to, data) { setTimeout(() => { for (const cb of other().listeners) cb(podId, data) }) },
  }
}

runStreamConformance(async ({ halfCloseIdleMs }) => {
  const bound = halfCloseIdleMs === undefined ? {} : { halfCloseIdleMs }
  const network = new VirtualNetwork()
  const listener = await network.listen('mem://localhost:9100')
  const registry = new PeerRegistry({ localPodId: 'alice', peerManager: new MeshPeerManager({}), trustGraph: new TrustGraph(), acl: new MeshACL({ owner: 'alice' }) })
  registry.grantCapabilities('bob', ['mesh-relay:svc:connect'])
  const [alice, bob] = [node('alice', () => bob), node('bob', () => alice)]
  const host = new MeshRelayHost({ node: alice, network, registry, recheckIntervalMs: 0, ...bound })
  host.exposeService('svc', 'mem://localhost:9100')
  const backend = createMeshRelayBackend({ node: bob, relayPeerPubKey: 'alice', ...bound })
  const [a, b] = (await Promise.all([backend.connect('svc'), listener.accept()])).map(streamSocketDuplex)
  return { a, b, async close() { a.stop(); b.stop(); await backend.close(); await host.detach(); await network.close() } }
}, {
  describe,
  it,
  name: 'the mesh relay',
  halfCloseIdleMs: 400,
  // What the writer's socket has taken, what is under way, and what the reader's socket has taken.
  window: 2 * DEFAULT_WINDOW_BYTES + RELAY_FLOW_DEFAULTS.highWaterBytes,
})

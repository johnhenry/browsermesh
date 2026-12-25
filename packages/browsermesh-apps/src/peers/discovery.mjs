/**
 * `import '@johnhenry/browsermesh-apps/peers/discovery'` before `createMeshDht()`, `createSwarmService()` or
 * `createServerlessFetchRouter()` in a browser. It needs `@johnhenry/browsermesh-discovery`. `createMeshNode()` does
 * this itself, and Node does not need this import.
 */
import * as discovery from '@johnhenry/browsermesh-discovery'
import { provideOptionalPeer } from '../internal/optional-peers.mjs'

// Named, not the whole namespace, so that a bundler can leave out the rest.
provideOptionalPeer('discovery', {
  DhtDiscoveryStrategy: discovery.DhtDiscoveryStrategy,
  signDhtStore: discovery.signDhtStore,
  MeshFetchRouter: discovery.MeshFetchRouter,
  SwarmCoordinator: discovery.SwarmCoordinator,
  SwimMembership: discovery.SwimMembership,
  SWARM_JOIN: discovery.SWARM_JOIN,
  SWARM_LEAVE: discovery.SWARM_LEAVE,
  SWARM_HEARTBEAT: discovery.SWARM_HEARTBEAT,
  SWARM_TASK_ASSIGN: discovery.SWARM_TASK_ASSIGN,
})

/**
 * In-page checks of the browsermesh-apps modules that need an optional peer synchronously (#550): one real use of each,
 * between two peers on a bus in the page. Keyed by source file: `packages/browsermesh-apps/test/browser-safe-entry.test.mjs`
 * fails when a source file uses `optionalPeer()` and has no entry here.
 */

const text = (bytes) => new TextDecoder().decode(bytes)
const bytes = (s) => new TextEncoder().encode(s)

async function waitFor(fn, what, timeoutMs = 10_000) {
  const end = performance.now() + timeoutMs
  while (!(await fn())) {
    if (performance.now() > end) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 10))
  }
}

/** Two peers with real identities and registries, on a bus that stands in for a connection. */
async function peers() {
  const { MeshIdentityManager, IdentityWallet, MeshPeerManager, TrustGraph, MeshACL } = await import('@johnhenry/browsermesh-core')
  const { PeerRegistry } = await import('@johnhenry/browsermesh-apps')
  const listeners = new Map()
  const make = async (label) => {
    const wallet = new IdentityWallet({ identityManager: new MeshIdentityManager({}) })
    const { podId } = await wallet.createIdentity(label)
    const registry = new PeerRegistry({ localPodId: podId, peerManager: new MeshPeerManager({}), trustGraph: new TrustGraph(), acl: new MeshACL({ owner: podId }) })
    const mine = new Set()
    listeners.set(podId, mine)
    return {
      podId, wallet, registry,
      onIncomingData(cb) { mine.add(cb); return () => mine.delete(cb) },
      async sendTo(to, data) { queueMicrotask(() => { for (const cb of listeners.get(to) ?? []) cb(podId, data) }) },
    }
  }
  return [await make('alice'), await make('bob')]
}

export const uses = {
  async 'cloud-storage-backend.mjs'() {
    const { CloudStorage } = await import('@johnhenry/browsermesh-apps')
    const [alice, bob] = await peers()
    const id = crypto.randomUUID()
    const a = new CloudStorage({ bucket: 'photos', node: alice, dbName: `${id}-a` })
    const b = new CloudStorage({ bucket: 'photos', node: bob, dbName: `${id}-b`, manifestWaitMs: 5000 })
    try {
      await a.becomeAdmin()
      bob.registry.addPeer(alice.podId)
      bob.registry.connect(alice.podId)
      await a.grant(bob.podId, ['read', 'list'])
      await a.put('hello.txt', 'from alice')
      return text(await b.get('hello.txt'))
    } finally {
      await a.close()
      await b.close()
    }
  },

  async 'mesh-relay-backend.mjs'() {
    const { MeshRelayHost, createMeshRelayBackend } = await import('@johnhenry/browsermesh-apps')
    const { VirtualNetwork } = await import('@johnhenry/browsermesh-netway')
    const [alice, bob] = await peers()
    const network = new VirtualNetwork()
    const listener = await network.listen('mem://localhost:9000')
    void (async () => {
      const socket = await listener.accept()
      await socket.write(bytes(`you said ${text(await socket.read())}`))
    })()
    const host = new MeshRelayHost({ node: alice, network, registry: alice.registry })
    host.exposeService('echo', 'mem://localhost:9000')
    alice.registry.addPeer(bob.podId)
    alice.registry.grantCapabilities(bob.podId, ['mesh-relay:echo:connect'])
    const backend = createMeshRelayBackend({ node: bob, relayPeerPubKey: alice.podId })
    const mine = new VirtualNetwork()
    mine.addBackend('via-alice', backend)
    const socket = await mine.connect('via-alice://echo')
    await socket.write(bytes('hi'))
    const answer = text(await socket.read())
    await socket.close()
    await backend.close()
    await host.detach()
    return answer
  },

  async 'mesh-dht.mjs'() {
    const { createMeshDht } = await import('@johnhenry/browsermesh-apps')
    const { DiscoveryRecord } = await import('@johnhenry/browsermesh-discovery')
    const receivers = new Set()
    const transport = () => {
      let handler = null
      const receive = (msg) => handler?.(msg)
      receivers.add(receive)
      return { send(msg) { for (const r of receivers) if (r !== receive) r(msg) }, onMessage(cb) { handler = cb } }
    }
    const a = createMeshDht({ localPodId: 'alice', transport: transport(), bootstrapPeers: ['bob'] })
    const b = createMeshDht({ localPodId: 'bob', transport: transport(), bootstrapPeers: ['alice'] })
    await a.strategy.start()
    await b.strategy.start()
    try {
      await a.strategy.announce(new DiscoveryRecord({ podId: 'alice', label: 'found by dht' }))
      let found
      await waitFor(async () => (found = (await b.strategy.query({ podId: 'alice' }))[0]), 'the record in the DHT')
      return found.label
    } finally {
      await a.teardown()
      await b.teardown()
    }
  },

  async 'mesh-swarm.mjs'() {
    const { attachService, createSwarmService } = await import('@johnhenry/browsermesh-apps')
    const [alice, bob] = await peers()
    const options = { swimOptions: { pingIntervalMs: 50, pingTimeoutMs: 40, suspectTimeoutMs: 5000 }, heartbeatMs: 50 }
    const a = attachService(alice, undefined, createSwarmService(options))
    const b = attachService(bob, undefined, createSwarmService(options))
    try {
      a.api.join(bob.podId)
      b.api.join(alice.podId)
      await waitFor(() => a.api.getLeader() && a.api.getLeader() === b.api.getLeader(), 'both to see one leader')
      return a.api.getMemberState(bob.podId)
    } finally {
      a.teardown()
      b.teardown()
    }
  },

  async 'mesh-websocket.mjs'() {
    const { attachService, BrowserMeshWebSocket, createMeshWebSocketService } = await import('@johnhenry/browsermesh-apps')
    const [alice, bob] = await peers()
    let ready
    const accepted = new Promise((resolve) => { ready = resolve })
    const service = attachService(bob, undefined, createMeshWebSocketService({
      onConnection: () => true,
      onIncomingConnection(session) {
        session.onmessage = (e) => session.send(`echo ${e.data}`)
        ready()
      },
    }))
    const socket = new BrowserMeshWebSocket(`mesh://${bob.podId}/chat`, { peerNode: alice })
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = (e) => reject(new Error(e.message)) })
    await accepted
    const answer = new Promise((resolve) => { socket.onmessage = (e) => resolve(e.data) })
    socket.send('hi')
    const got = await answer
    socket.close()
    service.teardown()
    return got
  },

  async 'serverless-fetch.mjs'() {
    const { attachService, createMeshRpcService, createServerlessFetchRouter } = await import('@johnhenry/browsermesh-apps')
    const [alice, bob] = await peers()
    const site = attachService(bob, undefined, createMeshRpcService({ onRequest: async ({ path }) => ({ status: 200, headers: {}, body: `site ${path}` }) }))
    const rpc = attachService(alice, undefined, createMeshRpcService({}))
    try {
      const router = createServerlessFetchRouter(rpc.api, { resolveSite: (name) => (name === 'blog' ? bob.podId : null) })
      return await (await router.route(new Request('https://blog.mesh.local/index.html'))).text()
    } finally {
      site.teardown()
      rpc.teardown()
    }
  },
}

/** `put()` and `get()` of objects of these sizes, compared byte for byte, and what `put()` says to one that is too large. */
export async function largeObjects(sizes) {
  const { CloudStorage } = await import('@johnhenry/browsermesh-apps')
  const [alice] = await peers()
  const store = new CloudStorage({ bucket: 'large', node: alice, dbName: crypto.randomUUID(), manifestWaitMs: 500 })
  try {
    const out = {}
    for (const size of sizes) {
      const data = new Uint8Array(size)
      for (let i = 0; i < size; i++) data[i] = (i * 31) % 251
      await store.put(`k${size}`, data)
      const got = await store.get(`k${size}`)
      let same = got.length === size
      for (let i = 0; same && i < size; i++) same = got[i] === data[i]
      out[size] = same
    }
    const refused = await store.put('too large', new Uint8Array(13_000_000)).then(() => 'stored', (e) => `${e.code}: ${e.message}`)
    return { same: out, refused, keys: (await store.list()).length }
  } finally {
    await store.close()
  }
}

/** One visit of a page that keeps its identity, as the README says: `write` puts an object, and every visit reads it. */
export async function visitWithIdentity(write) {
  const { createMeshNode, CloudStorage } = await import('@johnhenry/browsermesh-apps')
  const { MeshIdentityManager, IndexedDBIdentityStorage } = await import('@johnhenry/browsermesh-core')
  const identityManager = new MeshIdentityManager({ storage: new IndexedDBIdentityStorage() })
  await identityManager.load()
  if (!identityManager.getDefault()) {
    await identityManager.create('me')
    await identityManager.save()
  }
  const { podId } = identityManager.getDefault()
  const node = await createMeshNode({ identityManager, identity: { podId }, iceServers: [], signalingTransport: { send() {}, onMessage() {} } })
  const store = new CloudStorage({ bucket: 'kept', node, founder: podId })
  try {
    await store.becomeAdmin()
    if (write) await store.put('note', 'from the first visit')
    return { podId, note: text(await store.get('note')) }
  } finally {
    await store.close()
    await node.shutdown()
  }
}

/** What each of the synchronous calls throws in a page that did not import the peer. */
export async function errorsWithoutPeers() {
  const apps = await import('@johnhenry/browsermesh-apps')
  const [alice] = await peers()
  const calls = {
    'cloud-storage-backend.mjs': () => new apps.CloudStorage({ bucket: 'b', node: alice }),
    'mesh-relay-backend.mjs': () => apps.createMeshRelayBackend({ node: alice, relayPeerPubKey: 'x' }),
    'mesh-dht.mjs': () => apps.createMeshDht({ localPodId: 'a', transport: { send() {}, onMessage() {} } }),
    'mesh-swarm.mjs': () => apps.attachService(alice, undefined, apps.createSwarmService({})),
    'serverless-fetch.mjs': () => apps.createServerlessFetchRouter({ request() {} }),
  }
  return Object.fromEntries(Object.entries(calls).map(([name, call]) => {
    try { call(); return [name, 'did not throw'] } catch (e) { return [name, e.message] }
  }))
}

/** The test content: the same bytes in the page and in the test process. */
const pattern = (size) => Uint8Array.from({ length: size }, (_, i) => (i * 31) % 251)

/**
 * This page as a CloudStorage peer over the live data channel (`bm.rtc`), against one in the test process.
 * `identity()` comes first: its pod id is the name to signal under.
 */
export const cloudPeer = {
  node: null,
  stores: new Map(),
  async identity() {
    const { MeshIdentityManager, IdentityWallet, MeshPeerManager, TrustGraph, MeshACL } = await import('@johnhenry/browsermesh-core')
    const { PeerRegistry } = await import('@johnhenry/browsermesh-apps')
    const wallet = new IdentityWallet({ identityManager: new MeshIdentityManager({}) })
    const { podId } = await wallet.createIdentity('page')
    const registry = new PeerRegistry({ localPodId: podId, peerManager: new MeshPeerManager({}), trustGraph: new TrustGraph(), acl: new MeshACL({ owner: podId }) })
    this.node = {
      podId, wallet, registry,
      onIncomingData(cb) {
        const { listeners, remote } = window.bm.rtc
        const listener = (data) => cb(remote, data)
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      async sendTo(_to, data, opts) { window.bm.rtc.conn.send(data, opts) },
    }
    return podId
  },
  /** Join a bucket of the other peer (`founder`), or make one and grant the other peer access. */
  async open({ bucket, founder, replica }) {
    const { CloudStorage } = await import('@johnhenry/browsermesh-apps')
    const { remote } = window.bm.rtc
    this.node.registry.addPeer(remote)
    this.node.registry.connect(remote)
    const store = new CloudStorage({ bucket, founder, node: this.node, dbName: crypto.randomUUID(), manifestWaitMs: 10_000 })
    this.stores.set(bucket, store)
    if (founder) return
    await store.becomeAdmin()
    await store.grant(remote, ['read', 'list', 'write'])
    if (replica) await store.designateReplica(remote)
  },
  async put(bucket, size) {
    const { durability, reason } = await this.stores.get(bucket).put('k', pattern(size))
    return { durability, reason }
  },
  async same(bucket, size) {
    const got = await this.stores.get(bucket).get('k')
    const want = pattern(size)
    return got.length === want.length && got.every((b, i) => b === want[i])
  },
  async close() { for (const s of this.stores.values()) await s.close() },
}

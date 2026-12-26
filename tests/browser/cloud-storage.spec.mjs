import 'fake-indexeddb/auto'
import { test, expect, exposeHostCandidates } from './fixtures.mjs'
import { connectNodePeer } from './node-peer.mjs'
import { CloudStorage, PeerRegistry } from '@johnhenry/browsermesh-apps'
import { IdentityWallet, MeshACL, MeshIdentityManager, MeshPeerManager, TrustGraph } from '@johnhenry/browsermesh-core'

// CloudStorage between a page and a peer in Node, over a real data channel: objects of more than one chunk, both ways, pushed
// to a replica and fetched. A message over 262,144 bytes does not get through (#561).

const H = '/harness/optional-peers.mjs'
const SIZE = 1_000_000
const data = Uint8Array.from({ length: SIZE }, (_, i) => (i * 31) % 251)

/** `cloudPeer[method](...args)` in the page. */
const inPage = (page, method, ...args) => page.evaluate(async ([h, m, a]) => {
  await import('@johnhenry/browsermesh-apps/peers/netway')
  return (await import(h)).cloudPeer[m](...a)
}, [H, method, args])

test('CloudStorage: 1 MB goes from a page to a Node peer and back, pushed and fetched', async ({ servers, open }) => {
  const wallet = new IdentityWallet({ identityManager: new MeshIdentityManager({}) })
  const { podId: local } = await wallet.createIdentity('node')
  const registry = new PeerRegistry({ localPodId: local, peerManager: new MeshPeerManager({}), trustGraph: new TrustGraph(), acl: new MeshACL({ owner: local }) })

  const page = await open(servers.a, { isolated: true })
  await exposeHostCandidates(page)
  const remote = await inPage(page, 'identity')
  await page.evaluate((i) => window.bm.rtcRegister(i), { local: remote, remote: local })
  const { conn, ws, listeners } = await connectNodePeer({ port: servers.a.port, page, local, remote })
  registry.addPeer(remote)
  registry.connect(remote)
  const node = {
    podId: local, wallet, registry,
    onIncomingData(cb) { const l = (d) => cb(remote, d); listeners.add(l); return () => listeners.delete(l) },
    async sendTo(_to, d, opts) { conn.send(d, opts) },
  }
  const stores = []
  const here = (bucket, founder) => {
    const s = new CloudStorage({ bucket, founder, node, dbName: `node-${bucket}`, manifestWaitMs: 10_000 })
    stores.push(s)
    return s
  }

  try {
    for (const replica of [true, false]) {
      const durability = replica ? 'replicated' : 'local-only'

      const down = here(`down-${replica}`)
      await inPage(page, 'open', { bucket: down.bucket, founder: local })
      await down.becomeAdmin()
      await down.grant(remote, ['read', 'list', 'write'])
      if (replica) await down.designateReplica(remote)
      const res = await down.put('k', data)
      expect(res.durability, res.reason).toBe(durability)
      expect(await inPage(page, 'same', down.bucket, SIZE)).toBe(true)

      const up = here(`up-${replica}`, remote)
      await inPage(page, 'open', { bucket: up.bucket, replica })
      const sent = await inPage(page, 'put', up.bucket, SIZE)
      expect(sent.durability, sent.reason).toBe(durability)
      expect(Buffer.from(await up.get('k')).equals(Buffer.from(data))).toBe(true)
    }
  } finally {
    await inPage(page, 'close')
    for (const s of stores) await s.close()
    conn.close()
    ws.close()
  }
})

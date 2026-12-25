import { test, expect } from './fixtures.mjs'

// #550: six modules of browsermesh-apps found an optional peer with Node's require() only, so they imported in a page and
// threw when used. Here each is used, not just imported, from plain ES modules under the strict policy.

const RESULTS = {
  'cloud-storage-backend.mjs': 'from alice',
  'mesh-relay-backend.mjs': 'you said hi',
  'mesh-dht.mjs': 'found by dht',
  'mesh-swarm.mjs': 'alive',
  'mesh-websocket.mjs': 'echo hi',
  'serverless-fetch.mjs': 'site /index.html',
}
const PEER = {
  'cloud-storage-backend.mjs': 'netway',
  'mesh-relay-backend.mjs': 'netway',
  'mesh-dht.mjs': 'discovery',
  'mesh-swarm.mjs': 'discovery',
  'serverless-fetch.mjs': 'discovery',
}
const H = '/harness/optional-peers.mjs'

test('every use in the harness is expected here', async ({ servers, open }) => {
  const page = await open(servers.a)
  expect((await page.evaluate(async (h) => Object.keys((await import(h)).uses), H)).sort()).toEqual(Object.keys(RESULTS).sort())
})

for (const [file, result] of Object.entries(RESULTS)) {
  test(`${file} works in a page`, async ({ servers, open }) => {
    const page = await open(servers.a, { isolated: true })
    const got = await page.evaluate(async ([h, name, peer]) => {
      if (peer) await import(`@johnhenry/browsermesh-apps/peers/${peer}`)
      return (await import(h)).uses[name]()
    }, [H, file, PEER[file]])
    expect(got).toBe(result)
  })
}

test('without the import, the error says which one to add', async ({ servers, open }) => {
  const page = await open(servers.a, { isolated: true })
  const errors = await page.evaluate(async (h) => (await import(h)).errorsWithoutPeers(), H)
  expect(Object.keys(errors).sort()).toEqual(Object.keys(PEER).sort())
  for (const [file, peer] of Object.entries(PEER)) expect(errors[file]).toContain(`import '@johnhenry/browsermesh-apps/peers/${peer}'`)
})

test('createMeshNode() with the DHT and the swarm needs no extra import', async ({ servers, open }) => {
  const page = await open(servers.a, { isolated: true })
  const got = await page.evaluate(async () => {
    const { createMeshNode } = await import('@johnhenry/browsermesh-apps')
    const node = await createMeshNode({
      label: 'page', iceServers: [], signalingTransport: { send() {}, onMessage() {} }, enableDht: true, enableSwarm: true,
    })
    const swarm = typeof node.swarm?.api.getLeader
    await node.shutdown()
    return swarm
  })
  expect(got).toBe('function')
})

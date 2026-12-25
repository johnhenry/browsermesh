import { test, expect, exposeHostCandidates } from './fixtures.mjs'
import { connectNodePeer } from './node-peer.mjs'

// The handshake helper of the specs whose other end is in Node: a first try that stalls is recorded and tried once more (#528).

const PAGE = 'pod-page'
const NODE = 'pod-node'

/** A signalling server that swallows frames until `until(count)` says it has had enough. */
async function swallow(servers, until) {
  const ws = new WebSocket(`ws://127.0.0.1:${servers.a.port}/signaling`)
  let count = 0
  ws.addEventListener('message', (event) => {
    if (JSON.parse(event.data).type === 'signal' && until(++count)) servers.a.hub.intercept = null
  })
  await new Promise((resolve) => ws.addEventListener('open', () => { ws.send(JSON.stringify({ type: 'register', podId: 'swallower' })); resolve() }))
  await new Promise((resolve) => ws.addEventListener('message', resolve, { once: true }))
  servers.a.hub.intercept = 'swallower'
  return () => { servers.a.hub.intercept = null; ws.close() }
}

async function openPage(servers, open) {
  const page = await open(servers.a, { isolated: true })
  await exposeHostCandidates(page)
  await page.evaluate((i) => window.bm.rtcRegister(i), { local: PAGE, remote: NODE })
  return page
}

test('a handshake that stalls once is recorded and tried again', async ({ servers, open }, info) => {
  const page = await openPage(servers, open)
  const stop = await swallow(servers, (count) => count === 1) // the first offer never arrives
  try {
    const { conn, ws } = await connectNodePeer({ port: servers.a.port, page, local: NODE, remote: PAGE, waitMs: 5000 })
    expect(conn.isOpen).toBe(true)
    expect(info.annotations.map((a) => a.type)).toEqual(['handshake retried'])
    const record = JSON.parse(info.attachments.find((a) => a.name === 'handshake-1.json').body)
    expect(record.node.pc.signaling).toBe('have-local-offer')
    expect(record.node.log).toContain('sent offer')
    expect(record.page.connections).toEqual([])
    conn.close()
    ws.close()
  } finally { stop() }
})

test('a handshake that stalls twice fails with what both ends said', async ({ servers, open }) => {
  const page = await openPage(servers, open)
  const stop = await swallow(servers, () => false)
  try {
    await expect(connectNodePeer({ port: servers.a.port, page, local: NODE, remote: PAGE, waitMs: 500 })).rejects.toThrow(/did not open \(2 attempts of 500 ms\)[^]*have-local-offer/)
  } finally { stop() }
})

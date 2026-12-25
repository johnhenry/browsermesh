import { readFile } from 'node:fs/promises'
import { test, expect, exposeHostCandidates } from './fixtures.mjs'
import { connectNodePeer } from './node-peer.mjs'

// The handshake helper of the specs whose other end is in Node: a try that stalls is recorded, and in Firefox made once more
// (#528). A signalling step that throws is an error and is not tried again.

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

async function openPage(servers, open, opts = {}) {
  const page = await open(servers.a, { isolated: true, ...opts })
  await exposeHostCandidates(page)
  await page.evaluate((i) => window.bm.rtcRegister(i), { local: PAGE, remote: NODE })
  return page
}

test('a handshake that stalls once is recorded and tried again', async ({ servers, open }, info) => {
  const page = await openPage(servers, open)
  const stop = await swallow(servers, (count) => count === 1) // the first offer never arrives
  try {
    const { conn, ws } = await connectNodePeer({ port: servers.a.port, page, local: NODE, remote: PAGE, attempts: 2, waitMs: 5000 })
    expect(conn.isOpen).toBe(true)
    expect(info.annotations.map((a) => a.type)).toEqual(['handshake retried'])
    const record = JSON.parse(await readFile(info.attachments.find((a) => a.name === 'handshake-1.json').path, 'utf8'))
    expect(record.node.pc.signaling).toBe('have-local-offer')
    expect(record.node.log).toContain('sent offer')
    expect(record.page.connections).toEqual([])
    conn.close()
    ws.close()
  } finally { stop() }
})

test('a handshake that keeps stalling fails with what both ends said, after a second try only in Firefox', async ({ servers, open, browserName }) => {
  const page = await openPage(servers, open)
  const stop = await swallow(servers, () => false)
  try {
    await expect(connectNodePeer({ port: servers.a.port, page, local: NODE, remote: PAGE, waitMs: 500 }))
      .rejects.toThrow(browserName === 'firefox' ? /did not open \(2 of 2 attempts[^]*have-local-offer/ : /did not open \(1 of 1 attempts[^]*have-local-offer/)
  } finally { stop() }
})

for (const method of ['handleAnswer', 'addIceCandidate']) {
  test(`${method} throwing once in the test process fails the handshake at once`, async ({ servers, open }, info) => {
    const page = await openPage(servers, open)
    const { WebRTCPeerConnection } = await import('@johnhenry/browsermesh-transport')
    const real = WebRTCPeerConnection.prototype[method]
    WebRTCPeerConnection.prototype[method] = async function () {
      WebRTCPeerConnection.prototype[method] = real
      throw new Error('product bug')
    }
    try {
      await expect(connectNodePeer({ port: servers.a.port, page, local: NODE, remote: PAGE, attempts: 2 }))
        .rejects.toThrow(new RegExp(`the handshake failed: ${method} threw in the test process: product bug`))
    } finally { WebRTCPeerConnection.prototype[method] = real }
    expect(info.annotations).toEqual([])
    expect(info.attachments.map((a) => a.name)).toEqual(['handshake-1.json'])
  })
}

for (const method of ['handleOffer', 'addIceCandidate']) {
  test(`${method} throwing once in the page fails the handshake at once`, async ({ servers, open }, info) => {
    const page = await openPage(servers, open, { probe: true }) // not watched: the error is the point
    await page.evaluate(async (name) => {
      const { WebRTCPeerConnection } = await import('@johnhenry/browsermesh-transport')
      const real = WebRTCPeerConnection.prototype[name]
      WebRTCPeerConnection.prototype[name] = async () => {
        WebRTCPeerConnection.prototype[name] = real
        throw new Error('product bug')
      }
    }, method)
    await expect(connectNodePeer({ port: servers.a.port, page, local: NODE, remote: PAGE, attempts: 2 }))
      .rejects.toThrow(/the handshake failed: the page refused a signalling step: .*product bug/)
    expect(info.annotations).toEqual([])
  })
}

test('a stall in which a candidate was refused is not tried again', async ({ servers, open }, info) => {
  const page = await openPage(servers, open)
  const { WebRTCPeerConnection: { prototype } } = await import('@johnhenry/browsermesh-transport')
  const { handleAnswer, addIceCandidate } = prototype
  prototype.handleAnswer = async () => {} // never applied, so the channel cannot open
  prototype.addIceCandidate = async () => false // how the package reports a candidate it cannot use
  try {
    await expect(connectNodePeer({ port: servers.a.port, page, local: NODE, remote: PAGE, attempts: 2, waitMs: 1500 }))
      .rejects.toThrow(/the handshake failed: a candidate of the page was refused/)
  } finally { Object.assign(prototype, { handleAnswer, addIceCandidate }) }
  expect(info.annotations).toEqual([])
})

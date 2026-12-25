import { test } from './fixtures.mjs'

/**
 * A real WebRTC peer in the test process (node-datachannel) for a page that called `bm.rtcRegister`, signalled through the
 * local /signaling. Used by the specs whose other end runs in Node.
 *
 * A handshake with Firefox once stalled in CI after signalling had finished, and nothing recorded where (#528). So a data
 * channel that does not open within `waitMs` is given one more try, on new connections at both ends, and what both ends said
 * about the first is kept: an annotation on the test and a `handshake-N.json` attachment. If the second does not open either,
 * the test fails with that record in the message.
 */
export async function connectNodePeer({ port, page, local, remote, attempts = 2, waitMs = 30_000 }) {
  const ndc = await import('node-datachannel/polyfill')
  // Every connection the package makes in this process, so that its states can be read when the handshake stalls.
  const made = []
  class RTCPeerConnection extends ndc.RTCPeerConnection {
    constructor(...args) { super(...args); made.push(this) }
  }
  Object.assign(globalThis, { RTCPeerConnection, RTCIceCandidate: ndc.RTCIceCandidate, RTCSessionDescription: ndc.RTCSessionDescription })
  const { WebRTCPeerConnection } = await import('@johnhenry/browsermesh-transport')
  await page.evaluate(() => window.bm.rtcWatch())

  const listeners = new Set()
  let conn = null
  let log = []
  const ws = new WebSocket(`ws://127.0.0.1:${port}/signaling`)
  const signal = (envelope) => {
    log.push(`sent ${envelope.kind}${envelope.candidate ? ` ${envelope.candidate.candidate}` : ''}`)
    ws.send(JSON.stringify({ type: 'signal', target: remote, envelope }))
  }
  let chain = Promise.resolve()
  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(event.data)
    if (msg.type !== 'signal') return
    const to = conn
    chain = chain.then(async () => {
      const { kind, description, candidate } = msg.envelope
      if (to !== conn) return // for a connection that was given up
      log.push(`got ${kind}${candidate ? ` ${candidate.candidate}` : ''}`)
      if (kind === 'answer') await conn.handleAnswer(description)
      else if (kind === 'ice') await conn.addIceCandidate(candidate)
    }).catch((e) => { log.push(`failed: ${e.message}`) })
  })
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', () => ws.send(JSON.stringify({ type: 'register', podId: local })))
    ws.addEventListener('error', () => reject(new Error('signalling socket failed')))
    ws.addEventListener('message', (event) => { if (JSON.parse(event.data).type === 'registered') resolve() })
  })

  const states = (pc) => pc && { connection: pc.connectionState, ice: pc.iceConnectionState, gathering: pc.iceGatheringState, signaling: pc.signalingState }
  for (let attempt = 1; ; attempt += 1) {
    log = []
    const started = Date.now()
    conn = new WebRTCPeerConnection({ localPodId: local, remotePodId: remote, iceServers: [] })
    conn.onIceCandidate((candidate) => signal({ kind: 'ice', candidate }))
    conn.onMessage((data) => { for (const l of listeners) l(data) })
    conn.onStateChange((state) => log.push(`state ${state}`))
    signal({ kind: 'offer', description: await conn.createOffer() })
    while (!conn.isOpen && Date.now() - started < waitMs) await new Promise((r) => setTimeout(r, 15))
    if (conn.isOpen) return { conn, ws, listeners }

    const record = JSON.stringify({ attempt, waitMs, node: { state: conn.state, pc: states(made.at(-1)), log }, page: await page.evaluate(() => window.bm.rtcReport()) }, null, 1)
    conn.close()
    await test.info().attach(`handshake-${attempt}.json`, { body: record, contentType: 'application/json' })
    if (attempt >= attempts) {
      ws.close()
      throw new Error(`the data channel did not open (${attempts} attempts of ${waitMs} ms); the last one:\n${record}`)
    }
    test.info().setTimeout(test.info().timeout + waitMs + 5000) // a retry has its own time, not the test's
    test.info().annotations.push({ type: 'handshake retried', description: `the data channel did not open in ${waitMs} ms, see handshake-${attempt}.json (#528)` })
    console.warn(`handshake retried (#528): ${record}`)
  }
}

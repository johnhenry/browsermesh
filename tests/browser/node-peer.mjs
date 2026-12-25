import { writeFile } from 'node:fs/promises'
import { test } from './fixtures.mjs'

/**
 * A real WebRTC peer in the test process (node-datachannel) for a page that called `bm.rtcRegister`, signalled through the
 * local /signaling. Used by the specs whose other end runs in Node.
 *
 * A handshake with Firefox once stalled in CI after signalling had finished, and nothing recorded where (#528). So in Firefox
 * a data channel that silently does not open within `waitMs` is given one more try, on new connections at both ends, and what
 * both ends said about the first is kept: an annotation on the test and a `handshake-N.json` attachment.
 *
 * Everything else fails the test, with that record in the message: a stall in another browser, a second stall, and, at once
 * and in every browser, a signalling step that throws or that the page refuses. Those are errors, not stalls. A stall in
 * which either end could not use a candidate is not silent and is not tried again.
 */
export async function connectNodePeer({ port, page, local, remote, attempts = isFirefox(page) ? 2 : 1, waitMs = 30_000 }) {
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
  let broken = null // the first signalling step that threw
  let refused = false // a candidate that could not be used
  let settled = false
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
    const { kind, description, candidate } = msg.envelope
    chain = chain.then(async () => {
      if (!to || to !== conn) return // for a connection that was given up
      log.push(`got ${kind}${candidate ? ` ${candidate.candidate}` : ''}`)
      if (kind === 'answer') await conn.handleAnswer(description)
      else if (kind === 'ice' && !(await conn.addIceCandidate(candidate))) {
        // The package goes on without a candidate it cannot use. If the channel does not open either, that is no silent stall.
        refused = true
        log.push('refused that candidate')
      }
    }).catch((e) => {
      if (settled) throw e // nobody waits any more: unhandled, so the test fails
      log.push(`failed: ${e.message}`)
      broken ??= `${kind === 'ice' ? 'addIceCandidate' : 'handleAnswer'} threw in the test process: ${e.message}`
    })
  })
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', () => ws.send(JSON.stringify({ type: 'register', podId: local })))
    ws.addEventListener('error', () => reject(new Error('signalling socket failed')))
    ws.addEventListener('message', (event) => { if (JSON.parse(event.data).type === 'registered') resolve() })
  })

  const pageErrors = async () => {
    const errors = await page.evaluate(() => window.bm.rtcErrors())
    if (errors.length) broken ??= `the page refused a signalling step: ${errors.join('; ')}`
  }
  const states = (pc) => pc && { connection: pc.connectionState, ice: pc.iceConnectionState, gathering: pc.iceGatheringState, signaling: pc.signalingState }
  for (let attempt = 1; ; attempt += 1) {
    log = []
    const started = Date.now()
    conn = new WebRTCPeerConnection({ localPodId: local, remotePodId: remote, iceServers: [] })
    conn.onIceCandidate((candidate) => signal({ kind: 'ice', candidate }))
    conn.onMessage((data) => { for (const l of listeners) l(data) })
    conn.onStateChange((state) => log.push(`state ${state}`))
    signal({ kind: 'offer', description: await conn.createOffer() })
    for (let i = 1; !broken && !conn.isOpen && Date.now() - started < waitMs; i += 1) {
      await new Promise((r) => setTimeout(r, 15))
      if (i % 20 === 0) await pageErrors()
    }
    if (!broken) await pageErrors()
    if (!conn.isOpen) {
      if (refused) broken ??= 'a candidate of the page was refused in the test process'
      if (await page.evaluate(() => window.bm.rtc.candidatesRefused)) broken ??= 'the page refused a candidate'
    }
    if (!broken && conn.isOpen) {
      settled = true
      return { conn, ws, listeners }
    }

    const record = JSON.stringify({ attempt, waitMs, node: { state: conn.state, pc: states(made.at(-1)), log }, page: await page.evaluate(() => window.bm.rtcReport()) }, null, 1)
    conn.close()
    // A file in the test's output directory: CI uploads it also when the retry passes.
    const file = test.info().outputPath(`handshake-${attempt}.json`)
    await writeFile(file, record)
    await test.info().attach(`handshake-${attempt}.json`, { path: file, contentType: 'application/json' })
    if (broken || attempt >= attempts) {
      conn = null
      ws.close()
      throw new Error(broken
        ? `the handshake failed: ${broken}\n${record}`
        : `the data channel did not open (${attempt} of ${attempts} attempts, ${waitMs} ms each); the last one:\n${record}`)
    }
    test.info().setTimeout(test.info().timeout + waitMs + 5000) // a retry has its own time, not the test's
    test.info().annotations.push({ type: 'handshake retried', description: `the data channel did not open in ${waitMs} ms, see handshake-${attempt}.json (#528)` })
    console.warn(`handshake retried (#528): ${record}`)
  }
}

const isFirefox = (page) => page.context().browser().browserType().name() === 'firefox'

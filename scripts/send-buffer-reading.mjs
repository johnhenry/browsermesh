/**
 * send-buffer-reading.mjs -- what the `sendBuffer` option costs and gains between two real peers (#491).
 *
 * One round, with the option off and with it on (which goes first alternates): a burst of bulk frames, and right behind it one
 * small frame on the control channel. Two numbers come out of it:
 *
 *   bulk      ms until every frame of the burst has arrived (what the option may cost)
 *   control   ms from sending the small frame until it has arrived (what the option is for: the burst waits here, not in front of it)
 *
 *   node scripts/send-buffer-reading.mjs                        20 rounds, 512 frames of 16 KiB, marks 256 KiB / 64 KiB
 *   node scripts/send-buffer-reading.mjs --rounds 50 --frames 1024 --high 262144 --low 65536
 *
 * Both peers are in this process, on loopback, so this compares off with on and says nothing about a real network. Run it on a
 * machine that is otherwise idle and give the load average it prints with the numbers. Needs the optional `node-datachannel`.
 */
import { loadavg, cpus } from 'node:os'
import { fileURLToPath } from 'node:url'

export const DEFAULTS = Object.freeze({ rounds: 20, frames: 512, bytes: 16 * 1024, high: 256 * 1024, low: 64 * 1024 })

/** @param {string[]} argv @returns {{ rounds: number, frames: number, bytes: number, high: number, low: number }} */
export function parseArgs(argv) {
  const opts = { ...DEFAULTS }
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i].replace(/^--/, '')
    if (!argv[i].startsWith('--') || !(name in DEFAULTS)) throw new Error(`unknown option ${argv[i]}`)
    const n = Number(argv[i + 1])
    if (!Number.isSafeInteger(n) || n < 1) throw new Error(`${argv[i]} needs a positive integer, got ${argv[i + 1]}`)
    opts[name] = n
  }
  if (opts.low > opts.high) throw new Error('--low is above --high')
  if (opts.bytes < 16) throw new Error('--bytes needs at least 16')
  return opts
}

/** Median, lowest and highest, in whole tenths of a millisecond. */
export function summary(values) {
  const s = [...values].sort((a, b) => a - b)
  const mid = s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2
  return [mid, s[0], s.at(-1)].map((n) => n.toFixed(1))
}

/** The table for `{ off: [{ bulk, control, held }], on: [...] }`. */
export function table(results) {
  const rows = ['| sendBuffer | bulk ms, median (min to max) | control ms, median (min to max) | peak held frames |', '| --- | --- | --- | --- |']
  for (const [name, runs] of Object.entries(results)) {
    const cell = (key) => { const [m, lo, hi] = summary(runs.map((r) => r[key])); return `${m} (${lo} to ${hi})` }
    rows.push(`| ${name} | ${cell('bulk')} | ${cell('control')} | ${Math.max(...runs.map((r) => r.held))} |`)
  }
  return rows.join('\n')
}

async function until(fn, what, ms = 30_000) {
  const end = performance.now() + ms
  while (!fn()) {
    if (performance.now() > end) throw new Error(`gave up waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 2))
  }
}

async function measure(WebRTCPeerConnection, { frames, bytes }, sendBuffer) {
  const alice = new WebRTCPeerConnection({ localPodId: 'alice', remotePodId: 'bob', iceServers: [], ...(sendBuffer ? { sendBuffer } : {}) })
  const bob = new WebRTCPeerConnection({ localPodId: 'bob', remotePodId: 'alice', iceServers: [] })
  try {
    alice.onIceCandidate((c) => bob.addIceCandidate(c))
    bob.onIceCandidate((c) => alice.addIceCandidate(c))
    await alice.handleAnswer(await bob.handleOffer(await alice.createOffer()))
    await until(() => alice.isOpen && bob.isOpen && alice.isBulkOpen && bob.isBulkOpen, 'the data channels to open')
    let got = 0
    let bulk = 0
    let control = 0
    let started = 0
    let behind = 0
    bob.onMessage((m) => {
      if (m === 'control') control = performance.now() - behind
      else if (++got === frames) bulk = performance.now() - started
    })
    const frame = 'x'.repeat(bytes)
    let held = 0
    started = performance.now()
    for (let i = 0; i < frames; i++) { alice.send(frame, { channel: 'bulk' }); held = Math.max(held, alice.queuedSends.frames) }
    behind = performance.now()
    alice.send('control')
    await until(() => bulk && control, 'the burst to arrive')
    return { bulk, control, held }
  } finally { alice.close(); bob.close() }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const ndc = await import('node-datachannel/polyfill')
  Object.assign(globalThis, { RTCPeerConnection: ndc.RTCPeerConnection, RTCIceCandidate: ndc.RTCIceCandidate, RTCSessionDescription: ndc.RTCSessionDescription })
  const { WebRTCPeerConnection } = await import('@johnhenry/browsermesh-transport')
  const marks = { highWaterMark: opts.high, lowWaterMark: opts.low }
  const load = () => loadavg().map((n) => n.toFixed(2)).join(' ')
  console.log(`${opts.rounds} rounds, ${opts.frames} frames of ${opts.bytes} bytes, marks ${opts.high} / ${opts.low}; ${process.platform} ${cpus().length} cores, node ${process.version}; load before ${load()}`)
  const results = { off: [], on: [] }
  for (let round = 0; round < opts.rounds; round++) {
    for (const name of round % 2 ? ['on', 'off'] : ['off', 'on']) results[name].push(await measure(WebRTCPeerConnection, opts, name === 'on' ? marks : null))
  }
  console.log(`load after ${load()}\n\n${table(results)}`)
  ;(await import('node-datachannel')).cleanup()
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main()

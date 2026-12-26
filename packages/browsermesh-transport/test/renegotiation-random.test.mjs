// Run with: node --import ./test/_setup-globals.mjs --test test/renegotiation-random.test.mjs
//
// Two WebRTCPeerConnections restart at random moments over signalling that is slow, loses, repeats and reorders messages, or leaves
// fields out. The seeds are fixed and the clock is not real. Afterwards the signalling is good again, and each side must be able to
// restart: whatever has happened, no side may refuse the other one for good.
import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { WebRTCPeerConnection } from '../src/webrtc.mjs'

const real = { setTimeout, clearTimeout, RTCPeerConnection: globalThis.RTCPeerConnection, now: performance.now }
const clock = { now: 0, count: 0, timers: new Map() }

/** Everything that waits for a promise has gone on. */
const settle = async () => { for (let i = 0; i < 4; i += 1) await new Promise((resolve) => { setImmediate(resolve) }) }

/** Let the time pass, up to `until`. */
async function pass(until) {
  while (true) {
    await settle()
    let next
    for (const timer of clock.timers.values()) if (timer.at <= until && !(timer.at >= next?.at)) next = timer // in the order they were set
    if (!next) break
    clock.timers.delete(next.id)
    clock.now = Math.max(clock.now, next.at)
    next.run()
  }
  clock.now = Math.max(clock.now, until)
  await settle()
}

function randomFrom(seed) {
  let x = seed
  return () => (x = (x * 1103515245 + 12345) % 2147483648) / 2147483648
}

const generationOf = ({ sdp }) => /ufrag:(\S+)/.exec(sdp)[1]

/** The states and ICE generations of a browser's connection, and nothing else. */
class PC {
  static made = []
  connectionState = 'connected'
  signalingState = 'stable'
  current = {}
  #pending = null
  #version = 0
  constructor() { this.id = PC.made.push(this) }
  createDataChannel(label) { return { label, readyState: 'open', close() {}, send() {} } }
  #describe(type, isNew) {
    this.#version += 1
    const generation = isNew ? `${type}${this.id}x${this.#version}` : generationOf(this.current.local)
    return { type, sdp: `v=0\r\no=- ${this.id} ${this.#version} IN IP4 0\r\na=ice-ufrag:${generation}\r\na=fingerprint:sha-256 AA:${this.id}\r\n` }
  }
  #needs(...states) { if (!states.includes(this.signalingState)) throw new Error(`InvalidState: ${this.signalingState}`) }
  async createOffer({ iceRestart } = {}) { return this.#describe('offer', iceRestart || !this.current.local) }
  async createAnswer() {
    this.#needs('have-remote-offer')
    const { local, remote } = this.current
    return this.#describe('answer', !local || generationOf(remote) !== generationOf(this.#pending.remote))
  }
  async setLocalDescription(local) {
    if (local.type === 'offer') {
      this.#needs('stable', 'have-local-offer')
      this.#pending = { local }
      this.signalingState = 'have-local-offer'
    } else {
      this.#needs('have-remote-offer')
      this.#settle({ ...this.#pending, local })
    }
  }
  async setRemoteDescription(remote) {
    if (remote.type === 'offer') { // rolls an own offer back
      this.#pending = { remote }
      this.signalingState = 'have-remote-offer'
    } else {
      this.#needs('have-local-offer')
      this.#settle({ ...this.#pending, remote })
    }
  }
  #settle(current) { Object.assign(this, { current, signalingState: 'stable' }); this.#pending = null }
  get localDescription() { return this.#pending?.local ?? this.current.local }
  get remoteDescription() { return this.#pending?.remote ?? this.current.remote }
  async addIceCandidate() {}
  close() {}
}

/** @returns {Promise<{agree: boolean, recovers: boolean, each: boolean}>} Whether the two agree at the end; whether a restart then helps, and one from each side. */
async function run(seed, { inOrder = false, loss = 0, copies = 0, replays = 0, delay, time, every, without = [] }) {
  const random = randomFrom(seed)
  Object.assign(clock, { now: 0, count: 0 })
  clock.timers.clear()
  PC.made = []
  const sides = ['a', 'b'].map((localPodId, i) => ({ conn: new WebRTCPeerConnection({ localPodId, remotePodId: 'ba'[i] }), last: 0 }))
  const [a, b] = sides
  await a.conn.handleAnswer(await b.conn.handleOffer(await a.conn.createOffer()))
  sides.forEach((side, i) => { side.pc = PC.made[i]; side.peer = sides[1 - i] })

  let good = false
  const send = (from, description) => {
    const message = Object.fromEntries(Object.entries(description).filter(([field]) => !without.includes(field)))
    const waits = []
    if (good) waits.push(random() * 50)
    else {
      if (random() >= loss) waits.push(random() * delay)
      if (random() < copies) waits.push(random() * delay)
      if (random() < replays) waits.push(10_000 + random() * 40_000)
    }
    waits.forEach((wait, i) => {
      let at = clock.now + wait
      if (inOrder && i === 0) at = from.last = Math.max(at, from.last + 1)
      setTimeout(() => receive(from.peer, message), at - clock.now)
    })
  }
  const receive = async (side, message) => {
    try {
      if (message.type === 'offer') send(side, await side.conn.handleOffer(message))
      else await side.conn.handleAnswer(message)
    } catch { /* refused: nothing to send back */ }
  }
  const restart = async (side) => {
    const offer = await side.conn.reconnect({ force: true })
    if (offer) send(side, offer)
  }
  for (const side of sides) side.conn.onResendOffer((offer) => send(side, offer))

  for (let at = random() * every; at < time; at += random() * every) {
    const side = sides[random() < 0.5 ? 0 : 1]
    setTimeout(restart, at, side)
    if (random() < 0.35) setTimeout(restart, at + random() * 300, side.peer)
  }
  await pass(time)
  good = true
  await pass(time + 60_000)

  const same = (x, y) => generationOf(x) === generationOf(y)
  const agree = () => sides.every(({ pc, peer }) => pc.signalingState === 'stable' && same(pc.current.local, peer.pc.current.remote))
  /** `side` restarts, and both have new credentials. */
  const helps = async (side) => {
    const { local } = side.pc.current
    await Promise.all([restart(side), pass(clock.now + 7000)])
    return agree() && !same(local, side.pc.current.local)
  }
  const result = { agree: agree(), recovers: false }
  for (let i = 0; i < 8 && !result.recovers; i += 1) result.recovers = await helps(sides[i % 2])
  result.each = await helps(a) && await helps(b)
  return result
}

const signalling = {
  'in order, up to 5 s': { inOrder: true, delay: 5000, time: 60_000, every: 9000 },
  'in order, with losses and copies': { inOrder: true, loss: 0.1, copies: 0.3, delay: 5000, time: 60_000, every: 9000 },
  'in any order, with losses and copies': { loss: 0.1, copies: 0.3, delay: 5000, time: 60_000, every: 9000 },
  'in any order, up to 10 s, with old messages again': { loss: 0.2, copies: 0.3, replays: 0.2, delay: 10_000, time: 120_000, every: 12_000 },
}
const newFields = ['answers', 'repeated', 'after', 'sent']
const fields = [[], ['answers'], ['after'], ['sent'], ['glare'], newFields, ['glare', ...newFields], ['renegotiation', 'glare', ...newFields]]

describe('ICE restarts at random moments', () => {
  before(() => {
    globalThis.RTCPeerConnection = PC
    performance.now = () => clock.now
    globalThis.setTimeout = (callback, ms = 0, ...args) => {
      const id = clock.count += 1
      clock.timers.set(id, { id, at: clock.now + Math.max(0, ms), run: () => callback(...args) })
      return { id, unref() {} }
    }
    globalThis.clearTimeout = (timer) => { clock.timers.delete(timer?.id) }
  })
  after(() => {
    Object.assign(globalThis, { setTimeout: real.setTimeout, clearTimeout: real.clearTimeout, RTCPeerConnection: real.RTCPeerConnection })
    performance.now = real.now
  })

  for (const [name, options] of Object.entries(signalling)) {
    it(`signalling ${name}: each side can restart afterwards`, async () => {
      const failed = []
      for (const without of fields) {
        for (let seed = 1; seed <= 6; seed += 1) {
          const result = await run(seed * 7919, { ...options, without })
          const agree = result.agree || !options.inOrder || without.length > 0
          if (!agree || !result.recovers || !result.each) failed.push({ seed, without: without.join(), ...result })
        }
      }
      assert.deepEqual(failed, [])
    })
  }
})

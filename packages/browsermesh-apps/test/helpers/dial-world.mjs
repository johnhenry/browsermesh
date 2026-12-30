// Two nodes that dial each other over a signalling server, on a clock that is not real.
//
// Real: the negotiator, the signalling channel, WebRTCMeshManager, WebRTCPeerConnection and the adapter. Modelled: the
// RTCPeerConnection below them (a pair connects when each has the other's description and one has a candidate), the signalling server
// (keeps the order, announces a pod that registers, drops what is for nobody), Ed25519 and SHA-256 (same shape, instant, but each call
// takes a turn of the clock as the real ones do), and the thread of each node: while it is busy, all that is for it waits, and then
// comes at once.
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { WebRTCMeshManager } from '@johnhenry/browsermesh-transport'
import { MeshSignalingChannel } from '../../src/signaling.mjs'
import { createWebRTCTransportFactory as current } from '../../src/webrtc-negotiator.mjs'
import { createWebRTCTransportFactory as released } from './webrtc-negotiator-0.36.0.mjs'

const factories = { new: current, old: released }
let STEP_MS = 4 // the longest that one step of the stack or of the crypto takes
const HOP_MS = 5 // one way between two connected peers
const ICE_GIVES_UP_MS = 30_000

const owner = new AsyncLocalStorage()
const real = {}
let clock
let random = () => 0.5

class Clock {
  now = 0
  #tasks = new Set()
  #seq = 0
  add(ms, run, node = owner.getStore()) {
    const task = { at: this.now + Math.max(0, Number(ms) || 0), seq: this.#seq++, run, node, unref() { return task }, ref() { return task }, hasRef: () => true }
    this.#tasks.add(task)
    return task
  }
  drop(task) { this.#tasks.delete(task) }
  /** Run what is due up to `until`, in order; what is for a node that is busy waits until it is not. */
  async pass(until) {
    await settle()
    for (;;) {
      let next = null
      let when = Infinity
      for (const task of this.#tasks) {
        if (task.node?.dead) { this.#tasks.delete(task); continue }
        const at = Math.max(task.at, task.node?.busyUntil ?? 0)
        if (at > until) continue
        if (at < when || (at === when && (task.at < next.at || (task.at === next.at && task.seq < next.seq)))) { next = task; when = at }
      }
      if (!next) break
      this.#tasks.delete(next)
      this.now = Math.max(this.now, when)
      owner.run(next.node, next.run)
      await settle()
    }
    this.now = Math.max(this.now, until)
  }
}
const settle = async () => { for (let i = 0; i < 3; i += 1) await new Promise((resolve) => { real.setImmediate(resolve) }) }
const step = (value) => new Promise((resolve) => { clock.add(random() * STEP_MS, () => resolve(value)) })

const sha = (alg, ...parts) => { const h = createHash(alg); for (const p of parts) h.update(p); return new Uint8Array(h.digest()) }
const subtle = {
  digest: (alg, bytes) => step(sha('sha256', new Uint8Array(bytes)).buffer),
  importKey: (format, raw) => step({ raw }),
  verify: (alg, key, sig, bytes) => step(Buffer.from(sha('sha512', key.raw, bytes)).equals(Buffer.from(sig))),
}

/** What a browser's RTCPeerConnection does as far as two peers can tell. */
class PC {
  connectionState = 'new'
  signalingState = 'stable'
  localDescription = null
  remoteDescription = null
  #channels = []
  #candidates = 0
  #early = []
  #version = 0
  taken = new Set() // the connections of the peer, in all its lives, that have begun to connect to it
  constructor() {
    this.node = owner.getStore()
    this.world = this.node.world
    this.id = this.world.pcs.push(this)
  }
  #fire(ms, run) { clock.add(ms, () => { if (this.connectionState !== 'closed') run() }, this.node) }
  createDataChannel(label) { return this.#channel(label) }
  #channel(label) {
    const pc = this
    const channel = {
      label, readyState: 'connecting', bufferedAmount: 0,
      send(data) {
        if (channel.readyState !== 'open') throw new Error('InvalidState: the channel is not open')
        const { partner } = pc
        clock.add(HOP_MS, () => partner.#arrive(label, data), partner.node)
      },
      close() { if (channel.readyState !== 'closed') { channel.readyState = 'closed'; pc.#tell(label) } },
    }
    this.#channels.push(channel)
    return channel
  }
  channel(label) { return this.#channels.find((c) => c.label === label) }
  /** A frame of the peer. The peer's end may have been open first: then it waits. */
  #arrive(label, data) {
    const channel = this.channel(label)
    if (this.connectionState === 'closed' || channel?.readyState === 'closed') return
    if (channel?.readyState === 'open') channel.onmessage?.({ data })
    else this.#early.push([label, data])
  }
  /** The peer hears that a channel was closed. */
  #tell(label) {
    const { partner } = this
    if (partner) clock.add(HOP_MS, () => { const c = partner.channel(label); if (c && c.readyState !== 'closed') { c.readyState = 'closed'; c.onclose?.() } }, partner.node)
  }
  #describe(type) {
    this.#version += 1
    const hex = this.id.toString(16).padStart(4, '0')
    return { type, sdp: `v=0\r\no=- ${1000 + this.id} ${this.#version} IN IP4 0.0.0.0\r\na=ice-ufrag:u${this.id}\r\na=fingerprint:sha-256 ${hex.slice(0, 2)}:${hex.slice(2)}\r\n` }
  }
  #alive() { if (this.connectionState === 'closed') throw new Error('InvalidState: closed') }
  async createOffer() { this.#alive(); return step(this.#describe('offer')) }
  async createAnswer() { this.#alive(); if (this.signalingState !== 'have-remote-offer') throw new Error(`InvalidState: ${this.signalingState}`); return step(this.#describe('answer')) }
  async setLocalDescription(description) {
    await step()
    this.#alive()
    this.localDescription = description
    this.signalingState = description.type === 'offer' ? 'have-local-offer' : 'stable'
    this.#fire(1, () => this.onicecandidate?.({ candidate: { candidate: `candidate of u${this.id}`, sdpMid: '0' } }))
    this.#pair()
  }
  async setRemoteDescription(description) {
    await step()
    this.#alive()
    if (description.type === 'answer' && this.signalingState !== 'have-local-offer') throw new Error(`InvalidState: ${this.signalingState}`)
    this.remoteDescription = description
    if (description.type === 'offer') {
      const offerer = this.world.pcs.find((pc) => description.sdp.includes(`a=ice-ufrag:u${pc.id}\r`))
      if (offerer) offerer.taken.add(this)
    }
    this.signalingState = description.type === 'offer' ? 'have-remote-offer' : 'stable'
    this.#fire(ICE_GIVES_UP_MS, () => { if (this.connectionState !== 'connected') this.#become('failed') })
    this.#pair()
  }
  async addIceCandidate(candidate) {
    if (!this.remoteDescription) throw new Error('InvalidState: no remote description')
    if (this.remoteDescription.sdp.includes(`a=ice-ufrag:${candidate?.candidate?.split(' ').at(-1)}\r`)) this.#candidates += 1
    this.#pair()
  }
  #become(state) { this.connectionState = state; this.onconnectionstatechange?.() }
  #matches(other) {
    const of = (d) => /ufrag:(\S+)/.exec(d?.sdp ?? '')?.[1]
    return other !== this && of(this.remoteDescription) === `u${other.id}` && of(other.remoteDescription) === `u${this.id}` && this.localDescription && other.localDescription
      && this.signalingState === 'stable' && other.signalingState === 'stable' && this.connectionState === 'new' && other.connectionState === 'new' && !this.node.dead && !other.node.dead
  }
  #pair() {
    for (const other of this.world.pcs) {
      if (!this.#matches(other) || !(this.#candidates || other.#candidates)) continue
      clock.add(this.world.pairMs, () => { if (this.#matches(other)) { this.#connect(other); other.#connect(this) } }, null)
    }
  }
  #connect(partner) {
    this.partner = partner
    if (this.taken.size > 1) this.world.shared += 1
    this.connectionState = 'connected'
    this.#fire(0, () => {
      this.onconnectionstatechange?.()
      this.#fire(this.world.openMs, () => {
        for (const { label } of partner.#channels) if (!this.channel(label)) { const channel = this.#channel(label); this.ondatachannel?.({ channel }) }
        for (const channel of this.#channels) if (channel.readyState === 'connecting') { channel.readyState = 'open'; channel.onopen?.() }
        for (const frame of this.#early.splice(0)) this.#arrive(...frame)
      })
    })
  }
  close() {
    if (this.connectionState === 'closed') return
    for (const channel of this.#channels) channel.close()
    this.connectionState = 'closed'
    this.partner?.lost()
  }
  /** The other end is gone, with or without a word. */
  lost() {
    this.#fire(7000, () => this.#become('disconnected'))
    this.#fire(28_000, () => this.#become('failed'))
  }
}

/** The signalling server: `ms` each way for each node, in order. */
class Server {
  #there = new Map()
  #last = new Map()
  constructor(world) { this.world = world }
  /** Something takes the way `lane`, `ms` long, and does not overtake what took it before. */
  #travel(lane, ms, run, node) {
    const at = Math.max(clock.now + ms, this.#last.get(lane) ?? 0)
    this.#last.set(lane, at)
    clock.add(at - clock.now, run, node)
  }
  #down(node, run, type) { this.#travel(`down ${node.id}`, node.latency + (this.world.delay?.(type, 'down', node) ?? 0), run, node) }
  register(node) {
    this.#travel(`up ${node.id}`, node.latency, () => {
      if (node.dead) return
      node.offline = false
      this.#there.set(node.podId, node)
      this.#say(node.podId, 'registered')
    }, null)
  }
  #say(podId, what) {
    if (this.world.silent) return
    for (const other of this.#there.values()) if (other.podId !== podId) this.#down(other, () => { for (const cb of [...other[what]]) cb(podId) }, what)
  }
  #left(node) {
    if (this.#there.get(node.podId) !== node) return
    this.#there.delete(node.podId)
    this.#say(node.podId, 'absent')
  }
  gone(node) { clock.add(1, () => this.#left(node), null) }
  send(node, message) {
    const text = JSON.stringify(message)
    node.log(`sends ${message.type} ${/ufrag:(\S+)/.exec(message.payload?.sdp ?? '')?.[1] || message.payload?.candidate || message.payload?.goesOn || ''}${message.type === 'webrtc-answer' && message.payload?.asks ? ' and asks' : ''}`)
    this.world.sent.push({ at: clock.now, from: node.name, type: message.type, sdp: message.payload?.sdp, asks: message.type === 'webrtc-answer' && message.payload?.asks > 0 })
    const candidate = message.type === 'webrtc-ice' && Boolean(message.payload?.candidate) // a reply (#706) is not gathered, so it is not late
    const ms = node.latency + (candidate ? this.world.candidatesLate : 0) + (this.world.delay?.(message.type, 'up', node) ?? 0)
    this.#travel(`up ${node.id}${candidate && this.world.candidatesLate ? ' candidates' : ''}`, ms, () => {
      const to = this.#there.get(message.to)
      if (!to && !this.world.silent) this.#down(node, () => { for (const cb of [...node.absent]) cb(message.to) }, 'absent')
      const copies = this.world.copies?.(message.type, node) ?? 1
      for (let i = 0; i < copies; i += 1) if (to) this.#down(to, () => {
        to.log(`gets ${message.type}`)
        if (message.type === 'webrtc-offer') {
          if (to.offeredAt === clock.now) this.world.together.push(to.version)
          to.offeredAt = clock.now
        }
        to.receive?.(JSON.parse(text))
      }, message.type)
    }, null)
  }
}

function podIdentity(name, wantLower, other) {
  for (let i = 0; ; i += 1) {
    const raw = sha('sha256', `${name} ${i}`)
    const podId = Buffer.from(sha('sha256', raw)).toString('base64url')
    if (other && (podId < other) !== wantLower) continue
    return { podId, rawPublicKey: () => step(raw), sign: (bytes) => step(sha('sha512', raw, bytes)) }
  }
}

/** One life of a page or process. */
class Node {
  registered = new Set()
  absent = new Set()
  busyUntil = 0
  offeredAt = -Infinity // when the last offer came
  offline = false // it has lost the server
  dead = false
  adapters = []
  got = []
  constructor(world, name, version, identity) {
    Object.assign(this, { world, name, version, identity, podId: identity.podId, latency: world.latency[name], id: world.lives.length })
    world.lives.push(this)
    world.server.register(this)
    owner.run(this, () => {
      this.manager = new WebRTCMeshManager({ localPodId: this.podId, iceServers: [{ urls: 'stun:none' }], identity, onLog: (m) => this.log(m) })
      const signaling = new MeshSignalingChannel({
        localPodId: this.podId,
        transport: {
          send: (m) => { if (this.dead || this.offline) return false; world.server.send(this, m); return true },
          onMessage: (cb) => { this.receive = cb },
          onPeerRegistered: (cb) => { this.registered.add(cb); return () => this.registered.delete(cb) },
          onPeerAbsent: (cb) => { this.absent.add(cb); return () => this.absent.delete(cb) },
        },
      })
      this.factory = factories[version]({
        localPodId: this.podId, meshManager: this.manager, signaling, onLog: (m, o) => this.log(m, o?.error),
        onIncomingConnection: (from, adapter) => this.adopt(adapter),
      })
    })
  }
  log(...what) { this.world.log.push(`${clock.now.toFixed(1).padStart(8)} ${this.name}${this.version === 'old' ? ' (old)' : ''} ${what.filter(Boolean).join(': ').replace(/[\w-]{43}/g, 'ID')}`) }
  adopt(adapter) {
    if (this.adapters.at(-1) === adapter) return
    const known = this.adapters.includes(adapter)
    this.adapters = [...this.adapters.filter((a) => a !== adapter), adapter]
    if (!known) adapter.onMessage((data) => this.got.push(data))
  }
  get connection() { return this.manager.getConnection(this.world.other(this).podId) }
  dial(auth) {
    const dial = { node: this, by: this.name, at: clock.now, ok: null }
    this.world.dials.push(dial)
    if (clock.now - this.offeredAt < 5 * STEP_MS) this.world.collided.push(this.version)
    owner.run(this, () => {
      this.factory(this.world.other(this).podId, auth).then((adapter) => { this.adopt(adapter); Object.assign(dial, { ok: true, ms: Math.round(clock.now - dial.at) }) },
        (error) => { Object.assign(dial, { ok: false, ms: Math.round(clock.now - dial.at), error: error.message.replace(/[\w-]{43}/g, 'ID')}) })
    })
  }
  die() {
    this.dead = true
    this.world.server.gone(this)
    for (const pc of this.world.pcs) if (pc.node === this) pc.partner?.lost()
  }
}

const names = ['lower', 'higher']

/**
 * Run one scenario.
 * @param {object} s
 * @param {Array<[number, string, string, any?]>} s.events - `[when, what, who, value]`: `dial`, `reload` (gone; back after `value` ms), `start`, `busy` (for `value` ms), `register` (lost the server; back after `value` ms)
 * @param {number} [s.pairMs] - From having all that is needed to connected
 * @param {number} [s.openMs] - From there to the channels being open
 * @param {boolean} [s.silent] - The server does not say who comes and goes
 * @param {number} [s.seed] - For how long each step of the stack takes
 * @param {number} [s.stepMs] - The longest that such a step takes
 * @param {{ lower: string, higher: string }} versions - `'new'` or `'old'`, for each node
 * @returns {Promise<object>} What came of it.
 */
export async function runScenario({ events, latency = 50, candidatesLate = 0, pairMs = 30, openMs = 20, seed = 1, stepMs = 4, silent = false, absent = [], delay, copies, until = 40_000 }, versions) {
  clock = new Clock()
  random = generator(seed)
  STEP_MS = stepMs
  const lower = podIdentity('one')
  const world = {
    silent, shared: 0, pcs: [], lives: [], dials: [], collided: [], together: [], log: [], sent: [], candidatesLate, pairMs, openMs, delay, copies,
    latency: typeof latency === 'number' ? { lower: latency, higher: latency } : latency,
    ids: { lower, higher: podIdentity('two', false, lower.podId) },
    now: {},
    other: (node) => world.ids[names.find((n) => n !== node.name)],
  }
  world.server = new Server(world)
  const start = (name) => { world.now[name] = new Node(world, name, versions[name], world.ids[name]) }
  for (const name of names) if (!absent.includes(name)) start(name)
  const t0 = 1000 + 3 * Math.max(...Object.values(world.latency)) // both are there, and each has heard of the other
  for (const [when, what, who, value] of [...events].sort((a, b) => a[0] - b[0])) {
    await clock.pass(t0 + when)
    const node = world.now[who]
    if (what === 'dial') node.dial(value)
    else if (what === 'start') start(who)
    else if (what === 'reload') { node.die(); clock.add(value, () => start(who), null) }
    else if (what === 'busy') node.busyUntil = clock.now + value
    else if (what === 'register') { node.offline = true; world.server.gone(node); clock.add(value, () => world.server.register(node), node) }
    else throw new Error(`unknown event ${what}`)
  }
  await clock.pass(t0 + until)
  const live = names.map((name) => world.now[name])
  for (const node of live) owner.run(node, () => { try { node.adapters.at(-1)?.send(`from ${node.name}`) } catch { /* it did not arrive, then */ } })
  await clock.pass(clock.now + 1000)
  const heard = live.map((node, i) => node.got.filter((m) => m === `from ${names[1 - i]}`).length)
  const result = {
    dials: world.dials.map(({ node, ...dial }) => ({ ...dial, live: !node.dead })),
    connected: heard[0] === 1 && heard[1] === 1,
    heard,
    known: live.map((node) => node.connection?.isOpen === true),
    // Connections of a live node that work and that its manager does not have.
    unknown: world.pcs.filter((pc) => pc.connectionState === 'connected' && !pc.node.dead && pc.partner.connectionState === 'connected' && !pc.partner.node.dead).length / 2 - (live.every((node) => node.connection?.isOpen) ? 1 : 0),
    // Connections made on an offer that two connections of the peer, in one life or in two, have taken: the real stack closes some of them (#570, #700).
    shared: world.shared,
    // The releases of the nodes that began a dial while they were answering an offer of the peer.
    collided: world.collided,
    // The releases of the nodes that got two offers at once: 0.36.0 cannot take that in the real stack, and mostly can in this model.
    together: world.together,
    offers: world.sent.filter((m) => m.type === 'webrtc-offer').length,
    // The different offers that a node makes, so a copy does not count.
    made: new Set(world.sent.filter((m) => m.type === 'webrtc-offer').map((m) => m.sdp)).size,
    asked: world.sent.filter((m) => m.asks).length,
    log: world.log,
  }
  for (const node of live) node.dead = true
  return result
}

/** Numbers from 0 to 1 that are the same in every run (mulberry32). */
function generator(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6D2B79F5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Put the clock and the model in place of the real ones; returns what undoes it. */
export async function install() {
  await import('@johnhenry/browsermesh-transport') // loaded once now: the adapter does not wait for the disk later
  Object.assign(real, { setImmediate: globalThis.setImmediate })
  const kept = ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'RTCPeerConnection', 'crypto'].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)])
  const now = { date: Date.now, performance: performance.now }
  const set = (k, value) => Object.defineProperty(globalThis, k, { value, configurable: true, writable: true })
  set('setTimeout', (run, ms, ...args) => clock.add(ms, () => run(...args)))
  set('clearTimeout', (task) => { if (task) clock.drop(task) })
  set('setInterval', (run, ms) => {
    const handle = { unref: () => handle, ref: () => handle, stop: false }
    const again = () => { handle.task = clock.add(ms, () => { again(); run() }) }
    again()
    return handle
  })
  set('clearInterval', (handle) => { if (handle?.task) clock.drop(handle.task) })
  set('RTCPeerConnection', PC)
  const { crypto } = globalThis
  set('crypto', { subtle, randomUUID: () => crypto.randomUUID(), getRandomValues: (a) => crypto.getRandomValues(a) })
  Date.now = () => clock?.now ?? now.date()
  performance.now = () => clock?.now ?? now.performance.call(performance)
  return () => {
    for (const [k, d] of kept) { if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k] }
    Date.now = now.date
    performance.now = now.performance
  }
}

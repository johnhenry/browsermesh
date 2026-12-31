/**
 * Two pods meet through a WebTorrent tracker, without a signalling server of
 * their own (#506, docs/design/tracker-rendezvous.md). `createMeshNode()` uses
 * this for its `rendezvous` option; without that option nothing here is loaded.
 *
 * Every member of a topic announces itself with a few open offers. The tracker
 * gives each of them to some other member, which answers if it wants to, and
 * the offering side learns from the answer who that is. Both name themselves
 * in what they send, and that is only a claim: the link is handed over once
 * each side has proven its pod id on the connection.
 *
 * What the tracker sees: the IP address of each member, the info hash (a hash
 * of the topic), and when members come and go. With `seal: false` also the
 * descriptions, with the addresses in them.
 */

import { MAX_BOX_CHARS, joinSwarm, newOfferId, seal, topicKeys, unseal } from './internal/tracker-client.mjs'
import { timerMs } from './internal/timer-ms.mjs'

/** The time an offer waits for an answer, and the time a connection has to open after that. */
const OFFER_MS = 50_000
const OPEN_MS = 30_000

/** How far the time in a box may be off. Older ones may be repeats by the tracker. */
const MAX_AGE_MS = 2 * 60 * 1000

/** Offers that are being answered at one time, and offers remembered so that a repeat is not answered. */
const MAX_ANSWERING = 8
const MAX_SEEN = 1000

/** The trackers are not joined again sooner than this, when a link is lost. */
const REJOIN_MS = 15_000

/** Candidates of one description that are used. */
const MAX_CANDIDATES = 64

const isPodId = (id) => typeof id === 'string' && id.length > 0 && id.length <= 256

/**
 * @param {object} options - What the application gave as `rendezvous`.
 * @returns {object} The same with defaults.
 * @throws {TypeError} If it cannot work.
 */
export function checkRendezvous({ tracker, topic, seal: sealed = true, maxOffers = 3, until = 1, peers, onEvent } = {}) {
  const trackers = [...new Set(Array.isArray(tracker) ? tracker : [tracker])]
  for (const url of trackers) {
    if (typeof url !== 'string' || !/^wss?:\/\//i.test(url) || !URL.canParse(url)) throw new TypeError('rendezvous.tracker: give the ws: or wss: address of a tracker, or an array of them')
  }
  if (trackers.length === 0) throw new TypeError('rendezvous.tracker: give at least one tracker')
  if (typeof topic !== 'string' || topic === '') throw new TypeError('rendezvous.topic: give the name that the members have in common')
  if (typeof sealed !== 'boolean') throw new TypeError('rendezvous.seal must be true or false')
  if (!Number.isInteger(maxOffers) || maxOffers < 1 || maxOffers > 10) throw new TypeError('rendezvous.maxOffers must be a whole number from 1 to 10')
  if (until !== Infinity && (!Number.isInteger(until) || until < 1)) throw new TypeError('rendezvous.until must be a whole number of links, or Infinity')
  if (peers !== undefined && (!Array.isArray(peers) || !peers.every(isPodId))) throw new TypeError('rendezvous.peers must be an array of pod ids')
  if (onEvent !== undefined && typeof onEvent !== 'function') throw new TypeError('rendezvous.onEvent must be a function')
  return { trackers, topic, sealed, maxOffers, until, peers: peers && new Set(peers), onEvent }
}

/**
 * @param {object} opts
 * @param {object} opts.rendezvous - `{ tracker, topic, seal, maxOffers, until, peers, onEvent }`, see `createMeshNode()`.
 * @param {string} opts.podId - This pod.
 * @param {(fields: { remotePodId?: string, openOffer?: boolean }) => object} opts.makeConnection - Makes a `WebRTCPeerConnection` with
 *   the identity of this pod, which requires that the peer proves its own.
 * @param {(podId: string) => boolean} opts.isLinked - Whether this node has a session with that pod already, however it came about.
 * @param {(podId: string, connection: object) => void|Promise<void>} opts.onLink - A connection that is open and whose peer has
 *   proven that it is `podId`.
 * @param {(event: string, details: object) => void} [opts.onLog]
 * @param {typeof WebSocket} [opts._WebSocket]
 * @returns {Promise<{ start: () => void, status: () => object, stop: () => void, close: () => void }>}
 */
export async function createTrackerRendezvous({ rendezvous, podId, makeConnection, isLinked, onLink, onLog = () => {}, _WebSocket }) {
  const { trackers, topic, sealed, maxOffers, until, peers, onEvent } = checkRendezvous(rendezvous)
  const keys = await topicKeys(topic)

  /** @type {'announcing'|'linked'|'stopped'} */
  let state = 'stopped'
  let lastAnnounce = null
  let lastError = null
  /** Offers that are being made or are out. `through`: the connection to the tracker they are for. @type {Map<string, { conn: object, through: object, timer: any }>} */
  const offered = new Map()
  /** Peers a connection is being made with. `offering`: on an offer of this side. @type {Map<string, { conn: object, offering: boolean }>} */
  const linking = new Map()
  /** @type {Map<string, object>} */
  const links = new Map()
  /** Hashes of the offers that could be read. Not the offers: they can be large, and there are many. @type {Set<string>} */
  const seen = new Set()
  let answering = 0
  /** @type {Array<{ stop: () => void }>} */
  let swarms = []
  let joinedAt = -Infinity
  let rejoin = null

  function tell(event) {
    onLog(`tracker-rendezvous:${event.type}`, event)
    try { onEvent?.(event) } catch (err) { onLog('tracker-rendezvous:listener-failed', { error: err?.message || String(err) }) }
  }
  const close = (conn) => { try { conn.close() } catch { /* it is closed */ } }
  const dropped = (leg, reason, from) => tell({ type: `${leg}-dropped`, reason, ...(from ? { podId: from } : {}) })

  // -- What goes through the tracker ----------------------------------------

  /** The description of this side with all its candidates, as one string. */
  async function pack(leg, conn, description, to) {
    const { candidates } = await conn.gatherCandidates()
    const payload = { v: 1, from: podId, ...(to ? { to } : {}), ts: Date.now(), description, candidates }
    return sealed ? seal(keys, leg, payload) : JSON.stringify(payload)
  }

  /** @returns {Promise<{ payload: object }|{ reason: string, from?: string }>} */
  async function unpack(leg, text) {
    let payload = null
    if (text.length > MAX_BOX_CHARS) return { reason: 'not-readable' }
    if (sealed) payload = await unseal(keys, leg, text)
    else try { payload = JSON.parse(text) } catch { /* not ours */ }
    if (payload?.v !== 1 || !isPodId(payload.from) || payload.description?.type !== leg || typeof payload.description.sdp !== 'string') return { reason: 'not-readable' }
    const { from, to, ts } = payload
    if (leg === 'offer' && await isRepeat(payload)) return { reason: 'repeated', from }
    if (from === podId) return { reason: 'own' }
    if (to !== undefined && to !== podId) return { reason: 'for-another-pod', from }
    if (typeof ts !== 'number' || Math.abs(Date.now() - ts) > MAX_AGE_MS) return { reason: 'too-old', from }
    if (peers && !peers.has(from)) return { reason: 'not-in-peers', from }
    if (links.has(from) || isLinked(from)) return { reason: 'linked-already', from }
    return { payload }
  }

  /** By what is in the offer: the same box can be written in more than one way. */
  async function isRepeat(payload) {
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(payload)))
    const key = String.fromCharCode(...new Uint8Array(hash))
    if (seen.has(key)) return true
    seen.add(key)
    if (seen.size > MAX_SEEN) seen.delete(seen.values().next().value)
    return false
  }

  const addCandidates = (conn, candidates) => {
    for (const candidate of Array.isArray(candidates) ? candidates.slice(0, MAX_CANDIDATES) : []) {
      try { Promise.resolve(conn.addIceCandidate(candidate)).catch(() => {}) } catch { /* not one that can be used */ }
    }
  }

  // -- This side offers ------------------------------------------------------

  async function makeOffers(through) {
    const made = await Promise.all(Array.from({ length: maxOffers }, async () => {
      const id = newOfferId()
      const conn = makeConnection({ openOffer: true })
      const offer = { conn, through, timer: null }
      offered.set(id, offer)
      try {
        const sdp = await pack('offer', conn, await conn.createOffer())
        if (offered.get(id) !== offer) return null // withdrawn meanwhile
        offer.timer = setTimeout(() => withdraw(id), OFFER_MS)
        offer.timer.unref?.()
        return { id, sdp }
      } catch (err) {
        if (!offered.has(id)) return null
        withdraw(id)
        onLog('tracker-rendezvous:offer-failed', { error: err?.message || String(err) })
        return null
      }
    }))
    return made.filter(Boolean)
  }

  function withdraw(id) {
    const offer = offered.get(id)
    if (!offer) return
    offered.delete(id)
    clearTimeout(offer.timer)
    close(offer.conn)
  }

  async function onAnswer(id, text) {
    if (!offered.has(id)) return // too late, or an offer of another tracker session
    const { payload, reason, from: who } = await unpack('answer', text)
    if (reason) return dropped('answer', reason, who) // the offer stays: the real answer may still come
    const { from } = payload
    // Each side is answering the offer of the other one. Both have to keep the same connection: that of the lower pod id.
    const other = linking.get(from)
    if (other && (other.offering || podId > from)) return dropped('answer', 'linking-already', from)
    const offer = offered.get(id)
    if (!offer) return
    offered.delete(id)
    clearTimeout(offer.timer)
    if (other) close(other.conn)
    await link(from, offer.conn, true, async () => {
      await offer.conn.handleAnswer(payload.description, { from })
      addCandidates(offer.conn, payload.candidates)
    })
  }

  // -- This side answers -----------------------------------------------------

  async function onOffer(text, answer) {
    if (state !== 'announcing') return
    if (answering >= MAX_ANSWERING) return dropped('offer', 'busy')
    answering += 1
    try {
      const { payload, reason, from: who } = await unpack('offer', text)
      if (reason) return dropped('offer', reason, who)
      const { from } = payload
      if (linking.has(from)) return dropped('offer', 'linking-already', from)
      if (state !== 'announcing') return
      const conn = makeConnection({ remotePodId: from })
      await link(from, conn, false, async () => {
        const description = await conn.handleOffer(payload.description)
        addCandidates(conn, payload.candidates)
        if (!answer(await pack('answer', conn, description, from))) throw new Error('the connection to the tracker is gone')
      })
    } finally { answering -= 1 }
  }

  // -- Both ------------------------------------------------------------------

  /** Take the connection to where it is open and the peer has proven who it is, and hand it over. */
  async function link(from, conn, offering, start) {
    const attempt = { conn, offering }
    linking.set(from, attempt)
    try {
      await Promise.all([opened(conn), start()])
      if (linking.get(from) !== attempt || state === 'stopped') return close(conn)
      if (conn.bound !== true) throw new Error('the peer has not proven its identity')
      if (links.has(from) || isLinked(from)) { // through the signalling server, meanwhile
        close(conn)
        return dropped(offering ? 'answer' : 'offer', 'linked-already', from)
      }
      linking.delete(from)
      links.set(from, conn)
      conn.onClose(() => lost(from, conn))
      // Another connection of this node is repaired over the signalling server. Here there is none to send the offer for it.
      conn.onStateChange((now) => { if (now === 'failed') { close(conn); lost(from, conn) } })
      await onLink(from, conn)
      if (links.get(from) !== conn) return // it has closed again
      tell({ type: 'linked', podId: from })
      if (links.size >= until) leave('linked')
    } catch (err) {
      close(conn)
      if (links.get(from) === conn) links.delete(from)
      if (linking.get(from) === attempt) tell({ type: 'link-failed', podId: from, reason: conn.bindingFailure ?? (err?.message || String(err)) })
    } finally {
      if (linking.get(from) === attempt) linking.delete(from)
    }
  }

  function opened(conn) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the connection did not open in time')), timerMs(OPEN_MS))
      const look = () => {
        if (!conn.isOpen && !['closed', 'failed'].includes(conn.state)) return
        clearTimeout(timer)
        if (conn.isOpen) resolve()
        else reject(new Error('the connection closed before it was open'))
      }
      conn.onStateChange(look)
      look()
    })
  }

  function lost(from, conn) {
    if (links.get(from) !== conn) return
    links.delete(from)
    tell({ type: 'lost', podId: from })
    if (state !== 'linked' || links.size >= until) return
    clearTimeout(rejoin)
    rejoin = setTimeout(() => { if (state === 'linked' && links.size < until) announce() }, Math.max(0, joinedAt + REJOIN_MS - Date.now()))
    rejoin.unref?.()
  }

  function announce() {
    state = 'announcing'
    joinedAt = Date.now()
    swarms = trackers.map((url) => joinSwarm({
      url, infoHash: keys.infoHash, offers: makeOffers, _WebSocket,
      onLost: (through) => { for (const [id, offer] of [...offered]) if (offer.through === through) withdraw(id) },
      onOffer: (sdp, answer) => { onOffer(sdp, answer).catch((err) => onLog('tracker-rendezvous:offer-failed', { error: err?.message || String(err) })) },
      onAnswer: (id, sdp) => { onAnswer(id, sdp).catch((err) => onLog('tracker-rendezvous:answer-failed', { error: err?.message || String(err) })) },
      onEvent: (event) => {
        if (event.type === 'announced') { lastAnnounce = Date.now(); lastError = null }
        else lastError = event.error
        tell({ ...event, tracker: url })
      },
    }))
  }

  /** Leave the trackers. The links stay. */
  function leave(next) {
    if (state === next || state === 'stopped') return
    state = next
    clearTimeout(rejoin)
    for (const swarm of swarms) swarm.stop()
    swarms = []
    for (const id of [...offered.keys()]) withdraw(id)
    if (next === 'stopped') for (const { conn } of linking.values()) close(conn)
    tell({ type: next === 'linked' ? 'enough-links' : 'stopped' })
  }

  let started = false
  function begin() {
    if (started) return
    started = true
    announce()
  }
  const stop = () => { started = true; leave('stopped') } // before it has begun, too: it does not begin then
  return {
    /** Join the trackers, once. */
    start: begin,
    /** @returns {{ state: 'announcing'|'linked'|'stopped', links: string[], lastAnnounce: number|null, lastError: string|null }} */
    status: () => ({ state, links: [...links.keys()], lastAnnounce, lastError }),
    /** Leave the trackers for good. Links that are open stay. */
    stop,
    /** The same, and close the links too. */
    close() {
      stop()
      for (const conn of [...links.values()]) close(conn)
    },
  }
}

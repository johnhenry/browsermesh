/**
 * webrtc-negotiator.mjs -- wires a WebRTCMeshManager + MeshSignalingChannel
 * into the adapter-factory shape `MeshTransportNegotiator.registerAdapter()`
 * expects.
 *
 * `MeshTransportNegotiator` (browsermesh-transport/src/transport.mjs) tries
 * adapters in preference order and calls the registered factory as
 * `factory(endpoint, auth) => Promise<MeshTransport>`. `PeerNode.connectToPeer()`
 * already calls `negotiator.negotiate(endpoints, auth)` where `endpoints` is
 * a map of transport type -> endpoint string -- for `'webrtc'` there is no
 * URL-shaped endpoint (WebRTC is point-to-point and negotiated out of band),
 * so by convention here `endpoints.webrtc` is simply the remote peer's podId,
 * the identifier `WebRTCMeshManager`/`WebRTCPeerConnection` already key on.
 *
 * This module owns both directions of the offer/answer/ICE dance:
 *   - Caller side: `createWebRTCTransportFactory()`'s returned factory
 *     creates an offer, sends it over the signaling channel, and resolves
 *     once the DataChannel opens.
 *   - Callee side: the same call also wires a standing `signaling.onOffer()`
 *     listener that auto-answers any inbound offer, so a peer that never
 *     calls `negotiate()` itself can still be connected *to*. Once that
 *     inbound DataChannel actually opens, the optional `onIncomingConnection`
 *     callback hands the caller a ready `WebRTCTransportAdapter` for it --
 *     `mesh-bootstrap.mjs` wires this straight into
 *     `PeerNode.adoptIncomingSession()` so the callee side ends up with the
 *     same `PeerNode`-level session bookkeeping (`sendTo()`,
 *     `onIncomingData()`) the caller side already gets from
 *     `connectToPeer()`.
 * ICE candidates are relayed in both directions for every connection,
 * regardless of which side initiated it.
 *
 * ## Multiple connections per peer (issue #116)
 * `auth.connectionId` (default `DEFAULT_CONNECTION_ID`, duplicated locally
 * in this file rather than imported from `@johnhenry/browsermesh-transport`
 * -- see that constant's own definition below for why) selects which of
 * possibly-several independent `RTCPeerConnection`s to `endpoint` this call
 * negotiates --
 * `PeerNode.connectToPeer(pubKey, endpoints, auth)` already threads `auth`
 * straight through to `negotiator.negotiate(endpoints, auth)`, so callers
 * can request a second, fully independent connection to a peer already
 * connected to (its own ICE/STUN/DTLS negotiation, own DataChannel) simply
 * by calling `connectToPeer()` again with a different `auth.connectionId`.
 * Every signaling message (`webrtc-offer`/`webrtc-answer`/`webrtc-ice`)
 * carries that same `connectionId` so concurrent exchanges with the same
 * peer never cross-route an answer or ICE candidate meant for the other
 * connection. Calls that never pass `connectionId` are unaffected -- they
 * all resolve to the peer's single `DEFAULT_CONNECTION_ID` connection, same
 * as before this was added.
 *
 * No browser-only imports at module level.
 */

import { timerMs } from './internal/timer-ms.mjs'

// @johnhenry/browsermesh-transport (an optional peerDependency) is imported
// lazily, at each of the two `WebRTCTransportAdapter` call sites below, not
// eagerly here -- so this module doesn't force it on every consumer of
// this package's top-level `.` entrypoint. See the CHANGELOG entry
// documenting this fix.
//
// DEFAULT_CONNECTION_ID is duplicated locally (its real value, confirmed by
// reading browsermesh-transport/src/webrtc.mjs directly: `export const
// DEFAULT_CONNECTION_ID = 'default'`) rather than lazily imported --
// unlike WebRTCTransportAdapter, it's used as a *default parameter value*
// in several places below, which is evaluated at call time from whatever
// is in scope; a lazily-imported `let` binding could still be `undefined`
// the first time one of those calls happens before the import resolves. A
// plain literal has no such timing hazard.
const DEFAULT_CONNECTION_ID = 'default'

/**
 * What an offer says about glare: present (a number of 1 or more) when the sender follows the rule "the lower pod id's
 * offer wins". An offer without it comes from a release that does not, and is assumed to yield (see the offer handler).
 * From 2 the sender also knows `answered` in an offer: the ICE user name of the offer that its maker had answered before it made
 * this one. The connection of that offer has ended with that, so this one is taken, whoever wins otherwise (#703).
 * From 3 the sender replies to an answer with `asks` (a number that the reply repeats) whether the dial of the offer it is for still goes on (#706).
 */
export const GLARE_VERSION = 3

const offerId = (sdp) => /^a=ice-ufrag:(\S+)/m.exec(sdp ?? '')?.[1] ?? null

/**
 * When this side's offer wins a glare (the other side's offer is dropped) and no answer has come this long after, the
 * offer is sent again: it may never have reached a peer that was not there yet when it was first sent. Longer than a
 * signalling round trip, so in a true glare the answer is in before this runs out and nothing is sent twice. A dial that
 * has replaced its first offer already sends a fresh one instead, when the one that is out is FRESH_AFTER_MS old.
 */
export const GLARE_RESEND_MS = 1500

/**
 * How often a dial looks whether the signalling transport can send again, where it said that the offer did not leave (`send()`
 * returned false), and whether it has given up. An offer that did leave is not repeated by the clock: a peer that is only slow would
 * get it twice. It is sent again when the signalling server says that the peer has just registered (#695).
 */
export const OFFER_RETRY_MS = 1000

/**
 * How long a dial waits, after a page has registered that cannot have its offer, before it offers again. A page that dials by itself
 * when it is back needs no offer: its own is here by then, also where this side was asleep and both come at once.
 */
export const REPEAT_DELAY_MS = 200

/** How long the connection of a peer's offer, that a dial gave way to, may take before another call for that peer makes a new one. */
const STALLED_MS = 5000

/**
 * The slowest reply of the peer that such a call waits for beyond that time. Where the way there and back takes longer, or is not known,
 * the call does not wait for one longer than it would without asking: a fresh offer needs the time itself.
 */
const SLOWEST_REPLY_MS = 1500

/** What `browsermesh-transport` says when the WebRTC stack closed a connection by itself, before it opened. */
const CLOSED_BY_STACK = 'PeerConnection closed before the DataChannel opened'

/** How long after a reply the peer is asked again: it may be loaded again since. */
const ASK_AGAIN_MS = 2000

/**
 * How old an offer that won a glare, and that was not the first of its dial, must be before a fresh one replaces it. An answer to it is
 * lost then, so this is longer than there and back at 3 s each way; and it leaves the fresh one half of the usual 15 s for an answer.
 */
const FRESH_AFTER_MS = 7000

/** What tells the answer of one RTCPeerConnection from that of another: its DTLS certificate and ICE user name. */
const answerId = (sdp) => String(sdp).match(/^a=(?:fingerprint|ice-ufrag):.*$/gim)?.join('\n') ?? String(sdp)

/** Default time to wait for an SDP answer before giving up. */
const DEFAULT_ANSWER_TIMEOUT_MS = 15_000

/** Default time to wait for the DataChannel to open after an answer lands. */
const DEFAULT_OPEN_TIMEOUT_MS = 15_000

/**
 * How many inbound connections may be connecting (answered, DataChannel not yet open) at once. Generous on
 * purpose: a node that is dialled by dozens of peers at once (a relay, a gateway) answers them all; the bound
 * only has to stop a peer that sends offers it never completes from growing the node's connection table
 * without limit.
 */
export const DEFAULT_MAX_HALF_OPEN_INBOUND = 64

/**
 * How long an inbound connection may stay half-open. Four times the 15 s a dialling side waits for its own
 * DataChannel, so a slow but working path (relay-only ICE, a busy tab) is not cut short.
 */
export const DEFAULT_HALF_OPEN_TIMEOUT_MS = 60_000

/** Frames an adapter holds for the node while nothing listens to it yet (the oldest are kept, the rest dropped). */
const MAX_EARLY_FRAMES = 64

/**
 * Build a `'webrtc'` adapter factory for `MeshTransportNegotiator`, backed by
 * a real `WebRTCMeshManager` and a `MeshSignalingChannel`.
 *
 * @param {object} opts
 * @param {string} opts.localPodId
 * @param {import('@johnhenry/browsermesh-transport').WebRTCMeshManager} opts.meshManager
 * @param {import('./signaling.mjs').MeshSignalingChannel} opts.signaling
 * @param {Function} [opts.onLog]
 * @param {(remotePodId: string, adapter: import('@johnhenry/browsermesh-transport').WebRTCTransportAdapter, connectionId: string, info: { restarted: boolean }) => void} [opts.onIncomingConnection]
 *   `info.restarted` is true when a fresh offer (not a renegotiation) arrived for a connection this side still held, open or
 *   handed to the node and not closed since, and its connection took the place of that one: the peer started over on it.
 *   Called once the DataChannel for a *callee-side* (auto-answered) inbound
 *   offer actually opens, with a ready `WebRTCTransportAdapter` wrapping it.
 *   Optional: without it, inbound-only connections still come up at the
 *   `WebRTCMeshManager`/`WebRTCPeerConnection` level, just without the
 *   `PeerNode`-level session `mesh-bootstrap.mjs` wires this into.
 * @param {(failure: { remotePodId: string, connectionId: string, reason: string }) => void} [opts.onBindingFailure]
 *   Called once when a connection is closed because the peer did not prove the identity it claimed
 *   (`reason`: `timeout` for a peer that sent no proof, `bad-signature`, `no-fingerprint`, ...), on either
 *   side. `mesh-bootstrap.mjs` turns it into the node event `peer:binding-failed`. A caller's `connect()`
 *   also rejects with the reason in its message.
 * @param {(closed: { remotePodId: string, connectionId: string, error: Error }) => void} [opts.onClosedEarly]
 *   Called when a dial fails because its connection was closed before it was open. `error` is what the factory rejects with
 *   (`code: 'CONNECTION_CLOSED_EARLY'`). `mesh-bootstrap.mjs` hands it to `node.reportClosedEarly()`.
 * @param {number} [opts.openTimeoutMs] - How long to wait for the callee-side
 *   DataChannel to open before giving up on firing `onIncomingConnection`
 *   (the offer/answer exchange itself already succeeded either way).
 * @param {number} [opts.maxHalfOpenInbound=64] - How many inbound connections may be connecting (answered, not yet
 *   open) at once. When one more offer arrives the oldest unfinished connection is closed to make room, so a real
 *   peer is never locked out by stale ones. An offer for a connection that is already open (a renegotiation) or
 *   already counted does not take a slot. `Infinity` turns the cap off.
 * @param {number} [opts.halfOpenTimeoutMs=60000] - How long an inbound connection may stay half-open before it is
 *   closed and its slot freed. `Infinity` turns the deadline off.
 *   The live numbers are on the returned factory as `halfOpenInbound` (`max`, `timeoutMs`, `count`).
 * @returns {(endpoint: string, auth?: object) => Promise<import('@johnhenry/browsermesh-transport').WebRTCTransportAdapter>}
 *   Factory suitable for `negotiator.registerAdapter('webrtc', factory)`.
 *   `endpoint` is the remote peer's podId; `auth` may carry
 *   `{ answerTimeoutMs, openTimeoutMs, connectionId }` overrides -- see this
 *   file's header comment for `connectionId` (issue #116).
 */
export function createWebRTCTransportFactory({
  localPodId, meshManager, signaling, onLog, onIncomingConnection, openTimeoutMs: defaultOpenTimeoutMs,
  onBindingFailure, onClosedEarly,
  maxHalfOpenInbound = DEFAULT_MAX_HALF_OPEN_INBOUND,
  halfOpenTimeoutMs = DEFAULT_HALF_OPEN_TIMEOUT_MS,
}) {
  if (!localPodId) throw new Error('localPodId is required')
  if (!meshManager) throw new Error('meshManager is required')
  if (!signaling) throw new Error('signaling is required')
  if (maxHalfOpenInbound !== Infinity && !(Number.isInteger(maxHalfOpenInbound) && maxHalfOpenInbound > 0)) {
    throw new TypeError('maxHalfOpenInbound must be a positive integer (or Infinity)')
  }
  if (!(halfOpenTimeoutMs > 0)) throw new TypeError('halfOpenTimeoutMs must be a positive number (or Infinity)')
  const log = onLog || (() => {})

  /**
   * Inbound connections that were answered and have not opened yet, oldest first (Map keeps insertion order).
   * @type {Map<string, { conn: object|null, timer: any, evicted: boolean }>}
   */
  const halfOpen = new Map()

  function closeQuietly(conn) {
    try { conn?.close?.() } catch (err) { log('webrtc-negotiator:half-open-close-failed', { error: err?.message || String(err) }) }
  }

  /** Take a slot for an inbound offer, making room by closing the oldest unfinished connection if needed. */
  function admitHalfOpen(key, remotePodId, connectionId) {
    while (halfOpen.size >= maxHalfOpenInbound) {
      const [oldKey, old] = halfOpen.entries().next().value
      halfOpen.delete(oldKey)
      clearTimeout(old.timer)
      old.evicted = true
      closeQuietly(old.conn)
      log('webrtc-negotiator:half-open-evicted', { key: oldKey, for: remotePodId })
    }
    const entry = { conn: null, timer: null, evicted: false }
    halfOpen.set(key, entry)
    return entry
  }

  function releaseHalfOpen(key, entry) {
    clearTimeout(entry.timer)
    if (halfOpen.get(key) === entry) halfOpen.delete(key)
  }

  /** Watch an answered inbound connection: it frees its slot when it opens or closes, and is closed at the deadline. */
  function watchHalfOpen(key, entry, conn, remotePodId, connectionId) {
    entry.conn = conn
    conn.onStateChange((state) => {
      if (state === 'closed' || (state === 'connected' && conn.isOpen)) releaseHalfOpen(key, entry)
    })
    if (conn.isOpen) { releaseHalfOpen(key, entry); return }
    if (halfOpenTimeoutMs === Infinity) return
    entry.timer = setTimeout(() => {
      if (halfOpen.get(key) !== entry || conn.isOpen) return
      releaseHalfOpen(key, entry)
      log('webrtc-negotiator:half-open-timed-out', { from: remotePodId, connectionId })
      closeQuietly(conn)
    }, timerMs(halfOpenTimeoutMs))
    entry.timer?.unref?.()
  }

  /** @type {Set<string>} "remotePodId connectionId" pairs whose ICE relay is already wired */
  const wiredIce = new Set()

  /** Connections that neither side closed: the WebRTC stack did, before they opened (#730). @type {WeakSet<object>} */
  const closedByStack = new WeakSet()
  const iceKey = (remotePodId, connectionId) => `${remotePodId} ${connectionId}`

  function sendCandidate(remotePodId, candidate, connectionId) {
    try {
      signaling.send('webrtc-ice', remotePodId, candidate, connectionId)
    } catch (err) {
      log('webrtc-negotiator:ice-send-failed', { remotePodId, connectionId, error: err?.message || String(err) })
    }
  }

  /**
   * Get (or create) the WebRTCPeerConnection for a peer + connectionId, and
   * make sure its locally-gathered ICE candidates get relayed exactly once,
   * no matter which side (offerer or answerer) first touches this pair.
   */
  async function getWiredConnection(remotePodId, connectionId = DEFAULT_CONNECTION_ID) {
    const conn = await meshManager.connectToPeer(remotePodId, { connectionId })
    const key = iceKey(remotePodId, connectionId)
    if (!wiredIce.has(key)) {
      wiredIce.add(key)
      conn.onIceCandidate((candidate) => {
        const dial = offering.get(key)
        ;(dial ?? answering.get(key) ?? lastAnswered.get(key))?.candidates.push(candidate)
        if (dial?.waits) return // sent after the offer: a peer has no use for it before
        sendCandidate(remotePodId, candidate, connectionId)
      })
      conn.onClose(() => wiredIce.delete(key))
      // The connection of a fresh offer has taken the place of the open one: the node hears of the restart before it hears the new
      // life. It is released where the node is told, below.
      if (typeof onIncomingConnection === 'function') conn.onReplaced?.(() => adapters.get(conn)?.hold?.())
      conn.onError?.((error) => { if (error?.message === CLOSED_BY_STACK) closedByStack.add(conn) })
      // A connection the transport closed because the peer did not prove its identity is announced, with why.
      conn.onStateChange((state) => {
        if (state === 'closed' && conn.bindingFailure) {
          const failure = { remotePodId, connectionId, reason: conn.bindingFailure }
          log('webrtc-negotiator:binding-failed', failure)
          try { onBindingFailure?.(failure) } catch (err) { log('webrtc-negotiator:binding-failure-callback-threw', { error: err?.message || String(err) }) }
        }
      })
    }
    return conn
  }

  function closedEarly(conn) {
    const err = new Error(conn.bindingFailure
      ? `WebRTC connection with ${conn.remotePodId ?? 'the peer'} closed: identity binding failed: ${conn.bindingFailure}`
      : `WebRTC connection with ${conn.remotePodId ?? 'the peer'} closed before it opened`)
    err.code = 'CONNECTION_CLOSED_EARLY'
    err.closedEarly = true
    err.bindingFailure = conn.bindingFailure ?? null
    return err
  }

  /**
   * Resolve once `conn`'s DataChannel is open (immediately if it already
   * is), or reject after `timeoutMs` (`null`: whoever waits has a limit of its own). Shared by the caller-side factory
   * (which already awaited this inline) and the callee-side auto-answer
   * path below (which needs the same wait before it can hand back a ready
   * adapter via `onIncomingConnection`).
   */
  async function waitForOpen(conn, timeoutMs) {
    if (conn.isOpen) return
    if (conn.state === 'closed') throw closedEarly(conn) // before anybody waited: it will not say so again
    await new Promise((resolve, reject) => {
      const timer = timeoutMs === null ? null : setTimeout(() => {
        reject(new Error('WebRTC DataChannel did not open in time'))
      }, timerMs(timeoutMs))
      conn.onStateChange((state) => {
        if (state === 'connected' && conn.isOpen) {
          clearTimeout(timer)
          resolve()
        } else if (state === 'closed') {
          // Closed before it opened: say why now rather than after the timeout. The transport closes a
          // connection whose peer did not prove its identity, and records the reason.
          clearTimeout(timer)
          reject(closedEarly(conn))
        }
      })
      // In case it opened between the isOpen check above and registering
      // the listener.
      if (conn.isOpen) {
        clearTimeout(timer)
        resolve()
      }
    })
  }

  /**
   * One transport adapter per connection. A connection is handed out by the caller side (the dial returns it) and by
   * the callee side (`onIncomingConnection`), and a peer that starts over on a connection this side still holds
   * hands it out again: each time it is the same adapter, so the node wires the connection in once and every inbound
   * message is delivered once, however often the connection is handed out. A closed adapter is never reused.
   * @type {WeakMap<object, object>}
   */
  const adapters = new WeakMap()
  let adapterClass = null
  async function adapterFor(conn) {
    const have = adapters.get(conn)
    if (have && have.state !== 'closed') return have
    const { WebRTCTransportAdapter } = await import('@johnhenry/browsermesh-transport')
    const raced = adapters.get(conn) // another path made one while the import was settling
    if (raced && raced.state !== 'closed') return raced
    // The adapter exists from the moment the connection can carry a frame, but the node listens to it only when it has built
    // the session around it, a little later (an inbound connection is handed out, then adopted; a dial returns, then the node
    // goes on to record the session). A peer that speaks first (the opening frame of a channel it opens the moment the
    // connection is up) would be heard by nobody. The adapter holds what comes in until its first listener, and hands it over.
    // `hold()` closes the gate again for a connection a peer starts over on (the node must hear of the restart before it hears
    // the new life), and `release()` opens it once the node has been told.
    adapterClass ??= class HoldingAdapter extends WebRTCTransportAdapter {
      #early = []
      #open = false // frames go straight to the listeners
      #explicit = false // the gate is opened by `release()`, not by a listener appearing
      _fire(event, data) {
        if (event !== 'message' || this.#open) return super._fire(event, data)
        if (this.#early.length < MAX_EARLY_FRAMES) this.#early.push(data)
        return undefined
      }
      #listeners = 0
      onMessage(cb) {
        super.onMessage(cb)
        this.#listeners++
        if (!this.#open && !this.#explicit) this.#flush()
      }
      hold() { this.#open = false; this.#explicit = true }
      // With no listener yet the frames stay held for the first one.
      release() { this.#explicit = false; if (!this.#open && this.#listeners > 0) this.#flush() }
      #flush() {
        this.#open = true
        const early = this.#early
        this.#early = []
        for (const data of early) super._fire('message', data)
      }
    }
    const adapter = new adapterClass(conn)
    adapters.set(conn, adapter)
    await adapter.connect()
    return adapter
  }

  /**
   * Dials this side has an offer out for, whose answer has not been applied: `key` -> `{ yield() }`. Two peers that
   * dial each other at the same moment (glare) each hold one of these when the other's offer arrives.
   * @type {Map<string, { yield: () => void, resend: () => void }>}
   */
  const dialing = new Map()

  /**
   * The dial whose offer the connection of `key` is made on, until it is open: the only one that may send its offer again.
   * @type {Map<string, object>}
   */
  const offering = new Map()

  /** key -> `{ sdp, done }` of the offer that is being answered; `done` resolves to whether it was. */
  const answering = new Map()

  /**
   * key -> the offer of the peer that this side answered last, until its connection is open or closed.
   * @type {Map<string, { from: string, id: string|null, knows: boolean, replies: boolean, candidates: object[], again: (more?: object) => void, asked?: Map<number, number>, told: (reply: { asks: number, goesOn: boolean }) => void }>}
   */
  const lastAnswered = new Map()
  // The peer lost the server, and the answer may have gone out meanwhile. One that started over, or has the answer, ignores it: from
  // version 2 only, since 0.36.0 would take it for the answer to whatever offer it has out, and only if the answer says which offer it
  // is for (`answers`): this side's browsermesh-transport writes that from 0.16.3 on, and earlier ones are allowed.
  signaling.onPeerRegistered?.((podId) => { for (const turn of lastAnswered.values()) if (turn.from === podId && turn.knows) turn.again() })

  // Callee side: answer any inbound offer automatically. Registered once,
  // for the lifetime of this factory, so a peer that only ever receives
  // connections (never calls negotiate() itself) still gets connected.
  signaling.onOffer(async (fromPodId, offer, connectionId = DEFAULT_CONNECTION_ID) => {
    const key = iceKey(fromPodId, connectionId)
    if (offer?.sdp && answering.get(key)?.sdp === offer.sdp) {
      log('webrtc-negotiator:offer-repeated', { from: fromPodId, connectionId })
      return // the answer to the first copy is one to this
    }
    let entry = null
    let early = null // the adapter made ahead of the connection opening (see below)
    // A fresh offer for a connection this side still holds is a peer that started over (a page loaded again, a node made
    // anew): the connection is swapped underneath and whatever link ran over the old one is over. The node is told when it is
    // handed out.
    let restarted = false
    // Glare: this side's own offer to the same peer is out. One of the two offers must give way, and both sides must
    // agree which: the lower pod id's offer wins. A peer that does not say it follows the rule (an older release,
    // whose offer has no `glare` marker) is assumed to yield, as every older release does, so then ours wins.
    const mine = dialing.get(key)
    // It is the offer that this side had answered before it made its own: the peer does not have ours yet.
    if (offering.get(key)?.past && offering.get(key).past === offerId(offer?.sdp) && Number(offer.glare) >= 2) {
      log('webrtc-negotiator:past-offer', { from: fromPodId, connectionId })
      mine?.resendIfUnanswered()
      return
    }
    if (mine) {
      const theirsFollowsRule = Number(offer?.glare) >= 1
      // Signalling keeps the order, so an offer that comes after the answer to ours was made after it: the peer started over.
      if (!mine.answered && !(offer?.answered && offer.answered === mine.id) && (!theirsFollowsRule || localPodId < fromPodId)) {
        log('webrtc-negotiator:glare-won', { from: fromPodId, connectionId })
        // The peer answers our offer; its own offer is dropped. Our offer may never have reached it (it was not there
        // when we sent it): if no answer has come by then, it is sent again, and the peer gives way to it (or an older
        // peer answers it).
        mine.resendIfUnanswered()
        return
      }
      log('webrtc-negotiator:glare-yielded', { from: fromPodId, connectionId })
      mine.yield() // our dial stops waiting for an answer and takes the connection the peer's offer opens
    }
    const turn = { sdp: offer?.sdp, candidates: [] }
    turn.done = new Promise((resolve) => { turn.end = resolve })
    const answered = (ok) => { if (answering.get(key) === turn) answering.delete(key); turn.end(ok) }
    answering.set(key, turn)
    offering.delete(key) // the connection is made on the peer's offer from here on
    try {
      // An offer for a connection that is already open (a renegotiation) or already counted takes no slot.
      const existing = meshManager.getConnection?.(fromPodId, connectionId)
      // Held: open, or handed to the node and not closed since. A connection whose peer went away without this side having seen
      // it yet is no longer open (its channel is closing, or its state failed) but the node still runs a link over it, and
      // answering the peer's fresh offer swaps the connection underneath without the close ever being reported.
      const handedOut = existing ? adapters.get(existing) : undefined
      const held = existing?.isOpen === true || (handedOut !== undefined && handedOut.state !== 'closed')
      if (!halfOpen.has(key) && !existing?.isOpen) entry = admitHalfOpen(key, fromPodId, connectionId)
      const conn = await getWiredConnection(fromPodId, connectionId)
      if (entry?.evicted) { closeQuietly(conn); return }
      if (entry) watchHalfOpen(key, entry, conn, fromPodId, connectionId)
      // The adapter, and with it the listener on the connection, exists before the connection can carry a frame: a peer that
      // speaks the moment it is up is not heard by nobody. For a peer that is starting over the node must hear of the restart
      // before it hears the new life, so what comes in is held until the node has been told (below).
      if (typeof onIncomingConnection === 'function') {
        early = await adapterFor(conn)
        // While the connection is open, a transport that has `replacing` goes on with it until the new one may take its place.
        if (held && !(conn.isOpen && 'replacing' in conn)) early.hold?.()
      }
      const answer = await conn.handleOffer(offer)
      const replacing = answer?.renegotiation === true ? null : conn.replacing // a promise, or nothing if the new one is in use already
      answered(true) // a copy that comes later gets the same answer again
      // A renegotiation (an ICE restart) keeps the channel and everything over it: the peer did not start over.
      restarted = held && answer?.renegotiation !== true
      if (!restarted) early?.release?.()
      const send = (more) => signaling.send('webrtc-answer', fromPodId, more ? { ...answer, ...more } : answer, connectionId)
      send()
      log('webrtc-negotiator:answered', { from: fromPodId, connectionId })
      if ((replacing || !conn.isOpen) && answer?.renegotiation !== true) {
        const knows = Number(offer.glare) >= 2 && typeof answer?.answers === 'string'
        const last = {
          from: fromPodId, id: offerId(offer.sdp), knows, replies: knows && Number(offer.glare) >= 3, candidates: turn.candidates, told: () => {},
          again: (more) => { try { send(more) } catch { return /* the signalling transport is down */ } for (const c of turn.candidates) sendCandidate(fromPodId, c, connectionId) },
        }
        lastAnswered.set(key, last)
        Promise.resolve(replacing).then((taken) => (taken === false ? null : waitForOpen(conn, defaultOpenTimeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS))).catch(() => {}).then(() => { if (lastAnswered.get(key) === last) lastAnswered.delete(key) })
      }

      // Hand the callee side a ready transport adapter too, once its
      // DataChannel actually opens, so callers (mesh-bootstrap.mjs) can
      // give it the same PeerNode-level session bookkeeping the caller
      // side gets from connectToPeer() -- see PeerNode.adoptIncomingSession().
      if (typeof onIncomingConnection === 'function') {
        // The offer may be of anybody who can write to the signalling. If its connection comes to nothing, the peer did not start over.
        if (replacing && !(await replacing)) throw Object.assign(new Error('The new connection did not take the place of the open one'), { superseded: true })
        await waitForOpen(conn, defaultOpenTimeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS)
        if (conn.state === 'closed') throw closedEarly(conn)
        const adapter = await adapterFor(conn)
        try { onIncomingConnection(fromPodId, adapter, connectionId, { restarted }) } finally { adapter.release?.() }
      }
    } catch (err) {
      early?.release?.()
      // Replaced by a newer offer for the same connection: the slot, and the connection, are that one's now.
      if (entry && err?.superseded !== true) {
        // Still held: the offer failed before the connection opened, so do not leave it in the table. Already
        // released (opened, evicted, timed out): nothing more to close.
        const held = halfOpen.get(key) === entry
        releaseHalfOpen(key, entry)
        if (held) closeQuietly(entry.conn)
      }
      log('webrtc-negotiator:offer-failed', { from: fromPodId, connectionId, error: err?.message || String(err) })
    } finally {
      answered(false) // unless it was
    }
  })

  // The peer gave way to an offer of this side, and asks whether the connection of it is still being made: a page that was loaded again
  // knows nothing of it. The reply goes the way of the candidates, which every signalling server passes on.
  signaling.onAnswer((fromPodId, answer, connectionId = DEFAULT_CONNECTION_ID) => {
    if (!Number.isInteger(answer?.asks) || typeof answer.answers !== 'string') return
    const goesOn = offering.get(iceKey(fromPodId, connectionId))?.id === answer.answers || meshManager.getConnection(fromPodId, connectionId)?.isOpen === true
    sendCandidate(fromPodId, { candidate: '', offer: answer.answers, asks: answer.asks, goesOn }, connectionId)
  })

  // ICE candidates arriving from either side of any connection.
  signaling.onIce((fromPodId, candidate, connectionId = DEFAULT_CONNECTION_ID) => {
    if (typeof candidate?.goesOn === 'boolean') { // no candidate, but the reply to a question of this side
      const last = lastAnswered.get(iceKey(fromPodId, connectionId))
      if (last && last.id === candidate.offer) last.told(candidate)
      return
    }
    const conn = meshManager.getConnection(fromPodId, connectionId)
    if (!conn) {
      log('webrtc-negotiator:ice-no-connection', { from: fromPodId, connectionId })
      return
    }
    // It throws, and does not reject, while the connection has no offer yet.
    new Promise((resolve) => { resolve(conn.addIceCandidate(candidate)) }).catch((err) => {
      log('webrtc-negotiator:ice-add-failed', { from: fromPodId, connectionId, error: err?.message || String(err) })
    })
  })

  /**
   * Caller-side factory: create an offer, relay it, wait for the answer and
   * for the DataChannel to open, then hand back a MeshTransport.
   *
   * There is one connection for each peer and `connectionId`, so a second offer would take it from the dial that is under way,
   * and each dial would take the answer meant for the other (#697). A call that comes meanwhile joins that dial: both get the
   * same transport. Each keeps its own time limits; the dial goes on until the last one that waits for it has left.
   *
   * @param {string} endpoint - Remote peer's podId (by convention for 'webrtc').
   * @param {object} [auth]
   * @returns {Promise<import('@johnhenry/browsermesh-transport').WebRTCTransportAdapter>}
   */
  async function webrtcTransportFactory(endpoint, auth) {
    const remotePodId = endpoint
    if (!remotePodId) throw new Error('webrtcTransportFactory: endpoint (remote podId) is required')

    const answerTimeoutMs = auth?.answerTimeoutMs ?? DEFAULT_ANSWER_TIMEOUT_MS
    const openTimeoutMs = auth?.openTimeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS
    const connectionId = auth?.connectionId ?? DEFAULT_CONNECTION_ID

    const key = iceKey(remotePodId, connectionId)

    let call = calls.get(key)
    if (call) {
      log('webrtc-negotiator:joined-dial', { remotePodId, connectionId })
      call.joined()
    } else {
      call = { waiting: 0, joined: () => {} } // a call in the same moment as this one knows no more than it does: no second offer for it (#736)
      call.answered = new Promise((resolve) => { call.isAnswered = resolve })
      call.ended = new Promise((resolve, reject) => { call.end = reject })
      call.ended.catch(() => {}) // also when nobody waits any more
      calls.set(key, call)
      call.transport = dialPeer(call, remotePodId, connectionId, key, { retry: true })
      call.transport.catch(() => {}) // each caller hears of it below
    }

    call.waiting += 1
    let timer = null
    let over = false
    const outOfTime = new Promise((resolve, reject) => {
      const leave = (error) => {
        if (call.waiting > 1) { call.waiting -= 1; reject(error); return }
        if (calls.get(key) === call) calls.delete(key) // a call that comes now begins anew
        call.end(error)
      }
      timer = setTimeout(() => {
        const why = signaling.refusal
        leave(new Error(`WebRTC negotiation with ${remotePodId} timed out waiting for an answer${why ? ` (${why.message})` : ''}`, why ? { cause: why } : undefined))
      }, timerMs(answerTimeoutMs))
      call.answered.then(() => {
        if (over) return
        clearTimeout(timer)
        timer = setTimeout(() => leave(new Error(`WebRTC DataChannel with ${remotePodId} did not open in time`)), timerMs(openTimeoutMs))
      })
    })
    try {
      return await Promise.race([call.transport, outOfTime])
    } finally {
      over = true
      clearTimeout(timer)
    }
  }

  /**
   * The dials under way, for the calls that wait for them.
   * @type {Map<string, { waiting: number, joined: () => void, answered: Promise<void>, isAnswered: () => void, ended: Promise<never>, end: (error: Error) => void, transport: Promise<object> }>}
   */
  const calls = new Map()

  /** One dial. It has no time limit: `call.ended` rejects when the last caller has left. */
  async function dialPeer(call, remotePodId, connectionId, key, { retry = false } = {}) {
    /** Why nothing that is sent now will ever reach the peer, if the signalling transport has given up for good. */
    const givenUp = () => { const refusal = signaling.refusal; return refusal?.final === true ? refusal : null }
    if (givenUp()) { calls.delete(key); throw givenUp() }

    let conn
    try { conn = await getWiredConnection(remotePodId, connectionId) } catch (err) { if (calls.get(key) === call) calls.delete(key); throw err }

    // From here until the answer is applied this dial is "out": an offer from the same peer that arrives meanwhile is
    // glare (see the standing offer handler), and may make this dial give way.
    let gaveWay = false
    let giveWay = () => {}
    let onceMore = false
    /** The dial failed with `err`, or because the connection is closed. @returns {Error} What to throw. */
    const failed = (err) => {
      const error = !err?.closedEarly && conn.state === 'closed' ? closedEarly(conn) : err
      // If this side was connected to the peer before, and still is, that connection is used on (#715). Not if a new dial has begun already: that one says it then.
      if (!gaveWay && (calls.get(key) ?? call) === call && conn.abandonOffer?.()) log('webrtc-negotiator:kept-the-connection-before', { remotePodId, connectionId })
      if (!error?.closedEarly) return error
      adapters.delete(conn) // it may have been made after the close, and say that it is connected
      // The stack closed it, and nobody wanted that: one more attempt, while somebody still waits.
      onceMore = retry && closedByStack.has(conn) && !conn.bindingFailure && calls.get(key) === call
      if (onceMore) return error
      try { onClosedEarly?.({ remotePodId, connectionId, error }) } catch (e) { log('webrtc-negotiator:closed-early-callback-threw', { error: e?.message || String(e) }) }
      return error
    }
    let sentOffer = null
    let answered = false
    let resendTimer = null
    let repeatTimer = null
    let unsent = false
    let gone = false // the peer was not there, since the offer went out
    let since = Date.now() // when it last went on: an offer or answer, or giving way
    let joinTimer = null
    /** The offer, and the candidates there are so far. */
    const sendOffer = () => {
      gone = false
      since = Date.now()
      unsent = signaling.send('webrtc-offer', remotePodId, { ...sentOffer, glare: GLARE_VERSION, ...(dial.past ? { answered: dial.past } : {}) }, connectionId) === false
      if (!unsent) for (const candidate of dial.candidates) sendCandidate(remotePodId, candidate, connectionId)
    }
    const sendAgain = () => { try { sendOffer() } catch { /* the signalling transport is down: the answer timeout says so */ } }
    const dial = {
      candidates: [], // of the offer
      past: null, // the offer of the peer whose connection this dial has ended with its own
      get id() { return offerId(sentOffer?.sdp) },
      get waits() { return !sentOffer },
      yield: () => giveWay(),
      get answered() { return answered },
      resendIfUnanswered() {
        if (resendTimer) return
        const resend = () => {
          resendTimer = null
          if (!sentOffer || answered || gaveWay || dialing.get(key) !== dial) return
          // The peer came, or was reloaded, during this dial, and its page dialled as the fresh offer came in: it may have begun to
          // connect to that offer before it made its own, and a second connection to the same offer fails (#700). So it gets
          // another fresh one, but not while the one that is out may still wait at a page that is busy: two that wait together are
          // what 0.36.0 cannot take. How old that one is counts from now, not from the glare: it may have gone out since.
          // In any other dial the answer may only be slow, and a fresh offer begins all over: with 1.5 s each way, 6 s and not 3.
          const wait = replace ? FRESH_AFTER_MS - (Date.now() - since) : 0
          if (wait > 0) later(wait)
          else if (replace) offerAnew()
          else sendAgain()
        }
        const later = (ms) => {
          resendTimer = setTimeout(resend, ms)
          resendTimer.unref?.()
        }
        later(GLARE_RESEND_MS)
      },
    }

    // Answers that have done their part: the one in use, and those to an offer before the one that is out.
    const used = new Set()
    let onAnswer = () => {}
    const unsubscribe = signaling.onAnswer((fromPodId, answer, answerConnectionId = DEFAULT_CONNECTION_ID) => {
      if (fromPodId !== remotePodId || answerConnectionId !== connectionId || used.has(answerId(answer?.sdp))) return
      if (!sentOffer || (typeof answer?.answers === 'string' && !sentOffer.sdp.includes(`a=ice-ufrag:${answer.answers}`))) return // to an offer before this one
      onAnswer(answer)
    })
    const nextAnswer = () => new Promise((resolve) => { onAnswer = (answer) => { answered = true; resolve(answer) } })

    let failSending = () => {}
    const sendingFailed = new Promise((resolve, reject) => { failSending = reject })
    sendingFailed.catch(() => {}) // also when nobody waits any more
    const again = setInterval(() => {
      if (givenUp()) { failSending(givenUp()); return }
      if (unsent && mayRepeat()) sendAgain()
    }, OFFER_RETRY_MS)
    again.unref?.()
    const mayRepeat = () => sentOffer && !gaveWay && offering.get(key) === dial
    // The peer was not there when the offer was sent, or it was reloaded since. If it had answered, the same offer goes out again: a
    // page that only lost its connection to the server gives the same answer, and nothing changes; one that started over answers anew.
    // If it had not, it gets a fresh offer: the page before it may have begun to connect to this one, and a connection that two have
    // begun fails now and then. Only then: an offer that merely crossed the registration is there already, and a copy that arrives
    // with it, at a page that is busy or asleep, makes an older release drop both.
    let offerAnew = () => {}
    let replace = false // this dial has made an offer before the one that is out
    const unsubscribeAbsent = signaling.onPeerAbsent?.((podId) => { if (podId === remotePodId) gone = true })
    const unsubscribeRegistered = signaling.onPeerRegistered?.((podId) => {
      if (podId !== remotePodId) return
      if (gaveWay && askAt > Date.now() + REPEAT_DELAY_MS) askIn(REPEAT_DELAY_MS) // it is back: the page that made the offer, or one that knows nothing of it (#719)
      if (!mayRepeat() || !(answered || gone)) return
      clearTimeout(repeatTimer)
      const had = answered
      repeatTimer = setTimeout(() => {
        if (!mayRepeat() || answered !== had) return
        if (answered) sendAgain()
        else offerAnew()
      }, REPEAT_DELAY_MS)
      repeatTimer.unref?.()
    })

    // Another call for this peer: whoever makes it may know that the peer is back, where no server says so. If the dial does not get on
    // for the time that an answer may take, it does what it does when the server says it (see above). If it gave way, there is no offer
    // to repeat, and a fresh one ends a connection that may only be slow: so it asks the peer, which knows whether it still makes that
    // connection (#706). One that does not reply in time (it is gone or far, or a release before `glare: 3`) gets the fresh offer then.
    call.joined = () => {
      if (joinTimer && !asksAgain) return
      clearTimeout(joinTimer)
      asksAgain = false
      const last = since
      const age = () => Date.now() - last
      const after = (ms, then) => {
        joinTimer = setTimeout(() => {
          joinTimer = null
          if (since === last && !conn.isOpen && (gaveWay || mayRepeat())) then()
        }, Math.max(0, ms))
        joinTimer.unref?.()
      }
      if (!gaveWay) { after(GLARE_RESEND_MS - age(), () => (answered ? sendAgain() : offerAnew())); return }
      /** The longest that a reply takes, or 0 if that is not known or too long. */
      const inTime = () => (replyMs !== null && replyMs <= SLOWEST_REPLY_MS ? replyMs * 1.5 + 250 : 0)
      const wait = Math.max(0, STALLED_MS - age(), inTime())
      if (wait > 0 && age() >= GLARE_RESEND_MS) ask() // else it is still to ask by itself
      after(wait, () => offerAnew())
      onReply = (goesOn) => {
        if (!joinTimer || since !== last) return
        if (!goesOn) { clearTimeout(joinTimer); joinTimer = null; return }
        // The peer may be loaded again after it said so. Before the 5 s are over it is asked once more, in time for the reply. Later the
        // dial goes on asking by itself (see below), and only a peer that says no gets a fresh offer.
        if (!inTime()) return
        clearTimeout(joinTimer)
        joinTimer = null
        const left = STALLED_MS - age() - inTime()
        asksAgain = left > 0
        if (left > 0) after(left, () => call.joined())
      }
    }

    // A dial that gave way and does not get on asks by itself, now and then, whether the peer still makes the connection. One that says
    // no was loaded again, and may only listen: it gets a fresh offer (#719). That also tells how long a reply takes (`replyMs`).
    let askTimer = null
    let askAt = Infinity
    const askIn = (ms) => {
      clearTimeout(askTimer)
      askAt = Date.now() + ms
      askTimer = setTimeout(ask, ms)
      askTimer.unref?.()
    }
    let asked = 0
    let asksAgain = false // `joinTimer` is only for the next question, and another call does not wait for that
    let replyMs = null
    let onReply = () => {}
    const ask = () => {
      const theirs = lastAnswered.get(key)
      if (!gaveWay || conn.isOpen) return
      if (!theirs || answering.has(key)) { askIn(GLARE_RESEND_MS); return } // an offer is being answered: nothing to ask about yet
      if (!theirs.replies) return
      const asks = asked += 1
      const open = theirs.asked ??= new Map() // the questions without a reply, and when each was asked
      open.set(asks, Date.now())
      theirs.told = (reply) => {
        if (!open.has(reply.asks)) return
        replyMs = Date.now() - open.get(reply.asks)
        open.delete(reply.asks)
        // The peer made another offer since, which is being answered just now. The reply is about the one before.
        if (answering.has(key)) { askIn(GLARE_RESEND_MS); return }
        if (reply.goesOn && reply.asks !== asks) return // a later question is out. (A no stays one.)
        log('webrtc-negotiator:asked', { remotePodId, connectionId, goesOn: reply.goesOn, replyMs })
        if (conn.isOpen) return
        onReply(reply.goesOn)
        if (!reply.goesOn) { clearTimeout(askTimer); offerAnew() }
        else if (joinTimer && asksAgain) clearTimeout(askTimer) // for another call, the next question has its time already
        else askIn(ASK_AGAIN_MS)
      }
      theirs.again({ asks })
      // If there is no reply, the peer may be away. A question that was early, since the server said that the peer is back, is an extra one.
      const early = since + GLARE_RESEND_MS - Date.now()
      askIn(early > 0 ? early : STALLED_MS)
    }

    let opened = null // settles for the whole dial, whatever offer the connection opens on
    try {
      let done = false
      // The peer's offer came just before this dial: the connection is being made on it, so this dial needs no offer of its own.
      let theirs = false
      while (!theirs && answering.has(key)) theirs = await Promise.race([answering.get(key).done, call.ended])
      while (!done) {
        if (!theirs) { dialing.set(key, dial); offering.set(key, dial) }
        answered = false
        sentOffer = null
        unsent = false
        dial.candidates = []
        gaveWay = false
        const gaveWayPromise = new Promise((resolve) => { giveWay = () => {
          gaveWay = true
          since = Date.now()
          askIn(GLARE_RESEND_MS)
          resolve('gave-way')
        } })
        if (theirs) giveWay()
        theirs = false
        if (!gaveWay && lastAnswered.has(key)) {
          dial.past = lastAnswered.get(key).id
          lastAnswered.delete(key)
        }
        const answer = nextAnswer()
        const anew = new Promise((resolve) => { offerAnew = () => resolve('anew') })
        let offer = null
        try {
          if (!gaveWay) offer = await conn.createOffer({ replace })
        } catch (err) {
          if (gaveWay) offer = null // the peer's offer replaced the connection this one was being made on
          else throw err
        }
        if (offer && !gaveWay) { sentOffer = offer; sendOffer() }
        // No answer helps a connection that is closed meanwhile. (When this dial gives way, the peer's offer makes the connection anew.)
        const closed = new Promise((resolve, reject) => {
          const check = (state) => { if (state === 'closed' && !gaveWay) reject(closedEarly(conn)) }
          conn.onStateChange(check)
          check(conn.state)
        })
        closed.catch(() => {}) // also after the race
        // The answer to our offer, or the peer's offer taking over: then the connection opens through the answering path.
        const outcome = gaveWay ? 'gave-way' : await Promise.race([answer.then((sdp) => ({ answer: sdp })), gaveWayPromise, anew, closed, sendingFailed, call.ended, ...(opened ? [opened] : [])])
        replace = true
        if (outcome === 'anew' && !gaveWay) continue
        let restarted = new Promise(() => {})
        if (outcome?.answer) {
          used.add(answerId(outcome.answer.sdp))
          // Another answer to the same offer comes from a peer that started over after the first, or that dialled itself and then
          // gave way to a copy of our offer, while we gave way to its offer: then neither offer is left.
          restarted = nextAnswer().then((sdp) => ({ restarted: sdp }))
          try {
            await conn.handleAnswer(outcome.answer)
            since = Date.now()
          } catch (err) {
            if (!gaveWay) throw err // else the peer's offer replaced the connection this answer was for
          }
        }
        if (dialing.get(key) === dial) dialing.delete(key)
        call.isAnswered()
        if (!opened) {
          await adapterFor(conn).catch(() => {}) // listening before the connection can carry a frame (the adapter holds it for the node)
          opened = Promise.race([waitForOpen(conn, null), call.ended])
          opened.catch(() => {})
        }
        const next = await Promise.race([opened, restarted, anew.then(() => ({ restarted: true }))])
        // The connection may be up in the meantime, or made by a later dial of this side: then there is nothing to do again.
        done = !next?.restarted || conn.isOpen || (offering.get(key) ?? dial) !== dial
        if (done) await opened
        else {
          if (next.restarted.sdp) used.add(answerId(next.restarted.sdp))
          log('webrtc-negotiator:peer-started-over', { remotePodId, connectionId })
        }
      }
      // Closed since: an adapter that is made now would never hear of it.
      if (conn.state === 'closed') throw closedEarly(conn)
    } catch (err) {
      const error = failed(err)
      if (!onceMore) throw error
    } finally {
      unsubscribe()
      unsubscribeAbsent?.()
      unsubscribeRegistered?.()
      clearInterval(again)
      clearTimeout(repeatTimer)
      clearTimeout(joinTimer)
      clearTimeout(askTimer)
      clearTimeout(resendTimer)
      if (!onceMore && calls.get(key) === call) calls.delete(key)
      if (dialing.get(key) === dial) dialing.delete(key)
      if (offering.get(key) === dial) offering.delete(key)
    }

    if (onceMore) {
      log('webrtc-negotiator:closed-by-the-stack', { remotePodId, connectionId })
      return dialPeer(call, remotePodId, connectionId, key)
    }
    return adapterFor(conn)
  }

  Object.defineProperty(webrtcTransportFactory, 'halfOpenInbound', {
    enumerable: true,
    value: Object.freeze({
      max: maxHalfOpenInbound,
      timeoutMs: halfOpenTimeoutMs,
      get count() { return halfOpen.size },
    }),
  })
  return webrtcTransportFactory
}

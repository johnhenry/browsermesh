/**
 * peer-node.mjs --Top-level P2P mesh orchestrator.
 *
 * Wires together IdentityWallet, PeerRegistry, DiscoveryManager,
 * MeshTransportNegotiator, and AuditChain into a unified PeerNode
 * lifecycle. All subsystems are accepted via dependency injection --
 * no imports of them at module level.
 *
 * No browser-only imports at module level.
 *
 * Run tests:
 *   cd packages/browsermesh-apps && node --import ./test/_setup-globals.mjs --test test/peer-node.test.mjs
 */

import { LargeMessages, LargeMessageBudget, largeFrame, tooLargeFor } from './internal/large-messages.mjs'

// ---------------------------------------------------------------------------
// Valid lifecycle states
// ---------------------------------------------------------------------------

const PEER_NODE_STATES = Object.freeze([
  'stopped',
  'booting',
  'running',
  'shutting_down',
])

/**
 * Connection identifier a session is tagged with when the caller doesn't
 * request a specific one (issue #116). `#sessions` has always structurally
 * supported multiple entries per pubKey (it's keyed by sessionId, not
 * pubKey), but nothing before this ever created more than one -- this tag
 * is what makes a second, independently-negotiated session for the same
 * pubKey addressable (`sendTo(pubKey, data, { connectionId })`) rather than
 * just an untargetable extra entry that `sendTo()`'s "most recent" fallback
 * happens to shadow.
 */
const DEFAULT_CONNECTION_ID = 'default'

// ---------------------------------------------------------------------------
// PeerNode
// ---------------------------------------------------------------------------

/** A syntactically valid named-channel name (see WebRTCPeerConnection#openChannel). */
function isChannelName(v) {
  return typeof v === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(v);
}

/**
 * Top-level orchestrator for a mesh peer. Manages the full lifecycle
 * from identity bootstrap through discovery, connection, and shutdown.
 *
 * All subsystems are injected via the constructor. Only `wallet` and
 * `registry` are required; discovery, transport negotiation, and audit
 * are optional and gracefully degrade when absent.
 */
export class PeerNode {
  /** @type {import('@johnhenry/browsermesh-core').IdentityWallet} */
  #wallet

  /** @type {import('./peer-registry.mjs').PeerRegistry} */
  #registry

  /** @type {import('@johnhenry/browsermesh-discovery').DiscoveryManager|null} */
  #discovery

  /** @type {import('@johnhenry/browsermesh-transport').MeshTransportNegotiator|null} */
  #transportNeg

  /** @type {import('./audit.mjs').AuditChain|null} */
  #auditChain

  /** @type {Map<string, object>} sessionId -> session info */
  #sessions = new Map()

  /** The negotiations of `connectToPeer()` that are under way: see `reportClosedEarly()`. @type {Set<{pubKey: string, connectionId: string, closedEarly: Error|null}>} */
  #dials = new Set()

  /** @type {'stopped'|'booting'|'running'|'shutting_down'} */
  #state = 'stopped'

  /** @type {Function} */
  #onLog

  /** @type {Map<string, Set<Function>>} event -> callbacks */
  #listeners = new Map()

  /** @type {Set<Function>} listeners for raw incoming session data
   *  (cb(pubKey, data, {sessionId, transport})). Used by `Pod`
   *  to surface a pod-level message bus on top of per-transport
   *  inbound bytes. */
  #dataListeners = new Set()

  /** For each session, the messages that are sent in pieces. @type {WeakMap<object, LargeMessages>} */
  #large = new WeakMap()

  /** @type {Function|null} bound peer connect listener for cleanup */
  #boundPeerConnect = null

  /** @type {Function|null} bound peer disconnect listener for cleanup */
  #boundPeerDisconnect = null

  /**
   * @param {object} opts
   * @param {import('@johnhenry/browsermesh-core').IdentityWallet} opts.wallet
   * @param {import('./peer-registry.mjs').PeerRegistry} opts.registry
   * @param {import('@johnhenry/browsermesh-discovery').DiscoveryManager} [opts.discovery]
   * @param {import('@johnhenry/browsermesh-transport').MeshTransportNegotiator} [opts.transportNegotiator]
   * @param {import('./audit.mjs').AuditChain} [opts.auditChain]
   * @param {Function} [opts.onLog]
   */
  constructor({ wallet, registry, discovery, transportNegotiator, auditChain, onLog }) {
    if (!wallet) {
      throw new Error('wallet is required')
    }
    if (!registry) {
      throw new Error('registry is required')
    }

    this.#wallet = wallet
    this.#registry = registry
    this.#discovery = discovery || null
    this.#transportNeg = transportNegotiator || null
    this.#auditChain = auditChain || null
    this.#onLog = onLog || (() => {})
  }

  // -----------------------------------------------------------------------
  // Lifecycle
  // -----------------------------------------------------------------------

  /**
   * Boot the peer node. Creates a default identity if none exist,
   * starts discovery, and transitions to 'running'.
   *
   * @param {object} [opts]
   * @param {string} [opts.label='default'] - Label for auto-created identity
   * @param {boolean} [opts.skipDiscovery=false] - Skip starting discovery
   * @returns {Promise<void>}
   */
  async boot(opts = {}) {
    if (this.#state === 'running') {
      throw new Error('PeerNode is already running')
    }
    if (this.#state === 'booting') {
      throw new Error('PeerNode is already booting')
    }
    if (this.#state === 'shutting_down') {
      throw new Error('PeerNode is shutting down')
    }

    this.#state = 'booting'
    this.#onLog('peer-node:boot:start', { state: this.#state })

    try {
      // Ensure at least one identity exists
      const identities = this.#wallet.listIdentities()
      if (identities.length === 0) {
        const label = opts.label || 'default'
        await this.#wallet.createIdentity(label)
        this.#onLog('peer-node:identity:auto-created', { label })
      }

      // Start discovery if available and not skipped
      if (this.#discovery && !opts.skipDiscovery) {
        await this.#discovery.start()
        this.#onLog('peer-node:discovery:started', {})
      }

      // Wire registry events to our event bus (store refs for cleanup)
      this.#boundPeerConnect = (peer) => { this.#emit('peer:connect', peer) } // emitted for future extension hooks
      this.#boundPeerDisconnect = (peer) => { this.#emit('peer:disconnect', peer) } // emitted for future extension hooks
      this.#registry.onPeerConnect(this.#boundPeerConnect)
      this.#registry.onPeerDisconnect(this.#boundPeerDisconnect)

      // Transition to running
      this.#state = 'running'
      this.#onLog('peer-node:boot:complete', { podId: this.podId })

      // Log boot to audit chain
      await this.#audit('peer-node:boot', {
        podId: this.podId,
        timestamp: Date.now(),
      })

      this.#emit('boot', { podId: this.podId })
    } catch (err) {
      this.#state = 'stopped'
      this.#onLog('peer-node:boot:failed', { error: err.message })
      throw err
    }
  }

  /**
   * Shut down the peer node. Stops discovery, disconnects all peers,
   * cleans up sessions, and transitions to 'stopped'.
   *
   * @returns {Promise<void>}
   */
  async shutdown() {
    if (this.#state === 'stopped') {
      return
    }
    if (this.#state === 'shutting_down') {
      throw new Error('PeerNode is already shutting down')
    }

    const previousState = this.#state
    this.#state = 'shutting_down'
    this.#onLog('peer-node:shutdown:start', { previousState })

    try {
      // Stop discovery
      if (this.#discovery) {
        await this.#discovery.stop()
        this.#onLog('peer-node:discovery:stopped', {})
      }

      // Remove registry event listeners to prevent accumulation on re-boot
      if (this.#boundPeerConnect && this.#registry.offPeerConnect) {
        this.#registry.offPeerConnect(this.#boundPeerConnect)
      }
      if (this.#boundPeerDisconnect && this.#registry.offPeerDisconnect) {
        this.#registry.offPeerDisconnect(this.#boundPeerDisconnect)
      }
      this.#boundPeerConnect = null
      this.#boundPeerDisconnect = null

      // Disconnect all peers
      this.#registry.disconnectAll()

      // Clear all sessions
      for (const session of this.#sessions.values()) {
        session.state = 'removed'
        this.#large.get(session)?.reset()
      }
      this.#sessions.clear()

      // Log shutdown to audit chain
      await this.#audit('peer-node:shutdown', {
        podId: this.podId,
        timestamp: Date.now(),
      })

      this.#state = 'stopped'
      this.#onLog('peer-node:shutdown:complete', {})
      this.#emit('shutdown', { podId: this.podId })
    } catch (err) {
      // Force stopped even on error
      this.#state = 'stopped'
      this.#onLog('peer-node:shutdown:error', { error: err.message })
      throw err
    }
  }

  /**
   * Current lifecycle state.
   *
   * @returns {'stopped'|'booting'|'running'|'shutting_down'}
   */
  get state() {
    return this.#state
  }

  // -----------------------------------------------------------------------
  // Identity shortcuts
  // -----------------------------------------------------------------------

  /**
   * The default identity's podId, or null if no identities exist.
   *
   * @returns {string|null}
   */
  get podId() {
    const def = this.#wallet.getDefault()
    return def ? def.podId : null
  }

  /**
   * The identity wallet.
   *
   * @returns {import('@johnhenry/browsermesh-core').IdentityWallet}
   */
  get wallet() {
    return this.#wallet
  }

  // -----------------------------------------------------------------------
  // Registry shortcuts
  // -----------------------------------------------------------------------

  /**
   * The peer registry.
   *
   * @returns {import('./peer-registry.mjs').PeerRegistry}
   */
  get registry() {
    return this.#registry
  }

  /**
   * Add a peer to the registry.
   *
   * @param {string} pubKey - Peer fingerprint / public key hash
   * @param {string} [label] - Human-readable name
   * @param {string[]} [caps] - Initial capability scopes
   * @returns {import('@johnhenry/browsermesh-core').PeerState}
   */
  addPeer(pubKey, label, caps) {
    this.#ensureRunning('addPeer')
    const peer = this.#registry.addPeer(pubKey, label, caps)
    this.#onLog('peer-node:peer:add', { pubKey, label })
    return peer
  }

  /**
   * Remove a peer from the registry and clean up its sessions.
   *
   * @param {string} pubKey
   * @returns {boolean} true if the peer existed
   */
  removePeer(pubKey) {
    this.#ensureRunning('removePeer')

    // Remove any sessions associated with this peer
    for (const [sessionId, session] of this.#sessions) {
      if (session.pubKey === pubKey) {
        session.state = 'removed' // the transport stays open
        this.#large.get(session)?.reset()
        this.#sessions.delete(sessionId)
      }
    }

    const removed = this.#registry.removePeer(pubKey)
    if (removed) {
      this.#onLog('peer-node:peer:remove', { pubKey })
    }
    return removed
  }

  /**
   * List peers, optionally filtered.
   *
   * @param {object} [filter]
   * @param {string} [filter.status]
   * @param {number} [filter.minTrust]
   * @returns {import('@johnhenry/browsermesh-core').PeerState[]}
   */
  listPeers(filter) {
    return this.#registry.listPeers(filter)
  }

  // -----------------------------------------------------------------------
  // Connection management
  // -----------------------------------------------------------------------

  /**
   * Connect to a peer using the transport negotiator (if available)
   * or falling back to direct registry connection.
   *
   * Creates a session entry and logs the connection to the audit chain.
   *
   * @param {string} pubKey - Peer fingerprint / public key hash
   * @param {object} [endpoints] - Map of transport type -> endpoint string
   * @param {object} [auth] - Auth credentials for transport negotiation.
   *   `auth.connectionId` (issue #116), if present, both (a) is threaded
   *   through to `transportNegotiator.negotiate(endpoints, auth)` -- for the
   *   `'webrtc'` adapter (`webrtc-negotiator.mjs`) this opens a fully
   *   independent `RTCPeerConnection` to a peer already connected to under a
   *   different `connectionId` -- and (b) tags the resulting session, so
   *   `sendTo()`/`hasActiveSession()` can address it specifically afterward.
   *   Omit it to get (or add another anonymous session sharing) the peer's
   *   `DEFAULT_CONNECTION_ID` session, exactly as before this was added.
   * @returns {Promise<object>} Session info (includes `connectionId`). When the negotiation fails, a session with `transport: null`.
   * @throws {Error} `code: 'CONNECTION_CLOSED_EARLY'`: a WebRTC connection was made and closed before it was open: the peer refused it,
   *   or did not prove its identity (`bindingFailure` says why, else it is `null`). No session stays then.
   */
  async connectToPeer(pubKey, endpoints, auth) {
    this.#ensureRunning('connectToPeer')

    let transport = null
    let transportType = null
    const connectionId = auth?.connectionId ?? DEFAULT_CONNECTION_ID

    // Try transport negotiation if we have a negotiator and endpoints
    if (this.#transportNeg && endpoints && Object.keys(endpoints).length > 0) {
      const dial = { pubKey, connectionId, closedEarly: null }
      this.#dials.add(dial)
      try {
        transport = await this.#transportNeg.negotiate(endpoints, auth)
        transportType = transport.type
        this.#onLog('peer-node:transport:negotiated', { pubKey, type: transportType })
      } catch (err) {
        this.#onLog('peer-node:transport:negotiation-failed', {
          pubKey,
          error: err.message,
        })
        // A negotiator told to require one transport (`require: 'wsh'`) must
        // never fall through to a session on something else.
        if (this.#transportNeg.required) throw err
        // Neither to one with a peer that was reached and is gone again: nothing would ever end it.
        if (dial.closedEarly) {
          this.#dropWithoutTransport(pubKey, connectionId)
          if (!this.hasActiveSession(pubKey)) this.#registry.disconnect(pubKey)
          throw dial.closedEarly
        }
        // Fall through to direct registry connection
      } finally {
        this.#dials.delete(dial)
      }
    }

    // Connect through the registry
    const connectOpts = {}
    if (transportType) connectOpts.transport = transportType
    if (endpoints) {
      // Use the first available endpoint as a fallback
      const firstEndpoint = Object.values(endpoints)[0]
      if (firstEndpoint) connectOpts.endpoint = firstEndpoint
    }

    // Connect and create the session (and wire its inbound data fan-out)
    // via the same helper `adoptIncomingSession()` uses for the callee side,
    // so both sides of a connection end up with identically-shaped
    // bookkeeping.
    const session = this.#openSession('connectToPeer', pubKey, transportType, transport, { connectionId, connectOpts })

    this.#onLog('peer-node:session:created', {
      sessionId: session.sessionId,
      pubKey,
      transport: transportType,
    })

    // Log to audit chain
    await this.#audit('peer-node:connect', {
      sessionId: session.sessionId,
      pubKey,
      transport: transportType,
    })

    return this.#infoOf(session)
  }

  /**
   * Adopt a `PeerNode`-level session for a transport connection this node
   * did not initiate itself -- the callee side of an inbound connection
   * (e.g. a WebRTC peer that only ever answered an offer, and never called
   * `connectToPeer()`).
   *
   * `connectToPeer()` is the only place that used to create session
   * bookkeeping (the entry in `#sessions`, and the inbound-data fan-out
   * `onIncomingData()` subscribers rely on), which meant a peer that was
   * only ever connected *to* had a live, open transport (visible e.g. via
   * `node.meshManager.getConnection(remotePodId)`) but no `PeerNode`-level
   * session -- `sendTo()` would throw "no active session" and its inbound
   * bytes never reached `onIncomingData()` subscribers. This method gives
   * the callee side the same session bookkeeping the caller side already
   * got, so `sendTo()` / `hasActiveSession()` / `onIncomingData()` all work
   * symmetrically regardless of which side dialed.
   *
   * Intended to be called by transport-negotiator adapter factories (see
   * `webrtc-negotiator.mjs`'s `onIncomingConnection` hook), not directly by
   * application code.
   *
   * **Who the peer is.** This method takes `pubKey` as given and proves
   * nothing. To get a peer that has proven its key, use `createMeshNode()`:
   * its WebRTC negotiator lets both sides sign for the connection, and closes
   * it if the proof is missing or wrong (unless `webrtcAllowUnboundPeers` is
   * set). A bare `WebRTCTransport` from
   * `HandshakeCoordinator` has no such proof. `pubKey` is then only the id
   * that the signalling server gives for the peer, and every message is
   * delivered under it. Pass one in only if you trust that server to check
   * ids, or check the peer yourself first.
   *
   * @param {string} pubKey - Remote peer's fingerprint / public key hash
   * @param {object} transportInstance - An already-open MeshTransport-shaped
   *   object: must implement `send(data)`, should implement `onMessage(cb)`,
   *   `onClose(cb)` and `onError(cb)`, or `on(event, cb)` as `WebRTCTransport` does.
   * @param {string} transportType - e.g. `'webrtc'`
   * @param {object} [opts]
   * @param {string} [opts.connectionId] - Which of possibly-several
   *   independent connections to `pubKey` this is (issue #116); see
   *   `connectToPeer()`'s `auth.connectionId` doc. Defaults to
   *   `DEFAULT_CONNECTION_ID`. `webrtc-negotiator.mjs`'s
   *   `onIncomingConnection` hook passes through whichever connectionId the
   *   inbound offer carried.
   * @param {boolean} [opts.restarted] - The peer started over on a connection this node held open (the negotiator saw an
   *   offer for it): emits `peer:transport-restart` `{ pubKey, sessionId, transport, connectionId }`, which a channel
   *   link to that peer follows by ending.
   * @param {boolean} [opts.identityProven] - What the session says as `identityProven` (see `getSession()`), if you have checked
   *   the peer yourself. Without it the transport says it: `true` if its `provenPodId` is `pubKey`.
   * @throws {Error} If the transport is closed already, or throws while this node starts to listen to it. No session stays then.
   * @returns {Promise<object>} Session info (same shape as `connectToPeer()`'s)
   */
  async adoptIncomingSession(pubKey, transportInstance, transportType, { connectionId = DEFAULT_CONNECTION_ID, restarted = false, identityProven } = {}) {
    this.#ensureRunning('adoptIncomingSession')
    if (!pubKey || typeof pubKey !== 'string') {
      throw new Error('adoptIncomingSession: pubKey is required')
    }
    if (!transportInstance || typeof transportInstance.send !== 'function') {
      throw new Error('adoptIncomingSession: transportInstance must implement send(data)')
    }

    const session = this.#openSession('adoptIncomingSession', pubKey, transportType, transportInstance, { connectionId, identityProven, connectOpts: { transport: transportType } })

    this.#onLog('peer-node:session:adopted', {
      sessionId: session.sessionId,
      pubKey,
      transport: transportType,
    })

    // The peer started over on the connection this node held open: whatever ran over the old one (a mesh-channel link) is over.
    if (restarted) this.#large.get(session).reset()
    if (restarted) this.#emit('peer:transport-restart', { pubKey, sessionId: session.sessionId, transport: transportType, connectionId })

    await this.#audit('peer-node:connect', {
      sessionId: session.sessionId,
      pubKey,
      transport: transportType,
      direction: 'inbound',
    })

    return this.#infoOf(session)
  }

  /**
   * Mark the peer as connected and create its session. A transport that is closed already, or that throws while this node starts to
   * listen to it, gives an error and leaves neither.
   */
  #openSession(caller, pubKey, transportType, transportInstance, { connectionId, identityProven, connectOpts }) {
    if (transportInstance?.state === 'closed') {
      throw Object.assign(new Error(`${caller}: the transport to ${pubKey} is closed already`), { code: 'CONNECTION_CLOSED_EARLY', bindingFailure: null })
    }
    const before = this.#registry.getPeer?.(pubKey)?.status
    this.#registry.connect(pubKey, connectOpts)
    try {
      const session = this.#createSession(pubKey, transportType, transportInstance, connectionId)
      if (typeof identityProven === 'boolean') session.identityProven = identityProven
      return session
    } catch (err) {
      if (before !== 'connected' && !this.hasActiveSession(pubKey)) this.#registry.disconnect(pubKey)
      throw err
    }
  }

  /** What the outside sees of a session. */
  #infoOf(session) {
    return { ...session, identityProven: this.#isProven(session), transportInstance: undefined }
  }

  /** Read each time: a WebRTC peer that starts over on the same connection has to prove its key again. */
  #isProven({ pubKey, identityProven, transportInstance }) {
    return identityProven ?? (typeof pubKey === 'string' && transportInstance?.provenPodId === pubKey)
  }

  /**
   * Shared session-bookkeeping helper for both `connectToPeer()` (caller
   * side) and `adoptIncomingSession()` (callee side): creates the
   * `#sessions` entry and wires inbound data fan-out to `onIncomingData()`
   * subscribers -- this is what backs `Pod.onMessage` so workspace
   * consumers can route incoming sync/deploy envelopes by `envelope.type`.
   *
   * @param {string} pubKey
   * @param {string|null} transportType
   * @param {object|null} transportInstance
   * @param {string} [connectionId] - Defaults to `DEFAULT_CONNECTION_ID`.
   * @returns {object} The new session entry (includes `transportInstance`;
   *   callers strip it before returning to their own caller)
   */
  #createSession(pubKey, transportType, transportInstance, connectionId = DEFAULT_CONNECTION_ID) {
    // One transport object is one session. A peer that starts over on the connection it already had (a fresh offer
    // swaps the connection underneath, the transport object stays) is handed to this method again: a second session
    // would register a second inbound listener on the same transport and deliver every message to the node twice.
    if (transportInstance) {
      for (const s of this.#sessions.values()) {
        if (s.transportInstance === transportInstance && s.pubKey === pubKey && s.state === 'active') {
          s.connectedAt = Date.now()
          return s
        }
      }
      // A session that an earlier, failed negotiation left without a transport is replaced by this one, and ends with it.
      this.#dropWithoutTransport(pubKey, connectionId)
    }
    const sessionId = crypto.randomUUID()
    const session = {
      sessionId,
      pubKey,
      connectionId,
      transport: transportType,
      transportInstance,
      connectedAt: Date.now(),
      state: 'active',
    }
    const other = [...this.#sessions.values()].find((s) => s.pubKey === pubKey && this.#large.has(s))
    this.#large.set(session, new LargeMessages({
      budget: this.#large.get(other)?.budget ?? new LargeMessageBudget(),
      send: (frame, channel) => (session.state === 'active' && transportInstance ? this.#handOver(session, frame, channel) : Promise.reject(new Error('the session has ended'))),
      deliver: (data) => {
        // As the transport hands over a message that came whole: a WebRTC connection has parsed it.
        if (typeof data === 'string' && transportType === 'webrtc') try { data = JSON.parse(data) } catch { /* it is text */ }
        this.#deliver(session, data)
      },
    }))
    this.#sessions.set(sessionId, session)
    try {
      this.#listenTo(session)
    } catch (err) {
      // The listeners that were set stay on the transport, and say nothing for a session that is closed.
      session.state = 'closed'
      this.#sessions.delete(sessionId)
      throw err
    }
    return session
  }

  /** Forget the sessions of this connection that have no transport: there is one now, or there was one and it is closed. */
  #dropWithoutTransport(pubKey, connectionId) {
    for (const [sessionId, session] of this.#sessions) {
      if (session.pubKey !== pubKey || session.connectionId !== connectionId || session.transportInstance) continue
      session.state = 'closed'
      this.#sessions.delete(sessionId)
    }
  }

  /** Hand a message of the peer to everybody who listens. */
  #deliver(session, data) {
    if (session.state !== 'active') return
    const { sessionId, pubKey, connectionId, transport } = session
    for (const cb of this.#dataListeners) {
      try { cb(pubKey, data, { sessionId, transport, connectionId, identityProven: this.#isProven(session) }) }
      catch (err) { this.#onLog('peer-node:data-listener-error', { error: err?.message || String(err) }) }
    }
  }

  /** Hand one message to the transport of the session. */
  #handOver({ transportInstance }, data, channel) {
    return channel === undefined ? transportInstance.send(data) : transportInstance.send(data, { channel })
  }

  /** Set the listeners of a new session on its transport. */
  #listenTo(session) {
    const { sessionId, pubKey, connectionId, transport: transportType, transportInstance } = session

    // A `WebRTCTransport` or `WebSocketTransport` used without an adapter (for example from `HandshakeCoordinator`) has `on(event, cb)`
    // instead of `onMessage()`, `onClose()` and `onError()`.
    const bare = typeof transportInstance?.on === 'function' && !['onMessage', 'onClose', 'onError'].some((m) => typeof transportInstance[m] === 'function')
    const listen = (method, event, cb) => {
      if (typeof transportInstance?.[method] === 'function') transportInstance[method](cb)
      else if (bare) transportInstance.on(event, cb)
    }

    // The listeners stay on the transport when the session ends, so each looks at the session first: the transport may still
    // deliver something, or be adopted again as a new session with listeners of its own. A close is announced once also for a
    // session that this node ended before its transport closed (`'removed'`): a channel link to the peer ends with it.
    listen('onMessage', 'message', (data) => {
      if (session.state !== 'active') return
      const frame = largeFrame(data)
      if (frame) this.#large.get(session).receive(frame)
      else this.#deliver(session, data)
    })

    // Bonus wiring for issue #110: surface a transport's own native
    // close/error signal (e.g. WebRTC's connectionState -- see
    // WebRTCTransportAdapter's onClose()/onError() in
    // @johnhenry/browsermesh-transport's webrtc.mjs, which both ultimately
    // derive from RTCPeerConnection.connectionState -- but this is generic
    // duck-typing against MeshTransport's onClose()/onError(), not
    // webrtc-specific) as a PeerNode-level event, the same way onMessage()
    // is already fanned out above. Before this, nothing in this file ever
    // called onError()/onClose() on a session's transportInstance -- a
    // transport reporting itself dead had no path to PeerNode at all.
    // mesh-keepalive.mjs (issue #110) listens for these as a stronger,
    // immediate complement to its own ping/pong liveness probing.
    listen('onClose', 'close', () => {
      this.#large.get(session).reset() // also for a link that is dialled again: pieces were lost with it
      if (session.state === 'closed') return
      // A session lives as long as its transport: once a transport that is finished (`state` is `'closed'`: a WebRTC
      // connection that closed does not come back) says it closed, the session is no longer active (`hasActiveSession`
      // and `sendTo` stop counting it). A transport that reports a drop and then redials itself (a wsh link) is not
      // finished, and neither is one that does not say: its session stays, as before.
      if (transportInstance.state === 'closed') {
        session.state = 'closed'
        this.#sessions.delete(sessionId)
      }
      this.#emit('peer:transport-close', { pubKey, sessionId, transport: transportType })
    })
    listen('onError', 'error', (err) => {
      if (session.state !== 'active') return
      this.#emit('peer:transport-error', { pubKey, sessionId, transport: transportType, error: err?.message || String(err) })
    })
  }

  /**
   * Send raw bytes/data to a connected peer via its current transport
   * session, and calls `transport.send(data)`.
   *
   * Without `opts.connectionId`, looks up the most recently-created active
   * session for the given pubKey -- exactly the pre-#116 behavior, which
   * is unambiguous as long as a peer has at most one session (still true
   * unless a caller deliberately opened another one via `connectToPeer()`'s
   * or `adoptIncomingSession()`'s `connectionId`). With multiple sessions
   * per pubKey, pass `opts.connectionId` to target one specifically.
   *
   * Throws when no matching active session exists for the peer (caller
   * should either connect first or surface the error to the user).
   *
   * @param {string} pubKey - Peer fingerprint / public key hash
   * @param {*} data - Wire payload to send. Format is transport-defined;
   *   typical callers stringify a JSON envelope first.
   * @param {object} [opts]
   * @param {string} [opts.connectionId] - Target this specific connection's
   *   session (issue #116) rather than "most recently created".
   * @param {string} [opts.channel] - Which of the transport's data
   *   channels to send on. Besides 'control' and 'bulk' this may be the name of
   *   a channel opened with `transport.openChannel(name)` (#115); a name the
   *   session's transport has not opened throws a `TypeError`. Omit (or pass `'control'`) for the ordered control
   *   lane; `'bulk'` selects the second, unordered `mesh-bulk` channel, so
   *   large payloads (file/torrent chunks) cannot queue in front of control
   *   traffic. Passed through as `transport.send(data, { channel })` only
   *   when given; a transport with no bulk lane ignores it (the WebRTC
   *   transport falls back to its control channel when the bulk channel is
   *   not open). Any other value throws a `TypeError`.
   * @returns {Promise<void>} Resolves when the underlying transport
   *   has accepted the send (transport-defined; some are fire-and-
   *   forget, others await an ack).
   *
   * A message that is too large for the link (more than 262,144 bytes over
   * WebRTC, 1 MiB over wsh) is sent in pieces, up to 4 MiB, if the node of the
   * peer reads them; it arrives there as one. The promise resolves when the
   * peer has all of it, and rejects with the `code` `MESSAGE_TOO_LARGE` above
   * 4 MiB, or `LARGE_MESSAGE_LOST` if the peer did not take it or the session
   * ended. A peer on an earlier release is sent no pieces, and the promise
   * rejects with the error of the link, the first time after 5 s. Smaller
   * messages that are sent meanwhile arrive before the large one.
   *
   * @example
   *   await peerNode.sendTo('podid_abc', JSON.stringify({ type: 'ping' }));
   */
  async sendTo(pubKey, data, { connectionId, channel } = {}) {
    this.#ensureRunning('sendTo');
    if (channel !== undefined && channel !== 'control' && channel !== 'bulk' && !isChannelName(channel)) {
      throw new TypeError(`PeerNode.sendTo: unknown channel ${JSON.stringify(channel)} (expected 'control', 'bulk' or a named channel)`);
    }
    let session = null;
    for (const [, s] of this.#sessions) {
      if (s.pubKey !== pubKey || s.state !== 'active') continue;
      if (connectionId !== undefined && s.connectionId !== connectionId) continue;
      // Prefer the most recently-created active (matching) session. One without a transport, which a dial that failed leaves,
      // does not come before one that can send (#715).
      if (!session || (s.transportInstance ? !session.transportInstance || (s.connectedAt || 0) > (session.connectedAt || 0) : !session.transportInstance && (s.connectedAt || 0) > (session.connectedAt || 0))) session = s;
    }
    if (!session) {
      throw new Error(`PeerNode.sendTo: no active session for pubKey ${pubKey}`);
    }
    if (!session.transportInstance || typeof session.transportInstance.send !== 'function') {
      throw new Error(`PeerNode.sendTo: session for ${pubKey} has no transport.send`);
    }
    if (channel !== undefined && channel !== 'control' && channel !== 'bulk') {
      // A named channel (#115) must have been opened on this session's transport.
      const open = session.transportInstance.channels;
      if (!Array.isArray(open) || !open.includes(channel)) {
        throw new TypeError(`PeerNode.sendTo: unknown channel ${JSON.stringify(channel)} for ${pubKey} (open it with transport.openChannel())`);
      }
    }
    const large = tooLargeFor(session.transport, data);
    // A peer that cannot read pieces: the link says that the message is too large, as it always did.
    if (large && await this.#large.get(session).send(large, channel)) return undefined;
    return this.#handOver(session, data, channel);
  }

  /**
   * Send `data` to every connected peer (one active session per peer, the
   * most recently created one -- the same session `sendTo(pubKey, data)`
   * would pick), fanning out through `sendTo()` so each send gets the same
   * session selection, `channel` handling and error behaviour as a direct
   * one.
   *
   * Errors are collected, never thrown: one dead peer must not stop the
   * message reaching the others. A peer whose send throws or rejects is
   * reported in `failed` and the rest carry on.
   *
   * Emits a `'broadcast'` event (payload: the result object) after the
   * fan-out settles.
   *
   * @param {*} data - Wire payload, exactly as for `sendTo()`.
   * @param {object} [opts]
   * @param {'control'|'bulk'} [opts.channel] - As for `sendTo()`.
   * @param {string[]|Set<string>|((pubKey: string) => boolean)} [opts.exclude]
   *   Peers to skip: a list/Set of pubKeys, or a predicate returning true to
   *   skip. (A node never has a session with itself, so there is no need to
   *   exclude yourself.)
   * @param {number} [opts.concurrency=8] - Max sends in flight at once.
   *   `1` sends strictly one after another.
   * @returns {Promise<{ sent: string[], failed: { pubKey: string, error: string }[] }>}
   *   `sent` lists the pubKeys whose send resolved, `failed` those whose send
   *   threw or rejected. Both are in session order. With no connected peers
   *   both are empty (not an error).
   *
   * @example
   *   const { sent, failed } = await peerNode.broadcast({ type: 'hello' })
   */
  async broadcast(data, { channel, exclude, concurrency = 8 } = {}) {
    this.#ensureRunning('broadcast');
    if (channel !== undefined && channel !== 'control' && channel !== 'bulk' && !isChannelName(channel)) {
      throw new TypeError(`PeerNode.broadcast: unknown channel ${JSON.stringify(channel)} (expected 'control', 'bulk' or a named channel)`);
    }
    const skip = typeof exclude === 'function'
      ? exclude
      : (() => { const set = new Set(exclude || []); return (pk) => set.has(pk); })();

    // One target per peer, in first-session order, however many sessions it has.
    const targets = [];
    const seen = new Set();
    for (const s of this.#sessions.values()) {
      if (s.state !== 'active' || seen.has(s.pubKey)) continue;
      if (!s.transportInstance || typeof s.transportInstance.send !== 'function') continue;
      seen.add(s.pubKey);
      if (skip(s.pubKey)) continue;
      targets.push(s.pubKey);
    }

    const outcome = new Map();
    const limit = Math.max(1, Math.floor(Number(concurrency)) || 1);
    let next = 0;
    const worker = async () => {
      while (next < targets.length) {
        const pubKey = targets[next++];
        try {
          await this.sendTo(pubKey, data, channel === undefined ? undefined : { channel });
          outcome.set(pubKey, null);
        } catch (err) {
          outcome.set(pubKey, err?.message || String(err));
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, targets.length) }, worker));

    const result = { sent: [], failed: [] };
    for (const pubKey of targets) {
      const error = outcome.get(pubKey);
      if (error === null) result.sent.push(pubKey);
      else result.failed.push({ pubKey, error });
    }
    this.#emit('broadcast', result);
    return result;
  }

  /**
   * Subscribe to raw incoming data from any session. The callback
   * receives `(pubKey, data, {sessionId, transport, connectionId, identityProven})`,
   * see `getSession()` for `identityProven`. Used by
   * `Pod.onMessage` to fan an envelope-level dispatch on
   * top of per-transport bytes. Returns an unsubscribe function.
   *
   * @param {(pubKey:string, data:any, meta:{sessionId:string, transport:string, connectionId:string, identityProven:boolean}) => void} cb
   * @returns {() => void}
   */
  onIncomingData(cb) {
    if (typeof cb !== 'function') return () => {}
    this.#dataListeners.add(cb)
    return () => this.#dataListeners.delete(cb)
  }

  /**
   * Whether the peer has an active session ready for `sendTo`.
   *
   * @param {string} pubKey
   * @param {object} [opts]
   * @param {string} [opts.connectionId] - If given, check that specific
   *   connection's session (issue #116) rather than "any session".
   * @returns {boolean}
   */
  hasActiveSession(pubKey, { connectionId } = {}) {
    for (const [, s] of this.#sessions) {
      if (s.pubKey !== pubKey || s.state !== 'active') continue;
      if (connectionId !== undefined && s.connectionId !== connectionId) continue;
      return true;
    }
    return false;
  }

  /**
   * List every session for a peer (issue #116) -- e.g. to discover what
   * `connectionId`s are currently live before addressing one via `sendTo()`.
   *
   * @param {string} pubKey
   * @returns {object[]} Session info array (without transport instances),
   *   most-recently-created first.
   */
  sessionsFor(pubKey) {
    return [...this.#sessions.values()]
      .filter((s) => s.pubKey === pubKey)
      .sort((a, b) => (b.connectedAt || 0) - (a.connectedAt || 0))
      .map((s) => this.#infoOf(s));
  }

  /**
   * Disconnect a peer and clean up its sessions.
   *
   * @param {string} pubKey
   */
  disconnectPeer(pubKey) {
    this.#ensureRunning('disconnectPeer')

    // Close transport instances and remove sessions for this peer
    for (const [sessionId, session] of this.#sessions) {
      if (session.pubKey === pubKey) {
        if (session.transportInstance && typeof session.transportInstance.close === 'function') {
          try {
            session.transportInstance.close()
          } catch {
            // Swallow close errors
          }
        }
        if (session.state === 'active') session.state = 'removed' // it says later that it has closed
        this.#large.get(session)?.reset()
        this.#sessions.delete(sessionId)
        this.#onLog('peer-node:session:closed', { sessionId, pubKey })
      }
    }

    this.#registry.disconnect(pubKey)
    this.#onLog('peer-node:peer:disconnect', { pubKey })
  }

  // -----------------------------------------------------------------------
  // Session tracking
  // -----------------------------------------------------------------------

  /**
   * Get a session by ID.
   *
   * `identityProven` says whether the peer has proven the key behind
   * `pubKey` on this session's transport: `true` for a WebRTC connection of
   * `createMeshNode()` whose peer has signed for it, and for a wsh link;
   * `false` when only signalling names the peer, or the transport does not
   * say. It informs only: nothing is refused because of it.
   *
   * @param {string} sessionId
   * @returns {object|null} Session info (without transport instance)
   */
  getSession(sessionId) {
    const session = this.#sessions.get(sessionId)
    if (!session) return null
    return this.#infoOf(session)
  }

  /**
   * List all active sessions.
   *
   * @returns {object[]} Session info array (without transport instances)
   */
  listSessions() {
    const result = []
    for (const session of this.#sessions.values()) {
      result.push(this.#infoOf(session))
    }
    return result
  }

  // -----------------------------------------------------------------------
  // Discovery
  // -----------------------------------------------------------------------

  /**
   * Announce this node to the mesh network via discovery.
   * No-op if discovery is not configured.
   *
   * @returns {Promise<void>}
   */
  async announce() {
    this.#ensureRunning('announce')

    if (!this.#discovery) {
      this.#onLog('peer-node:announce:skip', { reason: 'no discovery manager' })
      return
    }

    await this.#discovery.announce()
    this.#onLog('peer-node:announce:complete', { podId: this.podId })
  }

  /**
   * Discover peers on the mesh network.
   * Returns an empty array if discovery is not configured.
   *
   * @param {object} [filter]
   * @param {string[]} [filter.capabilities] - Required capabilities
   * @returns {Promise<import('@johnhenry/browsermesh-discovery').DiscoveryRecord[]>}
   */
  async discover(filter) {
    this.#ensureRunning('discover')

    if (!this.#discovery) {
      this.#onLog('peer-node:discover:skip', { reason: 'no discovery manager' })
      return []
    }

    const records = await this.#discovery.discover(filter)
    this.#onLog('peer-node:discover:complete', { count: records.length })
    return records
  }

  // -----------------------------------------------------------------------
  // Audit
  // -----------------------------------------------------------------------

  /**
   * Log an action to the audit chain.
   * No-op if audit chain is not configured.
   *
   * @param {string} operation - Operation name
   * @param {*} data - Arbitrary payload
   * @returns {Promise<void>}
   */
  async logAction(operation, data) {
    await this.#audit(operation, data)
  }

  /**
   * Get all audit entries.
   * Returns an empty array if audit chain is not configured.
   *
   * @returns {import('./audit.mjs').AuditEntry[]}
   */
  getAuditEntries() {
    if (!this.#auditChain) return []
    return [...this.#auditChain.entries()]
  }

  // -----------------------------------------------------------------------
  // Events
  // -----------------------------------------------------------------------

  /**
   * Register a callback for a node event.
   *
   * Supported events:
   *   - 'peer:connect'         — fired when a peer connects
   *   - 'peer:disconnect'      — fired when a peer disconnects
   *   - 'peer:transport-close' — fired when a session's transportInstance
   *     reports itself closed via its own onClose() (duck-typed against
   *     MeshTransport -- e.g. WebRTC's connectionState going
   *     failed/disconnected/closed). Payload: `{pubKey, sessionId, transport}`.
   *     Only fires for transports that implement onClose() or
   *     on('close'); a no-op for those that don't. See issue #110.
   *   - 'peer:transport-error' — same, for onError() or on('error'). Payload:
   *     `{pubKey, sessionId, transport, error}`.
   *   - 'peer:binding-failed' — a transport connection was closed because the
   *     peer did not prove the identity it claimed.
   *     Payload: `{pubKey, transport, connectionId, reason}`.
   *   - 'broadcast'       — fired after a `broadcast()` fan-out settles.
   *     Payload: `{sent, failed}` (see `broadcast()`).
   *   - 'boot'            — fired after successful boot
   *   - 'shutdown'        — fired after shutdown
   *
   * @param {string} event
   * @param {Function} cb
   */
  on(event, cb) {
    if (typeof cb !== 'function') {
      throw new Error('Callback must be a function')
    }
    if (!this.#listeners.has(event)) {
      this.#listeners.set(event, new Set())
    }
    this.#listeners.get(event).add(cb)
  }

  /**
   * Announce that a transport connection to a peer was closed because the peer did not prove the identity
   * it claimed (event `peer:binding-failed`, payload `{ pubKey, transport, connectionId, reason }`). Called by
   * the transport adapters (`webrtc-negotiator.mjs`); not for application code.
   *
   * @param {string} pubKey
   * @param {{ transport: string, connectionId?: string, reason: string }} detail
   */
  reportBindingFailure(pubKey, { transport, connectionId, reason }) {
    this.#onLog('peer-node:binding-failed', { pubKey, transport, connectionId, reason })
    this.#emit('peer:binding-failed', { pubKey, transport, connectionId, reason })
  }

  /**
   * Say that a connection which `connectToPeer()` is making was closed before it was open: it then rejects with `error` if no
   * other transport works, instead of leaving a session without a transport. Called by the transport adapters
   * (`webrtc-negotiator.mjs`), as a negotiator passes on only the text of an error; not for application code.
   *
   * @param {string} pubKey
   * @param {{ connectionId?: string, error: Error }} detail
   */
  reportClosedEarly(pubKey, { connectionId = DEFAULT_CONNECTION_ID, error }) {
    for (const dial of this.#dials) if (dial.pubKey === pubKey && dial.connectionId === connectionId) dial.closedEarly = error
  }

  /**
   * Remove a callback for a node event.
   *
   * @param {string} event
   * @param {Function} cb
   */
  off(event, cb) {
    const cbs = this.#listeners.get(event)
    if (cbs) {
      cbs.delete(cb)
      if (cbs.size === 0) {
        this.#listeners.delete(event)
      }
    }
  }

  // -----------------------------------------------------------------------
  // Persistence
  // -----------------------------------------------------------------------

  /**
   * Serialize the PeerNode state to a JSON-safe object.
   * Includes wallet, registry, discovery, audit, and session data.
   *
   * @returns {object}
   */
  toJSON() {
    const sessions = []
    for (const session of this.#sessions.values()) {
      sessions.push({
        sessionId: session.sessionId,
        pubKey: session.pubKey,
        transport: session.transport,
        connectedAt: session.connectedAt,
        state: session.state,
      })
    }

    return {
      state: this.#state,
      wallet: this.#wallet.toJSON(),
      registry: this.#registry.toJSON(),
      discovery: this.#discovery && typeof this.#discovery.toJSON === 'function'
        ? this.#discovery.toJSON()
        : null,
      auditChain: this.#auditChain && typeof this.#auditChain.toJSON === 'function'
        ? this.#auditChain.toJSON()
        : null,
      sessions,
    }
  }

  /**
   * Restore a PeerNode from serialized data.
   *
   * Subsystem instances must be provided via deps since they cannot be
   * reconstructed from JSON alone (they require their own constructors
   * and injected dependencies).
   *
   * @param {object} data - Output of toJSON()
   * @param {object} deps - Pre-constructed subsystem instances
   * @param {import('@johnhenry/browsermesh-core').IdentityWallet} deps.wallet
   * @param {import('./peer-registry.mjs').PeerRegistry} deps.registry
   * @param {import('@johnhenry/browsermesh-discovery').DiscoveryManager} [deps.discovery]
   * @param {import('@johnhenry/browsermesh-transport').MeshTransportNegotiator} [deps.transportNegotiator]
   * @param {import('./audit.mjs').AuditChain} [deps.auditChain]
   * @param {Function} [deps.onLog]
   * @returns {PeerNode}
   */
  static fromJSON(data, deps) {
    if (!deps || !deps.wallet || !deps.registry) {
      throw new Error('deps.wallet and deps.registry are required')
    }

    const node = new PeerNode({
      wallet: deps.wallet,
      registry: deps.registry,
      discovery: deps.discovery || null,
      transportNegotiator: deps.transportNegotiator || null,
      auditChain: deps.auditChain || null,
      onLog: deps.onLog,
    })

    // Restore sessions
    if (Array.isArray(data?.sessions)) {
      for (const s of data.sessions) {
        if (s.sessionId) {
          node.#sessions.set(s.sessionId, {
            sessionId: s.sessionId,
            pubKey: s.pubKey,
            transport: s.transport || null,
            transportInstance: null,
            connectedAt: s.connectedAt || 0,
            state: s.state || 'closed',
          })
        }
      }
    }

    // Restore lifecycle state — always restore as 'stopped'. A restored
    // node must call boot() to re-wire event listeners and discovery.
    // Restoring as 'running' would skip the boot sequence, leaving event
    // bridging unwired.
    node.#state = 'stopped'

    return node
  }

  // -----------------------------------------------------------------------
  // Internal helpers
  // -----------------------------------------------------------------------

  /**
   * Emit an event to all registered listeners. Swallows listener errors.
   *
   * @param {string} event
   * @param {*} data
   */
  #emit(event, data) {
    const cbs = this.#listeners.get(event)
    if (!cbs || cbs.size === 0) return
    for (const cb of [...cbs]) {
      try {
        cb(data)
      } catch {
        // Listener errors do not propagate
      }
    }
  }

  /**
   * Append an entry to the audit chain if available.
   * Uses the default identity's podId as the author, and the wallet's
   * sign method for the signature.
   *
   * @param {string} operation
   * @param {*} data
   * @returns {Promise<void>}
   */
  async #audit(operation, data) {
    if (!this.#auditChain) return

    const podId = this.podId
    if (!podId) return

    try {
      await this.#auditChain.append(
        podId,
        operation,
        data,
        (payload) => this.#wallet.sign(podId, payload),
      )
    } catch (err) {
      // Audit failures are logged but do not break operations
      this.#onLog('peer-node:audit:error', { operation, error: err.message })
    }
  }

  /**
   * Guard that throws if the node is not in the 'running' state.
   *
   * @param {string} method - Name of the calling method, for the error message
   */
  #ensureRunning(method) {
    if (this.#state !== 'running') {
      throw new Error(`PeerNode must be running to call ${method}() (current state: ${this.#state})`)
    }
  }
}

export { PEER_NODE_STATES }

/**
 * signaling.mjs -- MeshSignalingChannel: WebRTC offer/answer/ICE relay.
 *
 * `webrtc-negotiator.mjs`'s adapter factory needs some way to hand an SDP
 * offer to a remote peer and get an SDP answer (and ICE candidates) back,
 * before the WebRTC connection itself exists to carry that traffic. That
 * bootstrap channel is "signaling", and WebRTC deliberately doesn't specify
 * one -- it's left to the application.
 *
 * Rather than adopting `browsermesh-core`'s `SignalingClient` (needs an
 * external WebSocket signaling server that isn't implemented anywhere in
 * this repo) or `browsermesh-transport/websocket.mjs`'s separate
 * `WebRTCTransport`/`TransportFactory` pair (same requirement, and not the
 * implementation the real `test/real-peer/` suite exercises), this is a
 * small, new, transport-agnostic relay: it wraps whatever bidirectional bus
 * is already in hand and speaks exactly three message shapes over it --
 * `{type: 'webrtc-offer'|'webrtc-answer'|'webrtc-ice', from, to, payload,
 * connectionId}`.
 *
 * `connectionId` (issue #116) lets `webrtc-negotiator.mjs` run more than one
 * independent offer/answer/ICE exchange with the same peer at once --
 * e.g. two concurrent `negotiate()` calls, each opening its own
 * `RTCPeerConnection` to the same remote podId. It defaults to `'default'`
 * on both `send()` and every `on*()` callback, so callers that never pass
 * one see the original single-exchange-per-peer wire shape and behavior
 * unchanged.
 *
 * The injected `transport` only needs to implement `send(msg)` and
 * `onMessage(cb)` (optionally `open()`/`close()`) -- the same minimal shape
 * `browsermesh-pod`'s `EventEmitterTransport` already exposes, and the shape
 * `createBroadcastChannelSignalingTransport()` below adapts a real
 * `BroadcastChannel` to. Messages not addressed to this channel's
 * `localPodId` (or echoed from itself) are ignored, so many peers can safely
 * share one broadcast-style bus -- exactly how BroadcastChannel and the
 * existing Pod example's `EventEmitterTransport` bus already work in this
 * repo.
 *
 * No browser-only imports at module level.
 */

/** @type {readonly string[]} */
const SIGNAL_TYPES = Object.freeze(['webrtc-offer', 'webrtc-answer', 'webrtc-ice'])

/** Connection identifier used when a caller doesn't pass one explicitly. */
const DEFAULT_CONNECTION_ID = 'default'

// ---------------------------------------------------------------------------
// MeshSignalingChannel
// ---------------------------------------------------------------------------

/**
 * Relays WebRTC offer/answer/ICE-candidate messages between peers over an
 * injectable transport.
 */
export class MeshSignalingChannel {
  /** @type {string} */
  #localPodId

  /** @type {{send: Function, onMessage: Function, open?: Function, close?: Function}} */
  #transport

  /** @type {Function} */
  #onLog

  /** @type {Record<string, Set<Function>>} */
  #listeners

  /** @type {boolean} */
  #opened = false

  /** Whether the transport hands its messages to this channel. @type {boolean} */
  #subscribed = false

  /**
   * @param {object} opts
   * @param {string} opts.localPodId - This node's pod identifier; messages
   *   not addressed to this id (`msg.to !== localPodId`) are ignored.
   * @param {{send: Function, onMessage: Function, open?: Function, close?: Function}} opts.transport
   *   Injectable bidirectional bus. Must implement `send(msg)` and
   *   `onMessage(cb)`. `open()`/`close()` are called if present.
   * @param {Function} [opts.onLog]
   */
  constructor({ localPodId, transport, onLog } = {}) {
    if (!localPodId || typeof localPodId !== 'string') {
      throw new Error('localPodId is required and must be a non-empty string')
    }
    if (!transport || typeof transport.send !== 'function') {
      throw new Error('transport is required and must implement send(msg)')
    }
    if (typeof transport.onMessage !== 'function') {
      throw new Error('transport is required and must implement onMessage(cb)')
    }

    this.#localPodId = localPodId
    this.#transport = transport
    this.#onLog = onLog || (() => {})
    this.#listeners = {
      'webrtc-offer': new Set(),
      'webrtc-answer': new Set(),
      'webrtc-ice': new Set(),
    }
  }

  /** This channel's local pod identifier. */
  get localPodId() {
    return this.#localPodId
  }

  /**
   * Why the transport cannot send now, if it says so (`WebSocketTransport` of browsermesh-pod does): an Error whose `final` is
   * true when it has given up. Null otherwise.
   * @returns {(Error & { final?: boolean })|null}
   */
  get refusal() {
    return this.#transport.refusal ?? null
  }

  /**
   * Be told when the signalling server says that a peer has just registered, if the transport passes that on (`WebSocketTransport`
   * of browsermesh-pod does, with a signalling server that announces peers): the peer is new there, or was reloaded, or came back.
   * @param {(podId: string) => void} cb
   * @returns {() => void} Unsubscribe function.
   */
  onPeerRegistered(cb) {
    return this.#transport.onPeerRegistered?.(cb) ?? (() => {})
  }

  /**
   * Be told when the signalling server says that a peer is not there: it left, or a message for it could not be delivered.
   * If the transport passes that on, as for `onPeerRegistered()`.
   * @param {(podId: string) => void} cb
   * @returns {() => void} Unsubscribe function.
   */
  onPeerAbsent(cb) {
    return this.#transport.onPeerAbsent?.(cb) ?? (() => {})
  }

  /**
   * Open the underlying transport (no-op if it has no `open()`).
   * @returns {Promise<void>}
   */
  async open() {
    if (this.#opened) return
    if (typeof this.#transport.open === 'function') {
      await this.#transport.open()
    }
    this.#opened = true
  }

  /**
   * Close the underlying transport (no-op if it has no `close()`).
   * @returns {Promise<void>}
   */
  async close() {
    if (!this.#opened) return
    if (typeof this.#transport.close === 'function') {
      await this.#transport.close()
    }
    this.#opened = false
  }

  /**
   * Send a signaling message to a specific peer.
   *
   * @param {'webrtc-offer'|'webrtc-answer'|'webrtc-ice'} type
   * @param {string} to - Target pod identifier
   * @param {*} payload - The offer/answer/candidate object
   * @param {string} [connectionId] - Which of possibly-several independent
   *   offer/answer/ICE exchanges with `to` this message belongs to (issue
   *   #116). Defaults to `'default'`.
   * @returns {boolean} False if the transport said that the message did not leave.
   */
  send(type, to, payload, connectionId = DEFAULT_CONNECTION_ID) {
    if (!SIGNAL_TYPES.includes(type)) {
      throw new Error(`Unknown signal type: ${type}`)
    }
    if (!to || typeof to !== 'string') {
      throw new Error('to is required and must be a non-empty string')
    }
    return this.#transport.send({ type, from: this.#localPodId, to, payload, connectionId }) !== false
  }

  /**
   * Subscribe to incoming offers. Callback receives `(fromPodId, offer, connectionId)`.
   * @param {(fromPodId: string, offer: object, connectionId: string) => void} cb
   * @returns {() => void} Unsubscribe function.
   */
  onOffer(cb) {
    return this.#on('webrtc-offer', cb)
  }

  /**
   * Subscribe to incoming answers. Callback receives `(fromPodId, answer, connectionId)`.
   * @param {(fromPodId: string, answer: object, connectionId: string) => void} cb
   * @returns {() => void} Unsubscribe function.
   */
  onAnswer(cb) {
    return this.#on('webrtc-answer', cb)
  }

  /**
   * Subscribe to incoming ICE candidates. Callback receives `(fromPodId, candidate, connectionId)`.
   * @param {(fromPodId: string, candidate: object, connectionId: string) => void} cb
   * @returns {() => void} Unsubscribe function.
   */
  onIce(cb) {
    return this.#on('webrtc-ice', cb)
  }

  // -- Internal -------------------------------------------------------------

  #on(type, cb) {
    if (typeof cb !== 'function') {
      throw new Error('callback must be a function')
    }
    this.#listeners[type].add(cb)
    // Not before somebody listens here: a transport may keep what arrives until then (`WebSocketTransport` of browsermesh-pod does).
    if (!this.#subscribed) {
      this.#subscribed = true
      this.#transport.onMessage((msg) => this.#handleMessage(msg))
    }
    return () => this.#listeners[type].delete(cb)
  }

  #handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return
    if (!SIGNAL_TYPES.includes(msg.type)) return
    if (msg.to !== this.#localPodId) return // not addressed to us
    if (msg.from === this.#localPodId) return // ignore our own broadcast echo

    for (const cb of [...this.#listeners[msg.type]]) {
      try {
        cb(msg.from, msg.payload, msg.connectionId ?? DEFAULT_CONNECTION_ID)
      } catch (err) {
        this.#onLog('signaling:listener-error', {
          type: msg.type,
          error: err?.message || String(err),
        })
      }
    }
  }
}

// ---------------------------------------------------------------------------
// BroadcastChannel adapter
// ---------------------------------------------------------------------------

/**
 * Wrap a real `BroadcastChannel` as a `{send, onMessage, close}` transport
 * suitable for `MeshSignalingChannel`. Browser-only (throws if
 * `BroadcastChannel` is not on the global scope) -- for Node, supply a
 * different transport (e.g. an `EventEmitterTransport`-shaped bus) instead.
 *
 * @param {string} [channelName='mesh-signaling']
 * @returns {{send: Function, onMessage: Function, close: Function}}
 */
export function createBroadcastChannelSignalingTransport(channelName = 'mesh-signaling') {
  if (typeof BroadcastChannel === 'undefined') {
    throw new Error(
      'createBroadcastChannelSignalingTransport() requires a global BroadcastChannel ' +
      '(browser-only). Supply a Node-safe transport instead.',
    )
  }
  const channel = new BroadcastChannel(channelName)
  let handler = null
  channel.onmessage = (event) => {
    if (handler) handler(event.data)
  }
  return {
    send(msg) {
      channel.postMessage(msg)
    },
    onMessage(cb) {
      handler = cb
    },
    close() {
      channel.close()
    },
  }
}

export { SIGNAL_TYPES, DEFAULT_CONNECTION_ID }

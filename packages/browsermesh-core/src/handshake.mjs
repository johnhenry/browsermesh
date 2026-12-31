import { silentCatch } from './silent-catch.mjs'
import { timerMs } from './internal/timer-ms.mjs'
/**
// STATUS: INTEGRATED — wired into Pod (@johnhenry/browsermesh-pod) lifecycle, proven via E2E testing
 * handshake.mjs -- Connection Handshake Protocol.
 *
 * Coordinates signaling, direct input exchange (QR + clipboard), and
 * session establishment between two mesh peers.
 *
 * SignalingClient bridges a WebSocket (or MeshRelayClient) into the
 * signaler interface that WebRTCTransport expects (sendOffer, sendAnswer,
 * sendIceCandidate, onOffer, onAnswer, onIceCandidate).
 *
 * DirectInputHandshake handles manual exchange of a peer's identity and
 * connection parameters -- via clipboard paste or QR code -- without a
 * server. Note that this covers the KEY exchange only: the token carries
 * no SDP, so establishing the connection still needs a signaling channel.
 *
 * HandshakeCoordinator orchestrates the full connection flow:
 * discovery -> transport selection -> handshake -> session.
 *
 * No browser-only imports at module level. All dependencies injected
 * via constructor.
 *
 * Run tests:
 *   cd packages/browsermesh-core && node --import ./test/_setup-globals.mjs --test test/handshake.test.mjs
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Largest number of bytes handed to `String.fromCharCode` at a time.
 *
 * The spread form -- `String.fromCharCode(...bytes)` -- turns every byte into
 * a separate argument, and V8 caps an argument list at roughly 124k entries,
 * so it throws `RangeError: Maximum call stack size exceeded` on inputs above
 * that. The exact ceiling moves with the stack depth of the caller, which is
 * worse than a fixed limit: the same input can encode from one call site and
 * throw from another. Chunking removes the ceiling entirely.
 */
const FROM_CHAR_CODE_CHUNK = 0x8000

/**
 * Convert a Uint8Array to a base64url string (no padding).
 *
 * Handles inputs of any length. See FROM_CHAR_CODE_CHUNK for why this is a
 * chunked loop rather than the shorter spread form.
 *
 * @param {Uint8Array} bytes
 * @returns {string}
 */
function toBase64Url(bytes) {
  // subarray() is zero-copy but TypedArray-only; callers outside this module
  // may hand us a plain array of byte values, which the old spread accepted.
  const view = ArrayBuffer.isView(bytes) ? bytes : Uint8Array.from(bytes)
  let bin = ''
  for (let i = 0; i < view.length; i += FROM_CHAR_CODE_CHUNK) {
    bin += String.fromCharCode.apply(
      null,
      view.subarray(i, i + FROM_CHAR_CODE_CHUNK),
    )
  }
  const b64 = btoa(bin)
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/**
 * Decode a base64url string back to a Uint8Array.
 * @param {string} str
 * @returns {Uint8Array}
 */
function fromBase64Url(str) {
  let b64 = str.replace(/-/g, '+').replace(/_/g, '/')
  while (b64.length % 4 !== 0) b64 += '='
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return bytes
}

/**
 * Generate a random hex nonce.
 * @param {number} [byteLen=16]
 * @returns {string}
 */
function randomHex(byteLen = 16) {
  const bytes = new Uint8Array(byteLen)
  crypto.getRandomValues(bytes)
  return [...bytes].map(b => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Thrown by `DirectInputHandshake.decodeToken()` for any malformed token.
 *
 * One error type for the whole decode path, so a caller wiring up a QR
 * scanner catches this instead of guessing which of `DOMException`,
 * `SyntaxError` or `TypeError` the platform will produce. The originating
 * platform error, when there is one, is kept as `cause`.
 */
export class TokenDecodeError extends Error {
  /**
   * @param {string} message
   * @param {object} [opts]
   * @param {unknown} [opts.cause]
   */
  constructor(message, opts) {
    super(message, opts)
    this.name = 'TokenDecodeError'
  }
}

/**
 * Longest encoded token `decodeToken()` will look at, in characters.
 *
 * A ConnectionToken is a few hundred bytes; the densest QR code holds 2,953
 * bytes, so anything a camera can actually read is two orders of magnitude
 * below this. The cap exists only to bound what a hostile string can make the
 * process allocate -- it is deliberately generous rather than tight.
 *
 * Note the asymmetry: `encodeToken()` is uncapped, because a caller encoding
 * their own token is not the untrusted side. A token built from a very large
 * `iceServers` list can therefore encode to more than this and fail to decode.
 * Pass `{ maxLength }` if that is genuinely your case.
 */
export const MAX_ENCODED_TOKEN_LENGTH = 128 * 1024

/** Token TTL in milliseconds (5 minutes). */
const TOKEN_TTL_MS = 5 * 60 * 1000

/**
 * Default cap on the number of consumed nonces a DirectInputHandshake will
 * remember. Entries normally age out with the token TTL well before this
 * matters; the cap exists so that a peer flooding distinct tokens cannot
 * grow the set without bound.
 */
const DEFAULT_MAX_CONSUMED_NONCES = 10_000

/** Default connection timeout in milliseconds. */
const DEFAULT_TIMEOUT_MS = 30_000

/** The longest that a timer can wait, about 24.8 days. With more, also `Infinity`, it would end at once. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1

/** How long an answer may take to become a connection: longer than the offering side waits for it, so that that side is free again. */
const ANSWER_TIMEOUT_MS = DEFAULT_TIMEOUT_MS + 5_000

/**
 * What a pod that may not offer (it lost the glare tie-break) sends to ask the
 * designated offerer for one. It travels as `{ type: 'signal', signal: 'request-offer' }`
 * and not as a message type of its own: the signalling server forwards only
 * offer / answer / ice-candidate / signal and refuses any other type, so this
 * needs no server change, and a client that does not know it ignores it.
 */
const REQUEST_OFFER = 'request-offer'

/** Sent in the same way: the connection of the sender for the offer with this ICE user name fragment closed by itself before it opened. */
const OFFER_FAILED = 'offer-failed'

// ---------------------------------------------------------------------------
// Signalling protocol 2 (authenticated registration) and the ICE-server fetch
// ---------------------------------------------------------------------------

/** The registration protocol this client speaks when a server offers it. */
export const SIGNALING_PROTOCOL = 2
const SIGNALING_SIGNED_PREFIX = 'browsermesh-signaling/2'
export const DEFAULT_CHALLENGE_WAIT_MS = 2000

/**
 * A registration the signalling server refused, or one this client could not
 * complete. `code` is the server's own code where it sent one
 * (`protocol-unsupported`, `bad-nonce`, `challenge-expired`, `bad-pod-id`,
 * `bad-key`, `bad-signature`, `pod-id-mismatch`) or one of this client's
 * (`no-challenge`, `auth-required`).
 */
export class SignalingAuthError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'SignalingAuthError'
    this.code = code
  }
}

/**
 * The server requires protocol 2 (a signed registration) and this client has no
 * identity to sign with (or was told not to).
 */
export class SignalingAuthRequiredError extends SignalingAuthError {
  constructor(message = 'the signalling server requires authenticated registration (protocol 2): pass { identity } (a PodIdentity) to SignalingClient') {
    super('auth-required', message)
    this.name = 'SignalingAuthRequiredError'
  }
}

/** The ws:// / wss:// origin a registration is signed for, from the URL the client was configured with. */
function signalingOrigin(url) {
  const u = new URL(String(url))
  if (u.protocol === 'http:') u.protocol = 'ws:'
  else if (u.protocol === 'https:') u.protocol = 'wss:'
  if (u.protocol !== 'ws:' && u.protocol !== 'wss:') throw new TypeError(`signalling URL must be ws:// or wss:// (got ${u.protocol})`)
  return u.origin
}

function registrationMessage({ origin, podId, nonce }) {
  for (const [k, v] of Object.entries({ origin, podId, nonce })) {
    if (typeof v !== 'string' || !v || /[\r\n]/.test(v)) throw new TypeError(`${k} must be a non-empty string without line breaks`)
  }
  return `${SIGNALING_SIGNED_PREFIX}\npurpose:register\norigin:${origin}\npodId:${podId}\nnonce:${nonce}`
}

/**
 * Fetch time-limited ICE (STUN/TURN) servers from the signalling server's
 * `GET /ice-servers`. The server answers only a caller that sends
 * `Authorization: Bearer <token>` or that is the same origin as the server.
 *
 * @param {object} opts
 * @param {string} [opts.url] - the endpoint, absolute or (same-origin pages) relative
 * @param {string} [opts.signalingUrl] - or the signalling URL (`wss://host`); the endpoint is derived from it
 * @param {string} [opts.token] - the server's ICE API token; sent as a Bearer header, never in the URL
 * @param {Function} [opts.fetch] - injectable fetch (default `globalThis.fetch`)
 * @param {AbortSignal} [opts.signal]
 * @returns {Promise<object[]>} RTCIceServer list, ready for `iceServers`
 */
export async function fetchIceServers({ url, signalingUrl, token, fetch: fetchImpl, signal } = {}) {
  const doFetch = fetchImpl ?? globalThis.fetch
  if (typeof doFetch !== 'function') throw new Error('fetchIceServers: no fetch available')
  let target = url
  if (!target) {
    if (!signalingUrl) throw new TypeError('fetchIceServers: pass { url } or { signalingUrl }')
    const u = new URL(String(signalingUrl))
    u.protocol = u.protocol === 'wss:' ? 'https:' : u.protocol === 'ws:' ? 'http:' : u.protocol
    u.pathname = '/ice-servers'
    u.search = ''
    u.hash = ''
    target = u.href
  }
  const headers = { Accept: 'application/json' }
  if (token) {
    // A bearer token must not cross the network in the clear.
    let parsed = null
    try { parsed = new URL(String(target)) } catch { /* relative URL: same origin as the page */ }
    if (parsed && parsed.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) {
      const e = new Error('fetchIceServers: refusing to send the ICE token over plain http to a non-loopback host')
      e.code = 'ice-insecure-token'
      throw e
    }
    headers.Authorization = `Bearer ${token}`
  }
  // redirect: 'error' so the token is never replayed to another host.
  const res = await doFetch(target, { headers, redirect: 'error', cache: 'no-store', signal })
  if (!res.ok) {
    const e = new Error(`fetchIceServers: server answered ${res.status}`)
    e.status = res.status
    e.code = res.status === 401 || res.status === 403 ? 'ice-unauthorized' : res.status === 429 ? 'ice-rate-limited' : 'ice-failed'
    throw e
  }
  const body = await res.json()
  if (!Array.isArray(body) || !body.every((s) => s && typeof s === 'object' && (typeof s.urls === 'string' || Array.isArray(s.urls)))) {
    const e = new Error('fetchIceServers: response is not a list of ICE servers')
    e.code = 'ice-bad-response'
    throw e
  }
  return body
}

// ---------------------------------------------------------------------------
// SignalingClient
// ---------------------------------------------------------------------------

/**
 * Bridges a WebSocket connection (or MeshRelayClient) into the signaler
 * interface that WebRTCTransport expects.
 *
 * Provides sendOffer, sendAnswer, sendIceCandidate plus event callbacks
 * onOffer, onAnswer, onIceCandidate for signaling exchange.
 *
 * Against a signalling server in authenticated mode (protocol 2) it answers
 * the server's challenge with a signature from `identity`, so the server can
 * tie the pod id to the key that proves it. Against an open-mode or older
 * server it registers as before.
 */
export class SignalingClient {
  /** @type {object|null} WebSocket instance */
  #ws = null

  /** @type {string} */
  #localPodId

  /** @type {Map<string, Set<Function>>} */
  #listeners = new Map()

  /** @type {Function} */
  #onLog

  /** @type {string|null} */
  #url

  /** @type {Function|null} */
  #WebSocketCtor

  #identity
  #authentication
  #origin
  #challengeWaitMs
  #waitForRegistration

  /** @type {{ mode: string, verified: boolean }|null} */
  #registration = null

  /** @type {Error|null} */
  #lastAuthError = null

  /** @type {boolean} */
  #replaced = false

  /** In-flight registration: settles connect() when `waitForRegistration`. */
  #reg = null

  /** @type {Error|null} */
  #refusal = null

  /**
   * @param {object} opts
   * @param {string} [opts.url] - WebSocket signaling server URL
   * @param {string} opts.localPodId - Local pod identifier
   * @param {object} [opts.identity] - A `PodIdentity` (or anything with `podId`, `rawPublicKey()` and `sign(bytes)`). Lets the client answer an authenticated server's challenge; its `podId` must equal `localPodId`.
   * @param {'auto'|'required'|'off'} [opts.authentication='auto'] - `auto`: use protocol 2 when the server offers it, otherwise register as before. `required`: never fall back to the open flow (needs `identity`). `off`: never sign.
   * @param {string} [opts.origin] - The server origin to sign, when it differs from `url` (a server reached through a proxy or an internal name). Defaults to the origin of `url`.
   * @param {number} [opts.challengeWaitMs=2000] - With an identity in `auto` mode: how long to wait for the server's challenge before registering the open way (an open-mode or older server sends none).
   * @param {boolean} [opts.waitForRegistration] - `connect()` resolves on `registered` and rejects with the refusal. Default: true when an `identity` is given, false otherwise (then it resolves on open, as before, and a refusal is announced as an `auth-error` event).
   * @param {Function} [opts.onLog] - Logging callback (level, msg)
   * @param {Function} [opts._WebSocket] - Injectable WebSocket constructor
   */
  constructor({ url = null, localPodId, identity = null, authentication = 'auto', origin, challengeWaitMs = DEFAULT_CHALLENGE_WAIT_MS, waitForRegistration, onLog, _WebSocket } = {}) {
    if (!localPodId || typeof localPodId !== 'string') {
      throw new Error('localPodId is required and must be a non-empty string')
    }
    if (authentication !== 'auto' && authentication !== 'required' && authentication !== 'off') {
      throw new TypeError("authentication must be 'auto', 'required' or 'off'")
    }
    if (identity) {
      if (typeof identity.sign !== 'function' || typeof identity.rawPublicKey !== 'function') {
        throw new TypeError('identity must provide podId, rawPublicKey() and sign(bytes) (a PodIdentity)')
      }
      if (identity.podId !== localPodId) {
        throw new TypeError('identity.podId must equal localPodId: the server binds the pod id to the key')
      }
    }
    if (authentication === 'required' && !identity) throw new SignalingAuthRequiredError()
    this.#url = url
    this.#localPodId = localPodId
    this.#identity = identity || null
    this.#authentication = authentication
    this.#origin = origin ?? null
    this.#challengeWaitMs = challengeWaitMs
    this.#waitForRegistration = waitForRegistration ?? !!identity
    this.#onLog = onLog || (() => {})
    this.#WebSocketCtor = _WebSocket || globalThis.WebSocket || null
  }

  /**
   * What the server said when it accepted the registration:
   * `{ mode: 'open'|'authenticated', verified }`. `verified` is true only when
   * the server proved the pod id against a key. An older server that sends
   * neither reads as `{ mode: 'open', verified: false }`. Null until registered.
   */
  get registration() { return this.#registration }

  /** The last authentication refusal, if any (also fired as an `auth-error` event). */
  get lastAuthError() { return this.#lastAuthError }

  /**
   * Why the last connection was closed without a registration, null otherwise: `code: 'REGISTRATION_REFUSED'`, and `cause` is what
   * the server said (a `SignalingAuthError` when that had a code). Cleared by `connect()`, which this client never calls by itself.
   */
  get refusal() { return this.#refusal }

  /**
   * Remember a refusal and tell those who sent something that the server did not pass on.
   * @param {object} reg
   * @param {Error} cause
   */
  #refused(reg, cause) {
    this.#refusal = Object.assign(
      new Error(`SignalingClient not connected: the registration was refused (${cause.message})`, { cause }),
      { code: 'REGISTRATION_REFUSED', undelivered: [...reg.dialled] },
    )
    this.#onLog(1, this.#refusal.message)
    this.#fire('registration-refused', this.#refusal)
  }

  /**
   * True once the server displaced this connection for a newer one of the same pod
   * (announced as a `replaced` event: `client.on('replaced', (notice) => ...)`, where the notice is
   * the server's `{ code: 'replaced', reconnect: false, message }`). This client never reconnects
   * by itself; calling `connect()` again is the application's decision, and it displaces
   * another of the pod's connections if the server's limit is reached. Cleared by `connect()`.
   */
  get replaced() { return this.#replaced }

  #markReplaced(notice) {
    if (this.#replaced) return
    this.#replaced = true
    this.#onLog(2, 'SignalingClient connection replaced by a newer connection of this pod; not reconnecting')
    this.#fire('replaced', notice)
  }

  /**
   * Whether the server vouched for the sender of a forwarded message: true only
   * for `sourceVerified: true` set by the server (it overwrites whatever the
   * sender put there). Open-mode and older servers read as false. This is the
   * server's statement about the link, not proof the peer will not lie in the
   * payload; check peer signatures where it matters.
   * @param {object} data - a message as delivered to a listener
   * @returns {boolean}
   */
  isSourceVerified(data) {
    return !!data && data.sourceVerified === true
  }

  // -- Lifecycle ------------------------------------------------------------

  /**
   * Open WebSocket to signaling server and register.
   * @returns {Promise<void>}
   */
  async connect() {
    if (this.#ws) return
    this.#replaced = false
    this.#refusal = null

    if (!this.#url) {
      throw new Error('No signaling URL configured')
    }
    if (!this.#WebSocketCtor) {
      throw new Error('WebSocket not available')
    }

    return new Promise((resolve, reject) => {
      const ws = new this.#WebSocketCtor(this.#url)

      const onOpen = () => {
        cleanup()
        this.#ws = ws
        ws.addEventListener('message', this.#handleMessage)
        ws.addEventListener('close', this.#handleClose)
        this.#onLog(2, `SignalingClient connected to ${this.#url}`)
        this.#beginRegistration(resolve, reject)
      }

      const onError = (err) => {
        cleanup()
        reject(err instanceof Error ? err : new Error('WebSocket connection failed'))
      }

      const cleanup = () => {
        ws.removeEventListener('open', onOpen)
        ws.removeEventListener('error', onError)
      }

      ws.addEventListener('open', onOpen)
      ws.addEventListener('error', onError)
    })
  }

  // -- Registration (open flow and protocol 2) ------------------------------

  #canSign() {
    return !!this.#identity && this.#authentication !== 'off'
  }

  #beginRegistration(resolve, reject) {
    const reg = { resolve, reject, done: false, openSent: false, signed: false, timer: null, waits: this.#waitForRegistration, dialled: new Set(), said: null }
    this.#reg = reg
    this.#registration = null
    // Without waiting, connect() resolves on open, exactly as before.
    if (!reg.waits) resolve()
    if (!this.#canSign()) {
      // No identity: register the open way at once. An authenticated server
      // answers with its challenge / `protocol-unsupported`, which is reported by name.
      this.#sendOpenRegister(reg)
      return
    }
    // With an identity: an authenticated server sends its challenge on connect;
    // an open-mode or older server sends nothing, so wait a bounded time for it.
    reg.timer = setTimeout(() => {
      reg.timer = null
      if (reg.done || reg.openSent || reg.signed) return
      if (this.#authentication === 'required') {
        this.#failRegistration(reg, new SignalingAuthError('no-challenge', 'the server sent no authentication challenge and authentication is required'))
        return
      }
      this.#sendOpenRegister(reg)
    }, timerMs(this.#challengeWaitMs))
  }

  #sendOpenRegister(reg) {
    reg.openSent = true
    this.send(null, 'register', { podId: this.#localPodId })
  }

  #failRegistration(reg, err) {
    if (reg.done) return
    reg.done = true
    clearTimeout(reg.timer)
    if (this.#reg === reg) this.#reg = null
    if (err instanceof SignalingAuthError) {
      this.#lastAuthError = err
      this.#fire('auth-error', err)
    }
    this.disconnect()
    if (reg.waits) reg.reject(err)
    this.#refused(reg, err)
  }

  #observeRegistration(data) {
    const reg = this.#reg
    if (!reg || reg.done) return
    if (data.type === 'registered') {
      reg.done = true
      clearTimeout(reg.timer)
      this.#reg = null
      this.#registration = { mode: data.mode === 'authenticated' ? 'authenticated' : 'open', verified: data.verified === true }
      if (reg.waits) reg.resolve()
    } else if (data.type === 'challenge') {
      this.#answerChallenge(reg, data)
    } else if (data.type === 'error') {
      const message = typeof data.message === 'string' ? data.message : 'registration refused'
      if (typeof data.code === 'string') {
        // `protocol-unsupported` from a client that could not have signed is the
        // "needs an identity" case; with an identity it is a real mismatch.
        const err = data.code === 'protocol-unsupported' && !this.#canSign()
          ? new SignalingAuthRequiredError()
          : new SignalingAuthError(data.code, message)
        this.#failRegistration(reg, err)
      } else if (reg.waits) {
        this.#failRegistration(reg, new Error(message))
      } else {
        reg.said = message // a refusal if the server closes now
      }
    }
  }

  #answerChallenge(reg, data) {
    if (reg.openSent || reg.signed) return // late or repeated: the server spends one per connection
    if (!this.#canSign()) {
      this.#failRegistration(reg, new SignalingAuthRequiredError())
      return
    }
    if (data.protocol !== SIGNALING_PROTOCOL || data.purpose !== 'register' || typeof data.nonce !== 'string') {
      this.#failRegistration(reg, new SignalingAuthError(
        'protocol-unsupported',
        `the server offered signalling protocol ${String(data.protocol)}; this client speaks ${SIGNALING_PROTOCOL}`,
      ))
      return
    }
    reg.signed = true
    clearTimeout(reg.timer)
    ;(async () => {
      // The origin is the one this client was configured with: never the
      // challenge's own `origin`, so a proof relayed to another server fails there.
      const origin = this.#origin ?? signalingOrigin(this.#url)
      const text = registrationMessage({ origin, podId: this.#localPodId, nonce: data.nonce })
      const pubKey = await this.#identity.rawPublicKey()
      const signature = await this.#identity.sign(new TextEncoder().encode(text))
      if (reg.done || !this.#ws) return
      this.#ws.send(JSON.stringify({
        type: 'register',
        protocol: SIGNALING_PROTOCOL,
        podId: this.#localPodId,
        pubKey: toBase64Url(pubKey),
        nonce: data.nonce,
        signature: toBase64Url(signature),
      }))
    })().catch((e) => {
      this.#failRegistration(reg, new SignalingAuthError('sign-failed', `could not sign the registration: ${e?.message ?? e}`))
    })
  }

  /**
   * Disconnect from the signaling server.
   */
  disconnect() {
    this.#abandonRegistration('SignalingClient disconnected before registration')
    if (!this.#ws) return
    try {
      this.#ws.removeEventListener('message', this.#handleMessage)
      this.#ws.removeEventListener('close', this.#handleClose)
      this.#ws.close()
    } catch (e) { silentCatch('handshake', 'ignore-close-errors', e) }
    this.#ws = null
    this.#onLog(2, 'SignalingClient disconnected')
  }

  /** True when WebSocket is open. */
  get connected() {
    return this.#ws !== null
  }

  // -- Signaler interface for WebRTCTransport --------------------------------

  /**
   * Send an SDP offer to a remote peer.
   * @param {string} remotePodId
   * @param {object} offer
   */
  sendOffer(remotePodId, offer) {
    this.send(remotePodId, 'offer', { offer })
  }

  /**
   * Send an SDP answer to a remote peer.
   * @param {string} remotePodId
   * @param {object} answer
   */
  sendAnswer(remotePodId, answer) {
    this.send(remotePodId, 'answer', { answer })
  }

  /**
   * Send an ICE candidate to a remote peer.
   * @param {string} remotePodId
   * @param {object} candidate
   */
  sendIceCandidate(remotePodId, candidate) {
    this.send(remotePodId, 'ice-candidate', { candidate })
  }

  /**
   * Ask a remote peer to send us an offer (see `HandshakeCoordinator.connectToPeer`).
   * @param {string} remotePodId
   * @param {{ keeps?: string }} [fields] - `keeps`: the open connection with that peer that this side still has (the ICE user name
   *   fragment of its offer), so that a peer that has it too knows that nothing is needed. An earlier release ignores it.
   */
  requestOffer(remotePodId, { keeps } = {}) {
    this.send(remotePodId, 'signal', { signal: REQUEST_OFFER, ...(keeps !== undefined && { keeps }) })
  }

  /**
   * Register callback for a peer asking us to send it an offer.
   * @param {Function} cb - Receives (data, fromPodId)
   * @returns {() => void} Unsubscribe
   */
  onRequestOffer(cb) {
    return this.on('signal', (data, fromPodId) => {
      if (data.signal === REQUEST_OFFER) cb(data, fromPodId)
    })
  }

  /**
   * Tell a remote peer that its offer comes to nothing: the connection for it closed by itself before it opened.
   * @param {string} remotePodId
   * @param {string} iceUfrag - The ICE user name fragment of that offer
   */
  sendOfferFailed(remotePodId, iceUfrag) {
    this.send(remotePodId, 'signal', { signal: OFFER_FAILED, iceUfrag })
  }

  /**
   * Register callback for a peer whose connection for our offer closed by itself.
   * @param {Function} cb - Receives (data, fromPodId); `data.iceUfrag` says which offer
   * @returns {() => void} Unsubscribe
   */
  onOfferFailed(cb) {
    return this.on('signal', (data, fromPodId) => {
      if (data.signal === OFFER_FAILED) cb(data, fromPodId)
    })
  }

  /**
   * Register callback for a pod that the signalling server announces (`peer-joined`): it came, or its page was reloaded. A server with
   * peer discovery turned off announces nobody, and one where a new connection of a pod replaces an old one does not announce that pod.
   * @param {(podId: string) => void} cb
   * @returns {() => void} Unsubscribe
   */
  onPeerRegistered(cb) {
    return this.on('peer-joined', ({ podId }) => this.#tellOf(podId, cb))
  }

  /**
   * Register callback for a pod of which the server says that it is not there: it has left (`peer-left`), or a message to it could not
   * be delivered. What was sent to it before may not have reached it, or only a page that is gone since.
   * @param {(podId: string) => void} cb
   * @returns {() => void} Unsubscribe
   */
  onPeerAbsent(cb) {
    const offs = [
      this.on('peer-left', ({ podId }) => this.#tellOf(podId, cb)),
      this.on('error', ({ target }) => this.#tellOf(target, cb)), // only named when a message for that pod was not delivered
    ]
    return () => { for (const off of offs) off() }
  }

  /**
   * Register callback for the word of the signalling server that a connection of a pod you exchanged messages with has closed
   * (`peer-gone`). Older servers do not send it. It is a hint: that page may have lost only its connection to the server, so do not
   * end a connection to it because of this.
   * @param {(podId: string, session: string) => void} cb - `session` is the `sourceSession` of the messages that came on it.
   * @returns {() => void} Unsubscribe
   */
  onPeerGone(cb) {
    return this.on('peer-gone', ({ podId, session }) => {
      if (typeof session === 'string' && session) this.#tellOf(podId, (id) => cb(id, session))
    })
  }

  #tellOf(podId, cb) {
    if (typeof podId === 'string' && podId && podId !== this.#localPodId) cb(podId)
  }

  /**
   * Register callback for a connection that the server closed without accepting the registration.
   * @param {(error: Error) => void} cb - Receives `refusal`; its `undelivered` lists the pods to which an offer, or a request for
   *   one, was sent on that connection: they did not get it.
   * @returns {() => void} Unsubscribe
   */
  onRegistrationRefused(cb) {
    return this.on('registration-refused', (error) => {
      if (error instanceof Error) cb(error) // and not a message of that type
    })
  }

  /**
   * Register callback for incoming SDP offers.
   * @param {Function} cb - Receives (offer, fromPodId)
   * @returns {() => void} Unsubscribe
   */
  onOffer(cb) {
    return this.on('offer', cb)
  }

  /**
   * Register callback for incoming SDP answers.
   * @param {Function} cb - Receives (answer, fromPodId)
   * @returns {() => void} Unsubscribe
   */
  onAnswer(cb) {
    return this.on('answer', cb)
  }

  /**
   * Register callback for incoming ICE candidates.
   * @param {Function} cb - Receives (candidate, fromPodId)
   * @returns {() => void} Unsubscribe
   */
  onIceCandidate(cb) {
    return this.on('ice-candidate', cb)
  }

  // -- Generic send / event system ------------------------------------------

  /**
   * Send a typed message to a remote peer via the signaling server.
   *
   * @param {string|null} remotePodId - Target peer (null for server-only messages)
   * @param {string} type - Message type
   * @param {object} payload - Message payload
   */
  send(remotePodId, type, payload) {
    if (!this.#ws) {
      throw this.#refusal ?? new Error('SignalingClient not connected')
    }
    if (this.#reg && (type === 'offer' || payload?.signal === REQUEST_OFFER)) this.#reg.dialled.add(remotePodId)
    // The real deployed signaling server (browsermesh-servers/signaling)
    // forwards offer/answer/ice-candidate/signal messages by their
    // "target" field, not "to" -- confirmed directly against that
    // server's own source (`const {target, ...payload} = msg`). A `to`
    // field is simply ignored server-side, so every forwarded message
    // was rejected with "forwarded messages require a target field"
    // before this fix. `from` is sent for backward-compatible local
    // debugging/logging only -- the server doesn't read or forward it
    // as-is; see #fire()'s own comment for why the receiving side no
    // longer trusts it.
    const msg = JSON.stringify({
      from: this.#localPodId,
      target: remotePodId,
      type,
      ...payload,
    })
    this.#ws.send(msg)
  }

  /**
   * Register a listener for a given event type.
   * @param {string} event
   * @param {Function} cb
   * @returns {() => void} Unsubscribe (same as `off(event, cb)`)
   */
  on(event, cb) {
    if (!this.#listeners.has(event)) {
      this.#listeners.set(event, new Set())
    }
    this.#listeners.get(event).add(cb)
    return () => this.off(event, cb)
  }

  /**
   * Remove a listener for a given event type.
   * @param {string} event
   * @param {Function} cb
   */
  off(event, cb) {
    const set = this.#listeners.get(event)
    if (set) set.delete(cb)
  }

  // -- Internal event handlers (arrow fns for stable `this`) ----------------

  /** @type {(ev: { data: * }) => void} */
  #handleMessage = (ev) => {
    try {
      const data = typeof ev.data === 'string' ? JSON.parse(ev.data) : ev.data
      if (!data || !data.type) return
      this.#observeRegistration(data)
      // The server displaced this connection for a newer one of the same pod, and says not to reconnect.
      if (data.type === 'error' && data.code === 'replaced' && data.reconnect === false) this.#markReplaced(data)
      this.#fire(data.type, data)
    } catch (e) { silentCatch('handshake', 'ignore-malformed-messages', e) }
  }

  /** Stop a registration that is still in flight (the socket went away). */
  #abandonRegistration(reason) {
    const reg = this.#reg
    if (!reg) return
    clearTimeout(reg.timer)
    this.#reg = null
    if (reg.done) return
    reg.done = true
    if (reg.waits) reg.reject(new Error(reason))
  }

  /** @type {() => void} */
  #handleClose = (ev) => {
    if (ev?.code === 4409 && ev?.reason === 'replaced') {
      this.#markReplaced({ type: 'error', code: 'replaced', reconnect: false, message: 'replaced by a newer connection of the same pod' })
    }
    const reg = this.#reg
    this.#abandonRegistration('SignalingClient WebSocket closed before registration')
    this.#ws = null
    this.#onLog(2, 'SignalingClient WebSocket closed')
    // An application's own close code (4000 to 4999), or an error before it: refused, and not a lost connection.
    const said = reg?.said ?? (ev?.code >= 4000 && ev.code < 5000 ? ev.reason || `close code ${ev.code}` : null)
    if (reg && said !== null) this.#refused(reg, new Error(said))
  }

  /**
   * Fire all listeners for a given event type.
   * @param {string} event
   * @param {*} data
   */
  #fire(event, data) {
    const set = this.#listeners.get(event)
    if (!set) return
    // The real signaling server stamps forwarded peer-to-peer messages
    // with its own "source" field, based on which authenticated
    // WebSocket connection the message actually arrived on -- that's
    // the trustworthy value. `from` is whatever the ORIGINAL sender
    // self-declared in their own outgoing payload and the server never
    // validates it before forwarding, so preferring it here would mean
    // trusting an arbitrary, spoofable claim over the server's own
    // attribution. Falls back to `from` only for non-forwarded,
    // direct server messages (e.g. `registered`) that have no `source`.
    const fromPodId = data.source ?? data.from
    for (const cb of set) {
      try { cb(data, fromPodId) } catch (e) { silentCatch('handshake', 'swallow-listener-errors', e) }
    }
  }
}

// ---------------------------------------------------------------------------
// DirectInputHandshake
// ---------------------------------------------------------------------------

/**
 * Out-of-band exchange of a peer's identity and connection parameters.
 *
 * Generates a connection token containing the local pod's identity and
 * connection parameters, shareable via clipboard paste or QR code. The
 * receiving peer decodes and validates the token, then uses it to reach
 * the issuer.
 *
 * **What this does and does not do.** The *key exchange* needs no server:
 * the token travels over whatever out-of-band channel you like. The
 * *connection* still does. A ConnectionToken carries podId, publicKey,
 * nonce, timestamp and optionally signalingUrl/iceServers -- it carries no
 * SDP offer. `HandshakeCoordinator.connectViaToken()` therefore requires
 * either an existing signalingClient or a `token.signalingUrl`, and throws
 * 'No signaling channel available' without one.
 *
 * Earlier revisions of this docstring said "direct pairing without a
 * signaling server", which read as a promise of serverless pairing. It was
 * never that. Putting an SDP offer with pre-gathered ICE candidates into
 * the token would make it that -- see issue #5 -- and is the one design
 * that needs no rendezvous, no STUN and no certificate for two peers on a
 * LAN. It is not implemented here.
 *
 * Tokens are single use: see `validateToken()`.
 */
export class DirectInputHandshake {
  /** @type {string} */
  #localPodId

  /** @type {Function} async () => Uint8Array */
  #getPublicKeyBytes

  /** @type {string|null} */
  #signalingUrl

  /** @type {object[]|null} */
  #iceServers

  /** @type {Function} */
  #onLog

  /**
   * Nonces of tokens this instance has already accepted, mapped to the
   * timestamp at which they may be forgotten. Enforces single use.
   * @type {Map<string, number>}
   */
  #consumedNonces = new Map()

  /** @type {number} */
  #maxConsumedNonces

  /**
   * @param {object} opts
   * @param {string} opts.localPodId - Local pod identifier
   * @param {Function} opts.getPublicKeyBytes - async () => Uint8Array, returns public key bytes
   * @param {string} [opts.signalingUrl] - Optional signaling server URL to include in token
   * @param {object[]} [opts.iceServers] - Optional ICE server configs to include in token
   * @param {Function} [opts.onLog] - Logging callback (level, msg)
   * @param {number} [opts.maxConsumedNonces=10000] - Cap on the replay set. Entries
   *   normally age out with the token TTL; this cap bounds memory if a peer floods
   *   distinct tokens faster than they expire.
   */
  constructor({ localPodId, getPublicKeyBytes, signalingUrl, iceServers, onLog, maxConsumedNonces = DEFAULT_MAX_CONSUMED_NONCES } = {}) {
    if (!localPodId || typeof localPodId !== 'string') {
      throw new Error('localPodId is required and must be a non-empty string')
    }
    if (!getPublicKeyBytes || typeof getPublicKeyBytes !== 'function') {
      throw new Error('getPublicKeyBytes is required and must be a function')
    }
    this.#localPodId = localPodId
    this.#getPublicKeyBytes = getPublicKeyBytes
    this.#signalingUrl = signalingUrl || null
    this.#iceServers = iceServers || null
    this.#onLog = onLog || (() => {})
    this.#maxConsumedNonces = Number.isInteger(maxConsumedNonces) && maxConsumedNonces > 0
      ? maxConsumedNonces
      : DEFAULT_MAX_CONSUMED_NONCES
  }

  /**
   * Number of tokens currently held in the replay set. Entries age out
   * once they are past the token TTL. Exposed for observability and tests.
   * @returns {number}
   */
  get consumedTokenCount() {
    this.#pruneConsumedNonces()
    return this.#consumedNonces.size
  }

  /**
   * Forget every consumed nonce, so previously used tokens validate again.
   *
   * Only for tests and for deliberately resetting a pairing session. Calling
   * this in production re-opens the replay window for any token still inside
   * its TTL.
   */
  forgetConsumedTokens() {
    this.#consumedNonces.clear()
  }

  /**
   * Drop replay-set entries that are past their expiry, and enforce the cap.
   * @param {number} [now]
   */
  #pruneConsumedNonces(now = Date.now()) {
    for (const [key, expiresAt] of this.#consumedNonces) {
      if (expiresAt <= now) this.#consumedNonces.delete(key)
    }
    // Map iterates in insertion order, so the front is the oldest.
    while (this.#consumedNonces.size > this.#maxConsumedNonces) {
      const oldest = this.#consumedNonces.keys().next()
      if (oldest.done) break
      this.#consumedNonces.delete(oldest.value)
    }
  }

  /**
   * Replay-set key for a token. A nonce is only meaningful relative to the
   * pod that issued it, so both are part of the key.
   * @param {ConnectionToken} token
   * @returns {string}
   */
  #nonceKey(token) {
    return `${token.podId}\u0000${token.nonce}`
  }

  /**
   * Generate a connection token containing this peer's identity and
   * connection parameters.
   *
   * @returns {Promise<ConnectionToken>}
   */
  async generateToken() {
    const pubKeyBytes = await this.#getPublicKeyBytes()
    const publicKey = toBase64Url(pubKeyBytes)
    const nonce = randomHex(16)

    /** @type {ConnectionToken} */
    const token = {
      podId: this.#localPodId,
      publicKey,
      nonce,
      timestamp: Date.now(),
    }

    if (this.#signalingUrl) token.signalingUrl = this.#signalingUrl
    if (this.#iceServers) token.iceServers = this.#iceServers

    this.#onLog(2, `Generated connection token for pod ${this.#localPodId}`)
    return token
  }

  /**
   * Encode a connection token as a base64url JSON string for clipboard sharing.
   *
   * @param {ConnectionToken} token
   * @returns {string}
   */
  encodeToken(token) {
    const json = JSON.stringify(token)
    const bytes = new TextEncoder().encode(json)
    return toBase64Url(bytes)
  }

  /**
   * Decode a base64url-encoded token string back into a ConnectionToken.
   *
   * This is the first thing in the library that touches a scanned QR code or
   * a pasted clipboard string -- the least trustworthy input it handles -- so
   * it reports failure in one way instead of leaking whatever the platform
   * happened to throw. Previously a malformed string surfaced a raw
   * `DOMException` from `atob` or a `SyntaxError` from `JSON.parse`, neither
   * of which the signature mentioned and neither of which says anything
   * useful to the person holding the phone.
   *
   * Every failure is now a {@link TokenDecodeError} whose `cause` is the
   * original platform error, and input longer than `maxLength` is refused
   * before any allocation, so a hostile QR cannot ask for arbitrary memory.
   *
   * @param {string} encoded - base64url-encoded JSON string
   * @param {object} [opts]
   * @param {number} [opts.maxLength=MAX_ENCODED_TOKEN_LENGTH] - Reject input
   *   longer than this many characters without decoding it.
   * @returns {ConnectionToken}
   * @throws {TokenDecodeError} On non-string, oversized, non-base64url,
   *   non-JSON, or non-object input.
   */
  static decodeToken(encoded, { maxLength = MAX_ENCODED_TOKEN_LENGTH } = {}) {
    if (typeof encoded !== 'string') {
      throw new TokenDecodeError(`Token must be a string, got ${typeof encoded}`)
    }
    if (encoded.length === 0) {
      throw new TokenDecodeError('Token is empty')
    }
    if (encoded.length > maxLength) {
      throw new TokenDecodeError(
        `Token is too long: ${encoded.length} characters, limit is ${maxLength}`,
      )
    }

    let bytes
    try {
      bytes = fromBase64Url(encoded)
    } catch (cause) {
      throw new TokenDecodeError('Token is not valid base64url', { cause })
    }

    let parsed
    try {
      parsed = JSON.parse(new TextDecoder().decode(bytes))
    } catch (cause) {
      throw new TokenDecodeError('Token is not valid JSON', { cause })
    }

    // JSON.parse happily returns 123, null or "str". The declared return type
    // is an object, and validateToken() would only reject those later with a
    // vaguer message, so reject here.
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new TokenDecodeError(
        `Token JSON is not an object (got ${Array.isArray(parsed) ? 'array' : parsed === null ? 'null' : typeof parsed})`,
      )
    }
    return parsed
  }

  /**
   * Validate a received connection token.
   *
   * Checks: has podId, has publicKey, has nonce, not self, not expired
   * (5min TTL), not more than 30s in the future, and **not previously used**.
   *
   * Tokens are single use. On success the token's nonce is recorded, and any
   * later token carrying the same podId+nonce is rejected with
   * `'Token already used'`. This is what makes a token shared over an
   * observable channel — a QR code on a screen, a clipboard, a screenshot —
   * safe to show: capturing it buys one pairing at most, not five minutes of
   * unlimited pairings.
   *
   * Pass `{ consume: false }` to check a token without spending it (e.g. to
   * show the user what they scanned before they confirm). The token is then
   * still redeemable, so a consuming call must follow before it is acted on.
   *
   * @param {ConnectionToken} token
   * @param {object} [opts]
   * @param {boolean} [opts.consume=true] - Record the nonce on success
   * @returns {{ valid: boolean, error?: string }}
   */
  validateToken(token, { consume = true } = {}) {
    if (!token || typeof token !== 'object') {
      return { valid: false, error: 'Token is not an object' }
    }
    if (!token.podId || typeof token.podId !== 'string') {
      return { valid: false, error: 'Token missing podId' }
    }
    if (!token.publicKey || typeof token.publicKey !== 'string') {
      return { valid: false, error: 'Token missing publicKey' }
    }
    if (!token.nonce || typeof token.nonce !== 'string') {
      return { valid: false, error: 'Token missing nonce' }
    }
    if (token.podId === this.#localPodId) {
      return { valid: false, error: 'Cannot connect to self' }
    }
    if (typeof token.timestamp !== 'number') {
      return { valid: false, error: 'Token missing timestamp' }
    }
    const now = Date.now()
    const age = now - token.timestamp
    if (age > TOKEN_TTL_MS) {
      return { valid: false, error: 'Token expired' }
    }
    // Reject tokens with future timestamps (clock skew tolerance: 30s)
    if (age < -30_000) {
      return { valid: false, error: 'Token timestamp is in the future' }
    }

    // Single use. Age out entries first so the set stays bounded by the TTL.
    this.#pruneConsumedNonces(now)
    const key = this.#nonceKey(token)
    if (this.#consumedNonces.has(key)) {
      this.#onLog(1, `Rejected replayed connection token from pod ${token.podId}`)
      return { valid: false, error: 'Token already used' }
    }
    if (consume) {
      // Remember it for as long as it could still be presented.
      this.#consumedNonces.set(key, token.timestamp + TOKEN_TTL_MS)
    }

    return { valid: true }
  }

  /**
   * Generate a QR code data URL for a connection token.
   *
   * Returns the encoded token string suitable for an external QR library,
   * or null if generation is not available in the current environment.
   *
   * @param {ConnectionToken} token
   * @returns {Promise<string|null>}
   */
  async generateQRDataURL(token) {
    const encoded = this.encodeToken(token)
    // QR generation requires a canvas or external library.
    // Return the encoded string for use with an external QR renderer.
    // In a browser with a QR library loaded, this could be extended
    // to produce an actual data:image/png;base64,... URL.
    this.#onLog(2, 'QR generation requires external library; returning encoded token')
    return encoded
  }
}

/**
 * @typedef {object} ConnectionToken
 * @property {string} podId - Peer's pod identifier
 * @property {string} publicKey - base64url-encoded public key
 * @property {string} [signalingUrl] - Optional signaling server URL
 * @property {object[]} [iceServers] - Optional ICE server configs
 * @property {string} nonce - Random hex nonce
 * @property {number} timestamp - Unix timestamp in ms
 */

// ---------------------------------------------------------------------------
// HandshakeCoordinator
// ---------------------------------------------------------------------------

/** Ends an attempt to answer an offer when a newer offer of the same peer has come. */
const REPLACED = new Error('replaced by a newer offer')

/** The time between two answers to the same peer when the first failed. */
const ANSWER_INTERVAL_MS = 250

/** The time an answer gets before a newer offer of the same peer takes its place. ICE needs a round trip to connect, and nothing says earlier how long that is. */
const ANSWER_TURN_MS = 400

/** The same once ICE is connected: the peer has our answer, and only DTLS and the data channel are left. Longer on a slow network, see `turnOf()`. */
const CONNECTING_ANSWER_MS = 1000

/** The longest that becomes on a slow network. */
const SLOW_ANSWER_MS = 3000

/** How long a whole connection takes, in multiples of the time until ICE is connected: about 5 (one round trip for ICE, four for DTLS and SCTP), and some reserve. */
const CONNECTION_PER_ICE = 6

/** The same for an offer whose sender the signalling server vouched for, when the newer one has no such word (the peer may have changed servers). */
const VERIFIED_ANSWER_MS = 3000

/** `code` of the error with which a WebRTCTransport gives up because the answer it uses was probably not for its offer. */
const TWO_ANSWERS = 'WEBRTC_TWO_ANSWERS'

/** The same when the connection closed by itself right after the answer, which happens rarely in Node (#570). A dial tries once more then. */
const CLOSED_EARLY = 'WEBRTC_CLOSED_EARLY'

/** The longest pause before a dial offers again, from the second time on. Random, as two tabs with the same id would else offer in step and each get the other's answer. */
const OFFER_AGAIN_PAUSE_MS = 3000

/** How long an answer may take before a dial that waits for it asks for another offer. Up to twice as long on a slow network, see `stuckAfter()`. */
const STUCK_ANSWER_MS = 5000

/** The time between the word that a peer has registered (again) and what is sent to it then: its page may begin to listen only after that. */
const REGISTERED_PAUSE_MS = 200

/**
 * A dial repeats what it has sent when the peer has registered again. The first two times it does so at once; from the third on there
 * is this much time since the last one, twice as much each time, at most `MAX_REGISTERED_INTERVAL_MS`: a peer that keeps losing its
 * signalling must not make this side offer all the time.
 */
const REGISTERED_INTERVAL_MS = 1000
const MAX_REGISTERED_INTERVAL_MS = 8000

/** How often a dial that must not close its attempt without signalling looks whether that is back. */
const SIGNALLING_CHECK_MS = 500

/**
 * How long a dial looks whether a connected peer that has left the signalling server and come back is a new page. A page that has
 * the connection still says nothing, so for that peer it is a wait.
 */
const RETURN_CHECK_MS = 3000

/** The same when somebody has answered but no connection has come of it: the dial then returns the one that is there, and the new one may still open. */
const RETURN_REACTING_MS = 10_000

/** How many connections with a peer stay open beside the newest one, for an application that does not close them. */
const MAX_PREVIOUS = 2

/** How often a pause looks whether signalling is still there. A signalling client does not have to tell when it closes. */
const PAUSE_CHECK_MS = 100

/** How long an offer (or a request for one) that came while connected is remembered, for a connection that turns out to be closing. */
const REMEMBER_MS = 5000

/** How many replaced offers of a negotiation are remembered, so that a late copy of one is not answered again. */
const MAX_REPLACED = 32

/** What every offer for a data channel contains (RFC 8839, 8841 and 8842). */
const DATA_CHANNEL_SDP = [/^v=0\r?$/m, /^m=application /m, /^a=ice-ufrag:/m, /^a=ice-pwd:/m, /^a=fingerprint:/m]

/** Whether an offer can lead to a connection at all, as far as one can see without trying. */
function isUsableOffer(offer) {
  return typeof offer?.sdp === 'string' && DATA_CHANNEL_SDP.every((line) => line.test(offer.sdp))
}

/** A repeat for a peer that has registered again is made now: note when the next one may be. @param {{ repeats?: number, repeatFrom?: number }} state */
function countRepeat(state) {
  state.repeats = (state.repeats ?? 0) + 1
  state.repeatFrom = state.repeats < 2 ? 0 : Date.now() + Math.min(REGISTERED_INTERVAL_MS * 2 ** (state.repeats - 2), MAX_REGISTERED_INTERVAL_MS)
}

/** How long that is from now. */
const untilRepeat = (state) => Math.max(0, (state.repeatFrom ?? 0) - Date.now())

/** The ICE user name fragment of an offer. */
const iceUfragOf = (offer) => /^a=ice-ufrag:(\S+)/m.exec(offer?.sdp)?.[1]

/** What both sides call a connection: the ICE user name fragment of its offer. `undefined` if the transport does not tell. */
const nameOf = (entry) => ('offer' in entry ? iceUfragOf(entry.offer) : entry.transport?.offeredIceUfrag) ?? undefined

const isOpen = (entry) => entry.connected && entry.transport.state !== 'closed'

/** Whether a dial that waits should fail with this negotiation: not when it is about an offer that could not lead to a connection. */
function isWorthJoining(entry) {
  return entry.connected || !('offer' in entry) || isUsableOffer(entry.offer) || isUsableOffer(entry.next?.offer)
}

/** How long an answer may take on this transport before a newer offer takes its place, by what is known of its ICE now. */
function turnOf(transport) {
  const { iceState, iceConnectedMs = 0 } = transport?.getStats?.() ?? {}
  if (!['connected', 'completed'].includes(iceState)) return ANSWER_TURN_MS
  return Math.min(SLOW_ANSWER_MS, Math.max(CONNECTING_ANSWER_MS, iceConnectedMs * CONNECTION_PER_ICE))
}

/** How long an answer may take on this transport before a dial that waits for it asks for another offer. */
function stuckAfter(transport) {
  const { iceState, iceConnectedMs = 0 } = transport?.getStats?.() ?? {}
  if (!['connected', 'completed'].includes(iceState)) return STUCK_ANSWER_MS
  return Math.min(2 * STUCK_ANSWER_MS, Math.max(STUCK_ANSWER_MS, iceConnectedMs * CONNECTION_PER_ICE))
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, timerMs(ms)))

/** A dial (or an answer) took too long. `code` is for applications. */
function timeoutError(message = 'Connection timeout') {
  return Object.assign(new Error(message), { code: 'CONNECTION_TIMEOUT' })
}

/** `promise`, or a rejection after `ms`. */
function within(promise, ms) {
  let timer
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(timeoutError()), timerMs(ms)) }),
  ]).finally(() => clearTimeout(timer))
}

/** Close a transport that was given up. */
function closeQuietly(transport) {
  if (transport.state === 'closed') return
  try {
    Promise.resolve(transport.close?.()).catch((e) => silentCatch('handshake', 'close-given-up-transport', e))
  } catch (e) { silentCatch('handshake', 'close-given-up-transport', e) }
}

/**
 * Orchestrates the full connection flow: discovery -> transport selection ->
 * handshake -> session establishment.
 *
 * Brings together SignalingClient and TransportFactory to connect two peers,
 * whether via a signaling server or via a direct-input connection token.
 */
export class HandshakeCoordinator {
  /** @type {SignalingClient|null} */
  #signalingClient

  /** @type {object|null} TransportFactory */
  #transportFactory

  /** @type {string} */
  #localPodId

  /** @type {Function} */
  #onLog

  /** @type {Map<string, Set<Function>>} */
  #listeners = new Map()

  /**
   * Tracks, per remote pod, the Promise for this coordinator's one and only
   * negotiation with that peer -- whichever of connectToPeer()'s own offer
   * or acceptConnection()'s handling of an incoming offer actually runs.
   * Both methods consult and populate this map so that "glare" -- two pods
   * each calling connectToPeer() on the other at close to the same time --
   * always settles on exactly one negotiation instead of each side racing
   * its own offerer AND answerer RTCPeerConnection for the same remote pod
   * (four connections total for one pair instead of one each). See #202.
   * @type {Map<string, PeerEntry>}
   *
   * @typedef {object} PeerEntry
   * @property {Promise<{transport: object, sessionInfo: object}>} promise - The session, for everybody who asks for it.
   * @property {object|null} transport - The transport it is (being) set up on: one at a time.
   * @property {boolean} connected
   * @property {number} [callers] - Offering side: how many connectToPeer() calls still wait for it.
   * @property {number} [deadline] - Offering side: when the time of the last of them is over.
   * @property {(error?: Error) => void} [end] - Offering side: give it up.
   * @property {boolean} [over] - Offering side: it was given up.
   * @property {object} [offer] - Answering side: the offer that is being answered.
   * @property {object} [opts] - Answering side: the options of that acceptConnection().
   * @property {{ offer: object, opts?: object, at: number }|null} [next] - The newest offer, or request for one, that has not been acted
   *   on. While an offer is being answered it takes over when that one has had its turn (see `turnOf()`); once connected it counts if the connection closes soon.
   * @property {Set<string>} [replaced] - Answering side: the SDP of the offers that were replaced.
   * @property {number|null} [startedAt] - Answering side: when the attempt that is under way began, null between two attempts.
   * @property {object} [replaceTimer] - Answering side: runs until `next` takes over.
   * @property {boolean} [answered] - Offering side: an answer has come.
   * @property {number} [answeredAt] - Offering side: when it came.
   * @property {number} [since] - Offering side: when the dial began.
   * @property {object} [failed] - Offering side: the timer that ends it, as the peer could not answer the last offer either.
   * @property {boolean} [askedAgain] - Offering side: the peer has asked for another offer since.
   * @property {boolean} [retried] - Offering side: it has offered once more, as a connection closed by itself. It does so only once.
   * @property {object} [deserted] - Offering side: the transport that the peer has given up, see `#handleOfferRequest()`.
   * @property {boolean} [gone] - Offering side: the server has said since the last offer that the peer is not there.
   * @property {object} [returned] - Offering side: the transport whose offer the page that is there now does not know, see `#handleRegistered()`.
   * @property {number} [askedAt] - Answering side: when a dial last asked for another offer, as the answer led to nothing.
   * @property {number} [askPause] - Answering side: the time from then to the next such request.
   * @property {(err: Error) => void} [abort] - Answering side: end the attempt that is under way.
   * @property {boolean} [away] - Connected: the server has said that the peer is not there.
   * @property {boolean} [back] - Connected: and then that it has registered again. It may be a new page that does not know this connection.
   * @property {boolean} [checked] - A dial has looked since then whether it is.
   * @property {boolean} [looks] - Offering side: the last offer was made beside an open connection. A peer that has that one, too, ignores the offer.
   */
  #peerConnections = new Map()

  /**
   * An open connection with a peer that has been away, while another one is being made beside it (#562): the peer may be a new page, or
   * still have this one. It is never closed here. It comes back into `#peerConnections` if no other one opens.
   * `waiting`: the dials that have not returned yet. `asked`: the peer has asked for an offer meanwhile, and nothing was done about it.
   * @type {Map<string, { entry: PeerEntry, attempts: number, waiting: number, silentAt: number, asked?: boolean }>}
   */
  #stayed = new Map()

  /**
   * Deferred resolvers for connectToPeer() calls that lost the glare
   * tie-break (see #isDesignatedOfferer) and are waiting for
   * acceptConnection() to finish handling the designated offerer's
   * incoming offer for the same remotePodId, instead of sending a second,
   * competing offer of their own.
   * @type {Map<string, Array<{ resolve: Function, reject: Function }>>}
   */
  #glareWaiters = new Map()

  /**
   * For each peer whose offer a dial waits for: how many dials, and whether the server has said since the last request that the peer is
   * not there.
   * @type {Map<string, { dials: number, gone: boolean, timer: any }>}
   */
  #asking = new Map()

  /** When a peer whose offer was answered in vain may be answered again. @type {Map<string, number>} */
  #answerFrom = new Map()

  /** By peer: the connections beside which a newer one was made, oldest first, as long as they are open. @type {Map<string, object[]>} */
  #previous = new Map()

  /** Offers whose sender the signalling server vouched for (`sourceVerified`). @type {WeakSet<object>} */
  #verifiedOffers = new WeakSet()

  /** The signalling connection an offer came on (`sourceSession`), if the server says that. @type {WeakMap<object, string>} */
  #sessionOf = new WeakMap()

  /** Offers of a page whose signalling connection has closed since. A newer offer need not wait for them. @type {WeakSet<object>} */
  #goneOffers = new WeakSet()

  /** @type {object[]|null} Default ICE servers for every WebRTC transport */
  #iceServers

  /** @type {'all'|'relay'|undefined} Default iceTransportPolicy */
  #iceTransportPolicy

  /** @type {() => number} */
  #random

  /**
   * @param {object} opts
   * @param {string} opts.localPodId - Local pod identifier
   * @param {SignalingClient} [opts.signalingClient] - Signaling client instance
   * @param {object} [opts.transportFactory] - TransportFactory instance
   * @param {Function} [opts.onLog] - Logging callback (level, msg)
   * @param {object[]} [opts.iceServers] - Default STUN/TURN servers for every
   *   WebRTC transport this coordinator creates (offer side, answer side and
   *   connectViaToken). A per-call `iceServers` overrides it.
   * @param {'all'|'relay'} [opts.iceTransportPolicy] - Default
   *   `iceTransportPolicy` for those transports ('relay' = TURN-only, which
   *   needs a `turn:`/`turns:` entry in `iceServers`). A per-call value
   *   overrides it.
   * @param {() => number} [opts._random] - Injectable `Math.random`
   */
  constructor({ localPodId, signalingClient, transportFactory, onLog, iceServers, iceTransportPolicy, _random } = {}) {
    if (!localPodId || typeof localPodId !== 'string') {
      throw new Error('localPodId is required and must be a non-empty string')
    }
    this.#localPodId = localPodId
    this.#signalingClient = signalingClient || null
    this.#transportFactory = transportFactory || null
    this.#onLog = onLog || (() => {})
    this.#iceServers = iceServers || null
    this.#iceTransportPolicy = iceTransportPolicy
    this.#random = _random || Math.random

    // Wire incoming offer events from signaling client
    if (this.#signalingClient) {
      this.#signalingClient.onOffer((data, fromPodId) => {
        if (this.#stillHas(fromPodId, data.offer?.keeps)) return
        if (data.sourceVerified === true && data.offer && typeof data.offer === 'object') this.#verifiedOffers.add(data.offer)
        if (typeof data.sourceSession === 'string' && data.offer && typeof data.offer === 'object') this.#sessionOf.set(data.offer, data.sourceSession)
        this.#fire('incoming', { remotePodId: fromPodId, offer: data.offer })
      })
      this.#signalingClient.onRequestOffer?.((data, fromPodId) => { if (!this.#stillHas(fromPodId, data?.keeps)) this.#handleOfferRequest(fromPodId) })
      this.#signalingClient.onOfferFailed?.((data, fromPodId) => this.#handleOfferFailed(fromPodId, data?.iceUfrag))
      this.#signalingClient.onRegistrationRefused?.((error) => this.#handleRefusal(error))
      this.#signalingClient.onPeerAbsent?.((podId) => this.#handleAbsent(podId))
      this.#signalingClient.onPeerGone?.((podId, session) => this.#handleGone(podId, session))
      this.#signalingClient.onPeerRegistered?.((podId) => this.#handleRegistered(podId))
      this.#signalingClient.onAnswer?.((data, fromPodId) => {
        const entry = this.#peerConnections.get(fromPodId)
        // An answer may name its offer. One to another offer, for example from before a reload, is not used by the transport.
        // `undefined`: a transport that does not say what it offered.
        const offered = entry?.transport ? entry.transport.offeredIceUfrag : null
        const names = data?.answer?.answers
        if (typeof names === 'string' && offered !== undefined && names !== offered) return
        if (entry && !entry.answered) Object.assign(entry, { answered: true, answeredAt: Date.now() })
      })
    }
  }

  /**
   * Resolve the WebRTC transport options carrying ICE configuration.
   * Precedence: per-call value > `fallbackIceServers` (e.g. a token's) >
   * coordinator default. Keys are only present when a value exists, so a
   * coordinator with no ICE config leaves the transport's own defaults
   * (STUN list, 'all' policy) untouched. `config.iceServers` is kept for
   * factories/proxies that read the legacy shape.
   *
   * @param {{ iceServers?: object[], iceTransportPolicy?: string }} [perCall]
   * @param {object[]} [fallbackIceServers]
   * @returns {object}
   */
  #iceOpts(perCall = {}, fallbackIceServers) {
    const iceServers = perCall.iceServers ?? fallbackIceServers ?? this.#iceServers
    const iceTransportPolicy = perCall.iceTransportPolicy ?? this.#iceTransportPolicy
    const out = { config: { iceServers: iceServers || [] } }
    if (iceServers) out.iceServers = iceServers
    if (iceTransportPolicy) out.iceTransportPolicy = iceTransportPolicy
    return out
  }

  /**
   * Initiate a connection to a remote peer via the signaling server.
   *
   * Uses the transport factory to negotiate the best transport, passing
   * the signaling client as the signaler bridge.
   *
   * Only the lower pod id of a pair sends an offer. When the local id is the
   * higher one this asks the remote pod for its offer and waits for it, so a
   * pod that is online and only listening (`onIncomingConnection()`) can be
   * reached from either side. A remote release that does not know the request
   * ignores it, and the call times out unless that pod dials too.
   *
   * When the signalling server says during the call that the peer has left and registered again (its page was reloaded), the new
   * page gets a fresh offer, or is asked for one. The same when the peer was not there and comes.
   *
   * A connection that is open is given back, with one exception. If the server has said since then that the peer left and registered
   * again, its page may be a new one that does not know the connection. Then the call first tries to make another connection beside
   * it, and resolves with that if it opens. If the peer has not reacted after 3 s, or no connection has come of it after 10 s, the call
   * resolves with the one that was there, and the next calls do so at once. The earlier connection is not closed: a new one proves nothing about the earlier one. What was
   * found out about the peer over the earlier one, such as who it is, does not hold for the new one: check that again.
   *
   * @param {string} remotePodId - Target peer identifier
   * @param {object} [opts]
   * @param {object} [opts.endpoints] - Map of transport type -> constructor opts
   * @param {object[]} [opts.iceServers] - ICE server configs (overrides the constructor default)
   * @param {'all'|'relay'} [opts.iceTransportPolicy] - Overrides the constructor default
   * @param {number} [opts.timeout=30000] - The time for the whole dial in ms. Then the call rejects with `code: 'CONNECTION_TIMEOUT'`,
   *   and the attempt is closed, unless another call for the same peer has more time. When the signalling server refused the
   *   registration, so that the peer did not get the offer or the request for one, it rejects at once with `code: 'REGISTRATION_REFUSED'`.
   * @returns {Promise<{ transport: object, sessionInfo: object, previous?: object }>} `previous`: the transport of an earlier
   *   connection with this peer that was still open when this one was made beside it.
   */
  async connectToPeer(remotePodId, opts = {}) {
    if (!this.#transportFactory) {
      throw new Error('TransportFactory is required for connectToPeer')
    }
    if (!this.#signalingClient) {
      throw new Error('SignalingClient is required for connectToPeer')
    }
    const current = this.#current(remotePodId)
    if (current?.back && !current.checked) {
      this.#onLog(2, `${remotePodId} was away and is back: looking whether it still has the connection`)
      current.checked = true
      return this.#orStayed(remotePodId, this.#beside(remotePodId, () => this.#dial(remotePodId, opts), current))
    }
    const stayed = this.#stayed.get(remotePodId)
    if (stayed && !isOpen(stayed.entry)) this.#endLook(remotePodId)
    if (!this.#stayed.has(remotePodId)) return this.#dial(remotePodId, opts)
    if (isOpen(stayed.entry) && this.#lookIsOver(remotePodId, stayed)) return stayed.entry.promise
    return this.#orStayed(remotePodId, this.#beside(remotePodId, () => this.#dial(remotePodId, opts)))
  }

  /**
   * Make a connection while an open one with the same peer stays.
   * @param {string} remotePodId
   * @param {() => Promise<object>} attempt
   * @param {PeerEntry} [entry] - The open one, if it is not in `#stayed` yet.
   * @returns {Promise<object>} What `attempt` returned.
   */
  #beside(remotePodId, attempt, entry) {
    if (entry) {
      const looked = { entry, attempts: 0, waiting: 0, silentAt: Date.now() + RETURN_CHECK_MS }
      this.#stayed.set(remotePodId, looked)
      this.#peerConnections.delete(remotePodId)
      const closed = () => { if (!isOpen(entry)) this.#handleStayedClosed(remotePodId, looked) }
      const { transport } = entry
      if (typeof transport.onClose === 'function') transport.onClose(closed)
      else if (typeof transport.on === 'function') transport.on('close', closed)
    }
    const stayed = this.#stayed.get(remotePodId)
    stayed.attempts += 1
    const made = attempt()
    const settled = () => {
      stayed.attempts -= 1
      if (stayed.attempts > 0 || this.#stayed.get(remotePodId) !== stayed) return
      this.#stayed.delete(remotePodId)
      if (isOpen(stayed.entry) && !this.#peerConnections.has(remotePodId)) this.#peerConnections.set(remotePodId, stayed.entry)
    }
    made.then(settled, settled)
    return made
  }

  /** What `made` resolves to, or the connection that stayed: when `made` fails, or the look is over. `made` goes on then. */
  #orStayed(remotePodId, made) {
    const stayed = this.#stayed.get(remotePodId)
    const { entry } = stayed
    return new Promise((resolve, reject) => {
      stayed.waiting += 1
      let timer
      const look = () => {
        if (!isOpen(entry)) return
        if (this.#lookIsOver(remotePodId, stayed)) resolve(entry.promise)
        else timer = setTimeout(look, Math.max(50, Math.min(500, stayed.silentAt - Date.now())))
      }
      look()
      made.then(resolve, (err) => {
        if (isOpen(entry)) resolve(entry.promise)
        else reject(err)
      }).finally(() => clearTimeout(timer))
    }).finally(() => {
      stayed.waiting -= 1
      if (stayed.waiting === 0 && stayed.asked) this.#answerAsked(remotePodId, stayed)
    })
  }

  /**
   * The peer has asked for an offer while a dial looked whether it still has the connection that stayed. If the look has led to nothing,
   * the peer had that connection when our offer came, has closed it, and dials (#762): its request is acted on now. The close may arrive
   * much later, or never, so this does not wait for it.
   */
  #answerAsked(remotePodId, stayed) {
    stayed.asked = false
    const entry = this.#current(remotePodId)
    if (this.#isReacting(remotePodId) || (entry?.connected && entry !== stayed.entry) || this.#signalingClient.connected === false) return
    this.#onLog(2, `${remotePodId} has asked for an offer during the look`)
    this.#handleOfferRequest(remotePodId)
  }

  /** Whether a dial has waited long enough for a new page beside an open connection. */
  #lookIsOver(remotePodId, { silentAt }) {
    return Date.now() >= silentAt + (this.#isReacting(remotePodId) ? RETURN_REACTING_MS - RETURN_CHECK_MS : 0)
  }

  /**
   * The connection that stayed has closed while another one was tried. If the peer had it too, it has ignored the offer, or the
   * request for one, and nothing comes of that. A dial that still waits goes on with a new one. If none waits, the attempt is left for
   * a page that is slow to answer, until somebody dials (see `#endLook()`).
   */
  #handleStayedClosed(remotePodId, stayed) {
    if (this.#stayed.get(remotePodId) !== stayed || stayed.waiting === 0 || this.#isReacting(remotePodId)) return
    stayed.asked = false // it gets an offer now
    const entry = this.#peerConnections.get(remotePodId)
    if (!entry) this.#requestOffer(remotePodId)
    else if (entry.looks && entry.transport) this.#offerAgain(remotePodId, entry)
  }

  /**
   * End an attempt beside a connection that stayed, if nobody has reacted to it and no dial waits for it, so that a new one can begin.
   * @param {string} remotePodId
   * @returns {boolean} Whether there was one, and it is over.
   */
  #endLook(remotePodId) {
    const stayed = this.#stayed.get(remotePodId)
    const entry = this.#peerConnections.get(remotePodId)
    if (!stayed || stayed.waiting > 0 || this.#isReacting(remotePodId) || (entry && !entry.looks)) return false
    if (isOpen(stayed.entry) && !this.#lookIsOver(remotePodId, stayed)) return false // it may still be on its way
    this.#stayed.delete(remotePodId)
    entry?.end()
    if (isOpen(stayed.entry)) this.#peerConnections.set(remotePodId, stayed.entry)
    return true
  }

  /** Give up the offer that is out, and let the same dial make a new one. */
  #offerAgain(remotePodId, entry) {
    entry.returned = entry.transport
    closeQuietly(entry.transport)
    // The close has taken this entry out. The dial goes on, so a request that comes right now is not for a new one.
    if (!this.#peerConnections.has(remotePodId)) this.#peerConnections.set(remotePodId, entry)
  }

  /** Whether the peer has answered an offer since, or sent one that is being answered. */
  #isReacting(remotePodId) {
    const entry = this.#peerConnections.get(remotePodId)
    return Boolean(entry && ('offer' in entry || entry.answered))
  }

  /** Whether the open connection that a peer says it still has is open here too. Then its offer, or request for one, is only to find that out. */
  #stillHas(remotePodId, keeps) {
    if (typeof keeps !== 'string') return false
    const has = [this.#peerConnections.get(remotePodId), this.#stayed.get(remotePodId)?.entry].some((entry) => entry && isOpen(entry) && nameOf(entry) === keeps)
    if (has) this.#onLog(2, `${remotePodId} still has the connection that is open here`)
    return has
  }

  /** The signalling client for an offer: with a connection that stays, the offer names it. */
  #offeringSignaler(remotePodId) {
    const stayed = this.#stayed.get(remotePodId)
    const keeps = stayed && isOpen(stayed.entry) ? nameOf(stayed.entry) : undefined
    if (keeps === undefined) return this.#signalingClient
    return new Proxy(this.#signalingClient, {
      get(client, key) {
        if (key === 'sendOffer') return (to, offer) => client.sendOffer(to, { type: offer.type, sdp: offer.sdp, keeps })
        const value = Reflect.get(client, key, client)
        return typeof value === 'function' ? value.bind(client) : value
      },
    })
  }

  /** `connectToPeer()` without a look at a connection that stays. */
  async #dial(remotePodId, opts) {
    const timeout = Math.min(opts.timeout || DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS)

    // Glare handling (#202): reuse whatever negotiation with this
    // remotePodId is already in flight or established, rather than
    // starting a second, competing one.
    const deadline = Date.now() + timeout
    const existing = this.#current(remotePodId)
    if (existing && isWorthJoining(existing)) {
      this.#onLog(2, `Reusing existing connection/negotiation with ${remotePodId}`)
      if (existing.connected) return existing.promise
      if (this.#isDesignatedOfferer(remotePodId)) return this.#upTo(existing, timeout)
      // An offer that is being answered. It may be one that remotePodId has given up on (our answer was lost): if it comes to
      // nothing, ask for a new one in the time that is left (#559).
      const stopAsking = this.#askWhenStuck(remotePodId)
      try {
        return await within(existing.promise, timeout)
      } catch (e) {
        if (Date.now() >= deadline) throw e
        this.#onLog(2, `The negotiation with ${remotePodId} failed, asking for a new offer: ${e?.message ?? e}`)
      } finally {
        stopAsking()
      }
    }

    if (!this.#isDesignatedOfferer(remotePodId)) {
      // Both sides discover each other independently and both call
      // connectToPeer() on each other at close to the same time -- classic
      // WebRTC "glare". Resolve it with a deterministic tie-breaker both
      // sides can compute alone, with no further coordination: the pod
      // whose ID sorts lower is always the designated offerer. We are not
      // it, so don't race our own offer -- wait for remotePodId's offer to
      // arrive over signaling and be handled by acceptConnection(), and
      // adopt that session instead. remotePodId may only be listening, with
      // no reason of its own to dial us, so ask it for that offer (#507).
      if (this.#signalingClient.refusal) throw this.#signalingClient.refusal // on the other side, sending an offer says so
      this.#onLog(2, `Deferring to ${remotePodId} as designated offerer (glare tie-break)`)
      const askAndWait = () => {
        const waiting = this.#waitForPeerConnection(remotePodId, deadline - Date.now())
        this.#requestOffer(remotePodId)
        return waiting
      }
      const stopAsking = this.#askWhenStuck(remotePodId)
      return askAndWait().catch((e) => {
        if (e?.code !== CLOSED_EARLY || Date.now() >= deadline || this.#signalingClient.connected === false) throw e
        this.#onLog(2, `Waiting for another offer of ${remotePodId}: the connection closed by itself`)
        return askAndWait()
      }).finally(stopAsking)
    }

    this.#onLog(2, `Initiating connection to ${remotePodId}`)

    const endpointOpts = opts.endpoints || { webrtc: this.#iceOpts(opts) }

    const entry = { transport: null, connected: false, since: Date.now() }
    const offerOnce = async () => {
      const transport = await this.#transportFactory.negotiate(
        this.#localPodId,
        remotePodId,
        this.#offeringSignaler(remotePodId),
        endpointOpts,
      )
      if (entry.over) {
        closeQuietly(transport)
        throw timeoutError()
      }
      entry.transport = transport
      entry.gone = false
      const stayed = this.#stayed.get(remotePodId)
      entry.looks = Boolean(stayed && isOpen(stayed.entry))
      this.#forgetWhenClosed(remotePodId, entry, transport)

      // TransportFactory.negotiate() returns a transport that has been
      // created but not yet connected (see its docstring) -- no offer,
      // answer or ICE candidate has crossed the wire yet. Mirror
      // acceptConnection()'s `await transport.handleOffer(offer)` on the
      // answerer side by actually driving the handshake here before this
      // session is adopted as 'connected'.
      if (typeof transport.connect === 'function') {
        await transport.connect()
      }
      return transport
    }
    entry.promise = (async () => {
      let attempt = offerOnce()
      let again = 0
      while (true) {
        try {
          const transport = await attempt
          return this.#connected(remotePodId, entry, transport, `Connected to ${remotePodId} via ${transport.type}`)
        } catch (err) {
          // The answer in use belonged to another offer, for example one that this pod sent before its page was reloaded, or the
          // connection closed by itself (once). An offer takes only one answer, so make a new one, in the time that is left.
          const left = entry.deadline - Date.now()
          const returned = Boolean(entry.returned && entry.returned === entry.transport)
          const early = !returned && !entry.retried && (err?.code === CLOSED_EARLY || (entry.deserted && entry.deserted === entry.transport))
          if (!(returned || early || err?.code === TWO_ANSWERS) || left <= 0 || this.#signalingClient.connected === false) throw err
          // The close of that transport has just taken this entry out. If somebody has dialled since, that dial goes on instead.
          const newer = this.#peerConnections.get(remotePodId)
          if (newer && newer !== entry) return this.#upTo(newer, left)
          this.#onLog(2, `Offering to ${remotePodId} again: ${returned ? 'it was away and has registered again' : early ? 'the connection closed by itself' : 'the answer was not for our offer'}`)
          Object.assign(entry, { transport: null, answered: false })
          this.#peerConnections.set(remotePodId, entry)
          const pause = returned || early || again === 0 ? 0 : Math.min(left, this.#random() * OFFER_AGAIN_PAUSE_MS)
          if (early) entry.retried = true
          else if (!returned) again += 1
          for (const until = Date.now() + pause; Date.now() < until;) {
            await sleep(Math.min(PAUSE_CHECK_MS, until - Date.now()))
            if (this.#signalingClient.connected === false) throw err
          }
          if (entry.over || Date.now() >= entry.deadline) throw err
          attempt = offerOnce().catch((e) => {
            if (entry.transport) closeQuietly(entry.transport)
            throw e
          })
        }
      }
    })()

    this.#endable(remotePodId, entry)
    this.#settlePeerConnection(remotePodId, entry)
    return this.#upTo(entry, timeout)
  }

  /**
   * Accept an incoming connection from a remote peer.
   *
   * Handles an incoming WebRTC offer by creating a transport via the
   * factory and invoking its handleOffer method. When `offer` is a request
   * for one (`{ type: 'request-offer' }`, see onIncomingConnection), accepting
   * means sending our own offer.
   *
   * One offer of a peer is answered at a time, on one transport. The same offer again joins the answer that is under way. A
   * different one means that the peer gave up on the first (our answer was lost): it takes the place of the first, but not before
   * that has had 400 ms (one to 3 s when its ICE is connected by then, depending on how long ICE took; 3 s when the signalling
   * server vouched for the sender of the first one and not of the new one), and of several that wait only the newest counts. Everybody who waits gets the connection
   * that comes up. An offer without a usable SDP is refused and changes nothing, and one that was replaced before is not answered
   * again. An answer that leads to no connection in 35 s is given up; the side that offered has given up by then, after 30 s, and
   * can be asked for a new offer.
   *
   * Once connected, an offer changes nothing while the connection lives. If the peer closes the connection, or it breaks, within
   * 5 s after the offer, the peer had closed it and dialled again, and the offer is announced as `incoming` once more. After a
   * close on this side it is not.
   *
   * It is different when the signalling server has said since then that the peer left and registered again: its page may be a new one.
   * Then an offer is answered on a connection of its own, beside the open one. That one is not closed, whoever sent the offer, and if
   * the new one does not open it stays in use. Once the new one is open, `connectToPeer()` returns that. Who the peer is has to be
   * checked again on it.
   *
   * @param {string} remotePodId - Initiating peer identifier
   * @param {object} offer - SDP offer, or the request as `incoming` delivered it
   * @param {object} [opts]
   * @param {object[]} [opts.iceServers] - Overrides the constructor default
   * @param {'all'|'relay'} [opts.iceTransportPolicy] - Overrides the constructor default
   * @returns {Promise<{ transport: object, sessionInfo: object, previous?: object }>} `previous`: as from `connectToPeer()`
   */
  async acceptConnection(remotePodId, offer, opts = {}) {
    if (!this.#transportFactory) {
      throw new Error('TransportFactory is required for acceptConnection')
    }
    if (!this.#signalingClient) {
      throw new Error('SignalingClient is required for acceptConnection')
    }

    // The peer may not offer and asked us to. connectToPeer() reuses a
    // negotiation that has started since, so a repeated request is harmless.
    const open = this.#current(remotePodId)
    if (offer?.type === REQUEST_OFFER) {
      if (open?.back) open.checked = false
      return this.connectToPeer(remotePodId, opts)
    }
    if (open?.back && 'offer' in open && open.offer?.sdp !== offer?.sdp && !open.replaced.has(offer?.sdp) && isUsableOffer(offer)) {
      this.#onLog(2, `${remotePodId} was away and is back: answering its offer beside the open connection`)
      return this.#beside(remotePodId, () => this.#accept(remotePodId, offer, opts), open)
    }
    if (this.#stayed.has(remotePodId)) return this.#beside(remotePodId, () => this.#accept(remotePodId, offer, opts))
    return this.#accept(remotePodId, offer, opts)
  }

  /** `acceptConnection()` of an offer, without a look at a connection that stays. */
  async #accept(remotePodId, offer, opts) {
    // Glare handling (#202): mirror connectToPeer()'s dedup.
    const existing = this.#current(remotePodId)
    if (existing) {
      if (!('offer' in existing)) {
        // We are the designated offerer for this pair and already have our
        // own negotiation with remotePodId in flight or established. This
        // incoming offer is a late/duplicate glare offer from the side
        // that should have deferred to ours -- ignore it instead of
        // starting a second, competing negotiation.
        this.#onLog(1, `Ignoring incoming offer from ${remotePodId}: already the designated offerer (glare tie-break)`)
      } else if (existing.offer?.sdp === offer?.sdp || existing.replaced.has(offer?.sdp)) {
        this.#onLog(2, `Reusing existing negotiation with ${remotePodId}`)
      } else if (!isUsableOffer(offer)) {
        throw new Error(`The offer from ${remotePodId} has no usable SDP`)
      } else {
        this.#takeNext(remotePodId, existing, { offer, opts, at: Date.now() })
      }
      return existing.promise
    }

    this.#onLog(2, `Accepting connection from ${remotePodId}`)

    const entry = { transport: null, connected: false, offer, opts, next: null, replaced: new Set(), startedAt: null }
    entry.promise = (async () => {
      let from = this.#answerFrom.get(remotePodId) ?? 0
      while (true) {
        const wait = from - Date.now()
        if (wait > 0) await sleep(wait)
        if (entry.next) {
          // Closed in the meantime: an answer could not be sent.
          if (this.#signalingClient.connected === false) throw new Error('The signalling client is not connected')
          entry.replaced.add(entry.offer?.sdp)
          if (entry.replaced.size > MAX_REPLACED) entry.replaced.delete(entry.replaced.values().next().value)
          ;({ offer: entry.offer, opts: entry.opts } = entry.next)
          entry.next = null
        }
        entry.startedAt = Date.now()
        from = entry.startedAt + ANSWER_INTERVAL_MS
        try {
          return await this.#answer(remotePodId, entry)
        } catch (err) {
          if (!entry.next) {
            this.#answerAgainFrom(remotePodId, from)
            if (err?.code === CLOSED_EARLY) this.#sayOfferFailed(remotePodId, entry.offer)
            throw err
          }
        } finally {
          entry.startedAt = null
          clearTimeout(entry.replaceTimer)
          entry.replaceTimer = null
        }
      }
    })()

    this.#settlePeerConnection(remotePodId, entry)
    return entry.promise
  }

  /**
   * Another offer of a peer whose offer is being answered or was accepted: keep it if it is to be preferred to the ones before it,
   * and let it take over when the attempt under way has had its time.
   * @param {string} remotePodId
   * @param {PeerEntry} entry
   * @param {{ offer: object, opts?: object, at: number }} next
   */
  #takeNext(remotePodId, entry, next) {
    const verified = (offer) => this.#verifiedOffers.has(offer)
    if (entry.next && Date.now() - entry.next.at <= REMEMBER_MS && verified(entry.next.offer) && !verified(next.offer)) {
      this.#onLog(1, `Ignoring an offer from ${remotePodId}: the signalling server does not vouch for its sender, as it did before`)
      return
    }
    entry.next = next
    if (entry.connected || entry.startedAt === null) return
    this.#onLog(2, `New offer from ${remotePodId}: it replaces the one that is being answered`)
    this.#replaceInTime(entry)
  }

  /** Let `entry.next` take over when the attempt under way has had its time. */
  #replaceInTime(entry) {
    const verified = (offer) => this.#verifiedOffers.has(offer)
    clearTimeout(entry.replaceTimer)
    const unsure = verified(entry.offer) && !verified(entry.next.offer)
    // The page that made it has left the server, and the newer one is not from that page: nobody is there to finish the first.
    if (!unsure && this.#goneOffers.has(entry.offer) && !this.#goneOffers.has(entry.next.offer)) return entry.abort(REPLACED)
    const time = unsure ? VERIFIED_ANSWER_MS : ANSWER_TURN_MS
    const replaceAfter = (ms) => {
      const wait = entry.startedAt + ms - Date.now()
      if (wait > 0) entry.replaceTimer = setTimeout(replaceAfter, timerMs(wait), ms)
      else if (ms < turnOf(entry.transport)) replaceAfter(turnOf(entry.transport))
      else entry.abort(REPLACED)
    }
    replaceAfter(time)
  }

  /**
   * The server says that a signalling connection of a peer has closed. The page may live on, so nothing ends because of it. It only
   * takes away the time that an answer to it would have before a newer offer replaces it.
   * @param {string} remotePodId
   * @param {string} session
   */
  #handleGone(remotePodId, session) {
    const entry = this.#peerConnections.get(remotePodId)
    if (!entry || !('offer' in entry) || entry.connected) return
    for (const offer of [entry.offer, entry.next?.offer]) {
      if (offer && this.#sessionOf.get(offer) === session) this.#goneOffers.add(offer)
    }
    if (entry.next && entry.startedAt !== null && this.#goneOffers.has(entry.offer)) this.#replaceInTime(entry)
  }

  /**
   * While a dial waits for an answer that leads to nothing: the peer may be gone, for example because its page was reloaded, and be
   * back without knowing of the offer that is being answered. Ask it for a new one 5 s after the answer began (up to 10 s when
   * ICE is connected and took long, see `stuckAfter()`), and again after pauses of 10 s, 20 s and so on. A peer that is still at it offers again at most once for that.
   * When the server says that it was away and has registered again, it is asked sooner, see `#handleRegistered()`.
   * @param {string} remotePodId
   * @returns {() => void} Stop
   */
  #askWhenStuck(remotePodId) {
    const asking = this.#asking.get(remotePodId) ?? { dials: 0, gone: false, timer: null }
    this.#asking.set(remotePodId, asking)
    asking.dials += 1
    let timer
    const look = () => {
      const entry = this.#peerConnections.get(remotePodId)
      const now = Date.now()
      let due = now + STUCK_ANSWER_MS
      if (entry?.startedAt && !entry.connected) {
        due = Math.max(entry.startedAt + stuckAfter(entry.transport), (entry.askedAt ?? 0) + (entry.askPause ?? 0))
        if (due <= now) {
          entry.askedAt = now
          entry.askPause = 2 * (entry.askPause ?? STUCK_ANSWER_MS)
          due = now + entry.askPause
          this.#onLog(2, `The answer to ${remotePodId} leads to nothing, asking for a new offer`)
          this.#requestOffer(remotePodId)
        }
      }
      timer = setTimeout(look, Math.min(due - now, 500))
    }
    look()
    return () => {
      clearTimeout(timer)
      asking.dials -= 1
      if (asking.dials > 0) return
      clearTimeout(asking.timer)
      if (this.#asking.get(remotePodId) === asking) this.#asking.delete(remotePodId)
    }
  }

  /** Not fatal when it cannot be sent: the peer may still dial us before the timeout. */
  #requestOffer(remotePodId) {
    const asking = this.#asking.get(remotePodId)
    if (asking) asking.gone = false
    try {
      const stayed = this.#stayed.get(remotePodId)
      const keeps = stayed && isOpen(stayed.entry) ? nameOf(stayed.entry) : undefined
      this.#signalingClient.requestOffer?.(remotePodId, ...(keeps === undefined ? [] : [{ keeps }]))
    } catch (e) {
      this.#onLog(1, `Could not ask ${remotePodId} for an offer: ${e?.message ?? e}`)
    }
  }

  /** The peer waits for an answer that will not come, or for a connection that is gone. A dial that waits here still asks for an offer, in case the peer has given up. */
  #sayOfferFailed(remotePodId, offer) {
    const iceUfrag = iceUfragOf(offer)
    if (!iceUfrag || this.#signalingClient.connected === false) return
    try {
      this.#signalingClient.sendOfferFailed?.(remotePodId, iceUfrag)
    } catch (e) {
      this.#onLog(1, `Could not tell ${remotePodId} that its offer failed: ${e?.message ?? e}`)
    }
  }

  /** Do not answer a peer again before `time`. Entries that have passed are dropped here. */
  #answerAgainFrom(remotePodId, time) {
    this.#answerFrom.delete(remotePodId) // so that the oldest stay in front
    this.#answerFrom.set(remotePodId, time)
    for (const [podId, from] of this.#answerFrom) {
      if (from > Date.now()) break
      this.#answerFrom.delete(podId)
    }
  }

  /**
   * Answer `entry.offer` on a transport of its own.
   * @param {string} remotePodId
   * @param {PeerEntry} entry
   * @returns {Promise<{ transport: object, sessionInfo: object }>}
   * @throws `REPLACED` when `entry.next` takes over. The transport is closed whenever this throws.
   */
  async #answer(remotePodId, entry) {
    const { offer, opts } = entry
    let over = false
    let transport = null
    const aborted = new Promise((_, reject) => { entry.abort = reject })
    const timer = setTimeout(() => entry.abort(timeoutError()), ANSWER_TIMEOUT_MS)
    const answered = (async () => {
      const created = await this.#transportFactory.create('webrtc', {
        localPodId: this.#localPodId,
        remotePodId,
        signaler: this.#signalingClient,
        ...this.#iceOpts(opts),
      })
      if (over) return closeQuietly(created)
      transport = entry.transport = created
      this.#forgetWhenClosed(remotePodId, entry, transport)
      if (typeof transport.handleOffer === 'function') await transport.handleOffer(offer)
    })()
    try {
      await Promise.race([answered, aborted])
      if (entry.next && transport.state === 'closed') throw REPLACED // opened and closed at once: the peer has dialled again
      return this.#connected(remotePodId, entry, transport, `Accepted connection from ${remotePodId}`)
    } catch (err) {
      over = true
      if (entry.next) entry.transport = null // its close is not the end of this entry
      if (transport) closeQuietly(transport)
      throw err
    } finally {
      clearTimeout(timer)
      answered.catch(() => {})
      aborted.catch(() => {})
    }
  }

  /**
   * Connect to a peer using a DirectInputHandshake connection token.
   *
   * Parses the token, optionally creates a signaling client from the
   * token's signalingUrl, and negotiates a transport.
   *
   * Note on lifetimes: `TransportFactory.negotiate()` returns a transport that
   * has been *created but not yet connected* — no offer, answer or ICE
   * candidate has crossed the wire when it resolves. A signaler this method
   * created is therefore kept open past negotiate() and torn down on the
   * transport's `close` event instead. When the transport exposes no
   * `onClose()`, ownership passes to the caller via the returned `signaler`.
   * That is so for `WebRTCTransport`: its `connect()` can be called again after a
   * `close`, and needs the signaler for that.
   *
   * @param {ConnectionToken} token - Decoded connection token
   * @param {object} [transportFactory] - Override transport factory
   * @param {object} [opts]
   * @param {object[]} [opts.iceServers] - Overrides token.iceServers and the constructor default
   * @param {'all'|'relay'} [opts.iceTransportPolicy] - Overrides the constructor default
   * @returns {Promise<{ transport: object, sessionInfo: object, signaler: SignalingClient|null }>}
   *   `signaler` is the client this call created and still owns, or null when
   *   the coordinator's own signaling client was used.
   */
  async connectViaToken(token, transportFactory, opts = {}) {
    const factory = transportFactory || this.#transportFactory
    if (!factory) {
      throw new Error('TransportFactory is required for connectViaToken')
    }

    const remotePodId = token.podId
    this.#onLog(2, `Connecting via token to ${remotePodId}`)

    // Build a signaler — use existing client or create one from token's URL
    let signaler = this.#signalingClient
    let createdSignaler = false

    if (!signaler && token.signalingUrl) {
      signaler = new SignalingClient({
        url: token.signalingUrl,
        localPodId: this.#localPodId,
        onLog: this.#onLog,
      })
      await signaler.connect()
      createdSignaler = true
    }

    if (!signaler) {
      throw new Error('No signaling channel available (provide signalingClient or token.signalingUrl)')
    }

    const endpointOpts = {
      webrtc: this.#iceOpts(opts, token.iceServers),
    }

    try {
      const transport = await factory.negotiate(
        this.#localPodId,
        remotePodId,
        signaler,
        endpointOpts,
      )

      const sessionInfo = {
        localPodId: this.#localPodId,
        remotePodId,
        transportType: transport.type,
        establishedAt: Date.now(),
        viaToken: true,
      }

      this.#onLog(2, `Connected via token to ${remotePodId}`)

      // Do NOT disconnect here. negotiate() returns a created-but-unconnected
      // transport; the signaling channel is about to carry the offer, the
      // answer and every ICE candidate. Tear it down when the transport does.
      if (createdSignaler && signaler) {
        if (typeof transport.onClose === 'function') {
          transport.onClose(() => signaler.disconnect())
        } else {
          this.#onLog(
            1,
            'Transport exposes no onClose(); returning the signaling client for the caller to disconnect',
          )
        }
      }

      this.#fire('connected', { remotePodId, transport, sessionInfo })
      return { transport, sessionInfo, signaler: createdSignaler ? signaler : null }
    } catch (err) {
      // Clean up signaler we created on failure
      if (createdSignaler && signaler) {
        signaler.disconnect()
      }
      this.#fire('failed', { remotePodId, error: err.message })
      throw err
    }
  }

  /**
   * Register a callback for incoming connection requests.
   *
   * The callback receives ({ remotePodId, offer }) when another peer
   * initiates a connection via the signaling server. Pass both to
   * `acceptConnection()` to accept; do nothing to decline.
   *
   * `offer` is an SDP offer, or `{ type: 'request-offer' }` (no `sdp`) when
   * the caller has the higher pod id and so asks this pod to offer.
   *
   * @param {Function} cb
   */
  onIncomingConnection(cb) {
    this.on('incoming', cb)
  }

  // -- Event system ---------------------------------------------------------

  /**
   * Register a listener for a given event.
   * Events: 'connected', 'failed', 'incoming'
   *
   * @param {string} event
   * @param {Function} cb
   */
  on(event, cb) {
    if (!this.#listeners.has(event)) {
      this.#listeners.set(event, new Set())
    }
    this.#listeners.get(event).add(cb)
  }

  /**
   * Remove a listener for a given event.
   * @param {string} event
   * @param {Function} cb
   */
  off(event, cb) {
    const set = this.#listeners.get(event)
    if (set) set.delete(cb)
  }

  /** True when the signaling client is connected. */
  get connected() {
    return this.#signalingClient ? this.#signalingClient.connected : false
  }

  // -- Internal -------------------------------------------------------------

  /**
   * Deterministic glare tie-break (#202): exactly one side of any pod pair
   * is the designated offerer, decided purely from both pods' own IDs so
   * both sides agree without any further coordination -- neither needs to
   * know what the other is doing, only its ID. The lower podId is always
   * the designated offerer; the higher podId always defers to the
   * incoming offer instead of sending its own.
   * @param {string} remotePodId
   * @returns {boolean} true when the local pod is the designated offerer.
   */
  #isDesignatedOfferer(remotePodId) {
    return this.#localPodId < remotePodId
  }

  /**
   * A peer that may not offer asks for ours. It is a connection attempt like
   * an incoming offer, so the application decides: it is announced as
   * `incoming`, and acceptConnection() then sends the offer.
   * @param {string} remotePodId
   */
  #handleOfferRequest(remotePodId) {
    // Not ours to send: honouring it would bring glare back.
    if (!remotePodId || !this.#isDesignatedOfferer(remotePodId)) return
    this.#endLook(remotePodId) // the peer has no connection any more, and has ignored that offer while it had one
    const existing = this.#current(remotePodId)
    if (existing && !existing.back) {
      this.#onLog(2, `Ignoring offer request from ${remotePodId}: already negotiating or connected`)
      if (existing.failed) existing.askedAgain = true
      const stayed = this.#stayed.get(remotePodId)
      if (stayed && existing.looks && !existing.answered) stayed.asked = true // see `#answerAsked()`
      // Before its answer, the peer asks for the offer that is on its way (glare). After it, it has closed and dials again.
      if (existing.connected || existing.answered) existing.next = { offer: { type: REQUEST_OFFER }, at: Date.now() }
      if (existing.answered && !existing.connected && !existing.retried) this.#replaceIfDeserted(remotePodId, existing)
      return
    }
    this.#fire('incoming', { remotePodId, offer: { type: REQUEST_OFFER } })
  }

  /**
   * The signalling server did not accept this pod, so what was sent to `undelivered` went nowhere: end the dials that wait for a
   * reply to it (#683). A connection that is being made already does not need the server any more, or fails by itself.
   * @param {Error & { undelivered: string[] }} error
   */
  #handleRefusal(error) {
    for (const remotePodId of error.undelivered) {
      const entry = this.#peerConnections.get(remotePodId)
      if (entry?.end && !entry.connected && !entry.answered) entry.end(error)
      else if (!entry || !isWorthJoining(entry)) this.#wake(remotePodId, 'reject', error)
    }
  }

  /** The server says that a peer is not there: what a dial has sent to it is lost, or only a page has it that is gone. */
  #handleAbsent(remotePodId) {
    const asking = this.#asking.get(remotePodId)
    if (asking) asking.gone = true
    const entry = this.#peerConnections.get(remotePodId)
    if (entry && !('offer' in entry) && !entry.connected) entry.gone = true
    for (const one of [entry, this.#stayed.get(remotePodId)?.entry]) if (one?.connected) one.away = true
  }

  /**
   * A peer has registered with the signalling server. If it was away since a dial has sent it something, the page that is there now
   * does not know of that (#691): the offering side offers once more, the other side asks for an offer once more. A message that
   * only crossed the registration is not repeated, as an application that asks a person would then ask twice.
   *
   * A peer that had answered may have lost only its signalling, so that attempt gets 3 s from the answer first, as in
   * `#replaceIfDeserted()`. While this side has lost its own signalling, no other offer can go out, so the attempt goes on until it is back.
   * @param {string} remotePodId
   */
  #handleRegistered(remotePodId) {
    const since = Date.now()
    const stayed = this.#stayed.get(remotePodId)
    if (stayed?.entry.away) stayed.silentAt = since + RETURN_CHECK_MS // a dial that looks already goes on, and this may be another page
    for (const one of [this.#peerConnections.get(remotePodId), stayed?.entry]) {
      // A connection over a direct endpoint does not need the server, and notices the end of the page itself.
      if (one?.connected && one.away && one.transport.type === 'webrtc') Object.assign(one, { away: false, back: true, checked: false })
    }
    const asking = this.#asking.get(remotePodId)
    if (asking?.gone) {
      clearTimeout(asking.timer)
      asking.timer = setTimeout(() => {
        const entry = this.#peerConnections.get(remotePodId)
        // The page that is there now has offered by itself.
        if (!asking.gone || entry?.connected || entry?.next?.at >= since || entry?.startedAt >= since) return
        this.#onLog(2, `${remotePodId} was away and has registered again, asking for a new offer`)
        countRepeat(asking)
        if (entry) Object.assign(entry, { askedAt: Date.now(), askPause: entry.askPause ?? STUCK_ANSWER_MS })
        this.#requestOffer(remotePodId)
      }, Math.max(REGISTERED_PAUSE_MS, untilRepeat(asking)))
    }

    const entry = this.#peerConnections.get(remotePodId)
    if (!entry?.gone || entry.transport?.type !== 'webrtc' || entry.connected) return // a direct endpoint does not need the server
    const { transport } = entry
    const again = () => {
      if (!entry.gone || entry.connected || entry.transport !== transport || this.#peerConnections.get(remotePodId) !== entry) return
      if (this.#signalingClient.connected === false) return wait(SIGNALLING_CHECK_MS)
      const left = Math.max(untilRepeat(entry), entry.answered ? entry.answeredAt + SLOW_ANSWER_MS - Date.now() : 0)
      if (left > 0) return wait(left)
      countRepeat(entry)
      this.#offerAgain(remotePodId, entry)
    }
    const wait = (ms) => {
      clearTimeout(entry.againTimer)
      entry.againTimer = setTimeout(again, timerMs(ms))
    }
    wait(REGISTERED_PAUSE_MS)
  }

  /**
   * The peer's side of the connection ended before it could answer our offer (#662, #664), or just after that. Offer once more; when
   * this dial has done that already, it fails, but not within 3 s from its start: a peer cannot make this side offer without a
   * pause. A message about an earlier offer changes nothing.
   * @param {string} remotePodId
   * @param {string} [iceUfrag] - Of the offer
   */
  #handleOfferFailed(remotePodId, iceUfrag) {
    const entry = this.#peerConnections.get(remotePodId)
    if (!entry?.transport || 'offer' in entry || entry.connected) return
    if (typeof iceUfrag !== 'string' || entry.transport.offeredIceUfrag !== iceUfrag) return
    const { transport } = entry
    if (!entry.retried) {
      entry.deserted = transport
      closeQuietly(transport)
      // The close has taken this entry out. The dial goes on, so a request that comes right now is not for a new one.
      if (!this.#peerConnections.has(remotePodId)) this.#peerConnections.set(remotePodId, entry)
      return
    }
    entry.failed ??= setTimeout(() => {
      if (entry.connected || entry.transport !== transport || this.#peerConnections.get(remotePodId) !== entry) return
      closeQuietly(transport)
      if (entry.askedAgain) this.#handleOfferRequest(remotePodId)
    }, Math.max(0, entry.since + SLOW_ANSWER_MS - Date.now()))
  }

  /**
   * A peer that asks for an offer after its answer has probably lost its side of the connection, which this side cannot see. Give
   * the attempt 3 s from the answer, as the request may have been overtaken by it, and then offer once more.
   * @param {string} remotePodId
   * @param {PeerEntry} entry
   */
  #replaceIfDeserted(remotePodId, entry) {
    const { transport, answeredAt } = entry
    const replace = () => {
      if (entry.connected || entry.retried || entry.transport !== transport || this.#peerConnections.get(remotePodId) !== entry) return
      if (this.#signalingClient.connected === false) return void setTimeout(replace, SIGNALLING_CHECK_MS) // no other offer could go out
      entry.deserted = transport
      closeQuietly(transport)
    }
    setTimeout(replace, Math.max(0, answeredAt + SLOW_ANSWER_MS - Date.now()))
  }

  /**
   * Wait for acceptConnection() to settle a negotiation for remotePodId
   * that this coordinator lost the glare tie-break for, instead of racing
   * a second offer of its own. Resolves/rejects exactly like the
   * negotiation itself; rejects on timeout, matching connectToPeer()'s own
   * "Connection timeout" behavior for the offerer path.
   * @param {string} remotePodId
   * @param {number} timeoutMs
   * @returns {Promise<{transport: object, sessionInfo: object}>}
   */
  #waitForPeerConnection(remotePodId, timeoutMs) {
    // Re-check: acceptConnection() may have already settled this between
    // connectToPeer()'s own check and this call.
    const existing = this.#current(remotePodId)
    if (existing && isWorthJoining(existing)) return existing.promise

    return new Promise((resolve, reject) => {
      const entry = {}
      const timeoutHandle = setTimeout(() => {
        const list = this.#glareWaiters.get(remotePodId)
        if (list) {
          const idx = list.indexOf(entry)
          if (idx !== -1) list.splice(idx, 1)
          if (list.length === 0) this.#glareWaiters.delete(remotePodId)
        }
        reject(timeoutError(`Timed out waiting for ${remotePodId}'s offer (lost glare tie-break)`))
      }, timerMs(timeoutMs))
      entry.resolve = (value) => { clearTimeout(timeoutHandle); resolve(value) }
      entry.reject = (err) => { clearTimeout(timeoutHandle); reject(err) }

      if (!this.#glareWaiters.has(remotePodId)) this.#glareWaiters.set(remotePodId, [])
      this.#glareWaiters.get(remotePodId).push(entry)
    })
  }

  /** @param {string} remotePodId @returns {PeerEntry|undefined} The negotiation or session with a peer, unless it has closed. */
  #current(remotePodId) {
    const entry = this.#peerConnections.get(remotePodId)
    if (entry?.connected && entry.transport.state === 'closed') {
      this.#peerConnections.delete(remotePodId)
      return undefined
    }
    return entry
  }

  /**
   * Let a dial end before its transport does: `entry.end(error)` rejects it, closes the transport, and makes room for the next dial.
   * @param {string} remotePodId
   * @param {PeerEntry} entry
   */
  #endable(remotePodId, entry) {
    entry.callers = 0
    entry.deadline = 0
    const ended = new Promise((_, reject) => {
      entry.end = (error = timeoutError()) => {
        entry.over = true
        reject(error)
        if (this.#peerConnections.get(remotePodId) === entry) this.#peerConnections.delete(remotePodId)
        if (entry.transport) closeQuietly(entry.transport)
      }
    })
    entry.promise = Promise.race([entry.promise, ended])
  }

  /**
   * Wait for a dial, at most `ms`. Several callers can share one dial; it ends when the time of the last one is over.
   * @param {PeerEntry} entry
   * @param {number} ms
   * @returns {Promise<{ transport: object, sessionInfo: object }>}
   */
  #upTo(entry, ms) {
    entry.callers += 1
    entry.deadline = Math.max(entry.deadline, Date.now() + ms)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(timeoutError())
        entry.callers -= 1
        if (entry.callers === 0) entry.end()
      }, timerMs(ms))
      entry.promise.then(resolve, reject).finally(() => clearTimeout(timer))
    })
  }

  /**
   * The handshake is done: make the session and announce it.
   * @param {string} remotePodId
   * @param {PeerEntry} entry
   * @param {object} transport
   * @param {string} message
   */
  #connected(remotePodId, entry, transport, message) {
    if (entry.over) { // given up, and the transport did not notice
      closeQuietly(transport)
      throw timeoutError()
    }
    const sessionInfo = {
      localPodId: this.#localPodId,
      remotePodId,
      transportType: transport.type,
      establishedAt: Date.now(),
    }
    entry.connected = true
    this.#onLog(2, message)
    const stayed = this.#stayed.get(remotePodId)
    const left = stayed && isOpen(stayed.entry) ? this.#keepPrevious(remotePodId, stayed.entry.transport) : undefined
    const previous = left ? { previous: left } : {}
    this.#fire('connected', { remotePodId, transport, sessionInfo, ...previous })
    return { transport, sessionInfo, ...previous }
  }

  /**
   * Another connection with the peer has opened beside `transport`. Too many are not kept: whoever holds the peer's pod id could make
   * any number of them. The oldest stay, as they are the ones that a stranger cannot have made later.
   * @returns {object|undefined} The newest of those that stay.
   */
  #keepPrevious(remotePodId, transport) {
    const open = (this.#previous.get(remotePodId) ?? []).filter((t) => t !== transport && t.state !== 'closed')
    open.push(transport)
    const over = open.splice(MAX_PREVIOUS)
    this.#previous.set(remotePodId, open)
    const forget = () => {
      if (transport.state !== 'closed') return
      const now = this.#previous.get(remotePodId)?.filter((t) => t !== transport)
      if (now?.length) this.#previous.set(remotePodId, now)
      else this.#previous.delete(remotePodId)
    }
    if (typeof transport.onClose === 'function') transport.onClose(forget)
    else if (typeof transport.on === 'function') transport.on('close', forget)
    for (const t of over) {
      this.#onLog(1, `Closing a connection with ${remotePodId}: ${MAX_PREVIOUS} older ones and a newer one are open`)
      closeQuietly(t)
    }
    return open.at(-1)
  }

  /**
   * Record `entry` as this coordinator's one negotiation with
   * remotePodId, and wake any connectToPeer() calls that deferred to it
   * (see #waitForPeerConnection) once it settles. On rejection, forgets
   * the entry so a later, genuine reconnection attempt isn't permanently
   * blocked by a failed one.
   * @param {string} remotePodId
   * @param {PeerEntry} entry
   */
  #settlePeerConnection(remotePodId, entry) {
    this.#peerConnections.set(remotePodId, entry)
    entry.promise.then(
      (value) => this.#wake(remotePodId, 'resolve', value),
      (err) => {
        const current = this.#peerConnections.get(remotePodId)
        if (current === entry) this.#peerConnections.delete(remotePodId)
        // Forgotten before it failed, and another one is under way: those who wait, wait for that one.
        else if (current) return
        if (!isWorthJoining(entry)) return // the offer they wait for may still come
        this.#wake(remotePodId, 'reject', err)
      },
    )
  }

  /** Settle the dials that wait for this peer's offer. @param {string} remotePodId @param {'resolve'|'reject'} how @param {*} value */
  #wake(remotePodId, how, value) {
    const waiters = this.#glareWaiters.get(remotePodId)
    if (!waiters) return
    this.#glareWaiters.delete(remotePodId)
    for (const w of waiters) w[how](value)
  }

  /**
   * Once a transport closes, forget its negotiation or session, so that the
   * next connectToPeer(), also one in the application's own close handler,
   * makes a new connection (#558). Only if the entry is still this one and is
   * still on this transport: an old transport can close (again) after a new
   * one took its place.
   * @param {string} remotePodId
   * @param {PeerEntry} entry
   * @param {object} transport
   */
  #forgetWhenClosed(remotePodId, entry, transport) {
    const forget = (info) => {
      // A WebSocketTransport that lost its connection says so and then connects again by itself.
      if (transport.reconnectEnabled && transport.state !== 'closed') return
      if (entry.transport !== transport || this.#peerConnections.get(remotePodId) !== entry) return
      const { next } = entry
      if (next && 'offer' in entry && !entry.connected) return // the next offer takes over in this entry
      this.#peerConnections.delete(remotePodId)
      // Only when the transport says that the close came from the other side: a peer must not undo a close of ours.
      if (!next || info?.local !== false || Date.now() - next.at > REMEMBER_MS || this.#signalingClient.connected === false) return
      // The peer closed this connection and dialled again, and that message was here before the close (#566).
      this.#onLog(2, `${remotePodId} dialled again before its close arrived`)
      this.#fire('incoming', { remotePodId, offer: next.offer })
    }
    if (typeof transport.onClose === 'function') transport.onClose(forget)
    else if (typeof transport.on === 'function') transport.on('close', forget)
  }

  /**
   * Fire all listeners for a given event, swallowing listener errors
   * (thrown, or a rejection of the promise a listener returned).
   * @param {string} event
   * @param {*} data
   */
  #fire(event, data) {
    const set = this.#listeners.get(event)
    if (!set) return
    for (const cb of set) {
      try {
        // `(e) => coord.acceptConnection(...)` returns a promise: a peer that
        // goes away mid-negotiation must not become an unhandled rejection.
        const result = cb(data)
        if (typeof result?.then === 'function') {
          result.then(undefined, (e) => {
            this.#onLog(1, `'${event}' listener failed: ${e?.message ?? e}`)
            silentCatch('handshake', 'swallow-listener-errors', e)
          })
        }
      } catch (e) { silentCatch('handshake', 'swallow-listener-errors', e) }
    }
  }
}

export { TOKEN_TTL_MS, DEFAULT_TIMEOUT_MS, toBase64Url, fromBase64Url }

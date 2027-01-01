/**
// STATUS: INTEGRATED — wired into the `Pod` lifecycle (@johnhenry/browsermesh-pod), proven via E2E testing
 * webrtc.mjs -- WebRTC mesh transport.
 *
 * Provides WebRTC DataChannel-based P2P connections for the BrowserMesh.
 * Includes signaling helpers, connection management, and a transport
 * adapter that integrates with MeshTransportNegotiator.
 *
 * No browser-only imports at module level.
 *
 * Run tests:
 *   cd packages/browsermesh-transport && node --import ./test/_setup-globals.mjs --test test/webrtc.test.mjs
 */

import { MeshTransport } from './transport.mjs'
import { silentCatch } from './silent-catch.mjs'
import { closePeerConnection } from './close-peer-connection.mjs'
import { endsWithPage } from './internal/page-end.mjs'
import { encodeWireData } from './wire-data.mjs'
import { DataChannelSendQueue, resolveSendBuffer } from './data-channel-send-queue.mjs'
import {
  BINDING_FRAME_TYPE, extractDtlsFingerprints, createBindingProof, verifyBindingProof,
  signDescription, verifyDescription,
  remoteCertificateFingerprints, certificateMatches,
} from './identity-binding.mjs'
import { timerMs } from './internal/timer-ms.mjs'
import { isTooLargeToHold } from './internal/candidate-size.mjs'
import { isUsed, markUsed } from './internal/used-offers.mjs'

/** Default time to wait for the peer's identity proof once the control channel is open. */
const DEFAULT_BINDING_TIMEOUT_MS = 10_000
/** Messages held for a peer whose proof is being checked (past this they are dropped and counted). */
const MAX_HELD_UNBOUND = 64
/** How long the connection of a fresh offer may take to replace the open one, before it is given up. */
const TRIAL_MS = 30_000
/** What may come on it until then. Past either limit it is given up. */
const MAX_HELD_TRIAL = 1000
const MAX_HELD_TRIAL_BYTES = 4 * 1024 * 1024
/** How long this side goes on receiving on the connection it left, once its new one is in use: the peer may not use that one yet. */
const RECEIVE_ON_LEFT_MS = 2000
/**
 * How long the connection before stays open, unused, once the peer's new one has taken its place. In Node, node-datachannel (0.33.7)
 * drops a message that has arrived but was not delivered yet when the close of its channel arrives. So the close must not follow the
 * last message at once (#783). Shorter than `RECEIVE_ON_LEFT_MS`, so that the peer still hears of the close.
 */
const KEEP_BEFORE_MS = 1000

// ---------------------------------------------------------------------------
// Feature detection
// ---------------------------------------------------------------------------

/**
 * Returns true when the current environment supports WebRTC.
 * @returns {boolean}
 */
export function supportsWebRTC() {
  return typeof RTCPeerConnection !== 'undefined'
}

/**
 * Extract the session id from an SDP's `o=` (origin) line.
 *
 * RFC 4566 gives the origin line as
 * `o=<username> <sess-id> <sess-version> <nettype> <addrtype> <address>`,
 * and RFC 3264 requires a follow-up offer for an existing session to reuse
 * that `<sess-id>`. So two offers carrying the same session id came from the
 * same peer connection, and an offer whose session id differs from the one
 * already applied is a *new* session -- the peer restarted.
 *
 * Used only as a fallback when the signaling payload lacks the explicit
 * `renegotiation` flag (see `handleOffer`), so that a peer running an older
 * build of this class can still be renegotiated with.
 *
 * @param {string} sdp
 * @returns {string|null} The session id, or null if the SDP has no origin line.
 */
export function sdpSessionId(sdp) {
  const m = /^o=\S+ (\S+) /m.exec(sdp || '')
  return m ? m[1] : null
}

// ---------------------------------------------------------------------------
// ICE defaults
// ---------------------------------------------------------------------------

/**
 * Default ICE configuration: none.
 *
 * With no ICE servers a peer gathers host candidates only, which is all two
 * devices on the same LAN need and involves no third party. Contacting a
 * public STUN server discloses the client's public IP, and the fact that it
 * is pairing, to whoever runs it — so that is opt-in, not the default. See
 * PUBLIC_STUN_SERVERS to opt in, or supply your own STUN/TURN.
 *
 * @type {RTCIceServer[]}
 */
export const DEFAULT_ICE_SERVERS = Object.freeze([])

/**
 * A public STUN server, for callers who need reflexive candidates to traverse
 * NAT and have decided that the disclosure is acceptable.
 *
 * Using this sends a STUN binding request to Google from every peer that
 * gathers candidates, revealing the device's public IP address and the timing
 * of the pairing attempt. Prefer a STUN server you control.
 *
 * @type {RTCIceServer[]}
 */
export const PUBLIC_STUN_SERVERS = Object.freeze([
  { urls: 'stun:stun.l.google.com:19302' },
])

let _noIceServersNoted = false

/**
 * Reset the once-per-process "no ICE servers" note. For tests.
 * @returns {void}
 */
export function resetNoIceServersNote() { _noIceServersNoted = false }

const NO_ICE_SERVERS_NOTE =
  'WebRTC connection failed and no ICE servers are configured, so only host ' +
  'candidates were tried (fine on one LAN, usually not across NATs). Pass ' +
  '`iceServers` with your own STUN/TURN server; PUBLIC_STUN_SERVERS is an ' +
  'opt-in public one, at the cost of telling its operator your public address. ' +
  'This note is shown once.'

/**
 * Merge user-configured ICE servers (typically TURN, for NAT traversal
 * when direct/STUN connectivity fails) with the defaults. Silently
 * ignores malformed entries rather than throwing, since this is usually
 * fed by user-editable settings.
 *
 * An explicit empty array means "no ICE servers" and is honoured as given:
 * `mergeIceServers([])` returns `[]`, never the defaults. Omitting the
 * argument (or passing null) is what asks for the defaults.
 *
 * @param {RTCIceServer[]} [userServers] - e.g. [{urls: 'turn:relay.example.com', username, credential}]
 * @param {RTCIceServer[]} [defaults=DEFAULT_ICE_SERVERS]
 * @returns {RTCIceServer[]}
 */
export function mergeIceServers(userServers, defaults = DEFAULT_ICE_SERVERS) {
  // An explicit [] is a decision, not an absence. Respect it.
  if (Array.isArray(userServers) && userServers.length === 0) return []
  const valid = (Array.isArray(userServers) ? userServers : [])
    .filter(s => s && typeof s === 'object' && typeof s.urls === 'string' && s.urls.length > 0)
  return [...defaults, ...valid]
}

/**
 * True when `iceServers` contains at least one `turn:` / `turns:` URL.
 *
 * @param {RTCIceServer[]} [iceServers]
 * @returns {boolean}
 */
export function hasTurnServer(iceServers) {
  return (Array.isArray(iceServers) ? iceServers : []).some((server) => {
    const urls = server && server.urls
    const list = Array.isArray(urls) ? urls : [urls]
    return list.some((u) => typeof u === 'string' && /^turns?:/i.test(u))
  })
}

/**
 * Validate an `iceTransportPolicy` against the ICE servers it will run with.
 *
 * `'relay'` makes the browser gather only relayed (TURN) candidates, so the
 * pod's host and server-reflexive addresses are never disclosed to peers or
 * to the STUN host. With no TURN server it would silently gather zero
 * candidates and never connect, so that combination is rejected up front.
 *
 * @param {'all'|'relay'|undefined|null} policy
 * @param {RTCIceServer[]} iceServers
 * @returns {'all'|'relay'|undefined} The policy to forward, or undefined to leave the browser default
 * @throws {TypeError} For a value other than 'all' or 'relay'
 * @throws {Error} For 'relay' with no `turn:`/`turns:` server
 */
export function resolveIceTransportPolicy(policy, iceServers) {
  if (policy === undefined || policy === null) return undefined
  if (policy !== 'all' && policy !== 'relay') {
    throw new TypeError(`iceTransportPolicy must be 'all' or 'relay', got ${JSON.stringify(policy)}`)
  }
  if (policy === 'relay' && !hasTurnServer(iceServers)) {
    throw new Error(
      "iceTransportPolicy 'relay' requires at least one turn:/turns: entry in iceServers " +
      '(relay-only gathering with no TURN server yields no candidates)'
    )
  }
  return policy
}

/**
 * How many remote ICE candidates to hold while waiting for the remote
 * description. A handful of interfaces gather a handful of candidates each;
 * generous for that, and still bounded against a peer that floods candidates
 * and never answers.
 */
const MAX_PENDING_REMOTE_CANDIDATES = 64

/**
 * Both sides may offer to renegotiate at the same moment. Then one offer must
 * give way and both sides must agree which. A renegotiation offer says with
 * `glare: 1` that its sender follows the rule (see `#keepsOwnOffer()`); an
 * older release always gives way.
 */
const GLARE_VERSION = 1
/** With no answer this long after the peer's offer was ignored, the own one may not have arrived: it is sent again. */
const RESEND_OFFER_MS = 1000
/** An offer that has no answer after this long counts as lost: it gives way, and `reconnect()` gives it out again. */
const LOST_OFFER_MS = 5000
/** An offer that was sent this often is one the peer still waits with: an older release sends it once, and nobody one that was given up. */
const SENT_AGAIN = 3
/** How many earlier ICE generations of the peer to remember. */
const MAX_PAST_GENERATIONS = 32
/** How long `reconnect()` waits after this side has answered an ICE restart of the peer: Firefox may end a connection that restarts again at once (#663). */
const RESTART_PAUSE_MS = 200
/** When a restart of the peer was answered on a connection last. @type {WeakMap<RTCPeerConnection, number>} */
const restartsAnswered = new WeakMap()

// ---------------------------------------------------------------------------
// Dual data channels: control + bulk
// ---------------------------------------------------------------------------

/**
 * Label of the original, always-present data channel. Ordered and reliable:
 * chat, agent RPC, sync metadata and consensus votes all depend on messages
 * arriving in the order they were sent.
 */
const CONTROL_CHANNEL_LABEL = 'mesh'

/**
 * Label of the second data channel, added alongside `CONTROL_CHANNEL_LABEL`
 * on the SAME already-negotiated RTCPeerConnection -- a second SCTP stream,
 * not a second ICE/DTLS handshake. Its purpose is to give bulk transfers
 * (file chunks, sync payloads) a lane of their own, so a large chunk queued
 * on it can never sit in front of a latency-sensitive control message the
 * way a single shared channel forced it to.
 */
const BULK_CHANNEL_LABEL = 'mesh-bulk'

/**
 * `ordered: false`, deliberately, and nothing else set on the object --
 * still fully *reliable* (SCTP retransmits until every chunk arrives; there
 * is no `maxRetransmits`/`maxPacketLifeTime` bound here), just not ordered.
 *
 * Justified by the consumer, not assumed: the host application's chunk reassembly
 * (its mesh file-transfer module) addresses each chunk by content hash (`cid`)
 * plus offset and dedupes into a `Set` keyed by that hash -- there is no
 * array-index/push-order dependency, so a chunk that overtakes an earlier
 * one on the wire reassembles identically to one that didn't. Callers
 * routing other traffic onto this channel must have the same tolerance;
 * `ordered: true` control-style traffic belongs on `CONTROL_CHANNEL_LABEL`.
 *
 * Unordered also matters *within* the bulk channel, not only against the
 * control channel: with `ordered: true`, SCTP itself withholds a later
 * chunk that arrived fine behind an earlier one that was lost and is being
 * retransmitted -- head-of-line blocking inside the one channel that exists
 * specifically to avoid it. `ordered: false` removes that constraint.
 */
const BULK_CHANNEL_OPTIONS = Object.freeze({ ordered: false })

/**
 * Wire-label prefix of caller-named extra channels (#115). `openChannel('x')`
 * creates a channel labelled `mesh-x:x`. The prefix is what lets a receiver
 * tell an extra channel from the control channel: a label it does not
 * recognise is otherwise adopted AS the control channel (see handleOffer()).
 * Builds that predate this feature do exactly that, so only open named
 * channels to peers known to run a build that has `openChannel()`.
 */
const EXTRA_CHANNEL_PREFIX = 'mesh-x:'
const EXTRA_CHANNEL_NAME = /^[A-Za-z0-9._-]{1,64}$/
const isChannelName = (name) => typeof name === 'string' && EXTRA_CHANNEL_NAME.test(name) && name !== 'control' && name !== 'bulk'
/** How many named channels of the peer may be open at once. */
const MAX_PEER_CHANNELS = 256
/** The named channels that the peer has opened on a connection. @type {WeakMap<RTCPeerConnection, Set<RTCDataChannel>>} */
const peerChannels = new WeakMap()

function resolveMaxPeerChannels(value = MAX_PEER_CHANNELS) {
  if (value !== Infinity && !(Number.isInteger(value) && value >= 0)) throw new TypeError('maxPeerChannels must be a whole number of 0 or more, or Infinity')
  return value
}

// ---------------------------------------------------------------------------
// WebRTCPeerConnection
// ---------------------------------------------------------------------------

/**
 * Whether a candidate names an ICE generation (`ufrag`) that this description does not have. One that names
 * none (older browsers) may be of any. The description can have more than one: each m-line has its own.
 */
function isOfOtherGeneration(candidate, sdp) {
  const ufrag = ufragOf(candidate)
  return ufrag !== null && !hasUfrag(sdp, ufrag)
}

/** A candidate as it goes into JSON. */
const plainCandidate = (candidate) => (typeof candidate.toJSON === 'function'
  ? candidate.toJSON()
  : { candidate: candidate.candidate, sdpMid: candidate.sdpMid ?? null, sdpMLineIndex: candidate.sdpMLineIndex ?? null })

/**
 * The local candidates of the gathering that is under way on a connection, or was the last one. `renew` starts a new list.
 * @type {WeakMap<RTCPeerConnection, { candidates: object[], complete: boolean, done: Promise<void>, finish: () => void, renew: () => void }>}
 */
const gatherings = new WeakMap()

/** Whether a candidate names an ICE generation that this description has. */
function isOfGeneration(candidate, sdp) {
  const ufrag = ufragOf(candidate)
  return ufrag !== null && hasUfrag(sdp, ufrag)
}

function ufragOf(candidate) {
  const line = candidate?.candidate
  const ufrag = candidate?.usernameFragment ?? (typeof line === 'string' ? / ufrag (\S+)/.exec(line)?.[1] : undefined)
  return typeof ufrag === 'string' && ufrag !== '' ? ufrag : null
}

const hasUfrag = (sdp, ufrag) => sdp.split(/\r?\n/).includes(`a=ice-ufrag:${ufrag}`)

/** The ICE generation of a description: with BUNDLE every m-line has the same one. */
const generationOf = (sdp) => /^a=ice-ufrag:(\S+)/m.exec(sdp ?? '')?.[1] ?? null

/** The polyfill of node-datachannel has these methods only to throw; those of a browser have no side effect and do not throw. */
function isNodeDatachannel(pc) {
  if (typeof pc.getSenders !== 'function') return false
  try { pc.getSenders() } catch { return true }
  return false
}

/** Says in an answer which offer it is for. */
function answerTo({ sdp }) {
  const generation = generationOf(sdp)
  return generation === null ? {} : { answers: generation }
}

/**
 * Manages a single WebRTC peer connection with a DataChannel.
 *
 * Lifecycle:
 *   1. Caller side:  createOffer() -> send offer via signaling -> handleAnswer()
 *   2. Callee side:  handleOffer(offer) -> send answer via signaling
 *   3. Both sides:   exchange ICE candidates via onIceCandidate / addIceCandidate
 *   4. DataChannel opens -> state becomes 'connected'
 *   5. close() tears down everything
 *
 * If it is not known who will answer, see `openOffer` in the constructor.
 */
export class WebRTCPeerConnection {
  #localPodId
  #remotePodId
  #pc = null
  #dataChannel = null
  /**
   * The second, `mesh-bulk` data channel. Stays null against a peer that
   * never creates/sends one -- an older build talking to this one, since
   * only the offerer side ever calls `createDataChannel()` (see
   * `createOffer()`/`handleOffer()`) -- and every send that asks for it
   * falls back to `#dataChannel` while it is null. See `send()`.
   */
  #bulkChannel = null

  /**
   * Caller-named extra channels, name -> RTCDataChannel (see openChannel()).
   * @type {Map<string, RTCDataChannel>}
   */
  #extraChannels = new Map()
  /**
   * The connection that `createOffer()` left for the one it made, until that one is open or it ends. `proven`: what comes on it is
   * delivered; with an identity, only if the peer had proven on it that it is `#remotePodId`. There is never more than one.
   * `restore` puts back what this side knew about it, for `abandonOffer()`.
   * @type {{ pc: RTCPeerConnection, open: boolean, usable: boolean, proven: boolean, quiet: any, channels: RTCDataChannel[], restore: () => void }|null}
   */
  #left = null

  /**
   * The connection that was `#left`, once the new one is in use. The peer sends on it until it has checked the proof of this side, so
   * what comes on it is delivered until the peer closes it, or for `RECEIVE_ON_LEFT_MS`. Only if the peer had proven its identity on
   * both. Nothing is sent on it, this side cannot go back to it, and nobody hears of its end.
   * It ends when the peer has closed all of its channels: each of them delivers what was sent on it first.
   * @type {{ pc: RTCPeerConnection, channels: RTCDataChannel[], open: Set<RTCDataChannel>, timer: any }|null}
   */
  #receiving = null

  /**
   * The connection that a fresh offer asks for while an open one is there. Anybody who can write to the signalling may have made that
   * offer, so the open one goes on until this one has shown that it may take its place, see `#weigh()`. It is an instance of its own,
   * and what it has is moved here then. `sdp` is the offer, `answered` that the answer to it has been given out, `latest` that no
   * description of the other connection was given out after that. `own`: this side had offered it, see `#tryCurrent()`.
   * @type {{ conn: WebRTCPeerConnection, sdp: string, answered: boolean, own?: boolean, latest: boolean, error: Error|null, timer: any, done: Promise<boolean>, settle: (taken: boolean) => void }|null}
   */
  #trial = null
  /** Of a trial: the connection it is one for. */
  #trialOf = null
  /** Of a trial: what came on it, until it takes over. @type {{ messages: Array<[any, string]>, bytes: number }|null} */
  #held = null
  /** Of a trial that took over: tells the connection that has what it had about a certificate check that still ran. */
  #passOn = null
  #replacedCbs = []

  /** The connection whose stack may have an offer of `reconnect()` that was never given out: `createOffer()` began meanwhile and was given up, or signing it failed. */
  #halfMade = null
  /** `{ pc }` while an offer of the peer is applied and answered on that connection. `signalingState` says so only from the middle on. */
  #answeringOffer = null

  /** The connection that `createOffer()` made last, until an answer to its offer has been applied. */
  #unanswered = null

  /** The connection that `createOffer()` made last. */
  #lastMade = null

  /** The connection whose control channel has opened. The peer may be using it before this side has checked its proof, so before `isOpen`. */
  #opened = null
  /** Ends the last one that was let go and is still there for its close to arrive. */
  #endLast = () => {}
  /**
   * False for the instance of a `#trial`. Nothing was agreed on its connection, so nobody has to hear of its end: it goes at once and
   * does not stay for a moment as others do. Whoever sends one offer after the other would have many of them stay.
   */
  #isAgreed = true
  #iceServers
  #iceTransportPolicy
  #onLog
  #state = 'new'   // new | connecting | connected | failed | closed

  /**
   * Remote candidates that arrived before the remote description existed.
   * Flushed by #flushPendingCandidates() once it is set.
   * @type {Array<RTCIceCandidate|object>}
   */
  #pendingRemoteCandidates = []
  /**
   * The renegotiation offer of this side that has no answer yet. `offer` is null until it is given out, `at` is when that was.
   * @type {{offer: {type: 'offer', sdp: string}|null, at: number, resend: any}|null}
   */
  #ownOffer = null
  /** @type {Promise<void>|null} An answer that is being applied. */
  #answering = null
  /** The peer's offer that was ignored last: its candidates are of no use. */
  /**
   * The peer's offer that was ignored last. `answeredUs`: the peer made it after it had answered this side's, so it waits with it.
   * @type {{sdp: string, times: number, after?: string, answeredUs: boolean}|null}
   */
  #ignoredOffer = null
  /**
   * The peer's offer that was answered last, for when it comes again.
   * @type {{sdp: string, answer: Promise<object>}|null}
   */
  #answeredOffer = null
  /** The ICE generation of the peer in use, and the ones that are over: a description of these came late, see `#isPast()`. */
  #peerGeneration = null
  /** @type {Map<string, {numbers: Set<number>, at: number, times: number}>} */
  #pastGenerations = new Map()
  /**
   * This side's own ICE generations: those that count, and those from before the last own offer that the peer has answered. For that
   * answer it gave up what it had offered itself, so an offer it made `after` one of the latter is old.
   */
  #ownGenerations = []
  #ownPastGenerations = new Set()
  /** The peer's stack makes a new generation for a restart (libdatachannel does not). */
  #peerRestarts = false
  #resendOfferCbs = []
  /** How many offers came, and which of them the connection was made on last (counted from 1). */
  #offersSeen = 0
  #offerTaken = 0
  /** The fresh offer that was taken last. @type {{ sdp: string, pc: RTCPeerConnection|null, answer: Promise<object> }|null} */
  #fresh = null
  #verifyingOffer = false       // a first offer is being verified (no RTCPeerConnection exists yet)
  #closing = false // reentrancy guard for close(); see close()
  #iceCandidateCbs = []
  #messageCbs = []
  #closeCbs = []
  #errorCbs = []
  #stateChangeCbs = []
  #stats = { bytesSent: 0, bytesReceived: 0, messagesIn: 0, messagesOut: 0 }
  #disconnectedGraceMs
  #disconnectedTimer = null

  // -- Identity binding (see identity-binding.mjs); all inert unless `identity` is given
  #identity = null
  #bindingRequired = false
  #bindingTimeoutMs = DEFAULT_BINDING_TIMEOUT_MS
  #bindingTimer = null
  #role = null          // 'offerer' | 'answerer'
  #offerSdp = null
  #answerSdp = null
  #bound = false
  #bindingFailure = null
  #droppedUnbound = 0
  #proofSeen = false        // the peer's proof frame has arrived (it may still be being verified)
  #heldUntilBound = []      // [message, channel name] received after the proof, before it verified
  #requireSignedDescription = false
  #descriptionVerified = null   // null: no identity or nothing received yet; false: received unsigned; true: verified
  #descriptionFailure = null
  #peerSigns = false            // a signed description of the peer has verified on this connection
  #sentOfferSdp = null          // the offer this side last sent: an answer to it must name it
  #checkCertificate = true
  #requireCertificateCheck = false
  #certificateCheck = null      // null | 'matched' | 'unavailable' | 'mismatch'
  #certificateDone = null       // promise: the check has finished (and failed the binding if it must)
  #closeOnPageHide = true
  #connectionId
  #maxPeerChannels
  #sendBuffer = null            // null (off) | { highWaterMark, lowWaterMark, maxQueuedBytes }
  #sendQueues = new WeakMap()   // data channel -> DataChannelSendQueue, only with #sendBuffer

  /**
   * @param {object} opts
   * @param {string} opts.localPodId  - This pod's identifier
   * @param {string} opts.remotePodId - Target pod's identifier. Leave it out with `openOffer`.
   * @param {boolean} [opts.openOffer=false] - For an offer that goes out before it is known who answers, for example through a
   *   tracker that picks the peer. `remotePodId` is null until `handleAnswer(answer, { from })` says who answered, and does not
   *   change after that. `from` is a claim, like everything in signalling: with an `identity`, the peer has to prove that pod id
   *   on the connection before a message of it is delivered. The offer has no `auth`, as that names the peer, so a peer with
   *   `requireSignedDescription` refuses it. Such a connection can only offer first, not answer.
   * @param {{ podId: string, sign: Function, rawPublicKey: Function }} [opts.identity] - This pod's
   *   identity (a `PodIdentity`). When given, each side proves possession of its pod key over the
   *   DTLS fingerprints of BOTH session descriptions, on the control channel, and the peer's proof
   *   must verify against `remotePodId`. Nothing is on by default. See `identity-binding.mjs`.
   * @param {boolean} [opts.requirePeerBinding=true] - With `identity`: the connection only becomes
   *   `connected`, and application messages are only accepted, once the peer's proof verified;
   *   a peer that sends none is closed after `bindingTimeoutMs`. With `false`, a peer that sends
   *   no proof (an older build) is accepted unbound (`bound` stays false); a proof that fails is
   *   fatal either way.
   * @param {number} [opts.bindingTimeoutMs=10000]
   * @param {boolean} [opts.requireSignedDescription=false] - With `identity`, every offer and answer this
   *   side produces carries `auth`, a signature over the description made with the pod key, and a
   *   description that arrives with one is verified against `remotePodId` BEFORE it is applied (a
   *   description that fails is refused: `handleOffer`/`handleAnswer` throw and `descriptionFailure`
   *   says why). A description that arrives without one (an older peer) is applied and reported with
   *   `descriptionVerified === false`, since the proof on the connection still binds it; with `true` it
   *   is refused (`unsigned`). Off by default: it would refuse every peer that predates the field. Once a
   *   signed description of the peer has verified on this connection, an unsigned one is refused either way.
   * @param {boolean} [opts.checkCertificate=true] - With `identity`: once the control channel is
   *   open, compare the certificate the connection actually uses (where the browser exposes it:
   *   `RTCDtlsTransport.getRemoteCertificates()` or the `certificate` entry of `getStats()`) with
   *   the fingerprint the peer's session description named, the one the identity proof covers. A
   *   different certificate closes the connection (`bindingFailure` is `certificate-mismatch`). It
   *   can only refuse a connection that is already wrong, and it sends nothing, so an older peer
   *   is unaffected. Where the browser exposes nothing, `certificateCheck` says `'unavailable'`.
   * @param {boolean} [opts.requireCertificateCheck=false] - Also close a connection whose
   *   certificate cannot be read (`certificate-unavailable`). Off by default: it would refuse
   *   every connection in a browser that does not expose the certificate.
   * @param {RTCIceServer[]} [opts.iceServers]
   * @param {'all'|'relay'} [opts.iceTransportPolicy] - Forwarded verbatim to
   *   `RTCPeerConnection`. `'relay'` gathers TURN candidates only, so host and
   *   server-reflexive addresses are never disclosed; it requires a
   *   `turn:`/`turns:` entry in `iceServers` and throws otherwise. Omitted by
   *   default (browser default, `'all'`).
   * @param {Function} [opts.onLog]   - Optional logging callback
   * @param {number} [opts.disconnectedGraceMs=5000] - How long a peer connection
   *   may sit in the transient `disconnected` state before it is reported
   *   through `onError()`. `failed` is reported immediately and is not
   *   subject to this delay.
   * @param {{ highWaterMark: number, lowWaterMark?: number, maxQueuedBytes?: number }} [opts.sendBuffer] -
   *   Off by default (`send()` hands every frame to the data channel at once). When given, a frame
   *   is handed to a channel only while that channel's `bufferedAmount` is at or below
   *   `highWaterMark` bytes; later frames are held here, in order, and sent when the channel fires
   *   `bufferedamountlow` (`bufferedAmountLowThreshold` is set to `lowWaterMark`, default 0). Each
   *   channel (control, bulk, named) has its own queue. Frames still held when a channel closes are
   *   lost with it, like frames in the SCTP send buffer. `maxQueuedBytes` makes `send()` throw
   *   `Send queue full` instead of holding more; without it the caller's flow control is the bound.
   *   See `queuedSends` and `data-channel-send-queue.mjs`.
   * @param {boolean} [opts.closeOnPageHide=true] - In a browser: close the connection when the page goes away for good (closed,
   *   reloaded, another address), so that the peer hears of it at once. A page that the browser may keep and show again
   *   (`event.persisted`) is left alone.
   * @param {string} [opts.connectionId=''] - Internal, `WebRTCMeshManager` gives it: which of the connections to this peer it is.
   *   Signed offers that have come are remembered for each of them.
   * @param {number} [opts.maxPeerChannels=256] - How many named channels (see `openChannel()`) the peer may have open at the same
   *   time. One more is closed at once; the connection and the other channels go on. `Infinity` for no limit.
   */
  constructor({
    localPodId, remotePodId, iceServers, iceTransportPolicy, onLog, disconnectedGraceMs = 5000,
    identity, requirePeerBinding = true, bindingTimeoutMs = DEFAULT_BINDING_TIMEOUT_MS,
    openOffer = false, requireSignedDescription = false,
    checkCertificate = true, requireCertificateCheck = false,
    sendBuffer, closeOnPageHide = true, maxPeerChannels, connectionId = '',
  } = {}) {
    if (!localPodId) throw new Error('localPodId is required')
    this.#sendBuffer = resolveSendBuffer(sendBuffer)
    this.#closeOnPageHide = closeOnPageHide !== false
    this.#connectionId = String(connectionId)
    this.#maxPeerChannels = resolveMaxPeerChannels(maxPeerChannels)
    this.#requireSignedDescription = requireSignedDescription === true
    if (openOffer === true ? remotePodId !== undefined && remotePodId !== null : !remotePodId) {
      throw new Error(openOffer === true ? 'openOffer is for a peer that is not known yet: leave remotePodId out' : 'remotePodId is required')
    }
    this.#checkCertificate = checkCertificate !== false
    this.#requireCertificateCheck = requireCertificateCheck === true
    if (identity) {
      if (typeof identity.sign !== 'function' || typeof identity.rawPublicKey !== 'function') {
        throw new Error('identity must be able to sign (a PodIdentity)')
      }
      if (identity.podId !== localPodId) throw new Error('identity.podId must equal localPodId')
      this.#identity = identity
      this.#bindingRequired = requirePeerBinding !== false
      this.#bindingTimeoutMs = bindingTimeoutMs
    }
    this.#localPodId = localPodId
    this.#remotePodId = remotePodId ?? null
    this.#iceServers = iceServers || [...DEFAULT_ICE_SERVERS]
    this.#iceTransportPolicy = resolveIceTransportPolicy(iceTransportPolicy, this.#iceServers)
    this.#onLog = onLog || null
    this.#disconnectedGraceMs = disconnectedGraceMs
  }

  // -- Accessors ------------------------------------------------------------

  /** Local pod identifier. */
  get localPodId() { return this.#localPodId }

  /** Remote pod identifier. Null while an open offer has no answer (see `openOffer` in the constructor). */
  get remotePodId() { return this.#remotePodId }

  /** Current connection state. */
  get state() { return this.#state }

  /** Byte-level stats (copy). */
  get stats() { return { ...this.#stats } }

  /**
   * True once the peer proved possession of the key behind `remotePodId` over
   * this connection's own DTLS fingerprints. Always false without `identity`.
   */
  get bound() { return this.#bound }

  /**
   * Whether the last description received was signed and verified before it was applied: `true`,
   * `false` (it arrived unsigned, an older peer; or it was refused), or `null` (no identity, or
   * none received yet).
   */
  get descriptionVerified() { return this.#descriptionVerified }

  /** Why the last description was refused (`unsigned`, `bad-signature`, ...), or null. */
  get descriptionFailure() { return this.#descriptionFailure }

  /**
   * What the comparison of the certificate in use with the peer's described one found:
   * `'matched'`, `'mismatch'` (the connection was closed), `'unavailable'` (this browser does not
   * expose the certificate, so nothing was compared), or `null` (not run yet, off, or no identity).
   */
  get certificateCheck() { return this.#certificateCheck }

  /** Why identity binding failed (the connection was closed), or null. */
  get bindingFailure() { return this.#bindingFailure }

  /** Messages dropped because they arrived before the peer was verified. */
  get droppedUnbound() { return this.#droppedUnbound }

  /**
   * Frames accepted by `send()` that are still held on this side because a data channel's
   * `bufferedAmount` is above the `sendBuffer` high-water mark, summed over the open channels.
   * Always zero without the `sendBuffer` option.
   * @returns {{ frames: number, bytes: number }}
   */
  get queuedSends() {
    let frames = 0
    let bytes = 0
    for (const dc of [this.#dataChannel, this.#bulkChannel, ...this.#extraChannels.values()]) {
      const queue = dc && this.#sendQueues.get(dc)
      if (queue) { frames += queue.frames; bytes += queue.bytes }
    }
    return { frames, bytes }
  }

  /** True when the DataChannel is open and usable. */
  get isOpen() {
    return this.#state === 'connected' &&
           this.#dataChannel?.readyState === 'open'
  }

  /**
   * True when the second (`mesh-bulk`) data channel is open and usable.
   * False against a peer that never created/received one -- an older build
   * paired with this one -- in which case `send(data, {channel: 'bulk'})`
   * falls back to the control channel rather than throwing. See `send()`.
   */
  get isBulkOpen() {
    return this.#bulkChannel?.readyState === 'open'
  }

  /**
   * Set while a fresh offer of the peer has been answered beside an open connection (see `handleOffer()`): a promise for whether the
   * new connection has taken the place of the open one (`true`), or was given up (`false`). It never rejects. `null` otherwise.
   * @returns {Promise<boolean>|null}
   */
  get replacing() { return this.#trial?.done ?? null }

  /** The RTCConfiguration handed to every RTCPeerConnection this class creates. */
  #rtcConfig() {
    const config = { iceServers: this.#iceServers }
    if (this.#iceTransportPolicy) config.iceTransportPolicy = this.#iceTransportPolicy
    return config
  }

  // -- Offer / Answer -------------------------------------------------------

  /**
   * Create an SDP offer (caller side).
   * Sets up the RTCPeerConnection, creates a DataChannel, and returns
   * the offer to be sent through signaling.
   *
   * @param {object} [options]
   * @param {boolean} [options.replace=false] - Close the attempt before this one, if there is one and it is not open: the peer it
   *   was made with is gone. Without it the peer may still be opening that one, and is not to see it closed.
   * @returns {Promise<{type: 'offer', sdp: string}>}
   */
  async createOffer({ replace = false } = {}) {
    this.#ensureNotClosed()
    if (replace && !this.isOpen) {
      this.#releasePeerConnection()
      this.#endTrial(this.#trial, true)
    }
    this.#leavePeerConnection()
    this.#describesCurrent()
    this.#dropOwnOffer()
    this.#forgetPeerOffers()
    const pc = this.#pc = this.#unanswered = this.#lastMade = new RTCPeerConnection(this.#rtcConfig())
    if (this.#closeOnPageHide) endsWithPage(pc)
    // What was proven, was proven on the connection before this one.
    this.#resetBinding('offerer', null, null)
    this.#setupIceHandling()
    this.#setupConnectionStateHandling()
    this.#listenForChannels(pc, { onlyNamed: true })

    this.#dataChannel = pc.createDataChannel(CONTROL_CHANNEL_LABEL, {
      ordered: true,
    })
    this.#setupDataChannel(this.#dataChannel, 'control')

    // A second SCTP stream on the SAME RTCPeerConnection -- no additional
    // ICE/DTLS negotiation, just one more createDataChannel() call before the
    // offer is created, so both channels' m-line/stream setup is captured in
    // the single SDP offer below. Only the offerer side creates channels
    // (the answerer only ever listens via `ondatachannel`, see handleOffer());
    // that asymmetry is unchanged, just now applied to two channels instead
    // of one.
    this.#bulkChannel = pc.createDataChannel(BULK_CHANNEL_LABEL, BULK_CHANNEL_OPTIONS)
    this.#setupDataChannel(this.#bulkChannel, 'bulk')

    const offer = await this.#step(pc, () => pc.createOffer())
    await this.#step(pc, () => pc.setLocalDescription(offer))
    this.#offerSdp = offer.sdp
    this.#sentOfferSdp = offer.sdp
    const auth = await this.#signOutgoing('offer', offer.sdp)
    this.#ensureCurrent(pc)
    this.#setState('connecting')
    this.#log(this.#remotePodId === null ? 'Created an open offer' : `Created offer for ${this.#remotePodId}`)
    return { type: 'offer', sdp: offer.sdp, ...auth }
  }

  /**
   * Wait until all ICE candidates of this side are known, for signalling that takes one message each way and no candidates after it.
   * Call it after `createOffer()` or `handleOffer()`, and send the candidates with the description; the peer gives each of them to
   * `addIceCandidate()`. They are those of the connection that this description is of, also if a fresh offer was answered beside an
   * open one (see `handleOffer()`).
   *
   * @param {object} [options]
   * @param {number} [options.timeoutMs=5000] - A STUN or TURN server that does not answer can hold it up for long. After this time
   *   you get the ones that are known.
   * @returns {Promise<{ candidates: object[], complete: boolean }>} Plain objects. `complete`: there will be no more.
   * @throws {Error} If there is no connection yet, or it is closed, given up or replaced meanwhile.
   */
  async gatherCandidates({ timeoutMs = 5000 } = {}) {
    const until = performance.now() + timeoutMs
    // The answer to a fresh offer is of the connection beside the open one.
    const conn = this.#trial?.latest ? this.#trial.conn : this
    const pc = conn.#pc
    if (!pc) throw new Error('No peer connection — call createOffer() or handleOffer() first')
    const gathered = gatherings.get(pc)
    let timer
    try {
      await conn.#step(pc, () => Promise.race([gathered.done, new Promise((resolve) => { timer = setTimeout(resolve, timerMs(timeoutMs)) })]))
    } catch (err) {
      if (conn === this) throw err
      this.#ensureCurrent(pc)
      return this.gatherCandidates({ timeoutMs: Math.max(0, until - performance.now()) }) // it has taken the place of the open one
    } finally {
      clearTimeout(timer)
    }
    return { candidates: [...gathered.candidates], complete: gathered.complete }
  }

  /**
   * Give up the offer of `createOffer()`: no answer came, or none that led to a connection. If this side was connected before it, and
   * that connection is still open, it is in use again, as if the offer had not been made: the peer has not closed it, so it has
   * not gone over to the new one. An answer that comes later is refused. If the peer takes the offer after all, it closes that connection.
   * A connection that the peer has offered meanwhile, and that waited for this offer, is used if there is no other.
   *
   * @returns {boolean} Whether the connection from before is in use again. If not, nothing has changed, except when that connection
   *   had opened and the proof of the peer's identity on it is still to come: it is in use as soon as that is there.
   */
  abandonOffer() {
    if (this.#state === 'closed' || !this.#isOwnAttempt()) return false
    if (this.#restoreLeft()) {
      this.#log(`The offer to ${this.#remotePodId} was given up; the connection from before is in use again`)
      this.#weigh()
      return true
    }
    if (this.#trial?.conn.isOpen !== true && !this.#trial?.own) return false
    this.#dropCurrent()
    this.#weigh()
    return this.isOpen
  }

  /** Whether the connection in use is one that `createOffer()` made and that has not opened. */
  #isOwnAttempt() { return this.#pc !== null && this.#opened !== this.#pc && this.#pc === this.#lastMade }

  /** Whether this side can go back to the connection that `createOffer()` left. */
  #canRestoreLeft() {
    const left = this.#left
    return left !== null && left.open && left.usable && left.channels[0]?.readyState === 'open' && !['failed', 'closed'].includes(left.pc.connectionState)
  }

  /** Go back to the connection that `createOffer()` left, if that is possible. @returns {boolean} */
  #restoreLeft() {
    if (!this.#canRestoreLeft()) return false
    const left = this.#left
    this.#left = null
    clearTimeout(left.quiet)
    this.#dropCurrent()
    this.#pendingRemoteCandidates = []
    this.#pc = left.pc
    left.restore()
    this.#setupConnectionStateHandling()
    if (left.pc.connectionState === 'disconnected') this.#startDisconnectedGrace()
    this.#setState('connected', true)
    return true
  }

  /** Let the connection in use go, and forget what was known of it. There is none then. */
  #dropCurrent() {
    this.#releasePeerConnection()
    this.#clearDisconnectedGrace()
    this.#resetBinding(null, null, null)
    this.#unanswered = null
  }

  /**
   * Handle an incoming SDP offer (callee side) and return the answer to send
   * back through signaling.
   *
   * Two different things arrive here, and telling them apart is the whole
   * point of the `renegotiation` flag:
   *
   * - A **fresh** offer starts a new session. A new RTCPeerConnection is
   *   built for it, which replaces any connection we already had with this
   *   peer -- the right response to a peer that restarted. But the offer came
   *   through signalling, so somebody else may have made it, or have kept one
   *   of the peer's. If a connection is open, that one therefore goes on
   *   (`isOpen`, `send()` and `state` are about it) until the new one has
   *   proven the identity of the peer or, if it does not prove any, until the
   *   open one is dead: closed, failed, or `disconnected` for longer than
   *   `disconnectedGraceMs`. What comes on the new one is held until then.
   *   See `replacing` and `onReplaced()`.
   *
   * - A **renegotiation** offer -- an ICE restart, or any other mid-session
   *   re-offer -- must be applied to the *existing* RTCPeerConnection. It has
   *   to be: the answer carries this side's ICE credentials and DTLS
   *   fingerprint, and a renegotiation whose answer changes either of those
   *   is rejected by the offerer. Building a new connection here is what
   *   issue #13 measured, and it killed both peers:
   *   `libdatachannel error while adding remote description: Invalid ICE
   *   settings from remote SDP`.
   *
   * `offer.renegotiation === true` is the marker on the wire. It is a plain
   * extra field on the same JSON payload the offer already is, so a peer that
   * does not understand it simply ignores it and behaves exactly as it does
   * today. For a sender too old to set it, `#isRenegotiation()` falls back to
   * comparing SDP session ids, which recovers the same answer without any
   * cooperation from the sender.
   *
   * With an `identity`, a renegotiation must name the same DTLS fingerprints as
   * the peer's description that this connection was set up with: a peer keeps
   * its certificate for as long as it keeps its RTCPeerConnection, and the
   * proof of its key covers that certificate. One that names others is refused
   * (`descriptionFailure` is `other-certificate`) and the connection stays as
   * it is. A peer that has a new certificate sends a fresh offer.
   *
   * @param {{type: string, sdp: string, renegotiation?: boolean}} offer
   * @returns {Promise<{type: 'answer', sdp: string, renegotiation?: boolean}>}
   * @throws {Error} If the offer is refused, or is a renegotiation but there is
   *   no live connection to renegotiate -- the sender must start a fresh one --
   *   or if another offer replaced the connection meanwhile (`superseded` is
   *   then `true` on the error), or if this side sent a renegotiation offer at
   *   the same moment and that one is used, or if the offer is an old one that
   *   came late, or a signed one that was used before and would take the place
   *   of a connection, open or not (`ignored` is then `true`): there is nothing to send back then.
   *   The offer that was answered last gets the same answer again.
   */
  async handleOffer(offer) {
    this.#ensureNotClosed()
    if (this.#remotePodId === null) throw new Error('A connection with openOffer can only offer: make another one to answer')
    if (!offer || !offer.sdp) throw new Error('Invalid offer: missing sdp')
    // Before anything is applied: a description that does not verify never reaches the RTCPeerConnection.
    // The signalling path may hand over the candidates that follow the offer without waiting for this call; with
    // no connection yet they are held (as they are before a description lands) rather than refused, and dropped
    // again if the offer does not verify.
    const holding = !this.#pc
    if (holding) this.#verifyingOffer = true
    const turn = this.#offersSeen += 1
    let repeated = false
    try {
      if (await this.#checkIncoming('offer', offer)) repeated = markUsed(this.#identity, this.#remotePodId, this.#connectionId, offer.sdp)
    } catch (err) {
      if (holding) this.#pendingRemoteCandidates = []
      throw err
    } finally {
      this.#verifyingOffer = false
    }

    const trial = this.#trial
    if (trial?.answered && offer.renegotiation !== false && sdpSessionId(offer.sdp) !== null && sdpSessionId(offer.sdp) === sdpSessionId(trial.sdp)) {
      trial.latest = true
      trial.busy += 1
      try {
        return await trial.conn.handleOffer(offer)
      } finally {
        trial.busy -= 1
        this.#weigh() // it waited for this
      }
    }

    if (this.#isRenegotiation(offer)) {
      const pc = this.#pc
      if (!pc || (this.#identity && !this.#peerSdp())) {
        throw new Error(
          'Cannot answer a renegotiation offer: no existing connection — the peer must send a fresh offer',
        )
      }
      this.#ensureSameCertificate('offer', offer.sdp)
      // An answer that came before this offer counts before it.
      while (this.#answering) await this.#answering
      this.#ensureCurrent(pc)
      if (this.#ownPastGenerations.has(offer.after)) {
        const generation = generationOf(offer.sdp)
        if (!this.#pastGenerations.has(generation)) this.#endGeneration(generation)
      }
      if (this.#isPast(offer)) {
        this.#log(`Ignored an old offer of ${this.#remotePodId}`)
        throw Object.assign(new Error('Ignored: an old offer that came late'), { ignored: true })
      }
      const answered = this.#answeredOffer
      // Where a restart changes nothing in the offer (`#peerRestarts`), the same one may be the next restart.
      if (answered?.sdp === offer.sdp && (offer.renegotiation !== true || this.#peerRestarts)) {
        // It is in use already: the signalling delivered it twice, or the answer did not arrive. An own offer made since
        // stays, but the peer may have ignored it in favour of this one.
        if (this.#ownOffer?.offer) this.#resendOwnOffer()
        this.#describesCurrent()
        return { ...(await answered.answer), renegotiation: true, repeated: true }
      }
      if (this.#keepsOwnOffer(offer)) {
        this.#ignoreOffer(offer)
        throw Object.assign(new Error('Ignored: both sides made an offer at once, and the peer answers this one\'s'), { ignored: true })
      }
      const own = this.#ownOffer
      const halfMade = this.#neverGivenOut()
      this.#dropOwnOffer()
      const answer = this.#answerRenegotiation(pc, offer)
      const taken = this.#answeredOffer = { sdp: offer.sdp, answer }
      try {
        return await answer
      } catch (err) {
        // It was of no use, so what was before it still counts.
        if (this.#pc === pc && this.#answeredOffer === taken) {
          this.#answeredOffer = answered
          if (own?.offer && !this.#ownOffer && pc.signalingState === 'have-local-offer') this.#ownOffer = own
          else if (!this.#ownOffer) this.#halfMade = halfMade
        }
        throw err
      }
    }

    if (repeated && this.#isFresh(offer)) return { ...(await this.#fresh.answer), renegotiation: true, repeated: true }
    // Two that came together are checked side by side: the one that came first must not take the place of the later one.
    if (turn < this.#offerTaken) throw Object.assign(new Error('Superseded: another offer replaced this connection'), { superseded: true })
    if (repeated && this.#hasConnection()) throw Object.assign(new Error('Ignored: an offer that was used before'), { ignored: true })
    this.#offerTaken = turn
    const answer = this.isOpen || this.#canRestoreLeft() ? this.#tryOffer(offer) : this.#answerFresh(offer)
    this.#fresh = { sdp: offer.sdp, pc: this.#trial ? null : this.#pc, answer }
    return answer
  }

  /**
   * Whether `handleOffer()` would refuse this offer, since it was used before and there is a connection, open or not, whose place it
   * would take. For `browsermesh-apps`, which has to know that before anything else gives way to the offer.
   *
   * @internal
   * @param {{sdp: string, renegotiation?: boolean}} offer
   * @returns {boolean}
   */
  isUsedOffer(offer) {
    return Boolean(this.#identity && offer?.sdp) && this.#hasConnection() && !this.#isRenegotiation(offer) && !this.#isFresh(offer) &&
      !(this.#trial && sdpSessionId(offer.sdp) === sdpSessionId(this.#trial.sdp)) && isUsed(this.#identity, this.#remotePodId, this.#connectionId, offer.sdp)
  }

  #hasConnection() { return Boolean(this.#pc || this.#trial || this.#left) }

  /** Whether the connection of this fresh offer is the one that is being made, or is in use. */
  #isFresh({ sdp }) {
    if (this.#fresh?.sdp !== sdp) return false
    return this.#trial?.sdp === sdp || (this.#pc !== null && (this.#pc === this.#fresh.pc || this.#offerSdp === sdp))
  }

  /** Answer a fresh offer with the connection of this instance. */
  async #answerFresh(offer) {
    if (!this.#trial?.own) this.#endTrial(this.#trial, true)
    // A fresh offer supersedes anything we were holding. Release it rather
    // than overwriting the field: the old RTCPeerConnection is otherwise
    // unreachable and, with a native stack, keeps threads and sockets alive.
    this.#releasePeerConnection()

    const pc = this.#pc = new RTCPeerConnection(this.#rtcConfig())
    if (this.#closeOnPageHide) endsWithPage(pc)
    // Before anything is awaited: what was proven, was proven on the connection before this one.
    this.#resetBinding('answerer', null, null)
    this.#setupIceHandling()
    this.#setupConnectionStateHandling()

    this.#listenForChannels(pc)

    const answer = await this.#makeAnswer(pc, offer, (made) => this.#step(pc, () => pc.setLocalDescription(made)))
    this.#offerSdp = offer.sdp
    this.#answerSdp = answer.sdp
    this.#ownGenerations.push(generationOf(answer.sdp))
    this.#maybeStartBinding()
    const auth = await this.#signOutgoing('answer', answer.sdp, offer.sdp)
    this.#ensureCurrent(pc)
    this.#setState('connecting')
    this.#log(`Created answer for ${this.#remotePodId}`)
    const description = { type: 'answer', sdp: answer.sdp, ...answerTo(offer), ...auth }
    if (this.#peerGeneration === generationOf(offer.sdp)) this.#answeredOffer = { sdp: offer.sdp, answer: Promise.resolve(description) }
    return description
  }

  /** `onlyNamed`: on the side that offered, which has made the control and bulk channels itself. The peer can only add named ones. */
  #listenForChannels(pc, { onlyNamed = false } = {}) {
    // A fresh offer from a NEW-build peer carries two data channels; one
    // from an OLDER build carries only 'mesh' and this event fires once.
    // Routed by label, not by arrival order -- `ondatachannel` does not
    // promise the channels arrive in the order they were created, and
    // guessing "first event = control" would occasionally hand the control
    // role to the bulk channel and vice versa. Anything not recognised as
    // the bulk label is treated as control, which is also the correct
    // behaviour for a hypothetical future peer that adds yet another
    // channel this build doesn't know about.
    pc.ondatachannel = (event) => {
      const chan = event.channel
      if (this.#pc !== pc) return // of a connection before this one
      if (!onlyNamed && chan.label === BULK_CHANNEL_LABEL) {
        this.#bulkChannel = chan
        this.#setupDataChannel(chan, 'bulk')
      } else if (typeof chan.label === 'string' && chan.label.startsWith(EXTRA_CHANNEL_PREFIX)) {
        const name = chan.label.slice(EXTRA_CHANNEL_PREFIX.length)
        if (!this.#acceptsChannel(pc, chan, name)) {
          try { chan.close() } catch (e) { silentCatch('webrtc', 'refused-channel', e) }
          return
        }
        this.#extraChannels.set(name, chan)
        this.#setupDataChannel(chan, 'extra', name)
      } else if (onlyNamed) {
        this.#log(`Ignored a data channel of ${this.#remotePodId} with an unknown label`)
      } else {
        this.#dataChannel = chan
        this.#setupDataChannel(chan, 'control')
      }
    }
  }

  /** Whether the peer may open this named channel. If so, it counts for `maxPeerChannels` until it is closed. */
  #acceptsChannel(pc, chan, name) {
    if (!isChannelName(name)) {
      this.#log(`Refused a data channel of ${this.#remotePodId}: ${JSON.stringify(name.slice(0, 64))} is no channel name`)
      return false
    }
    const open = new Set([...peerChannels.get(pc) ?? []].filter((dc) => dc.readyState !== 'closing' && dc.readyState !== 'closed'))
    peerChannels.set(pc, open)
    if (open.size >= this.#maxPeerChannels) {
      this.#log(`Refused the data channel ${name} of ${this.#remotePodId}: it has ${open.size} open already (maxPeerChannels)`)
      return false
    }
    open.add(chan)
    return true
  }

  // -- A fresh offer beside an open connection ------------------------------

  /** Answer a fresh offer with a connection beside the open one. */
  async #tryOffer(offer) {
    const before = this.#trial?.conn.#pendingRemoteCandidates ?? []
    this.#endTrial(this.#trial, true)
    // An own attempt gives way to the offer, as it always did; the connection it left stays.
    if (!this.isOpen) {
      this.#dropCurrent()
      this.#setState('connecting')
    }
    const trial = this.#makeTrial(offer.sdp)
    const { conn } = trial
    // The candidates may have come before the offer.
    const isIts = (candidate) => !this.#pc || isOfGeneration(candidate, offer.sdp)
    conn.#pendingRemoteCandidates = [...before, ...this.#pendingRemoteCandidates].filter(isIts).slice(0, MAX_PENDING_REMOTE_CANDIDATES)
    this.#pendingRemoteCandidates = this.#pendingRemoteCandidates.filter((candidate) => !isIts(candidate))
    let answer
    try {
      answer = await conn.#answerFresh(offer)
    } catch (err) {
      if (this.#trial === trial) {
        this.#endTrial(trial)
        throw err
      }
    }
    if (this.#trial !== trial) {
      this.#ensureNotClosed()
      throw Object.assign(new Error('Superseded: another offer replaced this connection'), { superseded: true })
    }
    trial.answered = true
    this.#log(`Answered a fresh offer of ${this.#remotePodId}; the open connection stays until the new one may replace it`)
    this.#weigh()
    return answer
  }

  /** @param {string} sdp - What the peer has described its end with. */
  #makeTrial(sdp) {
    const conn = new WebRTCPeerConnection({
      localPodId: this.#localPodId, remotePodId: this.#remotePodId, iceServers: this.#iceServers, iceTransportPolicy: this.#iceTransportPolicy,
      onLog: this.#onLog, disconnectedGraceMs: this.#disconnectedGraceMs, closeOnPageHide: this.#closeOnPageHide,
      connectionId: this.#connectionId,
      maxPeerChannels: this.#maxPeerChannels,
      ...(this.#identity ? {
        identity: this.#identity, requirePeerBinding: this.#bindingRequired, bindingTimeoutMs: this.#bindingTimeoutMs,
        requireSignedDescription: this.#requireSignedDescription, checkCertificate: this.#checkCertificate, requireCertificateCheck: this.#requireCertificateCheck,
      } : {}),
    })
    conn.#trialOf = this
    conn.#isAgreed = false
    conn.#held = { messages: [], bytes: 0 }
    conn.#peerSigns = this.#peerSigns
    conn.#descriptionVerified = this.#descriptionVerified
    const trial = this.#trial = { conn, sdp, answered: false, busy: 0, latest: true, error: null, timer: null, done: null, settle: () => {} }
    trial.done = new Promise((resolve) => { trial.settle = resolve })
    trial.timer = setTimeout(() => this.#endTrial(trial), TRIAL_MS)
    trial.timer.unref?.()
    conn.#iceCandidateCbs = this.#iceCandidateCbs
    conn.onError((err) => { trial.error = err })
    conn.onStateChange((state) => { if (state === 'failed' || state === 'closed') this.#endTrial(trial) })
    return trial
  }

  /**
   * Whether the trial takes over now. While a connection is open, or was left open by an own attempt, it has to have proven the peer's
   * identity, or that connection has to be dead. While an own attempt is out it waits for how that ends: if each side took the
   * connection that the other one gave up for it, none would be left.
   */
  #weigh() {
    const trial = this.#trial
    if (!trial?.answered) return
    const { conn } = trial
    if (trial.own && this.#pc && !this.isOpen) {
      if (conn.#bound) this.#leaveInstead(trial)
      return
    }
    if (this.#isOwnAttempt()) return
    if (trial.busy) return // with a restart of the peer: moved now, that would get no answer. It ends with the trial at the latest
    if (this.#pc || this.#left) {
      if (!conn.isOpen || !(conn.#bound || this.#isDead())) return
    } else if (conn.#opened && !conn.isOpen) return // its peer is just proving its identity
    if (conn.#proofSeen && !conn.#bound) return // or this side is checking that
    this.#adopt(trial)
  }

  /** Whether the open connection is over, as far as one can tell from here. */
  #isDead() {
    const { pc, channel, quiet } = this.#pc
      ? { pc: this.#pc, channel: this.#dataChannel, quiet: !this.#disconnectedTimer }
      : { pc: this.#left.pc, channel: this.#left.channels[0], quiet: this.#left.quiet === null }
    return channel?.readyState !== 'open' || ['failed', 'closed'].includes(pc.connectionState) || (pc.connectionState === 'disconnected' && quiet)
  }

  /** The trial is the connection from here on. */
  #adopt(trial) {
    const { conn } = trial
    const pc = conn.#pc
    const before = this.#pc
    // As before a trial was made: whoever listens sees that the connection is another one. A listener may change what is here.
    this.#setState('connecting')
    if (this.#trial !== trial || this.#pc !== before || conn.#pc !== pc) return
    this.#trial = null
    clearTimeout(trial.timer)
    // What was sent on the one before has to arrive, so that one is not cut off.
    const old = conn.#bound && before ? { pc: before, channels: [this.#dataChannel, this.#bulkChannel, ...this.#extraChannels.values()].filter(Boolean) } : null
    if (old) {
      this.#pc = this.#dataChannel = this.#bulkChannel = null
      this.#extraChannels.clear()
      for (const stop of this.#steps) stop()
    }
    this.#dropCurrent()
    this.#letGo()
    this.#stopReceiving()
    if (old) this.#end(old, KEEP_BEFORE_MS)

    const put = conn.#keepState()
    const channels = [conn.#dataChannel, conn.#bulkChannel, conn.#extraChannels]
    const binding = [conn.#proofSeen, conn.#bindingStarted, conn.#pendingProof, conn.#certificateDone]
    const { messages } = conn.#held
    const { state } = conn
    conn.#trialOf = null
    conn.#stateChangeCbs = []
    conn.#passOn = () => {
      if (this.#pc !== pc) return
      this.#certificateCheck = conn.#certificateCheck
      if (conn.#bindingFailure) this.#failBinding(conn.#bindingFailure)
    }
    conn.#pc = conn.#dataChannel = conn.#bulkChannel = null
    conn.#extraChannels = new Map()
    for (const stop of conn.#steps) stop()

    this.#pc = pc
    put(this)
    ;[this.#dataChannel, this.#bulkChannel, this.#extraChannels] = channels
    ;[this.#proofSeen, this.#bindingStarted, this.#pendingProof, this.#certificateDone] = binding
    if (this.#bound) this.#bindingRequired = true
    this.#peerSigns ||= conn.#peerSigns
    this.#pendingRemoteCandidates = [...conn.#pendingRemoteCandidates, ...this.#pendingRemoteCandidates].slice(0, MAX_PENDING_REMOTE_CANDIDATES)
    for (const [name, value] of Object.entries(conn.#stats)) this.#stats[name] += value
    this.#handleAll()
    if (pc.connectionState === 'disconnected') this.#startDisconnectedGrace()
    this.#log(`The new connection with ${this.#remotePodId} has taken the place of the one before`)

    for (const cb of this.#replacedCbs) {
      try { cb() } catch (e) { silentCatch('webrtc', 'swallow', e) }
    }
    if (state === 'connected' && this.#pc === pc) this.#setState('connected')
    for (const [message, name] of messages) if (this.#pc === pc) this.#fireMessage(message, name)
    trial.settle(true)
  }

  /**
   * Go on with the connection in use beside the attempt that takes its place here: it is open, but the peer has not proven its
   * identity on it yet. The peer may be on it already, and have closed the one that is `#left`. So neither of the two goes before one
   * of them has proven itself, see `#weigh()`, or a newer one is in use. No third one is kept: this does nothing if there is a trial.
   * @returns {boolean}
   */
  #tryCurrent() {
    const pc = this.#pc
    if (this.#trial || !this.#identity || this.#bound || this.#opened !== pc || this.#dataChannel?.readyState !== 'open' || !this.#bindingParams()) return false
    const trial = this.#makeTrial(this.#peerSdp())
    trial.answered = trial.own = true
    trial.latest = false
    const { conn } = trial
    this.#keepState()(conn)
    ;[conn.#dataChannel, conn.#bulkChannel, conn.#extraChannels] = [this.#dataChannel, this.#bulkChannel, new Map(this.#extraChannels)]
    // The check of the proof begins again there. The peer takes a second proof of this side as it took the first.
    ;[conn.#proofSeen, conn.#pendingProof, conn.#heldUntilBound] = [this.#proofSeen, this.#proofFrame, this.#heldUntilBound]
    this.#heldUntilBound = []
    conn.#state = 'connecting'
    conn.#pc = pc
    conn.#handleAll()
    conn.#maybeStartBinding()
    return true
  }

  /** The peer has proven its identity on a connection that `#tryCurrent()` kept: that is the one to go back to, and the one before it goes. */
  #leaveInstead(trial) {
    const { conn } = trial
    const pc = conn.#pc
    this.#retireLeft(true)
    const { messages } = conn.#held
    const channels = [conn.#dataChannel, conn.#bulkChannel, ...conn.#extraChannels.values()].filter(Boolean)
    this.#releaseTrial(trial)
    const restore = conn.#keepState()
    this.#watchLeft({ pc, open: true, usable: true, proven: true, quiet: null, channels, restore: () => restore(this) })
    this.#handleChannels(pc, conn)
    conn.#pc = conn.#dataChannel = conn.#bulkChannel = null
    conn.#extraChannels = new Map()
    for (const stop of conn.#steps) stop()
    for (const [message, name] of messages) if (this.#left?.pc === pc) this.#fireMessage(message, name)
    trial.settle(false)
  }

  /** It is not a trial any more; what it has goes on here. */
  #releaseTrial(trial) {
    this.#trial = null
    clearTimeout(trial.timer)
    trial.conn.#trialOf = null
    trial.conn.#stateChangeCbs = []
  }

  /** Take over everything that happens on the connection in use. */
  #handleAll() {
    this.#setupConnectionStateHandling()
    this.#handleChannels(this.#pc, this)
  }

  /** @param {WebRTCPeerConnection} from - The instance that has the channels of `pc`. */
  #handleChannels(pc, from) {
    this.#listenForChannels(pc, { onlyNamed: from.#role === 'offerer' })
    if (from.#dataChannel) this.#setupDataChannel(from.#dataChannel, 'control', 'control', pc)
    if (from.#bulkChannel) this.#setupDataChannel(from.#bulkChannel, 'bulk', 'bulk', pc)
    for (const [name, dc] of from.#extraChannels) this.#setupDataChannel(dc, 'extra', name, pc)
  }

  /** Give up the trial, if there is one (and it is this one). `replaced`: something else takes its place at once. */
  #endTrial(trial = this.#trial, replaced = false) {
    if (!trial || this.#trial !== trial) return
    this.#trial = null
    clearTimeout(trial.timer)
    const { conn } = trial
    const reason = conn.#bindingFailure
    conn.#trialOf = null
    conn.close()
    this.#log(`Gave up the new connection with ${this.#remotePodId}${reason ? `: ${reason}` : ''}`)
    trial.settle(false)
    // An own attempt gave way to it, or the open connection ended meanwhile.
    if (!replaced && this.#state === 'connecting' && !this.#pc && !this.#closing && !this.#restoreLeft()) {
      this.#bindingFailure = reason
      this.#fireError(trial.error ?? new Error('PeerConnection did not open in time'))
      this.#close(false)
    }
  }

  /** The next description is of the connection in use, not of the trial. */
  #describesCurrent() { if (this.#trial) this.#trial.latest = false }

  /** The connection in use is over. If there is a trial, that one is what this instance goes on with. @returns {boolean} */
  #goOnWithTrial() {
    if (!this.#trial || this.#state === 'closed') return false
    this.#dropCurrent()
    this.#setState('connecting')
    this.#weigh()
    return true
  }

  /**
   * Register a callback for when the connection of a fresh offer takes the place of an open one (see `handleOffer()`). It is called
   * before anything that came on the new one is delivered.
   *
   * @param {() => void} cb
   */
  onReplaced(cb) { this.#replacedCbs.push(cb) }

  /**
   * Deliberately no #setState() and no new handlers: a renegotiation keeps the
   * DataChannel, the callbacks and the transport state it already has. Data
   * keeps flowing over the old path until the new one is nominated -- that is
   * what makes an ICE restart a repair rather than a reconnection.
   */
  async #answerRenegotiation(pc, offer) {
    this.#describesCurrent()
    const answer = await this.#makeAnswer(pc, offer, (made) => this.#setLocal(pc, made))
    if (this.#peerRestarts) restartsAnswered.set(pc, performance.now())
    this.#ownGenerations.push(generationOf(answer.sdp))
    this.#log(`Created renegotiation answer for ${this.#remotePodId}`)
    return { type: 'answer', sdp: answer.sdp, renegotiation: true, ...answerTo(offer), ...(await this.#signOutgoing('answer', answer.sdp, offer.sdp)) }
  }

  /** Apply an offer of the peer and the answer to it. Until that is done `reconnect()` makes no offer. */
  async #makeAnswer(pc, offer, setLocal) {
    const mine = this.#answeringOffer = { pc }
    try {
      await this.#applyRemote(pc, offer)
      await this.#flushPendingCandidates()
      const answer = await this.#step(pc, () => pc.createAnswer())
      await setLocal(answer)
      return answer
    } finally {
      if (this.#answeringOffer === mine) this.#answeringOffer = null
    }
  }

  /** Apply a description of the peer. From here on, those of the generation before it are old. */
  async #applyRemote(pc, { type, sdp }) {
    const before = this.#peerGeneration
    const next = generationOf(sdp)
    const isNew = before !== null && next !== null && next !== before
    const restarts = this.#peerRestarts
    if (next !== null) this.#peerGeneration = next
    if (isNew) {
      this.#endGeneration(before)
      this.#peerRestarts = true
    }
    try {
      await this.#step(pc, () => pc.setRemoteDescription({ type, sdp }))
    } catch (err) {
      if (this.#pc === pc && this.#peerGeneration === next) {
        this.#peerGeneration = before
        this.#peerRestarts = restarts
        if (isNew) this.#pastGenerations.delete(before)
      }
      throw err
    }
  }

  /** The descriptions and candidates of this generation are old from here on. One that is in use is not: libdatachannel has the same in every offer. */
  #endGeneration(generation) {
    if (generation === null || generation === this.#peerGeneration) return
    this.#pastGenerations.set(generation, { numbers: new Set(), at: -Infinity, times: 0 })
    if (this.#pastGenerations.size > MAX_PAST_GENERATIONS) this.#pastGenerations.delete(this.#pastGenerations.keys().next().value)
  }

  /**
   * An offer of a generation that is over. If the peer goes on sending it, it does still wait with it and this side was wrong
   * (messages out of order, or fields that the signalling left out): it counts again then. Copies that the signalling makes are
   * no sign of that: `sent` is the same in them. Without that number, they count if they come as far apart as a peer sends them.
   * Every new number counts, not only a higher one: a single wrong one must not shut the peer out.
   */
  #isPast({ sdp, sent }) {
    const generation = generationOf(sdp)
    const past = this.#pastGenerations.get(generation)
    if (!past || past.times >= SENT_AGAIN) return false
    const now = performance.now()
    if (Number.isSafeInteger(sent) ? past.numbers.has(sent) : now - past.at < RESEND_OFFER_MS * 0.9) return true
    if (Number.isSafeInteger(sent)) past.numbers.add(sent)
    past.at = now
    past.times += 1
    return past.times < SENT_AGAIN
  }

  #forgetPeerOffers() {
    this.#ignoredOffer = null
    this.#answeredOffer = null
    this.#peerGeneration = null
    this.#pastGenerations.clear()
    this.#ownGenerations = []
    this.#ownPastGenerations.clear()
    this.#peerRestarts = false
  }

  /**
   * Apply the remote SDP answer (caller side, after receiving answer).
   *
   * With an `identity`, the answer to a renegotiation is held to the same rule
   * as a renegotiation offer, see `handleOffer()`.
   *
   * @param {{type: string, sdp: string}} answer
   * @param {object} [options]
   * @param {string} [options.from] - The pod id of the sender. Needed for an open offer (see `openOffer` in the constructor): the
   *   connection is with that pod from here on. Otherwise an answer of another pod than `remotePodId` is refused.
   * @throws {Error} If the answer cannot be applied, or is one to an earlier
   *   offer that came late (`ignored` is then `true` on the error). An open
   *   offer whose answer was refused stays open for another one.
   */
  async handleAnswer(answer, { from } = {}) {
    const applied = this.#applyAnswerFrom(answer, from)
    const settled = applied.catch(() => {}).then(() => { if (this.#answering === settled) this.#answering = null })
    this.#answering = settled
    return applied
  }

  async #applyAnswerFrom(answer, from) {
    if (this.#remotePodId !== null) {
      if (from !== undefined && from !== this.#remotePodId) throw new Error(`Answer refused: it is from another pod than ${this.#remotePodId}`)
      return this.#applyAnswer(answer)
    }
    if (typeof from !== 'string' || !from) throw new Error('This offer names nobody: handleAnswer(answer, { from }) needs the pod id of the sender')
    if (from === this.#localPodId) throw new Error('Answer refused: it is from this pod')
    const pc = this.#pc
    this.#remotePodId = from
    try {
      return await this.#applyAnswer(answer)
    } catch (err) {
      // Not if the answer is in use, and something after that failed.
      if (this.#state !== 'closed' && !pc?.remoteDescription?.sdp) this.#remotePodId = null
      throw err
    }
  }

  async #applyAnswer(answer) {
    const pc = this.#pc
    if (!pc) throw new Error('No peer connection — call createOffer() first')
    if (!answer || !answer.sdp) throw new Error('Invalid answer: missing sdp')
    await this.#checkIncoming('answer', answer, this.#sentOfferSdp)
    this.#ensureCurrent(pc)
    if (this.#peerSdp()) this.#ensureSameCertificate('answer', answer.sdp)
    if (this.#isLateAnswer(answer)) {
      this.#log(`Ignored an old answer of ${this.#remotePodId}`)
      throw Object.assign(new Error('Ignored: an answer to an earlier offer'), { ignored: true })
    }
    await this.#applyRemote(pc, { type: 'answer', sdp: answer.sdp })
    if (this.#unanswered === pc) this.#unanswered = null
    const generation = generationOf(this.#sentOfferSdp)
    for (const past of this.#ownGenerations) if (past !== null && past !== generation) this.#ownPastGenerations.add(past)
    this.#ownPastGenerations.delete(generation)
    for (const past of this.#ownPastGenerations) {
      if (this.#ownPastGenerations.size <= MAX_PAST_GENERATIONS) break
      this.#ownPastGenerations.delete(past)
    }
    this.#ownGenerations = [generation]
    const own = this.#ownOffer
    this.#dropOwnOffer()
    this.#answeredOffer = null
    // The peer gave its own offer up for this answer, unless it made that offer later. An earlier release does not say so; then
    // only an answer that it had ready from before tells.
    const ignored = this.#ignoredOffer
    if (ignored && !ignored.answeredUs && (ignored.after || answer.repeated !== true)) this.#endGeneration(generationOf(ignored.sdp))
    this.#ignoredOffer = null
    // The peer still waits with that offer, and does not know that it can send it again now. A second copy of the offer that it
    // has answered tells it to.
    if (ignored?.answeredUs && own?.offer) this.#giveOutAgain(own)
    // The answerer of this connection gets one too, to a renegotiation it asked for: the binding is over the first two.
    if (this.#role !== 'answerer') this.#answerSdp = answer.sdp
    this.#maybeStartBinding()
    await this.#flushPendingCandidates()
    this.#log(`Applied answer from ${this.#remotePodId}`)
  }

  /** An answer to an offer before the one that waits for one now. Applied, it would leave the two sides with different generations. */
  #isLateAnswer({ sdp, answers }) {
    const own = this.#ownOffer
    if (!own?.offer) return false
    if (typeof answers === 'string') return answers !== generationOf(own.offer.sdp)
    // An earlier release does not say which offer it answers. The answer to a restart has a new generation.
    const generation = generationOf(sdp)
    return own.restarts && this.#peerRestarts && (generation === this.#peerGeneration || this.#pastGenerations.has(generation))
  }

  // -- ICE ------------------------------------------------------------------

  /**
   * Add a remote ICE candidate received through signaling.
   *
   * `RTCPeerConnection.addIceCandidate()` is asynchronous and rejects on a
   * malformed candidate, on a candidate for an m-line that does not exist,
   * and on any candidate that arrives before the remote description is set.
   * All three are ordinary events on a real signaling channel -- candidates
   * race the answer, and the string on the wire came from another machine --
   * and this method used to drop that promise on the floor. An unhandled
   * rejection terminates a Node process by default and raises an uncaught
   * error event in a browser, so one bad candidate from a peer could take the
   * process down. Verified against two real RTCPeerConnections; see
   * `test/real-peer/webrtc.test.mjs`.
   *
   * A rejected candidate is not a connection failure: ICE is designed to try
   * many candidates and keep the ones that work. It is therefore logged and
   * swallowed rather than routed to `onError()`, which WebRTCMeshManager wires
   * to its reconnect backoff -- a peer sending junk candidates should not be
   * able to force ICE restarts.
   *
   * @param {RTCIceCandidate|object} candidate
   * @returns {Promise<boolean>} Resolves true if the candidate was accepted,
   *   false if it was rejected, or if the connection is closed: one that is
   *   late is as ordinary as one that is early. Never rejects.
   * @throws {Error} Synchronously, if there is no peer connection yet.
   */
  addIceCandidate(candidate) {
    if (this.#state === 'closed') return Promise.resolve(false)
    if (this.#trial) {
      const { conn, sdp } = this.#trial
      const ufrag = ufragOf(candidate)
      if (!this.#pc || isOfGeneration(candidate, sdp) || (ufrag !== null && ufrag === conn.#peerGeneration)) return conn.addIceCandidate(candidate)
      if (ufrag === null) conn.addIceCandidate(candidate) // it may be of either
    }
    if (!this.#pc && this.#verifyingOffer) {
      if (isTooLargeToHold(candidate) || this.#pendingRemoteCandidates.length >= MAX_PENDING_REMOTE_CANDIDATES) return Promise.resolve(false)
      this.#pendingRemoteCandidates.push(candidate)
      return Promise.resolve(true)
    }
    if (!this.#pc) throw new Error('No peer connection')

    // "Candidates race the answer" is stated above as an ordinary event, and
    // it was then handled by discarding them. That is not a test artifact: a
    // peer gathers in 1-2ms while an answer crosses a signaling server, so on
    // any real network the candidates arrive FIRST and every one was thrown
    // away. What survives is peer-reflexive discovery from the other side's
    // binding requests -- one inferred pair instead of every signalled one,
    // with no redundancy if it fails.
    //
    // Measured on two real peers: with the answer delayed, 0 of 5 of the
    // remote's candidates were accepted and the selected pair was `prflx`;
    // with no delay, 5 of 5 were accepted and the pair was `host`.
    //
    // So hold them and apply them when the description lands, which is the
    // standard trickle-ICE pattern.
    // Not `!remoteDescription`. The spec says it is null until set, but
    // node-datachannel's polyfill returns a truthy `{ sdp: '' }`, so that
    // test silently never fires there -- measured, after writing it that way
    // first. Checking the sdp works on both.
    //
    // A renegotiation has the same race: an ICE restart starts a new
    // generation, and its candidates can overtake its description. Firefox
    // refuses them until it has the description, and sometimes fails the
    // connection then (tests/browser/webrtc-binding.spec.mjs).
    const sdp = this.#pc.remoteDescription?.sdp
    if (!sdp || isOfOtherGeneration(candidate, sdp)) {
      if ((this.#ignoredOffer && !this.#ignoredOffer.answeredUs && isOfGeneration(candidate, this.#ignoredOffer.sdp)) || this.#pastGenerations.get(ufragOf(candidate))?.times < SENT_AGAIN) return Promise.resolve(false)
      if (isTooLargeToHold(candidate)) {
        this.#log(`Dropped an early ICE candidate from ${this.#remotePodId}: too large`)
        return Promise.resolve(false)
      }
      if (this.#pendingRemoteCandidates.length >= MAX_PENDING_REMOTE_CANDIDATES) {
        // Bounded: a peer that floods candidates before answering must not be
        // able to grow this without limit.
        this.#log(
          `Dropped an early ICE candidate from ${this.#remotePodId}: ` +
          `already holding ${MAX_PENDING_REMOTE_CANDIDATES}`,
        )
        // On a connection that has a description, the oldest may be of an
        // offer that never came: they must not keep out those of the next.
        if (!sdp) return Promise.resolve(false)
        this.#pendingRemoteCandidates.shift()
      }
      this.#pendingRemoteCandidates.push(candidate)
      return Promise.resolve(true)
    }

    return Promise.resolve(this.#pc.addIceCandidate(candidate)).then(
      () => true,
      (err) => {
        this.#log(`Ignored ICE candidate from ${this.#remotePodId}: ${err?.message || err}`)
        return false
      },
    )
  }

  /**
   * Register callback for locally-gathered ICE candidates.
   * These must be sent to the remote peer through signaling.
   *
   * @param {Function} cb - Called with (candidate: RTCIceCandidate)
   */
  onIceCandidate(cb) {
    this.#iceCandidateCbs.push(cb)
  }

  // -- Messaging ------------------------------------------------------------

  /**
   * Register a callback for incoming DataChannel messages.
   * JSON strings are automatically parsed.
   *
   * @param {Function} cb
   */
  onMessage(cb) { this.#messageCbs.push(cb) }

  /**
   * Register a callback for connection close.
   *
   * @param {Function} cb
   */
  onClose(cb) { this.#closeCbs.push(cb) }

  /**
   * Register a callback for connection errors.
   *
   * @param {Function} cb
   */
  onError(cb) { this.#errorCbs.push(cb) }

  /**
   * Register a callback for every connection state transition
   * (new/connecting/connected/closed). Used by WebRTCMeshManager's
   * reconnect-backoff logic to detect recovery, and by the mesh health
   * dashboard to track connectivity.
   *
   * @param {Function} cb - Called with (state: string)
   */
  onStateChange(cb) { this.#stateChangeCbs.push(cb) }

  /**
   * Send data over a DataChannel. Objects are JSON-serialized automatically.
   *
   * @param {string|object} data
   * @param {object} [opts]
   * @param {'control'|'bulk'} [opts.channel='control'] - Which SCTP stream to
   *   send on. `'control'` is the original `mesh` channel (ordered, used for
   *   everything by default -- every pre-existing call site that never
   *   passes `opts` keeps sending here, unchanged). `'bulk'` is the second
   *   `mesh-bulk` channel (unordered, see `BULK_CHANNEL_OPTIONS`), meant for
   *   large/chunked payloads that would otherwise sit in front of
   *   latency-sensitive control messages queued behind them.
   *
   *   Falling back rather than throwing when `'bulk'` is requested but
   *   unavailable is the load-bearing part of this option: it is what keeps
   *   an old peer (single-channel) and a new peer (dual-channel) compatible
   *   with no version negotiation. The bulk channel is unavailable exactly
   *   when the remote peer's build never created/sent one (see
   *   `handleOffer()`) -- there is no other way for it to be missing on a
   *   peer that itself created both -- so the traffic still gets there, just
   *   without its own lane, exactly as it did before this channel existed.
   *   Any other string selects a channel added with `openChannel(name)` (or
   *   opened by the remote). Unlike `'bulk'` there is NO fallback: an unknown
   *   or closed name throws, because the caller asked for a lane with its own
   *   semantics (ordering, retransmits) that the control channel can't honour.
   * @throws {Error} If there is no data channel at all, the channel name is
   *   unknown, or the channel that was actually selected is not open.
   */
  send(data, { channel = 'control' } = {}) {
    if (this.#identity && this.#bindingRequired && !this.#bound) {
      throw new Error('Peer identity not verified yet')
    }
    const extra = (channel !== 'control' && channel !== 'bulk') ? this.#extraChannels.get(channel) : undefined
    if (channel !== 'control' && channel !== 'bulk' && !extra) {
      throw new Error(`Unknown channel: ${channel}`)
    }
    const dc = extra ?? ((channel === 'bulk' && this.#bulkChannel?.readyState === 'open')
      ? this.#bulkChannel
      : this.#dataChannel)
    if (!dc) throw new Error('No data channel')
    if (dc.readyState !== 'open') {
      throw new Error('Data channel not open')
    }
    const str = encodeWireData(data)
    if (this.#sendBuffer) this.#sendQueueFor(dc).send(str)
    else dc.send(str)
    this.#stats.bytesSent += str.length ?? str.byteLength ?? str.size ?? 0
    this.#stats.messagesOut += 1
  }

  /**
   * Open an additional named data channel on the ALREADY-NEGOTIATED
   * RTCPeerConnection (#115): another SCTP stream, no new ICE/DTLS handshake,
   * with its own `ordered` / `maxRetransmits` / `maxPacketLifeTime`. Use it to
   * keep, say, latency-sensitive telemetry off the same stream as bulk
   * transfers. Address it with `send(data, { channel: name })`; the remote end
   * adopts it automatically (listed in `channels`, delivered to `onMessage`
   * callbacks as their second argument).
   *
   * Either side can open one. If both open the same name at once, both can
   * send and receive on it, but `closeChannel()` closes only one of the two.
   * A name can be opened again once its channel is closed, by either side. If
   * both had opened it, only the side that closed can do that: the channel of
   * the other one is still open. Messages still on the way when a channel is
   * closed can be lost, or arrive after the first ones of a new channel with
   * the same name.
   *
   * Only open named channels to a peer running a build that has this method;
   * older builds adopt an unrecognised label as their control channel. Up to
   * 0.21.0, the side that made the offer does not see a channel that the
   * side that answered has opened: the channel looks open here, and what is
   * sent on it is lost without an error.
   *
   * The peer may have `maxPeerChannels` (see the constructor) open at once. A
   * side whose channel is refused sees it open and close again.
   *
   * @param {string} name - 1-64 chars of `A-Za-z0-9._-`; not 'control' or 'bulk'
   * @param {{ ordered?: boolean, maxRetransmits?: number, maxPacketLifeTime?: number }} [opts]
   * @returns {RTCDataChannel}
   */
  openChannel(name, opts = {}) {
    if (!isChannelName(name)) {
      throw new Error(`Invalid channel name: ${JSON.stringify(name)} (1-64 of A-Za-z0-9._-, not 'control' or 'bulk')`)
    }
    if (!this.#pc) throw new Error('No peer connection — call createOffer() or handleOffer() first')
    const before = this.#extraChannels.get(name)
    // One that the other side has closed is on its way out, and the event for that is still to come.
    if (before && before.readyState !== 'closing' && before.readyState !== 'closed') throw new Error(`Channel ${name} is already open`)
    const init = {}
    for (const k of ['ordered', 'maxRetransmits', 'maxPacketLifeTime']) {
      if (opts[k] !== undefined) init[k] = opts[k]
    }
    const dc = this.#pc.createDataChannel(EXTRA_CHANNEL_PREFIX + name, init)
    this.#extraChannels.set(name, dc)
    this.#setupDataChannel(dc, 'extra', name)
    return dc
  }

  /**
   * Close one named channel opened with `openChannel()` (or by the remote).
   * @param {string} name
   * @returns {boolean} true if a channel was closed
   */
  closeChannel(name) {
    const dc = this.#extraChannels.get(name)
    if (!dc) return false
    this.#extraChannels.delete(name)
    try { dc.close() } catch (e) { silentCatch('webrtc', 'close-extra', e) }
    return true
  }

  /**
   * Names of the channels currently usable with `send({ channel })`:
   * 'control', 'bulk' (when open) and every named channel.
   * @returns {string[]}
   */
  get channels() {
    const out = []
    if (this.#dataChannel) out.push('control')
    if (this.#bulkChannel) out.push('bulk')
    for (const name of this.#extraChannels.keys()) out.push(name)
    return out
  }

  /**
   * Attempt to recover a failed/disconnected connection via ICE restart.
   * Only valid once an underlying RTCPeerConnection exists (i.e. after
   * createOffer() or handleOffer() has run at least once) — generates a
   * renegotiation offer on the *existing* connection with `iceRestart: true`.
   *
   * **A healthy connection is left alone.** This used to flip the state to
   * `connecting` as its first act, so calling it on a working connection made
   * `isOpen` false — and `broadcast()` skips a peer that is not open — before
   * anything had gone wrong. It now returns `null` and touches nothing.
   * `{ force: true }` overrides that for a caller who knows something the
   * connection state does not (a changed network interface, say). The state
   * is never moved from here at all: a renegotiation does not interrupt the
   * DataChannel, and the state machine is driven by the channel's own events.
   *
   * It also declines while a negotiation is already in flight
   * (`signalingState !== 'stable'`, or an offer of the peer is just being
   * answered), so a retry loop cannot stack offers on top of each other. If the
   * answer to a renegotiation offer does not come for five seconds, it gives
   * out the same offer again.
   *
   * Within 200 ms after this side has answered an ICE restart of the peer it
   * waits for the rest of that time first: Firefox can end a connection that
   * restarts again at once (#663).
   *
   * When the peer offers at the same moment, one of the two offers is used:
   * `handleOffer()` refuses the peer's (`ignored`), or takes it, and this
   * resolves with `null` if its own had not been given out yet.
   *
   * ICE restart still requires a full signaling round-trip: the caller must
   * send the returned offer through the same external signaling channel used
   * originally, and route the answer back via handleAnswer() as usual. The
   * offer carries `renegotiation: true` so the receiving peer answers on its
   * existing connection instead of building a new one — without that marker
   * the answer comes back with a different DTLS fingerprint and is rejected.
   * This class doesn't own signaling — see WebRTCMeshManager.onReconnectOffer()
   * for the orchestrated version.
   *
   * Whether the ICE credentials actually change is up to the underlying
   * stack. Browsers mint new ones for `iceRestart: true`; libdatachannel
   * currently ignores the flag and `restartIce()` throws `Not implemented`
   * there. The renegotiation round-trip below is correct either way — on a
   * stack without ICE restart it re-runs connectivity checks over the same
   * credentials, which is strictly better than the connection teardown it
   * replaces.
   *
   * @param {object} [opts]
   * @param {boolean} [opts.force=false] - Renegotiate even if the connection
   *   currently looks healthy.
   * @returns {Promise<{type: 'offer', sdp: string, renegotiation: true}|null>}
   *   null when there is nothing to repair, or a negotiation is already
   *   in flight.
   * @throws {Error} If there's no underlying connection yet, or it's closed
   */
  async reconnect({ force = false } = {}) {
    this.#ensureNotClosed()
    const pc = this.#pc
    if (!pc) throw new Error('Cannot reconnect: no underlying connection — call createOffer() first')

    if (this.#ownOffer?.offer === null) {
      this.#log(`ICE restart for ${this.#remotePodId} skipped: an offer is being made already`)
      return null
    }
    if (this.#ownOffer && this.#isLost(this.#ownOffer)) return this.#sendAgain(this.#ownOffer)
    const signalingState = pc.signalingState
    // node-datachannel: the offer is there, but it was never given out, so nobody will answer it. It is given out now (#735).
    const made = this.#halfMade === pc && signalingState === 'have-local-offer' && pc.localDescription?.sdp ? { type: 'offer', sdp: pc.localDescription.sdp } : null
    if (signalingState !== undefined && signalingState !== 'stable' && !made) {
      this.#log(`ICE restart for ${this.#remotePodId} skipped: negotiation already in flight (${signalingState})`)
      return null
    }
    if (this.#answeringOffer?.pc === pc) {
      this.#log(`ICE restart for ${this.#remotePodId} skipped: an offer of the peer is being answered`)
      return null
    }
    if (!force && this.#isHealthy()) {
      this.#log(`ICE restart for ${this.#remotePodId} skipped: connection is healthy`)
      return null
    }

    this.#dropOwnOffer()
    this.#describesCurrent()
    const own = this.#ownOffer = { offer: null, at: 0, resend: null, restarts: false, stop: () => {} }
    const stopped = new Promise((resolve) => { own.stop = resolve })
    const before = generationOf(pc.localDescription?.sdp)
    const gaveWay = () => this.#ownOffer !== own
    try {
      const pause = made ? 0 : (restartsAnswered.get(pc) ?? -Infinity) + RESTART_PAUSE_MS - performance.now()
      if (pause > 0) await this.#step(pc, () => Promise.race([new Promise((resolve) => { setTimeout(resolve, pause) }), stopped]))
      if (gaveWay()) return null
      const offer = made ?? await this.#step(pc, () => Promise.race([this.#makeOffer(pc), stopped]))
      if (gaveWay()) return null
      if (!made) await this.#setLocal(pc, offer)
      if (gaveWay()) return null
      const auth = await this.#signOutgoing('offer', offer.sdp)
      if (gaveWay()) return null
      this.#sentOfferSdp = offer.sdp
      own.restarts = before !== null && generationOf(offer.sdp) !== before
      own.offer = { type: 'offer', sdp: offer.sdp, renegotiation: true, glare: GLARE_VERSION, sent: 1, ...auth }
      if (this.#peerGeneration !== null) own.offer.after = this.#peerGeneration
      own.at = performance.now()
      this.#log(`ICE restart offer created for ${this.#remotePodId}`)
      return own.offer
    } catch (err) {
      if (gaveWay() && this.#pc === pc) return null
      if (!gaveWay()) {
        this.#dropOwnOffer()
        if (this.#pc === pc) this.#halfMade = pc
      }
      throw err
    }
  }

  /**
   * Register a callback for an offer of `reconnect()` that must be sent to the
   * peer again: the peer made one at the same moment, which was ignored, and
   * it has not answered this one, so it may never have got it.
   * WebRTCMeshManager passes these to `onReconnectOffer()`.
   *
   * @param {Function} cb - Called with (offer: {type, sdp, renegotiation})
   */
  onResendOffer(cb) { this.#resendOfferCbs.push(cb) }

  #isLost({ offer, at }) { return offer !== null && performance.now() - at > LOST_OFFER_MS }

  /**
   * Whether this side's offer is used, and the peer's ignored. Both sides know
   * both offers, so they are compared: names would not do, as those are given
   * by the caller. An offer that was not given out yet always gives way.
   * One that has had no answer for long is used too if it can be sent again:
   * it may be lost, or only slow, and then the peer keeps to the same rule.
   */
  #keepsOwnOffer(theirs) {
    const own = this.#ownOffer
    if (!own?.offer || (this.#isLost(own) && this.#resendOfferCbs.length === 0)) return false
    // Marked as a renegotiation, but not with the rule: an older release, which gives way. Or the signalling left the mark
    // out: then the peer keeps its offer too, and sends it again and again.
    const comes = theirs.sdp === this.#ignoredOffer?.sdp ? this.#ignoredOffer.times + 1 : 1
    if (theirs.renegotiation === true && !(Number(theirs.glare) >= GLARE_VERSION) && comes < SENT_AGAIN) return true
    return own.offer.sdp < theirs.sdp
  }

  #ignoreOffer({ sdp, after }) {
    this.#log(`Ignored the offer of ${this.#remotePodId}: both sides made one at once`)
    const answeredUs = typeof after === 'string' && after === generationOf(this.#ownOffer.offer.sdp)
    this.#ignoredOffer = { sdp, after, answeredUs, times: sdp === this.#ignoredOffer?.sdp ? this.#ignoredOffer.times + 1 : 1 }
    if (!answeredUs) this.#pendingRemoteCandidates = this.#pendingRemoteCandidates.filter((candidate) => !isOfGeneration(candidate, sdp))
    this.#resendOwnOffer()
  }

  #sendAgain(own) {
    own.offer = { ...own.offer, sent: own.offer.sent + 1 }
    return own.offer
  }

  #giveOutAgain(own) {
    if (this.#resendOfferCbs.length === 0) return
    const offer = this.#sendAgain(own)
    for (const cb of this.#resendOfferCbs) {
      try { cb(offer) } catch (e) { silentCatch('webrtc', 'swallow', e) }
    }
  }

  #resendOwnOffer() {
    const own = this.#ownOffer
    if (own.resend) return
    own.resend = setTimeout(() => {
      own.resend = null
      this.#giveOutAgain(own)
    }, this.#isLost(own) ? 0 : RESEND_OFFER_MS)
    own.resend.unref?.()
  }

  /** To be asked before `#dropOwnOffer()`: the connection, if its stack has, or is just making, an offer that nobody was given. */
  #neverGivenOut() { return this.#ownOffer?.offer === null ? this.#pc : this.#halfMade }

  #dropOwnOffer() {
    clearTimeout(this.#ownOffer?.resend)
    this.#ownOffer?.stop()
    this.#ownOffer = null
    this.#halfMade = null
  }

  /**
   * On node-datachannel (0.33.7) `createOffer()` only waits for the offer that
   * `setLocalDescription()` makes. On the side that answered there was none
   * yet, so there it has to be made this way. Never in a browser: that would
   * be a second offer, without the ICE restart.
   */
  #makeOffer(pc) {
    const offer = pc.createOffer({ iceRestart: true })
    if (pc.localDescription?.type !== 'answer' || !isNodeDatachannel(pc)) return offer
    // Not implemented there (0.33.7). If it is one day, the offer has to be one for a restart.
    try { pc.restartIce() } catch (e) { silentCatch('webrtc', 'restart-ice', e) }
    return Promise.all([offer, pc.setLocalDescription({ type: 'offer' })]).then(([made]) => made)
  }

  /**
   * Query real-time connection health via `RTCPeerConnection.getStats()`.
   * Data channels don't expose a standard `packetsLost` counter the way
   * RTP media tracks do (there's no media here), so `packetLossRatio` is
   * an approximation derived from the nominated candidate pair's STUN
   * connectivity-check retransmission ratio — a reasonable proxy for
   * path quality, not an exact application-level loss count.
   *
   * @returns {Promise<{remotePodId: string, state: string, bytesSent: number,
   *   bytesReceived: number, messagesSent: number, messagesReceived: number,
   *   roundTripTime: number|null, packetLossRatio: number}>}
   * @throws {Error} If there's no underlying connection yet.
   */
  async getConnectionStats() {
    if (!this.#pc) throw new Error('Cannot get stats: no peer connection — call createOffer() first')
    const report = await this.#pc.getStats()
    let bytesSent = 0, bytesReceived = 0, messagesSent = 0, messagesReceived = 0
    let roundTripTime = null, requestsSent = 0, responsesReceived = 0
    for (const stat of report.values()) {
      if (stat.type === 'data-channel') {
        bytesSent += stat.bytesSent || 0
        bytesReceived += stat.bytesReceived || 0
        messagesSent += stat.messagesSent || 0
        messagesReceived += stat.messagesReceived || 0
      } else if (stat.type === 'candidate-pair' && stat.nominated) {
        if (typeof stat.currentRoundTripTime === 'number') roundTripTime = stat.currentRoundTripTime
        requestsSent += stat.requestsSent || 0
        responsesReceived += stat.responsesReceived || 0
      }
    }
    const packetLossRatio = requestsSent > 0 ? Math.max(0, 1 - responsesReceived / requestsSent) : 0
    return {
      remotePodId: this.#remotePodId,
      state: this.#state,
      bytesSent, bytesReceived, messagesSent, messagesReceived,
      roundTripTime,
      packetLossRatio,
    }
  }

  /**
   * Close the connection and clean up all resources.
   */
  close() { this.#close(true) }

  /** @param {boolean} local - False when the peer or the stack closed first: there is nobody to tell then. */
  #close(local) {
    const alreadyClosed = this.#state === 'closed'

    // Release the underlying objects unconditionally, even when the state is
    // already 'closed'. It used to return early on that check, which meant a
    // connection closed *by the remote peer* -- where the DataChannel's
    // onclose set the state before anyone released anything -- kept its
    // RTCPeerConnection forever. That is one leaked peer connection per
    // remote disconnect, and with a real WebRTC stack it also keeps the
    // process alive: a Node test that connected two real peers and let one
    // hang up would never exit. Verified against two real
    // RTCPeerConnections; see test/real-peer/webrtc.test.mjs.
    // Releasing the DataChannel fires its onclose, and onclose routes back
    // into close() -- that is how a remote hangup releases our peer
    // connection. Re-entering here before #setState('closed') has run means
    // the guard in onclose still sees a live state, so close() calls itself
    // until the stack runs out. The RangeError is then swallowed by the
    // release try/catch below, so the symptom is not a crash but a *missing*
    // 'closed' transition, appearing only on whichever runs exhaust the stack
    // inside #setState's callback loop. Measured at 2227 frames deep.
    //
    // Browsers dispatch onclose asynchronously, which is why this hides in a
    // real browser and surfaces against a synchronous mock or binding.
    if (this.#closing) return
    this.#closing = true
    clearTimeout(this.#bindingTimer)
    this.#bindingTimer = null
    this.#dropOwnOffer()
    this.#endTrial()
    this.#letGo()
    try {
      // The connection may stay for a moment, see closePeerConnection(). Nothing that happens on it counts any more.
      for (const dc of [this.#dataChannel, this.#bulkChannel, ...this.#extraChannels.values()]) {
        if (dc) { dc.onopen = null; dc.onmessage = null; dc.onclose = null; dc.onerror = null }
      }
      if (this.#dataChannel) {
        try { this.#dataChannel.close() } catch (e) { silentCatch('webrtc', 'this', e) }
        this.#dataChannel = null
      }
      if (this.#bulkChannel) {
        try { this.#bulkChannel.close() } catch (e) { silentCatch('webrtc', 'this', e) }
        this.#bulkChannel = null
      }
      for (const [name, dc] of [...this.#extraChannels]) {
        this.#extraChannels.delete(name)
        try { dc.close() } catch (e) { silentCatch('webrtc', 'close-extra', e) }
      }
      if (this.#pc) {
        const pc = this.#pc
        pc.onicecandidate = null; pc.ondatachannel = null; pc.onconnectionstatechange = null
        if (local && this.#isAgreed) closePeerConnection(pc)
        else try { pc.close() } catch (e) { silentCatch('webrtc', 'this', e) }
        this.#pc = null
        for (const stop of this.#steps) stop()
      }
    } finally {
      this.#closing = false
    }

    // The state transition and the close callbacks fire exactly once, so a
    // second close() -- or a close() following a remote hangup -- is silent.
    if (alreadyClosed) return
    this.#setState('closed')
    this.#fireClose()
    this.#log(`Connection closed with ${this.#remotePodId}`)
  }

  // -- Internal helpers -----------------------------------------------------

  /** The send queue in front of a data channel (only used with the `sendBuffer` option). */
  #sendQueueFor(dc) {
    let queue = this.#sendQueues.get(dc)
    if (!queue) {
      queue = new DataChannelSendQueue(dc, this.#sendBuffer, { onError: (err) => this.#fireError(err) })
      this.#sendQueues.set(dc, queue)
    }
    return queue
  }

  #ensureNotClosed() {
    if (this.#state === 'closed') {
      throw new Error('Connection is closed')
    }
  }

  /** After an await: is `pc` still the connection in use? A newer offer, or `close()`, may have replaced it. */
  #ensureCurrent(pc) {
    if (this.#pc === pc) return
    this.#ensureNotClosed()
    throw Object.assign(new Error('Superseded: another offer replaced this connection'), { superseded: true })
  }

  /** @type {Set<() => void>} What waits in `#step()`. */
  #steps = new Set()

  /**
   * Wait for one step on `pc`, and throw as `#ensureCurrent()` does if it is
   * not the connection in use any more. A browser never settles what still
   * runs on a connection that was closed, so this does not wait for that.
   * @template T
   * @param {RTCPeerConnection} pc
   * @param {() => Promise<T>} doStep
   * @returns {Promise<T>}
   */
  async #step(pc, doStep) {
    this.#ensureCurrent(pc)
    let stop
    try {
      return await new Promise((resolve, reject) => {
        this.#steps.add(stop = resolve)
        Promise.resolve(doStep()).then(resolve, reject)
      })
    } finally {
      this.#steps.delete(stop)
      this.#ensureCurrent(pc)
    }
  }

  /** The description of the peer that this connection was set up with, or null while there is none (or no identity). */
  #peerSdp() { return this.#role === 'offerer' ? this.#answerSdp : this.#offerSdp }

  /** With an identity, a renegotiation keeps the peer's certificate (see `handleOffer`); throws when it does not. */
  #ensureSameCertificate(kind, sdp) {
    if (!this.#identity) return
    if (extractDtlsFingerprints(sdp).join() === extractDtlsFingerprints(this.#peerSdp()).join()) return
    this.#descriptionFailure = 'other-certificate'
    this.#log(`Refused ${kind} from ${this.#remotePodId}: other-certificate`)
    throw new Error(`${kind} from ${this.#remotePodId} refused: other-certificate`)
  }

  /**
   * Is this offer a re-offer on the connection we already have?
   *
   * The explicit flag is authoritative in both directions, so a sender can
   * also assert `renegotiation: false`. Absent the flag, fall back to the
   * SDP session id: RFC 3264 requires a re-offer to reuse the `o=` session id
   * of the session it updates, so an offer matching the description already
   * applied is a re-offer and one that differs is a new session. That
   * fallback is what makes a peer running an older build -- one that cannot
   * set the flag -- renegotiable rather than fatal.
   */
  #isRenegotiation(offer) {
    if (offer.renegotiation === true) return true
    if (offer.renegotiation === false) return false
    if (!this.#pc) return false
    const applied = this.#pc.remoteDescription?.sdp
    if (!applied) return false
    const incoming = sdpSessionId(offer.sdp)
    return incoming !== null && incoming === sdpSessionId(applied)
  }

  /**
   * A connection is healthy when our DataChannel is open *and* the peer
   * connection itself agrees. The second half matters: a peer connection can
   * report `failed` while the DataChannel has not yet noticed, and treating
   * that as healthy would refuse the very repair it needs. Stacks that do not
   * expose `connectionState` fall back to the DataChannel alone.
   */
  #isHealthy() {
    if (!this.isOpen) return false
    const pcState = this.#pc?.connectionState
    return pcState === undefined || pcState === 'connected'
  }

  /**
   * Drop the underlying RTCPeerConnection and DataChannel without announcing
   * a close. Handlers are detached first: closing a DataChannel fires its
   * `onclose`, which would otherwise report this connection as closed to
   * every listener -- including WebRTCMeshManager, which would delete it --
   * even though we are only swapping the transport underneath.
   */
  #releasePeerConnection() {
    this.#dropOwnOffer()
    this.#forgetPeerOffers()
    const dc = this.#dataChannel
    const bulkDc = this.#bulkChannel
    const pc = this.#pc
    const extras = [...this.#extraChannels.values()]
    this.#extraChannels.clear()
    for (const x of extras) {
      x.onopen = null; x.onmessage = null; x.onclose = null; x.onerror = null
      try { x.close() } catch (e) { silentCatch('webrtc', 'release-extra', e) }
    }
    this.#dataChannel = null
    this.#bulkChannel = null
    this.#pc = null
    for (const stop of this.#steps) stop()
    if (dc) {
      dc.onopen = null; dc.onmessage = null; dc.onclose = null; dc.onerror = null
      try { dc.close() } catch (e) { silentCatch('webrtc', 'release-dc', e) }
    }
    if (bulkDc) {
      bulkDc.onopen = null; bulkDc.onmessage = null; bulkDc.onclose = null; bulkDc.onerror = null
      try { bulkDc.close() } catch (e) { silentCatch('webrtc', 'release-bulk-dc', e) }
    }
    if (pc) {
      pc.onicecandidate = null; pc.ondatachannel = null; pc.onconnectionstatechange = null
      try { pc.close() } catch (e) { silentCatch('webrtc', 'release-pc', e) }
    }
  }

  /**
   * Make room for a new connection and keep the one before it: the peer may still send on it, or be opening it, until it has our offer.
   * It mostly ends when the peer answers. If both sides offer at once neither of them closes it, so it goes when the new one is open.
   * One is kept: the one that is open, or else the last attempt. One that has opened, and on which the peer has not proven its
   * identity yet, is kept beside it, see `#tryCurrent()`.
   */
  #leavePeerConnection() {
    const pc = this.#pc
    if (!pc) return
    if (this.#tryCurrent()) {
      if (!this.#left?.open) this.#letGo()
      this.#dataChannel = this.#bulkChannel = this.#pc = null
      this.#extraChannels.clear()
      for (const stop of this.#steps) stop()
      this.#stopReceiving()
      return
    }
    const left = { pc, open: this.#opened === pc, usable: this.isOpen, proven: this.isOpen && (!this.#identity || this.#bound), quiet: null, channels: [this.#dataChannel, this.#bulkChannel, ...this.#extraChannels.values()].filter(Boolean), restore: this.#keepState() }
    this.#dataChannel = null
    this.#bulkChannel = null
    this.#extraChannels.clear()
    this.#pc = null
    for (const stop of this.#steps) stop()
    this.#stopReceiving()
    if (this.#left?.open) { this.#end(left); return }
    this.#letGo()
    this.#watchLeft(left)
  }

  #watchLeft(left) {
    const { pc } = left
    this.#left = left
    pc.onconnectionstatechange = () => {
      clearTimeout(left.quiet)
      left.quiet = null
      if (pc.connectionState === 'closed' || pc.connectionState === 'failed') {
        this.#letGo(pc)
        this.#weigh()
      } else if (pc.connectionState === 'disconnected') {
        left.quiet = setTimeout(() => { left.quiet = null; if (this.#left === left) this.#weigh() }, timerMs(this.#disconnectedGraceMs))
        left.quiet.unref?.()
      }
    }
    if (pc.connectionState === 'disconnected') pc.onconnectionstatechange()
  }

  /** What this side knows about the connection in use. @returns {(to?: WebRTCPeerConnection) => void} Puts it back, or into another instance. */
  #keepState() {
    const [dataChannel, bulkChannel, extras, opened] = [this.#dataChannel, this.#bulkChannel, [...this.#extraChannels], this.#opened]
    const [role, offerSdp, answerSdp, bound, certificateCheck] = [this.#role, this.#offerSdp, this.#answerSdp, this.#bound, this.#certificateCheck]
    const [sentOfferSdp, descriptionVerified] = [this.#sentOfferSdp, this.#descriptionVerified] // `descriptionFailure` stays: why an answer was refused
    const [answeredOffer, ignoredOffer, peerGeneration, peerRestarts] = [this.#answeredOffer, this.#ignoredOffer, this.#peerGeneration, this.#peerRestarts]
    const [pastGenerations, ownGenerations, ownPastGenerations] = [new Map(this.#pastGenerations), this.#ownGenerations, new Set(this.#ownPastGenerations)]
    // An ICE restart that was under way: its offer can go out again, and has to, as no other can be made before it has its answer.
    const own = this.#ownOffer?.offer ? { ...this.#ownOffer, at: -Infinity, resend: null, stop: () => {} } : null
    const halfMade = this.#neverGivenOut()
    const isOpen = (dc) => dc?.readyState === 'open'
    return (to = this) => {
      to.#dataChannel = dataChannel
      to.#bulkChannel = isOpen(bulkChannel) ? bulkChannel : null
      to.#extraChannels = new Map(extras.filter(([, dc]) => isOpen(dc)))
      to.#opened = opened
      to.#role = role
      to.#offerSdp = offerSdp
      to.#answerSdp = answerSdp
      to.#bound = bound
      to.#proofSeen = bound
      to.#bindingStarted = bound
      to.#certificateCheck = certificateCheck
      to.#sentOfferSdp = sentOfferSdp
      to.#descriptionVerified = descriptionVerified
      to.#answeredOffer = answeredOffer
      to.#ignoredOffer = ignoredOffer
      to.#peerGeneration = peerGeneration
      to.#peerRestarts = peerRestarts
      to.#pastGenerations = pastGenerations
      to.#ownGenerations = ownGenerations
      to.#ownPastGenerations = ownPastGenerations
      to.#ownOffer = own
      to.#halfMade = halfMade
    }
  }

  /** Close the connection that was left, if there is one (and it is `pc`). */
  #letGo(pc = this.#left?.pc) {
    const left = this.#left
    if (!left || left.pc !== pc) return
    this.#left = null
    clearTimeout(left.quiet)
    this.#end(left)
  }

  /** The new connection is in use: the one that was left goes, or only receives for a moment, see `#receiving`. */
  #retireLeft(proven = this.#bound) {
    const left = this.#left
    if (!left?.open || !left.proven || !this.#identity || !proven) { this.#letGo(); return }
    this.#left = null
    clearTimeout(left.quiet)
    this.#stopReceiving()
    const { pc, channels } = left
    const timer = setTimeout(() => this.#stopReceiving(), RECEIVE_ON_LEFT_MS)
    timer.unref?.()
    this.#receiving = { pc, channels, open: new Set(channels.filter((dc) => dc.readyState === 'open')), timer }
    pc.onicecandidate = null; pc.ondatachannel = null
    pc.onconnectionstatechange = () => { if (['closed', 'failed'].includes(pc.connectionState)) this.#stopReceiving() }
  }

  /** @param {boolean} [closedByPeer] - It waits for nothing, so the connection goes at once. */
  #stopReceiving(closedByPeer = false) {
    const old = this.#receiving
    if (!old) return
    this.#receiving = null
    clearTimeout(old.timer)
    this.#end(old)
    if (closedByPeer) this.#endLast()
  }

  /** Nothing that comes on it is delivered from here on, so nothing of it can come after what the new connection brings. */
  #end({ pc, channels }, afterMs = 0) {
    pc.onicecandidate = null; pc.ondatachannel = null; pc.onconnectionstatechange = null
    for (const dc of channels) {
      dc.onopen = null; dc.onmessage = null; dc.onclose = null; dc.onerror = null
    }
    const close = () => {
      for (const dc of channels) { try { dc.close() } catch (e) { silentCatch('webrtc', 'left-channel', e) } }
      return closePeerConnection(pc)
    }
    this.#endLast()
    const inUse = pc.connectionState === 'connected' && channels.some((dc) => dc.readyState === 'open')
    if (afterMs === 0 || !inUse) { this.#endLast = close(); return }
    let end = null
    const timer = setTimeout(() => { end = close() }, afterMs)
    this.#endLast = () => {
      clearTimeout(timer)
      end ??= close()
      end()
    }
  }

  /**
   * Apply the candidates held while their remote description was not there,
   * and go on holding those of another one. All at once and in order: one that
   * arrives now must not come between them.
   *
   * Failures are logged and dropped exactly as on the live path -- ICE tries
   * many candidates and keeps the ones that work.
   */
  async #flushPendingCandidates() {
    if (this.#pendingRemoteCandidates.length === 0) return
    const pc = this.#pc
    const sdp = pc?.remoteDescription?.sdp ?? ''
    const isOther = (candidate) => isOfOtherGeneration(candidate, sdp)
    const held = this.#pendingRemoteCandidates.filter((candidate) => !isOther(candidate))
    this.#pendingRemoteCandidates = this.#pendingRemoteCandidates.filter(isOther)
    if (held.length === 0) return
    this.#log(`Applying ${held.length} ICE candidate(s) held for ${this.#remotePodId}`)
    await Promise.all(held.map(async (candidate) => {
      try {
        await this.#step(pc, () => pc.addIceCandidate(candidate))
      } catch (err) {
        this.#log(`Ignored held ICE candidate from ${this.#remotePodId}: ${err?.message || err}`)
      }
    }))
  }

  #setState(next, keepTrial = false) {
    if (this.#state === next) return
    if (next === 'closed') {
      this.#clearDisconnectedGrace()
      this.#stopReceiving()
    }
    this.#state = next
    if (next === 'connected') {
      if (!keepTrial) this.#endTrial() // an own attempt has connected before it
      this.#retireLeft()
    }
    for (const cb of this.#stateChangeCbs) {
      try { cb(next) } catch (e) { silentCatch('webrtc', 'swallow', e) }
    }
  }

  /**
   * Set the description of a renegotiation. If it is one of an ICE restart, the candidates from before do not count from here on:
   * the event for the new gathering may come after this (#766).
   */
  async #setLocal(pc, description) {
    const [before, generation] = [gatherings.get(pc), generationOf(pc.localDescription?.sdp)]
    await this.#step(pc, () => pc.setLocalDescription(description))
    // `node-datachannel` keeps its generation, and gathers nothing new.
    if (before.complete && gatherings.get(pc) === before && generationOf(pc.localDescription?.sdp) !== generation) before.renew()
  }

  #setupIceHandling() {
    const pc = this.#pc
    let gathered
    const start = () => {
      const next = gathered = { candidates: [], complete: false, done: null, finish: null, renew: start }
      next.done = new Promise((resolve) => { next.finish = () => { next.complete = true; resolve() } })
      gatherings.set(pc, next)
    }
    start()
    // `node-datachannel` gathers on another thread: its state can say `complete` before the events for the candidates have come. The
    // local description has them all by then.
    const finishIfAll = () => {
      if (pc.iceGatheringState !== 'complete') return
      const known = pc.localDescription?.sdp?.match(/^a=candidate:/gm)?.length ?? 0
      if (gathered.candidates.length >= known) gathered.finish()
    }
    pc.onicegatheringstatechange = () => {
      if (pc.iceGatheringState === 'gathering' && gathered.complete) start() // an ICE restart
      finishIfAll()
    }
    pc.onicecandidate = (event) => {
      if (!event.candidate) gathered.finish()
      else if (event.candidate.candidate) { // an empty one only ends a generation
        if (gathered.complete) start()
        gathered.candidates.push(plainCandidate(event.candidate))
        finishIfAll()
      }
      if (event.candidate) {
        for (const cb of this.#iceCandidateCbs) {
          try { cb(event.candidate) } catch (e) { silentCatch('webrtc', 'swallow', e) }
        }
      }
    }
  }

  /**
   * `failed` and `disconnected` are not the same event and must not be
   * reported the same way.
   *
   * `failed` is terminal: ICE has exhausted its candidate pairs. Report it at
   * once.
   *
   * `disconnected` means connectivity checks are currently failing. It is
   * transient by design and very often recovers on its own within a couple of
   * seconds -- a Wi-Fi roam, a dropped consent check. This used to be
   * reported as an error immediately, and WebRTCMeshManager wires `onError`
   * straight to its reconnect backoff, so an ordinary network blip triggered
   * a renegotiation on a connection that was in the middle of healing. It is
   * now reported only if it is *still* disconnected after
   * `disconnectedGraceMs`; any other state in the meantime cancels it.
   */
  #setupConnectionStateHandling() {
    this.#pc.onconnectionstatechange = () => {
      const pcState = this.#pc?.connectionState
      if (pcState === 'failed') {
        this.#clearDisconnectedGrace()
        /*
         * `failed` is terminal, and it is the ONLY terminal signal a browser
         * gives for a handshake that dies remotely.
         *
         * Measured against native WebRTC (two RTCPeerConnections, corrupted
         * DTLS fingerprint in the answer):
         *
         *     t=51ms  connectionState = failed
         *     ...20s later, connectionState = failed
         *
         * `closed` never arrives, and the spec agrees: connectionState
         * `closed` means the local object was closed, i.e. someone called
         * close(). So the `closed` branch below cannot fire in a browser for
         * this case -- libdatachannel merely happens to send `closed` as
         * well most of the time, which is why the Node tests mostly pass and
         * flake at ~9%.
         *
         * The state therefore has to move here. It does NOT close: closing
         * on `failed` was tried and broke auto-reconnect, and ICE restart can
         * still recover this connection (the DataChannel reopening sets
         * 'connected' again). What changes is that `state` stops claiming
         * 'connecting' and `isOpen` is false, so a caller polling either one
         * learns the truth instead of waiting forever.
         *
         * State before the error, deliberately: WebRTCMeshManager reconnects
         * from onError, and a handler that inspects state must not see
         * 'connecting' on a connection that has terminally failed.
         */
        if (this.#state !== 'closed') this.#setState('failed')
        if (this.#iceServers.length === 0 && !_noIceServersNoted) {
          _noIceServersNoted = true
          if (this.#onLog) this.#onLog(NO_ICE_SERVERS_NOTE)
          else console.warn(`[browsermesh-transport] ${NO_ICE_SERVERS_NOTE}`)
        }
        this.#weigh()
        if (this.#state !== 'failed') return // another connection is in use now
        this.#fireError(new Error('PeerConnection state: failed'))
        return
      }
      if (pcState === 'disconnected') {
        this.#startDisconnectedGrace()
        return
      }
      /*
       * `closed` arriving here means the STACK closed the connection, not us:
       * our own close() nulls `#pc` first, so this handler cannot see it.
       *
       * It was falling through to the line below and doing nothing, which
       * left a dead connection looking alive. Measured by corrupting one hex
       * pair of the DTLS fingerprint in the answer -- an answer that cannot
       * verify, which is what a corrupted or hostile one looks like:
       *
       *     t=   0ms  pc0[ice=checking conn=connecting]
       *     t=  52ms  pc0[ice=closed   conn=closed]      <- stack gave up
       *     t=12013ms  state=connecting  error=none      <- we never said so
       *
       * Twelve seconds after both peer connections had closed themselves,
       * `state` was still `connecting`, no error had fired, and no close
       * callback had run. A caller waiting on `isOpen` waits forever, and
       * WebRTCMeshManager -- which reconnects on `onError` -- never hears
       * anything to reconnect from.
       *
       * The DataChannel's own close path cannot cover this: the channel never
       * opened, so `dc.onclose` never fires.
       *
       * Reported as an error and then closed, which is the order `dc.onerror`
       * already uses, so a caller listening only for errors still learns the
       * cause before the terminal close.
       */
      if (pcState === 'closed' && this.#state !== 'closed') {
        this.#clearDisconnectedGrace()
        if (this.#goOnWithTrial()) return
        this.#fireError(new Error('PeerConnection closed before the DataChannel opened'))
        this.#close(false)
        return
      }
      this.#clearDisconnectedGrace()
    }
  }

  #startDisconnectedGrace() {
    if (this.#disconnectedTimer) return
    this.#log(
      `PeerConnection with ${this.#remotePodId} is disconnected; ` +
      `allowing ${this.#disconnectedGraceMs}ms to recover`,
    )
    this.#disconnectedTimer = setTimeout(() => {
      this.#disconnectedTimer = null
      if (this.#state === 'closed') return
      const pc = this.#pc
      if (pc?.connectionState !== 'disconnected') return  // recovered
      this.#log(`PeerConnection with ${this.#remotePodId} stayed disconnected`)
      this.#weigh()
      if (this.#pc !== pc) return // another connection is in use now
      this.#fireError(new Error('PeerConnection state: disconnected'))
    }, timerMs(this.#disconnectedGraceMs))
    // A pending grace period must never be the reason a Node process stays
    // alive; browsers have no unref() and do not need one.
    if (typeof this.#disconnectedTimer?.unref === 'function') this.#disconnectedTimer.unref()
  }

  #clearDisconnectedGrace() {
    if (!this.#disconnectedTimer) return
    clearTimeout(this.#disconnectedTimer)
    this.#disconnectedTimer = null
  }

  /**
   * Wire up one DataChannel's events. `kind` distinguishes the control
   * channel, whose lifecycle drives this connection's `state`, from the
   * bulk channel, which is treated as auxiliary: losing it (close/error)
   * degrades this connection to control-channel-only via `send()`'s
   * fallback rather than tearing down a connection that is otherwise fine.
   * That degrade is exactly the state a peer running an older,
   * single-channel build looks like to begin with, so the bulk channel
   * failing after connecting is handled by the same path that already
   * handles it never existing.
   *
   * Message delivery is deliberately identical for both kinds: every
   * `onMessage()` callback fires for a message from EITHER channel,
   * regardless of which one is "the" channel for `state`/`isOpen` purposes.
   * This is also what makes an old, single-channel peer talking to this one
   * (as the answerer) work with no extra wiring: `ondatachannel` fires once
   * per channel this side creates, an older `handleOffer`-shaped answerer
   * attaches its own per-channel listeners to each one exactly the way this
   * method does, and only ever overwrites which channel it treats as "the"
   * one to *send* on -- so it still receives from both.
   */
  #setupDataChannel(dc, kind, name = kind, pc = this.#pc) {
    dc.onopen = () => {
      if (this.#pc !== pc) {
        // An attempt that was left opens after all. The peer is on it, and counts itself as closed for good if it is closed here,
        // so it stays until the newer one is open, as any open one does; and that one is not up yet.
        if (kind === 'control' && this.#left?.pc === pc) this.#left.open = true
        return
      }
      if (kind === 'control') {
        this.#opened = pc
        // With identity binding required the connection is not usable until
        // the peer's proof has verified (see #onBindingFrame).
        if (this.#identity && this.#bindingRequired) this.#maybeStartBinding()
        else {
          this.#setState('connected')
          this.#maybeStartBinding()
        }
        this.#trialOf?.#weigh()
      }
      this.#log(`DataChannel (${kind}) open with ${this.#remotePodId}`)
    }
    dc.onmessage = (event) => {
      // With an identity, a frame counts for the connection it came on: one that was left counts if it was proven.
      const left = this.#pc !== pc
      if (left && this.#identity && !(this.#left?.pc === pc && this.#left.proven) && this.#receiving?.pc !== pc) return
      const rawLen = event.data?.length || 0
      this.#stats.bytesReceived += rawLen
      this.#stats.messagesIn += 1
      let parsed = event.data
      try { parsed = JSON.parse(event.data) } catch { /* keep as string */ }
      if (this.#identity) {
        if (kind === 'control' && parsed && typeof parsed === 'object' && parsed.type === BINDING_FRAME_TYPE) {
          if (left) return
          this.#proofSeen = true
          this.#onBindingFrame(parsed)
          return
        }
        if (!left && this.#bindingRequired && !this.#bound) {
          // Nothing but the proof is accepted before the peer is verified. A peer that has sent its proof and speaks at once
          // (it verified ours first, so it is up before this side has finished checking its own) is not dropped: what it sends
          // while the proof is being checked is held, and delivered once it verified (or discarded if it does not).
          if (this.#proofSeen && this.#heldUntilBound.length < MAX_HELD_UNBOUND) this.#heldUntilBound.push([parsed, name])
          else this.#droppedUnbound++
          return
        }
      }
      this.#fireMessage(parsed, name, rawLen)
    }
    dc.onclose = () => {
      if (this.#receiving?.pc === pc) {
        this.#receiving.open.delete(dc)
        if (this.#receiving.open.size === 0) this.#stopReceiving(true)
        return
      }
      if (this.#left?.pc === pc) {
        if (kind === 'control') {
          this.#letGo(pc)
          this.#weigh()
        }
        return
      }
      if (kind === 'extra') {
        if (this.#extraChannels.get(name) === dc) this.#extraChannels.delete(name)
        this.#log(`Channel ${name} closed with ${this.#remotePodId}`)
        return
      }
      if (kind === 'bulk') {
        // Auxiliary: drop the reference so send({channel:'bulk'}) falls back
        // to control, but don't tear down a connection that may otherwise be
        // healthy.
        if (this.#bulkChannel === dc) this.#bulkChannel = null
        this.#log(`Bulk DataChannel closed with ${this.#remotePodId}; falling back to control channel`)
        return
      }
      // The remote hung up the control channel. Go through close() rather
      // than just flipping the state, so our own RTCPeerConnection (and any
      // still-open bulk channel) is released too.
      if (this.#dataChannel === dc && this.#state !== 'closed' && !this.#goOnWithTrial()) this.#close(false) // not that of a connection before this one
    }
    dc.onerror = (event) => {
      if (this.#left?.pc === pc || this.#receiving?.pc === pc) return // the peer has closed it: that says nothing about the connection there is now
      if (kind === 'control' && this.#dataChannel === dc && this.#goOnWithTrial()) return
      this.#fireError(event?.error || new Error(`DataChannel (${kind}) error`))
      if (kind === 'extra') {
        if (this.#extraChannels.get(name) === dc) this.#extraChannels.delete(name)
        return
      }
      if (kind === 'bulk') {
        // Same reasoning as onclose above: an error on the auxiliary channel
        // alone should not take down a working control channel.
        if (this.#bulkChannel === dc) this.#bulkChannel = null
        return
      }
      if (this.#state !== 'closed') {
        this.#setState('closed')
        this.#fireClose()
      }
    }
  }

  // -- Identity binding -----------------------------------------------------

  /** The `auth` field for a description this side produced; nothing without an identity. */
  async #signOutgoing(kind, sdp, offerSdp) {
    if (!this.#identity) return {}
    // A description that names no DTLS fingerprint cannot be signed (a mock, or a stack that omits it); it goes out
    // unsigned and the proof on the connection refuses it later (`no-fingerprint`), exactly as before.
    if (!extractDtlsFingerprints(sdp).length) return {}
    if (this.#remotePodId === null) return {} // an open offer: the signature would have to name the peer
    const auth = await signDescription(this.#identity, { kind, peerPodId: this.#remotePodId, sdp, offerSdp })
    return { auth }
  }

  /** Verify a description received BEFORE it is applied; throws when it must be refused. @returns {Promise<boolean>} whether it is signed */
  async #checkIncoming(kind, desc, offerSdp) {
    if (!this.#identity) return false
    const verdict = await verifyDescription(desc.auth, {
      kind, expectedPodId: this.#remotePodId, localPodId: this.#localPodId, sdp: desc.sdp, offerSdp,
    })
    if (verdict.ok) {
      this.#descriptionVerified = true
      this.#descriptionFailure = null
      this.#peerSigns = true
      return true
    }
    this.#descriptionVerified = false
    // An older peer. One whose signed description has verified here signs all of them.
    if (verdict.reason === 'unsigned' && !this.#requireSignedDescription && !this.#peerSigns) return false
    this.#descriptionFailure = verdict.reason
    this.#log(`Refused ${kind} from ${this.#remotePodId}: ${verdict.reason}`)
    throw new Error(`${kind} from ${this.#remotePodId} refused: ${verdict.reason}`)
  }

  /** @param {'offerer'|'answerer'} role @param {string|null} offerSdp @param {string|null} answerSdp */
  #resetBinding(role, offerSdp, answerSdp) {
    if (!this.#identity) return
    this.#bindingRound++
    clearTimeout(this.#bindingTimer)
    this.#bindingTimer = null
    this.#role = role
    this.#offerSdp = offerSdp
    this.#answerSdp = answerSdp
    this.#bound = false
    this.#proofSeen = false
    this.#heldUntilBound = []
    this.#bindingFailure = null
    this.#bindingStarted = false
    this.#pendingProof = null
    this.#proofFrame = null
    this.#certificateCheck = null
    this.#certificateDone = null
  }

  /**
   * Compare the certificate the connection really uses with the fingerprint(s) the peer's own
   * description named. Runs once the control channel is open (DTLS is up by then).
   */
  async #verifyCertificateInUse(params) {
    const round = this.#bindingRound
    const peerFingerprints = this.#role === 'offerer' ? params.answerFingerprints : params.offerFingerprints
    const algorithms = peerFingerprints.map((f) => f.split(' ')[0])
    const seen = await remoteCertificateFingerprints(this.#pc, algorithms)
    if (this.#state === 'closed' || round !== this.#bindingRound) return
    if (!seen) {
      this.#certificateCheck = 'unavailable'
      this.#log(`Certificate in use with ${this.#remotePodId} is not exposed by this browser; not compared`)
      if (this.#requireCertificateCheck) this.#failBinding('certificate-unavailable')
      return
    }
    if (!certificateMatches(peerFingerprints, seen)) {
      this.#certificateCheck = 'mismatch'
      this.#failBinding('certificate-mismatch')
      return
    }
    this.#certificateCheck = 'matched'
  }

  #bindingStarted = false
  #pendingProof = null
  /** The proof of the peer that came last, for the case that its check has to begin again, see `#tryCurrent()`. */
  #proofFrame = null
  // Raised whenever the connection is another one. Every check of the binding compares it after it has waited: what it
  // found out is about the connection it began on.
  #bindingRound = 0

  /** The transcript inputs, or null until both descriptions are known. */
  #bindingParams() {
    if (!this.#offerSdp || !this.#answerSdp) return null
    const offerer = this.#role === 'offerer'
    return {
      offererPodId: offerer ? this.#localPodId : this.#remotePodId,
      answererPodId: offerer ? this.#remotePodId : this.#localPodId,
      offerFingerprints: extractDtlsFingerprints(this.#offerSdp),
      answerFingerprints: extractDtlsFingerprints(this.#answerSdp),
    }
  }

  /** Send our proof once both descriptions are known and the control channel is open. */
  #maybeStartBinding() {
    if (!this.#identity || this.#bindingStarted || this.#state === 'closed') return
    const params = this.#bindingParams()
    if (!params || this.#dataChannel?.readyState !== 'open') return
    this.#bindingStarted = true
    const round = this.#bindingRound
    if (!params.offerFingerprints.length || !params.answerFingerprints.length) {
      this.#failBinding('no-fingerprint')
      return
    }
    if (this.#bindingRequired) {
      this.#bindingTimer = setTimeout(() => {
        if (!this.#bound) this.#failBinding('timeout')
      }, timerMs(this.#bindingTimeoutMs))
      if (typeof this.#bindingTimer?.unref === 'function') this.#bindingTimer.unref()
    }
    const dc = this.#dataChannel
    if (this.#checkCertificate) {
      this.#certificateDone = this.#verifyCertificateInUse(params)
        .catch((err) => silentCatch('webrtc', 'swallow', err))
        .then(() => this.#passOn?.())
    }
    createBindingProof(this.#identity, { ...params, signer: this.#role })
      .then((proof) => {
        if (round === this.#bindingRound && this.#state !== 'closed' && dc.readyState === 'open') dc.send(JSON.stringify(proof))
      })
      .catch((err) => { if (round === this.#bindingRound) this.#failBinding(`could not sign: ${err?.message || err}`) })
    if (this.#pendingProof) {
      const held = this.#pendingProof
      this.#pendingProof = null
      this.#onBindingFrame(held)
    }
  }

  async #onBindingFrame(frame) {
    if (this.#bound || this.#state === 'closed') return
    this.#proofFrame = frame
    const params = this.#bindingParams()
    if (!params) {
      this.#pendingProof = frame // the descriptions are not both applied yet
      return
    }
    const round = this.#bindingRound
    const verdict = await verifyBindingProof(frame, {
      ...params,
      expectedPodId: this.#remotePodId,
      peerRole: this.#role === 'offerer' ? 'answerer' : 'offerer',
    })
    if (round !== this.#bindingRound || this.#state === 'closed' || this.#bound) return
    if (!verdict.ok) {
      this.#failBinding(verdict.reason)
      return
    }
    // The proof covers the descriptions; the certificate in use must be the one they name.
    if (this.#certificateDone) await this.#certificateDone
    if (round !== this.#bindingRound || this.#state === 'closed' || this.#bound) return
    this.#bound = true
    // Whoever replaces this connection has to prove the key too, also with `requirePeerBinding: false`: that is for peers
    // that cannot, and this one can.
    this.#bindingRequired = true
    clearTimeout(this.#bindingTimer)
    this.#bindingTimer = null
    this.#log(`Verified identity of ${this.#remotePodId}`)
    if (this.#state === 'connecting') this.#setState('connected')
    const held = this.#heldUntilBound
    this.#heldUntilBound = []
    for (const [message, name] of held) this.#fireMessage(message, name)
    this.#trialOf?.#weigh()
  }

  /** A connection that fails the proof is closed and reported. */
  #failBinding(reason) {
    if (this.#state === 'closed') return
    this.#heldUntilBound = []
    // An own attempt that was answered by somebody else. The connection before it is not touched by that.
    if (this.#lastMade === this.#pc && this.#restoreLeft()) {
      this.#log(`Identity binding of a new connection with ${this.#remotePodId} failed: ${reason}; the connection from before is in use again`)
      this.#weigh()
      return
    }
    this.#bindingFailure = reason
    clearTimeout(this.#bindingTimer)
    this.#bindingTimer = null
    this.#log(`Identity binding with ${this.#remotePodId} failed: ${reason}`)
    this.#fireError(new Error(`identity binding failed: ${reason}`))
    this.close()
  }

  #fireMessage(message, name, size = 0) {
    if (this.#held) {
      const { messages } = this.#held
      this.#held.bytes += size
      if (messages.length >= MAX_HELD_TRIAL || this.#held.bytes > MAX_HELD_TRIAL_BYTES) {
        this.#fireError(new Error('Too much came on a connection that is not in use yet'))
        this.close()
        return
      }
      messages.push([message, name])
      return
    }
    for (const cb of this.#messageCbs) {
      try { cb(message, name) } catch (e) { silentCatch('webrtc', 'swallow', e) }
    }
  }

  #fireClose() {
    for (const cb of this.#closeCbs) {
      try { cb() } catch (e) { silentCatch('webrtc', 'swallow', e) }
    }
  }

  #fireError(err) {
    for (const cb of this.#errorCbs) {
      try { cb(err) } catch (e) { silentCatch('webrtc', 'swallow', e) }
    }
  }

  #log(msg) {
    if (this.#onLog) this.#onLog(msg)
  }
}

// ---------------------------------------------------------------------------
// WebRTCMeshManager
// ---------------------------------------------------------------------------

/**
 * Connection identifier used when a caller doesn't ask for a specific one.
 * `connectToPeer(remotePodId)` (no `connectionId`) always resolves to this
 * slot, so every pre-existing single-connection-per-peer call site keeps
 * behaving exactly as before -- multiple independent connections to the
 * same peer are strictly additive, opt-in via an explicit `connectionId`.
 */
export const DEFAULT_CONNECTION_ID = 'default'

/**
 * Manages multiple WebRTC peer connections indexed by remotePodId, and (see
 * issue #116) optionally by a caller-chosen `connectionId` within a peer --
 * e.g. one connection per traffic class, each paying its own ICE/STUN/DTLS
 * negotiation cost independently. `connectionId` defaults to
 * `DEFAULT_CONNECTION_ID`, so callers who never pass one see the original
 * one-connection-per-peer behavior unchanged.
 * Thin orchestration layer — signaling is left to the caller.
 */
export class WebRTCMeshManager {
  #localPodId
  #iceServers
  #iceTransportPolicy
  #connections = new Map()   // remotePodId -> Map<connectionId, WebRTCPeerConnection>
  #onLog
  #messageCbs = []
  #reconnectOfferCbs = []
  #reconnectAttempts = new Map()  // "remotePodId connectionId" -> count
  #reconnectTimers = new Map()    // "remotePodId connectionId" -> timer handle
  #maxReconnectAttempts
  #reconnectBaseDelayMs
  #disconnectedGraceMs
  #sendBuffer
  #closeOnPageHide
  #maxPeerChannels
  #identity
  #requirePeerBinding
  #bindingTimeoutMs
  #requireSignedDescription
  #checkCertificate
  #requireCertificateCheck
  #lastStats = []

  /**
   * @param {object} opts
   * @param {string} opts.localPodId
   * @param {RTCIceServer[]} [opts.iceServers]
   * @param {'all'|'relay'} [opts.iceTransportPolicy] - Passed to every connection.
   *   `'relay'` (TURN-only) never gathers host/srflx candidates; it requires a
   *   `turn:`/`turns:` entry in `iceServers` and throws here otherwise.
   * @param {Function} [opts.onLog]
   * @param {number} [opts.maxReconnectAttempts=5] - Give up auto-reconnecting after this many failures
   * @param {number} [opts.reconnectBaseDelayMs=1000] - Backoff base; doubles each attempt
   * @param {number} [opts.disconnectedGraceMs=5000] - Passed to every connection:
   *   how long a peer connection may sit in the transient `disconnected` state
   *   before it counts as an error worth reconnecting over.
   * @param {object} [opts.identity] - This pod's `PodIdentity`; passed to every connection to
   *   enable identity binding (see `WebRTCPeerConnection`). `requirePeerBinding` and
   *   `bindingTimeoutMs`, `requireSignedDescription`, `checkCertificate` and
   *   `requireCertificateCheck` are passed along with it.
   * @param {{ highWaterMark: number, lowWaterMark?: number, maxQueuedBytes?: number }} [opts.sendBuffer] -
   *   Passed to every connection (see `WebRTCPeerConnection`). Off by default.
   * @param {boolean} [opts.closeOnPageHide=true] - Passed to every connection (see `WebRTCPeerConnection`).
   * @param {number} [opts.maxPeerChannels=256] - Passed to every connection (see `WebRTCPeerConnection`).
   */
  constructor({
    localPodId, iceServers, iceTransportPolicy, onLog,
    maxReconnectAttempts = 5, reconnectBaseDelayMs = 1000, disconnectedGraceMs = 5000,
    identity, requirePeerBinding = true, bindingTimeoutMs = DEFAULT_BINDING_TIMEOUT_MS,
    requireSignedDescription = false,
    checkCertificate = true, requireCertificateCheck = false,
    sendBuffer, closeOnPageHide = true, maxPeerChannels,
  } = {}) {
    if (!localPodId) throw new Error('localPodId is required')
    this.#sendBuffer = resolveSendBuffer(sendBuffer)
    this.#closeOnPageHide = closeOnPageHide !== false
    this.#maxPeerChannels = resolveMaxPeerChannels(maxPeerChannels)
    this.#requireSignedDescription = requireSignedDescription
    if (identity && identity.podId !== localPodId) throw new Error('identity.podId must equal localPodId')
    this.#checkCertificate = checkCertificate
    this.#requireCertificateCheck = requireCertificateCheck
    this.#identity = identity ?? null
    this.#requirePeerBinding = requirePeerBinding
    this.#bindingTimeoutMs = bindingTimeoutMs
    this.#localPodId = localPodId
    this.#iceServers = iceServers || [...DEFAULT_ICE_SERVERS]
    this.#iceTransportPolicy = resolveIceTransportPolicy(iceTransportPolicy, this.#iceServers)
    this.#onLog = onLog || null
    this.#maxReconnectAttempts = maxReconnectAttempts
    this.#reconnectBaseDelayMs = reconnectBaseDelayMs
    this.#disconnectedGraceMs = disconnectedGraceMs
  }

  /** Local pod identifier. */
  get localPodId() { return this.#localPodId }

  /**
   * How this manager's connections treat peer identity: `enabled` (an `identity` was given, so each
   * side proves its pod key over the DTLS fingerprints), `requirePeerBinding` (a peer that does not
   * prove itself is closed after `timeoutMs` and nothing it sends is delivered before it has) and the timeout.
   * @returns {{ enabled: boolean, requirePeerBinding: boolean, timeoutMs: number }}
   */
  get bindingPolicy() {
    return {
      enabled: this.#identity !== null,
      requirePeerBinding: this.#requirePeerBinding !== false,
      timeoutMs: this.#bindingTimeoutMs,
    }
  }

  /** Number of tracked connections, across all peers and connectionIds. */
  get connectionCount() {
    let count = 0
    for (const byConnectionId of this.#connections.values()) count += byConnectionId.size
    return count
  }

  /**
   * Register a global message listener that fires for all connections.
   *
   * @param {Function} cb - Called with (data, remotePodId, connectionId)
   */
  onMessage(cb) { this.#messageCbs.push(cb) }

  /**
   * Register a callback fired with a fresh ICE-restart offer whenever the
   * manager auto-retries a failed connection. The caller must forward
   * this offer through the same external signaling channel used for the
   * original connection.
   *
   * @param {Function} cb - Called with (offer: {type, sdp}, remotePodId: string, connectionId: string)
   */
  onReconnectOffer(cb) {
    this.#reconnectOfferCbs.push(cb)
    if (this.#reconnectOfferCbs.length > 1) return
    for (const [remotePodId, connections] of this.#connections) {
      for (const [connectionId, conn] of connections) this.#passOnResends(conn, remotePodId, connectionId)
    }
  }

  /** Only once somebody listens: a connection keeps to an offer without an answer when it can be sent again. */
  #passOnResends(conn, remotePodId, connectionId) {
    conn.onResendOffer((offer) => this.#notifyReconnectOffer(offer, remotePodId, connectionId))
  }

  #reconnectKey(remotePodId, connectionId) { return `${remotePodId} ${connectionId}` }

  /**
   * Create or return an existing WebRTCPeerConnection for a remote pod.
   * Returns the same instance on duplicate calls with the same remotePodId
   * *and* connectionId.
   *
   * Passing a `connectionId` other than the default opens a fully
   * independent `RTCPeerConnection` to the same peer -- its own ICE/STUN/
   * DTLS negotiation, its own DataChannel, its own reconnect backoff. See
   * issue #116: this is the real cost of the feature, not a limitation of
   * this method -- there is no way to get a second logical channel to a
   * peer more cheaply than that without reusing an existing connection (see
   * `WebRTCPeerConnection`'s single-DataChannel model / issue #115).
   *
   * @param {string} remotePodId
   * @param {object} [opts]
   * @param {string} [opts.connectionId] - Defaults to `DEFAULT_CONNECTION_ID`.
   *   Independent connectionIds to the same remotePodId are independent
   *   `RTCPeerConnection`s.
   * @returns {Promise<WebRTCPeerConnection>}
   */
  async connectToPeer(remotePodId, { connectionId = DEFAULT_CONNECTION_ID } = {}) {
    let byConnectionId = this.#connections.get(remotePodId)
    if (byConnectionId?.has(connectionId)) {
      return byConnectionId.get(connectionId)
    }
    if (!byConnectionId) {
      byConnectionId = new Map()
      this.#connections.set(remotePodId, byConnectionId)
    }
    const conn = new WebRTCPeerConnection({
      localPodId: this.#localPodId,
      remotePodId,
      connectionId,
      iceServers: this.#iceServers,
      iceTransportPolicy: this.#iceTransportPolicy,
      onLog: this.#onLog,
      disconnectedGraceMs: this.#disconnectedGraceMs,
      closeOnPageHide: this.#closeOnPageHide,
      maxPeerChannels: this.#maxPeerChannels,
      ...(this.#sendBuffer ? { sendBuffer: this.#sendBuffer } : {}),
      ...(this.#identity ? {
        identity: this.#identity,
        requirePeerBinding: this.#requirePeerBinding,
        bindingTimeoutMs: this.#bindingTimeoutMs,
        requireSignedDescription: this.#requireSignedDescription,
        checkCertificate: this.#checkCertificate,
        requireCertificateCheck: this.#requireCertificateCheck,
      } : {}),
    })
    // Forward messages to manager-level listeners
    conn.onMessage((data) => {
      for (const cb of this.#messageCbs) {
        try { cb(data, remotePodId, connectionId) } catch (e) { silentCatch('webrtc', 'swallow', e) }
      }
    })
    // Auto-remove on close
    conn.onClose(() => {
      const stillTracked = this.#connections.get(remotePodId)
      if (stillTracked) {
        stillTracked.delete(connectionId)
        if (stillTracked.size === 0) this.#connections.delete(remotePodId)
      }
      this.#clearReconnectState(remotePodId, connectionId)
    })
    // Reset backoff once the connection actually recovers
    conn.onStateChange((state) => {
      if (state === 'connected') this.#clearReconnectState(remotePodId, connectionId)
    })
    if (this.#reconnectOfferCbs.length > 0) this.#passOnResends(conn, remotePodId, connectionId)
    // Auto-retry with exponential backoff on failure/disconnect
    conn.onError(() => this.#scheduleReconnect(remotePodId, connectionId, conn))
    byConnectionId.set(connectionId, conn)
    return conn
  }

  /**
   * Manually trigger reconnection for a peer (bypasses backoff).
   *
   * @param {string} remotePodId
   * @param {object} [opts]
   * @param {boolean} [opts.force=false] - Renegotiate even if the connection
   *   looks healthy. Without it a healthy connection is left alone.
   * @param {string} [opts.connectionId] - Defaults to `DEFAULT_CONNECTION_ID`.
   * @returns {Promise<{type: 'offer', sdp: string, renegotiation: true}|null>}
   *   null if there is no such connection, or nothing to repair.
   */
  async reconnectPeer(remotePodId, { force = false, connectionId = DEFAULT_CONNECTION_ID } = {}) {
    const conn = this.#connections.get(remotePodId)?.get(connectionId)
    if (!conn) return null
    const offer = await conn.reconnect({ force })
    if (!offer) return null
    this.#notifyReconnectOffer(offer, remotePodId, connectionId)
    return offer
  }

  #clearReconnectState(remotePodId, connectionId) {
    const key = this.#reconnectKey(remotePodId, connectionId)
    this.#reconnectAttempts.delete(key)
    const timer = this.#reconnectTimers.get(key)
    if (timer) {
      clearTimeout(timer)
      this.#reconnectTimers.delete(key)
    }
  }

  #notifyReconnectOffer(offer, remotePodId, connectionId) {
    for (const cb of this.#reconnectOfferCbs) {
      try { cb(offer, remotePodId, connectionId) } catch (e) { silentCatch('webrtc', 'swallow', e) }
    }
  }

  #scheduleReconnect(remotePodId, connectionId, conn) {
    const key = this.#reconnectKey(remotePodId, connectionId)
    if (this.#reconnectTimers.has(key)) return // already scheduled
    const attempts = this.#reconnectAttempts.get(key) || 0
    if (attempts >= this.#maxReconnectAttempts) {
      if (this.#onLog) this.#onLog(`Giving up reconnecting to ${remotePodId} (${connectionId}) after ${attempts} attempts`)
      return
    }
    const delay = this.#reconnectBaseDelayMs * (2 ** attempts)
    this.#reconnectAttempts.set(key, attempts + 1)
    const timer = setTimeout(async () => {
      this.#reconnectTimers.delete(key)
      if (!this.#connections.get(remotePodId)?.has(connectionId)) return // closed/removed meanwhile
      try {
        const offer = await conn.reconnect()
        if (offer) {
          this.#notifyReconnectOffer(offer, remotePodId, connectionId)
        } else {
          // Nothing was wrong with the connection after all -- the error that
          // scheduled this attempt was spurious, or it healed while we waited.
          // Refund the backoff rather than counting it against the peer.
          this.#clearReconnectState(remotePodId, connectionId)
        }
      } catch (e) { silentCatch('webrtc', 'reconnect-attempt', e) }
    }, timerMs(delay))
    this.#reconnectTimers.set(key, timer)
  }

  /**
   * Get an existing connection by remotePodId (and, optionally, connectionId).
   *
   * @param {string} remotePodId
   * @param {string} [connectionId] - Defaults to `DEFAULT_CONNECTION_ID`.
   * @returns {WebRTCPeerConnection|null}
   */
  getConnection(remotePodId, connectionId = DEFAULT_CONNECTION_ID) {
    return this.#connections.get(remotePodId)?.get(connectionId) || null
  }

  /**
   * List every connectionId tracked for a peer, alongside its connection.
   * Empty array if the peer has no tracked connections at all.
   *
   * @param {string} remotePodId
   * @returns {Array<{connectionId: string, connection: WebRTCPeerConnection}>}
   */
  getConnectionsFor(remotePodId) {
    const byConnectionId = this.#connections.get(remotePodId)
    if (!byConnectionId) return []
    return [...byConnectionId.entries()].map(([connectionId, connection]) => ({ connectionId, connection }))
  }

  /**
   * Check whether a connection to remotePodId exists.
   *
   * @param {string} remotePodId
   * @param {string} [connectionId] - If given, checks that exact connection.
   *   If omitted, checks whether *any* connection to remotePodId exists
   *   (matches the pre-#116 behavior for single-connection-per-peer callers).
   * @returns {boolean}
   */
  hasConnection(remotePodId, connectionId) {
    const byConnectionId = this.#connections.get(remotePodId)
    if (!byConnectionId) return false
    return connectionId === undefined ? byConnectionId.size > 0 : byConnectionId.has(connectionId)
  }

  /**
   * List all tracked connections with their current state.
   *
   * @returns {Array<{remotePodId: string, connectionId: string, state: string}>}
   */
  listConnections() {
    const results = []
    for (const [remotePodId, byConnectionId] of this.#connections.entries()) {
      for (const [connectionId, conn] of byConnectionId.entries()) {
        results.push({ remotePodId, connectionId, state: conn.state })
      }
    }
    return results
  }

  /**
   * Query `getConnectionStats()` on every tracked connection (every
   * connectionId, for every peer). A single connection's stats query
   * failing (e.g. mid-teardown) doesn't abort the rest — its entry carries
   * `error` instead. Result is cached on `lastStats` for synchronous readers
   * (e.g. MeshInspector.snapshot(), which can't await this method).
   *
   * @returns {Promise<Array<object>>}
   */
  async getAllConnectionStats() {
    const results = []
    for (const [remotePodId, byConnectionId] of this.#connections.entries()) {
      for (const [connectionId, conn] of byConnectionId.entries()) {
        try {
          results.push({ ...(await conn.getConnectionStats()), connectionId })
        } catch (err) {
          results.push({ remotePodId, connectionId, state: conn.state, error: err?.message || String(err) })
        }
      }
    }
    this.#lastStats = results
    return results
  }

  /**
   * The result of the most recent `getAllConnectionStats()` call, read
   * synchronously. Empty until the first call.
   * @returns {Array<object>}
   */
  get lastStats() { return this.#lastStats }

  /**
   * Broadcast data to all connected peers, once per peer -- even if a peer
   * has multiple tracked connections (issue #116), it gets the message once,
   * over its default connection if that one is open, otherwise over
   * whichever of its other connections is. Callers that need to reach every
   * connection of every peer explicitly (rather than one message per peer)
   * should iterate `getConnectionsFor()`/`listConnections()` themselves.
   *
   * @param {string|object} data
   * @returns {number} Number of peers the message was sent to
   */
  broadcast(data) {
    let sent = 0
    for (const byConnectionId of this.#connections.values()) {
      const defaultConn = byConnectionId.get(DEFAULT_CONNECTION_ID)
      // A Map entry is truthy regardless of isOpen, so this cannot be
      // `defaultConn || [...].find(isOpen)` -- that would always short-
      // circuit on the default entry existing at all, open or not, and
      // never fall back.
      const conn = (defaultConn && defaultConn.isOpen)
        ? defaultConn
        : [...byConnectionId.values()].find((c) => c.isOpen)
      if (conn && conn.isOpen) {
        try {
          conn.send(data)
          sent++
        } catch { /* skip failed sends */ }
      }
    }
    return sent
  }

  /**
   * Close a specific peer connection.
   *
   * @param {string} remotePodId
   * @param {string} [connectionId] - If given, closes just that connection.
   *   If omitted, closes *every* tracked connection to remotePodId (matches
   *   the pre-#116 behavior for single-connection-per-peer callers).
   * @returns {boolean} True if at least one connection was found and closed
   */
  closePeer(remotePodId, connectionId) {
    const byConnectionId = this.#connections.get(remotePodId)
    if (!byConnectionId || byConnectionId.size === 0) return false
    if (connectionId !== undefined) {
      const conn = byConnectionId.get(connectionId)
      if (!conn) return false
      conn.close()
      // conn.onClose() (wired in connectToPeer) removes it from #connections.
      return true
    }
    for (const conn of [...byConnectionId.values()]) conn.close()
    return true
  }

  /**
   * Close all peer connections (every connectionId, for every peer) and
   * clear internal state.
   */
  closeAll() {
    for (const byConnectionId of this.#connections.values()) {
      for (const conn of byConnectionId.values()) {
        try { conn.close() } catch (e) { silentCatch('webrtc', 'conn.close', e) }
      }
    }
    this.#connections.clear()
  }
}

// ---------------------------------------------------------------------------
// WebRTCTransportAdapter
// ---------------------------------------------------------------------------

/**
 * Wraps a WebRTCPeerConnection as a MeshTransport for use with
 * MeshTransportNegotiator. The connection negotiation (offer/answer/ICE)
 * happens externally; this adapter handles the send/close lifecycle.
 */
export class WebRTCTransportAdapter extends MeshTransport {
  #connection

  /**
   * @param {WebRTCPeerConnection} connection
   */
  constructor(connection) {
    super('webrtc')
    if (!connection) throw new Error('connection is required')
    this.#connection = connection

    // Forward messages from the underlying connection
    this.#connection.onMessage((data) => {
      this._fire('message', data)
    })
    this.#connection.onClose(() => {
      if (this.state !== 'closed') {
        this._setState('closed')
      }
    })
    this.#connection.onError((err) => {
      this._fire('error', err)
    })
  }

  /**
   * The pod id whose key the peer has proven on this connection (`WebRTCPeerConnection#bound`), else `null`.
   * @returns {string|null}
   */
  get provenPodId() { return this.#connection.bound === true ? this.#connection.remotePodId : null }

  /**
   * Mark transport as connected.
   * The actual WebRTC negotiation (offer/answer) happens outside this adapter.
   */
  async connect() {
    this._setState('connecting')
    this._setState('connected')
  }

  /**
   * Send data through the underlying WebRTC DataChannel.
   *
   * @param {string|object} data
   * @param {object} [opts]
   * @param {'control'|'bulk'} [opts.channel='control'] - See
   *   `WebRTCPeerConnection.send()`.
   */
  send(data, opts) {
    this.#connection.send(data, opts)
  }

  /**
   * Close the underlying WebRTC connection.
   */
  close() {
    this.#connection.close()
    super.close()
  }

  /**
   * Open an additional named data channel on the same negotiated connection
   * (#115). See `WebRTCPeerConnection#openChannel()`. Send on it with
   * `send(data, { channel: name })`.
   * @param {string} name
   * @param {object} [opts]
   */
  openChannel(name, opts) { return this.#connection.openChannel(name, opts) }

  /** Close a named channel. @param {string} name @returns {boolean} */
  closeChannel(name) { return this.#connection.closeChannel(name) }

  /** Names usable as `send(data, { channel })`: 'control', 'bulk' and named channels. */
  get channels() { return this.#connection.channels }

  /** The underlying WebRTCPeerConnection. */
  get peerConnection() { return this.#connection }
}

// ---------------------------------------------------------------------------
// WebRTCAdapterFactory
// ---------------------------------------------------------------------------

/**
 * Factory for creating WebRTC transports.
 * Plugs into MeshTransportNegotiator.registerAdapter().
 */
export class WebRTCAdapterFactory {
  /**
   * Returns true for transport type 'webrtc'.
   *
   * @param {string} type
   * @returns {boolean}
   */
  canCreate(type) { return type === 'webrtc' }

  /**
   * Create a WebRTCTransportAdapter wrapping an existing connection.
   *
   * @param {string} remotePodId
   * @param {object} opts
   * @param {WebRTCPeerConnection} opts.connection - Pre-negotiated connection
   * @returns {WebRTCTransportAdapter}
   */
  create(remotePodId, opts) {
    if (!opts || !opts.connection) {
      throw new Error('WebRTCAdapterFactory requires opts.connection')
    }
    return new WebRTCTransportAdapter(opts.connection)
  }
}

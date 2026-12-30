import { silentCatch } from './silent-catch.mjs'
import { closePeerConnection } from './close-peer-connection.mjs'
import { endsWithPage } from './internal/page-end.mjs'
import { encodeWireData } from './wire-data.mjs'
import { resolveIceTransportPolicy } from './webrtc.mjs'
import { DataChannelSendQueue, resolveSendBuffer } from './data-channel-send-queue.mjs'
import { padTo, unpad } from '@johnhenry/browsermesh-primitives';
import { timerMs } from './internal/timer-ms.mjs';
import { isTooLargeToHold } from './internal/candidate-size.mjs';
/**
// STATUS: INTEGRATED — wired into the `Pod` lifecycle (@johnhenry/browsermesh-pod), proven via E2E testing
 * websocket.mjs -- WebSocket, WebRTC & WebTransport Adapters.
 *
 * Concrete transport implementations for the BrowserMesh transport
 * abstraction layer. Each adapter wraps a browser API (WebSocket,
 * RTCPeerConnection, WebTransport) behind a unified interface with
 * injectable mocks for testability.
 *
 * Also provides NATTraversal helpers and a TransportFactory that
 * negotiates the best available transport for a given peer pair.
 *
 * Run tests:
 *   cd packages/browsermesh-transport && node --import ./test/_setup-globals.mjs --test test/websocket.test.mjs
 */

// ---------------------------------------------------------------------------
// Wire Constants
// ---------------------------------------------------------------------------

export const WS_CONNECT  = 0xC6;
export const WS_MESSAGE  = 0xC7;
export const WS_CLOSE    = 0xC8;
export const WRT_OFFER   = 0xC9;
export const WRT_ANSWER  = 0xCA;
export const WRT_ICE     = 0xCB;

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/**
 * Measure byte length of a value.
 * @param {*} data
 * @returns {number}
 */
function byteLength(data) {
  if (typeof data === 'string') return data.length;
  if (data instanceof ArrayBuffer) return data.byteLength;
  if (ArrayBuffer.isView(data)) return data.byteLength;
  if (typeof data === 'object') return JSON.stringify(data).length;
  return 0;
}

/** First byte of a padded frame: the payload is raw bytes. */
const PAD_FRAME_BINARY = 0;
/** First byte of a padded frame: the payload is UTF-8 text. */
const PAD_FRAME_TEXT = 1;

/**
 * Wrap an outgoing wire value in a size-bucketed frame:
 * `[kind byte][payload]`, padded with `padTo()`. Always binary on the wire.
 * @param {string|ArrayBuffer|ArrayBufferView} wire - Output of encodeWireData()
 * @param {{ buckets?: number[] }} padding
 * @returns {Uint8Array}
 */
function padFrame(wire, padding) {
  let kind;
  let payload;
  if (typeof wire === 'string') {
    kind = PAD_FRAME_TEXT;
    payload = new TextEncoder().encode(wire);
  } else if (wire instanceof ArrayBuffer) {
    kind = PAD_FRAME_BINARY;
    payload = new Uint8Array(wire);
  } else if (ArrayBuffer.isView(wire)) {
    kind = PAD_FRAME_BINARY;
    payload = new Uint8Array(wire.buffer, wire.byteOffset, wire.byteLength);
  } else {
    throw new TypeError('padding cannot be applied to a Blob; send a string, ArrayBuffer or typed array');
  }
  const framed = new Uint8Array(payload.length + 1);
  framed[0] = kind;
  framed.set(payload, 1);
  return padTo(framed, padding);
}

/**
 * Inverse of {@link padFrame}. Returns a string for text frames and a
 * `Uint8Array` for binary ones.
 * @param {*} data - A received ArrayBuffer / typed array
 * @returns {string|Uint8Array}
 * @throws {Error} When `data` is not a padded frame
 */
function unpadFrame(data) {
  let bytes;
  if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
  else if (ArrayBuffer.isView(data)) bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  else throw new Error('padding is enabled but a non-binary frame arrived (is the peer padding too?)');
  const framed = unpad(bytes);
  if (framed.length < 1) throw new Error('padded frame is empty');
  const body = framed.subarray(1);
  if (framed[0] === PAD_FRAME_TEXT) return new TextDecoder().decode(body);
  if (framed[0] === PAD_FRAME_BINARY) return body.slice();
  throw new Error(`unknown padded frame kind ${framed[0]}`);
}

/** Valid event names for WebSocketTransport */
const WS_EVENTS = Object.freeze(['open', 'message', 'close', 'error', 'reconnect']);

/** Valid event names for WebRTCTransport */
const RTC_EVENTS = Object.freeze(['open', 'message', 'close', 'error', 'ice-candidate']);

/** Valid event names for WebTransportTransport */
const WT_EVENTS = Object.freeze(['open', 'message', 'close', 'error', 'stream']);

// ---------------------------------------------------------------------------
// WebSocketTransport
// ---------------------------------------------------------------------------

/**
 * WebSocket-based mesh transport.
 *
 * Wraps a WebSocket connection with reconnection logic, heartbeat
 * keepalive, and stats tracking. The WebSocket constructor is
 * injectable for testing.
 */
export class WebSocketTransport {
  /** @type {string} */
  #url;

  /** @type {string[]} */
  #protocols;

  /** @type {boolean} */
  #reconnect;

  /** @type {number} */
  #maxReconnectAttempts;

  /** @type {number} */
  #reconnectDelayMs;

  /** @type {number} */
  #heartbeatIntervalMs;

  /** @type {string} */
  #state = 'disconnected';

  /** @type {object|null} */
  #ws = null;

  /** @type {Function} */
  #WebSocketCtor;

  /** @type {number} */
  #reconnectAttempts = 0;

  /** @type {boolean} */
  #userClosed = false;

  /** @type {number|null} */
  #heartbeatTimer = null;

  /** @type {false|{ buckets?: number[] }} Size-bucket padding for outgoing/incoming frames */
  #padding;

  /** @type {number} Max random delay (ms) added before each send; 0 = off */
  #jitterMs;

  /** @type {Set<*>} Outstanding jitter timers, cleared on close */
  #jitterTimers = new Set();

  /** FIFO delivery is independent of timer scheduling and clock rounding. */
  #jitterQueue = [];

  /** @type {number} Earliest time the next jittered send may fire (keeps order) */
  #nextSendAt = 0;

  /** @type {{ open: Function[], message: Function[], close: Function[], error: Function[], reconnect: Function[] }} */
  #callbacks = { open: [], message: [], close: [], error: [], reconnect: [] };

  /** @type {{ messagesSent: number, messagesReceived: number, bytesIn: number, bytesOut: number, reconnects: number, lastPingMs: number }} */
  #stats = { messagesSent: 0, messagesReceived: 0, bytesIn: 0, bytesOut: 0, reconnects: 0, lastPingMs: 0 };

  /**
   * @param {object} opts
   * @param {string} opts.url - WebSocket endpoint URL
   * @param {string[]} [opts.protocols] - Sub-protocols
   * @param {boolean} [opts.reconnect=true] - Enable auto-reconnect
   * @param {number} [opts.maxReconnectAttempts=5] - Max reconnection attempts
   * @param {number} [opts.reconnectDelayMs=1000] - Base delay between reconnects
   * @param {number} [opts.heartbeatIntervalMs=30000] - Heartbeat interval
   * @param {boolean|{ buckets?: number[] }} [opts.padding=false] - Opt in to
   *   size-bucket padding: every frame goes out as a binary frame padded to a
   *   bucket size (`true` = 256/1024/4096/16384), and incoming frames are
   *   unpadded. BOTH ends must enable it. It hides message sizes from network
   *   observers; it does not hide them from a relay that reads the frame,
   *   so for relay-blind payloads pad inside the end-to-end seal instead
   *   (e.g. `GroupKeyManager.encrypt(data, { padding: true })`).
   * @param {number} [opts.jitterMs=0] - Delay each send by a random 0..jitterMs
   *   milliseconds (order preserved) for coarse timing decorrelation.
   * @param {Function} [opts._WebSocket] - Injectable WebSocket constructor
   */
  constructor(opts = {}) {
    if (!opts.url) throw new Error('url is required');
    if (opts.jitterMs !== undefined && !(Number.isFinite(opts.jitterMs) && opts.jitterMs >= 0)) {
      throw new TypeError('jitterMs must be a non-negative number');
    }
    if (opts.padding && opts.padding !== true && typeof opts.padding !== 'object') {
      throw new TypeError('padding must be a boolean or { buckets }');
    }
    this.#padding = opts.padding ? (opts.padding === true ? {} : { buckets: opts.padding.buckets }) : false;
    this.#jitterMs = opts.jitterMs ?? 0;
    this.#url = opts.url;
    this.#protocols = opts.protocols || [];
    this.#reconnect = opts.reconnect !== undefined ? opts.reconnect : true;
    this.#maxReconnectAttempts = opts.maxReconnectAttempts ?? 5;
    this.#reconnectDelayMs = opts.reconnectDelayMs ?? 1000;
    this.#heartbeatIntervalMs = opts.heartbeatIntervalMs ?? 30000;
    this.#WebSocketCtor = opts._WebSocket || globalThis.WebSocket;
  }

  // -- Getters ---------------------------------------------------------------

  /** Transport type identifier. */
  get type() { return 'wsh-ws'; }

  /** Current connection state. */
  get state() { return this.#state; }

  /** True when transport is in 'connected' state. */
  get connected() { return this.#state === 'connected'; }

  /** WebSocket endpoint URL. */
  get url() { return this.#url; }

  /** Number of reconnection attempts since last successful connect. */
  get reconnectAttempts() { return this.#reconnectAttempts; }

  /** Whether auto-reconnect is enabled. */
  get reconnectEnabled() { return this.#reconnect; }

  /** Heartbeat interval in ms. */
  get heartbeatIntervalMs() { return this.#heartbeatIntervalMs; }

  // -- Public API ------------------------------------------------------------

  /**
   * Open a WebSocket connection.
   * @returns {Promise<void>}
   */
  async connect() {
    if (this.#state === 'connected' || this.#state === 'connecting') {
      throw new Error('Already connected or connecting');
    }
    this.#userClosed = false;
    this.#state = 'connecting';

    return new Promise((resolve, reject) => {
      try {
        this.#ws = new this.#WebSocketCtor(this.#url, this.#protocols.length ? this.#protocols : undefined);
        // Padded frames are binary; ask for ArrayBuffer so they arrive synchronously (not as Blobs).
        if (this.#padding) this.#ws.binaryType = 'arraybuffer';
      } catch (err) {
        this.#state = 'disconnected';
        return reject(err);
      }

      const onOpen = () => {
        cleanup();
        this.#state = 'connected';
        this.#reconnectAttempts = 0;
        this._startHeartbeat();
        this._fireEvent('open');
        this.#ws.addEventListener('message', this.#onMessage);
        this.#ws.addEventListener('close', this.#onClose);
        this.#ws.addEventListener('error', this.#onError);
        resolve();
      };

      const onError = (err) => {
        cleanup();
        this.#state = 'disconnected';
        this._fireEvent('error', err);
        reject(err instanceof Error ? err : new Error('WebSocket connection failed'));
      };

      const cleanup = () => {
        this.#ws.removeEventListener('open', onOpen);
        this.#ws.removeEventListener('error', onError);
      };

      this.#ws.addEventListener('open', onOpen);
      this.#ws.addEventListener('error', onError);
    });
  }

  /**
   * Send data over the WebSocket. Strings and binary go out verbatim; any
   * other value (an envelope object) is sent as its JSON text -- a raw
   * `WebSocket.send(object)` would transmit the string `"[object Object]"`.
   * See `wire-data.mjs`.
   * @param {*} data
   */
  send(data) {
    if (!this.connected) throw new Error('Not connected');
    const wire = this.#frameOut(encodeWireData(data));
    this.#dispatch(wire);
    this.#stats.messagesSent++;
    this.#stats.bytesOut += byteLength(wire);
  }

  /** Apply size-bucket padding when enabled. */
  #frameOut(wire) {
    return this.#padding ? padFrame(wire, this.#padding) : wire;
  }

  /**
   * Hand a frame to the socket, after a random delay when `jitterMs` is set.
   * Delayed sends keep their order: a send never fires before an earlier one.
   */
  #dispatch(wire) {
    const ws = this.#ws;
    if (!(this.#jitterMs > 0)) {
      ws.send(wire);
      return;
    }
    const now = Date.now();
    const at = Math.max(now + Math.random() * this.#jitterMs, this.#nextSendAt);
    this.#nextSendAt = at;
    const entry = { wire, ws, ready: false };
    this.#jitterQueue.push(entry);
    const timer = setTimeout(() => {
      this.#jitterTimers.delete(timer);
      entry.ready = true;
      while (this.#jitterQueue[0]?.ready) {
        const next = this.#jitterQueue.shift();
        if (this.#ws !== next.ws || !this.connected) continue;
        try { next.ws.send(next.wire); } catch (e) { this._fireEvent('error', e); }
      }
    }, timerMs(Math.max(0, at - now)));
    this.#jitterTimers.add(timer);
  }

  /** Cancel sends still waiting out their jitter delay. */
  #clearJitter() {
    for (const t of this.#jitterTimers) clearTimeout(t);
    this.#jitterTimers.clear();
    this.#jitterQueue.length = 0;
    this.#nextSendAt = 0;
  }

  /**
   * Close the WebSocket connection gracefully.
   * @param {number} [code]
   * @param {string} [reason]
   * @returns {Promise<void>}
   */
  async close(code, reason) {
    if (this.#state === 'closed' || this.#state === 'disconnected') return;
    this.#userClosed = true;
    this.#state = 'closing';
    this._stopHeartbeat();
    this.#clearJitter();

    if (this.#ws) {
      return new Promise((resolve) => {
        const onClose = () => {
          this.#ws.removeEventListener('close', onClose);
          this.#state = 'closed';
          this._fireEvent('close');
          resolve();
        };
        this.#ws.addEventListener('close', onClose);
        // Remove our general close handler so it doesn't double-fire
        this.#ws.removeEventListener('close', this.#onClose);
        this.#ws.close(code, reason);
      });
    }
    this.#state = 'closed';
    this._fireEvent('close');
  }

  /**
   * Register an event listener.
   * @param {string} event - One of: 'open', 'message', 'close', 'error', 'reconnect'
   * @param {Function} cb
   */
  on(event, cb) {
    if (!WS_EVENTS.includes(event)) throw new Error(`Unknown event: ${event}`);
    this.#callbacks[event].push(cb);
  }

  /**
   * Get transport statistics.
   * @returns {{ messagesSent: number, messagesReceived: number, bytesIn: number, bytesOut: number, reconnects: number, lastPingMs: number }}
   */
  getStats() {
    return { ...this.#stats };
  }

  /**
   * Serialize to a JSON-safe object.
   * @returns {object}
   */
  toJSON() {
    return {
      type: this.type,
      state: this.#state,
      url: this.#url,
      reconnectAttempts: this.#reconnectAttempts,
      stats: this.getStats(),
    };
  }

  // -- Internal event handlers (arrow fns for stable `this`) -----------------

  /** @type {(ev: { data: * }) => void} */
  #onMessage = (ev) => {
    let data = ev.data;
    this.#stats.messagesReceived++;
    this.#stats.bytesIn += byteLength(data);
    if (this.#padding) {
      try {
        data = unpadFrame(data);
      } catch (err) {
        this._fireEvent('error', err);
        return;
      }
    }
    this._fireEvent('message', data);
  };

  /** @type {(ev: { code: number, reason: string }) => void} */
  #onClose = (ev) => {
    this._stopHeartbeat();
    this.#clearJitter();
    if (this.#userClosed) {
      this.#state = 'closed';
      this._fireEvent('close', ev);
      return;
    }
    // Unexpected close — attempt reconnect
    this.#state = 'disconnected';
    this._fireEvent('close', ev);
    if (this.#reconnect) {
      this._handleReconnect();
    }
  };

  /** @type {(err: *) => void} */
  #onError = (err) => {
    this._fireEvent('error', err);
  };

  // -- Internal methods ------------------------------------------------------

  /**
   * Fire all callbacks for a given event.
   * @param {string} event
   * @param {*} [data]
   */
  _fireEvent(event, data) {
    for (const cb of this.#callbacks[event] || []) {
      try { cb(data); } catch (e) { silentCatch('websocket', 'swallow-listener-errors', e) }
    }
  }

  /**
   * Attempt to reconnect with exponential backoff.
   */
  async _handleReconnect() {
    if (this.#reconnectAttempts >= this.#maxReconnectAttempts) {
      // Reconnect budget exhausted — surface a clear error to the user
      // so the UI doesn't silently sit at "disconnected" after 5 retries.
      this._fireEvent('error', new Error(
        `WebSocket reconnect failed after ${this.#maxReconnectAttempts} attempts (giving up)`,
      ));
      return;
    }

    this.#reconnectAttempts++;
    this.#stats.reconnects++;
    this._fireEvent('reconnect', { attempt: this.#reconnectAttempts });

    const delay = this.#reconnectDelayMs * Math.pow(2, this.#reconnectAttempts - 1);
    await new Promise(r => setTimeout(r, timerMs(delay)));

    if (this.#userClosed) return;

    try {
      await this.connect();
    } catch (err) {
      // connect() failed — retry until budget exhausted, then surface.
      if (this.#reconnect && this.#reconnectAttempts < this.#maxReconnectAttempts) {
        this._handleReconnect();
      } else {
        this._fireEvent('error', err instanceof Error ? err : new Error(
          `WebSocket reconnect failed: ${err?.message || err}`,
        ));
      }
    }
  }

  /**
   * Start heartbeat ping interval.
   */
  _startHeartbeat() {
    this._stopHeartbeat();
    this.#heartbeatTimer = setInterval(() => {
      if (!this.connected || !this.#ws) return;
      const ping = this.#frameOut(JSON.stringify({ type: 'ping', ts: Date.now() }));
      try {
        this.#dispatch(ping);
        this.#stats.lastPingMs = Date.now();
      } catch (e) { silentCatch('websocket', 'ignore-send-errors-during-heartbeat', e) }
    }, timerMs(this.#heartbeatIntervalMs));
  }

  /**
   * Stop heartbeat interval.
   */
  _stopHeartbeat() {
    if (this.#heartbeatTimer != null) {
      clearInterval(this.#heartbeatTimer);
      this.#heartbeatTimer = null;
    }
  }
}

// ---------------------------------------------------------------------------
// WebRTCTransport
// ---------------------------------------------------------------------------

/**
 * Label of the original, always-present data channel. Ordered and reliable
 * -- everything defaults here, unchanged from before the bulk channel
 * existed.
 */
const CONTROL_CHANNEL_LABEL = 'mesh';

/**
 * Label of the second data channel, created alongside `CONTROL_CHANNEL_LABEL`
 * on the SAME already-negotiated RTCPeerConnection (a second SCTP stream,
 * not a second ICE/DTLS handshake), so bulk transfers stop sitting in front
 * of latency-sensitive control messages on the one channel they used to
 * share. See the identical constant and its rationale in `webrtc.mjs`,
 * which this mirrors.
 */
const BULK_CHANNEL_LABEL = 'mesh-bulk';

/** Candidates a WebRTCTransport holds until the remote description is set; the rest are dropped. */
const MAX_HELD_CANDIDATES = 256;

/**
 * `ordered: false`, still fully reliable (no `maxRetransmits`/
 * `maxPacketLifeTime`). Justified by the host application's chunk reassembly
 * (its mesh file-transfer module), which addresses each chunk by content hash
 * plus offset and dedupes into a `Set` -- no order dependency -- so an
 * out-of-order chunk on this channel reassembles identically to an in-order
 * one, and unordered delivery also avoids head-of-line blocking *within*
 * this one channel (an ordered channel would withhold a later chunk that
 * arrived fine behind an earlier, lost one being retransmitted).
 */
const BULK_CHANNEL_OPTIONS = Object.freeze({ ordered: false });

/** The ICE user name fragment of a description: another one for every offer. */
const iceUfragOf = (description) => /^a=ice-ufrag:(\S+)/m.exec(description?.sdp ?? '')?.[1] ?? null;

/** How long a connection that got a second, different answer still has to open. */
const SECOND_ANSWER_MS = 2000;

/** A connection that ends within this time after the remote description was there did so by itself: without a route, ICE tries for longer. */
const CLOSED_EARLY_MS = 3000;

/**
 * WebRTC data channel transport.
 *
 * Establishes a peer connection using an external signaler for
 * offer/answer exchange and ICE candidate trickle. The RTCPeerConnection
 * constructor is injectable for testing.
 */
export class WebRTCTransport {
  /** @type {string} */
  #localPodId;

  /** @type {string} */
  #remotePodId;

  /** @type {object} */
  #signaler;

  /** @type {object} */
  #config;

  /** @type {Function} */
  #RTCPeerConnectionCtor;

  /** @type {string} */
  #state = 'disconnected';

  /** @type {object|null} */
  #pc = null;

  /** @type {object|null} */
  #dataChannel = null;

  /**
   * The second, `mesh-bulk` data channel. Stays null against a peer whose
   * build never creates/sends one -- only the offerer side ever calls
   * `createDataChannel()` (see `connect()`/`handleOffer()`) -- and every
   * send that asks for `'bulk'` falls back to `#dataChannel` while it is
   * null. See `send()`.
   * @type {object|null}
   */
  #bulkChannel = null;

  /** @type {{ open: Function[], message: Function[], close: Function[], error: Function[], 'ice-candidate': Function[] }} */
  #callbacks = { open: [], message: [], close: [], error: [], 'ice-candidate': [] };

  /**
   * Unsubscribe functions for the listeners this transport put on the shared
   * signaler (when the signaler returns them), so a finished or closed
   * transport stops receiving -- and acting on -- every later answer and ICE
   * candidate on that signaler.
   * @type {Function[]}
   */
  #signalerOffs = [];

  /** Candidates of the remote peer that came before its description. */
  #heldCandidates = [];

  /** Whether the remote description is set. */
  #remoteDescribed = false;

  /** Those that close() has closed: nothing that happens on them counts any more. */
  #closedChannels = new WeakSet();

  /** When the remote description came, for #closedEarly(). @type {number|null} */
  #describedAt = null;
  #offeredIceUfrag = null;

  /** Rejects the handshakes under way, see #unlessClosed(). @type {Set<Function>} */
  #abortHandshake = new Set();

  /** Runs while connect() waits for the answer. */
  #answerTimer = null;

  /** Runs after a second, different answer, until the data channel opens. */
  #secondAnswerTimer = null;

  /** @type {{ messagesSent: number, messagesReceived: number, bytesIn: number, bytesOut: number, iceState: string, iceConnectedMs?: number }} */
  #stats = { messagesSent: 0, messagesReceived: 0, bytesIn: 0, bytesOut: 0, iceState: 'new' };

  /** `null` (off) or the resolved `sendBuffer` option. */
  #sendBuffer = null;

  /** The `closeOnPageHide` option. */
  #closeOnPageHide = true;

  /** Data channel -> DataChannelSendQueue, only with `sendBuffer`. */
  #sendQueues = new WeakMap();

  /**
   * @param {object} opts
   * @param {string} opts.localPodId - Local pod identifier
   * @param {string} opts.remotePodId - Remote pod identifier
   * @param {object} opts.signaler - Signaling channel
   * @param {object} [opts.config] - RTCConfiguration
   * @param {'all'|'relay'} [opts.iceTransportPolicy] - Shorthand for
   *   `config.iceTransportPolicy` (this option wins if both are given).
   *   `'relay'` gathers TURN candidates only, so host and server-reflexive
   *   addresses are never disclosed; it requires a `turn:`/`turns:` entry in
   *   `config.iceServers` and throws otherwise.
   * @param {{ highWaterMark: number, lowWaterMark?: number, maxQueuedBytes?: number }} [opts.sendBuffer] -
   *   Off by default. When given, a frame is handed to a data channel only while its
   *   `bufferedAmount` is at or below `highWaterMark` bytes; later frames are held in order and
   *   sent on `bufferedamountlow` (threshold `lowWaterMark`, default 0). Frames held when a
   *   channel closes are lost with it. `maxQueuedBytes` makes `send()` throw `Send queue full`.
   *   See `data-channel-send-queue.mjs`.
   * @param {boolean} [opts.closeOnPageHide=true] - In a browser: close the connection when the page goes away for good (closed,
   *   reloaded, another address), so that the peer hears of it at once. A page that the browser may keep and show again
   *   (`event.persisted`) is left alone.
   * @param {Function} [opts._RTCPeerConnection] - Injectable constructor
   */
  constructor(opts = {}) {
    this.#sendBuffer = resolveSendBuffer(opts.sendBuffer);
    this.#closeOnPageHide = opts.closeOnPageHide !== false;
    if (!opts.localPodId) throw new Error('localPodId is required');
    if (!opts.remotePodId) throw new Error('remotePodId is required');
    if (!opts.signaler) throw new Error('signaler is required');
    this.#localPodId = opts.localPodId;
    this.#remotePodId = opts.remotePodId;
    this.#signaler = opts.signaler;
    this.#config = { ...(opts.config || {}) };
    const policy = resolveIceTransportPolicy(
      opts.iceTransportPolicy ?? this.#config.iceTransportPolicy,
      this.#config.iceServers,
    );
    if (policy) this.#config.iceTransportPolicy = policy;
    this.#RTCPeerConnectionCtor = opts._RTCPeerConnection || globalThis.RTCPeerConnection;
  }

  // -- Getters ---------------------------------------------------------------

  /** Transport type identifier. */
  get type() { return 'webrtc'; }

  /** Current connection state. */
  get state() { return this.#state; }

  /** True when transport is in 'connected' state. */
  get connected() { return this.#state === 'connected'; }

  /** Local pod identifier. */
  get localPodId() { return this.#localPodId; }

  /** Remote pod identifier. */
  get remotePodId() { return this.#remotePodId; }


  /**
   * True when a signaling message came from this transport's own remote peer.
   *
   * A signaler is shared: one SignalingClient serves every negotiation a pod
   * has in flight, and it hands EVERY answer and ICE candidate to EVERY
   * listener along with the sender's podId. A transport that ignores that
   * second argument applies a third peer's answer to its own
   * RTCPeerConnection (and the right answer, arriving later, then fails with
   * "wrong state: stable") -- with three pods, one link comes up one-way and
   * a pod can end with no sessions. A signaler that does not say who a
   * message is from (a bare two-party channel) is trusted as before.
   *
   * @param {string|undefined|null} fromPodId
   * @returns {boolean}
   */
  #isFromRemote(fromPodId) {
    return fromPodId === undefined || fromPodId === null || fromPodId === this.#remotePodId;
  }

  /** Remember a signaler subscription's unsubscribe function, if it returned one. */
  #track(off) {
    if (typeof off === 'function') this.#signalerOffs.push(off);
  }

  /** Stop listening on the shared signaler. Idempotent. */
  #detachSignaler() {
    const offs = this.#signalerOffs;
    this.#signalerOffs = [];
    for (const off of offs) {
      try { off(); } catch (e) { silentCatch('websocket', 'signaler-unsubscribe', e) }
    }
  }

  /**
   * Settle with `handshake`, or reject as soon as the connection fails or is
   * closed. A failed connection never opens its data channel, so without this
   * the caller would wait for good. When the handshake itself fails (the
   * signaler throws, the answer cannot be used or does not come), the
   * connection is let go, so that connect() can be called again.
   * @param {Promise<void>} handshake
   * @returns {Promise<void>}
   */
  #unlessClosed(handshake) {
    const pc = this.#pc;
    return new Promise((resolve, reject) => {
      this.#abortHandshake.add(reject);
      handshake.then(() => {
        this.#abortHandshake.delete(reject);
        resolve();
      }, (err) => {
        this.#abortHandshake.delete(reject);
        if (!this.#isCurrent(pc)) return reject(err);
        // An RTCPeerConnection that has just closed by itself may refuse the answer before it says so.
        const code = this.#closedEarly();
        reject(code ? Object.assign(new Error(`WebRTC connection to ${this.#remotePodId} closed before the data channel opened: ${err?.message ?? err}`, { cause: err }), { code }) : err);
        this.#shutDown('failed');
      });
    });
  }

  /** Reject every handshake that is still under way. `code` is for a caller that can do something about it. */
  #abort(reason, code) {
    const aborts = [...this.#abortHandshake];
    this.#abortHandshake.clear();
    clearTimeout(this.#answerTimer);
    clearTimeout(this.#secondAnswerTimer);
    this.#secondAnswerTimer = null;
    if (!aborts.length) return;
    const err = new Error(`WebRTC connection to ${this.#remotePodId} ${reason} before the data channel opened`);
    if (code) err.code = code;
    for (const reject of aborts) reject(err);
  }

  /** The control channel is open. */
  #opened() {
    if (this.#state !== 'connecting') return;
    clearTimeout(this.#secondAnswerTimer);
    this.#secondAnswerTimer = null;
    this.#state = 'connected';
    this._fireEvent('open');
  }

  /** The RTCPeerConnection gave up: `failed` in a browser, often `closed` at once in Node. */
  #onConnectionState() {
    this.#stats.iceState = this.#pc.iceConnectionState || 'unknown';
    const is = this.#pc.connectionState;
    if (is !== 'failed' && is !== 'closed') return;
    if (this.#state === 'closed' || this.#state === 'closing') return;
    this.#shutDown(is, false, this.#closedEarly());
  }

  /** The `code` for a connection that closed or failed by itself soon after the remote description was there, else `undefined`. */
  #closedEarly() {
    if (!['closed', 'failed'].includes(this.#pc.connectionState) || this.#describedAt === null) return undefined;
    return Date.now() - this.#describedAt < CLOSED_EARLY_MS ? 'WEBRTC_CLOSED_EARLY' : undefined;
  }

  /**
   * The connection is over. Everything of it is let go here, as this transport
   * does not restart ICE and a caller whose connect() rejected may never call
   * close(). `close` is fired last: its handler may call connect() again, and
   * nothing after it may touch the new connection.
   */
  #shutDown(reason, local = false, code) {
    this.#state = 'closed';
    this.#detachSignaler();
    this.#abort(reason, code);
    if (local && this.#pc) closePeerConnection(this.#pc);
    else try { this.#pc?.close(); } catch (e) { silentCatch('websocket', 'close-peer-connection', e) }
    this._fireEvent('close', { local });
  }

  /** Whether `pc` is still in use: close(), and connect() after it, may have come in between. */
  #isCurrent(pc) {
    return this.#pc === pc && this.#state !== 'closed' && this.#state !== 'closing';
  }

  /**
   * Use a candidate of the remote peer. An RTCPeerConnection refuses one that
   * comes before the remote description, and candidates often overtake it, so
   * those are held until it is set.
   */
  #addRemoteCandidate(candidate) {
    if (!this.#pc) return;
    if (!this.#remoteDescribed) {
      if (isTooLargeToHold(candidate)) silentCatch('websocket', 'drop-early-ice-candidate', new Error('too large'));
      else if (this.#heldCandidates.length < MAX_HELD_CANDIDATES) this.#heldCandidates.push(candidate);
      else silentCatch('websocket', 'drop-early-ice-candidate', new Error(`more than ${MAX_HELD_CANDIDATES} candidates before the remote description`));
      return;
    }
    // The promise must not be dropped: addIceCandidate rejects on a malformed
    // candidate, and an unhandled rejection ends a Node process by default.
    // One candidate that cannot be used is not a failed connection.
    Promise.resolve(this.#pc.addIceCandidate(candidate)).catch((e) => {
      silentCatch('websocket', 'ignore-rejected-ice-candidate', e);
    });
  }

  async #setRemoteDescription(pc, description) {
    this.#describedAt = Date.now();
    await pc.setRemoteDescription(description);
    if (this.#pc !== pc) return;
    this.#remoteDescribed = true;
    for (const candidate of this.#heldCandidates.splice(0)) this.#addRemoteCandidate(candidate);
  }

  // -- Public API ------------------------------------------------------------

  /** The ICE user name fragment of the offer that connect() sent, or null. */
  get offeredIceUfrag() { return this.#offeredIceUfrag; }

  /**
   * Connect as the offerer: create data channel, SDP offer, and wait
   * for answer + data channel open.
   * @returns {Promise<void>} Rejects when the connection fails or is closed first.
   */
  async connect() {
    if (this.#state === 'connected' || this.#state === 'connecting') {
      throw new Error('Already connected or connecting');
    }
    this.#state = 'connecting';
    return this.#unlessClosed(this.#offer());
  }

  async #offer() {
    this.#heldCandidates = [];
    this.#remoteDescribed = false;
    this.#describedAt = null;
    this.#offeredIceUfrag = null;
    this.#pc = new this.#RTCPeerConnectionCtor(this.#config);
    if (this.#closeOnPageHide) endsWithPage(this.#pc);

    // Listen for local ICE candidates
    const pc = this.#pc;
    pc.addEventListener('icecandidate', (ev) => {
      if (ev.candidate && this.#isCurrent(pc)) {
        this.#signaler.sendIceCandidate(this.#remotePodId, ev.candidate);
        this._fireEvent('ice-candidate', ev.candidate);
      }
    });

    // Listen for connection state changes
    pc.addEventListener('connectionstatechange', () => { if (this.#pc === pc) this.#onConnectionState(); });

    // Set up signaler listeners for remote ICE candidates
    this.#track(this.#signaler.onIceCandidate((data, fromPodId) => {
      if (!this.#isFromRemote(fromPodId)) return;
      this.#addRemoteCandidate(data.candidate);
    }));

    // Create data channels and offer. A second createDataChannel() call on
    // the same RTCPeerConnection is a second SCTP stream, not a second
    // ICE/DTLS negotiation -- both are captured in the single offer created
    // below. Only the offerer side creates channels; the answerer only ever
    // listens via 'datachannel' (see handleOffer()).
    this.#dataChannel = this.#pc.createDataChannel(CONTROL_CHANNEL_LABEL, { ordered: true });
    this._attachDataChannelListeners(this.#dataChannel, 'control');

    this.#bulkChannel = this.#pc.createDataChannel(BULK_CHANNEL_LABEL, BULK_CHANNEL_OPTIONS);
    this._attachDataChannelListeners(this.#bulkChannel, 'bulk');

    const channel = this.#dataChannel;
    const offer = await pc.createOffer();
    if (!this.#isCurrent(pc)) return;
    await pc.setLocalDescription(offer);
    if (!this.#isCurrent(pc)) return;

    // Set before the listener below, and before somebody else on the signaler asks for it.
    this.#offeredIceUfrag = iceUfragOf(offer);
    // Listen before the offer is sent: the answer may be here before sendOffer() returns.
    let offAnswer;
    let first = null;
    const answered = new Promise((resolve) => {
      offAnswer = this.#signaler.onAnswer((data, fromPodId) => {
        // Not ours: another negotiation's answer on the shared signaler.
        if (!this.#isFromRemote(fromPodId)) return;
        // It names another offer, for example one that this pod sent before its page was reloaded. A peer on an earlier release does
        // not name the offer: then what follows has to do.
        if (typeof data.answer?.answers === 'string' && this.#offeredIceUfrag !== null && data.answer.answers !== this.#offeredIceUfrag) return;
        if (!first) {
          first = data;
          resolve(data.answer);
          return;
        }
        // An offer gets one answer; a repeat must not re-apply to a stable pc.
        if (this.#secondAnswerTimer || !this.#isCurrent(pc) || this.#state !== 'connecting') return;
        if (typeof data.answer?.sdp !== 'string' || data.answer.sdp === first.answer?.sdp) return;
        // Two different answers: if the first one, which is in use, was for an earlier offer, this connection cannot come up. If it
        // was the right one (two tabs of the peer answer, or somebody else does), it opens about now.
        this.#secondAnswerTimer = setTimeout(() => {
          this.#shutDown('got two different answers and was given up', false, 'WEBRTC_TWO_ANSWERS');
        }, SECOND_ANSWER_MS);
      });
      this.#track(offAnswer);
    });

    await this.#signaler.sendOffer(this.#remotePodId, offer);
    if (!this.#isCurrent(pc)) return;

    const answer = await Promise.race([answered, new Promise((_resolve, reject) => {
      this.#answerTimer = setTimeout(() => reject(new Error('WebRTC answer timeout')), 30000);
    })]);
    clearTimeout(this.#answerTimer);
    await this.#setRemoteDescription(pc, answer);
    if (channel.readyState !== 'open') {
      await new Promise((resolve) => { channel.addEventListener('open', resolve); });
    }
    if (typeof offAnswer === 'function') offAnswer();
    if (this.#pc === pc) this.#opened();
  }

  /**
   * Handle an incoming offer (answerer role).
   * @param {object} offer - SDP offer
   * @returns {Promise<void>} Resolves when the data channel is open. Rejects
   *   when the connection fails or is closed first, and at once when this
   *   transport is already connecting or connected: a transport is one
   *   connection, and the refused call leaves it alone. Two pods that offer to
   *   each other at the same time (glare) are settled one level up, by
   *   HandshakeCoordinator in `@johnhenry/browsermesh-core`.
   */
  async handleOffer(offer) {
    if (this.#state === 'connected' || this.#state === 'connecting') {
      throw new Error(`Cannot take an offer: this transport is already ${this.#state}`);
    }
    this.#state = 'connecting';
    return this.#unlessClosed(this.#answer(offer));
  }

  async #answer(offer) {
    this.#heldCandidates = [];
    this.#remoteDescribed = false;
    this.#describedAt = null;
    this.#offeredIceUfrag = null;
    this.#pc = new this.#RTCPeerConnectionCtor(this.#config);
    if (this.#closeOnPageHide) endsWithPage(this.#pc);

    // Mirror connect()'s wiring, which this answerer path was missing
    // entirely: without it, this side's own gathered ICE candidates were
    // never sent to the remote peer, and ICE candidates received from the
    // remote peer were never fed into this RTCPeerConnection -- SDP offer/
    // answer still completed (that's a separate exchange), but ICE
    // connectivity checks then had no candidates to try on either side,
    // so the connection stalled forever in its initial ICE state.
    const pc = this.#pc;
    pc.addEventListener('icecandidate', (ev) => {
      if (ev.candidate && this.#isCurrent(pc)) {
        this.#signaler.sendIceCandidate(this.#remotePodId, ev.candidate);
        this._fireEvent('ice-candidate', ev.candidate);
      }
    });

    pc.addEventListener('connectionstatechange', () => { if (this.#pc === pc) this.#onConnectionState(); });

    const startedAt = Date.now();
    this.#stats.iceConnectedMs = undefined;
    pc.addEventListener('iceconnectionstatechange', () => {
      if (this.#pc !== pc || !['connected', 'completed'].includes(pc.iceConnectionState)) return;
      this.#stats.iceConnectedMs ??= Date.now() - startedAt;
    });

    this.#track(this.#signaler.onIceCandidate((data, fromPodId) => {
      if (!this.#isFromRemote(fromPodId)) return;
      this.#addRemoteCandidate(data.candidate);
    }));

    // The data channel will arrive via the ondatachannel event, and callers
    // (e.g. HandshakeCoordinator.acceptConnection) await this method
    // expecting the connection to be ready once it resolves -- so, like
    // connect(), this must not resolve until the data channel is actually
    // open, not merely once it has arrived or once the answer was sent.
    // Listen before the answer is sent: the peer may connect before
    // sendAnswer() returns.
    const opened = new Promise((resolve) => {
      // A NEW-build peer offers two channels, routed here by label -- not by
      // arrival order, which 'datachannel' does not promise -- so this event
      // fires twice; an OLDER build offers only 'mesh' and it fires once,
      // and #bulkChannel simply stays null (see #bulkChannel's docs and
      // send()'s fallback). Only the control channel's open gates
      // 'connected': the bulk channel is auxiliary, and gating on it too
      // would mean a peer that never sends 'mesh-bulk' (an older build) can
      // never connect.
      pc.addEventListener('datachannel', (ev) => {
        const chan = ev.channel;
        if (!this.#isCurrent(pc)) { // the connection stays for a moment after close(), and the peer may not know yet
          try { chan.close(); } catch (e) { silentCatch('websocket', 'late-channel', e) }
          return;
        }
        if (chan.label === BULK_CHANNEL_LABEL) {
          this.#bulkChannel = chan;
          this._attachDataChannelListeners(chan, 'bulk');
          return;
        }
        this.#dataChannel = chan;
        this._attachDataChannelListeners(chan, 'control');
        if (chan.readyState === 'open') resolve();
        else chan.addEventListener('open', resolve);
      });
    });

    await this.#setRemoteDescription(pc, offer);
    if (!this.#isCurrent(pc)) return;
    const answer = await pc.createAnswer();
    if (!this.#isCurrent(pc)) return;
    await pc.setLocalDescription(answer);
    if (!this.#isCurrent(pc)) return;
    // `answers` says which offer this is for. A peer on an earlier release ignores it.
    const answers = iceUfragOf(offer);
    await this.#signaler.sendAnswer(this.#remotePodId, answers === null ? answer : { type: answer.type, sdp: answer.sdp, answers });
    await opened;
    if (this.#pc === pc) this.#opened();
  }

  /**
   * Send data over a data channel. Strings and binary go out verbatim; any
   * other value (an envelope object) is sent as its JSON text -- a raw
   * `RTCDataChannel.send(object)` would transmit the string
   * `"[object Object]"`. See `wire-data.mjs`.
   * @param {*} data
   * @param {object} [opts]
   * @param {'control'|'bulk'} [opts.channel='control'] - `'control'` is the
   *   original `mesh` channel (every pre-existing call site that never
   *   passes `opts` keeps using it, unchanged). `'bulk'` is the `mesh-bulk`
   *   channel, for large/chunked payloads. Falls back to `'control'` when
   *   the bulk channel doesn't exist or isn't open -- which is exactly what
   *   happens when the remote peer's build never created/sent one -- so
   *   traffic still gets there, just without a lane of its own, and no
   *   version negotiation is needed for an old peer and a new peer to
   *   interoperate.
   */
  send(data, { channel = 'control' } = {}) {
    if (!this.connected) throw new Error('Not connected');
    const dc = (channel === 'bulk' && this.#bulkChannel?.readyState === 'open')
      ? this.#bulkChannel
      : this.#dataChannel;
    if (!dc) throw new Error('Not connected');
    const wire = encodeWireData(data);
    if (this.#sendBuffer) this.#sendQueueFor(dc).send(wire);
    else dc.send(wire);
    this.#stats.messagesSent++;
    this.#stats.bytesOut += byteLength(wire);
  }

  /**
   * Frames accepted by `send()` and still held on this side because a data channel is above the
   * `sendBuffer` high-water mark. Always zero without the `sendBuffer` option.
   * @returns {{ frames: number, bytes: number }}
   */
  get queuedSends() {
    let frames = 0;
    let bytes = 0;
    for (const dc of [this.#dataChannel, this.#bulkChannel]) {
      const queue = dc && this.#sendQueues.get(dc);
      if (queue) { frames += queue.frames; bytes += queue.bytes; }
    }
    return { frames, bytes };
  }

  /** The send queue in front of a data channel (only used with the `sendBuffer` option). */
  #sendQueueFor(dc) {
    let queue = this.#sendQueues.get(dc);
    if (!queue) {
      queue = new DataChannelSendQueue(dc, this.#sendBuffer, { onError: (err) => this._fireEvent('error', err) });
      this.#sendQueues.set(dc, queue);
    }
    return queue;
  }

  /**
   * Close the peer connection. The state is `closed` and `close` is fired at once. The connection below stays until the peer has
   * let it go, or for 3 s, so that a lost packet does not leave the peer waiting for ICE to give up.
   * @returns {Promise<void>}
   */
  async close() {
    this.#state = 'closing';
    if (this.#dataChannel) {
      this.#closedChannels.add(this.#dataChannel);
      try { this.#dataChannel.close(); } catch (e) { silentCatch('websocket', 'this', e) }
    }
    if (this.#bulkChannel) {
      this.#closedChannels.add(this.#bulkChannel);
      try { this.#bulkChannel.close(); } catch (e) { silentCatch('websocket', 'this', e) }
    }
    this.#shutDown('was closed', true);
  }

  /**
   * Register an event listener.
   * @param {string} event - One of: 'open', 'message', 'close', 'error', 'ice-candidate'. A `close` callback gets
   *   `{ local }`: true when close() was called here, false when the peer closed or the connection failed.
   * @param {Function} cb
   */
  on(event, cb) {
    if (!RTC_EVENTS.includes(event)) throw new Error(`Unknown event: ${event}`);
    this.#callbacks[event].push(cb);
  }

  /**
   * Get transport statistics.
   * @returns {{ messagesSent: number, messagesReceived: number, bytesIn: number, bytesOut: number, iceState: string, iceConnectedMs?: number }}
   *   `iceConnectedMs`: after `handleOffer()`, how long it took until ICE was connected.
   */
  getStats() {
    // Read it here: ICE changes without a `connectionstatechange` too.
    return { ...this.#stats, iceState: this.#pc?.iceConnectionState || this.#stats.iceState };
  }

  /**
   * Serialize to a JSON-safe object.
   * @returns {object}
   */
  toJSON() {
    return {
      type: this.type,
      state: this.#state,
      localPodId: this.#localPodId,
      remotePodId: this.#remotePodId,
      stats: this.getStats(),
    };
  }

  // -- Internal --------------------------------------------------------------

  /**
   * Attach event listeners to a data channel.
   *
   * `kind` distinguishes the control channel, whose lifecycle drives this
   * transport's `state`, from the auxiliary bulk channel: losing the bulk
   * channel alone (close) degrades future `send({channel:'bulk'})` calls to
   * the control-channel fallback rather than closing an otherwise-healthy
   * transport -- the same state a peer that never had a bulk channel to
   * begin with looks like.
   *
   * Message delivery is identical for both kinds -- every 'message'
   * listener fires for a message from either channel -- which is also what
   * makes an OLDER, single-channel peer (as the answerer) work against this
   * one with no extra wiring: it attaches its own listener to each incoming
   * channel exactly the way this method does, and only ever changes which
   * one it treats as "the" channel to *send* on, so it still receives from
   * both. See webrtc.mjs's `#setupDataChannel()` for the identical reasoning
   * on the other WebRTC transport class in this package.
   *
   * @param {object} dc
   * @param {'control'|'bulk'} [kind='control']
   */
  _attachDataChannelListeners(dc, kind = 'control') {
    dc.addEventListener('open', () => {
      if (this.#closedChannels.has(dc)) return; // the connection stays for a moment, see close()
      if (kind === 'control' && this.#dataChannel === dc) this.#opened();
    });

    dc.addEventListener('message', (ev) => {
      if (this.#closedChannels.has(dc)) return;
      const data = ev.data;
      this.#stats.messagesReceived++;
      this.#stats.bytesIn += byteLength(data);
      this._fireEvent('message', data);
    });

    dc.addEventListener('close', () => {
      if (this.#closedChannels.has(dc)) return;
      if (kind === 'bulk') {
        if (this.#bulkChannel === dc) this.#bulkChannel = null;
        return;
      }
      if (this.#dataChannel !== dc) return; // of a connection that connect() has replaced
      if (this.#state !== 'closed' && this.#state !== 'closing') this.#shutDown('was closed');
    });
  }

  /**
   * Fire all callbacks for a given event.
   * @param {string} event
   * @param {*} [data]
   */
  _fireEvent(event, data) {
    for (const cb of this.#callbacks[event] || []) {
      try { cb(data); } catch (e) { silentCatch('websocket', 'swallow-listener-errors', e) }
    }
  }
}

// ---------------------------------------------------------------------------
// WebTransportTransport
// ---------------------------------------------------------------------------

/**
 * WebTransport (HTTP/3) based mesh transport.
 *
 * Uses datagrams for unreliable messaging and bidirectional streams
 * for reliable ordered communication. The WebTransport constructor
 * is injectable for testing.
 */
export class WebTransportTransport {
  /** @type {string} */
  #url;

  /** @type {object[]} */
  #serverCertificateHashes;

  /** @type {string} */
  #state = 'disconnected';

  /** @type {object|null} */
  #transport = null;

  /** @type {object|null} */
  #writer = null;

  /** @type {Function} */
  #WebTransportCtor;

  /** @type {{ open: Function[], message: Function[], close: Function[], error: Function[], stream: Function[] }} */
  #callbacks = { open: [], message: [], close: [], error: [], stream: [] };

  /** @type {{ messagesSent: number, messagesReceived: number, bytesIn: number, bytesOut: number, streams: number }} */
  #stats = { messagesSent: 0, messagesReceived: 0, bytesIn: 0, bytesOut: 0, streams: 0 };

  /**
   * @param {object} opts
   * @param {string} opts.url - WebTransport endpoint URL
   * @param {object[]} [opts.serverCertificateHashes] - Certificate hashes
   * @param {Function} [opts._WebTransport] - Injectable constructor
   */
  constructor(opts = {}) {
    if (!opts.url) throw new Error('url is required');
    this.#url = opts.url;
    this.#serverCertificateHashes = opts.serverCertificateHashes || [];
    this.#WebTransportCtor = opts._WebTransport || globalThis.WebTransport;
  }

  // -- Getters ---------------------------------------------------------------

  /** Transport type identifier. */
  get type() { return 'wsh-wt'; }

  /** Current connection state. */
  get state() { return this.#state; }

  /** True when transport is in 'connected' state. */
  get connected() { return this.#state === 'connected'; }

  /** WebTransport endpoint URL. */
  get url() { return this.#url; }

  // -- Public API ------------------------------------------------------------

  /**
   * Establish a WebTransport session.
   * @returns {Promise<void>}
   */
  async connect() {
    if (this.#state === 'connected' || this.#state === 'connecting') {
      throw new Error('Already connected or connecting');
    }
    this.#state = 'connecting';

    const opts = {};
    if (this.#serverCertificateHashes.length > 0) {
      opts.serverCertificateHashes = this.#serverCertificateHashes;
    }

    try {
      this.#transport = new this.#WebTransportCtor(this.#url, opts);
      await this.#transport.ready;
    } catch (err) {
      this.#state = 'disconnected';
      throw err;
    }

    this.#writer = this.#transport.datagrams.writable.getWriter();
    this.#state = 'connected';
    this._fireEvent('open');

    // Listen for session close
    this.#transport.closed.then(() => {
      if (this.#state !== 'closed' && this.#state !== 'closing') {
        this.#state = 'closed';
        this._fireEvent('close');
      }
    }).catch(() => {
      if (this.#state !== 'closed') {
        this.#state = 'closed';
        this._fireEvent('error', new Error('WebTransport session closed unexpectedly'));
        this._fireEvent('close');
      }
    });
  }

  /**
   * Send data via datagram.
   * @param {*} data
   * @returns {Promise<void>}
   */
  async send(data) {
    if (!this.connected) throw new Error('Not connected');
    const wire = encodeWireData(data);
    const encoded = typeof wire === 'string'
      ? new TextEncoder().encode(wire)
      : wire;
    await this.#writer.write(encoded);
    this.#stats.messagesSent++;
    this.#stats.bytesOut += byteLength(wire);
  }

  /**
   * Close the WebTransport session.
   * @returns {Promise<void>}
   */
  async close() {
    if (this.#state === 'closed' || this.#state === 'disconnected') return;
    this.#state = 'closing';
    if (this.#writer) {
      try { await this.#writer.close(); } catch (e) { silentCatch('websocket', 'this', e) }
    }
    if (this.#transport) {
      try { this.#transport.close(); } catch (e) { silentCatch('websocket', 'this', e) }
    }
    this.#state = 'closed';
    this._fireEvent('close');
  }

  /**
   * Create a new bidirectional stream.
   * @returns {Promise<{ readable: ReadableStream, writable: WritableStream }>}
   */
  async createStream() {
    if (!this.connected) throw new Error('Not connected');
    const stream = await this.#transport.createBidirectionalStream();
    this.#stats.streams++;
    this._fireEvent('stream', stream);
    return stream;
  }

  /**
   * Register an event listener.
   * @param {string} event - One of: 'open', 'message', 'close', 'error', 'stream'
   * @param {Function} cb
   */
  on(event, cb) {
    if (!WT_EVENTS.includes(event)) throw new Error(`Unknown event: ${event}`);
    this.#callbacks[event].push(cb);
  }

  /**
   * Get transport statistics.
   * @returns {{ messagesSent: number, messagesReceived: number, bytesIn: number, bytesOut: number, streams: number }}
   */
  getStats() {
    return { ...this.#stats };
  }

  /**
   * Serialize to a JSON-safe object.
   * @returns {object}
   */
  toJSON() {
    return {
      type: this.type,
      state: this.#state,
      url: this.#url,
      stats: this.getStats(),
    };
  }

  // -- Internal --------------------------------------------------------------

  /**
   * Fire all callbacks for a given event.
   * @param {string} event
   * @param {*} [data]
   */
  _fireEvent(event, data) {
    for (const cb of this.#callbacks[event] || []) {
      try { cb(data); } catch (e) { silentCatch('websocket', 'swallow-listener-errors', e) }
    }
  }
}

// ---------------------------------------------------------------------------
// NATTraversal
// ---------------------------------------------------------------------------

/**
 * NAT traversal helper.
 *
 * Provides STUN/TURN server configuration and NAT type detection
 * heuristics for WebRTC connectivity.
 */
export class NATTraversal {
  /** @type {string[]} */
  #stunServers;

  /** @type {object[]} */
  #turnServers;

  /** @type {string} */
  #natType = 'unknown';

  /**
   * @param {object} [opts]
   * @param {string[]} [opts.stunServers] - STUN server URLs. Defaults to none:
   *   host candidates suffice on a LAN, and contacting a public STUN server
   *   discloses this device's public IP to a third party.
   * @param {object[]} [opts.turnServers] - TURN server configs with urls, username, credential
   */
  constructor(opts = {}) {
    // Default to no STUN. Host candidates alone connect two peers on the same
    // LAN, and a STUN binding request discloses this device's public IP to
    // whoever runs the server. Callers who need reflexive candidates pass
    // stunServers explicitly.
    this.#stunServers = opts.stunServers || [];
    this.#turnServers = opts.turnServers || [];
  }

  /**
   * Attempt to determine the public address using STUN.
   *
   * In a browser environment this would use an RTCPeerConnection to
   * gather reflexive candidates. Returns a placeholder when unavailable.
   *
   * @returns {Promise<{ address: string, port: number, type: string }>}
   */
  async getPublicAddress() {
    // In a real implementation, we would create an RTCPeerConnection,
    // gather candidates, and parse the srflx candidate. For now, return
    // a placeholder indicating the API shape.
    return { address: '0.0.0.0', port: 0, type: 'unknown' };
  }

  /**
   * Request a TURN relay allocation.
   *
   * In a real implementation this would use the TURN protocol to
   * allocate a relay address. Returns a placeholder.
   *
   * @param {object} turnServer - { urls, username, credential }
   * @returns {Promise<{ relayAddress: string, relayPort: number, lifetime: number }>}
   */
  async createRelayAllocation(turnServer) {
    return {
      relayAddress: '0.0.0.0',
      relayPort: 0,
      lifetime: 600,
    };
  }

  /**
   * Get the detected NAT type.
   *
   * @returns {'full-cone'|'restricted'|'port-restricted'|'symmetric'|'unknown'}
   */
  getNATType() {
    return this.#natType;
  }

  /**
   * Format ICE servers for RTCConfiguration.
   *
   * @returns {Array<{ urls: string|string[], username?: string, credential?: string }>}
   */
  getIceServers() {
    const servers = [];
    for (const stun of this.#stunServers) {
      servers.push({ urls: stun });
    }
    for (const turn of this.#turnServers) {
      servers.push({
        urls: turn.urls,
        username: turn.username,
        credential: turn.credential,
      });
    }
    return servers;
  }
}

// ---------------------------------------------------------------------------
// TransportFactory
// ---------------------------------------------------------------------------

/**
 * Factory for creating transport instances.
 *
 * Detects browser support for each transport type and provides a
 * negotiation method that tries transports in preference order.
 */
export class TransportFactory {
  /** @type {string[]} */
  #preferredOrder;

  /** @type {NATTraversal|null} */
  #natTraversal;

  /** @type {'all'|'relay'|undefined} */
  #iceTransportPolicy;

  /** @type {boolean|undefined} */
  #closeOnPageHide;

  /** @type {Function|null} */
  #WebSocketCtor;

  /** @type {Function|null} */
  #RTCPeerConnectionCtor;

  /** @type {Function|null} */
  #WebTransportCtor;

  /**
   * @param {object} [opts]
   * @param {string[]} [opts.preferredOrder] - Transport preference order
   * @param {NATTraversal} [opts.natTraversal] - NAT traversal helper
   * @param {'all'|'relay'} [opts.iceTransportPolicy] - Default `iceTransportPolicy`
   *   for every `'webrtc'` transport this factory creates (a per-call
   *   `opts.iceTransportPolicy` overrides it). `'relay'` = TURN-only, see
   *   {@link WebRTCTransport}.
   * @param {boolean} [opts.closeOnPageHide=true] - The same for its `closeOnPageHide`.
   * @param {Function} [opts._WebSocket] - Injectable WebSocket constructor
   * @param {Function} [opts._RTCPeerConnection] - Injectable RTCPeerConnection constructor
   * @param {Function} [opts._WebTransport] - Injectable WebTransport constructor
   */
  constructor(opts = {}) {
    this.#preferredOrder = opts.preferredOrder || ['webrtc', 'wsh-wt', 'wsh-ws'];
    this.#natTraversal = opts.natTraversal || null;
    this.#iceTransportPolicy = opts.iceTransportPolicy;
    this.#closeOnPageHide = opts.closeOnPageHide;
    this.#WebSocketCtor = opts._WebSocket !== undefined ? opts._WebSocket : (globalThis.WebSocket || null);
    this.#RTCPeerConnectionCtor = opts._RTCPeerConnection !== undefined ? opts._RTCPeerConnection : (globalThis.RTCPeerConnection || null);
    this.#WebTransportCtor = opts._WebTransport !== undefined ? opts._WebTransport : (globalThis.WebTransport || null);
  }

  /** Current preferred transport order (copy). */
  get preferredOrder() {
    return [...this.#preferredOrder];
  }

  /**
   * Create a transport instance of the specified type.
   *
   * @param {string} type - 'webrtc', 'wsh-wt', or 'wsh-ws'
   * @param {object} opts - Options passed to the transport constructor
   * @returns {Promise<WebSocketTransport|WebRTCTransport|WebTransportTransport>}
   */
  async create(type, opts) {
    switch (type) {
      case 'wsh-ws':
        return new WebSocketTransport({
          ...opts,
          _WebSocket: this.#WebSocketCtor,
        });
      case 'webrtc':
        return new WebRTCTransport({
          ...opts,
          iceTransportPolicy: opts?.iceTransportPolicy ?? this.#iceTransportPolicy,
          closeOnPageHide: opts?.closeOnPageHide ?? this.#closeOnPageHide,
          _RTCPeerConnection: this.#RTCPeerConnectionCtor,
        });
      case 'wsh-wt':
        return new WebTransportTransport({
          ...opts,
          _WebTransport: this.#WebTransportCtor,
        });
      case 'wsh': {
        // The sealed wsh peer link: `{ links: WshPeerLinks, peerPodId }`. Not
        // part of getSupportedTypes()/negotiate(): it is only ever asked for.
        if (!opts?.links || !opts?.peerPodId) throw new Error("create('wsh') needs { links, peerPodId }");
        // `links.link()` builds the `WshLink`; this file imports nothing from the wsh modules, so a
        // browser build of the main entry never reaches `@johnhenry/wsh`.
        if (typeof opts.links.link !== 'function') throw new Error("create('wsh'): links must be a WshPeerLinks");
        return opts.links.link(opts.peerPodId);
      }
      default:
        throw new Error(`Unknown transport type: ${type}`);
    }
  }

  /**
   * Detect which transport types are supported in the current
   * environment.
   *
   * @returns {string[]}
   */
  getSupportedTypes() {
    const types = [];
    if (this.#RTCPeerConnectionCtor) types.push('webrtc');
    if (this.#WebTransportCtor) types.push('wsh-wt');
    if (this.#WebSocketCtor) types.push('wsh-ws');
    return types;
  }

  /**
   * Negotiate the best transport for a peer pair.
   *
   * Tries each transport type in preference order. Returns the first
   * successfully created (but not yet connected) transport.
   *
   * @param {string} localPodId
   * @param {string} remotePodId
   * @param {object} signaler
   * @param {object} endpointOpts - Map of type -> constructor options
   * @returns {Promise<WebSocketTransport|WebRTCTransport|WebTransportTransport>}
   */
  async negotiate(localPodId, remotePodId, signaler, endpointOpts = {}) {
    const errors = [];
    const supported = this.getSupportedTypes();

    for (const type of this.#preferredOrder) {
      if (!supported.includes(type)) continue;
      const opts = endpointOpts[type];
      if (!opts) continue;

      try {
        const transport = await this.create(type, {
          ...opts,
          signaler,
          localPodId,
          remotePodId,
        });
        return transport;
      } catch (e) {
        errors.push({ type, error: e.message });
      }
    }
    throw new Error(`All transports failed: ${JSON.stringify(errors)}`);
  }
}

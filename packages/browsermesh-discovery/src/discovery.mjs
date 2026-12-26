import { silentCatch } from './silent-catch.mjs'
import { DEFAULT_TTL_MS, validTtl, withReceivedTtl } from './received-ttl.mjs';
import { timerMs } from './internal/timer-ms.mjs';
/**
 * discovery.mjs -- Peer discovery and service directory for BrowserMesh.
 *
 * Provides multi-strategy peer discovery (BroadcastChannel, relay, manual) and
 * a local service directory with svc:// URI routing for the mesh network.
 *
 * DiscoveryRecord represents a discovered peer with TTL-based expiration.
 * DiscoveryStrategy is the abstract base for pluggable discovery backends.
 * BroadcastChannelStrategy discovers peers in same-origin tabs via BroadcastChannel.
 * RelayStrategy discovers peers via a relay/signaling server.
 * ManualStrategy allows explicit peer addition and removal.
 * DiscoveryManager orchestrates multiple strategies with periodic announce/prune.
 * ServiceEndpoint describes a svc:// service offered by a pod.
 * ServiceDirectory manages local and remote service registrations with URI lookup.
 *
 * No browser-only imports at module level.
 *
 * Run tests:
 *   cd packages/browsermesh-discovery && node --import ./test/_setup-globals.mjs --test test/discovery.test.mjs
 */

// ---------------------------------------------------------------------------
// Wire Constants
// ---------------------------------------------------------------------------

/** Discovery announcement message type. */
export const DISCOVERY_ANNOUNCE = 0xC0;

/** Discovery query message type. */
export const DISCOVERY_QUERY = 0xC1;

/** Discovery response message type. */
export const DISCOVERY_RESPONSE = 0xC2;

/** Discovery goodbye (peer departure) message type. */
export const DISCOVERY_GOODBYE = 0xC3;

/** Service registration message type. */
export const SVC_REGISTER = 0xC4;

/** Service lookup message type. */
export const SVC_LOOKUP = 0xC5;

/** SharedWorker relay register message type. */
export const RELAY_REGISTER = 0x96;

/** SharedWorker relay query message type. */
export const RELAY_QUERY = 0x97;

// ---------------------------------------------------------------------------
// PEER_TYPE — taxonomy
// ---------------------------------------------------------------------------

/**
 * Canonical peer type taxonomy.
 *
 * - `chat`       — Standard agent peer offering conversational chat.
 * - `runtime`    — Hosts a remote-runtime endpoint (wsh server, exec
 *                  capable). Routing prefers these for code/file ops.
 * - `host-shell` — A fixed host shell (e.g. browser tab acting as a
 *                  stationary backplane); accepts inbound `wsh` sessions.
 * - `vm-compute` — VM-backed compute peer (v86/WebVM); routing target for
 *                  long-running compute jobs that need a real OS.
 * - `unknown`    — Default for older peers without a `peerType` field.
 *
 * @readonly
 */
export const PEER_TYPE = Object.freeze({
  CHAT: 'chat',
  RUNTIME: 'runtime',
  HOST_SHELL: 'host-shell',
  VM_COMPUTE: 'vm-compute',
  UNKNOWN: 'unknown',
});

/** @type {ReadonlySet<string>} Valid peer-type values. */
export const PEER_TYPES = new Set(Object.values(PEER_TYPE));

// ---------------------------------------------------------------------------
// DiscoveryRecord
// ---------------------------------------------------------------------------

/**
 * Represents a discovered peer in the mesh network.
 */
export class DiscoveryRecord {
  /**
   * @param {object} opts
   * @param {string} opts.podId          - Unique pod identifier
   * @param {string} [opts.label]        - Human-readable label
   * @param {string} [opts.endpoint]     - Connection endpoint (URL)
   * @param {string} [opts.transport]    - Transport protocol name
   * @param {string[]} [opts.capabilities] - List of capability tags
   * @param {object} [opts.metadata]     - Arbitrary metadata
   * @param {number} [opts.ttl]          - Time-to-live in ms (default 30000, also for a value that is
   *   not a number of 0 or more). On a record received from another peer it counts as 24 hours at most.
   * @param {number} [opts.discoveredAt] - When this device last heard from the peer (ms, its own clock)
   * @param {string} [opts.source]       - Discovery source strategy type
   * @param {string} [opts.peerType]     - Canonical peer type (see PEER_TYPE).
   *   Unknown values are accepted but normalised to `'unknown'` to keep the
   *   wire format forward-compatible with future taxonomies.
   */
  constructor({
    podId,
    label = null,
    endpoint = null,
    transport = null,
    capabilities = [],
    metadata = {},
    ttl = DEFAULT_TTL_MS,
    discoveredAt,
    source = null,
    peerType = PEER_TYPE.UNKNOWN,
  }) {
    if (!podId || typeof podId !== 'string') {
      throw new Error('podId is required and must be a non-empty string');
    }
    this.podId = podId;
    this.label = label;
    this.endpoint = endpoint;
    this.transport = transport;
    this.capabilities = [...capabilities];
    this.metadata = { ...metadata };
    this.ttl = validTtl(ttl);
    this.discoveredAt = discoveredAt ?? Date.now();
    this.source = source;
    this.peerType = PEER_TYPES.has(peerType) ? peerType : PEER_TYPE.UNKNOWN;
  }

  /**
   * Check whether this record has expired.
   *
   * @param {number} [now=Date.now()] - Current timestamp in ms
   * @returns {boolean}
   */
  isExpired(now = Date.now()) {
    return now >= this.discoveredAt + this.ttl;
  }

  /**
   * Check whether this record matches a filter.
   *
   * @param {object} [filter]
   * @param {string[]} [filter.capabilities] - Required capabilities
   * @param {string|string[]} [filter.peerType] - Required peer type(s)
   * @returns {boolean}
   */
  matchesFilter(filter) {
    if (!filter) return true;
    if (filter.capabilities) {
      for (const cap of filter.capabilities) {
        if (!this.capabilities.includes(cap)) return false;
      }
    }
    if (filter.peerType) {
      const allowed = Array.isArray(filter.peerType) ? filter.peerType : [filter.peerType];
      if (!allowed.includes(this.peerType)) return false;
    }
    return true;
  }

  /**
   * Serialize to a JSON-safe object.
   * @returns {object}
   */
  toJSON() {
    return {
      podId: this.podId,
      label: this.label,
      endpoint: this.endpoint,
      transport: this.transport,
      capabilities: [...this.capabilities],
      metadata: { ...this.metadata },
      ttl: this.ttl,
      discoveredAt: this.discoveredAt,
      source: this.source,
      peerType: this.peerType,
    };
  }

  /**
   * Re-hydrate from a plain object.
   * @param {object} data
   * @returns {DiscoveryRecord}
   */
  static fromJSON(data) {
    return new DiscoveryRecord(data);
  }
}

// ---------------------------------------------------------------------------
// Freshness of a record
// ---------------------------------------------------------------------------
//
// A record lives for `ttl` after `discoveredAt`, and `isExpired()` reads this
// device's clock. So `discoveredAt` has to be the time THIS side last heard from
// the peer. On the wire the field is the sender's clock and only says which of
// two announcements of one peer is the newer one.

/** How long the newest announcement of a peer is remembered after it arrived. */
const HEARD_MEMORY_MS = 10 * 60_000;

/** An announcement from further ahead than this counts, but is not remembered: every later one would look old. */
const MAX_AHEAD_MS = 24 * 60 * 60_000;

/**
 * Remembers the newest announcement of each peer, so that an old one that
 * arrives again does not count as a sign of life. The sender's clock is only
 * compared with itself. The memory is bounded: a peer that restarts after its
 * clock was set back is refused for HEARD_MEMORY_MS at most.
 */
class HeardAnnouncements {
  /** @type {Map<string, {sentAt: number, at: number}>} */
  #heard = new Map();

  /**
   * @param {string} podId
   * @param {*} sentAt - `discoveredAt` as it was sent
   * @returns {boolean} false if this announcement, or a newer one, was heard before
   */
  isNew(podId, sentAt) {
    const now = Date.now();
    for (const [id, { at }] of this.#heard) {
      if (Math.abs(now - at) < HEARD_MEMORY_MS) break; // oldest first; one from the future: this clock was set back
      this.#heard.delete(id);
    }
    if (!Number.isFinite(sentAt) || sentAt > now + MAX_AHEAD_MS) return true; // nothing to compare
    if (sentAt <= this.#heard.get(podId)?.sentAt) return false;
    this.#heard.delete(podId);
    this.#heard.set(podId, { sentAt, at: now });
    return true;
  }
}

/**
 * A record for a peer that something else than announcements shows to be there:
 * a relay's member list, an open connection. It does not expire until `leave()`
 * is called, and lives for its ttl from then on.
 *
 * @param {object} fields - As for `DiscoveryRecord`
 * @returns {{record: DiscoveryRecord, present: boolean, leave: () => void, join: () => void}}
 */
function presence(fields) {
  const record = new DiscoveryRecord(fields);
  let at = record.discoveredAt;
  const entry = {
    record,
    present: true,
    leave() {
      if (entry.present) at = Date.now();
      entry.present = false;
    },
    join() { entry.present = true; },
  };
  Object.defineProperty(record, 'discoveredAt', {
    configurable: true,
    enumerable: true,
    get: () => (entry.present ? Date.now() : at),
    set: (value) => { at = value; },
  });
  return entry;
}

// ---------------------------------------------------------------------------
// DiscoveryStrategy (abstract base)
// ---------------------------------------------------------------------------

/**
 * Abstract base class for discovery backends.
 * Subclasses must implement start(), stop(), announce(), and query().
 */
export class DiscoveryStrategy {
  /** @type {string} */
  #type;

  /** @type {boolean} */
  #active = false;

  /** @type {Function[]} */
  #discoveredCallbacks = [];

  /**
   * @param {object} opts
   * @param {string} opts.type - Strategy type identifier (e.g., 'broadcast', 'relay', 'manual')
   */
  constructor({ type }) {
    if (!type || typeof type !== 'string') {
      throw new Error('type is required and must be a non-empty string');
    }
    this.#type = type;
  }

  /** @returns {string} Strategy type identifier */
  get type() {
    return this.#type;
  }

  /** @returns {boolean} Whether the strategy is currently active */
  get active() {
    return this.#active;
  }

  /** @param {boolean} value */
  set _active(value) {
    this.#active = value;
  }

  /**
   * Register a callback for when a peer is discovered.
   * @param {Function} cb - Callback receiving a DiscoveryRecord
   */
  onDiscovered(cb) {
    this.#discoveredCallbacks.push(cb);
  }

  /**
   * Fire all discovered callbacks.
   * @param {DiscoveryRecord} record
   * @protected
   */
  _fireDiscovered(record) {
    for (const cb of this.#discoveredCallbacks) {
      cb(record);
    }
  }

  /**
   * Start the discovery strategy.
   * @abstract
   * @returns {Promise<void>}
   */
  async start() {
    throw new Error('start() must be implemented by subclass');
  }

  /**
   * Stop the discovery strategy.
   * @abstract
   * @returns {Promise<void>}
   */
  async stop() {
    throw new Error('stop() must be implemented by subclass');
  }

  /**
   * The record this strategy holds for a peer that is there now, without asking
   * anybody. A `DiscoveryManager` looks here before it reports a peer as lost
   * because the record of another strategy expired. A strategy that does not
   * implement it has no say in that.
   * @param {string} podId
   * @returns {DiscoveryRecord|null}
   * @protected
   */
  _current(podId) {
    return null;
  }

  /**
   * Announce a local record to peers.
   * @abstract
   * @param {DiscoveryRecord} record
   * @returns {Promise<void>}
   */
  async announce(record) {
    throw new Error('announce() must be implemented by subclass');
  }

  /**
   * Query for discovered peers, optionally filtered.
   * @abstract
   * @param {object} [filter]
   * @returns {Promise<DiscoveryRecord[]>}
   */
  async query(filter) {
    throw new Error('query() must be implemented by subclass');
  }
}

// ---------------------------------------------------------------------------
// BroadcastChannelStrategy
// ---------------------------------------------------------------------------

/**
 * Discovers peers in same-origin browser tabs using BroadcastChannel.
 */
export class BroadcastChannelStrategy extends DiscoveryStrategy {
  /** @type {string} */
  #channelName;

  /** @type {BroadcastChannel|null} */
  #channel = null;

  /** @type {Map<string, DiscoveryRecord>} */
  #peers = new Map();

  #heard = new HeardAnnouncements();

  /** @type {number} Time in the last announcement made here */
  #announcedAt = 0;

  /**
   * @param {object} [opts]
   * @param {string} [opts.channelName='mesh-discovery'] - BroadcastChannel name
   */
  constructor({ channelName = 'mesh-discovery' } = {}) {
    super({ type: 'broadcast' });
    this.#channelName = channelName;
  }

  /**
   * Start listening on the BroadcastChannel.
   * @returns {Promise<void>}
   */
  async start() {
    if (this.active) return;
    this.#channel = new BroadcastChannel(this.#channelName);
    this.#channel.onmessage = (event) => {
      this.#handleMessage(event.data);
    };
    this._active = true;
  }

  /**
   * Stop listening and close the channel.
   * @returns {Promise<void>}
   */
  async stop() {
    if (!this.active) return;
    if (this.#channel) {
      this.#channel.close();
      this.#channel = null;
    }
    this._active = false;
  }

  /**
   * Announce a record to all tabs on the same BroadcastChannel.
   * @param {DiscoveryRecord} record
   * @returns {Promise<void>}
   */
  async announce(record) {
    if (this.#channel) {
      // Later than the one before even if the clock was set back, or it would not count.
      this.#announcedAt = Math.max(Date.now(), this.#announcedAt + 1);
      this.#channel.postMessage({
        type: DISCOVERY_ANNOUNCE,
        record: { ...record.toJSON(), discoveredAt: this.#announcedAt },
      });
    }
  }

  _current(podId) {
    const record = this.#peers.get(podId);
    return record && !record.isExpired() ? record : null;
  }

  /**
   * Query for peers discovered via BroadcastChannel.
   * Posts a query and returns currently known peers.
   *
   * @param {object} [filter]
   * @returns {Promise<DiscoveryRecord[]>}
   */
  async query(filter) {
    if (this.#channel) {
      this.#channel.postMessage({ type: DISCOVERY_QUERY, filter });
    }
    const results = [];
    for (const record of this.#peers.values()) {
      if (!record.isExpired() && record.matchesFilter(filter)) {
        results.push(record);
      }
    }
    return results;
  }

  /**
   * Handle an incoming BroadcastChannel message.
   * @param {object} data
   * @private
   */
  #handleMessage(data) {
    if (!data || typeof data !== 'object') return;

    if ((data.type === DISCOVERY_ANNOUNCE || data.type === DISCOVERY_RESPONSE) && data.record) {
      const record = DiscoveryRecord.fromJSON(withReceivedTtl(data.record));
      if (!this.#heard.isNew(record.podId, data.record.discoveredAt)) return;
      record.discoveredAt = Date.now();
      record.source = 'broadcast';
      this.#peers.set(record.podId, record);
      this._fireDiscovered(record);
    } else if (data.type === DISCOVERY_GOODBYE && data.podId) {
      this.#peers.delete(data.podId);
    }
  }
}

// ---------------------------------------------------------------------------
// RelayStrategy
// ---------------------------------------------------------------------------

/**
 * Discovers peers via a relay/signaling server.
 */
export class RelayStrategy extends DiscoveryStrategy {
  /** @type {string} */
  #relayUrl;

  /** @type {string} */
  #podId;

  /** @type {Map<string, ReturnType<typeof presence>>} Members of the relay, by podId */
  #peers = new Map();

  /** @type {Function|null} */
  #signFn;

  /**
   * @param {object} opts
   * @param {string} opts.relayUrl - URL of the relay/signaling server
   * @param {string} opts.podId    - Local pod identifier for registration
   * @param {Function} [opts.signFn] - Optional async (podId) => { pubKey, signature }
   */
  constructor({ relayUrl, podId, signFn }) {
    super({ type: 'relay' });
    if (!relayUrl || typeof relayUrl !== 'string') {
      throw new Error('relayUrl is required and must be a non-empty string');
    }
    if (!podId || typeof podId !== 'string') {
      throw new Error('podId is required and must be a non-empty string');
    }
    this.#relayUrl = relayUrl;
    this.#podId = podId;
    this.#signFn = signFn ?? null;
  }

  /** @type {WebSocket|null} */
  #ws = null;

  /** @type {number|null} */
  #reconnectTimer = null;

  /**
   * Connect to the relay/signaling server and start listening for peers.
   * Automatically reconnects on disconnect while active.
   * @returns {Promise<void>}
   */
  async start() {
    if (this.active) return;
    this._active = true;
    await this.#connect();
  }

  /**
   * Close the WebSocket and stop listening.
   * @returns {Promise<void>}
   */
  async stop() {
    if (!this.active) return;
    this._active = false;
    clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = null;
    if (this.#ws) {
      this.#ws.onclose = null; // prevent reconnect
      this.#ws.close(1000, 'strategy stopped');
      this.#ws = null;
    }
    for (const peer of this.#peers.values()) peer.leave();
    this.#peers.clear();
  }

  /**
   * Announce a discovery record to the relay server.
   * The signaling server broadcasts our presence to other peers on registration,
   * so this sends a lightweight announce if the connection is open.
   * @param {DiscoveryRecord} record
   * @returns {Promise<void>}
   */
  async announce(record) {
    if (this.#ws && this.#ws.readyState === 1) {
      this.#ws.send(JSON.stringify({
        type: 'signal',
        target: '__broadcast__',
        data: { type: 'discovery-announce', record: record.toJSON?.() ?? record },
      }));
    }
  }

  _current(podId) {
    const record = this.#peers.get(podId)?.record;
    return record && !record.isExpired() ? record : null;
  }

  /**
   * Query cached peers matching an optional filter.
   * @param {object} [filter]
   * @returns {Promise<DiscoveryRecord[]>}
   */
  async query(filter) {
    const results = [];
    for (const { record } of this.#peers.values()) {
      if (!record.isExpired() && record.matchesFilter(filter)) {
        results.push(record);
      }
    }
    return results;
  }

  // ── Internal ──────────────────────────────────────────────────────

  /** Open WebSocket, register, and wire message handlers. */
  async #connect() {
    if (!this.active) return;

    try {
      const WS = globalThis.WebSocket;
      if (!WS) throw new Error('WebSocket not available');
      const ws = new WS(this.#relayUrl);
      this.#ws = ws;

      await new Promise((resolve, reject) => {
        const timeoutId = setTimeout(() => reject(new Error('WebSocket connection timeout')), 10000);
        ws.onopen = async () => {
          try {
            const regMsg = { type: 'register', podId: this.#podId };
            if (this.#signFn) {
              const { pubKey, signature } = await this.#signFn(this.#podId);
              regMsg.pubKey = pubKey;
              regMsg.signature = signature;
            }
            ws.send(JSON.stringify(regMsg));
            clearTimeout(timeoutId);
            resolve();
          } catch (err) {
            clearTimeout(timeoutId);
            reject(err);
          }
        };
        ws.onerror = () => {
          clearTimeout(timeoutId);
          reject(new Error('WebSocket connection failed'));
        };
      });

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data);
          this.#handleMessage(msg);
        } catch (e) { silentCatch('discovery', 'ignore-malformed', e) }
      };

      ws.onclose = () => {
        this.#ws = null;
        // Nobody says who leaves from here on.
        for (const peer of this.#peers.values()) peer.leave();
        // Auto-reconnect after 3s if still active
        if (this.active) {
          this.#reconnectTimer = setTimeout(() => this.#connect(), 3000);
        }
      };
    } catch {
      // Retry after 5s on connection failure
      if (this.active) {
        this.#reconnectTimer = setTimeout(() => this.#connect(), 5000);
      }
    }
  }

  /** Handle incoming signaling messages and fire discovery callbacks. */
  #handleMessage(msg) {
    if (msg.type === 'peers' && Array.isArray(msg.peers)) {
      // Full peer list from server — sync our cache
      const listed = new Set(msg.peers);
      for (const podId of this.#peers.keys()) {
        if (!listed.has(podId)) this.#left(podId);
      }
      for (const podId of listed) this.#joined(podId);
    }

    if (msg.type === 'peer-joined') this.#joined(msg.podId);

    if (msg.type === 'peer-left') this.#left(msg.podId);
  }

  /** The relay says `podId` is connected: it is there until the relay says it left. */
  #joined(podId) {
    if (!podId || typeof podId !== 'string' || podId === this.#podId) return;
    const known = this.#peers.get(podId);
    if (known && !known.record.isExpired()) {
      known.join();
      return;
    }
    const peer = presence({
      podId,
      label: podId.slice(0, 8),
      transport: 'relay',
      source: 'relay',
    });
    this.#peers.set(podId, peer);
    this._fireDiscovered(peer.record);
  }

  #left(podId) {
    this.#peers.get(podId)?.leave(); // a DiscoveryManager holds the record too
    this.#peers.delete(podId);
  }
}

// ---------------------------------------------------------------------------
// ManualStrategy
// ---------------------------------------------------------------------------

/**
 * Allows explicit manual peer addition and removal. A peer is there until
 * `removePeer()`: its `ttl` is not looked at, since nobody announces it.
 */
export class ManualStrategy extends DiscoveryStrategy {
  /** @type {Map<string, DiscoveryRecord>} */
  #peers = new Map();

  /**
   * @param {object} [opts]
   */
  constructor(opts = {}) {
    super({ type: 'manual' });
  }

  /**
   * Start the manual strategy (no-op but marks active).
   * @returns {Promise<void>}
   */
  async start() {
    this._active = true;
  }

  /**
   * Stop the manual strategy.
   * @returns {Promise<void>}
   */
  async stop() {
    this._active = false;
  }

  /**
   * Announce is a no-op for manual strategy.
   * @param {DiscoveryRecord} record
   * @returns {Promise<void>}
   */
  async announce(record) {
    // No-op for manual strategy
  }

  /**
   * Add a peer record manually.
   * @param {DiscoveryRecord} record
   */
  addPeer(record) {
    this.#peers.set(record.podId, record);
    this._fireDiscovered(record);
  }

  /**
   * Remove a manually added peer.
   * @param {string} podId
   * @returns {boolean} true if the peer existed
   */
  removePeer(podId) {
    return this.#peers.delete(podId);
  }

  _current(podId) {
    const record = this.#peers.get(podId);
    return record && !record.isExpired() ? record : null;
  }

  /**
   * Query all manually added peers, optionally filtered.
   * @param {object} [filter]
   * @returns {DiscoveryRecord[]}
   */
  query(filter) {
    const results = [];
    for (const record of this.#peers.values()) {
      if (record.matchesFilter(filter)) {
        results.push(record);
      }
    }
    return results;
  }
}

// ---------------------------------------------------------------------------
// PexStrategy — Peer Exchange
// ---------------------------------------------------------------------------

/**
 * Discovers peers by exchanging peer lists with directly connected peers.
 *
 * When a new peer connects, both sides exchange their known peer lists.
 * This reduces dependency on the signaling server — peers can discover
 * each other transitively through the mesh itself.
 *
 * A directly connected peer is there until `removePeer()`. Any other lives for
 * three exchange intervals (30 s at least) after somebody was last connected to
 * it: a list carries for each peer how long ago that was, so that two peers that
 * tell each other about a third one do not keep it alive. A release that does
 * not send these ages only makes a peer known, once.
 *
 * Usage:
 *   const pex = new PexStrategy({ localId: podId })
 *   discoveryManager.addStrategy(pex)
 *   // When a WebRTC peer connects:
 *   pex.addPeer(remotePodId, sendFn)
 *   // When a WebRTC message arrives with type PEX_EXCHANGE:
 *   pex.handleMessage(fromPodId, msg)
 */
export class PexStrategy extends DiscoveryStrategy {
  /** @type {string} */
  #localId;

  /** @type {Map<string, ReturnType<typeof presence>>} */
  #peers = new Map();

  /** @type {Set<string>} Peers that a list without ages made known: no such list does it again. */
  #toldWithoutAge = new Set();

  /** @type {Map<string, function>} podId -> sendFn */
  #transports = new Map();

  /** @type {number} */
  #exchangeIntervalMs;

  /** @type {*} */
  #timer = null;

  /**
   * @param {object} opts
   * @param {string} opts.localId - Local pod identifier
   * @param {number} [opts.exchangeIntervalMs=30000] - Periodic exchange interval
   */
  constructor({ localId, exchangeIntervalMs = 30000 }) {
    super({ type: 'pex' });
    if (!localId || typeof localId !== 'string') {
      throw new Error('localId is required and must be a non-empty string');
    }
    this.#localId = localId;
    this.#exchangeIntervalMs = exchangeIntervalMs;
  }

  /**
   * Start periodic peer exchange.
   * @returns {Promise<void>}
   */
  async start() {
    if (this.active) return;
    this._active = true;
    this.#timer = setInterval(() => this.#exchangeAll(), timerMs(this.#exchangeIntervalMs));
  }

  /**
   * Stop periodic exchange and clear state.
   * @returns {Promise<void>}
   */
  async stop() {
    if (!this.active) return;
    this._active = false;
    clearInterval(this.#timer);
    this.#timer = null;
    this.#transports.clear();
    for (const peer of this.#peers.values()) peer.leave();
    this.#peers.clear();
    this.#toldWithoutAge.clear();
  }

  /**
   * Announce is a no-op for PEX — peers are announced via exchange.
   * @param {DiscoveryRecord} _record
   * @returns {Promise<void>}
   */
  async announce(_record) { /* no-op */ }

  _current(podId) {
    const record = this.#peers.get(podId)?.record;
    return record && !record.isExpired() ? record : null;
  }

  /**
   * Return cached peers matching an optional filter.
   * @param {object} [filter]
   * @returns {Promise<DiscoveryRecord[]>}
   */
  async query(filter) {
    const results = [];
    for (const { record } of this.#peers.values()) {
      if (!record.isExpired() && record.matchesFilter(filter)) {
        results.push(record);
      }
    }
    return results;
  }

  /**
   * Register a directly connected peer and immediately exchange peer lists.
   *
   * @param {string} podId - Remote peer's pod identifier
   * @param {function} sendFn - (msg: object) => void — sends to this peer
   */
  addPeer(podId, sendFn) {
    if (podId === this.#localId) return;
    this.#transports.set(podId, sendFn);

    // Add as a discovered peer if not already known
    const known = this.#live(podId);
    if (known) known.join();
    else this.#learn(podId);

    // Immediately send our peer list to the new peer
    this.#sendExchange(podId);
  }

  /**
   * Remove a disconnected peer's transport.
   *
   * @param {string} podId
   */
  removePeer(podId) {
    this.#transports.delete(podId);
    this.#peers.get(podId)?.leave();
  }

  /**
   * Handle an incoming PEX exchange message from a remote peer.
   * Creates DiscoveryRecords for any unknown peers and fires callbacks.
   *
   * @param {string} fromPodId
   * @param {object} msg - { type: 'pex-exchange', peers: string[], ages?: number[] }, `ages[i]` in ms
   */
  handleMessage(fromPodId, msg) {
    if (msg.type !== 'pex-exchange' || !Array.isArray(msg.peers)) return;

    for (const [i, podId] of msg.peers.entries()) {
      if (!podId || typeof podId !== 'string' || podId === this.#localId) continue;
      const age = msg.ages?.[i];
      const known = this.#live(podId);
      if (typeof age !== 'number') {
        // An earlier release: it lists a peer for good, also one that is gone.
        if (!known && !this.#toldWithoutAge.has(podId)) this.#learn(podId, 0);
        this.#toldWithoutAge.add(podId);
      } else if (age >= 0 && age < this.#ttl) {
        if (!known) this.#learn(podId, age);
        else if (!known.present) known.record.discoveredAt = Math.max(known.record.discoveredAt, Date.now() - age);
      }
    }
  }

  /** @returns {string[]} List of known peer IDs */
  knownPeers() {
    return [...this.#peers.keys()].filter((podId) => this.#live(podId));
  }

  /** @returns {number} Number of peers with active transports */
  get connectedCount() {
    return this.#transports.size;
  }

  // ── Internal ──────────────────────────────────────────────────────

  /** @returns {number} ms that a peer nobody is connected to stays known; an exchange may be late or lost */
  get #ttl() {
    return Math.max(30_000, 3 * this.#exchangeIntervalMs);
  }

  /** The entry of a peer that has not expired. An expired one is forgotten. */
  #live(podId) {
    const peer = this.#peers.get(podId);
    if (!peer?.record.isExpired()) return peer;
    this.#peers.delete(podId);
    return undefined;
  }

  /** @param {number} [age] - ms since somebody was connected to it; without it, this pod is */
  #learn(podId, age) {
    const peer = presence({ podId, label: podId.slice(0, 8), transport: 'webrtc', source: 'pex', ttl: this.#ttl });
    if (age !== undefined) {
      peer.leave();
      peer.record.discoveredAt -= age;
    }
    this.#peers.set(podId, peer);
    this._fireDiscovered(peer.record);
  }

  /** Send our peer list to a specific peer. */
  #sendExchange(targetPodId) {
    const sendFn = this.#transports.get(targetPodId);
    if (!sendFn) return;
    const peers = this.knownPeers();
    sendFn({
      type: 'pex-exchange',
      from: this.#localId,
      peers,
      ages: peers.map((podId) => {
        const { present, record } = this.#peers.get(podId);
        return present ? 0 : Math.max(0, Date.now() - record.discoveredAt);
      }),
    });
  }

  /** Exchange peer lists with all connected peers. */
  #exchangeAll() {
    for (const podId of this.#transports.keys()) {
      try {
        this.#sendExchange(podId);
      } catch (e) { silentCatch('discovery', 'pex-send', e) } // the others still get theirs
    }
  }
}

// ---------------------------------------------------------------------------
// SharedWorkerRelayStrategy
// ---------------------------------------------------------------------------

/**
 * Pages share one SharedWorker only if both its name and its URL are the same.
 * A `blob:` URL is new for every page, so the script is a `data:` URL, which is
 * the same text everywhere. Pages whose releases have a different WORKER_SCRIPT
 * get a worker each and do not meet through this strategy.
 *
 * Also the localStorage key of the token that is added to the name, see
 * `defaultWorkerName()`.
 */
const WORKER_NAME = 'browsermesh-mesh-relay';

/** How long `start()` waits for the default worker to answer. */
const WORKER_READY_TIMEOUT_MS = 10_000;

/**
 * The name of the default worker: WORKER_NAME and a random token that the pages
 * of one origin share through localStorage.
 *
 * The token keeps storage partitions apart. A browser that partitions storage
 * gives a page and the same page embedded in another site a storage each, and
 * normally a SharedWorker each, but Firefox shares a worker with a `data:` URL
 * between them. localStorage is partitioned, so they read different tokens.
 *
 * Two pages that start at once may both store a token; the last one stays.
 * The strategy asks for the name again on every use, so they end up together.
 *
 * @returns {string}
 * @throws {Error} if localStorage cannot be used: without a token the pages that
 *   share the worker would not be limited to one partition.
 */
function defaultWorkerName() {
  let token = null;
  let cause;
  try {
    token = localStorage.getItem(WORKER_NAME);
    if (!token) {
      const random = crypto.getRandomValues(new Uint8Array(16));
      localStorage.setItem(WORKER_NAME, Array.from(random, (b) => b.toString(16).padStart(2, '0')).join(''));
      token = localStorage.getItem(WORKER_NAME);
    }
  } catch (err) {
    cause = err;
  }
  if (!token) {
    throw new Error(
      'SharedWorkerRelayStrategy: the default worker needs localStorage, which this page cannot use. ' +
      'Pass createWorkerFn to supply your own worker.',
      { cause },
    );
  }
  return `${WORKER_NAME}:${token}`;
}

/** Resolves when the default worker answers on its port, rejects if it does not start. */
function workerReady(worker) {
  return new Promise((resolve, reject) => {
    const fail = (why) => {
      clearTimeout(timer);
      worker.port.close();
      reject(new Error(
        `SharedWorkerRelayStrategy: the default worker did not start (${why}). A page with a ` +
        'Content-Security-Policy has to allow `worker-src data:`, or pass createWorkerFn.',
      ));
    };
    const timer = setTimeout(() => fail(`no answer in ${WORKER_READY_TIMEOUT_MS} ms`), WORKER_READY_TIMEOUT_MS);
    worker.onerror = (event) => {
      event?.preventDefault?.();
      fail(event?.message || 'the browser refused it');
    };
    worker.port.onmessage = ({ data }) => {
      if (data?.type !== 'ready') return;
      clearTimeout(timer);
      worker.onerror = null;
      resolve();
    };
    worker.port.start();
  });
}

const WORKER_SCRIPT = `
  const registry = new Map();
  const ports = new Map();

  // A page that is closed says nothing, so an entry lasts for its ttl after the
  // last time it was registered. An open page registers again and again.
  const prune = () => {
    for (const [id, profile] of registry) {
      if (Date.now() < profile.discoveredAt + profile.ttl) continue;
      registry.delete(id);
      ports.delete(id);
    }
  };

  self.onconnect = (e) => {
    const port = e.ports[0];
    let connPodId = null;

    port.onmessage = ({ data }) => {
      prune();
      if (data.type === 'register') {
        connPodId = data.podId;
        const profile = { ...data.profile, discoveredAt: Date.now() };
        registry.set(data.podId, profile);
        ports.set(data.podId, port);
        // Broadcast to all other ports
        for (const [id, p] of ports) {
          if (id !== data.podId) {
            p.postMessage({ type: 'announce', record: profile });
          }
        }
      } else if (data.type === 'query') {
        const peers = [];
        for (const [id, profile] of registry) {
          if (id !== connPodId) peers.push(profile);
        }
        port.postMessage({ type: 'peers', peers });
      } else if (data.type === 'relay' && data.targetPodId) {
        const target = ports.get(data.targetPodId);
        if (target) {
          target.postMessage({ type: 'relay', from: connPodId, payload: data.payload });
        }
      } else if (data.type === 'unregister') {
        if (connPodId) {
          registry.delete(connPodId);
          ports.delete(connPodId);
        }
      }
    };
    port.start();
    port.postMessage({ type: 'ready' });
  };
`;

/**
 * Whether this environment provides SharedWorker.
 *
 * Notably false in **Android WebView**, which does not implement SharedWorker
 * at any API level -- so SharedWorkerRelayStrategy is unavailable there, and
 * on any platform embedding a WebView rather than a full browser. Safari has
 * had it since 16.
 *
 * @returns {boolean}
 */
export function supportsSharedWorker() {
  return typeof SharedWorker === 'function'
}

/**
 * Discovers peers within same-origin tabs using a SharedWorker as relay.
 * The SharedWorker maintains a peer registry and forwards messages
 * between connected ports.
 *
 * The default worker is a `data:` URL: a page with a Content-Security-Policy
 * needs `worker-src data:`, or a `createWorkerFn` that starts one from a URL
 * the policy allows (the same URL and name in every page). It also needs
 * localStorage, for a token that keeps the pages of one storage partition to
 * themselves. `start()` rejects if either is missing. A worker of your own is
 * used as it is: listen for its `error` event yourself.
 *
 * Any page of the same origin can register any pod id here, and is found under
 * it: a record is a hint where a pod may be, not proof of who it is.
 *
 * **Not available in Android WebView**, which ships no SharedWorker at all.
 * Check `supportsSharedWorker()` before starting this strategy, or supply
 * `createWorkerFn` to provide your own. `start()` throws a named error rather
 * than a bare ReferenceError when the API is missing.
 */
export class SharedWorkerRelayStrategy extends DiscoveryStrategy {
  /** @type {Function|null} */
  #createWorkerFn;

  /** @type {object|null} */
  #worker = null;

  /** @type {object|null} */
  #port = null;

  /** @type {string|null} Name of the default worker in use. */
  #name = null;

  /** @type {Promise<void>|null} A change to another default worker, in flight. */
  #joining = null;

  /** @type {boolean} */
  #stopped = true;

  /** @type {DiscoveryRecord|null} The record announced last, for the next worker. */
  #record = null;

  /** @type {Map<string, DiscoveryRecord>} */
  #peers = new Map();

  /**
   * @param {object} [opts]
   * @param {Function} [opts.createWorkerFn] - Returns the SharedWorker to use instead of the default one
   */
  constructor({ createWorkerFn } = {}) {
    super({ type: 'shared-worker' })
    this.#createWorkerFn = createWorkerFn ?? null
    this.#peers = new Map()
  }

  /**
   * Start the SharedWorker relay strategy.
   * @returns {Promise<void>}
   */
  async start() {
    if (this.active) return

    if (!this.#createWorkerFn && !supportsSharedWorker()) {
      throw new Error(
        'SharedWorker is not available in this environment (Android WebView does not ' +
        'implement it). Check supportsSharedWorker() before starting this strategy, ' +
        'or pass createWorkerFn to supply your own.',
      )
    }

    this.#stopped = false
    if (this.#createWorkerFn) {
      this.#use(this.#createWorkerFn())
    } else {
      await this.#join()
      if (this.#stopped || this.active) return
      globalThis.addEventListener?.('storage', this.#onStorage)
    }
    this._active = true
  }

  /** Another page stored a token, or cleared the storage. */
  #onStorage = (event) => {
    if (event.key === null || event.key === WORKER_NAME) this.#join().catch(() => {})
  }

  /**
   * Connect to the default worker, or to another one if the token in
   * localStorage is not the one it was named after any more.
   * @returns {Promise<void>}
   */
  #join() {
    this.#joining ??= (async () => {
      const name = defaultWorkerName()
      if (name === this.#name) return
      const worker = new SharedWorker(`data:text/javascript,${encodeURIComponent(WORKER_SCRIPT)}`, name)
      await workerReady(worker)
      if (this.#stopped) {
        worker.port.close()
        return
      }
      this.#leave()
      this.#use(worker)
      this.#name = name
      if (this.#record) this.#register(this.#record)
    })().finally(() => { this.#joining = null })
    return this.#joining
  }

  /** @param {object} worker */
  #use(worker) {
    this.#worker = worker
    this.#port = worker.port
    this.#port.onmessage = (event) => {
      this.#handleMessage(event.data)
    }
    if (typeof this.#port.start === 'function') {
      this.#port.start()
    }
  }

  /** Unregister from the worker in use, if any, and let go of it. */
  #leave() {
    if (this.#port) {
      this.#port.postMessage({ type: 'unregister' })
      if (typeof this.#port.close === 'function') {
        this.#port.close()
      }
    }
    this.#port = null
    this.#worker = null
    this.#name = null
  }

  /** @param {DiscoveryRecord} record */
  #register(record) {
    this.#port.postMessage({
      type: 'register',
      podId: record.podId,
      profile: record.toJSON(),
    })
  }

  /**
   * Stop the SharedWorker relay strategy.
   * @returns {Promise<void>}
   */
  async stop() {
    this.#stopped = true
    globalThis.removeEventListener?.('storage', this.#onStorage)
    this.#leave()
    this.#record = null
    this._active = false
  }

  /**
   * Announce a record via the SharedWorker relay.
   * @param {DiscoveryRecord} record
   * @returns {Promise<void>}
   */
  async announce(record) {
    if (!this.active) return
    if (!this.#createWorkerFn) await this.#join()
    if (!this.#port) return
    this.#record = record
    this.#register(record)
  }

  _current(podId) {
    const record = this.#peers.get(podId)
    return record && !record.isExpired() ? record : null
  }

  /**
   * Query for peers discovered via the SharedWorker relay.
   * Sends a query to the worker and returns currently cached peers.
   *
   * @param {object} [filter]
   * @returns {Promise<DiscoveryRecord[]>}
   */
  async query(filter) {
    if (this.active && !this.#createWorkerFn) await this.#join()
    if (this.#port) {
      this.#port.postMessage({ type: 'query', filter })
    }
    const results = []
    for (const record of this.#peers.values()) {
      if (!record.isExpired() && record.matchesFilter(filter)) {
        results.push(record)
      }
    }
    return results
  }

  /**
   * Handle an incoming message from the SharedWorker port.
   * @param {object} data
   * @private
   */
  #handleMessage(data) {
    if (!data || typeof data !== 'object') return

    if (data.type === 'peers' && Array.isArray(data.peers)) {
      for (const peerData of data.peers) {
        const record = DiscoveryRecord.fromJSON(withReceivedTtl(peerData))
        record.source = 'shared-worker'
        this.#peers.set(record.podId, record)
      }
    } else if (data.type === 'announce' && data.record) {
      const record = DiscoveryRecord.fromJSON(withReceivedTtl(data.record))
      record.source = 'shared-worker'
      this.#peers.set(record.podId, record)
      this._fireDiscovered(record)
    } else if (data.type === 'relay') {
      // Handle relayed payload — if it looks like a discovery record, fire discovered
      if (data.payload && data.payload.podId) {
        const record = DiscoveryRecord.fromJSON(withReceivedTtl(data.payload))
        record.source = 'shared-worker'
        this.#peers.set(record.podId, record)
        this._fireDiscovered(record)
      }
    }
  }
}

// ---------------------------------------------------------------------------
// DiscoveryManager
// ---------------------------------------------------------------------------

/**
 * Orchestrates multiple discovery strategies with periodic announce and
 * TTL-based pruning.
 */
export class DiscoveryManager {
  /** @type {DiscoveryStrategy[]} */
  #strategies = [];

  /** @type {DiscoveryRecord} */
  #localRecord;

  /** @type {number} */
  #announceInterval;

  /** @type {Map<string, DiscoveryRecord>} peers indexed by podId */
  #peers = new Map();

  /** @type {Function[]} */
  #peerDiscoveredCallbacks = [];

  /** @type {Function[]} */
  #peerLostCallbacks = [];

  /** @type {WeakSet<DiscoveryStrategy>} Strategies whose callback is set */
  #wired = new WeakSet();

  /** @type {number|null} */
  #announceTimer = null;

  /** @type {number|null} */
  #pruneTimer = null;

  /**
   * @param {object} opts
   * @param {DiscoveryStrategy[]} [opts.strategies=[]] - Initial strategies
   * @param {DiscoveryRecord} opts.localRecord          - Record describing the local node
   * @param {number} [opts.announceInterval=15000]      - How often to re-announce (ms)
   */
  constructor({ strategies = [], localRecord, announceInterval = 15_000 } = {}) {
    if (!localRecord) {
      throw new Error('localRecord is required');
    }
    this.#localRecord = localRecord;
    this.#announceInterval = announceInterval;
    for (const s of strategies) {
      this.#strategies.push(s);
      this.#wireStrategy(s);
    }
  }

  /**
   * Wire a strategy's onDiscovered callback to propagate into the manager.
   * @param {DiscoveryStrategy} strategy
   * @private
   */
  #wireStrategy(strategy) {
    if (this.#wired.has(strategy)) return; // it was removed, and is added again
    this.#wired.add(strategy);
    strategy.onDiscovered((record) => {
      if (!this.#strategies.includes(strategy)) return; // removed, but still running
      this.#peers.set(record.podId, record);
      for (const cb of this.#peerDiscoveredCallbacks) {
        cb(record);
      }
    });
  }

  /**
   * Start all strategies, begin periodic announce and pruning.
   * @returns {Promise<void>}
   */
  async start() {
    for (const s of this.#strategies) {
      await s.start();
    }
    // Initial announce
    await this.announce();
    // Periodic announce (skip in test / no-timer environments)
    if (typeof setInterval === 'function') {
      this.#announceTimer = setInterval(() => {
        this.announce().catch(() => {});
        this._pruneExpired();
      }, timerMs(this.#announceInterval));
      // Unref so it doesn't keep Node alive in tests
      if (this.#announceTimer && typeof this.#announceTimer === 'object' && this.#announceTimer.unref) {
        this.#announceTimer.unref();
      }
    }
  }

  /**
   * Stop all strategies and clear timers.
   * @returns {Promise<void>}
   */
  async stop() {
    if (this.#announceTimer !== null) {
      clearInterval(this.#announceTimer);
      this.#announceTimer = null;
    }
    if (this.#pruneTimer !== null) {
      clearInterval(this.#pruneTimer);
      this.#pruneTimer = null;
    }
    for (const s of this.#strategies) {
      await s.stop();
    }
  }

  /**
   * Announce the local record to all strategies, with the time of this
   * announcement as its `discoveredAt`.
   * @returns {Promise<void>}
   */
  async announce() {
    let record = this.#localRecord;
    if (Object.getPrototypeOf(record) === DiscoveryRecord.prototype) {
      // A copy: a strategy may still be signing or sending the one before.
      record = Object.assign(Object.create(DiscoveryRecord.prototype), record, { discoveredAt: Date.now() });
    } else {
      Reflect.set(record, 'discoveredAt', Date.now()); // a class of the app's own cannot be copied safely
    }
    for (const s of this.#strategies) {
      try {
        await s.announce(record);
      } catch {
        // Ignore announce failures on individual strategies
      }
    }
  }

  /**
   * Query all strategies, merge and deduplicate results.
   * @param {object} [filter]
   * @returns {Promise<DiscoveryRecord[]>}
   */
  async discover(filter) {
    const seen = new Map();
    for (const s of this.#strategies) {
      try {
        const results = await s.query(filter);
        for (const r of results) {
          if (!seen.has(r.podId)) {
            seen.set(r.podId, r);
            // Also add to internal peers map
            this.#peers.set(r.podId, r);
          }
        }
      } catch {
        // Ignore query failures on individual strategies
      }
    }
    return [...seen.values()];
  }

  /**
   * Add a new discovery strategy.
   * @param {DiscoveryStrategy} strategy
   */
  addStrategy(strategy) {
    this.#strategies.push(strategy);
    this.#wireStrategy(strategy);
  }

  /**
   * Remove a strategy by type. It is not stopped, but what it finds from here on
   * does not count. A peer that only it knows lives for its ttl from now on.
   * @param {string} type
   * @returns {boolean} true if a strategy was removed
   */
  removeStrategy(type) {
    const idx = this.#strategies.findIndex(s => s.type === type);
    if (idx === -1) return false;
    const [removed] = this.#strategies.splice(idx, 1);
    for (const [podId, record] of this.#peers) {
      if (this.#heldBy(removed, podId) !== record) continue;
      // The strategy may keep its record alive: from here on, a copy.
      this.#peers.set(podId, this.#currentRecord(podId) ?? DiscoveryRecord.fromJSON(record));
    }
    return true;
  }

  /**
   * Register a callback for when a new peer is discovered.
   * @param {Function} cb - Callback receiving a DiscoveryRecord
   */
  onPeerDiscovered(cb) {
    this.#peerDiscoveredCallbacks.push(cb);
  }

  /**
   * Register a callback for when a peer is lost (expired/pruned).
   * @param {Function} cb - Callback receiving a DiscoveryRecord
   */
  onPeerLost(cb) {
    this.#peerLostCallbacks.push(cb);
  }

  /**
   * Get all known peers.
   * @returns {Map<string, DiscoveryRecord>}
   */
  getPeers() {
    return new Map(this.#peers);
  }

  /**
   * Get a single peer by podId.
   * @param {string} podId
   * @returns {DiscoveryRecord|null}
   */
  getPeer(podId) {
    return this.#peers.get(podId) ?? null;
  }

  /** What the strategies hold for a peer right now, or null. */
  #currentRecord(podId, now = Date.now()) {
    for (const s of this.#strategies) {
      const record = this.#heldBy(s, podId, now);
      if (record) return record;
    }
    return null;
  }

  /**
   * What one strategy holds for a peer right now, or null. A strategy may be an
   * app's own, and what it holds may come from another peer: anything but a
   * record of this very peer counts as no record.
   */
  #heldBy(strategy, podId, now = Date.now()) {
    try {
      const record = strategy._current?.(podId);
      if (record instanceof DiscoveryRecord) return record.podId === podId && !record.isExpired(now) ? record : null;
      // The hook is synchronous. Of an async one, only a rejection is taken care of.
      if (typeof record?.then === 'function') Promise.resolve(record).catch(() => {});
    } catch (e) { silentCatch('discovery', 'current-record', e) }
    return null;
  }

  /**
   * Remove expired records from the internal peers map.
   * Fires onPeerLost callbacks for each removed peer. A peer that another
   * strategy still has is not lost: the record of that one takes its place.
   * @internal
   */
  _pruneExpired() {
    const now = Date.now();
    for (const [podId, record] of this.#peers) {
      if (record.isExpired?.(now)) { // a strategy may return something else than a DiscoveryRecord
        const current = this.#currentRecord(podId, now);
        if (current) {
          this.#peers.set(podId, current);
          continue;
        }
        this.#peers.delete(podId);
        for (const cb of this.#peerLostCallbacks) {
          cb(record);
        }
      }
    }
  }

  /**
   * Serialize to a JSON-safe object.
   * @returns {object}
   */
  toJSON() {
    return {
      localRecord: this.#localRecord.toJSON(),
      announceInterval: this.#announceInterval,
      strategies: this.#strategies.map(s => s.type),
      peers: [...this.#peers.values()].map(r => r.toJSON()),
    };
  }

  /**
   * Re-hydrate from serialized data.
   * Creates a manager with no strategies (strategies must be re-added manually).
   * Restores the peers map from serialized data.
   *
   * @param {object} data
   * @returns {DiscoveryManager}
   */
  static fromJSON(data) {
    const localRecord = DiscoveryRecord.fromJSON(data.localRecord);
    const mgr = new DiscoveryManager({
      strategies: [],
      localRecord,
      announceInterval: data.announceInterval,
    });
    for (const peerData of data.peers || []) {
      const record = DiscoveryRecord.fromJSON(peerData);
      mgr.#peers.set(record.podId, record);
    }
    return mgr;
  }
}

// ---------------------------------------------------------------------------
// ServiceEndpoint
// ---------------------------------------------------------------------------

/**
 * Describes a svc:// service offered by a mesh pod.
 */
export class ServiceEndpoint {
  /**
   * @param {object} opts
   * @param {string} opts.name           - Service name
   * @param {string} opts.podId          - Pod offering this service
   * @param {string} [opts.protocol='svc'] - Protocol (always 'svc')
   * @param {string} [opts.version='1.0'] - Service version
   * @param {object} [opts.metadata={}]  - Arbitrary metadata
   * @param {number} [opts.ttl=60000]    - Time-to-live in ms
   * @param {number} [opts.registeredAt] - Registration timestamp
   */
  constructor({
    name,
    podId,
    protocol = 'svc',
    version = '1.0',
    metadata = {},
    ttl = 60_000,
    registeredAt,
  }) {
    if (!name || typeof name !== 'string') {
      throw new Error('name is required and must be a non-empty string');
    }
    if (!podId || typeof podId !== 'string') {
      throw new Error('podId is required and must be a non-empty string');
    }
    this.name = name;
    this.podId = podId;
    this.protocol = protocol;
    this.version = version;
    this.metadata = { ...metadata };
    this.ttl = ttl;
    this.registeredAt = registeredAt ?? Date.now();
  }

  /**
   * Get the full svc:// URI for this service.
   * @returns {string}
   */
  get uri() {
    return `svc://${this.podId}/${this.name}`;
  }

  /**
   * Check whether this endpoint has expired.
   *
   * @param {number} [now=Date.now()] - Current timestamp in ms
   * @returns {boolean}
   */
  isExpired(now = Date.now()) {
    return now >= this.registeredAt + this.ttl;
  }

  /**
   * Serialize to a JSON-safe object.
   * @returns {object}
   */
  toJSON() {
    return {
      name: this.name,
      podId: this.podId,
      protocol: this.protocol,
      version: this.version,
      metadata: { ...this.metadata },
      ttl: this.ttl,
      registeredAt: this.registeredAt,
    };
  }

  /**
   * Re-hydrate from a plain object.
   * @param {object} data
   * @returns {ServiceEndpoint}
   */
  static fromJSON(data) {
    return new ServiceEndpoint(data);
  }
}

// ---------------------------------------------------------------------------
// ServiceDirectory
// ---------------------------------------------------------------------------

/**
 * Local service registry and directory with svc:// URI routing.
 * Manages both local service handlers and remote service endpoint references.
 */
export class ServiceDirectory {
  /** @type {string} */
  #localPodId;

  /** @type {Map<string, { endpoint: ServiceEndpoint, handler: Function }>} name -> local svc */
  #local = new Map();

  /** @type {Map<string, ServiceEndpoint>} uri -> remote endpoint */
  #remote = new Map();

  /** @type {Function[]} */
  #registerCallbacks = [];

  /** @type {Function[]} */
  #unregisterCallbacks = [];

  /**
   * @param {object} opts
   * @param {string} opts.localPodId - This node's pod identifier
   */
  constructor({ localPodId }) {
    if (!localPodId || typeof localPodId !== 'string') {
      throw new Error('localPodId is required and must be a non-empty string');
    }
    this.#localPodId = localPodId;
  }

  /**
   * Register a local service handler.
   *
   * @param {string} name     - Service name
   * @param {Function} handler - Handler function for incoming requests
   * @param {object} [opts]
   * @param {object} [opts.metadata] - Metadata for the endpoint
   * @param {number} [opts.ttl]      - TTL for the endpoint
   * @returns {ServiceEndpoint}
   */
  register(name, handler, opts = {}) {
    if (!name || typeof name !== 'string') {
      throw new Error('name is required and must be a non-empty string');
    }
    if (!handler || typeof handler !== 'function') {
      throw new Error('handler is required and must be a function');
    }
    if (this.#local.has(name)) {
      throw new Error(`Service '${name}' is already registered`);
    }
    const endpoint = new ServiceEndpoint({
      name,
      podId: this.#localPodId,
      metadata: opts.metadata,
      ttl: opts.ttl,
    });
    this.#local.set(name, { endpoint, handler });
    for (const cb of this.#registerCallbacks) {
      cb(endpoint);
    }
    return endpoint;
  }

  /**
   * Unregister a local service.
   *
   * @param {string} name
   * @returns {boolean} true if the service existed
   */
  unregister(name) {
    if (!this.#local.has(name)) return false;
    this.#local.delete(name);
    for (const cb of this.#unregisterCallbacks) {
      cb(name);
    }
    return true;
  }

  /**
   * Look up a service by its svc:// URI.
   * Parses the URI to extract podId and service name, then checks
   * local services first, then remote endpoints.
   *
   * @param {string} uri - URI in format svc://podId/serviceName
   * @returns {{ endpoint: ServiceEndpoint, isLocal: boolean }|null}
   */
  lookup(uri) {
    const parsed = ServiceDirectory.#parseUri(uri);
    if (!parsed) return null;

    const { podId, name } = parsed;

    // Check local services
    if (podId === this.#localPodId && this.#local.has(name)) {
      return { endpoint: this.#local.get(name).endpoint, isLocal: true };
    }

    // Check remote endpoints
    const remoteKey = `svc://${podId}/${name}`;
    if (this.#remote.has(remoteKey)) {
      return { endpoint: this.#remote.get(remoteKey), isLocal: false };
    }

    return null;
  }

  /**
   * Find all endpoints (local and remote) offering a service by name.
   *
   * @param {string} name
   * @returns {ServiceEndpoint[]}
   */
  lookupByName(name) {
    const results = [];
    // Local
    if (this.#local.has(name)) {
      results.push(this.#local.get(name).endpoint);
    }
    // Remote
    for (const ep of this.#remote.values()) {
      if (ep.name === name) {
        results.push(ep);
      }
    }
    return results;
  }

  /**
   * Add a remote service endpoint reference.
   *
   * @param {ServiceEndpoint} endpoint
   */
  addRemote(endpoint) {
    this.#remote.set(endpoint.uri, endpoint);
  }

  /**
   * Remove a remote service endpoint by URI.
   *
   * @param {string} uri
   * @returns {boolean} true if the endpoint existed
   */
  removeRemote(uri) {
    return this.#remote.delete(uri);
  }

  /**
   * List all locally registered service endpoints.
   * @returns {ServiceEndpoint[]}
   */
  listLocal() {
    return [...this.#local.values()].map(e => e.endpoint);
  }

  /**
   * List all remote service endpoints.
   * @returns {ServiceEndpoint[]}
   */
  listRemote() {
    return [...this.#remote.values()];
  }

  /**
   * List all service endpoints (local + remote).
   * @returns {ServiceEndpoint[]}
   */
  listAll() {
    return [...this.listLocal(), ...this.listRemote()];
  }

  /**
   * Register a callback for when a local service is registered.
   * @param {Function} cb - Callback receiving a ServiceEndpoint
   */
  onRegister(cb) {
    this.#registerCallbacks.push(cb);
  }

  /**
   * Register a callback for when a local service is unregistered.
   * @param {Function} cb - Callback receiving the service name
   */
  onUnregister(cb) {
    this.#unregisterCallbacks.push(cb);
  }

  /**
   * Parse a svc:// URI into podId and name.
   * @param {string} uri
   * @returns {{ podId: string, name: string }|null}
   * @private
   */
  static #parseUri(uri) {
    if (!uri || typeof uri !== 'string') return null;
    const match = uri.match(/^svc:\/\/([^/]+)\/(.+)$/);
    if (!match) return null;
    return { podId: match[1], name: match[2] };
  }
}

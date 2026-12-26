/**
 * wisp-core.mjs -- egress's layer over the shared Wisp core, `@johnhenry/wsh/wisp` (johnhenry/wsh#363).
 *
 * The core is handed in: `./node` loads it and `nodeDialer()` returns it as `wispCore`, an option of `createMeshEgress`. This
 * file imports no wsh, so the entries a page loads stay free of it (tests check the imports and the bundle).
 */
import { checkHost } from './destination.mjs'
import { WISP_CLOSE } from './wisp-frames.mjs'
import { createWispIntake } from './wisp-intake.mjs'
import { combineStreamRules, parseStreamRules, portAdmitted } from './wisp-policy.mjs'

/** What this layer calls. `encodeWispInfo` is the mark of 0.69.0: an older core ignores the options egress passes to its guard (`dialHost`), and would dial by itself. */
const NEEDS = ['createRelayGuard', 'createWispServer', 'RelayRefusal', 'parseRelayPolicy', 'parseStreamRules', 'combineStreamRules', 'encodeWispInfo']

/** Is this a Wisp core egress can use (`@johnhenry/wsh/wisp` of wsh 0.69.0 or later)? */
export function isWispCore(core) {
  return core !== null && typeof core === 'object' && NEEDS.every((name) => typeof core[name] === 'function')
}

/** A core's `{ ok, rules }`, or its refusal thrown. egress's own reader has already refused what it refuses, with its own words. */
function taken(result, where) {
  if (!result.ok) throw new TypeError(`${where}: ${result.error}`)
  return result.rules
}

/**
 * The provider's stream rules: its ceiling, and what a peer gets of it. The rules a session runs under are the core's reading of
 * the blocks. Without a core (a provider that is made, and cannot start) they are egress's own (`wisp-policy.mjs`). Either way egress's reader goes first, so
 * a bad block is refused with the same words, and a block both readers do not take is refused.
 * @param {object} opts
 * @param {object} opts.rules - the ceiling, a `streamRules` block as written
 * @param {string} opts.where - what a refusal calls it
 * @param {object} [opts.core]
 * @returns {{ ceiling: object, forPeer(block: true|undefined|null|object): object, policyFor?(peer: string, effective: object): object }}
 *   `ceiling` is what `provider.wisp.rules` shows; `policyFor` (with a core) is the compiled policy a peer's guard runs
 */
export function createWispRules({ rules, where, core }) {
  const ceiling = parseStreamRules(rules, { where })
  const whole = (block) => block === true || block === undefined || block === null
  const blockOf = (block) => parseStreamRules(block, { where: 'wisp.rulesFor', grant: true })
  if (!core) return { ceiling, forPeer: (block) => combineStreamRules(ceiling, whole(block) ? true : blockOf(block)) }
  const compiled = taken(core.parseStreamRules(rules), where)
  return {
    ceiling,
    forPeer(block) {
      if (whole(block)) return compiled
      blockOf(block)
      // A field the grant leaves out is the ceiling's. The core would fill in the format's default, which may be stricter or looser.
      const given = (o) => Object.fromEntries(Object.entries(o ?? {}).filter(([, v]) => v !== undefined))
      const filled = { ...given(rules), ...given(block), caps: { ...given(rules.caps), ...given(block.caps) } }
      return core.combineStreamRules(compiled, taken(core.parseStreamRules(filled), 'wisp.rulesFor'))
    },
    /**
     * A guard takes a whole policy, so the block becomes one that names this peer. `ports` is the ceiling's list as written (what
     * `forPeer` works out may have more ranges than a document can list); the layer asks for the peer's own ports itself.
     */
    policyFor(peer, { udp, caps }) {
      const result = core.parseRelayPolicy({ version: 1, allowedKeys: [peer], ...(rules.ports === undefined ? {} : { ports: rules.ports }), udp, caps: { ...caps } })
      if (!result.ok) throw new TypeError(`wisp: ${result.error}`)
      return result.policy
    },
  }
}

/** The codes of a failed `dial` the core gives a reason of its own. Any other failure is `connect-failed` (0x03). */
const DIAL_CODES = new Set(['ADDRESS_REFUSED', 'NAME_NOT_FOUND', 'ENOTFOUND', 'LOOKUP_FAILED', 'EAI_AGAIN', 'CONNECTION_REFUSED', 'ECONNREFUSED', 'TIMEOUT', 'ETIMEDOUT', 'UNREACHABLE', 'EHOSTUNREACH', 'ENETUNREACH', 'ABORTED'])

/**
 * The guard every Wisp stream goes through: one core guard (`createRelayGuard`) per peer, because a core guard has one policy
 * and each peer has its own rules. The core does the checks, the caps, the timeouts and the byte count; this layer adds what is
 * egress's, in the places the core has for it:
 *
 *   authorizeDestination  the session's own ports and UDP, the blocked ports, egress's idea of a host, then the grant
 *   reserve               `caps.total` over every peer, then egress's budgets (streams, bytes, a lifetime)
 *   dialHost              the provider's checked dial, public addresses only
 *   lease.end             a revoked grant (0x48), a spent time budget (0x49)
 *
 * `policies` is what `createWispRules` made. What `rulesFor`
 * answers may change from one session of a peer to the next: each session keeps the ports and UDP it was opened with, and the
 * caps are those of the peer's newest session.
 */
export function createCoreWispGuard(core, { policies, dial, dialUdp, classifyAddress, authorizeDestination, reserve, blockedPorts = [], blockedUdpPorts = [], connectTimeoutMs, clock, onEvent, maxTracked = 10_000 }) {
  const now = clock?.now ?? Date.now
  const blocked = { tcp: new Set(blockedPorts), udp: new Set(blockedUdpPorts) }
  let killed = false
  let killReason = null
  let total = 0
  const peers = new Map() // peer -> { guard, rules, connections: Set, held }
  const streams = new Set()
  const clients = new Map() // peer -> what the counters say of it
  const counters = { connections: { open: 0, opened: 0 }, streams: { open: 0, opened: 0, tcp: 0, udp: 0 }, bytes: { up: 0, down: 0 }, refused: {}, ended: {} }
  const event = (record) => { if (onEvent) { try { onEvent({ at: now(), ...record }) } catch { /* a sink never breaks a stream */ } } }
  const add = (map, key) => { map[key] = (map[key] ?? 0) + 1 }

  const stats = (client) => {
    let s = clients.get(client)
    if (!s) {
      s = { connections: 0, streams: 0, bytesUp: 0, bytesDown: 0, refused: 0 }
      clients.set(client, s)
      if (clients.size > maxTracked) for (const [k, v] of clients) { if (v.streams === 0 && v.connections === 0) { clients.delete(k); break } }
    }
    return s
  }

  // ---- the core's hooks; `context` is the request `openStream` made: { conn, type, host, port }
  async function mayReach({ host, port, context: req }) {
    const { conn, type } = req
    if (type === 'udp' && !conn.rules.udp) return { reason: 'udp-off' }
    if (blocked[type].has(port)) return { reason: 'port-blocked' }
    if (!portAdmitted(conn.rules, port)) return { reason: 'port-refused' }
    // The core takes an IPv6 literal, an upper-case name or a trailing dot. Egress's grants are written for none of them.
    let ok = false
    try { ok = checkHost(req.host).host === host } catch { /* not a destination */ }
    if (!ok) return { reason: 'invalid-host', closeCode: WISP_CLOSE.InvalidInfo }
    if (!authorizeDestination) return true
    let verdict
    try { verdict = await authorizeDestination({ client: conn.client, type, host, port, context: conn.context }) } catch { verdict = null }
    if (verdict === true) return true
    if (verdict?.ok !== true) return no(req, verdict, 'no-grant', WISP_CLOSE.HostBlocked)
    req.grant = verdict
    return true
  }

  /** The embedder's no: what the client is told, and what the audit says of it besides. */
  function no(req, verdict, reason, closeCode) {
    req.egressCode = verdict?.egressCode
    req.budget = verdict?.budget
    return { reason: verdict?.reason ?? reason, closeCode: verdict?.closeCode ?? closeCode }
  }

  function hold({ host, port, context: req }) {
    const { conn, type, grant } = req
    if (total >= policies.ceiling.caps.total) return { reason: 'cap-total', closeCode: WISP_CLOSE.ConnThrottled }
    const mine = reserve ? reserve({ client: conn.client, type, host, port, grant, context: conn.context }) : { release() {} }
    if (typeof mine?.release !== 'function') return no(req, mine, 'budget', WISP_CLOSE.ConnThrottled)
    total += 1
    conn.peer.held += 1
    let stream = null
    return {
      release(reason) {
        total -= 1
        conn.peer.held -= 1
        mine.release()
        if (stream) closed(stream, reason)
        conn.core.frame() // a session's idle clock starts when its last stream goes, not at that stream's last byte
        tidy(conn)
      },
      account: (direction, n) => (mine.account ? mine.account(direction, n) : true),
      opened(lease) {
        stream = { type, host, port, address: lease.address, class: lease.class, grant: grant ?? { ok: true }, conn, lease, startedAt: now(), bytesUp: 0, bytesDown: 0 }
        req.stream = stream
        streams.add(stream)
        stats(conn.client).streams += 1
        counters.streams.open += 1
        counters.streams.opened += 1
        counters.streams[type] += 1
        mine.opened?.((reason) => lease.end(reason, WISP_CLOSE.ConnThrottled))
        event({ event: 'open', client: conn.client, type, host, port, address: stream.address, addressClass: stream.class, grant: stream.grant })
      },
    }
  }

  /** Whether the grant `mayReach` found has gone since. A recheck asks about open streams only, so it is asked around the dial. */
  const gone = (req) => { try { return !(req.grant?.still?.() ?? true) } catch { return true } }
  const noGrant = () => new core.RelayRefusal('no-grant', WISP_CLOSE.HostBlocked)

  const dialler = (reach) => async ({ host, port, signal, timeoutMs, context: req }) => {
    if (gone(req)) throw noGrant()
    let dialed
    try { dialed = await reach({ host, port, wide: true, signal, timeoutMs }) } catch (e) {
      if (gone(req)) throw noGrant()
      if (DIAL_CODES.has(e?.code)) throw e
      throw new core.RelayRefusal('connect-failed', WISP_CLOSE.NetworkError)
    }
    if (!dialed?.socket) throw new core.RelayRefusal('connect-failed', WISP_CLOSE.NetworkError)
    if (gone(req)) {
      try { (dialed.socket.destroy ?? dialed.socket.close).call(dialed.socket) } catch { /* closed */ }
      throw noGrant()
    }
    req.address = typeof dialed.address === 'string' ? dialed.address.slice(0, 64) : undefined
    // The core judges the address itself. A dial that names no class is refused, and an embedder's classifier can only narrow.
    let cls = dialed.class ?? 'unknown'
    if (cls === 'public' && classifyAddress && req.address) { try { cls = classifyAddress(req.address) ?? 'unknown' } catch { cls = 'unknown' } }
    return { socket: dialed.socket, address: dialed.address, class: cls }
  }

  // ---- peers and their connections
  function admit(client, { rules = policies.ceiling } = {}) {
    if (killed) { event({ event: 'refused', client, reason: 'killed' }); return { ok: false, reason: 'killed' } }
    if (typeof client !== 'string' || !client) return { ok: false, reason: 'no-client' }
    let policy
    try { policy = policies.policyFor(client, rules) } catch { return { ok: false, reason: 'no-client' } }
    return { ok: true, client: { rules, openConnection: (options) => openConnection(client, rules, policy, options) } }
  }

  function openConnection(client, rules, policy, { onEnd, context } = {}) {
    if (killed) throw new core.RelayRefusal('killed')
    let peer = peers.get(client)
    if (!peer) {
      const guard = core.createRelayGuard(policy, {
        dialHost: dialler(dial), dialHostUdp: dialUdp && dialler(dialUdp), authorizeDestination: mayReach, reserve: hold, connectTimeoutMs,
        clock: { now: () => performance.now() }, // for the idle cut only: a clock nobody sets
      })
      peers.set(client, peer = { guard, connections: new Set(), held: 0 })
    } else peer.guard.replacePolicy(policy)
    const admitted = peer.guard.connect({ kind: 'key', fingerprint: client })
    if (!admitted.ok) { tidy({ client, peer }); throw new core.RelayRefusal(admitted.reason) }
    const conn = {
      client, context, rules, peer, core: admitted.connection, onEnd,
      touch: () => admitted.connection.frame(),
      openStream: (req) => openStream(conn, req),
      end: (reason) => admitted.connection.end(reason),
      get ended() { return admitted.connection.ended !== null },
      get open() { return admitted.connection.streams },
    }
    peer.connections.add(conn)
    stats(client).connections += 1
    counters.connections.open += 1
    counters.connections.opened += 1
    event({ event: 'connection-open', client })
    admitted.connection.onEnd(({ reason }) => {
      peer.connections.delete(conn)
      tidy(conn)
      stats(client).connections -= 1
      counters.connections.open -= 1
      add(counters.ended, `connection:${reason}`)
      event({ event: 'connection-end', client, reason, bytes: admitted.connection.bytes })
      try { onEnd?.(reason) } catch { /* the session's callback */ }
    })
    return conn
  }

  /** Forget a peer's guard once it holds nothing: no connection, and no stream open or being opened (they count against its caps). */
  function tidy({ client, peer }) {
    if (peer.connections.size === 0 && peer.held === 0 && peers.get(client) === peer) peers.delete(client)
  }

  /** Open one stream, or throw the core's `RelayRefusal` (`reason`, `closeCode`). */
  async function openStream(conn, { type, host, port, onEnd }) {
    const req = { conn, type, host, port }
    let lease
    try { lease = await conn.core.openStream({ type, host, port, context: req }) } catch (e) { refused(req, e); throw e }
    if (gone(req)) lease.end('revoked', WISP_CLOSE.HostBlocked) // it went between the dial and the stream's listing
    if (onEnd) lease.onEnd(({ reason, closeCode }) => onEnd(reason, closeCode))
    return { ...lease, account: (direction, n) => { count(req.stream, direction, n); return lease.account(direction, n) } }
  }

  /** What a stream moved. Counted before the caps are asked: the chunk that breaks one was read, so it is recorded and metered. */
  function count(stream, direction, n) {
    if (!streams.has(stream)) return
    const st = stats(stream.conn.client)
    if (direction === 'up') { stream.bytesUp += n; st.bytesUp += n } else { stream.bytesDown += n; st.bytesDown += n }
    counters.bytes[direction] += n
  }

  function refused(req, e) {
    const reason = e?.reason ?? 'connect-failed'
    add(counters.refused, reason)
    stats(req.conn.client).refused += 1
    event({
      event: 'refused', client: req.conn.client, type: req.type, host: typeof req.host === 'string' ? req.host.slice(0, 253) : undefined, port: Number.isSafeInteger(req.port) ? req.port : undefined,
      reason, closeCode: e?.closeCode, addressClass: e?.refused?.[0]?.class, address: ['address-refused', 'cap-per-host'].includes(reason) ? req.address : undefined, egressCode: req.egressCode, budget: req.budget,
    })
  }

  function closed(stream, reason) {
    const { conn } = stream
    streams.delete(stream)
    stats(conn.client).streams -= 1
    counters.streams.open -= 1
    add(counters.ended, reason)
    event({ event: 'end', client: conn.client, type: stream.type, host: stream.host, port: stream.port, address: stream.address, addressClass: stream.class, bytesUp: stream.bytesUp, bytesDown: stream.bytesDown, durationMs: Math.max(0, now() - stream.startedAt), reason })
  }

  return {
    admit,
    /** End every connection and stream now, and refuse everything afterwards. Cannot be undone. */
    kill(reason = 'killed') {
      if (killed) return
      killed = true
      killReason = reason
      for (const { guard, connections } of [...peers.values()]) {
        if (reason !== 'killed') for (const conn of [...connections]) conn.end(reason)
        guard.kill(reason)
      }
      event({ event: 'killed', reason })
    },
    get killed() { return killed },
    /** End the streams `test(stream)` picks (a revoked destination grant). A test that throws picks the stream. */
    endStreams(test, reason, closeCode = WISP_CLOSE.HostBlocked) {
      for (const s of [...streams]) { let hit = false; try { hit = test(s) } catch { hit = true } if (hit) s.lease.end(reason, closeCode) }
    },
    /** The open streams, for the provider's `connections` list. */
    streams: () => [...streams],
    counters: () => ({
      killed, killReason, clients: clients.size,
      connections: { ...counters.connections }, streams: { ...counters.streams }, bytes: { ...counters.bytes },
      refused: { ...counters.refused }, ended: { ...counters.ended },
      perClient: Object.fromEntries([...clients].map(([k, v]) => [k, { ...v }])),
    }),
  }
}

const CONTINUE = 0x03 // the frames' types
const CLOSE = 0x04

/** How the core's session names the end of a stream, in the names this package's audit has always used. */
const STREAM_ENDS = { 'client-closed': 'consumer-left', closed: 'consumer-left', 'remote-closed': 'closed', 'network-error': 'origin-error', 'max-queued-bytes': 'stream-abuse' }

/**
 * The events of a destination, as the core's session hears them. `error`, or a `close` with no `end` before it, is a failure
 * (`onFail`), whichever comes first and whether or not the other follows: the core waits for `close`, which a connected
 * datagram socket does not send after an error.
 */
const listen = (socket, onFail) => (name, cb) => socket.on(name, name === 'error' || name === 'close' ? onFail : cb)

/**
 * A TCP destination as the core's session is given it: one write in flight, the rest queued here, at most `limit` frames, as this
 * package has always bounded a stream whose destination does not read. `onWrite(n)` counts the bytes at each write; a no writes
 * nothing. `granting(written, done)` tells the session of a frame written, the `written`th. There is no `end`: a stream the client
 * closed is over now, with its place in the caps, so its socket is closed now too.
 */
function pacedSocket(socket, limit, { onOver, onWrite, onFail, granting }) {
  const queue = []
  let busy = false
  let written = 0
  const next = () => {
    if (busy || queue.length === 0) return
    const [bytes, done] = queue.shift()
    if (!onWrite(bytes.byteLength)) return
    busy = true
    try { socket.write(bytes, () => { busy = false; written += 1; granting(written, done); next() }) } catch { onFail() }
  }
  return {
    on: listen(socket, onFail),
    write(bytes, done) {
      if (queue.length + (busy ? 1 : 0) >= limit) { onOver(); return }
      queue.push([bytes, done])
      next()
    },
    pause: () => socket.pause(),
    resume: () => socket.resume(),
    destroy() { queue.length = 0; socket.destroy() },
  }
}

/** A UDP destination: a datagram that does not fit one frame is dropped, never cut into several. */
function wholeDatagrams(socket, max, { onFail }) {
  const on = listen(socket, onFail)
  return {
    on: (name, cb) => on(name, name === 'message' ? (m) => { if (m.byteLength <= max) cb(m) } : cb),
    send: (bytes) => socket.send(bytes),
    close: () => socket.close(),
  }
}

/**
 * Serve one Wisp session with the core's `createWispServer`, over egress's stream pair (`framedStreamTransport`) and a
 * connection of `createCoreWispGuard`. `onEnd` gets the first cause
 * there was: what `end` was given, the guard's reason, the carrier's, or `bad-frame` when the client broke the protocol.
 */
export function serveCoreWispSession(core, { transport, connection, version = 2, udp = false, bufferFrames = 64, maxQueuedBytes = 16 << 20, handshakeTimeoutMs = 10_000, onEnd }) {
  let cause = null
  const because = (reason) => { cause ??= reason }
  /**
   * What a CONTINUE may say. A client sets its count to the figure when it hears it, while frames it sent before are on the way,
   * so all the figures of a stream add up. The core says what fits now; that sum is kept to what the stream has written and
   * `limit` more. A client that follows CONTINUE then never has more than `limit` frames waiting, however long the link is, and
   * is not closed for it.
   */
  const frames = Math.min(Math.max(bufferFrames, 2), 65535)
  const limit = 2 * bufferFrames
  let now = null // { stream, written } while the core is told that a frame was written: it sends its CONTINUE from inside that call
  const queuedBytes = Math.max(maxQueuedBytes, 1024)
  const intake = createWispIntake({ transport, maxQueuedBytes: queuedBytes, maxEarlyDatagrams: frames })
  const windowed = Object.create(transport, {
    onMessage: { value: intake.onMessage },
    pauseReceive: { value: intake.pauseReceive },
    resumeReceive: { value: intake.resumeReceive },
    send: {
      value(frame) {
        if (frame[0] === CLOSE) intake.closed(new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(1, true))
        if (!now || frame[0] !== CONTINUE) { transport.send(frame); return }
        const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength)
        const figure = Math.min(view.getUint32(5, true), now.written + limit - now.stream.granted)
        if (figure <= 0) return
        now.stream.granted += figure
        view.setUint32(5, figure, true)
        transport.send(frame)
      },
    },
  })
  const face = {
    client: connection.core.client,
    frame: () => connection.touch(),
    onEnd: (cb) => connection.core.onEnd((e) => { because(e.reason); cb(e) }),
    close: (reason) => connection.end(cause ?? reason),
    async openStream(req) {
      const arriving = intake.connect(req.type === 'udp')
      const lease = await connection.openStream(req)
      intake.opened(arriving)
      const onFail = () => lease.end('origin-error', WISP_CLOSE.NetworkError)
      const release = (reason) => lease.release(STREAM_ENDS[reason] ?? cause ?? reason)
      if (req.type === 'udp') return { ...lease, release, socket: wholeDatagrams(lease.socket, transport.maxMessageBytes - 5, { onFail }) }
      const stream = { granted: frames }
      const socket = pacedSocket(lease.socket, limit, {
        granting: (written, done) => { now = { stream, written }; try { done() } finally { now = null } intake.written(arriving) },
        onFail, onWrite: (n) => lease.account('up', n), onOver: () => lease.end('grant-exceeded', WISP_CLOSE.ConnThrottled),
      })
      // The core counts a frame when it arrives. It waits here until it is written, and only then has it moved.
      return { ...lease, release, socket, account: (direction, n) => direction === 'up' || lease.account(direction, n) }
    },
  }
  const server = core.createWispServer({
    guard: { udpAvailable: udp, connect: () => ({ ok: true, connection: face }) }, // admitted already: the opt-in, then the guard
    bufferFrames: frames, maxQueuedBytes: queuedBytes, handshakeTimeoutMs,
    requireUdpExtension: true,
    onEvent: (e) => { if (e.type === 'protocol-error') because('bad-frame') },
  })
  transport.onClose((info) => because(info?.reason ?? 'consumer-left'))
  let ended = false
  const over = (reason) => { ended = true; onEnd?.(cause ?? reason) }
  server.serve(windowed, { version }).then((r) => over(r.reason), () => { transport.close(); over('closed') })
  transport.start()
  return {
    get ended() { return ended },
    end(reason) { because(reason); connection.end(reason) },
  }
}

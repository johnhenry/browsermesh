/**
 * wisp-guard.mjs -- the one place a Wisp stream is admitted or refused, counted, timed out and killed.
 *
 * Shaped like the shared core's guard (`createRelayGuard` of `@johnhenry/wsh/wisp`, johnhenry/wsh#363, `spec/wisp-core.md`
 * section 6): the same order of checks, the same refusal reasons and Wisp close codes, the same caps under the relay policy
 * format's names, a kill switch and counters. The egress provider plugs its own rules in where the core leaves room for an
 * embedder: `authorizeDestination` (the grant a `connect` would need), `reserve` (egress's own budgets) and `dial` (the
 * provider's checked dial). When the core ships, this file is replaced by it and those three hooks are what egress passes.
 *
 * One difference from the core, which a move has to keep: here each client is admitted with ITS OWN effective rules (the
 * provider's ceiling narrowed by its grant's block), while `caps.total` is the guard's.
 *
 * Imports no `node:` module and no wsh.
 */
import { checkHost } from './destination.mjs'
import { MAIL_PORTS, portAdmitted } from './wisp-policy.mjs'
import { WISP_CLOSE } from './wisp-frames.mjs'

const unref = (t) => { t?.unref?.(); return t }

/** A refused stream: the reason (the core's name for it) and the Wisp CLOSE code the client is sent. */
export class WispRefusal extends Error {
  constructor(reason, closeCode, extra = {}) {
    super(reason)
    this.name = 'WispRefusal'
    this.reason = reason
    this.closeCode = closeCode
    Object.assign(this, extra)
  }
}

/** What a failed `dial` means, as a refusal (duck-typed on wsh's `AddressGuardError` codes and Node's). */
function dialRefusal(e) {
  const c = e?.code
  if (c === 'ADDRESS_REFUSED') return new WispRefusal('address-refused', WISP_CLOSE.HostBlocked, { addressClass: e.refused?.[0]?.class })
  if (c === 'NAME_NOT_FOUND' || c === 'ENOTFOUND') return new WispRefusal('name-not-found', WISP_CLOSE.UnreachableHost)
  if (c === 'LOOKUP_FAILED' || c === 'EAI_AGAIN') return new WispRefusal('lookup-failed', WISP_CLOSE.UnreachableHost)
  if (c === 'CONNECTION_REFUSED' || c === 'ECONNREFUSED') return new WispRefusal('connect-refused', WISP_CLOSE.ConnRefused)
  if (c === 'TIMEOUT' || c === 'ETIMEDOUT') return new WispRefusal('timeout', WISP_CLOSE.NoResponse)
  if (c === 'UNREACHABLE' || c === 'EHOSTUNREACH' || c === 'ENETUNREACH') return new WispRefusal('unreachable', WISP_CLOSE.UnreachableHost)
  return new WispRefusal('connect-failed', WISP_CLOSE.NetworkError)
}

/**
 * @param {object} opts
 * @param {{ caps: { total: number } }} opts.rules - the provider's ceiling (effective `streamRules`): `caps.total` bounds every stream
 * @param {(r: { host: string, port: number, signal: AbortSignal, timeoutMs: number }) => Promise<{ socket: object, address: string, class: string }>} opts.dial
 *   resolve once, check, connect to the address that was checked; PUBLIC addresses only (the egress provider passes its `dial` with `wide: true`)
 * @param {Function} [opts.dialUdp] - the same for a datagram socket. Absent: UDP is refused whatever the rules say
 * @param {(address: string) => string} [opts.classifyAddress] - judges the address actually dialled again (wsh's classifier from `./node`);
 *   without it the dial's own `class` is trusted
 * @param {(r: { client: string, type: 'tcp'|'udp', host: string, port: number }) => (true|{ ok: true }|{ reason: string, closeCode?: number }|Promise<any>)} [opts.authorizeDestination]
 *   the embedder's rule; it can only narrow. Its `ok` answer is handed to `reserve` and to the stream as `grant`
 * @param {(r: { client: string, type: string, host: string, port: number, grant: object, context: unknown }) => ({ release(): void, account?(direction: 'up'|'down', n: number): (true|string), opened?(end: (reason: string) => void): void }|{ reason: string, closeCode?: number })} [opts.reserve]
 *   the embedder's own budgets for one more stream: `release` frees them, `account` may end the stream with a reason (`byte-budget`),
 *   `opened` gets a function that ends it (a time budget). `context` is what the connection was opened with
 * @param {number[]} [opts.blockedPorts] - refused for TCP besides the mail ports (which always are)
 * @param {number[]} [opts.blockedUdpPorts] - refused for UDP besides the mail ports
 * @param {number} [opts.connectTimeoutMs=15000]
 * @param {{ now(): number }} [opts.clock]
 * @param {(event: object) => void} [opts.onEvent] - one record per admit, refusal, open and end; never contents
 * @param {number} [opts.maxTracked=10000] - clients remembered in the counters (idle ones are forgotten first)
 */
export function createWispGuard({ rules, dial, dialUdp, classifyAddress, authorizeDestination, reserve, blockedPorts = [], blockedUdpPorts = [], connectTimeoutMs = 15_000, clock, onEvent, maxTracked = 10_000 } = {}) {
  if (!rules?.caps) throw new TypeError('createWispGuard: rules (the effective ceiling) are required')
  if (typeof dial !== 'function') throw new TypeError('createWispGuard: dial is required')
  const now = clock?.now ?? Date.now
  const blockedTcp = new Set([...MAIL_PORTS, ...blockedPorts])
  const blockedUdp = new Set([...MAIL_PORTS, ...blockedUdpPorts])
  let killed = false
  let killReason = null
  let total = 0
  const connections = new Set()
  const clients = new Map() // client -> { connections, streams, hosts: Map<address, n>, bytesUp, bytesDown, refused }
  const counters = { connections: { open: 0, opened: 0 }, streams: { open: 0, opened: 0, tcp: 0, udp: 0 }, bytes: { up: 0, down: 0 }, refused: {}, ended: {} }
  const event = (record) => { if (onEvent) { try { onEvent({ at: now(), ...record }) } catch { /* a sink never breaks a stream */ } } }

  const stats = (client) => {
    let s = clients.get(client)
    if (!s) {
      s = { connections: 0, streams: 0, hosts: new Map(), bytesUp: 0, bytesDown: 0, refused: 0 }
      clients.set(client, s)
      if (clients.size > maxTracked) for (const [k, v] of clients) { if (v.streams === 0 && v.connections === 0) { clients.delete(k); break } }
    }
    return s
  }

  /**
   * Admit one client (the transport's verified identity, here the channel's peer) with its effective rules.
   * @returns {{ ok: true, client: { openConnection(opts?: { onEnd?: Function }): object } } | { ok: false, reason: string }}
   */
  function admit(client, { rules: clientRules } = {}) {
    if (killed) { event({ event: 'refused', client, reason: 'killed' }); return { ok: false, reason: 'killed' } }
    if (typeof client !== 'string' || !client) return { ok: false, reason: 'no-client' }
    const effective = clientRules ?? rules
    return {
      ok: true,
      client: {
        rules: effective,
        openConnection: ({ onEnd, context } = {}) => openConnection(client, effective, onEnd, context),
      },
    }
  }

  function openConnection(client, effective, onEnd, context) {
    if (killed) throw new WispRefusal('killed', WISP_CLOSE.HostBlocked)
    const caps = effective.caps
    const idleMs = caps.idleTimeout * 1000
    const conn = {
      client, context, rules: effective, streams: new Set(), opening: 0, bytes: 0, ended: false, endReason: null, idleTimer: null,
      /** A frame arrived or was sent: the empty-connection idle clock starts again. */
      touch() { if (!conn.ended) armIdle() },
      openStream: (req) => openStream(conn, req),
      end: (reason) => endGuardConnection(conn, reason),
      get open() { return conn.streams.size },
    }
    const armIdle = () => {
      clearTimeout(conn.idleTimer)
      if (conn.streams.size === 0 && conn.opening === 0) conn.idleTimer = unref(setTimeout(() => endGuardConnection(conn, 'idle'), idleMs))
    }
    conn.armIdle = armIdle
    conn.onEnd = onEnd
    connections.add(conn)
    stats(client).connections += 1
    counters.connections.open += 1
    counters.connections.opened += 1
    event({ event: 'connection-open', client })
    armIdle()
    return conn
  }

  function endGuardConnection(conn, reason) {
    if (conn.ended) return
    conn.ended = true
    conn.endReason = reason
    clearTimeout(conn.idleTimer)
    const closeCode = reason === 'cap-bytes-per-connection' ? WISP_CLOSE.ConnThrottled : reason === 'idle' ? WISP_CLOSE.TransferTimeout : WISP_CLOSE.Unknown
    for (const s of [...conn.streams]) endStream(s, reason, closeCode)
    connections.delete(conn)
    const st = clients.get(conn.client)
    if (st) st.connections -= 1
    counters.connections.open -= 1
    counters.ended[`connection:${reason}`] = (counters.ended[`connection:${reason}`] ?? 0) + 1
    event({ event: 'connection-end', client: conn.client, reason, bytes: conn.bytes })
    try { conn.onEnd?.(reason) } catch { /* the session's callback */ }
  }

  function refuse(conn, req, refusal) {
    counters.refused[refusal.reason] = (counters.refused[refusal.reason] ?? 0) + 1
    stats(conn.client).refused += 1
    event({ event: 'refused', client: conn.client, type: req.type, host: typeof req.host === 'string' ? req.host.slice(0, 253) : undefined, port: Number.isSafeInteger(req.port) ? req.port : undefined, reason: refusal.reason, closeCode: refusal.closeCode, addressClass: refusal.addressClass, address: refusal.address, egressCode: refusal.egressCode, budget: refusal.budget })
    return refusal
  }

  /**
   * Open one stream, or throw a `WispRefusal`. Each step refuses before the next runs, so a refused request costs no lookup
   * and no dial: killed, UDP off, mail and blocked ports, ports outside the rules, a host that is not a destination, the
   * embedder's grant, the stream caps, then one checked dial, the address class, and the per-host cap on the address dialled.
   * @param {object} conn
   * @param {{ type: 'tcp'|'udp', host: string, port: number, signal?: AbortSignal, onEnd?: (reason: string, closeCode: number) => void }} req
   */
  async function openStream(conn, req) {
    const { type, port } = req
    const caps = conn.rules.caps
    if (killed || conn.ended) throw refuse(conn, req, new WispRefusal('killed', WISP_CLOSE.HostBlocked))
    if (type === 'udp' && (!conn.rules.udp || typeof dialUdp !== 'function')) throw refuse(conn, req, new WispRefusal('udp-off', WISP_CLOSE.HostBlocked))
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw refuse(conn, req, new WispRefusal('invalid-host', WISP_CLOSE.InvalidInfo))
    if (MAIL_PORTS.includes(port)) throw refuse(conn, req, new WispRefusal('mail-port', WISP_CLOSE.HostBlocked))
    if ((type === 'udp' ? blockedUdp : blockedTcp).has(port)) throw refuse(conn, req, new WispRefusal('port-blocked', WISP_CLOSE.HostBlocked))
    if (!portAdmitted(conn.rules, port)) throw refuse(conn, req, new WispRefusal('port-refused', WISP_CLOSE.HostBlocked))
    // Egress's destination rules: a lowercase DNS name or a canonical IPv4 literal. An IPv6 literal or a legacy spelling is refused here, before any rule is asked.
    let host
    try { host = checkHost(req.host).host } catch { throw refuse(conn, req, new WispRefusal('invalid-host', WISP_CLOSE.InvalidInfo)) }
    let grant = { ok: true }
    if (authorizeDestination) {
      let verdict
      try { verdict = await authorizeDestination({ client: conn.client, type, host, port, context: conn.context }) } catch { verdict = { reason: 'no-grant' } }
      if (verdict !== true && verdict?.ok !== true) throw refuse(conn, req, new WispRefusal(verdict?.reason ?? 'no-grant', verdict?.closeCode ?? WISP_CLOSE.HostBlocked, { egressCode: verdict?.egressCode, budget: verdict?.budget }))
      if (verdict !== true) grant = verdict
    }
    if (killed || conn.ended) throw refuse(conn, req, new WispRefusal('killed', WISP_CLOSE.HostBlocked))
    const st = stats(conn.client)
    if (conn.streams.size + conn.opening >= caps.streamsPerConnection) throw refuse(conn, req, new WispRefusal('cap-per-connection', WISP_CLOSE.ConnThrottled))
    if (st.streams >= caps.perClient) throw refuse(conn, req, new WispRefusal('cap-per-client', WISP_CLOSE.ConnThrottled))
    if (total >= rules.caps.total) throw refuse(conn, req, new WispRefusal('cap-total', WISP_CLOSE.ConnThrottled))
    let reservation = null
    if (reserve) {
      const r = reserve({ client: conn.client, type, host, port, grant, context: conn.context })
      if (!r || typeof r.release !== 'function') throw refuse(conn, req, new WispRefusal(r?.reason ?? 'budget', r?.closeCode ?? WISP_CLOSE.ConnThrottled, { egressCode: r?.egressCode, budget: r?.budget }))
      reservation = r
    }
    // Counted from here: a stream being opened holds its place in every cap, so concurrent opens cannot pass one.
    conn.opening += 1
    st.streams += 1
    total += 1
    clearTimeout(conn.idleTimer)
    let placed = true
    const unplace = () => { if (!placed) return; placed = false; st.streams -= 1; total -= 1; reservation?.release() }
    const ac = new AbortController()
    const onAbort = () => ac.abort(req.signal.reason)
    req.signal?.addEventListener('abort', onAbort, { once: true })
    let dialed
    let timer
    try {
      const timeout = new Promise((_, reject) => { timer = unref(setTimeout(() => { ac.abort(new Error('connect timeout')); reject(Object.assign(new Error('connect timed out'), { code: 'TIMEOUT' })) }, connectTimeoutMs)) })
      timeout.catch(() => {})
      const dialer = type === 'udp' ? dialUdp : dial
      dialed = await Promise.race([dialer({ host, port, wide: true, signal: ac.signal, timeoutMs: connectTimeoutMs }), timeout])
      if (!dialed || typeof dialed !== 'object' || !dialed.socket) throw Object.assign(new Error('dial returned no socket'), { code: 'FAILED' })
    } catch (e) {
      conn.opening -= 1
      unplace()
      conn.armIdle()
      throw refuse(conn, req, dialRefusal(e))
    } finally {
      clearTimeout(timer)
      req.signal?.removeEventListener('abort', onAbort)
    }
    conn.opening -= 1
    const destroy = () => { try { if (type === 'udp') dialed.socket.close(); else dialed.socket.destroy() } catch { /* closed */ } }
    // Judged on the address actually dialled: public only, whatever the dial was configured to allow for named destinations.
    const address = typeof dialed.address === 'string' ? dialed.address.slice(0, 64) : undefined
    const addressClass = classifyAddress && address ? classifyAddress(address) : dialed.class
    if (dialed.class !== 'public' || addressClass !== 'public') {
      destroy(); unplace(); conn.armIdle()
      throw refuse(conn, req, new WispRefusal('address-refused', WISP_CLOSE.HostBlocked, { addressClass: addressClass !== 'public' ? addressClass : dialed.class, address }))
    }
    if (killed || conn.ended) { destroy(); unplace(); throw refuse(conn, req, new WispRefusal('killed', WISP_CLOSE.HostBlocked)) }
    const onHost = st.hosts.get(address) ?? 0
    if (onHost >= caps.perHost) { destroy(); unplace(); conn.armIdle(); throw refuse(conn, req, new WispRefusal('cap-per-host', WISP_CLOSE.ConnThrottled, { address })) }
    st.hosts.set(address, onHost + 1)

    const stream = {
      type, host, port, address, class: addressClass, socket: dialed.socket, grant, conn, ended: false, endReason: null, bytesUp: 0, bytesDown: 0, startedAt: now(), idleTimer: null,
      onEnd: req.onEnd,
      /** Count bytes against the connection's cap and the embedder's budgets; false (after ending what was spent) when one is. */
      account(direction, n) {
        if (stream.ended) return false
        if (direction === 'up') { stream.bytesUp += n; st.bytesUp += n; counters.bytes.up += n } else { stream.bytesDown += n; st.bytesDown += n; counters.bytes.down += n }
        conn.bytes += n
        if (conn.bytes > caps.bytesPerConnection) { endGuardConnection(conn, 'cap-bytes-per-connection'); return false }
        const verdict = reservation?.account ? reservation.account(direction, n) : true
        if (verdict !== true) { endStream(stream, typeof verdict === 'string' ? verdict : 'budget', WISP_CLOSE.ConnThrottled); return false }
        stream.touch()
        return true
      },
      touch() {
        if (stream.ended) return
        clearTimeout(stream.idleTimer)
        stream.idleTimer = unref(setTimeout(() => endStream(stream, 'idle', WISP_CLOSE.TransferTimeout), caps.idleTimeout * 1000))
      },
      /** The stream is over (the client closed it, the destination did, or a budget did): every count it held is freed. */
      release(reason) { endStream(stream, reason, null) },
    }
    stream.free = () => {
      unplace()
      const n = (st.hosts.get(address) ?? 1) - 1
      if (n <= 0) st.hosts.delete(address); else st.hosts.set(address, n)
    }
    conn.streams.add(stream)
    counters.streams.open += 1
    counters.streams.opened += 1
    counters.streams[type] += 1
    stream.touch()
    try { reservation?.opened?.((reason) => endStream(stream, reason, WISP_CLOSE.ConnThrottled)) } catch { /* the embedder's callback */ }
    event({ event: 'open', client: conn.client, type, host, port, address, addressClass, grant })
    return stream
  }

  /** End one stream: free its counts, tell the session (`onEnd(reason, closeCode)`, unless the session itself released it). */
  function endStream(stream, reason, closeCode) {
    if (stream.ended) return
    stream.ended = true
    stream.endReason = reason
    clearTimeout(stream.idleTimer)
    stream.free()
    const conn = stream.conn
    conn.streams.delete(stream)
    counters.streams.open -= 1
    counters.ended[reason] = (counters.ended[reason] ?? 0) + 1
    event({ event: 'end', client: conn.client, type: stream.type, host: stream.host, port: stream.port, address: stream.address, addressClass: stream.class, bytesUp: stream.bytesUp, bytesDown: stream.bytesDown, durationMs: Math.max(0, now() - stream.startedAt), reason })
    if (closeCode !== null) { try { stream.onEnd?.(reason, closeCode) } catch { /* the session's callback */ } }
    if (!conn.ended) conn.armIdle()
  }

  return {
    admit,
    /** End every connection and stream now, and refuse everything afterwards. Cannot be undone. */
    kill(reason = 'killed') {
      if (killed) return
      killed = true
      killReason = reason
      for (const conn of [...connections]) endGuardConnection(conn, reason)
      event({ event: 'killed', reason })
    },
    get killed() { return killed },
    /** End one client's connections (a revoked opt-in): `reason` goes to each. */
    endClient(client, reason) { for (const conn of [...connections]) if (conn.client === client) endGuardConnection(conn, reason) },
    /** End the streams `test(stream)` picks (a revoked destination grant). */
    endStreams(test, reason, closeCode = WISP_CLOSE.HostBlocked) {
      for (const conn of [...connections]) for (const s of [...conn.streams]) { let hit = false; try { hit = test(s) } catch { hit = true } if (hit) endStream(s, reason, closeCode) }
    },
    /** The open streams, for the provider's `connections` list. */
    streams() { return [...connections].flatMap((c) => [...c.streams]) },
    counters() {
      return {
        killed, killReason, clients: clients.size,
        connections: { ...counters.connections }, streams: { ...counters.streams }, bytes: { ...counters.bytes },
        refused: { ...counters.refused }, ended: { ...counters.ended },
        perClient: Object.fromEntries([...clients].map(([k, v]) => [k, { connections: v.connections, streams: v.streams, bytesUp: v.bytesUp, bytesDown: v.bytesDown, refused: v.refused }])),
      }
    },
  }
}

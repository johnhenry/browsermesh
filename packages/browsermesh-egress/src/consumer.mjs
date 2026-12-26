/**
 * consumer.mjs -- `connectEgress`: open TCP connections and look up names through ONE provider pod.
 *
 *   const link = await connectEgress(service, providerPodId)
 *   const socket = await link.connect('registry.example', 443)   // a netway StreamSocket: read(), write(), end() (half-close), close()
 *   const addresses = await link.lookup('registry.example')      // IPv4 strings; rejects `name-not-found` for a name that does not exist
 *   net.addBackend('tcp', link.asBackend())                      // route a netway VirtualNetwork through it
 *
 * Browser-safe: web-standard globals only, no `node:` import. The provider is pinned: a channel bound to any other pod is
 * refused. A pod id is never a destination (a provider dials a network, never another egress).
 *
 * Backpressure is the socket's: `read()` is the consumer's pause (a socket nobody reads stops the provider's origin after
 * about two windows), `write()` resolves when the bytes have been taken, `end()` is the half-close in both directions.
 */
import { StreamSocket } from '@johnhenry/browsermesh-netway'
import { createStreamLayer } from '@johnhenry/browsermesh-apps/protocol-stream'
import { createAddressMemory } from './address-memory.mjs'
import { checkHost, checkPort, isCanonicalIPv4, looksLikePodId } from './destination.mjs'
import { END_REASONS, EgressError, errorFromAnswer } from './errors.mjs'
import { answerPings, resolveKeepAlive, startLiveness } from './liveness.mjs'
import { NO_BODY_STATUSES, parseTarget } from './http-policy.mjs'
import {
  CONNECT_METHOD, EGRESS_CONSUMER, EGRESS_PROTOCOL, EGRESS_VERSIONS, END_METHOD, FETCH_METHOD, KIND_DOWN, KIND_UP, RESOLVE_METHOD, UDP_METHOD, WISP_METHOD, randomHex,
  createFrameReader, encodeDatagram, signedRequestBytes, validateAddresses, validateFetchAnswer, validateStreamMeta, validateUdpAnswer, validateWispAnswer,
} from './wire.mjs'
import { createWispSocket } from './wisp-socket.mjs'
import { EgressBackend } from './backend.mjs'
import { timerMs } from './internal/timer-ms.mjs'

export const CONSUMER_LIMIT_DEFAULTS = Object.freeze({
  /** Time to open the channel to the provider, ms. */
  openTimeoutMs: 10_000,
  /** Time the provider has to answer a connect or a lookup, ms. */
  requestTimeoutMs: 30_000,
  /** Connections open on this link at once. */
  maxConnections: 32,
  /** Bytes of one stream held unread: with the socket's own window, what a stalled reader can make this side hold, per direction. */
  streamWindowBytes: 256 * 1024,
  /** The receive window of the socket `connect` returns, bytes. */
  socketWindowBytes: 256 * 1024,
  /** Stream rules the provider may break before this side cuts the link. */
  maxViolations: 8,
})

const unref = (t) => { t?.unref?.(); return t }

function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  promise.catch(() => {})
  return { promise, resolve, reject }
}

function within(promise, ms, make) {
  let timer
  const guard = new Promise((_, reject) => { timer = unref(setTimeout(() => reject(make()), timerMs(ms))) })
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer))
}

function resolveLimits(given = {}) {
  if (!given || typeof given !== 'object' || Array.isArray(given)) throw new TypeError('connectEgress: limits must be an object')
  for (const name of Object.keys(given)) if (!Object.hasOwn(CONSUMER_LIMIT_DEFAULTS, name)) throw new TypeError(`connectEgress: limits.${name} is not a limit (known: ${Object.keys(CONSUMER_LIMIT_DEFAULTS).join(', ')})`)
  const out = { ...CONSUMER_LIMIT_DEFAULTS, ...given }
  for (const [k, v] of Object.entries(out)) if (!Number.isSafeInteger(v) || v <= 0) throw new TypeError(`connectEgress: limits.${k} must be a positive integer`)
  return out
}

/**
 * What a failed channel open means, as an error. Each failure the open can have gets its own code, so a page can tell the person
 * what to do: the provider refused this pod (`provider-not-authorized`: no grant for the protocol; `provider-refused`: the channel
 * service itself would not take the link), the provider does not offer `egress` (`provider-no-egress`), speaks no common version
 * (`provider-version`), did not answer in time (`provider-timeout`), or this pod has no link to it at all (`provider-not-found`).
 * `provider-unreachable` stays the catch-all for what none of these names.
 */
function openFailure(e) {
  if (e instanceof EgressError) return e
  const reason = e?.reason
  if (reason === 'not-authorized' || e?.code === -32003) return new EgressError('provider-not-authorized')
  // `unsupported`: the pod answered no channel hello (it runs no channel service), so it offers no protocol at all.
  if (reason === 'unknown-protocol' || reason === 'unsupported' || e?.code === -32601) return new EgressError('provider-no-egress')
  if (reason === 'unsupported-version') return new EgressError('provider-version')
  if (reason === 'refused' || reason === 'too-many-peers' || reason === 'bad-handshake') return new EgressError('provider-refused')
  if (reason === 'timeout') return new EgressError('provider-timeout')
  if (e?.name === 'AbortError' || reason === 'cancelled') return new EgressError('aborted')
  // The mesh has no session to the provider (never connected, or the connection is gone): nothing was sent.
  if (typeof e?.message === 'string' && /no active session|has no transport|unreachable peer/.test(e.message)) return new EgressError('provider-not-found')
  return new EgressError('provider-unreachable')
}

/** The reasons a provider gives when it closes a channel (`channel.remoteReason`), as this package names them. Anything else is `provider-closed`. */
const REMOTE_REASONS = Object.freeze({
  stopped: 'provider-stopped',
  'not serving': 'provider-stopped',
  'authorization revoked': 'revoked',
  'not an egress consumer this pod serves': 'provider-refused',
  'too many malformed requests': 'protocol-violation',
  'stream rules broken': 'protocol-violation',
})

/** What a failed request means, as an error. */
function requestFailure(e) {
  if (e instanceof EgressError) return e
  const reason = e?.reason
  if (reason === 'timeout') return new EgressError('provider-timeout')
  if (reason === 'not-authorized') return new EgressError('provider-not-authorized')
  if (reason === 'method-not-found' || e?.code === -32601) return new EgressError('provider-no-form')
  if (reason === 'channel-closed' || reason === 'stream-abuse') return new EgressError('provider-closed')
  if (e?.name === 'AbortError' || reason === 'cancelled') return new EgressError('aborted')
  return new EgressError('unknown')
}

/**
 * @param {object} service - a mesh service with the protocol channel (`attachService(node, undefined, createMeshProtocolService())`, or its `.api`)
 * @param {string} provider - the pod id of the provider. The channel is pinned to it.
 * @param {object} [opts]
 * @param {AbortSignal} [opts.signal] - aborts opening the link
 * @param {object} [opts.limits] - see `CONSUMER_LIMIT_DEFAULTS`
 * @param {(bytes: Uint8Array, info: { peer: string }) => (string|Promise<string>)} [opts.signRequest]
 *   Sign each connect and lookup for the provider's `verifyRequest`. The package picks no cryptography.
 * @param {string} [opts.protocol='egress']
 * @param {false|true|{ intervalMs?: number, misses?: number }} [opts.keepAlive] - the link's keep-alive (default: a ping every 5 s, gone after 3 silent
 *   intervals, so a provider that vanished is noticed in about 15 s); `false` turns it off (the transport's own timers then decide, in minutes)
 * @param {boolean|{ ttlMs?: number, maxEntries?: number }} [opts.mapAddresses=false] - remember what this link's lookups answered, and when a provider refuses an
 *   ADDRESS (`no-grant`), ask for the name that address was answered for instead (a guest OS connects by the address it was given)
 * @returns {Promise<{ peer: string, closed: boolean, closeReason: string|undefined, whenClosed: Promise<{ reason: string }>, onClose: Function, connect: Function, lookup: Function, fetch: Function, udp: Function, namesFor: Function, asBackend: Function, stats: Function, close: Function }>}
 */
export async function connectEgress(service, provider, { signal, limits: limitOptions, signRequest, protocol = EGRESS_PROTOCOL, onLog, keepAlive: keepAliveOption, mapAddresses = false } = {}) {
  const api = service && typeof service === 'object' ? (service.api ?? service) : null
  if (typeof api?.openProtocol !== 'function') throw new TypeError('connectEgress: the first argument is a mesh service with openProtocol (createMeshProtocolService)')
  if (typeof provider !== 'string' || !provider) throw new TypeError('connectEgress: the provider\'s pod id is required: the link is pinned to it')
  if (signRequest !== undefined && typeof signRequest !== 'function') throw new TypeError('connectEgress: signRequest must be a function')
  const limits = resolveLimits(limitOptions)
  const keepAlive = resolveKeepAlive(keepAliveOption, 'connectEgress: keepAlive')
  if (mapAddresses !== false && mapAddresses !== true && (!mapAddresses || typeof mapAddresses !== 'object' || Array.isArray(mapAddresses))) throw new TypeError('connectEgress: mapAddresses is true, false or { ttlMs, maxEntries }')
  const memory = mapAddresses ? createAddressMemory({ ttlMs: 10 * 60_000, maxEntries: 256, ...(mapAddresses === true ? {} : mapAddresses) }) : null
  let byNameOnly = false // a provider that refused an address and took its name wants names: later connects go straight there

  const pending = new Map() // cid -> entry, from the request until the socket exists
  const active = new Map() // cid -> entry, while the socket lives
  const entries = () => [...pending.values(), ...active.values()]
  let streams
  let channel
  let closed = false
  let closeReason
  let liveness = null
  const closeListeners = new Set()
  const closedSignal = deferred()
  const linkAbort = new AbortController() // aborted with the link's failure: ends the lookups, which have no entry of their own
  let nextCid = 1
  const counters = { connections: 0, refused: 0, lookups: 0, bytesUp: 0, bytesDown: 0, pings: 0, pongs: 0 }

  try {
    channel = await api.openProtocol(provider, protocol, {
      versions: [...EGRESS_VERSIONS],
      timeoutMs: limits.openTimeoutMs,
      signal,
      setup(ch) {
        // Answered whether or not this end pings: a provider that pings is answered, and what it hears is proof this end is there.
        answerPings(ch, () => liveness?.heard())
        streams = createStreamLayer(ch, {
          maxStreams: limits.maxConnections * 2,
          window: limits.streamWindowBytes,
          // The provider's own accounting ends a connection that has moved too much, and says why; this layer's cap must not get there first.
          maxStreamBytes: Number.MAX_SAFE_INTEGER,
          maxViolations: limits.maxViolations,
          onAbuse: () => { closeLink('protocol-violation'); try { ch.close('the provider broke stream rules') } catch { /* gone */ } },
          onLog,
        })
        // The only streams a provider may open are the answer streams of a connection this side asked for, once each.
        let strikes = 0
        streams.onStream((reader, { meta }) => {
          try {
            validateStreamMeta(meta, KIND_DOWN)
            const entry = pending.get(meta.cid)
            if (!entry || entry.reader) throw new EgressError('bad-request', 'No such connection.')
            entry.reader = reader
            entry.ready.resolve(reader)
          } catch (e) {
            // A provider that keeps opening streams nobody asked for is cut off, as one that breaks the stream rules is.
            strikes += 1
            if (strikes > limits.maxViolations) { closeLink('protocol-violation'); try { ch.close('the provider opened streams nobody asked for') } catch { /* gone */ } }
            throw e
          }
        })
        ch.onNotification(END_METHOD, (params) => {
          const entry = pending.get(params?.cid) ?? active.get(params?.cid)
          if (entry && typeof params.reason === 'string' && Object.hasOwn(END_REASONS, params.reason)) entry.endReason = params.reason
        })
      },
    })
  } catch (e) {
    try { streams?.close() } catch { /* gone */ }
    throw openFailure(e)
  }
  if (channel.peer !== provider) {
    try { channel.close('provider pin mismatch') } catch { /* gone */ }
    streams.close()
    throw new EgressError('provider-pin-mismatch', 'The channel is bound to a different pod than the one named; refused.')
  }
  if (!EGRESS_VERSIONS.includes(channel.version)) {
    try { channel.close('unsupported version') } catch { /* gone */ }
    streams.close()
    throw new EgressError('provider-version')
  }
  /** The error an entry (or a lookup) fails with once the link has ended, by why it ended. */
  const closedError = (entry) => {
    if (closeReason === 'local-close') return new EgressError('link-closed')
    if (closeReason === 'provider-gone') return new EgressError('provider-gone')
    return new EgressError(entry?.endReason ? 'connection-ended' : 'provider-closed', undefined, { reason: entry?.endReason })
  }
  /** The code of what was open when the link failed, for the places that find out only afterwards. */
  const closedCode = () => (closeReason === 'local-close' ? 'link-closed' : closeReason === 'provider-gone' ? 'provider-gone' : closeReason !== undefined || channel.closed ? 'provider-closed' : 'connection-ended')

  /** The one place a link ends: records why (the first reason stands), fails what is open, tells the listeners. */
  function closeLink(reason) {
    if (closeReason !== undefined) return
    closeReason = reason
    closed = true
    liveness?.stop()
    linkAbort.abort(closedError())
    for (const e of entries()) e.fail?.(closedError(e))
    try { streams.close() } catch { /* gone */ }
    const info = { reason }
    for (const cb of [...closeListeners]) { try { cb(info) } catch { /* the owner's callback */ } }
    closeListeners.clear()
    closedSignal.resolve(info)
  }

  channel.onClose(() => closeLink(REMOTE_REASONS[channel.remoteReason] ?? 'provider-closed'))
  if (keepAlive && !channel.closed) {
    liveness = startLiveness(channel, {
      ...keepAlive,
      onPing: () => { counters.pings += 1 },
      onPong: () => { counters.pongs += 1 },
      onDead: () => {
        closeLink('provider-gone')
        // The provider is not answering on the mesh link either: end this side of it, so a provider that comes back opens a fresh one.
        try { channel.close('provider gone') } catch { /* gone */ }
        try { api.channel?.link?.(provider)?.close?.('provider gone') } catch { /* gone */ }
      },
    })
  }

  const destinationOf = (host, port) => {
    if (typeof host !== 'string') throw new EgressError('bad-destination', 'The host is not a string.')
    // A pod id is an address on the mesh, never a destination on a network: this is how a chain through a second egress is named.
    if (looksLikePodId(host) || host === provider) throw new EgressError('chaining-refused', 'A mesh pod is not a destination: a provider dials a network, never another egress.')
    const { host: h, kind } = checkHost(host.toLowerCase())
    return { host: h, kind, port: port === undefined ? undefined : checkPort(port) }
  }

  const sign = async (form, fields) => {
    if (!signRequest) return {}
    const nonce = randomHex(16)
    let sig
    try { sig = await signRequest(signedRequestBytes({ form, nonce, ...fields }), { peer: provider }) } catch { sig = undefined }
    if (typeof sig !== 'string' || !sig || sig.length > 2048) throw new EgressError('bad-request', 'The request could not be signed.')
    return { nonce, sig }
  }

  const live = () => { if (closed || channel.closed) throw new EgressError('link-closed') }

  /** Cancel what a failed connect left behind. */
  const abandon = (entry, why) => { pending.delete(entry.cid); entry.reader?.cancel(why).catch(() => {}); entry.ready.promise.then((r) => r.cancel(why).catch(() => {}), () => {}) }

  /**
   * `connect(host, port)`. With `mapAddresses`, a connect to an ADDRESS this link's own lookups answered for a name is tried as asked
   * (a provider with `connectByResolvedAddress` takes it, and dials that address); if the provider refuses it `no-grant`, the names
   * the address was answered for are asked for instead, newest first, at most three, and a provider that took a name is asked for names
   * from then on. Only `no-grant` leads to a name, and only a name this link looked up itself: nothing is invented.
   */
  async function connect(host, port, options) {
    const names = memory && typeof host === 'string' && isCanonicalIPv4(host) ? memory.namesFor(host).slice(0, 3) : []
    if (!names.length) return connectOnce(host, port, options)
    let refusal = null
    if (!byNameOnly) {
      try { return await connectOnce(host, port, options) } catch (e) { if (!(e instanceof EgressError && e.code === 'no-grant')) throw e; refusal = e }
    }
    for (const name of names) {
      try {
        const socket = await connectOnce(name, port, options)
        byNameOnly = true
        return socket
      } catch (e) { if (!(e instanceof EgressError && e.code === 'no-grant')) throw e; refusal = e }
    }
    throw refusal
  }

  async function connectOnce(host, port, { signal: callSignal } = {}) {
    live()
    const dest = destinationOf(host, port)
    if (pending.size + active.size >= limits.maxConnections) throw new EgressError('too-many-connections')
    const cid = nextCid++
    const entry = { cid, reader: null, ready: deferred(), endReason: undefined, fail: null }
    pending.set(cid, entry)
    const ac = new AbortController()
    const onAbort = () => ac.abort(callSignal.reason)
    if (callSignal?.aborted) { pending.delete(cid); throw new EgressError('aborted') }
    callSignal?.addEventListener('abort', onAbort, { once: true })
    entry.fail = (e) => ac.abort(e)
    let answer
    try {
      answer = await channel.request(CONNECT_METHOD, { cid, host: dest.host, port: dest.port, hops: 0, ...(await sign('connect', { cid, host: dest.host, port: dest.port })) }, { signal: ac.signal, timeoutMs: limits.requestTimeoutMs })
    } catch (e) {
      callSignal?.removeEventListener('abort', onAbort)
      abandon(entry, 'request failed')
      if (ac.signal.aborted && ac.signal.reason instanceof EgressError) throw ac.signal.reason
      throw requestFailure(e)
    }
    if (!answer || typeof answer !== 'object' || typeof answer.ok !== 'boolean') {
      callSignal?.removeEventListener('abort', onAbort)
      abandon(entry, 'unreadable answer')
      throw new EgressError('bad-answer')
    }
    if (!answer.ok) {
      callSignal?.removeEventListener('abort', onAbort)
      abandon(entry, 'refused')
      counters.refused += 1
      throw errorFromAnswer(answer)
    }

    let down
    let up
    try {
      down = await within(entry.ready.promise, limits.requestTimeoutMs, () => new EgressError('provider-timeout', 'The provider announced a connection and did not open its stream.'))
      up = await streams.open({ cid, kind: KIND_UP }, { signal: ac.signal, timeoutMs: limits.openTimeoutMs })
    } catch (e) {
      callSignal?.removeEventListener('abort', onAbort)
      abandon(entry, 'no stream')
      throw requestFailure(e)
    }
    pending.delete(cid)
    active.set(cid, entry)
    const [user, relay] = StreamSocket.createPair({ windowBytes: limits.socketWindowBytes })
    counters.connections += 1
    let over = false
    let aDone = false
    let bDone = false
    const settle = () => { if (aDone && bDone) { active.delete(cid); callSignal?.removeEventListener('abort', onAbort) } }
    const fail = (e) => {
      if (over) return
      over = true
      const err = e instanceof EgressError ? e : new EgressError(closedCode(), undefined, { reason: entry.endReason })
      relay.destroy(err)
      down.cancel('failed').catch(() => {})
      up.abort('failed')
      aDone = bDone = true
      settle()
    }
    entry.fail = fail
    ac.signal.addEventListener('abort', () => { if (callSignal?.aborted) fail(new EgressError('aborted')) }, { once: true })

    // The caller's sends, to the provider: one chunk at a time, paced by the provider's credit; EOF is the half-close.
    ;(async () => {
      try {
        for (;;) {
          const chunk = await relay.read()
          if (chunk === null) break
          await up.write(chunk)
          counters.bytesUp += chunk.byteLength
        }
        await up.end()
        aDone = true
        settle()
      } catch (e) { fail(entry.endReason ? undefined : e?.reason === 'stream-cancelled' ? undefined : e) }
    })()
    // The provider's sends, to the caller: the next chunk is read only when the socket has room, so the caller's pause is the origin's.
    ;(async () => {
      try {
        for (;;) {
          const { done, value } = await down.read()
          if (done) break
          await relay.write(value)
          counters.bytesDown += value.byteLength
        }
        await relay.end()
        bDone = true
        settle()
      } catch (e) {
        // The socket was closed by its owner: stop the provider's side too. Anything else is the provider ending the connection.
        if (over) return
        if (e?.name === 'SocketClosedError' && !entry.endReason) { over = true; down.cancel('closed').catch(() => {}); up.end().catch(() => {}); aDone = bDone = true; settle(); return }
        fail(undefined)
      }
    })()
    return user
  }

  async function lookup(name, { signal: callSignal } = {}) {
    live()
    if (typeof name !== 'string') throw new EgressError('bad-destination', 'The name is not a string.')
    if (looksLikePodId(name) || name === provider) throw new EgressError('chaining-refused', 'A mesh pod is not a name: a provider looks names up on a network, never through another egress.')
    const { host, kind } = checkHost(name.toLowerCase())
    if (kind !== 'name') throw new EgressError('bad-destination', 'An address is not looked up: only a name.')
    counters.lookups += 1
    let answer
    try {
      const asked = callSignal ? AbortSignal.any([callSignal, linkAbort.signal]) : linkAbort.signal
      answer = await channel.request(RESOLVE_METHOD, { name: host, type: 'A', hops: 0, ...(await sign('resolve', { host })) }, { signal: asked, timeoutMs: limits.requestTimeoutMs })
    } catch (e) {
      // The link ended while the lookup waited: it fails with why, not with the transport's own words.
      if (linkAbort.signal.aborted && !callSignal?.aborted) throw linkAbort.signal.reason
      throw requestFailure(e)
    }
    if (!answer || typeof answer !== 'object' || typeof answer.ok !== 'boolean') throw new EgressError('bad-answer')
    if (!answer.ok) { counters.refused += 1; throw errorFromAnswer(answer) }
    const addresses = validateAddresses(answer)
    memory?.remember(host, addresses)
    return addresses
  }

  /**
   * `fetch(input, init)` through the provider: the same arguments as `fetch`, a `Response` back, `init.signal` honoured.
   *
   * THE PROVIDER IS THE HTTP CLIENT. For `https:` it does the TLS, so its operator can read and alter the URL, the headers, the
   * request body and the response. It is not private from the provider. A page cannot terminate TLS itself; where that matters,
   * use `connect()` and run your own TLS over the socket, so the provider carries bytes it cannot read.
   *
   * What the provider does for you, and what you get: redirects are followed by the provider, only to destinations you also hold a
   * grant for (`redirect: 'manual'` returns the 3xx instead; `'error'` rejects); no cookies in either direction and no `Cookie`,
   * `Origin`, `Referer` or `User-Agent` of yours; only a short list of request headers is sent on (accept, accept-language,
   * authorization, cache-control, content-type, content-length, conditionals, range, pragma) and of response headers returned;
   * the body is never decompressed (`accept-encoding: identity` is sent; if the destination compresses anyway you get its bytes
   * and its `content-encoding` header, and decode them yourself); GET and HEAD unless the provider's operator allows more.
   * `response.url` is the final URL and `response.redirected` says whether a redirect was followed. The body is a stream that
   * only moves as it is read.
   *
   * Rejects with an `EgressError` (`no-grant`, `redirect-refused`, `connect-failed` with `detail: 'certificate'`, ...) or, for an
   * aborted signal, with the signal's reason.
   */
  async function fetchUrl(input, init) {
    live()
    const asked = init?.body instanceof ReadableStream && init.duplex === undefined ? { ...init, duplex: 'half' } : init
    const request = new Request(input, asked) // the platform's own parsing of the arguments: a TypeError for what `fetch` would reject
    let hostname
    try { hostname = new URL(request.url).hostname } catch { throw new EgressError('bad-url') }
    if (looksLikePodId(hostname) || hostname === provider) throw new EgressError('chaining-refused', 'A mesh pod is not a destination: a provider dials a network, never another egress.')
    const target = parseTarget(request.url)
    const callSignal = request.signal
    if (callSignal.aborted) throw callSignal.reason
    if (pending.size + active.size >= limits.maxConnections) throw new EgressError('too-many-connections')
    const cid = nextCid++
    const entry = { cid, reader: null, ready: deferred(), endReason: undefined, fail: null }
    pending.set(cid, entry)
    const ac = new AbortController()
    const onAbort = () => ac.abort(callSignal.reason)
    callSignal.addEventListener('abort', onAbort, { once: true })
    const done = () => callSignal.removeEventListener('abort', onAbort)
    entry.fail = (e) => ac.abort(e)
    const wasAborted = () => (callSignal.aborted ? callSignal.reason : ac.signal.aborted && ac.signal.reason instanceof EgressError ? ac.signal.reason : null)
    // A platform whose Request has no `body` stream (an older Firefox answers undefined, not null): take the bytes whole, as one chunk.
    let bodyStream = request.body ?? null
    if (request.body === undefined && request.method !== 'GET' && request.method !== 'HEAD') {
      const whole = new Uint8Array(await request.arrayBuffer())
      if (whole.byteLength) bodyStream = new ReadableStream({ start(c) { c.enqueue(whole); c.close() } })
    }
    const hasBody = bodyStream !== null
    const bodyReader = hasBody ? bodyStream.getReader() : null
    const dropBody = () => { try { bodyReader?.cancel().catch(() => {}) } catch { /* gone */ } }
    let up = null
    let answer
    try {
      const signature = await sign('fetch', { cid, host: target.host, port: target.port })
      // The request goes first and its body's stream right behind it, before the answer: the provider reads the body while it sends.
      const answered = channel.request(FETCH_METHOD, {
        cid, url: target.href, method: request.method, headers: [...request.headers].map(([k, v]) => [k, v]), body: hasBody,
        redirect: request.redirect === 'follow' ? 'follow' : 'manual', hops: 0, ...signature,
      }, { signal: ac.signal, timeoutMs: limits.requestTimeoutMs })
      let upFailure = null
      if (hasBody) { try { up = await streams.open({ cid, kind: KIND_UP }, { signal: ac.signal, timeoutMs: limits.openTimeoutMs }) } catch (e) { upFailure = e } }
      // The body goes out while the answer is awaited: the provider's HTTP client sends the request head with the first of the body,
      // and the destination does not answer before it has it.
      if (up) {
        ;(async () => {
          try {
            for (;;) {
              const { done: finished, value } = await bodyReader.read()
              if (finished) break
              if (!(value instanceof Uint8Array)) throw new TypeError('A request body streams bytes (Uint8Array chunks).')
              await up.write(value)
              counters.bytesUp += value.byteLength
            }
            await up.end()
          } catch {
            dropBody()
            try { up.abort('failed') } catch { /* gone */ }
          }
        })()
      }
      answer = await answered
      if (upFailure && answer?.ok === true) throw upFailure
    } catch (e) {
      done()
      abandon(entry, 'request failed')
      try { up?.abort('failed') } catch { /* gone */ }
      dropBody()
      const why = wasAborted()
      if (why) throw why
      throw requestFailure(e)
    }
    if (!answer || typeof answer !== 'object' || typeof answer.ok !== 'boolean') { done(); abandon(entry, 'unreadable answer'); try { up?.abort('failed') } catch { /* gone */ } dropBody(); throw new EgressError('bad-answer') }
    if (!answer.ok) { done(); abandon(entry, 'refused'); try { up?.abort('refused') } catch { /* gone */ } dropBody(); counters.refused += 1; throw errorFromAnswer(answer) }
    let info
    let down
    try {
      info = validateFetchAnswer(answer)
      down = await within(entry.ready.promise, limits.requestTimeoutMs, () => new EgressError('provider-timeout', 'The provider answered and did not open its stream.'))
    } catch (e) {
      done()
      abandon(entry, 'no stream')
      try { up?.abort('failed') } catch { /* gone */ }
      dropBody()
      throw requestFailure(e)
    }
    pending.delete(cid)
    active.set(cid, entry)
    counters.connections += 1
    const method = request.method
    const noBody = method === 'HEAD' || NO_BODY_STATUSES.includes(info.status)
    let controller = null
    let over = false
    const settle = () => { active.delete(cid); done() }
    const teardown = (error) => {
      if (over) return
      over = true
      down.cancel('failed').catch(() => {})
      try { up?.abort('failed') } catch { /* gone */ }
      dropBody()
      settle()
      try { controller?.error(error) } catch { /* closed */ }
    }
    const failure = () => wasAborted() ?? new EgressError(closedCode(), undefined, { reason: entry.endReason })
    entry.fail = (e) => teardown(e instanceof EgressError ? e : failure())
    ac.signal.addEventListener('abort', () => { if (!over) teardown(wasAborted() ?? failure()) }, { once: true })

    let body = null
    if (noBody) {
      down.cancel('no body').catch(() => {})
      settle()
    } else {
      // The next chunk is read only when the caller asks for it, so a Response nobody reads stops the origin.
      body = new ReadableStream({
        start(c) { controller = c },
        async pull(c) {
          if (over) return
          try {
            const { done: finished, value } = await down.read()
            if (finished) { over = true; settle(); c.close(); return }
            counters.bytesDown += value.byteLength
            c.enqueue(value)
          } catch (e) { teardown(wasAborted() ?? (e instanceof EgressError ? e : failure())) }
        },
        cancel() {
          if (over) return
          over = true
          down.cancel('cancelled').catch(() => {})
          try { up?.abort('cancelled') } catch { /* gone */ }
          settle()
        },
      }, { highWaterMark: 0 })
    }
    const headers = new Headers()
    for (const [k, v] of info.headers) { try { headers.append(k, v) } catch { /* a value this platform will not take */ } }
    const response = new Response(body, { status: info.status, statusText: info.statusText, headers })
    Object.defineProperty(response, 'url', { value: info.url ?? target.href })
    Object.defineProperty(response, 'redirected', { value: info.redirected })
    if (request.redirect === 'error' && info.status >= 300 && info.status < 400 && info.headers.some(([k]) => k === 'location')) {
      down.cancel('redirect').catch(() => {})
      teardown(new TypeError('The destination redirected and redirect is "error".'))
      throw new TypeError('The destination redirected and redirect is "error".')
    }
    return response
  }

  /**
   * `udp(host, port)`: one flow to one destination, datagrams out and the destination's datagrams back.
   *
   *   const flow = await link.udp('time.example', 123)
   *   await flow.send(bytes)           // rejects `datagram-too-large` above `flow.maxDatagramBytes`; resolves when the provider has the datagram
   *   const reply = await flow.read()  // one datagram, or null once the flow has ended cleanly; rejects with an EgressError when it ended otherwise
   *   await flow.close()
   *
   * What a flow is and is not. The flow runs over a reliable, ordered stream to the provider, which sends each datagram once on a
   * socket connected to the checked destination. The network beyond the provider keeps datagram semantics (a datagram can be lost,
   * reordered or duplicated there), and the provider DROPS datagrams it is not willing to pass on (over its rate, over the credit
   * your own sends earned for replies, larger than `maxDatagramBytes`, or past its outbox when you are not reading): a drop is silent,
   * as it is on a network. A flow ends when the provider's budgets say so (`connection-ended` with a `reason`, `idle` after
   * `limits.udpIdleMs` of silence among them) or when you close it. DNS is not a flow: use `lookup()`; port 53 is refused.
   *
   * The datagrams you read are the provider's word: a provider can invent a reply. Do not treat one as the destination's unless the
   * protocol inside authenticates it.
   */
  async function udp(host, port, { signal: callSignal } = {}) {
    live()
    const dest = destinationOf(host, port)
    if (dest.port === undefined) throw new EgressError('bad-destination', 'A UDP flow needs a port.')
    if (pending.size + active.size >= limits.maxConnections) throw new EgressError('too-many-connections')
    if (callSignal?.aborted) throw callSignal.reason ?? new EgressError('aborted')
    const cid = nextCid++
    const entry = { cid, reader: null, ready: deferred(), endReason: undefined, fail: null }
    pending.set(cid, entry)
    const ac = new AbortController()
    const onAbort = () => ac.abort(callSignal.reason)
    callSignal?.addEventListener('abort', onAbort, { once: true })
    entry.fail = (e) => ac.abort(e)
    let answer
    try {
      answer = await channel.request(UDP_METHOD, { cid, host: dest.host, port: dest.port, hops: 0, ...(await sign('udp', { cid, host: dest.host, port: dest.port })) }, { signal: ac.signal, timeoutMs: limits.requestTimeoutMs })
    } catch (e) {
      callSignal?.removeEventListener('abort', onAbort)
      abandon(entry, 'request failed')
      if (callSignal?.aborted) throw callSignal.reason
      if (ac.signal.aborted && ac.signal.reason instanceof EgressError) throw ac.signal.reason
      throw requestFailure(e)
    }
    if (!answer || typeof answer !== 'object' || typeof answer.ok !== 'boolean') { callSignal?.removeEventListener('abort', onAbort); abandon(entry, 'unreadable answer'); throw new EgressError('bad-answer') }
    if (!answer.ok) { callSignal?.removeEventListener('abort', onAbort); abandon(entry, 'refused'); counters.refused += 1; throw errorFromAnswer(answer) }
    let info
    let down
    let up
    try {
      info = validateUdpAnswer(answer)
      down = await within(entry.ready.promise, limits.requestTimeoutMs, () => new EgressError('provider-timeout', 'The provider announced a flow and did not open its stream.'))
      up = await streams.open({ cid, kind: KIND_UP }, { signal: ac.signal, timeoutMs: limits.openTimeoutMs })
    } catch (e) {
      callSignal?.removeEventListener('abort', onAbort)
      abandon(entry, 'no stream')
      throw requestFailure(e)
    }
    pending.delete(cid)
    active.set(cid, entry)
    counters.connections += 1
    const frames = createFrameReader(info.maxDatagramBytes)
    const queue = []
    let over = false // nothing more will be sent or read from the provider
    let closing = false
    let failure = null // what reads and sends fail with after the flow failed; null for a flow closed on this side or ended cleanly
    let sending = Promise.resolve()
    let reading = Promise.resolve()
    const failureNow = () => (callSignal?.aborted ? new EgressError('aborted') : new EgressError(closedCode(), undefined, { reason: entry.endReason }))
    const finish = (error) => {
      if (over) return
      over = true
      failure = error ?? null
      down.cancel('closed').catch(() => {})
      try { up.abort('closed') } catch { /* gone */ }
      active.delete(cid)
      callSignal?.removeEventListener('abort', onAbort)
    }
    entry.fail = (e) => finish(e instanceof EgressError ? e : failureNow())
    ac.signal.addEventListener('abort', () => { if (callSignal?.aborted) finish(new EgressError('aborted')) }, { once: true })

    async function readOne() {
      for (;;) {
        if (queue.length) return queue.shift()
        if (over) { if (failure) throw failure; return null }
        let step
        try { step = await down.read() } catch { if (!over) finish(failureNow()); continue }
        if (over) continue
        if (step.done) {
          if (frames.pending() > 0) finish(new EgressError('bad-answer', 'The provider ended the flow inside a datagram.'))
          else finish()
          continue
        }
        try { for (const d of frames.push(step.value)) { counters.bytesDown += d.byteLength; queue.push(d) } } catch { finish(new EgressError('bad-answer', 'The provider sent a datagram longer than the bound it announced.')) }
      }
    }
    const flow = {
      /** The longest datagram the provider passes on for this flow. */
      maxDatagramBytes: info.maxDatagramBytes,
      get closed() { return over || closing },
      async send(datagram) {
        const bytes = datagram instanceof Uint8Array ? datagram : ArrayBuffer.isView(datagram) ? new Uint8Array(datagram.buffer, datagram.byteOffset, datagram.byteLength) : datagram instanceof ArrayBuffer ? new Uint8Array(datagram) : null
        if (!bytes) throw new TypeError('A datagram is a Uint8Array.')
        if (over || closing) throw failure ?? new EgressError('link-closed', 'This flow is closed.')
        if (bytes.byteLength > info.maxDatagramBytes) throw new EgressError('datagram-too-large', `The datagram is ${bytes.byteLength} bytes; this flow allows ${info.maxDatagramBytes}.`)
        const frame = encodeDatagram(bytes)
        const turn = sending.then(() => (over ? undefined : up.write(frame)))
        sending = turn.catch(() => {})
        try { await turn } catch { finish(failureNow()); throw failure }
        if (over && failure) throw failure
        counters.bytesUp += bytes.byteLength
      },
      read() {
        const turn = reading.then(readOne, readOne)
        reading = turn.catch(() => {})
        return turn
      },
      async close() {
        if (over || closing) return
        closing = true
        try { await sending; await up.end() } catch { /* the provider is gone: nothing more to say */ }
        finish()
      },
      [Symbol.asyncIterator]() {
        return {
          next: async () => { const value = await flow.read(); return value === null ? { done: true, value: undefined } : { done: false, value } },
          return: async () => { await flow.close(); return { done: true, value: undefined } },
        }
      },
    }
    return flow
  }

  /** One Wisp session's stream pair, opened with a `wisp` request (the socket object in `./wisp-socket.mjs` speaks over it). */
  async function openWisp({ signal: callSignal, version }) {
    live()
    if (pending.size + active.size >= limits.maxConnections) throw new EgressError('too-many-connections')
    if (callSignal?.aborted) throw callSignal.reason ?? new EgressError('aborted')
    const cid = nextCid++
    const entry = { cid, reader: null, ready: deferred(), endReason: undefined, fail: null }
    pending.set(cid, entry)
    const ac = new AbortController()
    const onAbort = () => ac.abort(callSignal.reason)
    callSignal?.addEventListener('abort', onAbort, { once: true })
    entry.fail = (e) => ac.abort(e)
    let answer
    try {
      answer = await channel.request(WISP_METHOD, { cid, version, hops: 0, ...(await sign('wisp', { cid, host: undefined, port: undefined })) }, { signal: ac.signal, timeoutMs: limits.requestTimeoutMs })
    } catch (e) {
      callSignal?.removeEventListener('abort', onAbort)
      abandon(entry, 'request failed')
      if (callSignal?.aborted) throw callSignal.reason
      if (ac.signal.aborted && ac.signal.reason instanceof EgressError) throw ac.signal.reason
      throw requestFailure(e)
    }
    if (!answer || typeof answer !== 'object' || typeof answer.ok !== 'boolean') { callSignal?.removeEventListener('abort', onAbort); abandon(entry, 'unreadable answer'); throw new EgressError('bad-answer') }
    if (!answer.ok) { callSignal?.removeEventListener('abort', onAbort); abandon(entry, 'refused'); counters.refused += 1; throw errorFromAnswer(answer) }
    let info
    let down
    let up
    try {
      info = validateWispAnswer(answer, version)
      down = await within(entry.ready.promise, limits.requestTimeoutMs, () => new EgressError('provider-timeout', 'The provider announced a Wisp session and did not open its stream.'))
      up = await streams.open({ cid, kind: KIND_UP }, { signal: ac.signal, timeoutMs: limits.openTimeoutMs })
    } catch (e) {
      callSignal?.removeEventListener('abort', onAbort)
      abandon(entry, 'no stream')
      throw requestFailure(e)
    }
    callSignal?.removeEventListener('abort', onAbort)
    pending.delete(cid)
    active.set(cid, entry)
    counters.connections += 1
    const failures = []
    entry.fail = (e) => { active.delete(cid); for (const cb of failures.splice(0)) { try { cb(e) } catch { /* the socket's */ } } }
    return {
      down, up, maxFrameBytes: info.maxFrameBytes, bufferFrames: info.bufferFrames, version,
      endReason: () => entry.endReason,
      onFail: (cb) => failures.push(cb),
      done: () => active.delete(cid),
    }
  }

  /**
   * `wisp()`: one Wisp session through this provider, as a WebSocket-shaped object (`send`, `close`, `bufferedAmount`,
   * `onmessage`, `addEventListener`, `protocol` 'wisp-v2'). Hand it to a Wisp client that takes a socket object, or use
   * `wispWebSocketClass(link)` for one that only takes a URL. Resolves once the session is open; rejects with the provider's
   * refusal (`wisp-not-granted`, `not-offered`, `budget-exceeded`, ...). `version: 1` speaks Wisp version 1.
   *
   * The provider sees, and could alter, plain traffic: use TLS inside the stream for anything that matters. Even with TLS,
   * the provider learns every destination you connect to, when, and how much you send. Each stream still needs the provider's
   * TCP (or UDP) grant for its destination.
   * @param {{ signal?: AbortSignal, version?: 1|2 }} [options]
   */
  function wisp({ signal: callSignal, version = 2, socketOnly = false, url } = {}) {
    if (version !== 1 && version !== 2) throw new TypeError('wisp: version is 1 or 2')
    const socket = createWispSocket(() => openWisp({ signal: callSignal, version }), { version, url })
    return socketOnly ? socket : socket.opened
  }

  connect[EGRESS_CONSUMER] = true
  lookup[EGRESS_CONSUMER] = true
  fetchUrl[EGRESS_CONSUMER] = true
  udp[EGRESS_CONSUMER] = true
  const link = {
    /** The provider's pod id (the channel's verified peer). */
    peer: provider,
    get closed() { return closed || channel.closed },
    /** Why the link ended (`CLOSE_REASONS`: `local-close`, `provider-gone`, `revoked`, ...), or `undefined` while it is up. */
    get closeReason() { return closeReason },
    /** Resolves `{ reason }` when the link ends, for whatever reason. (`closed` stays a boolean.) */
    whenClosed: closedSignal.promise,
    /** `cb({ reason })` once, when the link ends (at once, asynchronously, if it already has). Returns a function that removes it. */
    onClose(cb) {
      if (typeof cb !== 'function') throw new TypeError('onClose needs a function')
      if (closeReason !== undefined) { const info = { reason: closeReason }; queueMicrotask(() => { try { cb(info) } catch { /* the owner's callback */ } }); return () => {} }
      closeListeners.add(cb)
      return () => closeListeners.delete(cb)
    },
    connect,
    lookup,
    fetch: fetchUrl,
    udp,
    wisp,
    /** The names this link's own lookups answered `address` for, newest first (empty without `mapAddresses`). */
    namesFor: (address) => memory?.namesFor(address) ?? [],
    /** A netway `Backend` (connect and resolve) to register on a `VirtualNetwork`: `net.addBackend('tcp', link.asBackend())`. */
    asBackend() { return new EgressBackend(link) },
    stats: () => ({ ...counters, open: active.size + pending.size }),
    /** End every connection and close the channel. */
    async close() {
      if (closeReason !== undefined) return
      closeLink('local-close')
      try { channel.close('link closed') } catch { /* gone */ }
    },
  }
  link[EGRESS_CONSUMER] = true
  return link
}

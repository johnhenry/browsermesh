/**
 * wisp-socket.mjs -- the page side of a Wisp session: a WebSocket-shaped object over the session's stream pair, so any Wisp
 * client that takes a socket object (or a `WebSocket` class) runs over egress unchanged.
 *
 *   const socket = await link.wisp()                      // open: a Wisp v2 session (version: 1 for a v1 client)
 *   const client = new SomeWispClient(socket)             // a client that accepts a socket object
 *   const WS = wispWebSocketClass(link)                   // a client that only takes a URL: hand it this class instead of WebSocket
 *
 * Messages are whole Wisp frames, as over a WebSocket. `bufferedAmount` is the bytes `send` has queued that the stream layer has
 * not taken yet, so a client that watches it slows down on its own; Wisp CONTINUE does the rest.
 *
 * The provider sees, and could alter, plain traffic: use TLS inside the stream for anything that matters. Even with TLS, the
 * provider learns every destination you connect to, when, and how much you send.
 *
 * Browser-safe: web-standard globals only.
 */
import { createLengthPrefixedReader, encodeLengthPrefixed } from './wisp-frames.mjs'
import { EgressError } from './errors.mjs'

const CONNECTING = 0
const OPEN = 1
const CLOSING = 2
const CLOSED = 3

function event(type, fields = {}) {
  const e = new Event(type)
  for (const [k, v] of Object.entries(fields)) Object.defineProperty(e, k, { value: v, enumerable: true })
  return e
}

/**
 * A WebSocket-shaped object whose session is opened by `open()`.
 * @param {() => Promise<{ down: object, up: object, maxFrameBytes: number, version: number, endReason: () => (string|undefined), onFail: (cb: Function) => void }>} open
 * @param {{ version?: 1|2, url?: string }} [opts]
 */
export function createWispSocket(open, { version = 2, url = 'egress:wisp' } = {}) {
  const target = new EventTarget()
  const handlers = { open: null, message: null, close: null, error: null }
  let readyState = CONNECTING
  let session = null
  let buffered = 0
  let chain = Promise.resolve()
  let closeInfo = null
  let binaryType = 'arraybuffer'
  const ready = { promise: null }

  const dispatch = (e) => {
    const h = handlers[e.type]
    if (typeof h === 'function') { try { h.call(socket, e) } catch (err) { queueMicrotask(() => { throw err }) } }
    target.dispatchEvent(e)
  }

  function finish({ code = 1000, reason = '', wasClean = true, error = false } = {}) {
    if (readyState === CLOSED) return
    readyState = CLOSED
    closeInfo = { code, reason }
    try { session?.done?.() } catch { /* gone */ }
    try { session?.down.cancel('closed').catch(() => {}) } catch { /* gone */ }
    try { session?.up.abort('closed') } catch { /* gone */ }
    if (error) dispatch(event('error'))
    dispatch(event('close', { code, reason, wasClean }))
  }

  /** Why the provider ended it, as a close: `closed` is clean (1000), everything else 1011 with this package's reason. */
  const ended = () => {
    const reason = session?.endReason?.()
    if (!reason || reason === 'closed' || reason === 'consumer-left') return { code: 1000, reason: reason ?? '' }
    return { code: 1011, reason, wasClean: false, error: true }
  }

  async function readLoop() {
    const frames = createLengthPrefixedReader(session.maxFrameBytes)
    try {
      for (;;) {
        const { done, value } = await session.down.read()
        if (readyState === CLOSED) return
        if (done) { finish(frames.pending() ? { code: 1002, reason: 'bad-frame', wasClean: false, error: true } : ended()); return }
        let list
        try { list = frames.push(value) } catch { finish({ code: 1002, reason: 'bad-frame', wasClean: false, error: true }); return }
        for (const f of list) {
          if (readyState === CLOSED) return
          const data = binaryType === 'blob' && typeof Blob === 'function' ? new Blob([f]) : f.buffer.byteLength === f.byteLength ? f.buffer : f.slice().buffer
          dispatch(event('message', { data, origin: '', lastEventId: '' }))
        }
      }
    } catch {
      if (readyState !== CLOSED) { const why = ended(); finish(why.code === 1000 ? { code: 1006, reason: 'provider-closed', wasClean: false, error: true } : why) }
    }
  }

  ready.promise = (async () => {
    try {
      session = await open()
    } catch (e) {
      readyState = CLOSED
      closeInfo = { code: 1006, reason: e?.code ?? 'failed' }
      setTimeout(() => { dispatch(event('error')); dispatch(event('close', { code: 1006, reason: closeInfo.reason, wasClean: false })) }, 0)
      throw e
    }
    session.onFail?.(() => { if (readyState !== CLOSED) finish(ended().code === 1000 ? { code: 1006, reason: 'provider-closed', wasClean: false, error: true } : ended()) })
    if (readyState === CLOSING || readyState === CLOSED) { finish({ code: closeInfo?.code ?? 1000, reason: closeInfo?.reason ?? '' }); return socket }
    readyState = OPEN
    // Dispatched on a later turn, so a handler set right after `await link.wisp()` sees it; reading starts after it.
    setTimeout(() => { if (readyState !== OPEN) return; dispatch(event('open')); readLoop() }, 0)
    return socket
  })()
  ready.promise.catch(() => {})

  const socket = {
    CONNECTING, OPEN, CLOSING, CLOSED,
    url,
    get protocol() { return version === 2 ? 'wisp-v2' : '' },
    extensions: '',
    get readyState() { return readyState },
    get bufferedAmount() { return buffered },
    get binaryType() { return binaryType },
    set binaryType(v) { if (v === 'arraybuffer' || v === 'blob') binaryType = v },
    /** Resolves to this socket once the session is open; rejects with the provider's refusal (an `EgressError`). */
    get opened() { return ready.promise },
    send(data) {
      if (readyState === CONNECTING) throw new DOMException('The socket is still connecting.', 'InvalidStateError')
      if (readyState !== OPEN) return
      let bytes
      if (data instanceof Uint8Array) bytes = data
      else if (ArrayBuffer.isView(data)) bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      else if (data instanceof ArrayBuffer) bytes = new Uint8Array(data)
      else throw new TypeError('A Wisp session carries binary frames (Uint8Array or ArrayBuffer).')
      if (bytes.byteLength === 0 || bytes.byteLength > session.maxFrameBytes) throw new EgressError('bad-request', `A Wisp frame is 1 to ${session.maxFrameBytes} bytes.`)
      const out = encodeLengthPrefixed(bytes)
      buffered += out.byteLength
      chain = chain.then(() => (readyState === OPEN ? session.up.write(out) : undefined)).then(() => { buffered -= out.byteLength }, () => {
        buffered -= out.byteLength
        if (readyState !== CLOSED) finish(ended().code === 1000 ? { code: 1006, reason: 'provider-closed', wasClean: false, error: true } : ended())
      })
    },
    close(code = 1000, reason = '') {
      if (readyState === CLOSING || readyState === CLOSED) return
      if (readyState === CONNECTING) { readyState = CLOSING; closeInfo = { code, reason }; return }
      readyState = CLOSING
      const s = session
      chain.then(() => s.up.end()).catch(() => {}).finally(() => finish({ code, reason }))
    },
    addEventListener: (type, cb, opts) => target.addEventListener(type, cb, opts),
    removeEventListener: (type, cb, opts) => target.removeEventListener(type, cb, opts),
    dispatchEvent: (e) => target.dispatchEvent(e),
  }
  for (const name of Object.keys(handlers)) {
    Object.defineProperty(socket, `on${name}`, { get: () => handlers[name], set: (v) => { handlers[name] = typeof v === 'function' ? v : null }, enumerable: true })
  }
  return socket
}

/**
 * A `WebSocket` stand-in for a Wisp client that only takes a URL: `new (wispWebSocketClass(link))(anyUrl, protocols)` ignores
 * the URL and opens a session on `link` (version 2 when `protocols` names `wisp-v2`, else version 1, as a Wisp server reads it).
 * @param {{ wisp: Function }} link
 */
export function wispWebSocketClass(link) {
  if (typeof link?.wisp !== 'function') throw new TypeError('wispWebSocketClass: the argument is an egress link (connectEgress)')
  return class EgressWispSocket {
    static CONNECTING = CONNECTING
    static OPEN = OPEN
    static CLOSING = CLOSING
    static CLOSED = CLOSED
    constructor(url, protocols) {
      const list = protocols === undefined ? [] : [].concat(protocols)
      const version = list.includes('wisp-v2') ? 2 : 1
      const socket = link.wisp({ version, socketOnly: true, url: String(url ?? 'egress:wisp') })
      return socket
    }
  }
}

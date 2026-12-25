/**
 * wisp-session.mjs -- serve one Wisp session (versions 1 and 2) over a framed transport, through the guard.
 *
 * Shaped like the shared core's session layer (`createWispRelay` and `framedStreamTransport` of `@johnhenry/wsh/wisp`,
 * johnhenry/wsh#363, `spec/wisp-core.md` sections 5 and 7), so that moving onto the core deletes this file:
 *
 *   - the transport carries one Wisp frame per message (on egress, a 4-byte length and a frame on a `down`/`up` stream pair);
 *   - destination to client: the session reads a destination socket only while the transport's `bufferedAmount` (the bytes
 *     waiting on the `down` stream's credit) is below `highWater`; above it every socket of the session is paused, and on drain
 *     they resume round-robin;
 *   - client to destination: Wisp CONTINUE per TCP stream. Each stream is granted `bufferFrames` DATA frames; a frame counts as
 *     consumed when the destination socket's write completes, and the next CONTINUE goes once half the grant is consumed, so a
 *     destination that stops reading stops that one stream. A client that sends far past its grant (twice it) has that stream
 *     closed `0x49`. Over `maxQueuedBytes` queued for a session, the transport's input is paused until half has drained;
 *   - UDP has no CONTINUE: a datagram from the destination that arrives while the transport is over `highWater` is dropped.
 *
 * The session decides no policy: every CONNECT goes through `connection.openStream` (the guard), and a refusal is a CLOSE with
 * the guard's code. A malformed frame, a CONTINUE or a second INFO from the client, or a frame on stream 0 after the handshake
 * ends the session (`bad-frame`), never the process.
 */
import {
  WISP_CLOSE, WISP_EXTENSION_UDP, WISP_STREAM, WISP_TYPE, createLengthPrefixedReader, encodeClose, encodeContinue, encodeData, encodeInfo,
  encodeLengthPrefixed, parseFrame,
} from './wisp-frames.mjs'

const unref = (t) => { t?.unref?.(); return t }

/**
 * A transport over a stream pair of the egress channel: `down` (provider to client) and `up` (client to provider), each frame
 * a 4-byte big-endian length and one Wisp frame. `bufferedAmount` is the bytes waiting on `down`'s write promises, which the
 * stream layer resolves only as the client grants credit: that is what plays the part of a WebSocket's `bufferedAmount`.
 * @param {{ down: object, up: object, client: object, maxMessageBytes?: number, highWater?: number }} opts
 */
export function framedStreamTransport({ down, up, client, maxMessageBytes = 65536, highWater = 1 << 20 }) {
  let buffered = 0
  let wasHigh = false
  let chain = Promise.resolve()
  let closed = false
  let paused = null
  const listeners = { message: [], close: [], drain: [] }
  const fire = (name, arg) => { for (const cb of listeners[name]) { try { cb(arg) } catch { /* a listener's problem */ } } }
  const closeOnce = (info) => { if (closed) return; closed = true; fire('close', info) }
  const reader = createLengthPrefixedReader(maxMessageBytes)

  async function readLoop() {
    try {
      for (;;) {
        if (paused) await paused.promise
        if (closed) return
        const { done, value } = await up.read()
        if (done) { if (reader.pending() > 0) closeOnce({ reason: 'bad-frame' }); else closeOnce({ reason: 'consumer-left' }); return }
        let frames
        try { frames = reader.push(value) } catch { closeOnce({ reason: 'bad-frame' }); return }
        for (const f of frames) { if (closed) return; fire('message', f) }
      }
    } catch (e) {
      closeOnce({ reason: ['stream-abuse', 'stream-violation', 'stream-too-large'].includes(e?.reason) ? 'stream-abuse' : 'consumer-left' })
    }
  }

  return {
    client,
    maxMessageBytes,
    highWater,
    get bufferedAmount() { return buffered },
    get closed() { return closed },
    send(frame) {
      if (closed) return
      const out = encodeLengthPrefixed(frame)
      buffered += out.byteLength
      if (buffered > highWater) wasHigh = true
      chain = chain.then(() => (closed ? undefined : down.write(out))).then(() => {
        buffered -= out.byteLength
        if (wasHigh && buffered <= highWater / 2) { wasHigh = false; fire('drain') }
      }, () => { buffered -= out.byteLength; closeOnce({ reason: 'consumer-left' }) })
    },
    onDrain(cb) { listeners.drain.push(cb) },
    onMessage(cb) { listeners.message.push(cb) },
    onClose(cb) { listeners.close.push(cb) },
    pauseReceive() { if (!paused) { let resolve; const promise = new Promise((r) => { resolve = r }); paused = { promise, resolve } } },
    resumeReceive() { const p = paused; paused = null; p?.resolve() },
    /** Resolves once every frame sent so far has been taken by the stream (or `ms` passes): what a graceful end waits for. */
    flush(ms = 1000) { let timer; return Promise.race([chain, new Promise((r) => { timer = unref(setTimeout(r, ms)) })]).finally(() => clearTimeout(timer)) },
    start() { readLoop() },
    close(info = {}) { const p = paused; paused = null; p?.resolve(); closeOnce(info) },
  }
}

/**
 * @param {object} opts
 * @param {ReturnType<typeof framedStreamTransport>} opts.transport
 * @param {object} opts.connection - the guard's connection for this session (`openStream`, `touch`, `end`)
 * @param {1|2} [opts.version=2]
 * @param {boolean} [opts.udp=false] - offer UDP (the guard still decides each stream)
 * @param {number} [opts.bufferFrames=32] - DATA frames granted per TCP stream
 * @param {number} [opts.maxQueuedBytes=8388608] - bytes queued for destinations, all streams of the session, before its input pauses
 * @param {number} [opts.highWater=1048576] - the transport's `bufferedAmount` above which destination sockets are paused
 * @param {number} [opts.handshakeTimeoutMs=10000] - version 2: time the client has to answer the provider's INFO
 * @param {(reason: string) => void} [opts.onEnd] - once, with why the session ended
 * @param {(event: object) => void} [opts.onCount] - counts of what was dropped or ignored (never contents)
 */
export function serveWispSession({ transport, connection, version = 2, udp = false, bufferFrames = 32, maxQueuedBytes = 8 << 20, highWater = 1 << 20, handshakeTimeoutMs = 10_000, onEnd, onCount }) {
  const streams = new Map() // stream id -> entry
  const maxData = transport.maxMessageBytes - 5
  let state = version === 2 ? 'handshake' : 'open'
  let udpOn = version === 1 && udp
  let ended = false
  let paused = false
  let queuedBytes = 0
  let inputPaused = false
  let handshakeTimer = null
  const count = (what) => { try { onCount?.(what) } catch { /* a counter's problem */ } }

  const send = (frame) => { if (!ended) { transport.send(frame); connection.touch() } }

  function end(reason) {
    if (ended) return
    ended = true
    clearTimeout(handshakeTimer)
    for (const entry of [...streams.values()]) dropStream(entry, reason)
    streams.clear()
    connection.end(reason)
    transport.close({ reason })
    try { onEnd?.(reason) } catch { /* the owner's callback */ }
  }

  /** Forget a stream: its socket is destroyed and the guard's counts are freed. No frame is sent. */
  function dropStream(entry, reason) {
    if (entry.closed) return
    entry.closed = true
    streams.delete(entry.id)
    queuedBytes -= entry.queuedBytes
    entry.queue.length = 0
    entry.queuedBytes = 0
    try { if (entry.type === 'udp') entry.socket?.close(); else entry.socket?.destroy() } catch { /* closed */ }
    entry.stream?.release(reason)
    maybeResumeInput()
  }

  /** Close a stream from this side: a CLOSE with `code`, then forget it. */
  function closeStream(entry, code, reason) {
    if (entry.closed) return
    send(encodeClose(entry.id, code))
    dropStream(entry, reason)
  }

  function maybeResumeInput() {
    if (inputPaused && queuedBytes <= maxQueuedBytes / 2) { inputPaused = false; transport.resumeReceive?.() }
  }

  // Destination to client: pause every socket above highWater; resume them, rotated, once the transport drains.
  transport.onDrain(() => {
    if (!paused || ended) return
    paused = false
    const list = [...streams.values()].filter((e) => e.socket && e.type === 'tcp')
    if (list.length) {
      const start = (resumeTurn++) % list.length
      for (let i = 0; i < list.length; i++) { try { list[(start + i) % list.length].socket.resume() } catch { /* closed */ } }
    }
  })
  let resumeTurn = 0
  const overHigh = () => transport.bufferedAmount > highWater
  const pauseAll = () => {
    if (paused) return
    paused = true
    for (const e of streams.values()) if (e.socket && e.type === 'tcp') { try { e.socket.pause() } catch { /* closed */ } }
  }

  function wireTcp(entry) {
    const { socket, stream } = entry
    if (paused) { try { socket.pause() } catch { /* closed */ } }
    socket.on('data', (chunk) => {
      if (entry.closed || ended) return
      const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk)
      if (!stream.account('down', bytes.byteLength)) return
      for (let at = 0; at < bytes.byteLength; at += maxData) send(encodeData(entry.id, bytes.subarray(at, Math.min(at + maxData, bytes.byteLength))))
      if (overHigh()) pauseAll()
    })
    // Wisp has no half-close: a destination that finished sending ends the stream.
    socket.on('end', () => closeStream(entry, WISP_CLOSE.Voluntary, 'closed'))
    socket.on('error', () => closeStream(entry, WISP_CLOSE.NetworkError, 'origin-error'))
    socket.on('close', () => closeStream(entry, WISP_CLOSE.NetworkError, 'origin-error'))
    pump(entry)
  }

  function wireUdp(entry) {
    const { socket, stream } = entry
    socket.on('message', (message) => {
      if (entry.closed || ended) return
      const bytes = message instanceof Uint8Array ? message : new Uint8Array(message)
      if (bytes.byteLength > maxData || overHigh()) { count('udp-dropped'); return }
      if (!stream.account('down', bytes.byteLength)) return
      send(encodeData(entry.id, bytes))
    })
    socket.on('error', () => closeStream(entry, WISP_CLOSE.NetworkError, 'origin-error'))
    socket.on('close', () => closeStream(entry, WISP_CLOSE.NetworkError, 'origin-error'))
    for (const d of entry.queue.splice(0)) sendDatagram(entry, d)
    queuedBytes -= entry.queuedBytes
    entry.queuedBytes = 0
  }

  function sendDatagram(entry, data) {
    if (!entry.stream.account('up', data.byteLength)) return
    try { entry.socket.send(data) } catch { count('udp-dropped') }
  }

  /** Client to destination, one write at a time; CONTINUE once half the grant is consumed. */
  function pump(entry) {
    if (entry.writing || entry.closed || !entry.socket || !entry.queue.length) return
    const chunk = entry.queue.shift()
    entry.writing = true
    if (!entry.stream.account('up', chunk.byteLength)) return
    const done = () => {
      entry.writing = false
      entry.queuedBytes -= chunk.byteLength
      queuedBytes -= chunk.byteLength
      if (entry.closed) return
      entry.consumed += 1
      if (entry.consumed >= Math.max(1, bufferFrames >> 1)) {
        entry.consumed = 0
        send(encodeContinue(entry.id, Math.max(0, bufferFrames - entry.queue.length)))
      }
      maybeResumeInput()
      pump(entry)
    }
    try { entry.socket.write(chunk, done) } catch { closeStream(entry, WISP_CLOSE.NetworkError, 'origin-error') }
  }

  async function onConnect(f) {
    if (f.streamId === 0 || streams.has(f.streamId)) { end('bad-frame'); return }
    const type = f.streamType === WISP_STREAM.TCP ? 'tcp' : f.streamType === WISP_STREAM.UDP ? 'udp' : null
    if (!type) { send(encodeClose(f.streamId, WISP_CLOSE.InvalidInfo)); return }
    const entry = { id: f.streamId, type, socket: null, stream: null, queue: [], queuedBytes: 0, writing: false, consumed: 0, closed: false }
    streams.set(entry.id, entry)
    if (type === 'udp' && !udpOn) { closeStream(entry, WISP_CLOSE.HostBlocked, 'udp-off'); return }
    let stream
    try {
      stream = await connection.openStream({ type, host: f.host, port: f.port, onEnd: (reason, code) => closeStream(entry, code, reason) })
    } catch (e) {
      if (entry.closed) return
      closeStream(entry, Number.isSafeInteger(e?.closeCode) ? e.closeCode : WISP_CLOSE.Unknown, e?.reason ?? 'refused')
      return
    }
    entry.stream = stream
    entry.socket = stream.socket
    if (entry.closed || ended) { const s = entry.socket; try { if (type === 'udp') s.close(); else s.destroy() } catch { /* closed */ } stream.release('consumer-left'); return }
    if (type === 'udp') wireUdp(entry)
    else wireTcp(entry)
  }

  function onData(f) {
    const entry = streams.get(f.streamId)
    if (!entry || entry.closed) { count('data-ignored'); return }
    // The frame is held until it is written: copy it out of the transport's buffer.
    const data = f.data.slice()
    if (entry.type === 'udp' && entry.socket) { sendDatagram(entry, data); return }
    const held = entry.queue.length + (entry.writing ? 1 : 0)
    if (entry.type === 'tcp' && held >= 2 * bufferFrames) { closeStream(entry, WISP_CLOSE.ConnThrottled, 'grant-exceeded'); return }
    if (entry.type === 'udp' && entry.queue.length >= bufferFrames) { count('udp-dropped'); return }
    entry.queue.push(data)
    entry.queuedBytes += data.byteLength
    queuedBytes += data.byteLength
    if (queuedBytes >= maxQueuedBytes && !inputPaused && transport.pauseReceive) { inputPaused = true; transport.pauseReceive() }
    pump(entry)
  }

  transport.onMessage((bytes) => {
    if (ended) return
    connection.touch()
    let f
    try { f = parseFrame(bytes) } catch { end('bad-frame'); return }
    if (state === 'handshake') {
      if (f.type !== WISP_TYPE.INFO || f.streamId !== 0) { end('bad-frame'); return }
      clearTimeout(handshakeTimer)
      udpOn = udp && f.extensions.some((e) => e.id === WISP_EXTENSION_UDP)
      state = 'open'
      send(encodeContinue(0, bufferFrames))
      return
    }
    switch (f.type) {
      case WISP_TYPE.CONNECT: onConnect(f); return
      case WISP_TYPE.DATA: onData(f); return
      case WISP_TYPE.CLOSE: {
        if (f.streamId === 0) { end('consumer-left'); return }
        const entry = streams.get(f.streamId)
        if (entry) dropStream(entry, 'consumer-left')
        return
      }
      default: end('bad-frame') // a CONTINUE or an INFO from the client, after the handshake
    }
  })
  transport.onClose((info) => end(info?.reason ?? 'consumer-left'))

  // The provider speaks first, as a Wisp server does over a WebSocket: v2 INFO (then CONTINUE after the client's INFO), or v1 CONTINUE.
  if (version === 2) {
    send(encodeInfo(2, 0, udp ? [{ id: WISP_EXTENSION_UDP }] : []))
    handshakeTimer = unref(setTimeout(() => end('bad-frame'), handshakeTimeoutMs))
  } else {
    send(encodeContinue(0, bufferFrames))
  }
  transport.start()

  return {
    get ended() { return ended },
    get streams() { return streams.size },
    get queuedBytes() { return queuedBytes },
    end,
  }
}

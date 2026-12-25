/**
 * Test helpers for Wisp over egress: a provider rig with Wisp configured, and a small Wisp client that drives the
 * WebSocket-shaped socket `link.wisp()` returns, frame by frame, so a test can see every CONTINUE and CLOSE.
 *
 * Nothing here contacts a host outside this machine: "public" addresses are names in the simulated network of `./mesh.mjs`,
 * classified by wsh's real address guard, and every connection goes to a local listener the test started.
 */
import { classifyAddress } from '@johnhenry/wsh/address-guard'
import * as wispCore from '@johnhenry/wsh/wisp'
import { rig, until, deferred } from './mesh.mjs'
import { WISP_STREAM, WISP_TYPE, encodeConnect, encodeData, encodeClose, encodeInfo, parseFrame } from '../../src/wisp-frames.mjs'

export const WISP_OPEN = 'egress:wisp:open'

/** A rig whose provider offers Wisp (`wisp`: the option; `false` leaves Wisp off), on the shared core unless `WISP_CORE=0`. Grants are the test's. */
export async function wispRig(cleanups, { wisp = {}, egress = {}, ...rest } = {}) {
  const extra = typeof egress === 'function' ? egress : () => egress
  return rig(cleanups, {
    ...rest,
    egress: (pods) => ({ ...(wisp === false ? {} : { wisp: { classifyAddress, ...wisp }, ...(process.env.WISP_CORE === '0' ? {} : { wispCore }) }), ...extra(pods) }),
  })
}

/**
 * A Wisp client over a WebSocket-shaped socket. `await client.ready` resolves after the handshake (version 2: the provider's
 * INFO, this side's INFO, then CONTINUE on stream 0; version 1: CONTINUE).
 */
export function wispClient(socket, { version = 2, extensions = [] } = {}) {
  const frames = []
  const waiters = new Set()
  const streams = new Map()
  let nextId = 1
  const closed = deferred()
  const ready = deferred()
  let info = null
  socket.binaryType = 'arraybuffer'
  const onFrame = (f) => {
    frames.push(f)
    if (f.streamId === 0) {
      if (f.type === WISP_TYPE.INFO) { info = f; socket.send(encodeInfo(2, 0, extensions)) }
      if (f.type === WISP_TYPE.CONTINUE) ready.resolve(f)
    } else {
      const s = streams.get(f.streamId)
      if (s) {
        if (f.type === WISP_TYPE.DATA) { s.chunks.push(f.data.slice()); s.received += f.data.byteLength }
        if (f.type === WISP_TYPE.CONTINUE) s.continues.push(f.remaining)
        if (f.type === WISP_TYPE.CLOSE) { s.closeReason = f.reason; s.closed.resolve(f.reason) }
      }
    }
    for (const w of [...waiters]) if (w.test(f)) { waiters.delete(w); w.resolve(f) }
  }
  socket.addEventListener('message', (e) => onFrame(parseFrame(new Uint8Array(e.data))))
  socket.addEventListener('close', (e) => closed.resolve({ code: e.code, reason: e.reason }))
  const client = {
    socket, frames, streams, ready: ready.promise, closed: closed.promise,
    get info() { return info },
    /** The next frame `test` accepts (one already received counts). */
    next(test, ms = 8000) {
      const seen = frames.find(test)
      if (seen) return Promise.resolve(seen)
      const d = deferred()
      let timer
      const w = { test, resolve: (f) => { clearTimeout(timer); d.resolve(f) } }
      timer = setTimeout(() => { waiters.delete(w); d.reject(new Error('no such frame came')) }, ms)
      waiters.add(w)
      return d.promise
    },
    /** Open a stream: CONNECT; the stream object collects its DATA, CONTINUE and CLOSE frames. */
    connect(host, port, type = WISP_STREAM.TCP) {
      const id = nextId++
      const s = { id, chunks: [], received: 0, continues: [], closed: deferred(), closeReason: undefined }
      s.text = () => Buffer.concat(s.chunks.map((c) => Buffer.from(c))).toString('utf8')
      s.send = (bytes) => socket.send(encodeData(id, typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes))
      s.close = (reason = 0x02) => socket.send(encodeClose(id, reason))
      s.until = (fn, what) => until(() => fn(s), what)
      streams.set(id, s)
      socket.send(encodeConnect(id, type, port, host))
      return s
    },
    send: (frame) => socket.send(frame),
  }
  if (version === 1) { /* a version 1 client waits for CONTINUE only */ }
  return client
}

/** A stream's close reason within `ms`, or `undefined` if it stays open. */
export async function closeReasonOf(stream, ms = 8000) {
  let timer
  const t = new Promise((resolve) => { timer = setTimeout(() => resolve(undefined), ms) })
  try { return await Promise.race([stream.closed.promise, t]) } finally { clearTimeout(timer) }
}

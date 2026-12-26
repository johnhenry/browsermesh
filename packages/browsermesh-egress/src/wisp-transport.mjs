/**
 * wisp-transport.mjs -- a Wisp session's transport on egress: one frame per message over a `down`/`up` stream pair. It has the
 * interface the shared core's server takes (`createWispServer(...).serve(transport)`).
 */
import { createLengthPrefixedReader, encodeLengthPrefixed } from './wisp-frames.mjs'
import { timerMs } from './internal/timer-ms.mjs'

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
        for (const f of frames) { if (paused) await paused.promise; if (closed) return; fire('message', f) }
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
    flush(ms = 1000) { let timer; return Promise.race([chain, new Promise((r) => { timer = unref(setTimeout(r, timerMs(ms))) })]).finally(() => clearTimeout(timer)) },
    start() { readLoop() },
    close(info = {}) { const p = paused; paused = null; p?.resolve(); closeOnce(info) },
  }
}

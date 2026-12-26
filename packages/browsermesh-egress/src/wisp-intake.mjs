/**
 * wisp-intake.mjs -- what a Wisp session does with its client's frames while its queue is full.
 *
 * The core (`@johnhenry/wsh/wisp`) says when: `pauseReceive()` once `maxWispQueuedBytes` wait for destinations, `resumeReceive()`
 * when half has gone. All frames of a session come in one byte stream, so not reading it would also hide the CLOSE that frees
 * the queue. So the intake reads on, and sorts:
 *
 *   CONNECT, CLOSE   go to the core at once; with a CLOSE goes what is held for its stream
 *   DATA             goes to the core if nothing waits for its destination, one frame at a time; otherwise it is held here
 *
 * What it holds, and what it let through meanwhile and is not written yet, is at most `bound` bytes and one frame. Then the
 * carrier is not read any more, until half of that has gone. The frames of one stream stay in order.
 */
const FRAME = { CONNECT: 0x01, DATA: 0x02, CLOSE: 0x04 }
/** What a frame that is held costs beside its bytes, as the core counts it. */
const FRAME_COST = 512

const typeOf = (frame) => frame[0]
const streamOf = (frame) => (frame.byteLength < 5 ? 0 : new DataView(frame.buffer, frame.byteOffset, 5).getUint32(1, true))

/**
 * @param {{ transport: object, maxQueuedBytes: number, maxEarlyDatagrams: number }} opts
 */
export function createWispIntake({ transport, maxQueuedBytes, maxEarlyDatagrams }) {
  // The core ends a session that has twice `maxQueuedBytes`. It pauses at most a frame late, and one may go over `bound` here.
  const bound = Math.max(0, Math.min(maxQueuedBytes / 2, maxQueuedBytes - 2 * transport.maxMessageBytes))
  const streams = new Map() // id -> the stream, from its CONNECT to its CLOSE
  const holding = new Set() // the streams something is held for
  let core = null
  let connecting = null
  let paused = false // the core's word
  let stopped = false // the carrier is not read
  let stored = 0
  const cost = (frame) => frame.byteLength + FRAME_COST

  /** Read the carrier, or do not. */
  function balance() {
    const stop = paused && (stopped ? stored * 2 >= bound : stored >= bound)
    if (stop === stopped || (!stop && !paused && holding.size)) return // `drain` is on its way, and asks again
    stopped = stop
    if (stop) transport.pauseReceive(); else transport.resumeReceive()
  }

  /** May its next frame go to the core? While the core is full: only if it is written at once, as far as one can tell. */
  const goes = (s) => !paused || (s.open && (s.udp || s.given === s.written))

  function give(s, frame) {
    s.given += 1
    if (paused && !s.udp) { s.past = cost(frame); stored += s.past }
    core(frame)
  }

  function giveHeld(s) {
    const frame = s.held.shift()
    if (s.held.length === 0) holding.delete(s)
    stored -= cost(frame)
    give(s, frame)
  }

  function drain() {
    for (let moved = true; moved;) {
      moved = false
      for (const s of holding) if (goes(s)) { giveHeld(s); moved = true }
    }
    balance()
  }

  function forget(s) {
    if (!s || s.gone) return
    s.gone = true
    if (streams.get(s.id) === s) streams.delete(s.id)
    holding.delete(s)
    stored -= s.held.reduce((n, frame) => n + cost(frame), 0) + s.past
    s.held = []
    s.past = 0
    balance()
  }

  function onFrame(frame) {
    const s = streams.get(streamOf(frame))
    if (typeOf(frame) === FRAME.CONNECT && !s) {
      connecting = streamOf(frame)
      try { core(frame) } finally { connecting = null }
      return
    }
    if (typeOf(frame) === FRAME.CLOSE) forget(s)
    if (typeOf(frame) !== FRAME.DATA || !s) { core(frame); return }
    if (s.held.length === 0 && goes(s)) give(s, frame)
    else if (s.udp && !s.open && s.held.length >= maxEarlyDatagrams) return // dropped, as a datagram may be
    else { s.held.push(frame); holding.add(s); stored += cost(frame) }
    balance()
  }

  transport.onClose(() => { for (const s of [...streams.values()]) forget(s) })

  return {
    /** The core's side of the transport. */
    onMessage(cb) { core = cb; transport.onMessage(onFrame) },
    pauseReceive() { paused = true; balance() },
    resumeReceive() { paused = false; queueMicrotask(drain) }, // the core calls from inside its own bookkeeping
    /** The core opens a stream, from inside its handling of the CONNECT. */
    connect(udp) {
      const s = { id: connecting, udp, open: false, given: 0, written: 0, held: [], past: 0, gone: false }
      streams.set(s.id, s)
      return s
    },
    /** Its destination is there. */
    opened(s) { s.open = true; if (holding.has(s)) drain() },
    /** Its destination took a frame. */
    written(s) {
      s.written += 1
      if (s.gone) return
      stored -= s.past
      s.past = 0
      if (paused && s.held.length && goes(s)) giveHeld(s)
      balance()
    },
    /** The core closed stream `id`. */
    closed(id) { forget(streams.get(id)) },
    get stored() { return stored },
  }
}

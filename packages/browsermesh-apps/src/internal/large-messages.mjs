/**
 * Messages that are larger than one message of the link may be (`link-limits.mjs`).
 *
 * `PeerNode` cuts such a message into pieces, and the node of the peer puts
 * them together before anybody hears of it. It is one layer for every service.
 *
 * ON THE WIRE. Frames of the type `mesh:large`, on the channel that the
 * message was sent on (the answers go on the ordered one):
 *
 * | `kind`  | Fields | |
 * |---------|--------|---|
 * | `ask`   | `v: 1` | Can you read pieces? Sent once for a session, before the first message that needs it. |
 * | `yes`   | `v: 1` | The answer to it. |
 * | `piece` | `id`, `i`, `bytes`, `text`, `data` | Piece `i` (from 0) of message `id`: `PIECE_BYTES` of it, the last one fewer, as base64. `bytes` is the size of the whole, `text` whether it is text or binary. |
 * | `got`   | `id`, `i` | This piece has arrived. |
 * | `no`    | `id`, `reason` | The message is not taken. Nothing of it is kept. |
 * | `stop`  | `id` | The sender has given it up. |
 *
 * OLDER PEERS. A release that does not know this ignores `ask`, as every
 * message of a type that it does not know. It is never sent a piece: after
 * `ASK_MS` without a `yes` the message is handed to the link whole, which
 * refuses it with the same error as before. The next one gets it at once.
 *
 * ORDER. Pieces do not hold up what is sent meanwhile: a keep-alive that waits
 * behind 4 MiB would come too late. So a large message arrives when its last
 * piece does, after smaller ones that were sent later.
 *
 * MEMORY. Not more than `WINDOW` pieces of a message are on their way without
 * a `got`, so a slow link is not filled up. For each peer, over all of its
 * sessions, the messages that are not complete have `MAX_OPEN_BYTES` together,
 * counted by the size they announce. What goes over that is refused with `no`;
 * a sender keeps to it by itself and lets the next message wait. A message of
 * which nothing new comes for `STALL_MS` is dropped: a piece again does not count.
 */
import { MAX_LINK_MESSAGE_BYTES } from './link-limits.mjs'
import { toBase64, fromBase64Strict } from './base64.mjs'
import { timerMs } from './timer-ms.mjs'

export const LARGE_TYPE = 'mesh:large'

/** The largest message that is cut into pieces. */
export const MAX_LARGE_MESSAGE_BYTES = 4 * 1024 * 1024
/** Part of the protocol, version 1: both sides count with it. As base64 in a frame it is about 175,000 bytes. */
export const PIECE_BYTES = 128 * 1024
export const WINDOW = 4
export const MAX_OPEN_BYTES = 2 * MAX_LARGE_MESSAGE_BYTES
export const ASK_MS = 5000
export const STALL_MS = 30_000

/** The largest message each kind of link takes. A link that is not here takes any, or says itself what it refuses. */
const LINK_BYTES = { webrtc: MAX_LINK_MESSAGE_BYTES, wsh: 1024 * 1024 - 1 }

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { ignoreBOM: true }) // a byte order mark is part of the message

/** @returns {{ bytes: number, text: boolean, read: () => Uint8Array }|null} The size of `data` on the wire, or null for what is not measured. */
function measure(data) {
  if (data instanceof ArrayBuffer) return { bytes: data.byteLength, text: false, read: () => new Uint8Array(data.slice(0)) }
  if (ArrayBuffer.isView(data)) return { bytes: data.byteLength, text: false, read: () => new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice() }
  if (typeof Blob !== 'undefined' && data instanceof Blob) return null
  let text = data
  if (typeof text !== 'string') {
    try { text = JSON.stringify(data) } catch { return null } // the link says what is wrong with it
    if (typeof text !== 'string') return null
  }
  // A character has at most 3 bytes: most messages need no counting.
  if (text.length * 3 <= MAX_LINK_MESSAGE_BYTES) return { bytes: text.length, text: true, read: () => encoder.encode(text) }
  const encoded = encoder.encode(text)
  return { bytes: encoded.length, text: true, read: () => encoded }
}

/**
 * What of `data` does not fit in one message of this link.
 * @param {string} transport - The transport of the session: `'webrtc'`, `'wsh'`, ...
 * @param {*} data
 * @returns {{ bytes: number, text: boolean, read: () => Uint8Array }|null} Null if it fits.
 */
export function tooLargeFor(transport, data) {
  const limit = Object.hasOwn(LINK_BYTES, transport) ? LINK_BYTES[transport] : undefined
  if (limit === undefined) return null
  const measured = measure(data)
  return measured && measured.bytes > limit ? measured : null
}

/** The frame, if `data` is one of this layer. A wsh link hands over text. */
export function largeFrame(data) {
  if (typeof data === 'string') {
    if (!data.startsWith(`{"type":"${LARGE_TYPE}"`)) return null
    try { data = JSON.parse(data) } catch { return null }
  }
  return data !== null && typeof data === 'object' && data.type === LARGE_TYPE ? data : null
}

const refuse = (code, message) => Object.assign(new Error(message), { code })

/** What the sessions with one peer share. */
export class LargeMessageBudget {
  /** Announced size of the messages of the peer that are not complete. */
  incoming = 0
  /** Size of those that are being sent, and who waits for room. */
  outgoing = 0
  /** @type {Array<() => void>} */
  waiting = []

  /** Wait until `bytes` more may be on their way. */
  async take(bytes) {
    while (this.outgoing > 0 && this.outgoing + bytes > MAX_OPEN_BYTES) await new Promise((resolve) => { this.waiting.push(resolve) })
    this.outgoing += bytes
  }

  give(bytes) {
    this.outgoing -= bytes
    for (const go of this.waiting.splice(0)) go()
  }
}

/** The large messages of one session, both ways. */
export class LargeMessages {
  #send
  #deliver
  /** Shared with the other sessions of the peer. @type {LargeMessageBudget} */
  budget
  /** Whether the peer reads pieces: `null` as long as it was not asked. @type {Promise<boolean>|null} */
  #reads = null
  #answered = () => {}
  /** Not from 0: the peer may know a session of before. */
  #nextId = crypto.getRandomValues(new Uint32Array(1))[0]
  /** Raised when the peer started over or the link was lost: what was begun before is over. */
  #life = 0
  /** @type {Map<number, { sent: number, acked: Set<number>, wake: () => void, fail: (err: Error) => void, error: Error|null, refused: boolean }>} */
  #outgoing = new Map()
  /** @type {Map<number, { bytes: number, text: boolean, pieces: Array<Uint8Array>, have: number, timer: any }>} */
  #incoming = new Map()
  /** The last messages that are complete or refused: pieces of them that are still on their way begin nothing. @type {Set<number>} */
  #over = new Set()

  /**
   * @param {object} opts
   * @param {(frame: object, channel?: string) => any} opts.send - Hands one frame to the link. May throw or reject.
   * @param {(data: string|ArrayBuffer) => void} opts.deliver - Called with a message that is complete.
   * @param {LargeMessageBudget} opts.budget
   */
  constructor({ send, deliver, budget }) {
    this.#send = async (frame, channel) => send({ type: LARGE_TYPE, ...frame }, channel)
    this.#deliver = deliver
    this.budget = budget
  }

  #tell(frame) { this.#send(frame).catch(() => {}) } // the link is gone then, and both sides notice

  #doesPeerRead() {
    this.#reads ??= new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(false), timerMs(ASK_MS))
      timer.unref?.()
      this.#answered = (yes) => { clearTimeout(timer); resolve(yes) }
      this.#send({ kind: 'ask', v: 1 }).catch((err) => { clearTimeout(timer); this.#reads = null; reject(err) })
    })
    return this.#reads
  }

  /**
   * @param {{ bytes: number, text: boolean, read: () => Uint8Array }} message - From `tooLargeFor()`.
   * @param {string} [channel]
   * @returns {Promise<boolean>} True once the peer has all of it, false if the peer cannot read pieces: nothing was sent then.
   * @throws {Error} `code` is `MESSAGE_TOO_LARGE`, or `LARGE_MESSAGE_LOST` if the peer did not take it or the session ended.
   */
  async send(message, channel) {
    const { bytes, text } = message
    const life = this.#life
    const ended = () => { if (life !== this.#life) throw refuse('LARGE_MESSAGE_LOST', 'the connection ended before the message had arrived') }
    if (!(await this.#doesPeerRead())) { ended(); return false }
    ended()
    if (bytes > MAX_LARGE_MESSAGE_BYTES) throw refuse('MESSAGE_TOO_LARGE', `the message has ${bytes} bytes, and at most ${MAX_LARGE_MESSAGE_BYTES} can be sent`)
    await this.budget.take(bytes)
    const id = this.#nextId++
    const out = { sent: 0, acked: new Set(), wake: () => {}, error: null, refused: false, fail: (err) => { out.error ??= err; out.wake() } }
    try {
      ended()
      this.#outgoing.set(id, out)
      const whole = message.read()
      const count = Math.ceil(bytes / PIECE_BYTES)
      for (let i = 0; i < count || out.acked.size < count;) {
        if (out.error) throw out.error
        if (i < count && i - out.acked.size < WINDOW) {
          const data = toBase64(whole.subarray(i * PIECE_BYTES, (i + 1) * PIECE_BYTES))
          out.sent = i + 1
          await this.#send({ kind: 'piece', id, i, bytes, text, data }, channel)
          i += 1
          continue
        }
        const before = out.acked.size
        const stalled = await new Promise((resolve) => {
          const timer = setTimeout(() => resolve(true), timerMs(STALL_MS))
          timer.unref?.()
          out.wake = () => { clearTimeout(timer); resolve(false) }
          if (out.error) out.wake()
        })
        if (stalled && out.acked.size === before) throw refuse('LARGE_MESSAGE_LOST', `the peer has not taken a piece of the message for ${STALL_MS} ms`)
      }
      return true
    } catch (err) {
      if (life === this.#life && this.#outgoing.has(id) && !out.refused) this.#tell({ kind: 'stop', id })
      throw err
    } finally {
      this.#outgoing.delete(id)
      this.budget.give(bytes)
    }
  }

  /** Handle a frame of the peer. */
  receive(frame) {
    const { kind, id } = frame
    if (kind === 'ask') {
      this.#tell({ kind: 'yes', v: 1 })
      return
    }
    if (kind === 'yes') {
      this.#answered(true)
      this.#reads = Promise.resolve(true) // also when it came late
      return
    }
    if (!Number.isSafeInteger(id) || id < 0) return
    if (kind === 'piece') this.#take(frame)
    else if (kind === 'stop') this.#end(id)
    else if (kind === 'got') {
      const out = this.#outgoing.get(id)
      if (!out || !Number.isSafeInteger(frame.i) || frame.i < 0 || frame.i >= out.sent) return
      out.acked.add(frame.i)
      out.wake()
    } else if (kind === 'no') {
      const out = this.#outgoing.get(id)
      if (!out) return
      out.refused = true
      out.fail(refuse('LARGE_MESSAGE_LOST', `the peer did not take the message: ${String(frame.reason).slice(0, 200)}`))
    }
  }

  #take({ id, i, bytes, text, data }) {
    if (this.#over.has(id)) return
    let message = this.#incoming.get(id)
    if (!message) {
      // The first that comes: on the unordered channel that need not be piece 0. What is too small to need pieces does not get any.
      const why = !Number.isSafeInteger(bytes) || bytes <= PIECE_BYTES || bytes > MAX_LARGE_MESSAGE_BYTES ? 'its size is not allowed'
        : this.budget.incoming + bytes > MAX_OPEN_BYTES ? 'too much is on its way already' : null
      if (why) { this.#end(id); this.#tell({ kind: 'no', id, reason: why }); return }
      message = { bytes, text: text === true, pieces: [], have: 0, timer: null }
      this.#incoming.set(id, message)
      this.budget.incoming += bytes
    }
    const count = Math.ceil(message.bytes / PIECE_BYTES)
    const size = i === count - 1 ? message.bytes - i * PIECE_BYTES : PIECE_BYTES
    let piece = null
    if (Number.isSafeInteger(i) && i >= 0 && i < count && bytes === message.bytes && typeof data === 'string' && data.length <= Math.ceil(PIECE_BYTES / 3) * 4) {
      piece = fromBase64Strict(data) // null if it is not base64
    }
    if (piece?.length !== size) {
      this.#end(id)
      this.#tell({ kind: 'no', id, reason: 'a piece of it cannot be read' })
      return
    }
    this.#tell({ kind: 'got', id, i })
    if (message.pieces[i]) return // again: it does not keep the message any longer
    message.pieces[i] = piece
    message.have += 1
    clearTimeout(message.timer)
    if (message.have < count) {
      message.timer = setTimeout(() => {
        this.#end(id)
        this.#tell({ kind: 'no', id, reason: 'nothing more of it came' })
      }, timerMs(STALL_MS))
      message.timer.unref?.()
      return
    }
    this.#end(id)
    const whole = new Uint8Array(message.bytes)
    message.pieces.forEach((part, at) => whole.set(part, at * PIECE_BYTES))
    this.#deliver(message.text ? decoder.decode(whole) : whole.buffer)
  }

  #end(id) {
    this.#drop(id)
    this.#over.add(id)
    if (this.#over.size > 64) this.#over.delete(this.#over.values().next().value)
  }

  #drop(id) {
    const message = this.#incoming.get(id)
    if (!message) return
    clearTimeout(message.timer)
    this.#incoming.delete(id)
    this.budget.incoming -= message.bytes
  }

  /** The peer started over, or the link was lost: what is not complete is over, and the peer may be another release now. */
  reset() {
    this.#life += 1
    this.#answered(false)
    this.#answered = () => {}
    this.#reads = null
    for (const id of [...this.#incoming.keys()]) this.#drop(id)
    this.#over.clear()
    for (const out of this.#outgoing.values()) out.fail(refuse('LARGE_MESSAGE_LOST', 'the connection ended before the message had arrived'))
  }
}

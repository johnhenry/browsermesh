/**
 * data-channel-send-queue.mjs -- hold outgoing frames while an RTCDataChannel's
 * `bufferedAmount` is above a high-water mark, and resume on `bufferedamountlow`.
 *
 * `RTCDataChannel.send()` never blocks: it copies the frame into the SCTP send
 * buffer and returns. A sender that does not look at `bufferedAmount` can put
 * megabytes there, where they add latency for everything behind them and cannot
 * be reordered or dropped. This queue keeps what the channel has not accepted
 * yet on this side instead.
 *
 * It is opt-in (the `sendBuffer` option of `WebRTCPeerConnection`,
 * `WebRTCMeshManager` and `WebRTCTransport`); without the option those classes
 * call `dc.send()` directly, as before.
 *
 * Rules:
 * - Frame order is kept: once one frame is held, every later frame waits behind it.
 * - A frame is handed to the channel only while `bufferedAmount <= highWaterMark`,
 *   so the channel holds at most `highWaterMark` plus one frame.
 * - `bufferedAmountLowThreshold` is set to `lowWaterMark`; the queue drains when
 *   the channel fires `bufferedamountlow`.
 * - Frames still held when the channel closes are lost, exactly like frames that
 *   were still in the SCTP send buffer. The owner's close event is the signal.
 * - `maxQueuedBytes` (optional) bounds the held frames: `send()` throws
 *   `Send queue full` rather than hold more. Without it the caller's own flow
 *   control (the mesh channel's link credit) is the bound.
 */

/** Size of a wire frame: string length for text, byte length for binary. */
function frameSize(wire) {
  if (typeof wire === 'string') return wire.length
  return wire?.byteLength ?? wire?.size ?? 0
}

function isCount(n) {
  return Number.isSafeInteger(n) && n >= 0
}

/**
 * Validate a `sendBuffer` option.
 *
 * @param {undefined|null|false|{ highWaterMark: number, lowWaterMark?: number, maxQueuedBytes?: number }} option
 * @returns {null|{ highWaterMark: number, lowWaterMark: number, maxQueuedBytes: number }}
 *   `null` when the option is off (absent, `null` or `false`).
 * @throws {TypeError} When the option is present but not usable.
 */
export function resolveSendBuffer(option) {
  if (option === undefined || option === null || option === false) return null
  if (typeof option !== 'object') throw new TypeError('sendBuffer must be an object')
  const { highWaterMark, lowWaterMark = 0, maxQueuedBytes = Infinity } = option
  if (!isCount(highWaterMark)) {
    throw new TypeError('sendBuffer.highWaterMark must be a non-negative integer (bytes)')
  }
  if (!isCount(lowWaterMark) || lowWaterMark > highWaterMark) {
    throw new TypeError('sendBuffer.lowWaterMark must be a non-negative integer no greater than highWaterMark')
  }
  if (maxQueuedBytes !== Infinity && !isCount(maxQueuedBytes)) {
    throw new TypeError('sendBuffer.maxQueuedBytes must be a non-negative integer (bytes)')
  }
  return { highWaterMark, lowWaterMark, maxQueuedBytes }
}

/**
 * A send queue in front of one data channel.
 */
export class DataChannelSendQueue {
  #dc
  #high
  #max
  #held = []
  #heldBytes = 0
  #onError

  /**
   * @param {object} dc - An RTCDataChannel (anything with `send`, `bufferedAmount`,
   *   `bufferedAmountLowThreshold` and either `addEventListener` or `onbufferedamountlow`).
   * @param {{ highWaterMark: number, lowWaterMark: number, maxQueuedBytes: number }} marks -
   *   The result of `resolveSendBuffer()`.
   * @param {{ onError?: (err: Error) => void }} [hooks] - `onError` receives what
   *   `dc.send()` throws for a frame sent later, from the drain (there is no caller to throw to).
   */
  constructor(dc, marks, { onError } = {}) {
    this.#dc = dc
    this.#high = marks.highWaterMark
    this.#max = marks.maxQueuedBytes
    this.#onError = typeof onError === 'function' ? onError : null
    try { dc.bufferedAmountLowThreshold = marks.lowWaterMark } catch { /* read-only on this stack: the default threshold (0) still fires */ }
    const drain = () => this.#drain()
    if (typeof dc.addEventListener === 'function') dc.addEventListener('bufferedamountlow', drain)
    else dc.onbufferedamountlow = drain
  }

  /** Frames held on this side, not yet handed to the channel. */
  get frames() { return this.#held.length }

  /** Size of the held frames (string length for text, byte length for binary). */
  get bytes() { return this.#heldBytes }

  /**
   * Send a frame, or hold it when the channel is above the high-water mark or
   * earlier frames are still held.
   *
   * @param {string|ArrayBuffer|ArrayBufferView|Blob} wire
   * @returns {boolean} `true` when the frame went to the channel now, `false` when it is held.
   * @throws {Error} What `dc.send()` throws for a frame sent now, or `Send queue full`.
   */
  send(wire) {
    if (this.#held.length === 0 && !this.#above()) {
      this.#dc.send(wire)
      return true
    }
    const size = frameSize(wire)
    if (this.#heldBytes + size > this.#max) throw new Error('Send queue full')
    this.#held.push(wire)
    this.#heldBytes += size
    return false
  }

  #above() {
    return (this.#dc.bufferedAmount ?? 0) > this.#high
  }

  #drain() {
    while (this.#held.length > 0) {
      if (this.#dc.readyState !== undefined && this.#dc.readyState !== 'open') {
        // Closed with frames held: they are lost with the channel.
        this.#held.length = 0
        this.#heldBytes = 0
        return
      }
      if (this.#above()) return
      const wire = this.#held.shift()
      this.#heldBytes -= frameSize(wire)
      try { this.#dc.send(wire) } catch (err) {
        if (this.#onError) this.#onError(err)
      }
    }
  }
}

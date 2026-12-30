/** Frames an adapter holds for the node while nothing listens to it yet (the oldest are kept, the rest dropped). */
const MAX_EARLY_FRAMES = 64

/**
 * The adapter exists from the moment the connection can carry a frame, but the node listens to it only when it has built
 * the session around it, a little later (an inbound connection is handed out, then adopted; a dial returns, then the node
 * goes on to record the session). A peer that speaks first (the opening frame of a channel it opens the moment the
 * connection is up) would be heard by nobody. The adapter holds what comes in until its first listener, and hands it over.
 * `hold()` closes the gate again for a connection a peer starts over on (the node must hear of the restart before it hears
 * the new life), and `release()` opens it once the node has been told.
 *
 * @template {new (connection: object) => object} T
 * @param {T} WebRTCTransportAdapter - Of `@johnhenry/browsermesh-transport`, which is loaded only when it is needed.
 * @returns {T}
 */
export const holdingAdapter = (WebRTCTransportAdapter) => class HoldingAdapter extends WebRTCTransportAdapter {
  #early = []
  #open = false // frames go straight to the listeners
  #explicit = false // the gate is opened by `release()`, not by a listener appearing
  #listeners = 0

  _fire(event, data) {
    if (event !== 'message' || this.#open) return super._fire(event, data)
    if (this.#early.length < MAX_EARLY_FRAMES) this.#early.push(data)
    return undefined
  }

  onMessage(cb) {
    super.onMessage(cb)
    this.#listeners++
    if (!this.#open && !this.#explicit) this.#flush()
  }

  hold() { this.#open = false; this.#explicit = true }

  // With no listener yet the frames stay held for the first one.
  release() { this.#explicit = false; if (!this.#open && this.#listeners > 0) this.#flush() }

  #flush() {
    this.#open = true
    const early = this.#early
    this.#early = []
    for (const data of early) super._fire('message', data)
  }
}

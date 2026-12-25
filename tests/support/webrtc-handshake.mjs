/**
 * Wait until two WebRTCTransports in this process are connected to each other. A failure says how far each end got: when a
 * handshake stalled in CI (#543), "timed out" was all there was to go on. There is no retry.
 *
 * @param {object} ends
 * @param {any} ends.offerer - connect() is called on it here
 * @param {any} ends.answerer
 * @param {(onOffer: (envelope: { offer: object }) => void) => void} ends.onOffer - registers what the answerer does with the offer
 * @param {number} [ends.waitMs]
 */
export async function connectTransports({ offerer, answerer, onOffer, waitMs = 20_000 }) {
  const accepted = new Promise((resolve, reject) => {
    onOffer((envelope) => { answerer.handleOffer(envelope.offer).then(resolve, reject) })
  })
  const end = (name, t) => `${name} ${t.state} (ICE ${t.getStats().iceState})`
  let timer
  try {
    await Promise.race([
      Promise.all([offerer.connect(), accepted]),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`no data channel after ${waitMs} ms`)), waitMs) }),
    ])
  } catch (cause) {
    throw new Error(`WebRTC handshake: ${cause.message}; ${end('offerer', offerer)}, ${end('answerer', answerer)}`, { cause })
  } finally {
    clearTimeout(timer)
  }
}

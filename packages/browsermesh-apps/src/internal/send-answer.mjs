/**
 * Send the answer to a request. If it cannot be sent, for example because it is larger than one message may be on this link, the
 * peer that asked gets an error that says so in its place, and does not have to wait for its timeout.
 *
 * @param {(message: object) => Promise<void>} send
 * @param {object} answer
 * @param {(error: string) => object} asError - The answer that carries an error, in the form of this service.
 * @param {string} [done] - What has happened all the same, for the error text.
 * @returns {Promise<void>} Rejects with the error of `answer`, whether or not the second message went out.
 */
export async function sendAnswer(send, answer, asError, done) {
  try {
    await send(answer)
  } catch (err) {
    const text = `the answer could not be sent: ${err?.message || String(err)}${done ? ` (${done})` : ''}`
    try { await send(asError(text)) } catch { /* the link is gone: nothing can be said */ }
    throw err
  }
}

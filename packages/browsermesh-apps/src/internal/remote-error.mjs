/**
 * The text of an error that another peer sent. It should be a string, but a peer can send anything, and
 * `String({ toString: null })` throws: in a handler that has already taken the request off its list and stopped its
 * timer, the caller would then wait forever.
 * @param {*} value
 * @param {string} [fallback]
 * @returns {string}
 */
export function remoteErrorText(value, fallback = 'remote error') {
  return typeof value === 'string' && value ? value : fallback
}

/**
 * Bytes to base64 and back, for any size. `String.fromCharCode(...bytes)` puts every byte on the call stack, and a browser throws from
 * about 130,000 of them, so the bytes are taken in pieces.
 */

/** @param {Uint8Array} bytes @returns {string} */
export function toBase64(bytes) {
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64')
  let text = ''
  for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return btoa(text)
}

/** @param {string} str @returns {Uint8Array} */
export function fromBase64(str) {
  if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(str, 'base64'))
  const bin = atob(str)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return bytes
}

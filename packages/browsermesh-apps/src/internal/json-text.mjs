/** The longest JSON text of an answer, about. No link takes nearly as much in one message. */
const MAX_JSON_TEXT = 64 * 1024 * 1024

/** An element of a typed array takes about 12 characters (`"1234":200,`), and many times as much memory while it is written. */
const COST_PER_ELEMENT = 100

/** Deeper values are left to `JSON.stringify()`, which refuses a cycle. */
const MAX_DEPTH = 1_000

/**
 * Whether what a hosted module answered can be written as JSON. JSON writes a
 * typed array element by element, so 20 MiB of bytes need more memory than the
 * process has. That ends it, and no `catch` helps. So this counts before.
 * @param {*} value
 * @throws {Error} If it is too large.
 */
export function assertJsonSize(value) {
  let left = MAX_JSON_TEXT
  function count(item, depth) {
    left -= 4
    if (typeof item === 'string') left -= item.length
    else if (ArrayBuffer.isView(item)) left -= (item.length ?? 0) * COST_PER_ELEMENT
    if (left < 0) throw new Error('the answer is too large to send as JSON (send binary data as base64 text, in parts)')
    if (item === null || typeof item !== 'object' || ArrayBuffer.isView(item) || depth > MAX_DEPTH) return
    if (Array.isArray(item)) {
      for (const element of item) count(element, depth + 1)
      return
    }
    for (const key of Object.keys(item)) {
      left -= key.length
      count(item[key], depth + 1)
    }
  }
  count(value, 0)
}

/**
 * `JSON.stringify()` for what a hosted module answered.
 * @param {*} value
 * @returns {string|undefined}
 * @throws {Error} If it is too large, or not JSON (a BigInt, a cycle).
 */
export function jsonText(value) {
  assertJsonSize(value)
  return JSON.stringify(value)
}

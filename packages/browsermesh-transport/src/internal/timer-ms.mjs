/**
 * The delay to give to a timer: at most 2147483647 ms (about 24.8 days). `setTimeout()` and `setInterval()` cannot wait longer, and
 * fire at once for a longer delay, `Infinity` included.
 * @param {number} ms
 * @returns {number}
 */
export const timerMs = (ms) => (ms > 2147483647 ? 2147483647 : ms)

// browsermesh-discovery — how long a record that came from another peer may live (internal, not exported by the package)

/** `ttl` of a record that has none, or one that is no duration, in ms. */
export const DEFAULT_TTL_MS = 30_000

/** The longest a record received from another peer lives after its last sign of life, whatever its `ttl` says. */
export const MAX_RECEIVED_TTL_MS = 24 * 60 * 60_000

/** @returns {number} `ttl` if it is a duration in ms, the default if it is anything else */
export const validTtl = (ttl) => (typeof ttl === 'number' && ttl >= 0 ? ttl : DEFAULT_TTL_MS)

/**
 * Data of a record as it was received, with a `ttl` to go by.
 * @param {object} data
 * @returns {object} a copy
 */
export const withReceivedTtl = (data) => ({ ...data, ttl: Math.min(validTtl(data.ttl), MAX_RECEIVED_TTL_MS) })

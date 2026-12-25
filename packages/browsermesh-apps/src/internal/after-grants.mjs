/**
 * Messages whose sender's access is checked wait here while grants are still
 * being checked. A peer that was just granted access may write at once, and
 * its grant has arrived before its object. But the signatures in it are
 * checked asynchronously, so without this the object was refused (#577).
 *
 * It waits only for what has arrived before the message, so grants that keep
 * coming do not hold anything up for good.
 */

/** How many messages wait at most. One more is handled at once, with the grants known by then. */
export const MAX_HELD_MESSAGES = 64

/**
 * @param {(() => Promise<void>|null)} [grantsPending] - What to wait for now (does not reject), or `null` for nothing: `pending()` of
 *   `createGrantLogService()`'s API.
 * @returns {(handle: () => void) => void} Calls `handle` at once if nothing is pending.
 */
export function afterGrants(grantsPending) {
  let held = 0
  return (handle) => {
    const pending = held < MAX_HELD_MESSAGES ? grantsPending?.() : null
    if (!pending) return handle()
    held += 1
    pending.then(() => { held -= 1; handle() })
  }
}

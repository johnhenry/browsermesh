import { silentCatch } from '../silent-catch.mjs'

/**
 * Messages whose sender's access is checked wait here while grants are still
 * being checked. A peer that was just granted access may write at once, and
 * its grant has arrived before its object. But the signatures in it are
 * checked asynchronously, so without this the object was refused (#577).
 *
 * Each sender has a queue of its own, handled in order. What a message waits
 * for is decided by `grantsPending(from)` when it arrives: only grants that
 * came before it, and only from peers that can matter for this sender.
 */

/** How many messages of one sender wait at most. */
export const MAX_HELD_MESSAGES = 64

/**
 * @param {(from: string) => Promise<void>|null} [grantsPending] - What a message of `from` waits for now (does not reject), or `null`
 *   for nothing: `pending()` of `createGrantLogService()`'s API.
 * @param {(from: string) => void} [onDrop] - A message was dropped, see below.
 * @returns {(from: string, handle: () => void) => void} Calls `handle` at once if nothing is pending and no earlier message of
 *   `from` waits. When more than `MAX_HELD_MESSAGES` would wait, the oldest is dropped, so nothing overtakes: senders of lists
 *   and data send again what is not confirmed, and a newer `MeshKv` message has everything that an older one had.
 */
export function afterGrants(grantsPending, onDrop) {
  /** @type {Map<string, Array<{pending: Promise<void>|null, handle: () => void}>>} */
  const queues = new Map()

  async function drain(from, queue) {
    while (queue.length > 0) {
      const [first] = queue
      await first.pending
      if (queue[0] !== first) continue // it was dropped meanwhile
      queue.shift()
      try { first.handle() } catch (e) { silentCatch('after-grants', 'handle', e) } // it must not stop the next one
    }
    queues.delete(from)
  }

  return (from, handle) => {
    const pending = grantsPending?.(from) ?? null
    const queue = queues.get(from)
    if (!queue) {
      if (!pending) return handle()
      const fresh = [{ pending, handle }]
      queues.set(from, fresh)
      drain(from, fresh)
      return
    }
    queue.push({ pending, handle })
    if (queue.length > MAX_HELD_MESSAGES) {
      queue.shift()
      onDrop?.(from)
    }
  }
}

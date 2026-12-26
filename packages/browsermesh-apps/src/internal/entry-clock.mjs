/**
 * The timestamps of the object list, on peers whose clocks differ.
 *
 * The newest entry of a key wins, so a writer takes a later timestamp than
 * that of the entry it replaces, whatever its own clock says. That needs room
 * above every timestamp in use: one that is more than `MAX_AHEAD_MS` ahead is
 * not taken over from a peer. The limit is wide, because a clock that is
 * wrong by less does no harm; it moves with the time, so what is just above it
 * for one peer is below it a little later.
 */

/** How far ahead of the own clock the timestamp of another peer may be: ten years. */
export const MAX_AHEAD_MS = 10 * 365 * 24 * 60 * 60 * 1000

/** More than two peers' clocks differ at the limit. Above it, an entry that is held (from an older release) counts as the oldest. */
const LIMIT_SLACK_MS = 24 * 60 * 60 * 1000

/** 2026-01-01. A device without a clock of its own starts in 1970: it must not refuse everybody. */
const EARLIEST_NOW = 1_767_225_600_000

const now = () => Math.max(Date.now(), EARLIEST_NOW)

/** @param {*} timestamp @returns {number} Milliseconds until an entry with `timestamp` can be taken over; 0 if it can now. */
export function msUntilUsable(timestamp) {
  return Math.max(0, timestamp - now() - MAX_AHEAD_MS)
}

/** @param {*} timestamp */
const isLost = (timestamp) => !Number.isSafeInteger(timestamp) || msUntilUsable(timestamp) > LIMIT_SLACK_MS

/**
 * @typedef {object} Revocations - `revocationsOf('write')` of `createGrantLogService()`'s API.
 * @property {(pubKey: string) => number|undefined} at - The time in the record that took the access of `pubKey` away; `undefined` if none did.
 * @property {() => number|undefined} last - The latest of these times that is not over the limit (`msUntilUsable()`).
 * @property {(cb: () => void) => (() => void)} onChange
 */

/**
 * Which of two entries of a key counts, and the timestamp of a write.
 *
 * The newest one counts, as in `LWWRegister.merge()`, but these count as older
 * than all others:
 *
 *   - one that nobody could ever replace (see above);
 *   - one with a later time than the revocation of its writer's access.
 *     Nobody can have a reason to respect it, and a peer that never heard of
 *     it would not know that its own write has to be later still.
 *
 * The time of the revocation is in its signed record, so all peers that have
 * the record decide alike, whatever their own clocks say and whenever it came.
 * For that a write is later than every revocation known where it is made.
 * An entry that counts as older is not deleted: it stays if there is no other.
 * If its writer is granted access again, one that is held counts as before.
 *
 * @param {object} [opts]
 * @param {string} [opts.self] - The own identity: what was written here is not judged by a revocation.
 * @param {Revocations} [opts.revocations] - Without it only the timestamps count.
 */
export function createEntryOrder({ self, revocations } = {}) {
  const usable = (at) => Number.isSafeInteger(at) && msUntilUsable(at) === 0

  function countsLast({ timestamp, nodeId }) {
    if (isLost(timestamp)) return true
    const at = nodeId === self ? undefined : revocations?.at(nodeId)
    // A revocation that is over the limit itself is from a clock that is no measure.
    return at !== undefined && (!usable(at) || timestamp > at)
  }

  return {
    countsLast,

    /** Does `a` replace `b`? */
    isNewer(a, b) {
      if (!b) return true
      const last = countsLast(b)
      if (countsLast(a) !== last) return last
      return a.timestamp > b.timestamp || (a.timestamp === b.timestamp && a.nodeId > b.nodeId)
    },

    /** @param {{timestamp: number}} [held] - The entry that is replaced. @returns {number} */
    nextTimestamp(held) {
      const last = revocations?.last()
      return Math.max(Date.now(), held && !isLost(held.timestamp) ? held.timestamp + 1 : 0, usable(last) ? last + 1 : 0)
    },
  }
}

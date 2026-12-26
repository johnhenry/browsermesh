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

/** `LWWRegister.merge()`'s rule, but an entry that nobody could ever replace counts as the oldest. Does `a` replace `b`? */
export function isNewer(a, b) {
  if (!b) return true
  if (isLost(a.timestamp) !== isLost(b.timestamp)) return isLost(b.timestamp)
  return a.timestamp > b.timestamp || (a.timestamp === b.timestamp && a.nodeId > b.nodeId)
}

/** @param {{timestamp: number}} [held] - The entry that is replaced. @returns {number} */
export function nextTimestamp(held) {
  return held && !isLost(held.timestamp) ? Math.max(Date.now(), held.timestamp + 1) : Date.now()
}

/** The size, as JSON, of the largest remote ICE candidate that is held until its description lands. One is a few hundred characters long. */
export const MAX_HELD_CANDIDATE_SIZE = 4096

/**
 * @param {unknown} candidate
 * @returns {boolean} Whether it is too large to be held.
 */
export function isTooLargeToHold(candidate) {
  try {
    return (JSON.stringify(candidate)?.length ?? 0) > MAX_HELD_CANDIDATE_SIZE
  } catch {
    return true
  }
}

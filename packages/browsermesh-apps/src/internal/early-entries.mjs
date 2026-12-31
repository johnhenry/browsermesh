/**
 * Entries of other peers that are not taken over now, but may be later. They
 * are kept in memory, a limited amount for each writer:
 *
 *   - `createEarlyEntries()`: the time is too far ahead (see `entry-clock.mjs`).
 *     Refused, their writer would have to send them again and again.
 *   - `createBeatenEntries()`: an entry of another writer counts more, whether
 *     that one was there first or came later. If the access of its writer is
 *     taken away, it may no longer count more (see `createEntryOrder()`), and
 *     nobody would send this one again. So which entry a peer has in the end
 *     does not depend on the order in which they and the revocations came.
 */

import { msUntilUsable } from './entry-clock.mjs'

/** What is kept of one writer, in bytes of JSON. */
const MAX_KEPT_BYTES = 1024 * 1024

/** How often the early ones are looked at again at least: the own clock may have been set. */
const CHECK_MS = 60_000

const encoder = new TextEncoder()
const jsonBytes = (value) => encoder.encode(JSON.stringify(value) ?? '').length

/** By writer and key, the last one only. */
function createKept() {
  /** @type {Map<string, {entries: Map<string, {reg: object, bytes: number}>, bytes: number}>} */
  const kept = new Map()
  return {
    kept,
    get: (from, key) => kept.get(from)?.entries.get(key),
    /** @returns {object|undefined} The entry, which is not kept any more. */
    take(from, key) {
      const own = kept.get(from)
      const one = own?.entries.get(key)
      if (!one) return
      own.entries.delete(key)
      own.bytes -= one.bytes
      if (own.entries.size === 0) kept.delete(from)
      return one.reg
    },
    /** @returns {boolean} `false`: too much of this writer is kept already. */
    put(from, key, reg) {
      this.take(from, key)
      const own = kept.get(from) ?? { entries: new Map(), bytes: 0 }
      const bytes = jsonBytes(key) + jsonBytes(reg)
      if (own.bytes + bytes > MAX_KEPT_BYTES) return false
      own.entries.set(key, { reg, bytes })
      own.bytes += bytes
      kept.set(from, own)
      return true
    },
  }
}

/**
 * The last entry of each writer that lost against the one held. They have been
 * checked: their writer had access when they came.
 * @param {ReturnType<typeof import('./entry-clock.mjs').createEntryOrder>} order
 * @param {(from: string, key: string) => void} onFull - There is no room for this one.
 */
export function createBeatenEntries({ isNewer, countsLast }, onFull) {
  const beaten = createKept()

  /** @param {string} key @param {{nodeId: string, timestamp: number}} reg */
  function keep(key, reg) {
    const before = beaten.get(reg.nodeId, key)
    if (before && before.reg.timestamp >= reg.timestamp) return
    if (beaten.put(reg.nodeId, key, reg)) beaten.get(reg.nodeId, key).last = countsLast(reg)
    else onFull(reg.nodeId, key)
  }

  return {
    keep,
    /** `reg` is taken over instead of `held`. */
    replace(key, reg, held) {
      beaten.take(reg.nodeId, key) // `reg` is the later word of its writer
      if (held && held.nodeId !== reg.nodeId) keep(key, held)
    },
    /**
     * A revocation or a grant may have changed what counts.
     * @param {Map<string, {state: () => object}>} all - The entries held.
     * @returns {Array<[string, object]>} The entries to take over instead of those held. They are not kept any more; the others are.
     */
    review(all) {
      const best = new Map()
      for (const [from, { entries }] of [...beaten.kept]) {
        for (const [key, one] of [...entries]) {
          const held = all.get(key)?.state()
          const last = countsLast(one.reg)
          // Its writer has access again: that does not bring back what did not count.
          const over = one.last && !last
          one.last = last
          if (over || (held?.nodeId === from && !isNewer(one.reg, held))) beaten.take(from, key)
          else if (isNewer(one.reg, best.get(key) ?? held)) best.set(key, one.reg)
        }
      }
      for (const [key, reg] of best) this.replace(key, reg, all.get(key)?.state())
      return [...best]
    },
  }
}

/**
 * @param {object} opts
 * @param {(from: string, entries: Record<string, object>) => void} opts.onDue - Gets the entries that can be taken over now. It has
 *   to check them as if they came now: the access of their writer may have been revoked.
 * @param {(from: string, key: string, reg: object, kept: boolean) => void} opts.onEarly - Called for each one that has to wait.
 *   `kept` is false if it can never be taken over, or if too much of its writer waits.
 */
export function createEarlyEntries({ onDue, onEarly }) {
  const early = createKept()
  let timer = null
  let timerAt = 0
  let closed = false

  /** @param {number} ms - When the next one is due. */
  function checkIn(ms) {
    ms = Math.min(ms, CHECK_MS) + 1
    if (closed || (timer && timerAt <= performance.now() + ms)) return
    clearTimeout(timer)
    timerAt = performance.now() + ms
    timer = setTimeout(() => {
      timer = null
      for (const [from, kept] of early.kept) {
        const due = [...kept.entries].filter(([, { reg }]) => msUntilUsable(reg.timestamp) === 0).map(([key]) => [key, early.take(from, key)])
        if (due.length > 0) onDue(from, Object.fromEntries(due))
      }
      let next = Infinity
      for (const { entries } of early.kept.values()) for (const { reg } of entries.values()) next = Math.min(next, msUntilUsable(reg.timestamp))
      if (early.kept.size > 0) checkIn(next)
    }, ms)
    timer.unref?.()
  }

  return {
    /**
     * Look at an entry that has just come from its writer, and keep it if its time is too far ahead.
     * @returns {boolean} `true`: do not take it over now.
     */
    hold(from, key, reg) {
      const before = early.take(from, key) // this one is the later word of its writer
      const usable = Number.isSafeInteger(reg.timestamp)
      if (usable && msUntilUsable(reg.timestamp) === 0) return false
      const fits = usable && early.put(from, key, reg)
      if (before?.timestamp !== reg.timestamp) onEarly(from, key, reg, fits) // not again for one that waits already
      if (fits) checkIn(msUntilUsable(reg.timestamp))
      return true
    },
    /** @param {(from: string) => boolean} mayWrite - What waits of the other writers is dropped: it would be refused later. */
    keepOnly(mayWrite) {
      for (const from of [...early.kept.keys()]) if (!mayWrite(from)) early.kept.delete(from)
    },
    close() {
      closed = true
      clearTimeout(timer)
    },
  }
}

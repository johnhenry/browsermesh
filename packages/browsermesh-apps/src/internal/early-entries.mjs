/**
 * Entries of peers whose time is too far ahead to take them over yet (see
 * `entry-clock.mjs`). They wait here, in memory, until they can be: refused,
 * their writer would have to send them again and again.
 */

import { msUntilUsable } from './entry-clock.mjs'

/** Entries of one writer that wait, in bytes of JSON. */
const MAX_EARLY_BYTES = 1024 * 1024

/** How often they are looked at again at least: the own clock may have been set. */
const CHECK_MS = 60_000

const encoder = new TextEncoder()
const jsonBytes = (value) => encoder.encode(JSON.stringify(value) ?? '').length

/**
 * @param {object} opts
 * @param {(from: string, entries: Record<string, object>) => void} opts.onDue - Gets the entries that can be taken over now. It has
 *   to check them as if they came now: the access of their writer may have been revoked.
 * @param {(from: string, key: string, reg: object, kept: boolean) => void} opts.onEarly - Called for each one that has to wait.
 *   `kept` is false if it can never be taken over, or if too much of its writer waits.
 */
export function createEarlyEntries({ onDue, onEarly }) {
  /** @type {Map<string, {entries: Map<string, {reg: object, bytes: number}>, bytes: number}>} */
  const early = new Map()
  let timer = null
  let closed = false

  function take(from, key) {
    const kept = early.get(from)
    const one = kept?.entries.get(key)
    if (!one) return
    kept.entries.delete(key)
    kept.bytes -= one.bytes
    if (kept.entries.size === 0) early.delete(from)
    return one.reg
  }

  function checkLater() {
    if (closed || timer || early.size === 0) return
    const waits = [...early.values()].flatMap(({ entries }) => [...entries.values()].map(({ reg }) => msUntilUsable(reg.timestamp)))
    timer = setTimeout(() => {
      timer = null
      for (const [from, kept] of early) {
        const due = [...kept.entries].filter(([, { reg }]) => msUntilUsable(reg.timestamp) === 0).map(([key]) => [key, take(from, key)])
        if (due.length > 0) onDue(from, Object.fromEntries(due))
      }
      checkLater()
    }, waits.reduce((a, b) => Math.min(a, b), CHECK_MS) + 1)
    timer.unref?.()
  }

  return {
    /**
     * Look at an entry that has just come from its writer, and keep it if its time is too far ahead.
     * @returns {boolean} `true`: do not take it over now.
     */
    hold(from, key, reg) {
      const before = take(from, key) // this one is the later word of its writer
      const usable = Number.isSafeInteger(reg.timestamp)
      if (usable && msUntilUsable(reg.timestamp) === 0) return false
      const kept = early.get(from) ?? { entries: new Map(), bytes: 0 }
      const bytes = jsonBytes(key) + jsonBytes(reg)
      const fits = usable && kept.bytes + bytes <= MAX_EARLY_BYTES
      if (fits) {
        kept.entries.set(key, { reg, bytes })
        kept.bytes += bytes
        early.set(from, kept)
      }
      if (before?.timestamp !== reg.timestamp) onEarly(from, key, reg, fits) // not again for one that waits already
      checkLater()
      return true
    },
    close() {
      closed = true
      clearTimeout(timer)
    },
  }
}

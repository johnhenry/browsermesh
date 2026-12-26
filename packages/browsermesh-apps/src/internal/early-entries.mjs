/**
 * Entries of other peers that are not taken over now, but may be later. They
 * are kept in memory, a limited amount for each writer:
 *
 *   - `createEarlyEntries()`: the time is too far ahead (see `entry-clock.mjs`).
 *     Refused, their writer would have to send them again and again.
 *   - `createBeatenEntries()`: the entry held is newer, and by another writer.
 *     If that one's access is taken away, it may no longer be (see
 *     `createEntryOrder()`), and nobody would send the other one again.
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
    get: (from, key) => kept.get(from)?.entries.get(key)?.reg,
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

/** Entries that lost against the one held. */
export function createBeatenEntries() {
  let all = createKept()
  return {
    /** @returns {boolean} `false`: there is no room for it. */
    keep(from, key, reg) {
      return all.get(from, key)?.timestamp === reg.timestamp || all.put(from, key, reg)
    },
    forget: (from, key) => { all.take(from, key) },
    /** @returns {Array<[string, Record<string, object>]>} All of them, by writer. They are not kept any more. */
    takeAll() {
      const { kept } = all
      all = createKept()
      return [...kept].map(([from, { entries }]) => [from, Object.fromEntries([...entries].map(([key, { reg }]) => [key, reg]))])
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
  let closed = false

  function checkLater() {
    if (closed || timer || early.kept.size === 0) return
    const waits = [...early.kept.values()].flatMap(({ entries }) => [...entries.values()].map(({ reg }) => msUntilUsable(reg.timestamp)))
    timer = setTimeout(() => {
      timer = null
      for (const [from, kept] of early.kept) {
        const due = [...kept.entries].filter(([, { reg }]) => msUntilUsable(reg.timestamp) === 0).map(([key]) => [key, early.take(from, key)])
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
      const before = early.take(from, key) // this one is the later word of its writer
      const usable = Number.isSafeInteger(reg.timestamp)
      if (usable && msUntilUsable(reg.timestamp) === 0) return false
      const fits = usable && early.put(from, key, reg)
      if (before?.timestamp !== reg.timestamp) onEarly(from, key, reg, fits) // not again for one that waits already
      checkLater()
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

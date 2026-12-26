/**
 * How the admins of a resource keep each other's grant logs the same
 * (`grant-log.mjs`), without sending what the other one has.
 *
 * An admin tells another one the digest of its log when they connect and after
 * a `grant()`: `{have: {digest, store}}`, which is answered with `{have: {ack: true}}`.
 * If the digests differ, the receiver fetches what it lacks: it sends a table
 * of digests, one for each part of its log (`{want: {id, store, have}}`), gets the
 * records of the parts that differ in ordinary pages, and then
 * `{gave: {id, ok}}`. It fetches from one admin at a time, so what it got
 * from the first it does not ask the others for. Much comes in several
 * transfers, each complete in itself: what has arrived is kept.
 *
 * `store`: which one is meant, as a node can have several open with this resource.
 *
 * Releases up to 0.32.2 ignore these messages. An admin that does not answer
 * is sent the grants in pages, unasked: after a random wait, as the others do
 * the same, and only those that are new since it has confirmed the last ones.
 *
 * Nobody is tried for ever: after `MAX_TRIES` it is quiet until something
 * changes (a grant, a connection, or a message from that admin).
 */

/** How long to wait for a sign of the other one before it is taken for an earlier release, or before the next try. */
const ACK_MS = 2_000
/** How long a transfer that was asked for may stand still: longer than the other one waits for the answer to a page. */
const IDLE_MS = 15_000
/** The wait after a try that failed: up to this, then up to twice as long, and so on. */
const RETRY_MS = 1_000
export const MAX_TRIES = 6
/** Grants that follow each other are told together. */
const NEWS_MS = 50
/** Before a whole log is sent unasked: up to this for each admin, together at most `MAX_SPREAD_MS`. */
const SPREAD_MS = 300
const MAX_SPREAD_MS = 30_000

/** How many stores of others are remembered, and how many of one node can wait for a transfer. */
const MAX_SOURCES = 1000
const MAX_WANTED = 8

const MIN_PARTS = 16
const MAX_PARTS = 1024

/** 64 bits, for comparing only: whoever could make two records with the same one is an admin, and may grant anyway. */
export function hashOf(text) {
  let a = 0xdeadbeef
  let b = 0x41c6ce57
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    a = Math.imul(a ^ code, 2654435761)
    b = Math.imul(b ^ code, 1597334677)
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909)
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909)
  return [a >>> 0, b >>> 0]
}

/** @param {number} records @returns {number} How many parts the table for a log of this size has. */
export function partsFor(records) {
  let parts = MIN_PARTS
  while (parts < MAX_PARTS && parts * 4 < records) parts *= 2
  return parts
}

/** @param {Array<[number, number]>} hashes @param {number} parts @returns {Uint32Array} Two numbers for each part. */
export function tableOf(hashes, parts) {
  const table = new Uint32Array(parts * 2)
  for (const [a, b] of hashes) {
    const at = (a & (parts - 1)) * 2
    table[at] ^= a
    table[at + 1] ^= b
  }
  return table
}

/** @param {Uint32Array} table @returns {string} */
export const encodeTable = (table) => Array.from(table, (n) => n.toString(16).padStart(8, '0')).join('')

/** @param {*} text @returns {Uint32Array|null} */
export function decodeTable(text) {
  if (typeof text !== 'string' || text.length % 16 !== 0 || !/^[0-9a-f]*$/.test(text)) return null
  const parts = text.length / 16
  if (parts < MIN_PARTS || parts > MAX_PARTS || (parts & (parts - 1)) !== 0) return null
  return Uint32Array.from({ length: parts * 2 }, (_, i) => Number.parseInt(text.slice(i * 8, i * 8 + 8), 16))
}

/**
 * @param {object} opts
 * @param {import('../grant-log.mjs').GrantLog} opts.grantLog
 * @param {() => Set<string>} opts.adminNodes - The nodes of the other admins, none if this one is no admin.
 * @param {(to: string, message: object) => Promise<void>} opts.send - Rejects if `to` is not connected.
 * @param {(to: string, elements: string[], may: () => boolean) => Promise<{store: string}|false>} opts.sendElements - In pages, while
 *   `may()`. `store`: the open store that confirmed them. `false`: it does not answer pages. Rejects with
 *   `code: 'GRANT_LOG_NOT_CONFIRMED'` if they were not taken, with another error if it is not connected.
 * @param {(to: string) => void} opts.onGivenUp
 * @param {string} opts.store - The id of this one.
 * @param {() => string} opts.newId
 * @param {() => number} opts.random - From 0 to 1.
 */
export function createAdminSync({ grantLog, adminNodes, send, sendElements, onGivenUp, store, newId, random }) {
  let closed = false

  /**
   * What the other nodes were told. `knows`: whether it knows these messages, `null` until known. `connected`: it did so since
   * the last round of tries began. `base`: what an earlier release has confirmed, as a `seq` of the log, with its open `store`;
   * `check`: it may be another one now. `wanted`: the transfers to be made.
   * @type {Map<string, {knows: boolean|null, acked: boolean, base: number, store: string|undefined, check: boolean, connected: boolean,
   *   running: boolean, again: boolean, wake: (() => void)|null, serving: boolean, wanted: Map<string, string>}>}
   */
  const others = new Map()

  function other(id) {
    let one = others.get(id)
    if (!one) {
      one = {
        knows: null, acked: false, base: 0, store: undefined, check: false, connected: false,
        running: false, again: false, wake: null, serving: false, wanted: new Map(),
      }
      others.set(id, one)
    }
    return one
  }

  const isAdmin = (id) => !closed && adminNodes().has(id)

  /** Wait, or until `one.wake()`. */
  function pause(one, ms) {
    return new Promise((resolve) => {
      const done = () => { clearTimeout(timer); one.wake = null; resolve() }
      const timer = setTimeout(done, ms)
      timer.unref?.()
      one.wake = done
    })
  }

  const backoff = (tries) => RETRY_MS * 2 ** tries * (0.5 + random() / 2)

  // -- Telling -----------------------------------------------------------

  /** Tell `id` what is here. `connected`: it may be another process than before. */
  function tell(id, { connected = false } = {}) {
    if (!isAdmin(id)) return
    const one = other(id)
    if (connected) {
      if (one.knows === false) one.knows = null
      if (one.store === undefined) one.base = 0 // it does not say whether its store is the same
      one.check = true
      one.connected = true
    }
    one.again = true
    if (one.running) {
      if (connected) one.wake?.() // a grant does not cut the wait after a failure short
      return
    }
    one.running = true
    run(id, one)
  }

  async function run(id, one) {
    while (one.again && isAdmin(id)) {
      await pause(one, NEWS_MS)
      one.again = false
      one.connected = false
      let tries = 0
      for (; tries < MAX_TRIES && isAdmin(id); tries += 1) {
        try {
          if (await tellOnce(id, one, tries)) break
        } catch (err) {
          if (err?.code !== 'GRANT_LOG_NOT_CONFIRMED') break // not connected: it is told when it connects
        }
        if (one.connected) break
        await pause(one, backoff(tries))
      }
      if (tries === MAX_TRIES && !closed) onGivenUp(id)
    }
    one.running = false
  }

  /** @returns {Promise<boolean>} Whether it has got it. */
  async function tellOnce(id, one, tries) {
    if (one.knows !== false) {
      one.acked = false
      await send(id, { have: { digest: grantLog.digest(), store } })
      if (!one.acked) await pause(one, ACK_MS * 2 ** Math.min(tries, 3))
      if (one.acked) return true
      // One that knew them may run an earlier release now.
      if ((one.knows && tries < 2) || one.connected || !isAdmin(id)) return false
      one.knows = false
    }
    if (one.base === 0) {
      await pause(one, random() * Math.min(adminNodes().size * SPREAD_MS, MAX_SPREAD_MS))
      if (one.knows || one.connected || !isAdmin(id)) return one.knows === true
    }
    const { base, check } = one
    const { seq } = grantLog
    const elements = grantLog.outgoing(base === 0 ? {} : { grantsSince: base })
    one.check = false
    if (base > 0 && !check && grantLog.grantsSeq <= base) return true
    const confirmed = await sendElements(id, elements, () => isAdmin(id))
    const isSame = base === 0 || confirmed?.store === one.store
    one.store = confirmed?.store
    one.base = isSame ? seq : 0 // another store was opened there, which has nothing of what was sent before
    return isSame
  }

  /** Any of the new messages came from it. */
  function heard(one) {
    one.knows = true
    one.acked = true
    one.wake?.()
  }

  // -- Fetching ----------------------------------------------------------

  /**
   * `theirs`: the digest that it told last. `fetched`: the last one of which everything was fetched.
   * @type {Map<string, {from: string, store: string, theirs: string|null, fetched: string|null, tries: number, timer: any}>}
   */
  const sources = new Map()
  /** Which of them to fetch from, in this order. */
  const queue = new Set()
  let fetching = false
  /** @type {{from: string, id: string, settle: (answer: object|null) => void, touch: () => void}|null} */
  let current = null

  /** A log that is empty does not know its admins yet. What comes is checked by the log. */
  const mayFetchFrom = (id) => !closed && (grantLog.seq === 0 || adminNodes().has(id))

  function handleHave(from, { digest, store: theirStore, ack }) {
    if (!mayFetchFrom(from)) return
    if (ack === true) return heard(other(from))
    if (typeof digest !== 'string' || digest.length > 64 || typeof theirStore !== 'string' || theirStore.length > 64) return
    heard(other(from))
    send(from, { have: { ack: true } }).catch(() => {})
    const key = `${from}/${theirStore}`
    const source = sources.get(key) ?? { from, store: theirStore, theirs: null, fetched: null, tries: 0, timer: null }
    sources.delete(key)
    sources.set(key, source)
    if (sources.size > MAX_SOURCES) {
      const [[oldest, { timer }]] = sources
      clearTimeout(timer)
      sources.delete(oldest)
    }
    source.theirs = digest
    source.tries = 0
    fetchLater(source)
  }

  const lacksNothing = ({ theirs, fetched }) => theirs === fetched || theirs === grantLog.digest()

  function fetchLater(source) {
    clearTimeout(source.timer)
    source.timer = null
    if (lacksNothing(source)) return
    queue.add(source)
    if (!fetching) fetchAll()
  }

  async function fetchAll() {
    fetching = true
    while (queue.size > 0 && !closed) {
      const [source] = queue
      queue.delete(source)
      if (!mayFetchFrom(source.from) || lacksNothing(source)) continue
      const { theirs } = source
      let hasAll
      try { hasAll = await fetchFrom(source) } catch { continue } // not connected
      if (closed) break
      if (hasAll) {
        source.fetched = theirs
        source.tries = 0
        if (grantLog.digest() !== theirs) tell(source.from) // there is something here that it lacks
      } else if (source.theirs !== theirs) {
        fetchLater(source)
      } else if ((source.tries += 1) < MAX_TRIES) {
        source.timer = setTimeout(fetchLater, backoff(source.tries), source)
        source.timer.unref?.()
      } else {
        onGivenUp(source.from)
      }
    }
    fetching = false
  }

  /** @returns {Promise<boolean>} Whether everything came. */
  async function fetchFrom({ from, store: theirStore }) {
    const id = newId()
    const answer = await new Promise((resolve, reject) => {
      let timer = null
      const settle = (value) => {
        clearTimeout(timer)
        if (current?.id === id) current = null
        resolve(value)
      }
      const touch = () => {
        clearTimeout(timer)
        timer = setTimeout(settle, IDLE_MS, null)
        timer.unref?.()
      }
      current = { from, id, settle, touch }
      touch()
      send(from, { want: { id, store: theirStore, have: encodeTable(grantLog.table()) } }).catch((err) => { reject(err); settle(null) })
    })
    return answer?.ok === true
  }

  function handleGave(from, answer) {
    if (current?.from === from && current.id === answer.id) current.settle(answer)
  }

  // -- Answering ---------------------------------------------------------

  async function handleWant(from, { id: newest, store: wantedStore, have: theirs }) {
    if (!isAdmin(from) || wantedStore !== store || typeof newest !== 'string' || newest.length > 64) return
    const one = other(from)
    heard(one)
    if (one.wanted.size < MAX_WANTED) one.wanted.set(newest, theirs)
    if (one.serving) return
    one.serving = true
    while (one.wanted.size > 0 && isAdmin(from)) {
      const [[id, have]] = one.wanted
      one.wanted.delete(id)
      const table = decodeTable(have)
      let answer = { id, ok: false }
      if (table) {
        try {
          let ok = true
          for (const elements of grantLog.lackedBy(table)) {
            ok = isAdmin(from) && await sendElements(from, elements, () => isAdmin(from)) !== false
            if (!ok) break
          }
          answer = { id, ok }
        } catch { /* it asks again */ }
      }
      if (isAdmin(from)) await send(from, { gave: answer }).catch(() => {})
    }
    one.wanted.clear()
    one.serving = false
  }

  return {
    tell,
    handleHave,
    handleWant,
    handleGave,
    /** A page came from `from`. */
    touch(from) {
      if (current?.from === from) current.touch()
    },
    close() {
      closed = true
      current?.settle(null)
      for (const { timer } of sources.values()) clearTimeout(timer)
      for (const one of others.values()) one.wake?.()
    },
  }
}

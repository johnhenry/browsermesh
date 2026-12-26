/**
 * How the admins of a resource keep each other's grant logs the same
 * (`grant-log.mjs`), without sending what the other one has.
 *
 * An admin tells another one the digest of its log when they connect and after
 * a `grant()`: `{have: {digest, store}}`, which is answered with `{have: {ack: true}}`.
 * If the digests differ, the receiver fetches what it lacks: it sends a table
 * of digests, one for each part of its log (`{want: {id, store, have}}`), gets the
 * records of the parts that differ in ordinary pages, and then
 * `{gave: {id, ok}}`. Much comes in several transfers, each complete in
 * itself: what has arrived is kept.
 *
 * It fetches from one admin first, so what it got from that one it does not
 * ask the others for. When nothing new comes for a moment, or it takes long,
 * the next one is asked side by side. Each node has one fetch at a time, and
 * the one that had its turn longest ago is next.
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
/** How long a fetch may go without a page that has something new, longer than the other one waits for the answer to a page; and in all. */
const IDLE_MS = 15_000
const MAX_FETCH_MS = 120_000
/** The others wait for a fetch while something new comes at least this often, and at most this long. */
const SLOW_MS = 1_000
const MAX_TURN_MS = 5_000
/** A node from which nothing new came this often in a row has to wait: for `RETRY_MS`, then twice as long, and so on. */
const MAX_FRUITLESS = 3
const MAX_PAUSE_MS = 60_000
/** The wait after a try that failed: up to this, then up to twice as long, and so on. */
const RETRY_MS = 1_000
export const MAX_TRIES = 6
/** Grants that follow each other are told together. */
const NEWS_MS = 50
/** Before a whole log is sent unasked: up to this for each admin, together at most `MAX_SPREAD_MS`. */
const SPREAD_MS = 300
const MAX_SPREAD_MS = 30_000

/** Stores of one node that are remembered, and requests of one node that wait for an answer. */
const MAX_STORES = 4
const MAX_WANTED = 8
/** One node is sent twice the log and this many bytes in this time, and then as much as the time that passes allows. */
const SPARE_BYTES = 256 * 1024
const BUDGET_MS = 20_000
/** A request over the budget waits this long at most, else it is refused, and asked again later. */
const MAX_BUDGET_WAIT_MS = 2_000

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
 * @param {() => Set<string>} opts.sources - The nodes to fetch from while the log is empty and does not show its admins.
 * @param {(to: string, message: object) => Promise<void>} opts.send - Rejects if `to` is not connected.
 * @param {(to: string, elements: string[], may: () => boolean) => Promise<{store: string}|false>} opts.sendElements - In pages, while
 *   `may()`. `store`: the open store that confirmed them. `false`: it does not answer pages. Rejects with
 *   `code: 'GRANT_LOG_NOT_CONFIRMED'` if they were not taken, with another error if it is not connected.
 * @param {(to: string) => void} opts.onGivenUp
 * @param {string} opts.store - The id of this one.
 * @param {() => string} opts.newId
 * @param {() => number} opts.random - From 0 to 1.
 */
export function createAdminSync({ grantLog, adminNodes, sources, send, sendElements, onGivenUp, store, newId, random }) {
  let closed = false

  /**
   * What the other nodes were told. `knows`: whether it knows these messages, `null` until known. `connected`: it did so since
   * the last round of tries began. `base`: what an earlier release has confirmed, as a `seq` of the log, with its open `store`;
   * `check`: it may be another one now. `wanted`: the transfers to be made. `sent`: the bytes that count against its budget, at `sentAt`.
   * @type {Map<string, {knows: boolean|null, acked: boolean, base: number, store: string|undefined, check: boolean, connected: boolean,
   *   running: boolean, again: boolean, wake: (() => void)|null, serving: boolean, wanted: Map<string, string>, sent: number, sentAt: number}>}
   */
  const others = new Map()

  function other(id) {
    let one = others.get(id)
    if (!one) {
      one = {
        knows: null, acked: false, base: 0, store: undefined, check: false, connected: false,
        running: false, again: false, wake: null, serving: false, wanted: new Map(), sent: 0, sentAt: 0,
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

  /**
   * Whether `one` may be sent these elements now; if so, they are counted.
   * @returns {number} How many ms are missing, 0 if it may.
   */
  function missingBudget(one, elements) {
    const budget = 2 * grantLog.bytes + SPARE_BYTES
    const now = performance.now()
    one.sent = Math.max(0, one.sent - (now - one.sentAt) * budget / BUDGET_MS)
    one.sentAt = now
    const bytes = elements.reduce((sum, element) => sum + element.length, 0)
    const over = one.sent + bytes - budget
    if (over > 0) return over * BUDGET_MS / budget
    one.sent += bytes
    return 0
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
    if (missingBudget(one, elements) > 0) {
      one.check = check
      return false
    }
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
   * The nodes to fetch from. `turn`: when it had its last one. `notBefore`: it has to wait until then. `fetch`: the one that is under way.
   * In `stores`, `theirs` is the digest that the store told last, `fetched` the last one of which everything was fetched.
   * @typedef {{id: string, theirs: string|null, fetched: string|null, tries: number, notBefore: number}} Store
   * @type {Map<string, {node: string, stores: Map<string, Store>, turn: number, fruitless: number, notBefore: number,
   *   fetch: {id: string, settle: (ok: boolean) => void, touch: () => void}|null}>}
   */
  const nodes = new Map()
  let turns = 0
  /** The fetches that the others wait for. */
  const first = new Set()
  let nextTimer = null

  /** A log that is empty does not know its admins yet. What comes is checked by the log. */
  const mayFetchFrom = (id) => !closed && (grantLog.seq === 0 ? sources() : adminNodes()).has(id)

  function handleHave(from, { digest, store: theirStore, ack }) {
    if (!mayFetchFrom(from)) return
    if (ack === true) return heard(other(from))
    if (typeof digest !== 'string' || digest.length > 64 || typeof theirStore !== 'string' || theirStore.length > 64) return
    heard(other(from))
    send(from, { have: { ack: true } }).catch(() => {})
    let node = nodes.get(from)
    if (!node) nodes.set(from, node = { node: from, stores: new Map(), turn: 0, fruitless: 0, notBefore: 0, fetch: null })
    const known = node.stores.get(theirStore) ?? { id: theirStore, theirs: null, fetched: null, tries: 0, notBefore: 0 }
    node.stores.delete(theirStore)
    node.stores.set(theirStore, Object.assign(known, { theirs: digest, tries: 0, notBefore: 0 }))
    if (node.stores.size > MAX_STORES) node.stores.delete(node.stores.keys().next().value)
    fetchNext()
  }

  const isDone = ({ theirs, fetched }) => theirs === null || theirs === fetched

  /** What is the same as here now is done, also when something is added here later. */
  function settleSame() {
    const digest = grantLog.digest()
    for (const { stores } of nodes.values()) for (const store of stores.values()) if (store.theirs === digest) store.fetched = digest
  }

  /** Start what may start now, and come back for what has to wait. With an empty log two at once, as nothing shows yet who is an admin still. */
  function fetchNext() {
    clearTimeout(nextTimer)
    nextTimer = null
    settleSame()
    while (!closed && first.size < (grantLog.seq === 0 ? 2 : 1)) {
      const now = performance.now()
      let next = null
      let wait = Infinity
      for (const node of nodes.values()) {
        if (node.fetch || !mayFetchFrom(node.node)) continue
        for (const store of node.stores.values()) {
          if (isDone(store)) continue
          const from = Math.max(node.notBefore, store.notBefore)
          if (from > now) wait = Math.min(wait, from - now)
          else if (!next || node.turn < next.node.turn) next = { node, store }
        }
      }
      if (!next) {
        if (wait < Infinity) {
          nextTimer = setTimeout(fetchNext, wait)
          nextTimer.unref?.()
        }
        return
      }
      fetchFrom(next.node, next.store)
    }
  }

  async function fetchFrom(node, store) {
    node.turn = ++turns
    // Behind the other stores of this node.
    node.stores.delete(store.id)
    node.stores.set(store.id, store)
    const { theirs } = store
    const before = grantLog.digest()
    let ok = null
    try { ok = await fetchOnce(node, store) } catch { /* not connected: it tells again when it connects */ }
    if (closed) return
    if (ok === null) {
      store.theirs = null
    } else {
      node.fruitless = grantLog.digest() === before ? node.fruitless + 1 : 0
      const pause = node.fruitless < MAX_FRUITLESS ? 0 : Math.min(RETRY_MS * 2 ** (node.fruitless - MAX_FRUITLESS), MAX_PAUSE_MS)
      node.notBefore = performance.now() + pause
      if (ok) {
        store.fetched = theirs
        store.tries = 0
        if (grantLog.digest() !== theirs) tell(node.node) // there is something here that it lacks
      } else if (store.theirs === theirs) {
        store.tries += 1
        store.notBefore = performance.now() + backoff(store.tries)
        if (store.tries >= MAX_TRIES) {
          store.theirs = null
          onGivenUp(node.node)
        }
      }
    }
    fetchNext()
  }

  /** @returns {Promise<boolean>} Whether everything came. */
  function fetchOnce(node, store) {
    const id = newId()
    return new Promise((resolve, reject) => {
      const giveWay = () => { if (first.delete(id)) fetchNext() }
      const timers = { idle: null, slow: null, turn: setTimeout(giveWay, MAX_TURN_MS), all: setTimeout(() => settle(false), MAX_FETCH_MS) }
      const settle = (ok) => {
        for (const timer of Object.values(timers)) clearTimeout(timer)
        first.delete(id)
        if (node.fetch?.id === id) node.fetch = null
        resolve(ok)
      }
      const touch = () => {
        clearTimeout(timers.idle)
        clearTimeout(timers.slow)
        timers.idle = setTimeout(settle, IDLE_MS, false)
        timers.slow = setTimeout(giveWay, SLOW_MS)
        for (const timer of Object.values(timers)) timer.unref?.()
      }
      first.add(id)
      node.fetch = { id, settle, touch }
      touch()
      send(node.node, { want: { id, store: store.id, have: encodeTable(grantLog.table()) } }).catch((err) => { reject(err); settle(false) })
    })
  }

  function handleGave(from, { id, ok }) {
    const fetch = nodes.get(from)?.fetch
    if (fetch && fetch.id === id) fetch.settle(ok === true)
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
      const ok = table !== null && await serve(from, one, table).catch(() => false) // it asks again
      if (isAdmin(from)) await send(from, { gave: { id, ok } }).catch(() => {})
    }
    one.wanted.clear()
    one.serving = false
  }

  /** @returns {Promise<boolean>} Whether it has got everything. */
  async function serve(to, one, table) {
    for (const elements of grantLog.lackedBy(table)) {
      const missing = missingBudget(one, elements)
      if (missing > MAX_BUDGET_WAIT_MS) return false
      if (missing > 0) {
        await new Promise((resolve) => { setTimeout(resolve, missing + 1).unref?.() })
        if (missingBudget(one, elements) > 0) return false
      }
      if (!isAdmin(to) || await sendElements(to, elements, () => isAdmin(to)) === false) return false
    }
    return true
  }

  return {
    tell,
    handleHave,
    handleWant,
    handleGave,
    /** A page with something new came from `from`. */
    touch(from) {
      nodes.get(from)?.fetch?.touch()
    },
    close() {
      closed = true
      clearTimeout(nextTimer)
      for (const { fetch } of nodes.values()) fetch?.settle(false)
      for (const one of others.values()) one.wake?.()
    },
  }
}

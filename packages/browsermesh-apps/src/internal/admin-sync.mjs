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
 * ask the others for. While hardly anything new comes from that one, the next
 * is asked side by side, for the same from the other end; `MAX_FETCHES` in all.
 * When a log that was just opened does not show its admins soon, a second one
 * is asked in any case: the first may be no admin any more. Of two that each
 * lack something, the one with fewer records fetches first.
 * Each node has one fetch at a time, and the one that had its turn longest ago
 * is next. The time that this node needs to check a page is not the other one's:
 * it does not make a fetch slow. When what is fetched has come from another node, the rest is not
 * wanted any more: `{want: {id, stop: true}}`.
 *
 * A log that was just opened does not show who is an admin. It fetches from the
 * founder and from those that sent it the log before (`sources`). Only when
 * nothing comes from them, it tries the others that tell it a digest.
 *
 * `store`: which one is meant, as a node can have several open with this resource.
 *
 * Releases before 0.39.0 do not keep what a record says that it knew (`grant-log.mjs`), so their digest never is that of a log that does. `digest` and
 * the table are of the records without it, as they expect; a newer release also says `knows`: the digest with it, and in `want` that the table is with it.
 *
 * Releases without this file ignore these messages. An admin that does not answer
 * is sent the grants in pages, unasked: after a random wait, as the others do
 * the same, and only those that are new since it has confirmed the last ones.
 *
 * One that is fetching may not know yet that the sender is an admin, as it was
 * made one a moment ago. It answers `{have: {ack: true, busy: true}}`, and is
 * told again later.
 *
 * Nobody is tried for ever: after `MAX_TRIES` it is quiet until something
 * changes (a grant, a connection, or a message from that admin).
 */

/** How long to wait for a sign of the other one before it is taken for an earlier release, or before the next try. */
const ACK_MS = 2_000
/** How long a fetch may go without a page that has something new, longer than the other one waits for the answer to a page; and in all. */
const IDLE_MS = 15_000
const MAX_FETCH_MS = 120_000
/** Fetches at the same time, and how many more from nodes of which it is not known that they are admins. */
const MAX_FETCHES = 3
const MAX_UNKNOWN_FETCHES = 8
/**
 * The next node waits for a fetch while it brings something new: the first page in this time, the others in this time, and this
 * many bytes in each `TURN_MS`. But no longer than `MAX_TURN_MS`.
 */
const FIRST_MS = 1_000
const SLOW_MS = 2_500
const TURN_MS = 5_000
/** The next node waits this long for the first one while the log does not show its admins. */
const NEW_MS = 1_500
const MIN_TURN_BYTES = 64 * 1024
const MAX_TURN_MS = 30_000
/** After this many pages in a row without anything new, the time to check them counts too. */
const MAX_EMPTY_PAGES = 2
/** One that has fewer records fetches first, and then says so if it has something that others lack. If it does not, it is asked after this time. */
const FEWER_MS = 30_000
/** A log that was just opened tries nodes that are not known when nothing has come for this long. As many are remembered. */
const UNKNOWN_MS = 2_000
const MAX_UNKNOWN = 32
/** A node from which nothing new came this often in a row has to wait: for `RETRY_MS`, then twice as long, and so on. */
const MAX_FRUITLESS = 3
const MAX_PAUSE_MS = 60_000
/** The wait after a try that failed: up to this, then up to twice as long, and so on. */
const RETRY_MS = 1_000
export const MAX_TRIES = 6
/** An answer may still come this long after the last page. */
const SILENCE_MS = 10_000
/** More than `send()` takes at most. */
const SEND_WAIT_MS = 60_000
/** Grants that follow each other are told together. */
const NEWS_MS = 50
/** While this one fetches, the others are not told of a log that is not complete: they would ask for it. A grant made here waits this long only. */
const MAX_GRANT_WAIT_MS = 2_000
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
/** The wait before a request is refused. */
const REFUSE_MS = 500

const MIN_PARTS = 16
const MAX_PARTS = 1024

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref?.() })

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
 * @param {() => Set<string>} opts.sources - The nodes to fetch from first while the log does not show its admins.
 * @param {(to: string, message: object) => Promise<void>} opts.send - Rejects if `to` is not connected, and with
 *   `code: 'GRANT_LOG_NOT_CONFIRMED'` if the message does not go out in time.
 * @param {(to: string, elements: string[], may: () => boolean, stopped?: Promise<void>) => Promise<{store: string}|false>} opts.sendElements - In pages, while
 *   `may()`. `stopped`: it has asked for them, so it answers pages, until this resolves. `store`: the open store that confirmed them. `false`: it does not answer pages. Rejects with
 *   `code: 'GRANT_LOG_NOT_CONFIRMED'` if they were not taken, with another error if it is not connected.
 * @param {(to: string) => boolean} opts.answersPages - Whether it has ever answered a page.
 * @param {(to: string, info: {neverAnswered: boolean}) => void} opts.onGivenUp - `neverAnswered`: nothing has ever come back from it.
 * @param {string} opts.store - The id of this one.
 * @param {() => string} opts.newId
 * @param {() => number} opts.random - From 0 to 1.
 */
export function createAdminSync({ grantLog, adminNodes, sources, send, sendElements, answersPages, onGivenUp, store, newId, random }) {
  let closed = false

  /**
   * What the other nodes were told. `knows`: whether it knows these messages, `null` until known. `told`: the digest it was told last, and has heard. `answered`: any of the new messages has come from it. `silence`: the timer that reports that nothing has, once for each connection. `connected`: it did so since
   * the last round of tries began. `base`: what an earlier release has confirmed, as a `seq` of the log, with its open `store`;
   * `check`: it may be another one now. `wanted`: the transfers to be made, `stopped`: the one among them that is not wanted any more. `tellBy`: when it is told at the latest. `sent`: the bytes that count against its budget, at `sentAt`.
   * @type {Map<string, {knows: boolean|null, acked: boolean, base: number, store: string|undefined, check: boolean, connected: boolean,
   *   running: boolean, again: boolean, busy: boolean, told: string|null, answered: boolean, silence: any, wake: (() => void)|null, serving: boolean, wanted: Map<string, object>, stopped: string|null, stop: ((id: string) => void)|null, tellBy: number, sent: number, sentAt: number}>}
   */
  const others = new Map()

  function other(id) {
    let one = others.get(id)
    if (!one) {
      one = {
        knows: null, acked: false, base: 0, store: undefined, check: false, connected: false,
        running: false, again: false, busy: false, told: null, answered: false, silence: null, wake: null, serving: false, wanted: new Map(), stopped: null, stop: null, tellBy: Infinity, sent: 0, sentAt: 0,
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

  /** Tell `id` what is here. `connected`: it may be another process than before. `granted`: a grant was made here. */
  function tell(id, { connected = false, granted = false } = {}) {
    if (!isAdmin(id)) return
    const one = other(id)
    if (granted) one.tellBy = Math.min(one.tellBy, performance.now() + MAX_GRANT_WAIT_MS)
    if (connected) {
      if (one.knows === false) one.knows = null
      if (one.store === undefined) one.base = 0 // it does not say whether its store is the same
      one.check = true
      one.told = null
      clearTimeout(one.silence)
      one.silence = null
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

  const givenUp = (id, one) => onGivenUp(id, { neverAnswered: !one.answered && !answersPages(id) })

  /** It was sent everything and says nothing: an earlier release, or one that has no store open. */
  function watchSilence(id, one) {
    if (one.answered || one.silence !== null) return
    one.silence = setTimeout(() => {
      if (isAdmin(id) && !one.answered && !answersPages(id)) givenUp(id, one)
    }, SILENCE_MS)
    one.silence.unref?.()
  }

  async function run(id, one) {
    while (one.again && isAdmin(id)) {
      await pause(one, NEWS_MS)
      while (isAdmin(id) && isFetching() && performance.now() < one.tellBy) await pause(one, NEWS_MS * 4)
      one.tellBy = Infinity
      one.again = false
      one.connected = false
      let tries = 0
      const start = performance.now()
      for (; tries < MAX_TRIES && isAdmin(id); tries += 1) {
        one.busy = false
        try {
          if (await tellOnce(id, one, tries)) break
        } catch (err) {
          if (err?.code !== 'GRANT_LOG_NOT_CONFIRMED') break // not connected: it is told when it connects
        }
        if (one.connected) break
        if (one.busy && performance.now() - start < MAX_FETCH_MS) tries = Math.min(tries, 1)
        await pause(one, backoff(tries))
      }
      if (tries === MAX_TRIES && !closed) givenUp(id, one)
    }
    one.running = false
  }

  /** @returns {Promise<boolean>} Whether it has got it. */
  async function tellOnce(id, one, tries) {
    const isTold = async (ms) => {
      one.acked = false
      one.busy = false
      const digest = grantLog.digest()
      const woken = pause(one, SEND_WAIT_MS) // by an answer, or a new connection: the last one may never take the message
      try {
        await Promise.race([send(id, { have: { digest: grantLog.oldDigest(), knows: digest, store } }), woken])
      } finally {
        one.wake?.()
      }
      if (!one.acked && !one.connected) await pause(one, ms)
      if (one.acked && !one.busy) one.told = digest
      return one.acked
    }
    if (one.knows !== false) {
      if (await isTold(ACK_MS * 2 ** Math.min(tries, 3))) return !one.busy
      // One that knew them may run an earlier release now.
      if ((one.knows && tries < 2) || one.connected || !isAdmin(id)) return false
      one.knows = false
    }
    if (one.base === 0) {
      await pause(one, random() * Math.min(adminNodes().size * SPREAD_MS, MAX_SPREAD_MS))
      if (one.knows || one.connected || !isAdmin(id)) return one.knows === true && !one.busy
      // The whole log is a lot. By now it may know that this one is an admin, or be fetching.
      if (await isTold(ACK_MS)) return !one.busy
      if (one.connected || !isAdmin(id)) return false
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
    if (confirmed === false) watchSilence(id, one)
    const isSame = base === 0 || confirmed?.store === one.store
    one.store = confirmed?.store
    one.base = isSame ? seq : 0 // another store was opened there, which has nothing of what was sent before
    return isSame
  }

  /** Any of the new messages came from it. */
  function heard(one) {
    one.knows = true
    one.answered = true
    one.acked = true
    one.wake?.()
  }

  // -- Fetching ----------------------------------------------------------

  /**
   * The nodes to fetch from. `turn`: when it had its last one. `hasChecked`: since the last fetch from it, records from it were checked that had not come before. `notBefore`: it has to wait until then. `fetch`: the one that is under way. `answered`: when its last `have` was.
   * In `stores`, `theirs` is the digest that the store told last, `old`: of an earlier release, `fetched` the last one of which everything was fetched.
   * @typedef {{id: string, theirs: string|null, old: boolean, fetched: string|null, tries: number, notBefore: number}} Store
   * `start`: of the fetch, `last`: when something new came, `bytes`: how much since `since`. `checking`: since when a page from there is
   * being checked, `null` if none is, `pages`: how many; `isFirst`: nothing new has come yet; `last` and `since` stand still meanwhile. `empty`: pages in a row that had nothing new, `hasNew`: whether the last one has.
   * @typedef {{id: string, store: Store, backwards: boolean, start: number, last: number, since: number, bytes: number, isSlow: boolean, checking: number|null, pages: number, isFirst: boolean, empty: number, hasNew: boolean,
   *   timer: any, settle: (ok: boolean, stop?: boolean) => void}} Fetch
   * @type {Map<string, {node: string, stores: Map<string, Store>, turn: number, hasChecked: boolean, fruitless: number, notBefore: number, fetch: Fetch|null, answered: number}>}
   */
  const nodes = new Map()
  let turns = 0
  let nextTimer = null
  /** Since when nothing has come for a log that was just opened, `null` before anybody told it a digest. */
  let quietSince = null

  /** The admin whose log comes in without a fetch, as after a grant to this one: since when, when its last page came, and whether the page that is being checked has something new. @type {{from: string, since: number, last: number, hasNew: boolean}|null} */
  let arriving = null
  /** Admins whose last page without a fetch had nothing new: no fetch waits for more of them. @type {Set<string>} */
  const barren = new Set()

  /** Nothing is in effect in the log yet: who is an admin is not known. What comes is checked by the log. */
  const isNew = () => grantLog.admins().length === 0
  /** There has never been one either. Only then nodes that are not known are fetched from. */
  const isEmpty = () => isNew() && !grantLog.hasHadAdmins()
  const isKnown = (id) => (isNew() ? sources() : adminNodes()).has(id)

  /** When something new came the last time, fetched or not. */
  let lastNew = -Infinity
  /** Those that are no admin as far as is known here, and when they were answered. @type {Map<string, number>} */
  const putOff = new Map()

  /** `from` is no admin as far as is known here. If this one is getting a log, that may change: then `from` tells again later, and need not send its log. */
  function answerBusy(from) {
    const now = performance.now()
    if (!isFetching() && now - lastNew >= SLOW_MS) return
    for (const [id, at] of putOff) if (now - at >= ACK_MS / 2) putOff.delete(id)
    if (putOff.has(from) || putOff.size >= MAX_UNKNOWN) return
    putOff.set(from, now)
    send(from, { have: { ack: true, busy: true } }).catch(() => {})
  }

  function handleHave(from, { digest: oldDigest, knows, store: theirStore, ack, busy }) {
    if (closed) return
    const known = isKnown(from)
    if (!known && !isEmpty()) return ack === true ? undefined : answerBusy(from)
    if (ack === true) {
      other(from).busy = busy === true
      return heard(other(from))
    }
    const digest = typeof knows === 'string' ? knows : oldDigest
    if (typeof digest !== 'string' || digest.length > 64 || typeof theirStore !== 'string' || theirStore.length > 64) return
    let node = nodes.get(from)
    if (!node) {
      if (!known && [...nodes.keys()].filter((id) => !isKnown(id)).length >= MAX_UNKNOWN) return
      nodes.set(from, node = { node: from, stores: new Map(), turn: 0, hasChecked: false, fruitless: 0, notBefore: 0, fetch: null, answered: -Infinity })
    }
    heard(other(from))
    // Also if it has to wait: else it would send its log unasked, and so would the others. A node that is not known asks no more often than this.
    const now = performance.now()
    if (known || now - node.answered >= ACK_MS / 2) {
      node.answered = now
      if (!known) putOff.set(from, now)
      send(from, { have: { ack: true } }).catch(() => {})
    }
    quietSince ??= now
    const held = node.stores.get(theirStore) ?? { id: theirStore, theirs: null, old: false, fetched: null, tries: 0, notBefore: 0 }
    const hasFewer = Number.parseInt(digest, 10) < Number.parseInt(grantLog.digest(), 10)
    node.stores.delete(theirStore)
    node.stores.set(theirStore, Object.assign(held, { theirs: digest, old: typeof knows !== 'string', tries: 0, notBefore: hasFewer ? now + FEWER_MS : 0 }))
    if (hasFewer && other(from).told !== grantLog.digest()) tell(from) // it fetches first, and may not know that there is more here
    if (node.stores.size > MAX_STORES) node.stores.delete(node.stores.keys().next().value)
    fetchNext()
  }

  const isFetching = () => [...nodes.values()].some(({ fetch }) => fetch !== null && !fetch.isSlow)

  const isDone = ({ theirs, fetched }) => theirs === null || theirs === fetched

  /** The digest that a store with the same log tells. */
  const digestFor = ({ old }) => (old ? grantLog.oldDigest() : grantLog.digest())

  /** What is the same as here now is done, also when something is added here later. */
  function settleSame() {
    for (const { stores, fetch } of nodes.values()) {
      for (const store of stores.values()) if (store.theirs === digestFor(store)) store.fetched = store.theirs
      if (fetch && fetch.store.theirs === digestFor(fetch.store)) fetch.settle(true, true)
    }
  }

  /** Start what may start now, and come back for what has to wait. */
  function fetchNext() {
    clearTimeout(nextTimer)
    nextTimer = null
    if (closed) return
    settleSame()
    // One that is no admin, as is known now.
    if (!isNew()) for (const { node, fetch } of nodes.values()) if (!isKnown(node)) fetch?.settle(false, true)
    const now = performance.now()
    let wait = Infinity
    /** @returns {boolean} Whether there may be another one. */
    const start = (known) => {
      const running = [...nodes.values()].filter(({ node, fetch }) => fetch && isKnown(node) === known).map(({ fetch }) => fetch).sort((a, b) => a.start - b.start)
      if (running.length >= (known ? MAX_FETCHES : MAX_UNKNOWN_FETCHES)) return false
      if (arriving && running.length === 0) {
        const left = Math.min(arriving.last + SLOW_MS, arriving.since + MAX_TURN_MS) - now
        if (left > 0) {
          wait = Math.min(wait, left)
          return false
        }
      }
      const [first, second] = running.filter(({ isSlow }) => !isSlow)
      if (first) {
        // One is enough as soon as the log shows its admins: the other would send the same.
        if (!isNew()) second?.settle(false, true)
        const left = first.start + NEW_MS - now
        if (!isNew() || second) return false
        if (left > 0) {
          wait = Math.min(wait, left)
          return false
        }
      }
      let next = null
      for (const node of nodes.values()) {
        if (node.fetch || isKnown(node.node) !== known) continue
        for (const store of node.stores.values()) {
          if (isDone(store)) continue
          const from = Math.max(node.notBefore, store.notBefore)
          if (from > now) wait = Math.min(wait, from - now)
          else if (!next || node.turn < next.node.turn) next = { node, store }
        }
      }
      if (!next) return false
      fetchFrom(next.node, next.store, running.some(({ backwards }) => !backwards))
      return true
    }
    while (start(true));
    // What a known one sent is being checked: whether that is anything is known soon.
    const isChecking = () => [...nodes.values()].some(({ node, fetch }) => fetch && isPaused(fetch) && isKnown(node))
    if (isEmpty() && quietSince !== null && !isChecking()) {
      const left = quietSince + UNKNOWN_MS - now
      if (left > 0) wait = Math.min(wait, left)
      else while (start(false));
    }
    if (wait < Infinity) {
      nextTimer = setTimeout(fetchNext, wait + 1)
      nextTimer.unref?.()
    }
  }

  async function fetchFrom(node, store, backwards) {
    node.turn = ++turns
    // Behind the other stores of this node.
    node.stores.delete(store.id)
    node.stores.set(store.id, store)
    const { theirs } = store
    const before = grantLog.digest()
    let ok = null
    try { ok = await fetchOnce(node, store, backwards) } catch { /* not connected: it tells again when it connects */ }
    if (closed) return
    if (ok === null) {
      store.theirs = null
    } else {
      // What was checked is not checked again: a node that is too slow for a whole page gets on with each try.
      const isFruitless = grantLog.digest() === before && !node.hasChecked
      node.hasChecked = false
      node.fruitless = isFruitless ? node.fruitless + 1 : 0
      const pause = node.fruitless < MAX_FRUITLESS ? 0 : Math.min(RETRY_MS * 2 ** (node.fruitless - MAX_FRUITLESS), MAX_PAUSE_MS)
      node.notBefore = performance.now() + pause
      if (ok) {
        store.fetched = theirs
        store.tries = 0
        if (digestFor(store) !== theirs) { // there is something here that it lacks, and the others that have the same
          for (const other of nodes.values()) if (other === node || [...other.stores.values()].some((one) => one.theirs === theirs)) tell(other.node)
        }
      } else if (store.theirs === theirs) {
        store.tries = isFruitless ? store.tries + 1 : 1
        store.notBefore = performance.now() + backoff(store.tries)
        if (store.tries >= MAX_TRIES) {
          store.theirs = null
          if (isAdmin(node.node)) givenUp(node.node, other(node.node))
        }
      }
    }
    fetchNext()
  }

  /** @returns {Promise<boolean>} Whether everything came. */
  function fetchOnce(node, store, backwards) {
    const id = newId()
    const start = performance.now()
    return new Promise((resolve, reject) => {
      const settle = (ok, stop = false) => {
        if (node.fetch !== fetch) return
        node.fetch = null
        clearTimeout(fetch.timer)
        if (stop) send(node.node, { want: { id, store: store.id, stop: true } }).catch(() => {})
        resolve(ok)
      }
      /** @type {Fetch} */
      const fetch = { id, store, backwards, start, last: start, since: start, bytes: 0, isSlow: false, checking: null, pages: 0, isFirst: true, empty: 0, hasNew: false, timer: null, settle }
      node.fetch = fetch
      watch(fetch)
      send(node.node, { want: { id, store: store.id, have: encodeTable(isKnown(node.node) ? grantLog.table({ old: store.old }) : tableOf([], MIN_PARTS)), ...(store.old ? {} : { knows: true }), ...(backwards ? { backwards } : {}) } }).catch((err) => { reject(err); settle(false) })
    })
  }

  /** Whether it waits for this node, which is checking what came. */
  const isPaused = ({ checking, empty }) => checking !== null && empty < MAX_EMPTY_PAGES

  /** Look whether something new comes, now and when that can change. */
  function watch(fetch) {
    clearTimeout(fetch.timer)
    const now = performance.now()
    const at = isPaused(fetch) ? fetch.checking : now
    if (at - fetch.last >= IDLE_MS || now - fetch.start >= MAX_FETCH_MS) return fetch.settle(false, true)
    const wasSlow = fetch.isSlow
    if (at - fetch.since >= TURN_MS) {
      fetch.isSlow = fetch.bytes < MIN_TURN_BYTES
      fetch.since = at
      fetch.bytes = 0
    }
    const slowAt = fetch.last + (fetch.isFirst ? FIRST_MS : SLOW_MS)
    if (at >= slowAt || now - fetch.start >= MAX_TURN_MS) fetch.isSlow = true
    const next = [fetch.start + MAX_TURN_MS, fetch.start + MAX_FETCH_MS, ...(at === now ? [slowAt, fetch.since + TURN_MS, fetch.last + IDLE_MS] : [])].filter((time) => time > now)
    fetch.timer = setTimeout(watch, Math.min(...next) - now + 1, fetch)
    fetch.timer.unref?.()
    if (fetch.isSlow && !wasSlow) queueMicrotask(fetchNext)
  }

  function handleGave(from, { id, ok }) {
    const fetch = nodes.get(from)?.fetch
    if (fetch && fetch.id === id) fetch.settle(ok === true)
  }

  // -- Answering ---------------------------------------------------------

  async function handleWant(from, { id: newest, store: wantedStore, have: theirs, knows, backwards, stop }) {
    if (!isAdmin(from) || wantedStore !== store || typeof newest !== 'string' || newest.length > 64) return
    const one = other(from)
    heard(one)
    if (stop === true) {
      if (!one.wanted.delete(newest)) one.stopped = newest
      one.stop?.(newest)
      return
    }
    if (one.wanted.size < MAX_WANTED) one.wanted.set(newest, { have: theirs, old: knows !== true, backwards: backwards === true })
    if (one.serving) return
    one.serving = true
    while (one.wanted.size > 0 && isAdmin(from)) {
      const [[id, { have, old, backwards: isBackwards }]] = one.wanted
      one.wanted.delete(id)
      const table = decodeTable(have)
      const stopped = new Promise((resolve) => { one.stop = (which) => { if (which === id) resolve() } })
      const ok = table !== null && await serve(from, one, table, { isBackwards, old, may: () => isAdmin(from) && one.stopped !== id, stopped }).catch(() => false) // it asks again
      if (one.stopped === id) continue
      if (!ok) await sleep(REFUSE_MS)
      if (isAdmin(from)) await send(from, { gave: { id, ok } }).catch(() => {})
    }
    one.wanted.clear()
    one.serving = false
  }

  /** @returns {Promise<boolean>} Whether it has got everything. */
  async function serve(to, one, table, { isBackwards, old, may, stopped }) {
    for (const elements of grantLog.lackedBy(table, { backwards: isBackwards, old })) {
      const missing = missingBudget(one, elements)
      if (missing > MAX_BUDGET_WAIT_MS) return false
      if (missing > 0) {
        await sleep(missing + 1)
        if (missingBudget(one, elements) > 0) return false
      }
      if (!may() || await sendElements(to, elements, may, stopped) === false) return false
    }
    return true
  }

  return {
    tell,
    handleHave,
    handleWant,
    handleGave,
    /** `from` sent this many bytes of valid records that are not held here. `isChecked`: some of them had not come before. */
    gotNew(from, bytes, isChecked) {
      lastNew = performance.now()
      barren.delete(from)
      if (arriving?.from === from) arriving.hasNew = true
      const node = nodes.get(from)
      if (node && isChecked && isKnown(from)) node.hasChecked = true
      const fetch = node?.fetch
      if (!fetch) return
      const now = performance.now()
      if (isNew() && quietSince !== null) quietSince = now
      fetch.hasNew = true
      fetch.isFirst = false
      fetch.last = now
      fetch.bytes += bytes
      if (now - fetch.start < MAX_TURN_MS && fetch.bytes >= MIN_TURN_BYTES) fetch.isSlow = false
      watch(fetch)
    },
    /** A page came from `from`. What it is about to send in any case is not fetched too. */
    pageCame(from) {
      const now = performance.now()
      const fetch = nodes.get(from)?.fetch
      if (fetch && fetch.pages++ === 0) Object.assign(fetch, { checking: now, hasNew: false })
      if (closed || !isKnown(from) || barren.has(from) || fetch) return
      if (arriving?.from === from) arriving.last = now
      else arriving = { from, since: now, last: now, hasNew: false }
    },
    /** The page that came from `from` was checked, and merged or refused. */
    checked(from) {
      const fetch = nodes.get(from)?.fetch
      if (!fetch || fetch.checking === null) return
      const now = performance.now()
      if (isPaused(fetch)) for (const key of ['last', 'since']) fetch[key] = Math.min(now, fetch[key] + now - fetch.checking)
      fetch.pages -= 1
      fetch.checking = fetch.pages > 0 ? now : null
      fetch.empty = fetch.hasNew ? 0 : fetch.empty + 1
      fetch.hasNew = false
      watch(fetch)
      if (!closed && isNew()) fetchNext()
    },
    /** A page was merged, or a log without pages: then it `isLast` too. */
    merged(from, isLast) {
      if (arriving?.from === from) {
        if (!arriving.hasNew) barren.add(from)
        const isOver = isLast || !arriving.hasNew
        arriving.hasNew = false
        if (isOver) arriving = null
        isLast = isOver
      }
      if (isLast && nodes.size > 0) fetchNext()
    },
    close() {
      closed = true
      clearTimeout(nextTimer)
      for (const { fetch } of nodes.values()) fetch?.settle(false)
      for (const one of others.values()) {
        clearTimeout(one.silence)
        one.wake?.()
      }
    },
  }
}

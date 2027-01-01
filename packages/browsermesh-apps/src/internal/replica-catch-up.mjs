/**
 * Sends a replica the data of the objects stored here that it does not have: it was away when they were stored, the link broke, or
 * it was made a replica later (#568). It does what `put()` does for a replica that is connected, only later, so a replica with an
 * earlier release takes it too.
 *
 * One run at a time per replica. It goes through the objects in groups: the replica confirms that they are in its list, it is
 * asked which chunks it has (`chunk-have-query`, that `get()` uses too), and the others are sent, in the lane that `put()` uses.
 * What a replica has confirmed is not asked again while this node knows it.
 *
 * There can be much to send, just when a replica has connected. So the chunks go out in pieces of `PIECE`, each after the one before
 * it is confirmed, and at most `MAX_PIECES` are on the way to all replicas together. A `put()` takes its turn between two pieces.
 *
 * A replica that confirms nothing must not hold up the others (#756). So a piece that is not confirmed within `SLOW_MS` gives its
 * place to the next one, while it is still on the way. And all replicas whose last piece failed share one place of their own, until
 * a piece is confirmed or the replica connects again.
 *
 * A replica that has just come back may not take the list yet: its grants are still on the way, or it did not answer before. Such a
 * run is unfinished, and there is another one when the replica takes the list (`accepts()`).
 */

/** Objects in one group. */
const GROUP = 64
/** Chunks that are sent at a time to one replica. */
const PIECE = 4
/** Pieces on the way at once, to all replicas together. */
const MAX_PIECES = 4
/** A piece that takes longer than this gives its place to the next. */
const SLOW_MS = 2000
/** So many of them may be on the way beside the `MAX_PIECES`, and so many when the last piece to their replica failed. */
const MAX_SLOW = 8
const MAX_SLOW_FAILED = 4
/** Groups in a row that the replica does not have in its list: then it takes none, and the run ends. */
const MAX_REFUSALS = 3
/** The wait after a run that failed, while the replica is connected: doubled each time. */
const RETRY_MS = 1000
const MAX_RETRY_MS = 5 * 60_000

/**
 * @param {object} deps
 * @param {(pubKey: string) => boolean} deps.isReplica - A designated replica that is connected now.
 * @param {() => Promise<Array<{key: string, timestamp: number, cids: string[]}>>} deps.objects - What this node stored.
 * @param {(cid: string) => Promise<boolean>} deps.holds - Is the chunk here?
 * @param {(pubKey: string, key: string, timestamp: number) => Promise<{ok: boolean, reason?: string, replaced?: boolean}>} deps.listed
 * @param {(pubKey: string, cids: string[]) => Promise<Set<string>>} deps.whichHas - The ones that the replica says it has.
 * @param {(pubKey: string, cids: string[]) => Promise<void>} deps.push - Resolves when the replica has all of them.
 * @param {(pubKey: string, object: {key: string, cids: string[]}) => void} deps.onComplete - The replica has an object that was
 *   sent now, or whose `put()` had said that it was not confirmed.
 * @param {Function} deps.log
 */
export function createReplicaCatchUp({ isReplica, objects, holds, listed, whichHas, push, onComplete, log }) {
  /** @type {Map<string, {done: Map<string, number>, owed: Set<string>, answers: boolean, failed: boolean, running: boolean, again: boolean, skipped: boolean, refused: string|null, accepts: boolean, timer: any, retryMs: number}>} */
  const replicas = new Map()
  /** The puts under way: they send their object themselves. @type {Set<string>} */
  const putting = new Set()
  let closed = false
  /** Where a piece waits for its turn: `free` places, and who waits for one. */
  const places = { free: MAX_PIECES, waiting: [] }
  /** For all replicas whose last piece failed. */
  const sharedPlace = { free: 1, waiting: [] }
  let slow = 0

  /** Send one piece when it is its turn. */
  async function inTurn(state, send) {
    const from = state.failed ? sharedPlace : places
    if (from.free === 0) await new Promise((resolve) => from.waiting.push(resolve)) // it gets the place of one that is done
    else from.free -= 1
    const giveBack = () => {
      if (from.waiting.length > 0) from.waiting.shift()()
      else from.free += 1
    }
    let isSlow = false
    const timer = setTimeout(() => {
      if (slow >= (from === places ? MAX_SLOW : MAX_SLOW_FAILED)) return // it keeps the place
      isSlow = true
      slow += 1
      giveBack()
    }, SLOW_MS)
    timer.unref?.()
    try {
      const sent = await send()
      if (sent) state.failed = false
      return sent
    } catch (err) {
      state.failed = true
      throw err
    } finally {
      clearTimeout(timer)
      if (isSlow) slow -= 1
      else giveBack()
    }
  }

  function stateOf(pubKey) {
    let state = replicas.get(pubKey)
    if (!state) {
      state = { done: new Map(), owed: new Set(), answers: false, failed: false, running: false, again: false, skipped: false, refused: null, accepts: false, timer: null, retryMs: RETRY_MS }
      replicas.set(pubKey, state)
    }
    return state
  }

  const idOf = (key, timestamp) => `${timestamp}/${key}`

  /** @returns {Promise<void>} */
  async function sweep(pubKey, state) {
    const open = (await objects()).filter(({ key, timestamp }) => {
      if (state.done.get(key) === timestamp) return false
      const busy = putting.has(idOf(key, timestamp))
      if (busy) state.skipped = true // `put()` may have begun before the replica was here: `putEnds()` looks again
      return !busy
    })
    // Until it has said once that it has something, nobody knows if it answers: one object at a time.
    let refusals = 0 // groups in a row
    for (let at = 0; at < open.length;) {
      const group = open.slice(at, at + (state.answers ? GROUP : 1))
      at += group.length
      if (closed || !isReplica(pubKey)) return
      const answers = await Promise.all(group.map(({ key, timestamp }) => listed(pubKey, key, timestamp)))
      // Not in its list: deleted or replaced meanwhile, or it does not take the list from here. Then the data is of no use to it.
      const wanted = group.filter((_, i) => answers[i].ok)
      state.refused ??= answers.find((a) => !a.ok && !a.replaced)?.reason ?? null
      if (wanted.length === 0) {
        refusals += 1
        if (refusals === MAX_REFUSALS && state.refused !== null) return
        continue
      }
      refusals = 0
      const has = await whichHas(pubKey, [...new Set(wanted.flatMap((o) => o.cids))])
      if (has.size > 0) state.answers = true
      for (const object of wanted) {
        const { key, timestamp, cids } = object
        const missing = cids.filter((cid) => !has.has(cid))
        if (closed || !isReplica(pubKey)) return
        if (missing.length > 0) {
          const held = await Promise.all(missing.map(holds))
          if (held.includes(false)) {
            log('chunk-replication:catch-up-skipped', { to: pubKey, key, reason: 'a part of the object is not held here' })
            continue
          }
          for (let i = 0; i < missing.length; i += PIECE) {
            const piece = missing.slice(i, i + PIECE)
            const sent = await inTurn(state, async () => {
              if (closed || !isReplica(pubKey)) return false
              await push(pubKey, piece)
              return true
            })
            if (!sent) return
            for (const cid of piece) has.add(cid)
          }
        }
        const owed = state.owed.delete(idOf(key, timestamp))
        state.done.set(key, timestamp)
        if (missing.length > 0 || owed) onComplete(pubKey, object)
        if (missing.length > 0 && !state.answers) {
          state.answers = (await whichHas(pubKey, missing.slice(0, 1))).size > 0
          // It took the data and does not say so: sending everything again at every start would be the price.
          if (!state.answers) return log('chunk-replication:catch-up-refused', { to: pubKey, reason: 'the replica does not say what it has' })
        }
      }
    }
  }

  function start(pubKey) {
    if (closed || !isReplica(pubKey)) return
    const state = stateOf(pubKey)
    clearTimeout(state.timer)
    state.timer = null
    if (state.running) { state.again = true; return }
    state.running = true
    state.again = false
    state.refused = null
    state.accepts = false
    sweep(pubKey, state).then(() => {
      state.running = false
      if (state.refused === null) state.retryMs = RETRY_MS
      else log('chunk-replication:catch-up-refused', { to: pubKey, reason: state.refused })
      if (state.again) start(pubKey)
      else if (state.refused !== null && state.accepts) later(pubKey, state)
    }, (err) => {
      state.running = false
      log('chunk-replication:catch-up-failed', { to: pubKey, error: err?.message || String(err) })
      later(pubKey, state)
    })
  }

  /** Without a connection nothing is planned: `start()` is called when the replica is back. */
  function later(pubKey, state) {
    if (closed || state.timer || !isReplica(pubKey)) return
    state.timer = setTimeout(() => { state.timer = null; start(pubKey) }, state.retryMs)
    state.timer.unref?.()
    state.retryMs = Math.min(state.retryMs * 2, MAX_RETRY_MS)
  }

  return {
    /** The replica is connected, or was designated: look what it lacks. */
    start,
    /** The replica has just connected: whatever failed before says nothing about this connection. */
    connected(pubKey) {
      const state = replicas.get(pubKey)
      if (state) state.failed = false
      start(pubKey)
    },
    /** The replica takes the list, after it did not or was not asked: another run if the last one is unfinished. */
    accepts(pubKey) {
      const state = replicas.get(pubKey)
      if (state?.running) state.accepts = true
      else if (state && state.refused !== null) later(pubKey, state)
    },
    /** The replica was restarted: what it confirmed may be gone. */
    forget(pubKey) { replicas.get(pubKey)?.done.clear() },
    putBegins(key, timestamp) { putting.add(idOf(key, timestamp)) },
    putEnds(key, timestamp) {
      putting.delete(idOf(key, timestamp))
      for (const [pubKey, state] of replicas) if (state.skipped) { state.skipped = false; start(pubKey) }
    },
    /** A `put()` has reached the replica with all of its object. */
    putConfirmed(pubKey, key, timestamp) { stateOf(pubKey).done.set(key, timestamp) },
    /** A `put()` could not send it all, or was not told so. */
    putFailed(pubKey, key, timestamp) {
      const state = stateOf(pubKey)
      state.owed.add(idOf(key, timestamp))
      later(pubKey, state)
    },
    close() {
      closed = true
      for (const { timer } of replicas.values()) clearTimeout(timer)
    },
  }
}

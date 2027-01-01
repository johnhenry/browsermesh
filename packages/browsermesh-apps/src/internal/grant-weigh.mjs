/**
 * What counts of the records about one scope of one peer (see "What a record knew" in `grant-log.mjs`).
 *
 * The records are added one by one, in the order of the log, and each is looked at once. A record knows what it names, and what those
 * knew that come before it in the order. (A signer writes a later time than that of every record it holds.) Of what a record knows, only
 * the revocations are kept: all of the first `upTo`, and those of the later ones that have their bit in `more`. In a log where every
 * admin knew what was there, `more` is empty.
 */

/** Counted up by what is done here, for a test: once for each record, each name in it, and each 64 revocations in `more`. */
export const work = { steps: 0 }

const NOTHING = { upTo: 0, more: 0n }

/** @param {{upTo: number, more: bigint}} a @param {{upTo: number, more: bigint}} b */
function both(a, b) {
  if (b.upTo > a.upTo) [a, b] = [b, a]
  const rest = b.more >> BigInt(a.upTo - b.upTo)
  return rest === 0n ? a : joined(a.upTo, a.more | rest)
}

/** The bits at the start that are all set go into `upTo`. */
function joined(upTo, more) {
  if ((more & 1n) === 1n) {
    const hex = ((more + 1n) & ~more).toString(16) // one bit: the first that is not set
    const ones = (hex.length - 1) * 4 + Math.log2(Number.parseInt(hex[0], 16))
    work.steps += hex.length >> 4
    upTo += ones
    more >>= BigInt(ones)
  }
  return { upTo, more }
}

export class Weighing {
  /** @type {object[]} In order. */
  records = []
  /** Whether the peer has the scope, by the records so far. */
  granted = false

  #nameOf
  /** What each record knows, by its name. Two with the same name know together what each of them does. @type {Map<string, {upTo: number, more: bigint}>} */
  #known = new Map()
  /** The revocations that say what they knew: name -> number. @type {Map<string, number>} */
  #revocations = new Map()
  /** The grant that counts. */
  #grant = null
  /** What the grants that say what they knew know, all together. */
  #byGrants = NOTHING
  /** The last of these grants. */
  #lastKnowing = null

  /** @param {(record: object) => string} nameOf */
  constructor(nameOf) {
    this.#nameOf = nameOf
  }

  /** @param {object} record - One that comes after those before it, by somebody who was an admin. @returns {boolean} `granted` */
  add(record) {
    const name = this.#nameOf(record)
    this.records.push(record)
    work.steps += 1
    if (record.after) {
      let known = this.#known.get(name) ?? NOTHING
      for (const other of record.after) {
        const index = this.#revocations.get(other)
        known = both(known, this.#known.get(other) ?? NOTHING)
        if (index !== undefined && index >= known.upTo) known = joined(known.upTo, known.more | (1n << BigInt(index - known.upTo)))
        work.steps += 1 + Math.ceil((this.#revocations.size - known.upTo) / 64)
      }
      this.#known.set(name, known)
      if (record.action === 'grant') {
        this.#byGrants = both(this.#byGrants, known)
        this.#lastKnowing = record
        if (known.upTo === this.#revocations.size) this.#grant = record
      } else if (!this.#revocations.has(name)) this.#revocations.set(name, this.#revocations.size)
    } else if (record.action === 'grant' && this.#revocations.size === 0) this.#grant = record
    if (record.action === 'revoke') this.#grant = null
    this.granted = this.#grant !== null
    return this.granted
  }

  /** @returns {(record: object, at: number) => boolean} Whether a revocation is one that `grant`, a record here that says what it knew, did not know. */
  #lackedBy(known, grant) {
    const position = this.records.lastIndexOf(grant)
    const bits = known.more.toString(2)
    return (record, at) => {
      if (record.action !== 'revoke') return false
      if (!record.after) return at > position
      const index = this.#revocations.get(this.#nameOf(record)) - known.upTo
      return index >= 0 && bits[bits.length - 1 - index] !== '1'
    }
  }

  /** @param {object} grant - One of the records, which says what it knew. @returns {object[]} The revocations that it did not know and that it does not count over. */
  lackedBy(grant) {
    return this.records.filter(this.#lackedBy(this.#known.get(this.#nameOf(grant)), grant))
  }

  /**
   * @returns {{last: object, granted: boolean, since: number|undefined, heldBack: object[]}} `last`: the record that counts. `since`:
   *   the `at` of the revocation that took it away. `heldBack`: grants that do not count, as they did not know of a revocation, and
   *   no revocation knew of them.
   */
  result() {
    const { records } = this
    work.steps += records.length
    if (this.#grant) return { last: this.#grant, granted: true, since: undefined, heldBack: [] }
    if (this.#revocations.size === 0) {
      const first = records.findLastIndex(({ action }) => action === 'grant') + 1
      return { last: records.at(-1), granted: false, since: records[first].at, heldBack: [] }
    }
    const revocations = records.filter(({ action }) => action === 'revoke')
    // Those that no grant knew. If there is none, those that the last grant did not know.
    let missing = this.#lastKnowing ? records.filter(this.#lackedBy(this.#byGrants, this.#lastKnowing)) : revocations
    if (missing.length === 0) missing = this.lackedBy(this.#lastKnowing)
    const known = knownTo(revocations, groupByName(records, this.#nameOf))
    const lastKnowing = records.findLastIndex(({ action, after }) => action === 'revoke' && after)
    return {
      last: revocations.at(-1),
      granted: false,
      since: missing.reduce((least, { at }) => Math.min(least, at), Infinity),
      heldBack: records.filter((record, at) => record.action === 'grant' && !known.has(this.#nameOf(record)) && (record.after || at > lastKnowing)),
    }
  }
}

/** Every record that one of `records` knew, itself or through others in `byName`. @param {Iterable<object>} records @param {Map<string, object[]>} byName @returns {Set<string>} */
export function knownTo(records, byName) {
  const known = new Set()
  const open = [...records]
  while (open.length > 0) {
    work.steps += 1
    for (const name of open.pop().after ?? []) {
      work.steps += 1
      if (known.has(name)) continue
      known.add(name)
      open.push(...byName.get(name) ?? [])
    }
  }
  return known
}

/** @param {object[]} records @param {(record: object) => string} nameOf @returns {Map<string, object[]>} More than one only if their signer made two at the same time that knew different ones. */
export function groupByName(records, nameOf) {
  const byName = new Map()
  for (const record of records) {
    const same = byName.get(nameOf(record))
    if (same) same.push(record)
    else byName.set(nameOf(record), [record])
  }
  return byName
}

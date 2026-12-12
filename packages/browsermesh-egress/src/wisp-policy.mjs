/**
 * wisp-policy.mjs -- the relay policy format's `streamRules` (johnhenry/wsh#364, `spec/relay-policy.schema.json`
 * `$defs/streamRules`), as browsermesh egress embeds it: a provider-level ceiling and a block per grant.
 *
 * A block is `{ ports?, udp?, addresses?, caps? }` and names nobody: the grant around it says who, and the grant's scopes say
 * where. Missing fields take the format's defaults. A block that breaks the schema or a rule is refused whole (a `TypeError`
 * naming the field), never partly applied. Two blocks combine field by field, the stricter value winning.
 *
 * Egress validates with its own code, under the format's field names, until `@johnhenry/wsh/wisp` ships a parser
 * (`parseRelayPolicy`); then this file is replaced by it. Pure: no I/O.
 */

/** Ports no stream reaches, whatever a block lists: a relay is never a mail relay. */
export const MAIL_PORTS = Object.freeze([25, 465, 587])

/** The format's caps and their defaults (`$defs/caps`). Counts are of open streams; bytes are both directions; times are seconds. */
export const WISP_CAP_DEFAULTS = Object.freeze({
  perClient: 32,
  total: 128,
  streamsPerConnection: 32,
  bytesPerConnection: 1073741824,
  perHost: 8,
  idleTimeout: 300,
})

/** The largest value each cap may have (`$defs/caps`). */
const CAP_MAXIMA = Object.freeze({
  perClient: 1_000_000, total: 1_000_000, streamsPerConnection: 1_000_000, bytesPerConnection: 1_099_511_627_776, perHost: 1_000_000, idleTimeout: 86_400,
})

const FIELDS = new Set(['ports', 'udp', 'addresses', 'caps'])
const RANGE = /^([1-9][0-9]{0,4})-([1-9][0-9]{0,4})$/

/** A refused block: which field, and which rule it broke. */
export class WispPolicyError extends TypeError {
  constructor(where, field, rule) {
    super(`${where}: ${field}: ${rule}`)
    this.name = 'WispPolicyError'
    this.field = field
    this.rule = rule
  }
}

/** Sorted, merged `[low, high]` ranges with the mail ports cut out. */
function normalisePorts(ranges) {
  const sorted = ranges.map(([a, b]) => [a, b]).sort((x, y) => x[0] - y[0] || x[1] - y[1])
  const merged = []
  for (const r of sorted) {
    const last = merged[merged.length - 1]
    if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1])
    else merged.push(r)
  }
  let out = merged
  for (const mail of MAIL_PORTS) {
    const next = []
    for (const [a, b] of out) {
      if (mail < a || mail > b) { next.push([a, b]); continue }
      if (a < mail) next.push([a, mail - 1])
      if (mail < b) next.push([mail + 1, b])
    }
    out = next
  }
  return out
}

/** The default effective block: ports 80 and 443, no UDP, public addresses, the default caps. */
export const WISP_STREAM_DEFAULTS = Object.freeze({
  ports: Object.freeze([Object.freeze([80, 80]), Object.freeze([443, 443])]),
  udp: false,
  addresses: Object.freeze(['public']),
  caps: WISP_CAP_DEFAULTS,
})

const freezeRules = (r) => Object.freeze({
  ports: Object.freeze(r.ports.map((p) => Object.freeze(p))),
  udp: r.udp,
  addresses: Object.freeze([...r.addresses]),
  caps: Object.freeze({ ...r.caps }),
})

/**
 * Check one `streamRules` block and fill in the defaults.
 * @param {unknown} block - the block as written
 * @param {{ where?: string, grant?: boolean }} [opts] - `grant: true` for a grant's block: `caps.total` means something only
 *   provider-wide, so a grant's block that sets it is refused (the design's answer to the format's open question 6)
 * @returns {{ ports: Array<[number, number]>, udp: boolean, addresses: string[], caps: typeof WISP_CAP_DEFAULTS, given: object }}
 *   frozen; `given` says which fields the block set (so combining knows what a grant left to the ceiling)
 */
export function parseStreamRules(block, { where = 'wisp', grant = false } = {}) {
  if (!block || typeof block !== 'object' || Array.isArray(block)) throw new WispPolicyError(where, '(block)', 'is an object of ports, udp, addresses and caps')
  for (const key of Object.keys(block)) {
    if (!FIELDS.has(key)) throw new WispPolicyError(where, key, 'is not a field of a stream rules block (ports, udp, addresses, caps); a block names nobody and no destination: the grant does')
  }
  const given = { ports: false, udp: false, addresses: false, caps: {} }
  let ports = WISP_STREAM_DEFAULTS.ports
  if (block.ports !== undefined) {
    given.ports = true
    if (!Array.isArray(block.ports)) throw new WispPolicyError(where, 'ports', 'is a list of ports and "LOW-HIGH" ranges')
    if (block.ports.length > 256) throw new WispPolicyError(where, 'ports', 'lists at most 256 entries')
    const seen = new Set()
    const ranges = []
    for (const p of block.ports) {
      const key = typeof p === 'number' ? `n${p}` : `s${p}`
      if (seen.has(key)) throw new WispPolicyError(where, 'ports', `lists ${JSON.stringify(p)} twice`)
      seen.add(key)
      if (Number.isSafeInteger(p) && p >= 1 && p <= 65535) { ranges.push([p, p]); continue }
      const m = typeof p === 'string' ? RANGE.exec(p) : null
      if (!m) throw new WispPolicyError(where, 'ports', `${JSON.stringify(p)} is not a port (1 to 65535) or a "LOW-HIGH" range`)
      const low = Number(m[1])
      const high = Number(m[2])
      if (low > 65535 || high > 65535) throw new WispPolicyError(where, 'ports', `${p}: a port is at most 65535`)
      if (low >= high) throw new WispPolicyError(where, 'ports', `${p}: a range is LOW-HIGH with LOW below HIGH (one port is written as a number)`)
      ranges.push([low, high])
    }
    ports = normalisePorts(ranges)
  }
  let udp = false
  if (block.udp !== undefined) {
    given.udp = true
    if (typeof block.udp !== 'boolean') throw new WispPolicyError(where, 'udp', 'is true or false')
    udp = block.udp
  }
  if (block.addresses !== undefined) {
    given.addresses = true
    if (!Array.isArray(block.addresses) || block.addresses.length !== 1 || block.addresses[0] !== 'public') {
      throw new WispPolicyError(where, 'addresses', 'is ["public"], the only mode: a Wisp stream reaches public addresses only, judged on the address dialled')
    }
  }
  const caps = { ...WISP_CAP_DEFAULTS }
  if (block.caps !== undefined) {
    if (!block.caps || typeof block.caps !== 'object' || Array.isArray(block.caps)) throw new WispPolicyError(where, 'caps', 'is an object')
    for (const [name, value] of Object.entries(block.caps)) {
      if (!Object.hasOwn(WISP_CAP_DEFAULTS, name)) throw new WispPolicyError(where, `caps.${name}`, `is not a cap (known: ${Object.keys(WISP_CAP_DEFAULTS).join(', ')})`)
      if (!Number.isSafeInteger(value) || value < 1 || value > CAP_MAXIMA[name]) throw new WispPolicyError(where, `caps.${name}`, `is a whole number from 1 to ${CAP_MAXIMA[name]} (there is no "unlimited")`)
      if (grant && name === 'total') throw new WispPolicyError(where, 'caps.total', 'bounds the whole provider, so it is set in the top-level wisp block, not in a grant\'s')
      caps[name] = value
      given.caps[name] = true
    }
  }
  const out = freezeRules({ ports, udp, addresses: ['public'], caps })
  return Object.freeze({ ...out, given: Object.freeze({ ...given, caps: Object.freeze(given.caps) }) })
}

/** The ports both lists admit. */
function intersectPorts(a, b) {
  const out = []
  for (const [a0, a1] of a) {
    for (const [b0, b1] of b) {
      const lo = Math.max(a0, b0)
      const hi = Math.min(a1, b1)
      if (lo <= hi) out.push([lo, hi])
    }
  }
  return normalisePorts(out)
}

/**
 * The effective rules for one peer: the provider's ceiling narrowed by the grant's block, field by field, the stricter value
 * winning. Ports are the intersection (mail ports removed), UDP only when both say true, addresses public, each cap the
 * smaller of the two (a grant cannot raise one, and `total` is the ceiling's alone). A field the grant's block leaves out is
 * the ceiling's: a block narrows, so `{}` is the same as `true`.
 * @param {ReturnType<typeof parseStreamRules>} ceiling
 * @param {true|ReturnType<typeof parseStreamRules>} grantBlock - `true`: the ceiling as it is
 */
export function combineStreamRules(ceiling, grantBlock) {
  if (grantBlock === true) return freezeRules(ceiling)
  const given = grantBlock.given ?? { ports: true, udp: true, caps: Object.fromEntries(Object.keys(WISP_CAP_DEFAULTS).map((k) => [k, true])) }
  const caps = {}
  for (const name of Object.keys(WISP_CAP_DEFAULTS)) caps[name] = name === 'total' || !given.caps[name] ? ceiling.caps[name] : Math.min(ceiling.caps[name], grantBlock.caps[name])
  return freezeRules({
    ports: given.ports ? intersectPorts(ceiling.ports, grantBlock.ports) : ceiling.ports,
    udp: ceiling.udp && (given.udp ? grantBlock.udp : true),
    addresses: ['public'],
    caps,
  })
}

/** Does an effective block admit this port? (The mail ports are never in one.) */
export function portAdmitted(rules, port) {
  if (MAIL_PORTS.includes(port)) return false
  return rules.ports.some(([lo, hi]) => port >= lo && port <= hi)
}

/** The ports of an effective block as a person reads them: `80, 443`, `1-24, 26-464`. Empty: `none`. */
export function describePorts(rules) {
  if (!rules.ports.length) return 'none'
  return rules.ports.map(([lo, hi]) => (lo === hi ? String(lo) : `${lo}-${hi}`)).join(', ')
}

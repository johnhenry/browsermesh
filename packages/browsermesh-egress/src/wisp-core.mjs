/**
 * wisp-core.mjs -- egress's layer over the shared Wisp core, `@johnhenry/wsh/wisp` (johnhenry/wsh#363).
 *
 * The core is handed in: `./node` loads it and `nodeDialer()` returns it as `wispCore`, an option of `createMeshEgress`. This
 * file imports no wsh, so the entries a page loads stay free of it (tests check the imports and the bundle).
 */
import { combineStreamRules, parseStreamRules } from './wisp-policy.mjs'

/** What this layer calls. `encodeWispInfo` is the mark of 0.69.0: an older core ignores the options egress passes to its guard (`dialHost`), and would dial by itself. */
const NEEDS = ['createRelayGuard', 'createWispServer', 'RelayRefusal', 'parseRelayPolicy', 'parseStreamRules', 'combineStreamRules', 'encodeWispInfo']

/** Is this a Wisp core egress can use (`@johnhenry/wsh/wisp` of wsh 0.69.0 or later)? */
export function isWispCore(core) {
  return core !== null && typeof core === 'object' && NEEDS.every((name) => typeof core[name] === 'function')
}

/** A core's `{ ok, rules }`, or its refusal thrown. egress's own reader has already refused what it refuses, with its own words. */
function taken(result, where) {
  if (!result.ok) throw new TypeError(`${where}: ${result.error}`)
  return result.rules
}

/**
 * The provider's stream rules: its ceiling, and what a peer gets of it. With a core, the rules a session runs under are the
 * core's reading of the blocks; without one they are egress's own (`wisp-policy.mjs`). Either way egress's reader goes first, so
 * a bad block is refused with the same words, and a block both readers do not take is refused.
 * @param {object} opts
 * @param {object} opts.rules - the ceiling, a `streamRules` block as written
 * @param {string} opts.where - what a refusal calls it
 * @param {object} [opts.core]
 * @returns {{ ceiling: object, forPeer(block: true|undefined|null|object): object }} `ceiling` is what `provider.wisp.rules` shows
 */
export function createWispRules({ rules, where, core }) {
  const ceiling = parseStreamRules(rules, { where })
  const whole = (block) => block === true || block === undefined || block === null
  const blockOf = (block) => parseStreamRules(block, { where: 'wisp.rulesFor', grant: true })
  if (!core) return { ceiling, forPeer: (block) => combineStreamRules(ceiling, whole(block) ? true : blockOf(block)) }
  const compiled = taken(core.parseStreamRules(rules), where)
  return {
    ceiling,
    forPeer(block) {
      if (whole(block)) return compiled
      blockOf(block)
      // A field the grant leaves out is the ceiling's. The core would fill in the format's default, which may be stricter or looser.
      const given = (o) => Object.fromEntries(Object.entries(o ?? {}).filter(([, v]) => v !== undefined))
      const filled = { ...given(rules), ...given(block), caps: { ...given(rules.caps), ...given(block.caps) } }
      return core.combineStreamRules(compiled, taken(core.parseStreamRules(filled), 'wisp.rulesFor'))
    },
  }
}

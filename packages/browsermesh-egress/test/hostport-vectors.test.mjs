// wsh's `host:port` patterns (spec/hostport.md in @johnhenry/wsh, with spec/hostport.vectors.json), run against the grants of this
// package. A grant `egress:tcp:HOST:PORT:connect` reads like wsh's capability `gateway:tcp:HOST:PORT`, and is a stricter class of
// the notation (docs/capability-notation.md#egress-scopes):
//   - no `*.domain`: a grant names one host, and a suffix goes in a set the operator writes;
//   - no IPv6: a `:` ends a segment of a scope;
//   - `*` as the host only where the operator acknowledged wide mode;
//   - a request carries no trailing dot (`bad-destination`); its host is lower-cased by the consumer's link.
// Each vector is asked of a real provider: grant the pattern, connect, revoke. `expected` turns the `capability` column into this
// class by those rules alone, so any other difference fails.
import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { EgressError, WIDE_ACKNOWLEDGEMENT } from '../src/index.mjs'
import { parseSetEntry, entryMatches, checkHost } from '../src/destination.mjs'
import { rig, grant, revoke, PUBLIC } from './helpers/mesh.mjs'
import { wshVectors } from './helpers/wsh-vectors.mjs'

const vectors = wshVectors('hostport')
const scopeOf = (pattern) => `egress:tcp:${pattern}:connect`
const splitHost = (pattern) => pattern.slice(0, pattern.lastIndexOf(':'))

it('the vectors are of the version this was written for, and are not empty', () => {
  assert.equal(vectors.version, 1)
  assert.ok('capability' in vectors.classes && 'relay-destination' in vectors.classes)
  assert.ok(vectors.patterns.length >= 50 && vectors.matches.length >= 40)
})

/** What this class says of a vector the `capability` class judges. */
function expected({ pattern, host, matches }, wide) {
  if (host.includes(':') || host.endsWith('.')) return 'bad-destination'
  const patternHost = splitHost(pattern)
  if (patternHost === '*') return wide ? 'connected' : 'wide-not-acknowledged'
  if (patternHost.startsWith('*.')) return 'no-grant'
  return matches.capability ? 'connected' : 'no-grant'
}

for (const wide of [false, true]) {
  describe(`grants, ${wide ? 'wide mode acknowledged' : 'the default'}`, () => {
    const cleanups = []
    let r
    before(async () => {
      const every = { get: (_, key) => (typeof key === 'string' ? r?.origin.port : undefined) } // every port of every address answers
      r = await rig(cleanups, {
        names: new Proxy({}, { get: () => [PUBLIC] }), // every name exists
        origins: new Proxy({}, every),
        egress: { ...(wide ? { wide: { acknowledge: WIDE_ACKNOWLEDGEMENT } } : {}), limits: { connectRate: { limit: 10_000, windowMs: 60_000 }, globalConnectRate: { limit: 10_000, windowMs: 60_000 }, maxBadRequests: 10_000 } },
      })
    })
    after(async () => { for (const c of cleanups.reverse()) await c() })

    /** Grant `pattern`, ask for the destination, take the grant back. */
    async function ask(pattern, host, port) {
      grant(r.pods, [scopeOf(pattern)])
      try {
        const socket = await r.link.connect(host, port)
        await socket.close()
        return 'connected'
      } catch (e) {
        if (e instanceof EgressError) return e.code
        throw e
      } finally { revoke(r.pods, [scopeOf(pattern)]) }
    }

    for (const vector of vectors.matches.filter((v) => 'capability' in v.matches)) {
      const { pattern, host, port } = vector
      it(`${pattern} asked for ${host} port ${port}`, async () => assert.equal(await ask(pattern, host, port), expected(vector, wide)))
    }

    // A text the `capability` class refuses is not refused when it is granted (the registry checks no egress scope): it reaches nothing.
    for (const { pattern } of vectors.patterns.filter((p) => !p.accepted.capability)) {
      it(`${JSON.stringify(pattern)} is no grant`, async () => {
        const found = new Set()
        for (const host of ['example.com', 'a.example.com', '93.184.216.34', '10.0.0.1']) for (const port of [80, 443, 8050]) found.add(await ask(pattern, host, port))
        assert.deepEqual([...found], ['no-grant'])
      })
    }
  })
}

describe('an operator\'s set entries, beside the class `relay-destination`', () => {
  // A set entry is the operator's own text, as a relay policy is, and refuses the same spellings. It adds blocks, port ranges and
  // lists, and has no IPv6 and no `_` in a name.
  const parse = (pattern) => { try { return parseSetEntry(pattern) } catch (e) { assert.ok(e instanceof TypeError); return null } }
  const ADDED = new Set(['10.0.0.0/8:5432', '10.0.0.0/8:8000-8100', 'example.com:8000-8100', '*.example.com:8000-8100', 'example.com:80-80', 'example.com:080-90', 'example.com:0443'])
  const LEFT_OUT = new Set(['my_host.internal:80', '[2606:2800:220:1::1]:443', '[::1]:443', '[::1]:*', '*.0.0.1:443'])

  for (const { pattern, accepted } of vectors.patterns) {
    it(`${JSON.stringify(pattern)} is ${ADDED.has(pattern) || (accepted['relay-destination'] && !LEFT_OUT.has(pattern)) ? 'an' : 'no'} entry`, () => {
      if (ADDED.has(pattern) || LEFT_OUT.has(pattern)) assert.notEqual(parse(pattern) !== null, accepted['relay-destination'], 'listed as a difference, but the two agree: take it off the list')
      else assert.equal(parse(pattern) !== null, accepted['relay-destination'])
    })
  }

  for (const { pattern, host, port, matches } of vectors.matches) {
    const entry = parse(pattern)
    const says = matches['relay-destination'] ?? matches['gateway-rule'] // a block or a range is judged as a gateway rule is
    let asked = null
    try { asked = checkHost(host) } catch { /* a spelling a request cannot carry */ }
    if (entry && asked) it(`${pattern} ${says ? 'covers' : 'does not cover'} ${host} port ${port}`, () => assert.equal(entryMatches(entry, asked.host, asked.kind, port), says))
  }
})

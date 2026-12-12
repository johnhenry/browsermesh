// The relay policy format's stream rules (johnhenry/wsh#364, `$defs/streamRules`) as egress reads them: defaults, the rules
// beyond the schema, the refusals, and the stricter-wins combination of the provider's ceiling and a grant's block.
// The `streamRules` vectors below are the format's own (spec/relay-policy.vectors.json in the design); when the published
// `@johnhenry/wsh` ships that file, the last test runs it as well.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { MAIL_PORTS, WISP_CAP_DEFAULTS, combineStreamRules, describePorts, parseStreamRules, portAdmitted } from '../src/index.mjs'
import { createLengthPrefixedReader, encodeLengthPrefixed } from '../src/wisp-frames.mjs'

const strip = ({ given, ...rules }) => JSON.parse(JSON.stringify(rules))
const DEFAULT_CAPS = { perClient: 32, total: 128, streamsPerConnection: 32, bytesPerConnection: 1073741824, perHost: 8, idleTimeout: 300 }

/** The format's `streamRules` vectors (valid: the effective block; invalid: refused by the schema). */
const VECTORS = {
  valid: [
    { name: 'egress-provider-ceiling', rules: { ports: [443], caps: { total: 64, perClient: 16 } }, effective: { ports: [[443, 443]], udp: false, addresses: ['public'], caps: { ...DEFAULT_CAPS, perClient: 16, total: 64 } } },
    { name: 'egress-grant-block', rules: { caps: { perClient: 8, bytesPerConnection: 268435456, idleTimeout: 120 } }, effective: { ports: [[80, 80], [443, 443]], udp: false, addresses: ['public'], caps: { ...DEFAULT_CAPS, perClient: 8, bytesPerConnection: 268435456, idleTimeout: 120 } } },
    { name: 'empty-block', rules: {}, effective: { ports: [[80, 80], [443, 443]], udp: false, addresses: ['public'], caps: DEFAULT_CAPS } },
  ],
  invalid: [
    { name: 'who-field-in-a-block', rules: { allowedKeys: ['O2onvM62pC1io6jQKm8Nc2UyFXcd4kOmOsBIoYtZ2ik'] } },
    { name: 'version-in-a-block', rules: { version: 1 } },
    { name: 'destinations-in-a-block', rules: { destinations: ['example.com:443'] } },
    { name: 'registry-proxy-in-a-block', rules: { registryProxy: { enabled: true } } },
  ],
}

describe('stream rules: the format\'s defaults and rules', () => {
  it('the defaults are the format\'s: ports 80 and 443, no UDP, public addresses, the default caps', () => {
    assert.deepEqual({ ...WISP_CAP_DEFAULTS }, DEFAULT_CAPS)
    assert.deepEqual(strip(parseStreamRules({})), { ports: [[80, 80], [443, 443]], udp: false, addresses: ['public'], caps: DEFAULT_CAPS })
    assert.deepEqual([...MAIL_PORTS], [25, 465, 587])
  })

  for (const v of VECTORS.valid) it(`valid vector ${v.name}`, () => assert.deepEqual(strip(parseStreamRules(v.rules)), v.effective))
  for (const v of VECTORS.invalid) it(`invalid vector ${v.name} is refused whole`, () => assert.throws(() => parseStreamRules(v.rules), { name: 'WispPolicyError' }))

  it('ports: ranges merge, mail ports are cut out, and the rules beyond the schema hold', () => {
    assert.deepEqual(parseStreamRules({ ports: ['1-1024', 8080] }).ports, [[1, 24], [26, 464], [466, 586], [588, 1024], [8080, 8080]])
    assert.deepEqual(parseStreamRules({ ports: [25, 465, 587] }).ports, [])
    assert.deepEqual(parseStreamRules({ ports: [443, '440-450', 8443, '8000-8999'] }).ports, [[440, 450], [8000, 8999]])
    assert.deepEqual(parseStreamRules({ ports: [] }).ports, [])
    for (const ports of [['443-80'], ['443-443'], ['60000-70000'], [0], [65536], ['*'], [443, 443], 'all', [1.5]]) assert.throws(() => parseStreamRules({ ports }), { name: 'WispPolicyError' }, JSON.stringify(ports))
  })

  it('caps, udp and addresses: whole positive numbers within bounds, a boolean, and ["public"] only', () => {
    for (const caps of [{ perclient: 4 }, { total: 0 }, { bytesPerConnection: -1 }, { idleTimeout: 1.5 }, { perHost: 'unlimited' }, { idleTimeout: 86401 }, []]) assert.throws(() => parseStreamRules({ caps }), { name: 'WispPolicyError' }, JSON.stringify(caps))
    assert.throws(() => parseStreamRules({ udp: 'false' }), /udp/)
    for (const addresses of [['private'], [], ['public', 'private']]) assert.throws(() => parseStreamRules({ addresses }), /public/)
    assert.equal(parseStreamRules({ udp: true }).udp, true)
  })

  it('a grant\'s block may not set caps.total: it bounds the whole provider', () => {
    assert.throws(() => parseStreamRules({ caps: { total: 8 } }, { grant: true }), (e) => e.field === 'caps.total')
    assert.equal(parseStreamRules({ caps: { total: 8 } }).caps.total, 8)
  })
})

describe('combining the ceiling and a grant\'s block: the stricter value of each field wins', () => {
  const ceiling = parseStreamRules({ ports: [443, '8000-9000'], udp: true, caps: { total: 64, perClient: 16, idleTimeout: 600 } })

  it('true, or an empty block, is the ceiling as it is', () => {
    assert.deepEqual(strip(combineStreamRules(ceiling, true)), strip(ceiling))
    assert.deepEqual(strip(combineStreamRules(ceiling, parseStreamRules({}, { grant: true }))), strip(ceiling))
  })

  it('ports intersect, UDP needs both, each cap is the smaller, total is the ceiling\'s', () => {
    const block = parseStreamRules({ ports: [80, 443, '8443-10000'], udp: false, caps: { perClient: 64, perHost: 2, idleTimeout: 120 } }, { grant: true })
    const out = combineStreamRules(ceiling, block)
    assert.deepEqual(out.ports, [[443, 443], [8443, 9000]])
    assert.equal(out.udp, false)
    assert.deepEqual({ ...out.caps }, { ...DEFAULT_CAPS, total: 64, perClient: 16, perHost: 2, idleTimeout: 120 })
    assert.equal(portAdmitted(out, 443), true)
    assert.equal(portAdmitted(out, 80), false)
    assert.equal(portAdmitted(out, 8000), false)
    assert.equal(describePorts(out), '443, 8443-9000')
    // a grant can lower a cap, never raise one, and an absent field is the ceiling's
    assert.equal(combineStreamRules(parseStreamRules({ caps: { perClient: 4 } }), parseStreamRules({ caps: { perClient: 100 } }, { grant: true })).caps.perClient, 4)
    assert.equal(combineStreamRules(parseStreamRules({ caps: { perClient: 100 } }), parseStreamRules({}, { grant: true })).caps.perClient, 100)
  })

  it('a mail port is admitted by no combination', () => {
    const wide = parseStreamRules({ ports: ['1-65535'] })
    for (const p of MAIL_PORTS) assert.equal(portAdmitted(combineStreamRules(wide, true), p), false)
  })
})

describe('the format\'s vectors from the published wsh, when it ships them', () => {
  it('streamRules vectors of spec/relay-policy.vectors.json', (t) => {
    const require = createRequire(import.meta.url)
    let vectors
    try { vectors = require('@johnhenry/wsh/spec/relay-policy.vectors.json') } catch { t.skip('the installed @johnhenry/wsh does not ship spec/relay-policy.vectors.json yet (johnhenry/wsh#365)'); return }
    for (const v of vectors.streamRules.valid) assert.deepEqual(strip(parseStreamRules(v.rules)), v.effective, v.name)
    for (const v of vectors.streamRules.invalid) assert.throws(() => parseStreamRules(v.rules), { name: 'WispPolicyError' }, v.name)
  })
})

describe('the length prefix', () => {
  it('cuts frames out of chunks however they are split, and refuses a length of 0 or above the bound', () => {
    const frames = [new Uint8Array([1]), new Uint8Array(300).fill(2), new Uint8Array([3, 3])]
    const wire = Buffer.concat(frames.map((f) => Buffer.from(encodeLengthPrefixed(f))))
    for (const step of [1, 3, 7, wire.length]) {
      const reader = createLengthPrefixedReader(1024)
      const out = []
      for (let at = 0; at < wire.length; at += step) out.push(...reader.push(new Uint8Array(wire.subarray(at, at + step))))
      assert.deepEqual(out.map((f) => [...f]), frames.map((f) => [...f]), `step ${step}`)
      assert.equal(reader.pending(), 0)
    }
    assert.throws(() => createLengthPrefixedReader(1024).push(new Uint8Array([0, 0, 0, 0])), { code: 'bad-request' })
    assert.throws(() => createLengthPrefixedReader(1024).push(new Uint8Array([0, 0, 4, 1])), { code: 'bad-request' })
  })
})

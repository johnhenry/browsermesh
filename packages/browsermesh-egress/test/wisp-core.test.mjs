// The shared Wisp core (`@johnhenry/wsh/wisp`) behind egress (#490): how it is handed over, that no entry a page loads has it,
// and that the core's reading of the stream rules is egress's, over the format's own cases and a few thousand made ones.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { build } from 'esbuild'
import * as wisp from '@johnhenry/wsh/wisp'
import { createMeshEgress, combineStreamRules, parseStreamRules } from '../src/index.mjs'
import { nodeDialer, wispCore } from '../src/node.mjs'
import { createWispRules, isWispCore } from '../src/wisp-core.mjs'
import { wshVectors } from './helpers/wsh-vectors.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const plain = ({ ports, udp, addresses, caps }) => JSON.parse(JSON.stringify({ ports, udp, addresses, caps }))
const base = { service: { serveProtocol() {} }, registry: { checkAccess: () => false }, dial: async () => {}, resolve: async () => [] }

describe('the core is handed in by the ./node entry', () => {
  it('nodeDialer() returns it, so spreading that into createMeshEgress passes it', () => {
    assert.equal(wispCore, nodeDialer().wispCore)
    assert.equal(wispCore.createRelayGuard, wisp.createRelayGuard)
    assert.equal(createMeshEgress({ ...base, ...nodeDialer(), wisp: true }).wisp.rules.udp, false)
  })

  it('a core egress cannot use is refused, Wisp on or off: an older wsh\'s would dial by itself', () => {
    const { encodeWispInfo, ...older } = wisp // 0.68.0 has the rest
    assert.equal(isWispCore(older), false)
    for (const bad of [older, {}, null, 'wisp']) assert.throws(() => createMeshEgress({ ...base, wispCore: bad }), /wispCore is the Wisp core of @johnhenry\/wsh 0\.69\.0/)
  })

  it('without a core a provider with Wisp on is made but does not start, and says what to pass; with Wisp off it needs none', () => {
    const egress = createMeshEgress({ ...base, wisp: true, unattended: true })
    assert.equal(egress.wisp.rules.udp, false)
    assert.equal(egress.wisp.killed, false)
    assert.throws(() => egress.start(), /Wisp needs the shared Wisp core: spread `nodeDialer\(\)`.*wispCore/)
    assert.equal(egress.started, false)
    const off = createMeshEgress({ ...base, unattended: true })
    off.start()
    assert.equal(off.started, true)
    return off.stop()
  })

  it('no entry a page loads bundles wsh; the ./node entry does', async () => {
    const inputs = async (entry) => {
      const result = await build({ entryPoints: [path.join(root, 'src', entry)], bundle: true, format: 'esm', platform: 'browser', conditions: ['browser'], external: ['node:*', 'ws'], write: false, metafile: true, logLevel: 'silent' })
      const [output] = Object.values(result.metafile.outputs)
      return { files: Object.keys(output.inputs), external: output.imports.filter((i) => i.external).map((i) => i.path) }
    }
    for (const entry of ['index.mjs', 'browser.mjs']) {
      const { files, external } = await inputs(entry)
      assert.deepEqual(files.filter((f) => /\/wsh\/|\/node(-exchange)?\.mjs$/.test(f)), [], entry)
      assert.deepEqual(external, [], entry)
    }
    assert.ok((await inputs('node.mjs')).files.some((f) => /\/wsh\/src\/wisp\/guard\.mjs$/.test(f)))
  })
})

describe('stream rules: the core reads a block as egress does', () => {
  const both = (rules, block) => [undefined, wisp].map((core) => {
    try { return plain(createWispRules({ rules, where: 'ceiling', core }).forPeer(block)) } catch (e) { return { refused: `${e.name}: ${e.message}` } }
  })

  it('the format\'s vectors, as a ceiling and as a grant\'s block', async (t) => {
    const { streamRules } = await wshVectors('relay-policy')
    assert.ok(streamRules.valid.length && streamRules.invalid.length)
    for (const v of streamRules.valid) {
      const [own, core] = both(v.rules, true)
      assert.deepEqual(core, own, v.name)
      assert.deepEqual(core, v.effective, v.name)
    }
    for (const v of streamRules.invalid) {
      for (const [ceiling, block] of [[v.rules, true], [{}, v.rules]]) {
        const [own, core] = both(ceiling, block)
        assert.ok(core.refused, v.name)
        assert.equal(core.refused, own.refused, v.name)
      }
    }
  })

  it('a field the grant leaves out is the ceiling\'s, not the format\'s default', () => {
    const rules = { ports: [8443], udp: true, caps: { perClient: 100, perHost: 2, total: 200 } }
    const [own, core] = both(rules, { caps: { idleTimeout: 60 } })
    assert.deepEqual(core, own)
    assert.deepEqual(core.ports, [[8443, 8443]])
    assert.equal(core.udp, true)
    assert.deepEqual([core.caps.perClient, core.caps.perHost, core.caps.total, core.caps.idleTimeout], [100, 2, 200, 60])
  })

  it('a grant cannot raise a cap, set caps.total or turn UDP on', () => {
    const [own, core] = both({ caps: { perClient: 4 } }, { udp: true, caps: { perClient: 1000 } })
    assert.deepEqual(core, own)
    assert.equal(core.caps.perClient, 4)
    assert.equal(core.udp, false)
    for (const r of both({}, { caps: { total: 1 } })) assert.match(r.refused, /caps\.total/)
  })

  it('a block written as JSON text is refused, though the core would read it', () => {
    for (const r of [...both('{}', true), ...both({}, '{}')]) assert.match(r.refused, /WispPolicyError/)
  })

  it('6000 made pairs of blocks, good and bad, are read alike', () => {
    let seed = 490
    const rnd = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n }
    const pick = (list) => list[rnd(list.length)]
    const port = () => pick([rnd(65535) + 1, pick([24, 25, 26, 80, 443, 465, 587]), 1, 65535])
    const entry = () => {
      const a = port(); const b = port()
      if (rnd(40) === 0) return pick([0, 65536, 1.5, '443', '80-80', '90-80', '1-65536', '01-20', null, '1-2-3', ' 1-2', -1])
      return rnd(2) ? a : a === b ? a : `${Math.min(a, b)}-${Math.max(a, b)}`
    }
    const made = (grant) => {
      const out = {}
      if (rnd(3)) out.ports = Array.from({ length: rnd(6) }, entry)
      if (rnd(3)) out.udp = rnd(30) === 0 ? pick(['true', 1, null]) : rnd(2) === 1
      if (rnd(4) === 0) out.addresses = rnd(8) === 0 ? pick([['private'], [], 'public', ['public', 'public']]) : ['public']
      if (rnd(3)) {
        out.caps = {}
        for (const c of ['perClient', 'streamsPerConnection', 'bytesPerConnection', 'perHost', 'idleTimeout', ...(grant ? [] : ['total'])]) if (rnd(3) === 0) out.caps[c] = rnd(40) === 0 ? pick([0, -1, 1.5, '4', 86401, 1e12, Infinity, null]) : rnd(500) + 1
        if (rnd(60) === 0) out.caps.perclient = 1
      }
      if (rnd(60) === 0) out[pick(['version', 'allowedKeys', 'destinations'])] = []
      return out
    }
    let taken = 0
    for (let i = 0; i < 6000; i++) {
      const rules = made(false); const block = rnd(5) === 0 ? true : made(true)
      const [own, core] = both(rules, block)
      assert.deepEqual(core, own, JSON.stringify({ rules, block }))
      if (!own.refused) taken++
    }
    assert.ok(taken > 2000 && taken < 6000, `${taken} pairs were taken`)
  })

  it('without a core the rules are those of the package\'s own combineStreamRules', () => {
    const rules = { ports: ['1-1000'], caps: { total: 9 } }
    const block = { ports: [80, 2000] }
    assert.deepEqual(plain(createWispRules({ rules, where: 'c' }).forPeer(block)), plain(combineStreamRules(parseStreamRules(rules), parseStreamRules(block, { grant: true }))))
  })
})

// The CLI's Wisp settings: grants.json's provider-level `wisp` ceiling and per-grant opt-in, their refusals (exit 2, a sentence),
// the dry run's sentences, and `main` serving a Wisp session against the in-process mesh.
import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { connectEgress } from '../src/index.mjs'
import { createExchange } from '../src/node.mjs'
import { UsageError, USAGE, describeGrants, fromConfig, merge, parseArgv, resolveOptions } from '../src/cli/args.mjs'
import { main } from '../src/cli/run.mjs'
import { threePods, simNetwork, echoOrigin, until, PUBLIC } from './helpers/mesh.mjs'
import { wispClient } from './helpers/wisp.mjs'

const POD_A = `podA${'A'.repeat(39)}`
const POD_B = `podB${'B'.repeat(39)}`
const SIGNAL = 'wss://signal.example.test'
const TCP = 'egress:tcp:pkg.test:443:connect'
const temps = []
const cleanups = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
  for (const d of temps.splice(0)) await rm(d, { recursive: true, force: true })
})
const resolve = (config) => resolveOptions(merge(fromConfig({ signaling: SIGNAL, ...config }), parseArgv([])), { now: Date.parse('2026-01-01T00:00:00Z') })
const refuses = (config, pattern) => assert.throws(() => resolve(config), (e) => e instanceof UsageError && pattern.test(e.message), JSON.stringify(config))

describe('grants.json: the wisp ceiling and the per-grant opt-in', () => {
  it('no "wisp" anywhere: Wisp is off, and no grant gets the opt-in scope', () => {
    const o = resolve({ grants: [{ peer: POD_A, scopes: [TCP] }] })
    assert.equal(o.wisp, null)
    assert.deepEqual(o.grants[0].scopes, [TCP])
  })

  it('"wisp": true in a grant opts that peer in (adding egress:wisp:open) under the default ceiling; other peers stay out', () => {
    const o = resolve({ grants: [{ peer: POD_A, scopes: [TCP], wisp: true }, { peer: POD_B, scopes: [TCP] }] })
    assert.deepEqual(o.grants[0].scopes, [TCP, 'egress:wisp:open'])
    assert.deepEqual(o.grants[1].scopes, [TCP])
    assert.deepEqual(o.wisp.ceiling.ports, [[80, 80], [443, 443]])
    assert.equal(o.wisp.perPeer.get(POD_A), true)
    assert.equal(o.wisp.perPeer.has(POD_B), false)
  })

  it('a ceiling and a grant block are read with the format\'s rules; the egress:wisp:open scope alone is the same opt-in', () => {
    const o = resolve({ wisp: { ports: [443, '8000-9000'], caps: { total: 16 } }, grants: [{ peer: POD_A, scopes: [TCP], wisp: { ports: [443], caps: { perClient: 4 } } }, { peer: POD_B, scopes: ['egress:wisp:open', TCP] }] })
    assert.equal(o.wisp.ceiling.caps.total, 16)
    assert.deepEqual(o.wisp.perPeer.get(POD_A), { ports: [443], caps: { perClient: 4 } })
    assert.deepEqual(o.grants[0].wisp.ports, [[443, 443]])
    assert.equal(o.wisp.perPeer.get(POD_B), true)
  })

  it('refused with a sentence: a bad block, caps.total in a grant, a who-field, a non-public address class, an opt-in twice', () => {
    refuses({ wisp: { ports: ['443-80'] }, grants: [{ peer: POD_A, scopes: [TCP], wisp: true }] }, /LOW below HIGH/)
    refuses({ grants: [{ peer: POD_A, scopes: [TCP], wisp: { caps: { total: 4 } } }] }, /caps\.total/)
    refuses({ grants: [{ peer: POD_A, scopes: [TCP], wisp: { allowedKeys: [] } }] }, /names nobody/)
    refuses({ wisp: { addresses: ['private'] }, grants: [{ peer: POD_A, scopes: [TCP], wisp: true }] }, /public/)
    refuses({ grants: [{ peer: POD_A, scopes: [TCP], wisp: 'yes' }] }, /wisp/)
    refuses({ grants: [{ peer: POD_A, scopes: [TCP], wisp: true }, { peer: POD_A, scopes: ['egress:dns:pkg.test:resolve'], wisp: true }] }, /two grants/)
    assert.throws(() => parseArgv(['--wisp']), UsageError)
  })

  it('USAGE says what Wisp is, that it is off unless the file says so, and what the provider sees', () => {
    assert.match(USAGE, /egress:wisp:open/)
    assert.match(USAGE, /Wisp \(off unless the config file says so\)/)
    assert.match(USAGE, /sees, and could alter, what is not encrypted/)
  })
})

describe('the dry run says what Wisp allows', () => {
  it('per peer: the caps, the ports, UDP, public only, the TCP grants each stream needs, and what the provider sees', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'bm-egress-wisp-cli-'))
    temps.push(dir)
    const file = path.join(dir, 'grants.json')
    await writeFile(file, JSON.stringify({ wisp: { ports: [443] }, grants: [{ peer: POD_A, scopes: [TCP], wisp: { caps: { perClient: 4, idleTimeout: 120 } } }, { peer: POD_B, scopes: ['egress:wisp:open'] }] }))
    const out = []
    const err = []
    assert.equal(await main(['--dry-run', '--config', file], { stdout: { write: (s) => out.push(s) }, stderr: { write: (s) => err.push(s) } }), 0, err.join(''))
    const all = out.join('')
    assert.match(all, /may open Wisp sessions \(at most 4 streams, 1024 MiB per session, 8 to one address, closed after 2 minutes idle\); ports 443; UDP off; public addresses only\./)
    assert.match(all, /each Wisp stream needs a TCP grant: pkg\.test:443\./)
    assert.match(all, /each Wisp stream needs a TCP grant: none is given, so no stream can open\./)
    assert.match(all, /This machine sees, and could alter, what is not encrypted inside those streams, and learns every destination\./)
    assert.match(all, /Wisp: on for 2 peers; ceiling: ports 443, UDP off, at most 128 streams in all/)
    const lines = describeGrants(resolve({ grants: [{ peer: POD_A, scopes: [TCP] }] }))
    assert.ok(!lines.some((l) => /Wisp/.test(l)), 'no Wisp sentence for a peer without the opt-in')
  })
})

describe('main serves Wisp from grants.json', () => {
  it('the opted-in peer opens a session and moves data; the provider got the ceiling, the peer\'s block and the opt-in scope', async () => {
    const pods = await threePods()
    cleanups.push(() => pods.teardown())
    const tcp = await echoOrigin()
    cleanups.push(() => tcp.close())
    const net = simNetwork({ names: { 'pkg.test': [PUBLIC] }, origins: { [`${PUBLIC}:443`]: tcp.port } })
    const dir = await mkdtemp(path.join(tmpdir(), 'bm-egress-wisp-cli-'))
    temps.push(dir)
    const file = path.join(dir, 'grants.json')
    await writeFile(file, JSON.stringify({ signaling: SIGNAL, wisp: { ports: [443] }, grants: [{ peer: pods.consumer.podId, scopes: [TCP], wisp: { caps: { perClient: 2 } } }] }))
    const out = []
    const err = []
    const code = await main(['--config', file], {
      stdout: { write: (s) => out.push(s) }, stderr: { write: (s) => err.push(s) }, process: { once() {}, exit() {} },
      dialer: () => ({ dial: net.dial, resolve: net.resolve, exchange: createExchange({}) }),
      startNode: async () => ({ podId: pods.provider.podId, created: false, service: pods.p, registry: pods.provider.registry, close: async () => {} }),
    })
    assert.equal(code, null, err.join(''))
    const link = await connectEgress(pods.c, pods.provider.podId)
    cleanups.push(() => link.close())
    const socket = await link.wisp()
    cleanups.push(() => socket.close())
    const c = wispClient(socket)
    await c.ready
    const s = c.connect('pkg.test', 443)
    s.send('through the cli')
    await s.until((x) => x.text() === 'through the cli', 'the echo')
    await until(() => out.join('').includes('egress-wisp-open'), 'the session to be printed')
    assert.match(out.join(''), / egress-open .*form=wisp/)
  })
})

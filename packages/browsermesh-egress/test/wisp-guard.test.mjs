// The guard over wsh's shared core (`createCoreWispGuard`) against the guard it takes over from (`createWispGuard`): the same
// requests, the same answers. Every case states what it expects and runs on both; where they differ on purpose, the case says so.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import * as core from '@johnhenry/wsh/wisp'
import { classifyAddress, resolveChecked } from '@johnhenry/wsh/address-guard'
import { createWispGuard } from '../src/wisp-guard.mjs'
import { createCoreWispGuard, createWispRules } from '../src/wisp-core.mjs'

const PEER = `${'p'.repeat(42)}A`
const OTHER = `${'q'.repeat(42)}A`
const PUBLIC = '93.184.216.34'
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms))

const NAMES = {
  'a.test': [PUBLIC], 'b.test': [PUBLIC], 'c.test': ['93.184.216.35'], 'lan.test': ['10.0.0.5'], 'loop.test': ['127.0.0.1'], 'meta.test': ['169.254.169.254'],
  'cgnat.test': ['100.64.0.1'], 'mixed.test': [PUBLIC, '10.0.0.5'], 'ula.test': ['fd00::1'], 'mapped.test': ['::ffff:10.0.0.5'], 'nat64.test': ['64:ff9b::7f00:1'],
  'v6.test': ['2606:2800:220:1::1'], 'zero.test': ['0.0.0.0'], 'multicast.test': ['224.0.0.1'],
}
const coded = (code) => Object.assign(new Error(code), { code })

/** A destination socket that records what became of it. */
const fakeSocket = () => ({ destroyed: false, destroy() { this.destroyed = true }, close() { this.destroyed = true } })

/** A guard of each kind with the same rules, network and hooks. `dials` and `events` are what it did. */
function make(kind, { rules = {}, blocks = {}, grants = () => ({ ok: true, via: 'exact' }), dial, udp = true, ...options } = {}) {
  const dials = []; const events = []; const sockets = []
  const reach = async ({ host, port, wide, signal, timeoutMs }) => {
    dials.push({ host, port, wide })
    if (dial) return dial({ host, port, signal, timeoutMs, socket: () => { const s = fakeSocket(); sockets.push(s); return s } })
    const [chosen] = await resolveChecked(host, { refuseMixed: true, lookup: async (n) => { if (!NAMES[n]) throw coded('ENOTFOUND'); return NAMES[n] } })
    const socket = fakeSocket()
    sockets.push(socket)
    return { socket, address: chosen.address, class: chosen.class }
  }
  const policies = createWispRules({ rules, where: 'test', core: kind === 'core' ? core : undefined })
  const common = {
    policies, rules: policies.ceiling, dial: reach, dialUdp: udp ? reach : undefined, classifyAddress, blockedPorts: [25, 465, 587, 4444], blockedUdpPorts: [53],
    authorizeDestination: async (d) => grants(d), onEvent: (e) => events.push(e), connectTimeoutMs: 200, ...options,
  }
  const guard = kind === 'core' ? createCoreWispGuard(core, common) : createWispGuard(common)
  const open = (peer = PEER, o = {}) => {
    const a = guard.admit(peer, { rules: policies.forPeer(blocks[peer] ?? true) })
    assert.equal(a.ok, true)
    return a.client.openConnection(o)
  }
  return { guard, open, dials, events, sockets, blocks }
}
/** What one CONNECT came to: `open`, or the reason and the close code. */
const attempt = async (conn, host, port = 443, type = 'tcp', extra = {}) => {
  try { const s = await conn.openStream({ type, host, port, ...extra }); return Object.assign(s, { outcome: 'open' }) } catch (e) { return { outcome: `${e.reason} 0x${e.closeCode?.toString(16)}` } }
}
const KINDS = ['egress', 'core']
const onBoth = (name, fn) => { for (const kind of KINDS) it(`${name} (${kind})`, () => fn(kind)) }

describe('where a stream may go', () => {
  // host, port, type, expected; `core:` where the core's own answer is another refusal
  const CASES = [
    ['a.test', 443, 'tcp', 'open'], [PUBLIC, 443, 'tcp', 'open'], ['v6.test', 443, 'tcp', 'open'],
    ...['lan.test', 'loop.test', 'meta.test', 'cgnat.test', 'mixed.test', 'ula.test', 'mapped.test', 'nat64.test', 'zero.test', 'multicast.test', '10.0.0.5', '127.0.0.1', '169.254.169.254', '192.168.1.1', '172.16.0.1', '0.0.0.0', '100.64.0.1', '224.0.0.1', '255.255.255.255'].map((h) => [h, 443, 'tcp', 'address-refused 0x48']),
    ...['::1', '[::1]', '::ffff:127.0.0.1', '[2606:2800:220:1::1]', '127.1', '0x7f.1', '0x7f000001', '2130706433', '017.0.0.1', '010.0.0.5', '127.0.0.1.', 'A.TEST', 'a.test.', 'a..test', '.a.test', '', ' a.test', 'a.test ', 'a test', 'a.test:80', 'user@a.test', 'a.test/x', 'x'.repeat(254), 'é.test', 'a.test\0.lan', '-a.test'].map((h) => [h, 443, 'tcp', 'invalid-host 0x41']),
    [undefined, 443, 'tcp', 'invalid-host 0x41'], [{}, 443, 'tcp', 'invalid-host 0x41'],
    ['gone.test', 443, 'tcp', 'name-not-found 0x42'],
    ...[25, 465, 587].flatMap((p) => [['a.test', p, 'tcp', 'mail-port 0x48'], ['a.test', p, 'udp', 'mail-port 0x48']]),
    ['a.test', 4444, 'tcp', 'port-blocked 0x48'], ['a.test', 53, 'udp', 'port-blocked 0x48'], ['a.test', 53, 'tcp', 'open'], ['a.test', 4444, 'udp', 'open'],
    ['a.test', 9999, 'tcp', 'port-refused 0x48'], ['a.test', 9999, 'udp', 'port-refused 0x48'],
    ...[0, -1, 65536, 1.5, NaN, '443', null].map((p) => ['a.test', p, 'tcp', 'invalid-host 0x41', { core: 'port-refused 0x48' }]),
  ]
  onBoth('each of a hundred destinations is let through or refused with this reason and code', async (kind) => {
    const { open, dials } = make(kind, { rules: { ports: ['1-600', 4444], udp: true, caps: { perHost: 1000, streamsPerConnection: 1000, perClient: 1000 } } })
    const conn = open()
    for (const [host, port, type, expected, other] of CASES) {
      const s = await attempt(conn, host, port, type)
      assert.equal(s.outcome, other?.[kind] ?? expected, JSON.stringify([host, port, type]))
      s.release?.('closed')
    }
    assert.ok(dials.every((d) => d.wide === true), 'public addresses only, always')
  })

  onBoth('a request refused by a port, a host or the grant costs no lookup and no dial', async (kind) => {
    const { open, dials } = make(kind, { grants: ({ host }) => (host === 'a.test' ? { ok: true } : { reason: 'no-grant', egressCode: 'no-grant' }) })
    const conn = open()
    assert.equal((await attempt(conn, 'a.test', 22)).outcome, 'port-refused 0x48')
    assert.equal((await attempt(conn, '::1')).outcome, 'invalid-host 0x41')
    assert.equal((await attempt(conn, 'b.test')).outcome, 'no-grant 0x48')
    assert.equal((await attempt(conn, 'a.test', 443, 'udp')).outcome, 'udp-off 0x48')
    assert.deepEqual(dials, [])
  })

  onBoth('a hook that throws, or answers something that is not a yes, refuses', async (kind) => {
    for (const answer of [() => { throw new Error('no') }, () => undefined, () => false, () => 1, () => ({}), () => ({ ok: 'yes' })]) {
      const { open, dials } = make(kind, { grants: answer })
      assert.equal((await attempt(open(), 'a.test')).outcome, 'no-grant 0x48')
      assert.deepEqual(dials, [])
    }
  })

  onBoth('after a stream to a public address, one to a private address (where a redirect would send the client) is refused and the first goes on', async (kind) => {
    const { open } = make(kind)
    const conn = open()
    const s = await attempt(conn, 'a.test')
    for (const h of ['127.0.0.1', 'lan.test', 'meta.test', 'nat64.test']) assert.equal((await attempt(conn, h)).outcome, 'address-refused 0x48', h)
    assert.equal(s.account('down', 10), true)
  })

  onBoth('what the dial says it reached is judged again, and a socket that is refused is closed', async (kind) => {
    for (const [address, cls, expected] of [
      ['64:ff9b::7f00:1', 'public', 'address-refused 0x48'], ['127.0.0.1', 'public', 'address-refused 0x48'], ['::ffff:10.0.0.1', 'public', 'address-refused 0x48'],
      [PUBLIC, 'private', 'address-refused 0x48'], [PUBLIC, undefined, 'address-refused 0x48'], [PUBLIC, 'public', 'open'],
    ]) {
      const { open, sockets } = make(kind, { dial: async ({ socket }) => ({ socket: socket(), address, class: cls }) })
      const s = await attempt(open(), 'a.test')
      assert.equal(s.outcome, expected, `${address} ${cls}`)
      assert.equal(sockets[0].destroyed, expected !== 'open')
    }
  })

  it('a dial that does not say which address it reached is refused by the core; the old guard took its word for the class', async () => {
    const dial = async ({ socket }) => ({ socket: socket(), class: 'public' })
    assert.equal((await attempt(make('egress', { dial }).open(), 'a.test')).outcome, 'open')
    const strict = make('core', { dial })
    assert.equal((await attempt(strict.open(), 'a.test')).outcome, 'unreachable 0x42')
    assert.equal(strict.sockets[0].destroyed, true)
  })

  it('an embedder\'s classifier can only narrow: the core judges the address whatever it answers', async () => {
    const dial = async ({ socket }) => ({ socket: socket(), address: '127.0.0.1', class: 'public' })
    assert.equal((await attempt(make('core', { dial, classifyAddress: () => 'public' }).open(), 'a.test')).outcome, 'address-refused 0x48')
    for (const no of [() => 'mine', () => undefined, () => { throw new Error('x') }]) assert.equal((await attempt(make('core', { classifyAddress: no }).open(), 'a.test')).outcome, 'address-refused 0x48')
  })

  onBoth('each way a dial fails has its reason and code, and frees what the stream held', async (kind) => {
    const { open, guard } = make(kind, { rules: { caps: { total: 1, perClient: 1 } }, dial: async ({ host }) => { throw coded(host.split('.')[0].toUpperCase().replaceAll('-', '_')) } })
    const conn = open()
    for (const [code, expected] of [
      ['name-not-found', 'name-not-found 0x42'], ['enotfound', 'name-not-found 0x42'], ['lookup-failed', 'lookup-failed 0x42'], ['eai-again', 'lookup-failed 0x42'],
      ['connection-refused', 'connect-refused 0x44'], ['econnrefused', 'connect-refused 0x44'], ['timeout', 'timeout 0x43'], ['etimedout', 'timeout 0x43'],
      ['unreachable', 'unreachable 0x42'], ['ehostunreach', 'unreachable 0x42'], ['enetunreach', 'unreachable 0x42'], ['address-refused', 'address-refused 0x48'], ['econnreset', 'connect-failed 0x3'], ['anything', 'connect-failed 0x3'],
    ]) assert.equal((await attempt(conn, `${code}.test`)).outcome, expected, code)
    assert.equal(guard.counters().streams.open, 0)
  })
})

describe('caps and budgets', () => {
  const caps = (c, more = {}) => ({ rules: { caps: c }, ...more })

  onBoth('streams opened at once cannot pass a cap together, and a stream that ends gives its place back', async (kind) => {
    for (const [cap, reason] of [['streamsPerConnection', 'cap-per-connection'], ['perClient', 'cap-per-client'], ['total', 'cap-total'], ['perHost', 'cap-per-host']]) {
      const { open } = make(kind, caps({ [cap]: 3 }))
      const conn = open()
      const all = await Promise.all(Array.from({ length: 10 }, () => attempt(conn, 'a.test')))
      assert.equal(all.filter((s) => s.outcome === 'open').length, 3, cap)
      assert.equal(all.filter((s) => s.outcome === `${reason} 0x49`).length, 7, cap)
      const s = all.find((x) => x.outcome === 'open')
      s.release('closed'); s.release('closed')
      assert.equal((await attempt(conn, 'a.test')).outcome, 'open', cap)
      assert.equal((await attempt(conn, 'a.test')).outcome, `${reason} 0x49`, cap)
    }
  })

  onBoth('perClient counts a peer over its sessions, also after a session went; total counts every peer; streamsPerConnection only its session', async (kind) => {
    const { open } = make(kind, caps({ perClient: 3, total: 4, streamsPerConnection: 2 }))
    const one = open(); const two = open(); const other = open(OTHER)
    const s = await attempt(one, 'a.test'); await attempt(one, 'a.test')
    assert.equal((await attempt(one, 'a.test')).outcome, 'cap-per-connection 0x49')
    assert.equal((await attempt(two, 'a.test')).outcome, 'open')
    assert.equal((await attempt(two, 'a.test')).outcome, 'cap-per-client 0x49')
    assert.equal((await attempt(other, 'a.test')).outcome, 'open')
    assert.equal((await attempt(other, 'a.test')).outcome, 'cap-total 0x49')
    assert.equal(s.ended, kind === 'core' ? undefined : false)
    one.end('consumer-left')
    assert.equal((await attempt(other, 'a.test')).outcome, 'open')
    assert.equal((await attempt(open(), 'a.test')).outcome, 'open')
  })

  onBoth('a stream still being opened when its session ends keeps its place until the dial is over, and its socket is closed', async (kind) => {
    let go
    const gate = new Promise((r) => { go = r })
    const { open, sockets, guard } = make(kind, caps({ perClient: 1 }, { dial: async ({ socket }) => { await gate; return { socket: socket(), address: PUBLIC, class: 'public' } } }))
    const conn = open()
    const pending = attempt(conn, 'a.test')
    await tick()
    conn.end('consumer-left')
    const again = open()
    assert.equal((await attempt(again, 'a.test')).outcome, 'cap-per-client 0x49', 'a new session does not get past the cap')
    go()
    assert.equal((await pending).outcome, 'killed 0x48')
    assert.equal(sockets[0].destroyed, true)
    assert.equal((await attempt(again, 'a.test')).outcome, 'open')
    assert.equal(guard.counters().streams.open, 1)
  })

  onBoth('bytesPerConnection counts both directions of all of a session\'s streams, ends every one 0x49 and the session', async (kind) => {
    const { open, events } = make(kind, caps({ bytesPerConnection: 1000 }))
    let ended = null
    const conn = open(PEER, { onEnd: (r) => { ended = r } })
    const codes = []
    const onEnd = (reason, code) => codes.push(`${reason} ${code}`)
    const a = await attempt(conn, 'a.test', 443, 'tcp', { onEnd }); const b = await attempt(conn, 'a.test', 443, 'tcp', { onEnd })
    assert.equal(a.account('up', 600), true)
    assert.equal(b.account('down', 400), true)
    assert.equal(ended, null)
    assert.equal(b.account('down', 1), false)
    assert.equal(ended, 'cap-bytes-per-connection')
    assert.deepEqual(codes, ['cap-bytes-per-connection 73', 'cap-bytes-per-connection 73'])
    assert.equal(a.account('up', 1), false)
    assert.equal(events.filter((e) => e.event === 'end').length, 2)
  })

  onBoth('egress\'s budgets: a refusal, a byte budget, a time budget, and what they hold freed exactly once', async (kind) => {
    const held = { now: 0, released: 0 }
    let left = 1; let endIt
    const reserve = ({ client, grant, context }) => {
      assert.equal(client, PEER); assert.equal(grant.via, 'exact'); assert.equal(context, 'ctx')
      if (left <= 0) return { reason: 'budget', egressCode: 'budget-exceeded', budget: 'connections-per-consumer' }
      left -= 1; held.now += 1
      let bytes = 0
      return { release() { left += 1; held.now -= 1; held.released += 1 }, account: (_, n) => { bytes += n; return bytes > 100 ? 'byte-budget' : true }, opened: (end) => { endIt = end } }
    }
    const { open, events } = make(kind, { reserve })
    const conn = open(PEER, { context: 'ctx' })
    const seen = []
    const onEnd = (reason, code) => seen.push(`${reason} ${code}`)
    const s = await attempt(conn, 'a.test', 443, 'tcp', { onEnd })
    assert.equal((await attempt(conn, 'a.test')).outcome, 'budget 0x49')
    const no = events.find((e) => e.event === 'refused')
    assert.deepEqual([no.egressCode, no.budget], ['budget-exceeded', 'connections-per-consumer'])
    assert.equal(s.account('up', 100), true)
    assert.equal(s.account('down', 1), false)
    s.release('closed')
    assert.deepEqual([held, seen], [{ now: 0, released: 1 }, ['byte-budget 73']])
    await attempt(conn, 'a.test', 443, 'tcp', { onEnd })
    endIt('time-budget'); endIt('time-budget')
    assert.deepEqual([held, seen], [{ now: 0, released: 2 }, ['byte-budget 73', 'time-budget 73']])
    assert.equal((await attempt(conn, 'gone.test')).outcome, 'name-not-found 0x42')
    assert.deepEqual(held, { now: 0, released: 3 })
    const end = events.filter((e) => e.event === 'end')
    assert.deepEqual(end.map((e) => [e.reason, e.bytesUp, e.bytesDown]), [['byte-budget', 100, 1], ['time-budget', 0, 0]])
  })

  onBoth('a dial that does not answer is given up 0x43 after connectTimeoutMs, told to stop, and holds nothing', async (kind) => {
    let signal
    const { open, guard } = make(kind, { connectTimeoutMs: 50, dial: ({ signal: s }) => { signal = s; return new Promise(() => {}) } })
    assert.equal((await attempt(open(), 'a.test')).outcome, 'timeout 0x43')
    assert.equal(signal.aborted, true)
    assert.equal(guard.counters().streams.open, 0)
  })

  it('a socket that comes after the timeout is closed by the core (the old guard left it open)', async () => {
    const { open, sockets } = make('core', { connectTimeoutMs: 20, dial: async ({ socket }) => { await tick(60); return { socket: socket(), address: PUBLIC, class: 'public' } } })
    assert.equal((await attempt(open(), 'a.test')).outcome, 'timeout 0x43')
    await tick(80)
    assert.equal(sockets[0].destroyed, true)
  })

  onBoth('the idle cut: 0x47 for the stream, then the session, a full idleTimeout after its last stream', async (kind) => {
    const { open } = make(kind, caps({ idleTimeout: 1 }))
    let sessionEnd = 0
    const conn = open(PEER, { onEnd: (r) => { assert.equal(r, 'idle'); sessionEnd = performance.now() } })
    const t0 = performance.now()
    const cut = await new Promise((resolve) => attempt(conn, 'a.test', 443, 'tcp', { onEnd: (reason, code) => resolve([reason, code, performance.now()]) }))
    assert.deepEqual(cut.slice(0, 2), ['idle', 0x47])
    assert.ok(cut[2] - t0 >= 950, `${cut[2] - t0} ms`)
    await tick(700)
    assert.equal(sessionEnd, 0)
    await tick(1000)
    assert.ok(sessionEnd - cut[2] >= 950, `${sessionEnd - cut[2]} ms`)
  })
})

describe('revocation and the kill switch', () => {
  onBoth('a revoked grant ends its streams 0x48 in the middle of a transfer: no byte is taken after, the others go on', async (kind) => {
    let live = true
    const { open, guard, events } = make(kind, { grants: ({ host }) => ({ ok: true, via: 'exact', still: host === 'a.test' ? () => live : () => true }) })
    const conn = open()
    const seen = []
    const a = await attempt(conn, 'a.test', 443, 'tcp', { onEnd: (reason, code) => seen.push(`${reason} ${code}`) })
    const b = await attempt(conn, 'b.test')
    assert.equal(a.account('down', 50), true)
    live = false
    guard.endStreams((s) => s.conn.client === PEER && s.grant?.still && !s.grant.still(), 'revoked')
    assert.deepEqual(seen, ['revoked 72'])
    assert.equal(a.account('down', 50), false)
    assert.equal(a.account('up', 50), false)
    assert.equal(b.account('up', 50), true)
    const end = events.find((e) => e.event === 'end')
    assert.deepEqual([end.reason, end.bytesDown, end.host], ['revoked', 50, 'a.test'])
    assert.equal(guard.streams().length, 1)
    guard.endStreams(() => { throw new Error('the registry failed') }, 'revoked')
    assert.equal(guard.streams().length, 0, 'a question that fails is a no')
  })

  onBoth('the kill switch ends all of every peer, refuses what comes after, and a dial under way opens nothing', async (kind) => {
    let go
    const gate = new Promise((r) => { go = r })
    const { open, guard, sockets } = make(kind, { dial: async ({ host, socket }) => { if (host === 'c.test') await gate; return { socket: socket(), address: PUBLIC, class: 'public' } } })
    const ends = []
    const one = open(PEER, { onEnd: (r) => ends.push(r) }); const two = open(OTHER, { onEnd: (r) => ends.push(r) })
    const s = await attempt(one, 'a.test'); await attempt(two, 'a.test')
    const pending = attempt(two, 'c.test')
    await tick()
    guard.kill()
    assert.deepEqual(ends, ['killed', 'killed'])
    assert.equal(s.account('down', 1), false)
    go()
    assert.equal((await pending).outcome, 'killed 0x48')
    assert.equal(sockets.at(-1).destroyed, true)
    assert.equal((await attempt(one, 'a.test')).outcome, 'killed 0x48')
    assert.deepEqual(guard.admit(PEER), { ok: false, reason: 'killed' })
    assert.deepEqual([guard.killed, guard.counters().streams.open, guard.counters().connections.open], [true, 0, 0])
  })
})

describe('what rulesFor answers changes between two sessions of a peer', () => {
  onBoth('each session keeps the ports and UDP it was opened with', async (kind) => {
    const { open, blocks } = make(kind, { rules: { ports: [80, 443], udp: true } })
    blocks[PEER] = { ports: [443], udp: false }
    const first = open()
    delete blocks[PEER]
    const second = open()
    assert.equal((await attempt(first, 'a.test', 80)).outcome, 'port-refused 0x48')
    assert.equal((await attempt(first, 'a.test', 443, 'udp')).outcome, 'udp-off 0x48')
    assert.equal((await attempt(second, 'a.test', 80)).outcome, 'open')
    assert.equal((await attempt(second, 'a.test', 443, 'udp')).outcome, 'open')
  })

  it('caps are those of the newest session (the old guard kept each session\'s): tightened, they bind the older one too', async () => {
    const { open, blocks } = make('core', {})
    const first = open()
    await attempt(first, 'a.test'); await attempt(first, 'a.test')
    blocks[PEER] = { caps: { perClient: 2 } }
    open()
    assert.equal((await attempt(first, 'a.test')).outcome, 'cap-per-client 0x49')
  })
})

describe('4000 random steps', () => {
  it('two peers opening, moving bytes, closing, being revoked: both guards answer every step alike and end with the same counters', async () => {
    let seed = 1
    const rnd = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n }
    const revoked = new Set()
    const setup = { rules: { ports: ['80-90', 443], udp: true, caps: { perClient: 5, total: 6, streamsPerConnection: 3, perHost: 3, bytesPerConnection: 5000 } }, blocks: { [OTHER]: { ports: [443], udp: false, caps: { perClient: 3 } } } }
    const sides = KINDS.map((kind) => {
      const m = make(kind, { ...setup, grants: ({ host, port }) => (host === 'c.test' && port === 80 ? { reason: 'no-grant', egressCode: 'no-grant' } : { ok: true, still: () => !revoked.has(host) }) })
      return { ...m, conns: new Map(), streams: new Map(), told: [] }
    })
    const seen = {}
    let id = 0
    for (let i = 0; i < 4000; i++) {
      const op = rnd(12); const slot = rnd(4); const peer = slot < 2 ? PEER : OTHER
      const pick = rnd(1e6)
      const req = [['a.test', 'b.test', 'c.test', 'lan.test', 'loop.test', PUBLIC, '10.0.0.5', 'gone.test', 'A.test'][rnd(9)], [80, 85, 443, 443, 443, 25, 22][rnd(7)], rnd(5) ? 'tcp' : 'udp']
      const n = rnd(900)
      const answers = []
      id += 1
      for (const side of sides) {
        side.told.length = 0
        const { conns, streams } = side
        const live = [...streams.keys()]
        const key = live[pick % (live.length || 1)]
        let answer = 'nothing'
        if (op < 5) {
          if (!conns.has(slot)) conns.set(slot, side.open(peer, { onEnd: (r) => { side.told.push(`session ${slot} ${r}`); conns.delete(slot) } }))
          const mine = id
          const s = await attempt(conns.get(slot), ...req, { onEnd: (r, c) => { side.told.push(`${mine} ${r} ${c}`); streams.delete(mine) } })
          if (s.outcome === 'open') streams.set(mine, s)
          answer = s.outcome
        } else if (op < 9) answer = streams.get(key)?.account(n % 2 ? 'up' : 'down', n)
        else if (op === 9) { streams.get(key)?.release('closed'); streams.delete(key); answer = key }
        else if (op === 10 && n < 200) {
          revoked.add(req[0])
          side.guard.endStreams((s) => !s.grant.still(), 'revoked')
          revoked.delete(req[0])
        } else if (op === 11 && n < 200) { conns.get(slot)?.end('consumer-left'); answer = 'left' }
        // An ended stream is told once; the order among one session's streams is each guard's own. For a session its owner ends
        // the old guard says 0x01 and the core 0x48: the client has left, or the session closes its carrier without a word.
        const told = side.told.map((t) => t.replace(/ consumer-left (1|72)$/, ' consumer-left')).sort()
        answers.push(JSON.stringify([answer, told, [...streams.keys()].sort()]))
      }
      assert.equal(answers[1], answers[0], `step ${i}, op ${op}`)
      seen[JSON.parse(answers[0])[0]] = true
    }
    for (const r of ['open', 'cap-per-client 0x49', 'cap-total 0x49', 'cap-per-connection 0x49', 'cap-per-host 0x49', 'address-refused 0x48', 'port-refused 0x48', 'mail-port 0x48', 'udp-off 0x48', 'no-grant 0x48', 'name-not-found 0x42', 'invalid-host 0x41', 'false']) assert.ok(seen[r], `the run never came to ${r}`)
    const [own, shared] = sides.map((s) => s.guard.counters())
    delete own.bytes; delete shared.bytes // the old guard also counted the chunk that broke the cap, which nobody was sent
    for (const c of [own, shared]) for (const p of Object.values(c.perClient)) { delete p.bytesUp; delete p.bytesDown }
    assert.deepEqual(shared, own)
    // and the same record of every stream that ended
    const ends = sides.map((s) => s.events.filter((e) => e.event === 'end').map((e) => [e.client, e.type, e.host, e.port, e.address, e.reason].join(' ')).sort())
    assert.deepEqual(ends[1], ends[0])
    const refusals = sides.map((s) => s.events.filter((e) => e.event === 'refused').map(({ at, address, ...e }) => e))
    assert.deepEqual(refusals[1], refusals[0])
  })
})

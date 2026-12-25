// The guard over wsh's shared core (`createCoreWispGuard`): what each request comes to, with the reason and the close code.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import * as core from '@johnhenry/wsh/wisp'
import { classifyAddress, resolveChecked } from '@johnhenry/wsh/address-guard'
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

/** A guard over a made-up network. `dials` and `events` are what it did. */
function make({ rules = {}, blocks = {}, grants = () => ({ ok: true, via: 'exact' }), dial, udp = true, ...options } = {}) {
  const dials = []; const events = []; const sockets = []
  const reach = async ({ host, port, wide, signal, timeoutMs }) => {
    dials.push({ host, port, wide })
    if (dial) return dial({ host, port, signal, timeoutMs, socket: () => { const s = fakeSocket(); sockets.push(s); return s } })
    const [chosen] = await resolveChecked(host, { refuseMixed: true, lookup: async (n) => { if (!NAMES[n]) throw coded('ENOTFOUND'); return NAMES[n] } })
    const socket = fakeSocket()
    sockets.push(socket)
    return { socket, address: chosen.address, class: chosen.class }
  }
  const policies = createWispRules({ rules, where: 'test', core })
  const guard = createCoreWispGuard(core, {
    policies, dial: reach, dialUdp: udp ? reach : undefined, classifyAddress, blockedPorts: [25, 465, 587, 4444], blockedUdpPorts: [53],
    authorizeDestination: async (d) => grants(d), onEvent: (e) => events.push(e), connectTimeoutMs: 200, ...options,
  })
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

describe('where a stream may go', () => {
  // host, port, type, expected
  const CASES = [
    ['a.test', 443, 'tcp', 'open'], [PUBLIC, 443, 'tcp', 'open'], ['v6.test', 443, 'tcp', 'open'],
    ...['lan.test', 'loop.test', 'meta.test', 'cgnat.test', 'mixed.test', 'ula.test', 'mapped.test', 'nat64.test', 'zero.test', 'multicast.test', '10.0.0.5', '127.0.0.1', '169.254.169.254', '192.168.1.1', '172.16.0.1', '0.0.0.0', '100.64.0.1', '224.0.0.1', '255.255.255.255'].map((h) => [h, 443, 'tcp', 'address-refused 0x48']),
    ...['::1', '[::1]', '::ffff:127.0.0.1', '[2606:2800:220:1::1]', '127.1', '0x7f.1', '0x7f000001', '2130706433', '017.0.0.1', '010.0.0.5', '127.0.0.1.', 'A.TEST', 'a.test.', 'a..test', '.a.test', '', ' a.test', 'a.test ', 'a test', 'a.test:80', 'user@a.test', 'a.test/x', 'x'.repeat(254), 'é.test', 'a.test\0.lan', '-a.test'].map((h) => [h, 443, 'tcp', 'invalid-host 0x41']),
    [undefined, 443, 'tcp', 'invalid-host 0x41'], [{}, 443, 'tcp', 'invalid-host 0x41'],
    ['gone.test', 443, 'tcp', 'name-not-found 0x42'],
    ...[25, 465, 587].flatMap((p) => [['a.test', p, 'tcp', 'mail-port 0x48'], ['a.test', p, 'udp', 'mail-port 0x48']]),
    ['a.test', 4444, 'tcp', 'port-blocked 0x48'], ['a.test', 53, 'udp', 'port-blocked 0x48'], ['a.test', 53, 'tcp', 'open'], ['a.test', 4444, 'udp', 'open'],
    ['a.test', 9999, 'tcp', 'port-refused 0x48'], ['a.test', 9999, 'udp', 'port-refused 0x48'],
    ...[0, -1, 65536, 1.5, NaN, '443', null].map((p) => ['a.test', p, 'tcp', 'port-refused 0x48']),
  ]
  it('each destination is let through or refused with this reason and code', async () => {
    const { open, dials } = make({ rules: { ports: ['1-600', 4444], udp: true, caps: { perHost: 1000, streamsPerConnection: 1000, perClient: 1000 } } })
    const conn = open()
    for (const [host, port, type, expected] of CASES) {
      const s = await attempt(conn, host, port, type)
      assert.equal(s.outcome, expected, JSON.stringify([host, port, type]))
      s.release?.('closed')
    }
    assert.ok(dials.every((d) => d.wide === true), 'public addresses only, always')
  })

  it('a request refused by a port, a host or the grant costs no lookup and no dial', async () => {
    const { open, dials } = make({ grants: ({ host }) => (host === 'a.test' ? { ok: true } : { reason: 'no-grant', egressCode: 'no-grant' }) })
    const conn = open()
    assert.equal((await attempt(conn, 'a.test', 22)).outcome, 'port-refused 0x48')
    assert.equal((await attempt(conn, '::1')).outcome, 'invalid-host 0x41')
    assert.equal((await attempt(conn, 'b.test')).outcome, 'no-grant 0x48')
    assert.equal((await attempt(conn, 'a.test', 443, 'udp')).outcome, 'udp-off 0x48')
    assert.deepEqual(dials, [])
  })

  it('a hook that throws, or answers something that is not a yes, refuses', async () => {
    for (const answer of [() => { throw new Error('no') }, () => undefined, () => false, () => 1, () => ({}), () => ({ ok: 'yes' })]) {
      const { open, dials } = make({ grants: answer })
      assert.equal((await attempt(open(), 'a.test')).outcome, 'no-grant 0x48')
      assert.deepEqual(dials, [])
    }
  })

  it('after a stream to a public address, one to a private address (where a redirect would send the client) is refused and the first goes on', async () => {
    const { open } = make()
    const conn = open()
    const s = await attempt(conn, 'a.test')
    for (const h of ['127.0.0.1', 'lan.test', 'meta.test', 'nat64.test']) assert.equal((await attempt(conn, h)).outcome, 'address-refused 0x48', h)
    assert.equal(s.account('down', 10), true)
  })

  it('what the dial says it reached is judged again, and a socket that is refused is closed', async () => {
    for (const [address, cls, expected] of [
      ['64:ff9b::7f00:1', 'public', 'address-refused 0x48'], ['127.0.0.1', 'public', 'address-refused 0x48'], ['::ffff:10.0.0.1', 'public', 'address-refused 0x48'],
      [PUBLIC, 'private', 'address-refused 0x48'], [PUBLIC, undefined, 'address-refused 0x48'], [PUBLIC, 'public', 'open'],
    ]) {
      const { open, sockets } = make({ dial: async ({ socket }) => ({ socket: socket(), address, class: cls }) })
      const s = await attempt(open(), 'a.test')
      assert.equal(s.outcome, expected, `${address} ${cls}`)
      assert.equal(sockets[0].destroyed, expected !== 'open')
    }
  })

  it('a dial that does not say which address it reached is refused, and its socket closed', async () => {
    const dial = async ({ socket }) => ({ socket: socket(), class: 'public' })
    const strict = make({ dial })
    assert.equal((await attempt(strict.open(), 'a.test')).outcome, 'unreachable 0x42')
    assert.equal(strict.sockets[0].destroyed, true)
  })

  it('an embedder\'s classifier can only narrow: the core judges the address whatever it answers', async () => {
    const dial = async ({ socket }) => ({ socket: socket(), address: '127.0.0.1', class: 'public' })
    assert.equal((await attempt(make({ dial, classifyAddress: () => 'public' }).open(), 'a.test')).outcome, 'address-refused 0x48')
    for (const no of [() => 'mine', () => undefined, () => { throw new Error('x') }]) assert.equal((await attempt(make({ classifyAddress: no }).open(), 'a.test')).outcome, 'address-refused 0x48')
  })

  it('each way a dial fails has its reason and code, and frees what the stream held', async () => {
    const { open, guard } = make({ rules: { caps: { total: 1, perClient: 1 } }, dial: async ({ host }) => { throw coded(host.split('.')[0].toUpperCase().replaceAll('-', '_')) } })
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

  it('streams opened at once cannot pass a cap together, and a stream that ends gives its place back', async () => {
    for (const [cap, reason] of [['streamsPerConnection', 'cap-per-connection'], ['perClient', 'cap-per-client'], ['total', 'cap-total'], ['perHost', 'cap-per-host']]) {
      const { open } = make(caps({ [cap]: 3 }))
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

  it('perClient counts a peer over its sessions, also after a session went; total counts every peer; streamsPerConnection only its session', async () => {
    const { open } = make(caps({ perClient: 3, total: 4, streamsPerConnection: 2 }))
    const one = open(); const two = open(); const other = open(OTHER)
    await attempt(one, 'a.test'); await attempt(one, 'a.test')
    assert.equal((await attempt(one, 'a.test')).outcome, 'cap-per-connection 0x49')
    assert.equal((await attempt(two, 'a.test')).outcome, 'open')
    assert.equal((await attempt(two, 'a.test')).outcome, 'cap-per-client 0x49')
    assert.equal((await attempt(other, 'a.test')).outcome, 'open')
    assert.equal((await attempt(other, 'a.test')).outcome, 'cap-total 0x49')
    one.end('consumer-left')
    assert.equal((await attempt(other, 'a.test')).outcome, 'open')
    assert.equal((await attempt(open(), 'a.test')).outcome, 'open')
  })

  it('a stream still being opened when its session ends keeps its place until the dial is over, and its socket is closed', async () => {
    let go
    const gate = new Promise((r) => { go = r })
    const { open, sockets, guard } = make(caps({ perClient: 1 }, { dial: async ({ socket }) => { await gate; return { socket: socket(), address: PUBLIC, class: 'public' } } }))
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

  it('bytesPerConnection counts both directions of all of a session\'s streams, ends every one 0x49 and the session', async () => {
    const { open, events, guard } = make(caps({ bytesPerConnection: 1000 }))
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
    // the chunk that broke the cap is in the record (and so in what the provider meters): the provider had read it
    assert.deepEqual(events.filter((e) => e.event === 'end').map((e) => [e.bytesUp, e.bytesDown]), [[600, 0], [0, 401]])
    assert.deepEqual(guard.counters().bytes, { up: 600, down: 401 })
  })

  it('egress\'s budgets: a refusal, a byte budget, a time budget, and what they hold freed exactly once', async () => {
    const held = { now: 0, released: 0 }
    let left = 1; let endIt
    const reserve = ({ client, grant, context }) => {
      assert.equal(client, PEER); assert.equal(grant.via, 'exact'); assert.equal(context, 'ctx')
      if (left <= 0) return { reason: 'budget', egressCode: 'budget-exceeded', budget: 'connections-per-consumer' }
      left -= 1; held.now += 1
      let bytes = 0
      return { release() { left += 1; held.now -= 1; held.released += 1 }, account: (_, n) => { bytes += n; return bytes > 100 ? 'byte-budget' : true }, opened: (end) => { endIt = end } }
    }
    const { open, events } = make({ reserve })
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

  it('a dial that does not answer is given up 0x43 after connectTimeoutMs, told to stop, and holds nothing', async () => {
    let signal
    const { open, guard } = make({ connectTimeoutMs: 50, dial: ({ signal: s }) => { signal = s; return new Promise(() => {}) } })
    assert.equal((await attempt(open(), 'a.test')).outcome, 'timeout 0x43')
    assert.equal(signal.aborted, true)
    assert.equal(guard.counters().streams.open, 0)
  })

  it('a socket that comes after the timeout is closed', async () => {
    const { open, sockets } = make({ connectTimeoutMs: 20, dial: async ({ socket }) => { await tick(60); return { socket: socket(), address: PUBLIC, class: 'public' } } })
    assert.equal((await attempt(open(), 'a.test')).outcome, 'timeout 0x43')
    await tick(80)
    assert.equal(sockets[0].destroyed, true)
  })

  it('the idle cut: 0x47 for the stream, then the session, a full idleTimeout after its last stream', async () => {
    const { open } = make(caps({ idleTimeout: 1 }))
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
  it('a revoked grant ends its streams 0x48 in the middle of a transfer: no byte is taken after, the others go on', async () => {
    let live = true
    const { open, guard, events } = make({ grants: ({ host }) => ({ ok: true, via: 'exact', still: host === 'a.test' ? () => live : () => true }) })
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

  it('the kill switch ends all of every peer, refuses what comes after, and a dial under way opens nothing', async () => {
    let go
    const gate = new Promise((r) => { go = r })
    const { open, guard, sockets } = make({ dial: async ({ host, socket }) => { if (host === 'c.test') await gate; return { socket: socket(), address: PUBLIC, class: 'public' } } })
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

describe('a peer that has gone', () => {
  it('its core guard is forgotten with its last session, or with the dial that outlived it, and made anew when it comes back', async () => {
    const made = []
    const counting = { ...core, createRelayGuard: (...args) => { made.push(1); return core.createRelayGuard(...args) } }
    let go
    const gate = new Promise((r) => { go = r })
    const policies = createWispRules({ rules: {}, where: 'test', core: counting })
    const dial = async ({ host }) => { if (host === 'c.test') await gate; return { socket: fakeSocket(), address: PUBLIC, class: 'public' } }
    const guard = createCoreWispGuard(counting, { policies, dial, classifyAddress, connectTimeoutMs: 5000 })
    const open = () => guard.admit(PEER, { rules: policies.forPeer(true) }).client.openConnection()
    const one = open(); const two = open()
    await attempt(one, 'a.test')
    one.end('consumer-left')
    open().end('consumer-left')
    assert.equal(made.length, 1, 'a session is still open')
    const pending = attempt(two, 'c.test')
    await tick()
    two.end('consumer-left')
    open().end('consumer-left')
    assert.equal(made.length, 1, 'a stream is still being opened, and counts against the caps')
    go()
    await pending
    open().end('consumer-left')
    assert.equal(made.length, 2)
    open().end('consumer-left')
    assert.equal(made.length, 3)
  })
})

describe('what rulesFor answers changes between two sessions of a peer', () => {
  it('each session keeps the ports and UDP it was opened with', async () => {
    const { open, blocks } = make({ rules: { ports: [80, 443], udp: true } })
    blocks[PEER] = { ports: [443], udp: false }
    const first = open()
    delete blocks[PEER]
    const second = open()
    assert.equal((await attempt(first, 'a.test', 80)).outcome, 'port-refused 0x48')
    assert.equal((await attempt(first, 'a.test', 443, 'udp')).outcome, 'udp-off 0x48')
    assert.equal((await attempt(second, 'a.test', 80)).outcome, 'open')
    assert.equal((await attempt(second, 'a.test', 443, 'udp')).outcome, 'open')
  })

  it('caps are those of the newest session: tightened, they bind the older one too', async () => {
    const { open, blocks } = make()
    const first = open()
    await attempt(first, 'a.test'); await attempt(first, 'a.test')
    blocks[PEER] = { caps: { perClient: 2 } }
    open()
    assert.equal((await attempt(first, 'a.test')).outcome, 'cap-per-client 0x49')
  })
})

// Wisp over the egress channel (docs/design/egress-wisp.md, #487): off by default at two levels, each stream authorised like a
// `connect`, public addresses only (judged on the address dialled), caps, the idle cut, the kill switch and revocation.
//
// Nothing here contacts a host outside this machine: names are answered by a resolver double, the real wsh address guard
// classifies the answers, and every checked public address is routed to a local echo origin by the dial hook.
import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createStreamLayer } from '@johnhenry/browsermesh-apps/protocol-stream'
import { connectEgress, createMeshEgress, EgressError } from '../src/index.mjs'
import { WISP_CLOSE, WISP_STREAM, WISP_TYPE, encodeContinue, encodeLengthPrefixed, encodeInfo, encodeConnect, parseFrame, createLengthPrefixedReader } from './helpers/wisp-codec.mjs'
import { PUBLIC, rawChannel, revoke, until, deferred, echoOrigin } from './helpers/mesh.mjs'
import { udpOrigin, simUdp } from './helpers/udp.mjs'
import { wispRig, wispClient, closeReasonOf, WISP_OPEN } from './helpers/wisp.mjs'

const cleanups = []
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c() })
const code = (c) => (e) => e instanceof EgressError && e.code === c
const TCP443 = 'egress:tcp:pkg.test:443:connect'

/** Open a session on the rig's link and finish the handshake. */
async function session(r, { version = 2, extensions } = {}) {
  const socket = await r.link.wisp({ version })
  cleanups.push(() => socket.close())
  const c = wispClient(socket, { version, extensions })
  await c.ready
  return c
}

/** A stream that moves data both ways through the echo origin. */
async function echoes(c, host = 'pkg.test', port = 443, text = 'hello through wisp') {
  const s = c.connect(host, port)
  s.send(text)
  await s.until((x) => x.text() === text, `the echo of ${host}:${port}`)
  return s
}

const refusedAudit = (r, host, port) => r.audit.filter((a) => a.event === 'egress-refused' && a.form === 'wisp' && a.host === host && a.port === port)

/** A destination socket under the test's control: records pauses, writes complete only when the test says. */
function fakeSocket({ completeWrites = true } = {}) {
  const s = new EventEmitter()
  s.writes = []
  s.pending = []
  s.paused = 0
  s.resumed = 0
  s.destroyed = false
  s.write = (chunk, cb) => { s.writes.push(chunk); if (completeWrites) queueMicrotask(() => cb?.()); else s.pending.push(cb); return true }
  s.completeAll = () => { for (const cb of s.pending.splice(0)) cb?.() }
  s.pause = () => { s.paused += 1; s.isPaused = true }
  s.resume = () => { s.resumed += 1; s.isPaused = false; s.emit('resumed') }
  s.end = () => {}
  s.destroy = () => { if (!s.destroyed) { s.destroyed = true; queueMicrotask(() => s.emit('close')) } }
  return s
}

describe('off by default, at two levels', () => {
  it('a provider without Wisp configured answers not-offered, even to a peer that holds the opt-in and a TCP grant', async () => {
    const r = await wispRig(cleanups, { wisp: false, grants: [WISP_OPEN, TCP443] })
    assert.equal(r.provider.wisp, null)
    await assert.rejects(r.link.wisp(), code('not-offered'))
    assert.equal(r.provider.stats().wisp, undefined)
    assert.deepEqual(r.net.calls.dials, [])
  })

  it('a grant without the opt-in is refused wisp-not-granted: a TCP grant alone is not one', async () => {
    const r = await wispRig(cleanups, { grants: [TCP443] })
    await assert.rejects(r.link.wisp(), code('wisp-not-granted'))
    assert.ok(r.audit.some((a) => a.event === 'egress-refused' && a.form === 'wisp' && a.code === 'wisp-not-granted'))
    // the same peer's connect is untouched
    const socket = await r.link.connect('pkg.test', 443)
    await socket.close()
  })

  it('a holder of only a wildcard grant is refused wide-not-acknowledged; with wide mode acknowledged it may open', async () => {
    const r = await wispRig(cleanups, { grants: ['egress:*'] })
    await assert.rejects(r.link.wisp(), code('wide-not-acknowledged'))
    const wide = await wispRig(cleanups, { grants: ['egress:*'], egress: { wide: { acknowledge: 'any-public-address' } } })
    const c = await session(wide)
    await echoes(c)
  })

  it('a bad ceiling, a misspelt option or a window too small for a frame refuses the provider at construction', async () => {
    const base = { service: { serveProtocol() {} }, registry: { checkAccess: () => false }, dial: async () => {}, resolve: async () => [] }
    assert.throws(() => createMeshEgress({ ...base, wisp: { rules: { ports: ['443-80'] } } }), /LOW below HIGH/)
    assert.throws(() => createMeshEgress({ ...base, wisp: { rules: { allowedKeys: [] } } }), /names nobody/)
    assert.throws(() => createMeshEgress({ ...base, wisp: { rules: { caps: { total: 0 } } } }), /caps\.total/)
    assert.throws(() => createMeshEgress({ ...base, wisp: { rules: { addresses: ['private'] } } }), /public/)
    assert.throws(() => createMeshEgress({ ...base, wisp: { rule: {} } }), /wisp\.rule is not an option/)
    assert.throws(() => createMeshEgress({ ...base, wisp: true, limits: { streamWindowBytes: 64 * 1024 } }), /two Wisp frames/)
    assert.equal(createMeshEgress({ ...base, wisp: true }).wisp.rules.udp, false)
  })
})

describe('who: the grant\'s peer, the channel\'s verified key', () => {
  it('a granted peer opens a session and moves data, in version 2 and in version 1', async () => {
    const r = await wispRig(cleanups, { grants: [WISP_OPEN, TCP443] })
    const v2 = await session(r)
    assert.equal(v2.info.major, 2)
    assert.equal(v2.socket.protocol, 'wisp-v2')
    await echoes(v2)
    const v1 = await session(r, { version: 1 })
    assert.equal(v1.info, null, 'a version 1 session starts with CONTINUE, no INFO')
    assert.equal(v1.socket.protocol, '')
    await echoes(v1, 'pkg.test', 443, 'version one')
    const open = r.audit.filter((a) => a.event === 'egress-open' && a.form === 'wisp')
    assert.equal(open.length, 2)
    assert.equal(open[0].address, PUBLIC)
    assert.equal(open[0].addressClass, 'public')
    assert.equal(r.provider.stats().wisp.sessions.opened, 2)
  })

  it('a refused peer: a pod without the protocol grant cannot open the link, and a peer allowFrom stops naming is refused no-grant', async () => {
    let allow = true
    const r = await wispRig(cleanups, { grants: [WISP_OPEN, TCP443], egress: { allowFrom: () => allow } })
    await assert.rejects(connectEgress(r.pods.s, r.pods.provider.podId), code('provider-not-authorized'))
    const c = await session(r)
    await echoes(c)
    allow = false
    await assert.rejects(r.link.wisp(), code('no-grant'))
  })
})

describe('where: every Wisp CONNECT needs the grant a connect needs', () => {
  it('a CONNECT without a TCP grant for that host and port is closed 0x48 (no-grant), before any lookup', async () => {
    const r = await wispRig(cleanups, { grants: [WISP_OPEN, TCP443], names: { 'pkg.test': [PUBLIC], 'other.test': [PUBLIC] } })
    const c = await session(r)
    const refused = c.connect('other.test', 443)
    assert.equal(await closeReasonOf(refused), WISP_CLOSE.HostBlocked)
    assert.equal(refusedAudit(r, 'other.test', 443)[0].code, 'no-grant')
    assert.ok(!r.net.calls.lookups.includes('other.test'))
    await echoes(c)
  })

  it('a set grant admits a stream as it admits a connect; a wildcard grant needs wide mode', async () => {
    const set = await wispRig(cleanups, { sets: { pkgs: ['pkg.test:443'] }, grants: [WISP_OPEN, 'egress:set:pkgs:connect'] })
    await echoes(await session(set))
    const wild = await wispRig(cleanups, { grants: [WISP_OPEN, 'egress:tcp:*:443:connect'] })
    const c = await session(wild)
    assert.equal(await closeReasonOf(c.connect('pkg.test', 443)), WISP_CLOSE.HostBlocked)
    assert.equal(refusedAudit(wild, 'pkg.test', 443)[0].code, 'wide-not-acknowledged')
    const wide = await wispRig(cleanups, { grants: [WISP_OPEN, 'egress:tcp:*:443:connect'], egress: { wide: { acknowledge: 'any-public-address' } } })
    await echoes(await session(wide))
  })

  it('the operator\'s deny vetoes a stream it would veto as a connect', async () => {
    const r = await wispRig(cleanups, { grants: [WISP_OPEN, TCP443], egress: { deny: ({ host }) => host === 'pkg.test' } })
    const c = await session(r)
    assert.equal(await closeReasonOf(c.connect('pkg.test', 443)), WISP_CLOSE.HostBlocked)
    assert.equal(refusedAudit(r, 'pkg.test', 443)[0].code, 'destination-refused')
  })
})

describe('ports: the ceiling narrowed by the grant, mail ports never', () => {
  it('a port outside the effective block is refused 0x48 though the TCP grant covers it; a port inside both flows', async () => {
    const origin = await echoOrigin()
    cleanups.push(() => origin.close())
    const r = await wispRig(cleanups, {
      origin,
      origins: { [`${PUBLIC}:443`]: origin.port, [`${PUBLIC}:8443`]: origin.port, [`${PUBLIC}:80`]: origin.port },
      grants: [WISP_OPEN, 'egress:tcp:pkg.test:*:connect'],
      wisp: { rules: { ports: [80, 443, 8443] }, rulesFor: () => ({ ports: ['8000-9000', 443] }) },
    })
    const c = await session(r)
    await echoes(c, 'pkg.test', 443)
    await echoes(c, 'pkg.test', 8443)
    for (const p of [80, 8080, 22]) {
      assert.equal(await closeReasonOf(c.connect('pkg.test', p)), WISP_CLOSE.HostBlocked, `port ${p}`)
      assert.equal(refusedAudit(r, 'pkg.test', p)[0].wispReason, 'port-refused', `port ${p}`)
    }
  })

  it('25, 465 and 587 are refused whatever the block lists and whatever the grant covers', async () => {
    const r = await wispRig(cleanups, { grants: [WISP_OPEN, 'egress:tcp:pkg.test:*:connect'], wisp: { rules: { ports: ['1-1024'] } } })
    assert.deepEqual(r.provider.wisp.rules.ports, [[1, 24], [26, 464], [466, 586], [588, 1024]])
    const c = await session(r)
    for (const p of [25, 465, 587]) {
      assert.equal(await closeReasonOf(c.connect('pkg.test', p)), WISP_CLOSE.HostBlocked, `port ${p}`)
      assert.equal(refusedAudit(r, 'pkg.test', p)[0].wispReason, 'mail-port')
    }
    assert.deepEqual(r.net.calls.dials, [])
  })
})

describe('addresses: public only, judged on the address actually dialled', () => {
  it('private, loopback, link-local and metadata targets are refused, as literals and as names; allowPrivate does not apply to Wisp', async () => {
    const targets = [['10.0.0.5', 'private'], ['127.0.0.1', 'loopback'], ['169.254.169.254', 'metadata'], ['169.254.1.1', 'link-local'], ['lan.test', 'private'], ['home.test', 'loopback'], ['meta.test', 'metadata']]
    const r = await wispRig(cleanups, {
      grants: [WISP_OPEN, ...targets.map(([h]) => `egress:tcp:${h}:443:connect`)],
      names: { 'lan.test': ['10.0.0.5'], 'home.test': ['127.0.0.1'], 'meta.test': ['169.254.169.254'] },
      simOptions: { allowPrivate: ['10.0.0.0/8', '127.0.0.0/8', '169.254.0.0/16'] },
    })
    const c = await session(r)
    for (const [host, cls] of targets) {
      assert.equal(await closeReasonOf(c.connect(host, 443)), WISP_CLOSE.HostBlocked, host)
      const a = refusedAudit(r, host, 443)[0]
      assert.equal(a.code, 'destination-refused', host)
      assert.equal(a.addressClass, cls, host)
    }
    assert.ok(r.net.calls.dials.every((d) => d.wide === true), 'every Wisp dial is public-only')
  })

  it('a name that resolves public, then private, is looked up once per stream, and the checked address is the one dialled', async () => {
    const r = await wispRig(cleanups, { grants: [WISP_OPEN, 'egress:tcp:flip.test:443:connect'], names: { 'flip.test': [[PUBLIC], ['10.0.0.5']] } })
    const c = await session(r)
    await echoes(c, 'flip.test')
    assert.deepEqual(r.net.calls.lookups.filter((n) => n === 'flip.test'), ['flip.test'])
    assert.equal(r.audit.find((a) => a.event === 'egress-open' && a.form === 'wisp').address, PUBLIC)
    assert.equal(await closeReasonOf(c.connect('flip.test', 443)), WISP_CLOSE.HostBlocked)
    assert.equal(refusedAudit(r, 'flip.test', 443)[0].addressClass, 'private')
    assert.equal(r.net.calls.lookups.filter((n) => n === 'flip.test').length, 2, 'one lookup per stream, never a second for the same stream')
  })

  it('NAT64, IPv4-mapped and 6to4 forms of private addresses and Teredo are refused; an IPv6 literal is not a destination (0x41)', async () => {
    const names = { 'nat64.test': ['64:ff9b::a00:5'], 'mapped.test': ['::ffff:10.0.0.5'], 'sixtofour.test': ['2002:a00:5::1'], 'teredo.test': ['2001::1'], 'nat64loop.test': ['64:ff9b::7f00:1'] }
    const r = await wispRig(cleanups, { grants: [WISP_OPEN, ...Object.keys(names).map((h) => `egress:tcp:${h}:443:connect`)], names, simOptions: { family: 0 } })
    const c = await session(r)
    for (const [host, cls] of [['nat64.test', 'private'], ['mapped.test', 'private'], ['sixtofour.test', 'private'], ['teredo.test', 'teredo'], ['nat64loop.test', 'loopback']]) {
      assert.equal(await closeReasonOf(c.connect(host, 443)), WISP_CLOSE.HostBlocked, host)
      assert.equal(refusedAudit(r, host, 443)[0].addressClass, cls, host)
    }
    for (const literal of ['64:ff9b::a00:5', '::1', '[::1]', '0x7f.1', '010.0.0.5']) {
      assert.equal(await closeReasonOf(c.connect(literal, 443)), WISP_CLOSE.InvalidInfo, literal)
    }
  })

  it('a dial that calls a NAT64 address of loopback "public" is still refused: the guard judges the address again', async () => {
    const socket = fakeSocket()
    const r = await wispRig(cleanups, { grants: [WISP_OPEN, TCP443], egress: { dial: async () => ({ socket, address: '64:ff9b::7f00:1', class: 'public' }) } })
    const c = await session(r)
    assert.equal(await closeReasonOf(c.connect('pkg.test', 443)), WISP_CLOSE.HostBlocked)
    assert.equal(refusedAudit(r, 'pkg.test', 443)[0].addressClass, 'loopback')
    assert.equal(socket.destroyed, true)
  })
})

describe('UDP', () => {
  async function udpWisp({ rules, rulesFor, grants }) {
    const origin = await udpOrigin()
    cleanups.push(() => origin.close())
    const sim = simUdp({ names: { 'game.test': [PUBLIC] }, origins: { [`${PUBLIC}:4000`]: origin.port, [`${PUBLIC}:53`]: origin.port } })
    const r = await wispRig(cleanups, { grants, wisp: { rules, rulesFor }, egress: { dialUdp: sim.dialUdp } })
    return { r, origin, sim }
  }

  it('off by default: no UDP extension in INFO, and a UDP stream is closed 0x48 even with a UDP grant and a dialUdp', async () => {
    const { r, sim } = await udpWisp({ grants: [WISP_OPEN, 'egress:udp:game.test:4000:send'], rules: { ports: [4000] } })
    const c = await session(r, { extensions: [{ id: 0x01 }] })
    assert.deepEqual(c.info.extensions, [])
    assert.equal(await closeReasonOf(c.connect('game.test', 4000, WISP_STREAM.UDP)), WISP_CLOSE.HostBlocked)
    assert.deepEqual(sim.calls.dials, [])
  })

  it('on when the ceiling, the grant\'s block, a UDP grant and dialUdp all say so; port 53 stays refused', async () => {
    const { r, origin, sim } = await udpWisp({ grants: [WISP_OPEN, 'egress:udp:game.test:4000:send', 'egress:udp:game.test:53:send'], rules: { ports: [4000, 53], udp: true } })
    const c = await session(r, { extensions: [{ id: 0x01 }] })
    assert.deepEqual(c.info.extensions.map((e) => e.id), [0x01])
    const s = c.connect('game.test', 4000, WISP_STREAM.UDP)
    s.send('ping')
    await s.until((x) => x.text() === 'ping', 'the datagram echoed')
    assert.equal(origin.received.map(String).join(), 'ping')
    assert.equal(await closeReasonOf(c.connect('game.test', 53, WISP_STREAM.UDP)), WISP_CLOSE.HostBlocked)
    assert.equal(refusedAudit(r, 'game.test', 53)[0].wispReason, 'port-blocked')
    assert.equal(sim.calls.dials.length, 1)
  })

  it('a grant whose block says udp: false keeps UDP off for that peer, and a client that did not ask for the extension gets none', async () => {
    const { r } = await udpWisp({ grants: [WISP_OPEN, 'egress:udp:game.test:4000:send'], rules: { ports: [4000], udp: true }, rulesFor: () => ({ udp: false }) })
    const c = await session(r, { extensions: [{ id: 0x01 }] })
    assert.deepEqual(c.info.extensions, [])
    assert.equal(await closeReasonOf(c.connect('game.test', 4000, WISP_STREAM.UDP)), WISP_CLOSE.HostBlocked)
    const { r: r2 } = await udpWisp({ grants: [WISP_OPEN, 'egress:udp:game.test:4000:send'], rules: { ports: [4000], udp: true } })
    const c2 = await session(r2, { extensions: [] })
    assert.equal(await closeReasonOf(c2.connect('game.test', 4000, WISP_STREAM.UDP)), WISP_CLOSE.HostBlocked)
  })
})

describe('caps', () => {
  const names = { 'pkg.test': [PUBLIC], 'a.test': [PUBLIC], 'b.test': [PUBLIC] }
  const grants = [WISP_OPEN, TCP443, 'egress:tcp:a.test:443:connect', 'egress:tcp:b.test:443:connect']

  it('perClient counts a peer\'s streams over all its sessions', async () => {
    const r = await wispRig(cleanups, { names, grants, wisp: { rulesFor: () => ({ caps: { perClient: 2, perHost: 8 } }) } })
    const one = await session(r)
    const two = await session(r)
    await echoes(one)
    await echoes(two, 'a.test')
    assert.equal(await closeReasonOf(two.connect('b.test', 443)), WISP_CLOSE.ConnThrottled)
    assert.equal(refusedAudit(r, 'b.test', 443)[0].wispReason, 'cap-per-client')
  })

  it('total bounds every stream of the provider', async () => {
    const r = await wispRig(cleanups, { names, grants, wisp: { rules: { caps: { total: 1 } } } })
    const c = await session(r)
    await echoes(c)
    assert.equal(await closeReasonOf(c.connect('a.test', 443)), WISP_CLOSE.ConnThrottled)
    assert.equal(refusedAudit(r, 'a.test', 443)[0].wispReason, 'cap-total')
  })

  it('streamsPerConnection bounds one session; another session has its own', async () => {
    const r = await wispRig(cleanups, { names, grants, wisp: { rules: { caps: { streamsPerConnection: 1 } } } })
    const c = await session(r)
    await echoes(c)
    assert.equal(await closeReasonOf(c.connect('a.test', 443)), WISP_CLOSE.ConnThrottled)
    assert.equal(refusedAudit(r, 'a.test', 443)[0].wispReason, 'cap-per-connection')
    await echoes(await session(r), 'a.test')
  })

  it('perHost counts streams to one dialled address, whatever name reached it', async () => {
    const r = await wispRig(cleanups, { names, grants, wisp: { rulesFor: () => ({ caps: { perHost: 1 } }) } })
    const c = await session(r)
    await echoes(c, 'a.test')
    assert.equal(await closeReasonOf(c.connect('b.test', 443)), WISP_CLOSE.ConnThrottled)
    assert.equal(refusedAudit(r, 'b.test', 443)[0].wispReason, 'cap-per-host')
  })

  it('bytesPerConnection ends the session (byte-budget) once its streams together moved that much', async () => {
    const r = await wispRig(cleanups, { names, grants, wisp: { rulesFor: () => ({ caps: { bytesPerConnection: 1000 } }) } })
    const c = await session(r)
    const s = c.connect('pkg.test', 443)
    s.send('x'.repeat(600))
    const closed = await c.closed
    assert.equal(closed.reason, 'byte-budget')
    assert.equal(closed.code, 1011)
    assert.ok(r.audit.some((a) => a.event === 'egress-wisp-close' && a.reason === 'byte-budget'))
  })

  it('the idle cut: a stream with nothing moving for idleTimeout is closed 0x47, then a session with no stream is closed idle', async () => {
    const r = await wispRig(cleanups, { names, grants, wisp: { rulesFor: () => ({ caps: { idleTimeout: 1 } }) } })
    const c = await session(r)
    const s = await echoes(c)
    const t0 = Date.now()
    assert.equal(await closeReasonOf(s, 4000), WISP_CLOSE.TransferTimeout)
    assert.ok(Date.now() - t0 >= 800, 'not before the timeout')
    const closed = await c.closed
    assert.equal(closed.reason, 'idle')
    assert.ok(r.audit.some((a) => a.event === 'egress-close' && a.form === 'wisp' && a.reason === 'idle'))
  })

  it('egress\'s own budgets count Wisp streams: a stream is a connection for maxConnectionsPerConsumer, and is listed', async () => {
    const r = await wispRig(cleanups, { names, grants, egress: { limits: { maxConnectionsPerConsumer: 1 } } })
    const plain = await r.link.connect('a.test', 443)
    cleanups.push(() => plain.close())
    const c = await session(r)
    assert.equal(await closeReasonOf(c.connect('pkg.test', 443)), WISP_CLOSE.ConnThrottled)
    const a = refusedAudit(r, 'pkg.test', 443)[0]
    assert.equal(a.code, 'budget-exceeded')
    assert.equal(a.budget, 'connections-per-consumer')
    await plain.close()
    await until(() => r.provider.connections.length === 0, 'the plain connection to go')
    await echoes(c)
    assert.deepEqual(r.provider.connections.map((x) => [x.form, x.host, x.address]), [['wisp', 'pkg.test', PUBLIC]])
  })

  it('the sessions of one consumer are bounded by maxWispSessionsPerConsumer', async () => {
    const r = await wispRig(cleanups, { grants, egress: { limits: { maxWispSessionsPerConsumer: 1 } } })
    await session(r)
    const e = await r.link.wisp().catch((x) => x)
    assert.ok(code('budget-exceeded')(e))
    assert.equal(e.budget, 'wisp-sessions-per-consumer')
  })
})

describe('the kill switch, stop, the indicator and revocation', () => {
  it('provider.wisp.kill() ends every session and stream, refuses later sessions not-offered, and leaves the rest serving', async () => {
    const r = await wispRig(cleanups, { grants: [WISP_OPEN, TCP443] })
    const a = await session(r)
    const b = await session(r)
    await echoes(a)
    r.provider.wisp.kill()
    assert.equal((await a.closed).reason, 'killed')
    assert.equal((await b.closed).reason, 'killed')
    assert.equal(r.provider.wisp.killed, true)
    assert.equal(r.provider.stats().wisp.killed, true)
    await assert.rejects(r.link.wisp(), code('not-offered'))
    const socket = await r.link.connect('pkg.test', 443)
    await socket.close()
    assert.equal(r.provider.stats().wisp.streams.open, 0)
  })

  it('stop() ends sessions shutdown; the indicator shows a session and its stop ends it', async () => {
    const controls = []
    const r = await wispRig(cleanups, { grants: [WISP_OPEN, TCP443], egress: { indicator: { connected: (who, ctl) => controls.push({ who, ctl }), disconnected: () => {} } } })
    const a = await session(r)
    await echoes(a)
    const mine = controls.find((x) => x.who.form === 'wisp')
    assert.ok(mine, 'the session was shown')
    await mine.ctl.stop()
    assert.equal((await a.closed).reason, 'shutdown')
    const b = await session(r)
    await echoes(b)
    await r.provider.stop()
    const closed = await b.closed
    assert.ok(['shutdown', 'provider-closed'].includes(closed.reason), closed.reason)
  })

  it('a revoked opt-in ends the session revoked; a revoked TCP grant closes only that stream', async () => {
    const r = await wispRig(cleanups, { grants: [WISP_OPEN, TCP443, 'egress:tcp:a.test:443:connect'], names: { 'pkg.test': [PUBLIC], 'a.test': [PUBLIC] } })
    const c = await session(r)
    const s = await echoes(c)
    const keep = await echoes(c, 'a.test')
    revoke(r.pods, [TCP443])
    r.provider.recheck()
    assert.equal(await closeReasonOf(s), WISP_CLOSE.HostBlocked)
    assert.equal(keep.closeReason, undefined)
    revoke(r.pods, [WISP_OPEN])
    r.provider.recheck()
    assert.equal((await c.closed).reason, 'revoked')
  })
})

describe('framing and backpressure', () => {
  /** A consumer with no library: the channel and a stream layer; `open(cid)` starts a session and gives its `down` reader and `up` writer. */
  async function rawConsumer(r) {
    const channel = await rawChannel(r.pods)
    const streams = createStreamLayer(channel, { window: 256 * 1024 })
    const waiting = new Map()
    streams.onStream((reader, { meta }) => { waiting.get(meta.cid)?.resolve(reader) })
    return {
      async open(cid, { readDown = true } = {}) {
        const ready = deferred()
        waiting.set(cid, ready)
        const answer = await channel.request('wisp', { cid, hops: 0, version: 2 })
        assert.equal(answer.ok, true, JSON.stringify(answer))
        const down = await ready.promise
        const up = await streams.open({ cid, kind: 'up' })
        const frames = []
        const reader = createLengthPrefixedReader(65536)
        const done = deferred()
        if (readDown) (async () => { try { for (;;) { const { done: d, value } = await down.read(); if (d) break; for (const f of reader.push(value)) frames.push(parseFrame(f)) } done.resolve('ended') } catch (e) { done.resolve(e?.reason ?? 'failed') } })()
        return { up, down, frames, done: done.promise, send: (frame) => up.write(encodeLengthPrefixed(frame)) }
      },
    }
  }

  it('a frame of length 0, a frame longer than maxWispFrameBytes, or a CONTINUE from the client ends the session bad-frame', async () => {
    const r = await wispRig(cleanups, { grants: [WISP_OPEN, TCP443], link: false })
    const raw = await rawConsumer(r)
    const zero = await raw.open(1)
    await zero.up.write(new Uint8Array([0, 0, 0, 0]))
    await zero.done
    const big = await raw.open(2)
    const head = new Uint8Array(4)
    new DataView(head.buffer).setUint32(0, 65537)
    await big.up.write(head)
    await big.done
    const cont = await raw.open(3)
    await cont.send(encodeInfo(2, 0, []))
    await until(() => cont.frames.some((f) => f.type === WISP_TYPE.CONTINUE), 'the handshake')
    await cont.send(encodeContinue(0, 5))
    await cont.done
    await until(() => (r.provider.stats().wisp.sessions.ended['bad-frame'] ?? 0) === 3, 'three sessions ended bad-frame')
  })

  it('a destination that stops reading stops CONTINUE, and a client that sends far past its grant has the stream closed 0x49', async () => {
    const socket = fakeSocket({ completeWrites: false })
    const r = await wispRig(cleanups, { grants: [WISP_OPEN, TCP443], egress: { limits: { wispBufferFrames: 32 }, dial: async () => ({ socket, address: PUBLIC, class: 'public' }) } })
    const c = await session(r)
    const s = c.connect('pkg.test', 443)
    await until(() => r.provider.connections.length === 1, 'the stream to open')
    for (let i = 0; i < 32; i++) s.send('x')
    await until(() => socket.writes.length === 1, 'one write in progress')
    await new Promise((res) => setTimeout(res, 50))
    assert.deepEqual(s.continues, [], 'no CONTINUE while the destination takes nothing')
    // the destination takes the first write: frames are consumed one by one, and half a grant earns a CONTINUE
    for (let i = 0; i < 20; i++) { socket.completeAll(); await new Promise((res) => setTimeout(res, 2)) }
    await s.until((x) => x.continues.length >= 1, 'a CONTINUE once half the grant was consumed')
    // now it stops again, and the client ignores its grant
    for (let i = 0; i < 80; i++) s.send('y')
    assert.equal(await closeReasonOf(s), WISP_CLOSE.ConnThrottled)
    assert.equal(r.provider.stats().wisp.ended['grant-exceeded'], 1)
  })

  it('a page that stops reading pauses the destination within the stream window plus highWater', async () => {
    const socket = fakeSocket()
    const r = await wispRig(cleanups, { grants: [WISP_OPEN, TCP443], link: false, egress: { dial: async () => ({ socket, address: PUBLIC, class: 'public' }) } })
    const raw = await (await rawConsumer(r)).open(1, { readDown: false })
    // the handshake, read by hand: INFO, then this side's INFO, then CONTINUE
    const reader = createLengthPrefixedReader(65536)
    const read = async () => { for (;;) { const { value } = await raw.down.read(); const fs = reader.push(value); if (fs.length) return fs.map(parseFrame) } }
    assert.equal((await read())[0].type, WISP_TYPE.INFO)
    await raw.send(encodeInfo(2, 0, []))
    await raw.send(encodeConnect(1, WISP_STREAM.TCP, 443, 'pkg.test'))
    await until(() => r.provider.connections.length === 1, 'the stream to open')
    // the destination sends until it is paused; the page reads nothing more
    const chunk = Buffer.alloc(32 * 1024, 7)
    let sent = 0
    while (!socket.isPaused && sent < 16 * 1024 * 1024) {
      socket.emit('data', chunk)
      sent += chunk.byteLength
      await new Promise((res) => setImmediate(res))
    }
    assert.ok(socket.isPaused, 'the destination was paused')
    assert.ok(sent <= 256 * 1024 + (1 << 20) + 2 * chunk.byteLength + 65536, `sent ${sent} before the pause`)
    // reading again drains it, and the destination is resumed
    const resumed = new Promise((res) => socket.once('resumed', res))
    ;(async () => { try { for (;;) { const { done } = await raw.down.read(); if (done) break } } catch { /* ended */ } })()
    await resumed
    assert.ok(socket.resumed >= 1)
  })
})

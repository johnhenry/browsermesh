/**
 * A grant that goes while its destination is being asked about or dialled opens nothing and moves nothing, for every form that
 * dials. `deny` is the operator's veto (it may take its time), `dial` the dial itself.
 */
import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { grant, revoke, deferred, echoOrigin, simNetwork, until, PUBLIC } from './helpers/mesh.mjs'
import { fetchRig, httpOrigin } from './helpers/http.mjs'
import { udpOrigin, simUdp } from './helpers/udp.mjs'
import { wispRig, wispClient, closeReasonOf, WISP_OPEN } from './helpers/wisp.mjs'
import { WISP_STREAM } from './helpers/wisp-codec.mjs'
import { EGRESS_SCOPES } from '../src/index.mjs'

let cleanups
beforeEach(() => { cleanups = [] })
afterEach(async () => { for (const c of cleanups.reverse()) await c() })

/**
 * One rig with TCP, HTTP and UDP destinations. `at(moment, destination)` is waited for at `deny` and at `dial` (a throw there is a
 * dial that fails), and is told of `dialled`, which nothing waits for.
 */
async function setup(make, at) {
  const echo = await echoOrigin()
  const web = await httpOrigin((req, res) => { if (req.url === '/hop') { res.writeHead(302, { location: 'http://next.test/' }); res.end() } else res.end('secret') })
  const datagrams = await udpOrigin()
  cleanups.push(() => echo.close(), () => web.close(), () => datagrams.close())
  const names = { 'pkg.test': [PUBLIC], 'web.test': [PUBLIC], 'next.test': [PUBLIC], 'game.test': [PUBLIC] }
  const net = simNetwork({ names, origins: { [`${PUBLIC}:443`]: echo.port, [`${PUBLIC}:80`]: web.port } })
  const sim = simUdp({ names, origins: { [`${PUBLIC}:4000`]: datagrams.port } })
  const sockets = []
  const dialled = async (r, dial) => { const d = await dial(r); try { await at('dial', r) } catch (e) { (d.socket.destroy ?? d.socket.close).call(d.socket); throw e } let closed = false; d.socket.once('close', () => { closed = true }); sockets.push({ host: r.host, closed: () => closed }); at('dialled', r); return d }
  const r = await make(cleanups, {
    origin: echo,
    egress: { dial: (x) => dialled(x, net.dial), dialUdp: (x) => dialled(x, sim.dialUdp), deny: async (x) => { await at('deny', x); return false } },
  })
  return { ...r, sockets }
}

const forms = {
  connect: {
    host: 'pkg.test', scope: EGRESS_SCOPES.tcp('pkg.test', 443), make: fetchRig,
    open: async ({ link }) => { return link.connect('pkg.test', 443) }, refused: (e) => e?.code === 'no-grant',
  },
  udp: {
    host: 'game.test', scope: EGRESS_SCOPES.udp('game.test', 4000), make: fetchRig,
    open: ({ link }) => link.udp('game.test', 4000), refused: (e) => e?.code === 'no-grant',
  },
  fetch: {
    host: 'web.test', scope: EGRESS_SCOPES.http('web.test', 80), make: fetchRig,
    open: ({ link }) => link.fetch('http://web.test/'), refused: (e) => e?.code === 'no-grant',
  },
  'fetch, after a redirect': {
    host: 'next.test', audited: 'web.test' /* the audit names the URL that was asked for */, scope: EGRESS_SCOPES.http('next.test', 80), also: [EGRESS_SCOPES.http('web.test', 80)], make: fetchRig,
    open: ({ link }) => link.fetch('http://web.test/hop'), refused: (e) => e?.code === 'no-grant',
  },
  'Wisp TCP': {
    host: 'pkg.test', scope: EGRESS_SCOPES.tcp('pkg.test', 443), also: [WISP_OPEN], make: (c, o) => wispRig(c, o),
    open: async ({ link }) => { const c = wispClient(await link.wisp()); await c.ready; const s = c.connect('pkg.test', 443); s.send('ping'); return closeReasonOf(s, 2500) }, refused: (e) => e === 0x48,
  },
  'Wisp UDP': {
    host: 'game.test', scope: EGRESS_SCOPES.udp('game.test', 4000), also: [WISP_OPEN], make: (c, o) => wispRig(c, { ...o, wisp: { rules: { ports: [4000], udp: true } } }),
    open: async ({ link }) => { const c = wispClient(await link.wisp(), { extensions: [{ id: 0x01 }] }); await c.ready; const s = c.connect('game.test', 4000, WISP_STREAM.UDP); s.send('ping'); return closeReasonOf(s, 2500) }, refused: (e) => e === 0x48,
  },
}

describe('a grant that goes before its destination is open', () => {
  for (const [name, form] of Object.entries(forms)) {
    for (const [what, moment, expires] of [['is revoked during the dial', 'dial', false], ['is revoked during the veto', 'deny', false], ['runs out during the dial', 'dial', true]]) {
      it(`${name}: ${what}`, async () => {
        const reached = deferred()
        const go = deferred()
        const r = await setup(form.make, async (at, { host }) => { if (at === moment && host === form.host) { reached.resolve(); await go.promise } })
        grant(r.pods, form.also ?? [])
        const registry = r.pods.provider.registry
        const until1 = Date.now() + 1500
        registry.grantCapabilities(r.pods.consumer.podId, [form.scope], expires ? { expiresAt: until1 } : undefined)
        const outcome = form.open(r).catch((e) => e)
        await reached.promise
        if (expires) await until(() => Date.now() > until1, 'the grant to run out'); else revoke(r.pods, [form.scope])
        go.resolve()
        const e = await outcome
        assert.ok(form.refused(e), `expected a refusal for want of a grant, got ${e?.code ?? e}`)
        const mine = () => r.sockets.filter((s) => s.host === form.host)
        assert.equal(mine().length, moment === 'deny' ? 0 : 1, 'nothing is dialled for a grant that had gone before')
        await until(() => mine().every((s) => s.closed()), 'the socket that was dialled to be closed')
        assert.equal(r.audit.filter((a) => a.event === 'egress-open' && a.host === form.host).length, 0, 'nothing was opened')
        assert.equal(r.audit.filter((a) => a.event === 'egress-refused' && a.host === (form.audited ?? form.host) && a.code === 'no-grant').length, 1)
      })
    }

    for (const moment of ['deny', 'dial']) {
      it(`${name}: is revoked during the ${moment === 'deny' ? 'veto' : 'dial'}, and the dial fails: the answer is still about the grant`, async () => {
        const reached = deferred()
        const go = deferred()
        const r = await setup(form.make, async (at, { host }) => {
          if (host !== form.host || at === 'dialled') return
          if (at === moment) { reached.resolve(); await go.promise }
          if (at === 'dial') throw Object.assign(new Error('no such name'), { code: 'NAME_NOT_FOUND' })
        })
        grant(r.pods, [...(form.also ?? []), form.scope])
        const outcome = form.open(r).catch((e) => e)
        await reached.promise
        revoke(r.pods, [form.scope])
        go.resolve()
        const e = await outcome
        assert.ok(form.refused(e), `expected a refusal for want of a grant, got ${e?.code ?? e}`)
      })
    }

    it(`${name}: a grant that stays opens it`, async () => {
      const r = await setup(form.make, async () => {})
      grant(r.pods, [...(form.also ?? []), form.scope])
      const e = await form.open(r)
      assert.ok(!form.refused(e) && !(e instanceof Error))
      assert.equal(r.audit.filter((a) => a.event === 'egress-open' && a.host === form.host).length, 1)
    })
  }

  for (const name of ['Wisp TCP', 'Wisp UDP']) {
    it(`${name}: is revoked a few promise steps after the dial has finished`, async () => {
      const form = forms[name]
      for (let steps = 0; steps <= 8; steps++) {
        let r
        const setUp = setup(form.make, async (at, { host }) => {
          if (at !== 'dialled' || host !== form.host) return
          for (let i = 0; i < steps; i++) await null
          revoke(r.pods, [form.scope])
        })
        r = await setUp
        grant(r.pods, [...form.also, form.scope])
        const e = await form.open(r)
        assert.ok(form.refused(e), `${steps} steps: got ${e}`)
        await until(() => r.sockets.every((s) => s.closed()), `${steps} steps: the socket to be closed`)
      }
    })
  }

  it('a Wisp session: its opt-in is revoked while the request is verified', async () => {
    const reached = deferred()
    const go = deferred()
    const r = await wispRig(cleanups, { grants: [WISP_OPEN], egress: { verifyRequest: async () => { reached.resolve(); await go.promise; return true } } })
    const outcome = r.link.wisp().then(async (socket) => { await wispClient(socket).ready; return 'opened' }).catch((e) => e)
    await reached.promise
    revoke(r.pods, [WISP_OPEN])
    go.resolve()
    const e = await outcome
    assert.equal(e?.code, 'no-grant', `got ${e?.code ?? e}`)
    assert.equal(r.audit.filter((a) => a.event === 'egress-wisp-open').length, 0)
  })

  describe('a lookup, which dials nothing, tells nothing', () => {
    const DNS = EGRESS_SCOPES.dns('pkg.test')
    /** A lookup of `pkg.test`, held at `moment` until the grant has gone. `exists: false`: a name with no address. */
    async function lookup(moment, { scope = DNS, wide, exists = true, expires = false } = {}) {
      const reached = deferred()
      const go = deferred()
      const hold = async (at) => { if (at === moment) { reached.resolve(); await go.promise } }
      const net = simNetwork({ names: exists ? { 'pkg.test': [PUBLIC] } : {}, origins: {} })
      const r = await fetchRig(cleanups, {
        egress: { ...(wide ? { wide: { acknowledge: 'any-public-address' } } : {}), resolve: async (q) => { await hold('lookup'); return net.resolve(q) }, deny: async () => { await hold('deny'); return false } },
      })
      const end = Date.now() + 1500
      r.pods.provider.registry.grantCapabilities(r.pods.consumer.podId, [scope], expires ? { expiresAt: end } : undefined)
      const outcome = r.link.lookup('pkg.test').catch((e) => e)
      if (moment) {
        await reached.promise
        if (expires) await until(() => Date.now() > end, 'the grant to run out'); else revoke(r.pods, [scope])
        go.resolve()
      }
      return { ...r, net, answer: await outcome }
    }
    for (const [what, moment, opts] of [
      ['is revoked during the lookup', 'lookup', {}], ['is revoked during the veto', 'deny', {}],
      ['runs out during the lookup', 'lookup', { expires: true }], ['runs out during the veto', 'deny', { expires: true }],
      ['for every name is revoked during the lookup', 'lookup', { scope: 'egress:dns:*:resolve', wide: true }],
      ['is revoked during the lookup of a name that does not exist', 'lookup', { exists: false }],
    ]) {
      it(`the grant ${what}`, async () => {
        const { answer, audit, meter, net } = await lookup(moment, opts)
        assert.equal(answer?.code, 'no-grant', `got ${answer?.code ?? answer}`)
        assert.equal(audit.filter((a) => a.event === 'egress-resolve').length, 0)
        assert.equal(audit.filter((a) => a.event === 'egress-refused' && a.form === 'dns' && a.code === 'no-grant').length, 1)
        const made = moment === 'lookup' ? 1 : 0
        assert.equal(net.calls.lookups.length, made, 'nothing is looked up for a grant that had gone before')
        assert.deepEqual(meter.map((m) => m.reason), Array(made).fill('no-grant'), 'a lookup that was made is metered')
      })
    }

    it('a grant that stays is answered', async () => {
      assert.deepEqual((await lookup(null)).answer, [PUBLIC])
      assert.deepEqual((await lookup(null, { scope: 'egress:dns:*:resolve', wide: true })).answer, [PUBLIC])
      assert.equal((await lookup(null, { exists: false })).answer.code, 'name-not-found')
    })
  })
})

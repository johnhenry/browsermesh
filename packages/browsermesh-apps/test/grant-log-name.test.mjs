// Run with: node --import ./test/_setup-globals.mjs --test test/grant-log-name.test.mjs
//
// The name of a record in `after` covers its time, but not what it knew. So two records of one signer must not have the same time.
import { describe, it, before, mock } from 'node:test'
import assert from 'node:assert/strict'
import { GrantLog, createGrantLogService } from '../src/grant-log.mjs'
import { GrantLog as PublishedGrantLog } from 'browsermesh-apps-0.39.0'
import { attachService } from '../src/mesh-service.mjs'
import { PeerRegistry } from '../src/peer-registry.mjs'
import { IdentityWallet, MeshIdentityManager, MeshPeerManager, TrustGraph, MeshACL } from '@johnhenry/browsermesh-core'

const RESOURCE = 's3:photos'
const WRITE = `${RESOURCE}:write`
const HOUR = 3_600_000
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const orSet = (elements) => ({ elements: elements.map((element) => ({ element, tags: ['r'] })), tombstones: [] })
const elementsOf = (log) => log.toJSON().elements.map(({ element }) => element)

const ids = {}
before(async () => {
  for (const name of ['alice', 'carol', 'dave', 'emma', 'bob']) {
    const wallet = new IdentityWallet({ identityManager: new MeshIdentityManager({}) })
    ids[name] = { wallet, podId: (await wallet.createIdentity(name)).podId }
  }
})

let clock = 1.8e12
/** `fn` with the clock `ahead` of the right one, which goes on by `step`. */
async function at(ahead, fn, step = 60_000) {
  clock += step
  const { now } = Date
  Date.now = () => clock + ahead
  try { return await fn() } finally { Date.now = now }
}

const open = (name, Log = GrantLog) => new Log({
  resource: RESOURCE, wallet: ids[name].wallet, localPodId: ids[name].podId, founder: ids.alice.podId, registry: { grantCapabilities() {}, revokeCapabilities() {} },
})
const can = (log) => log.effective().grants[ids.bob.podId]?.includes(WRITE) ?? false
const change = (log, action, ahead = 0, step) => at(ahead, () => log[action](ids.bob.podId, 'write'), step)
const about = (log, by) => elementsOf(log).filter((element) => { const r = JSON.parse(element); return r.pubKey === ids.bob.podId && r.signedBy === ids[by].podId })
const give = (from, log, to) => to.mergeFrom(ids[from].podId, orSet(log.outgoing()))

/** alice made the log, carol and dave are admins, emma can read, bob can write. All have it. `releases`: who runs 0.39.0. */
async function start(releases = {}) {
  const logs = {}
  for (const name of ['alice', 'carol', 'dave', 'emma']) logs[name] = open(name, releases[name])
  await at(0, () => logs.alice.bootstrapAdmin())
  for (const name of ['carol', 'dave']) await at(0, () => logs.alice.grant(ids[name].podId, 'admin'))
  await at(0, () => logs.alice.grant(ids.emma.podId, 'read'))
  await change(logs.alice, 'grant')
  for (const name of ['carol', 'dave', 'emma']) await give('alice', logs.alice, logs[name])
  return logs
}

/** carol, whose clock is behind, revokes. Only alice hears of it, and grants again. carol's page is loaded again, and she gets the log from dave, without all that. */
async function forget(logs, Log) {
  await change(logs.carol, 'revoke', -HOUR)
  const [first] = about(logs.carol, 'carol')
  await give('carol', logs.carol, logs.alice)
  await change(logs.alice, 'grant')
  assert.ok(can(logs.alice), 'alice knew of it')
  logs.carol = open('carol', Log)
  await give('dave', logs.dave, logs.carol)
  return first
}

/** All have everything, and so does one that gets it in one piece. */
async function checkDenied(logs) {
  for (let i = 0; i < 2; i += 1) for (const from of ['carol', 'alice', 'dave']) for (const to of Object.keys(logs)) if (from !== to) await give(from, logs[from], logs[to])
  const all = [...new Set(Object.values(logs).flatMap(elementsOf))]
  for (const Log of [GrantLog, PublishedGrantLog]) {
    logs[`new ${Log === GrantLog}`] = open('emma', Log)
    await logs[`new ${Log === GrantLog}`].mergeRemote(orSet(all))
  }
  assert.deepEqual(Object.entries(logs).filter(([, log]) => can(log)).map(([name]) => name), [])
}

describe('an admin whose clock is behind, and whose page was loaded again, revokes again what it has forgotten', () => {
  for (const [name, releases] of [['all with this release', {}], ['the others with 0.39.0', { alice: PublishedGrantLog, dave: PublishedGrantLog, emma: PublishedGrantLog }]]) {
    it(`it is another revocation, and a grant that knew the first one does not count over it (${name})`, async () => {
      const logs = await start(releases)
      const first = await forget(logs)
      await change(logs.carol, 'revoke', -HOUR)
      const [second] = about(logs.carol, 'carol')
      assert.notEqual(JSON.parse(second).at, JSON.parse(first).at)
      await checkDenied(logs)
    })

    it(`nor over that of another admin that only the second one knew (${name})`, async () => {
      const logs = await start(releases)
      await change(logs.dave, 'revoke')
      // The same time at the end of each log, so carol counts up from the same one.
      await at(0, () => logs.alice.grant(ids.emma.podId, 'list'))
      for (const to of ['carol', 'dave']) await give('alice', logs.alice, logs[to])
      await forget(logs)
      await change(logs.carol, 'revoke', -HOUR)
      await checkDenied(logs)
    })
  }

  it('if it was done with 0.39.0, the next revoke() counts', async () => {
    const logs = await start({ carol: PublishedGrantLog })
    const first = await forget(logs, PublishedGrantLog)
    await change(logs.carol, 'revoke', -HOUR)
    assert.deepEqual(about(logs.carol, 'carol'), [first], 'the fault')
    for (const to of ['alice', 'emma']) await give('carol', logs.carol, logs[to])
    assert.ok(can(logs.alice))
    logs.carol = open('carol') // the page is loaded again, with the new release
    await give('dave', logs.dave, logs.carol)
    await change(logs.carol, 'revoke', -HOUR)
    await checkDenied(logs)
  })
})

it('one identity on two devices signs in the same millisecond: a grant that knew one revocation does not count over the other', async () => {
  const logs = await start()
  const phone = open('carol')
  await give('alice', logs.alice, phone)
  await change(logs.dave, 'revoke')
  await give('dave', logs.dave, phone) // only the phone knows that one
  const spreads = [7 << 8, 200 << 8] // the high bits are used
  const random = mock.method(crypto, 'getRandomValues', (array) => array.fill(spreads.shift()))
  await change(logs.carol, 'revoke')
  await change(phone, 'revoke', 0, 0)
  random.mock.restore()
  assert.deepEqual(spreads, [], 'each took a random number')
  await give('carol', logs.carol, logs.alice)
  await change(logs.alice, 'grant')
  await give('carol', phone, logs.emma)
  await give('alice', logs.alice, logs.emma)
  assert.equal(can(logs.emma), false)
  logs.carol = phone
  await checkDenied(logs)
})

describe('the time of a record', () => {
  const last = (log) => Math.max(...elementsOf(log).map((element) => JSON.parse(element).at))

  it('with a right clock it is less than 256 ms ahead, also after many records in a row', async () => {
    const logs = await start()
    for (let i = 0; i < 300; i += 1) await at(0, () => logs.alice.grant(ids.emma.podId, `extra-${i}`), 0)
    assert.ok(last(logs.alice) >= clock && last(logs.alice) < clock + 256 + 300, `${last(logs.alice) - clock}`)
    await change(logs.alice, 'revoke', 0, 1000)
    const [{ at: time }] = about(logs.alice, 'alice').map((element) => JSON.parse(element)).filter(({ action }) => action === 'revoke')
    assert.ok(time >= clock && time < clock + 256)
  })

  it('with a clock that is behind, each time the page is loaded again adds at most 4 seconds, and the rest nothing', async () => {
    const logs = await start()
    const begin = last(logs.carol)
    for (let i = 1; i <= 40; i += 1) {
      const held = elementsOf(logs.carol)
      logs.carol = open('carol')
      await logs.carol.mergeRemote(orSet(held))
      for (let j = 0; j < 5; j += 1) await at(-HOUR, () => logs.carol.grant(ids.emma.podId, `extra-${i}-${j}`), 0)
      assert.ok(last(logs.carol) > begin && last(logs.carol) <= begin + i * (4096 + 5), `${last(logs.carol) - begin}`)
    }
  })

  it('is a whole number that can be counted up from, also at the end of the range', async () => {
    const logs = await start()
    for (const time of [Number.MAX_SAFE_INTEGER - 5000, Number.MAX_SAFE_INTEGER - 3]) {
      await change(logs.alice, 'grant', time - clock - 60_000)
      await change(logs.alice, 'revoke')
      const carol = open('carol')
      await give('alice', logs.alice, carol)
      await change(carol, 'revoke')
      for (const log of [logs.alice, carol]) for (const element of elementsOf(log)) assert.ok(Number.isSafeInteger(JSON.parse(element).at))
      assert.equal(can(carol), false)
    }
  })
})

it('the same with the services: the page of an admin whose clock is behind is loaded again', { timeout: 60_000 }, async (t) => {
  const nodes = new Map()
  const up = new Set()
  const pair = (a, b) => [a, b].sort().join()
  const makeNode = (name) => {
    const { podId, wallet } = ids[name]
    const registry = new PeerRegistry({ localPodId: podId, peerManager: new MeshPeerManager({}), trustGraph: new TrustGraph(), acl: new MeshACL({ owner: podId }) })
    const listeners = new Set()
    const node = {
      podId, wallet, registry,
      on(event, cb) { if (event === 'peer:connect') registry.onPeerConnect(cb) },
      off() {},
      onIncomingData(cb) { listeners.add(cb); return () => listeners.delete(cb) },
      async sendTo(to, data) {
        if (!up.has(pair(podId, to))) throw new Error('no connection to the peer')
        const copy = JSON.stringify(data)
        setTimeout(() => { if (up.has(pair(podId, to))) for (const cb of nodes.get(to).listeners) cb(podId, JSON.parse(copy)) }, 2)
      },
    }
    nodes.set(podId, { registry, listeners })
    return node
  }
  const connect = (a, b) => {
    up.add(pair(ids[a].podId, ids[b].podId))
    for (const [x, y] of [[a, b], [b, a]]) { const { registry } = nodes.get(ids[x].podId); registry.addPeer(ids[y].podId); registry.connect(ids[y].podId) }
  }
  const disconnect = (a, b) => {
    up.delete(pair(ids[a].podId, ids[b].podId))
    for (const [x, y] of [[a, b], [b, a]]) nodes.get(ids[x].podId).registry.disconnect(ids[y].podId)
  }
  const pages = {}
  const load = (name) => {
    const page = pages[name] = {}
    page.handle = attachService(makeNode(name), null, createGrantLogService({ resource: RESOURCE, founder: ids.alice.podId, onReady: (api) => { page.api = api } }))
  }
  t.after(() => Object.values(pages).forEach(({ handle }) => handle.teardown()))
  const waitFor = async (fn, what) => {
    const end = performance.now() + 10_000
    while (!fn()) { assert.ok(performance.now() < end, `waiting for: ${what}`); await sleep(5) }
  }
  const writes = (name) => can(pages[name].api)
  const isAdmin = (name, by) => pages[by].api.effective().admins.includes(ids[name].podId)
  /** Only until the record is made: the others have the right time. */
  const revokeBehind = async () => {
    const { now } = Date
    const held = pages.carol.api.toJSON().elements.length
    Date.now = () => now() - HOUR
    let done
    try {
      done = pages.carol.api.revoke(ids.bob.podId, 'write')
      await waitFor(() => pages.carol.api.toJSON().elements.length > held, 'the revocation')
    } finally { Date.now = now }
    return done
  }

  for (const name of ['alice', 'carol', 'dave']) load(name)
  for (const [a, b] of [['alice', 'carol'], ['alice', 'dave'], ['carol', 'dave']]) connect(a, b)
  const { api } = pages.alice
  await api.bootstrapAdmin()
  for (const name of ['carol', 'dave']) await api.grant(ids[name].podId, 'admin')
  await api.grant(ids.bob.podId, 'write')
  for (const name of ['carol', 'dave']) await api.syncWith(ids[name].podId)
  await waitFor(() => writes('carol') && writes('dave') && isAdmin('dave', 'carol') && isAdmin('carol', 'dave'), 'all have the log')
  await sleep(300)

  disconnect('dave', 'alice')
  disconnect('dave', 'carol')
  await revokeBehind()
  await waitFor(() => !writes('alice'), 'alice knows')
  await api.grant(ids.bob.podId, 'write')
  await waitFor(() => writes('alice') && writes('carol'), 'alice grants again')

  disconnect('alice', 'carol')
  pages.carol.handle.teardown()
  load('carol')
  connect('carol', 'dave')
  await waitFor(() => writes('carol'), 'carol has the log from dave')
  await sleep(300)
  await revokeBehind()
  await waitFor(() => !writes('dave'), 'dave knows')
  connect('alice', 'carol')
  connect('alice', 'dave')
  await waitFor(() => !writes('alice'), 'alice knows too')
  await sleep(1000)
  assert.deepEqual(['alice', 'carol', 'dave'].filter(writes), [])
})

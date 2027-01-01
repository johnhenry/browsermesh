// Run with: node --import ./test/_setup-globals.mjs --test test/grant-log-orders.test.mjs
//
// A few admins and peers change, forget and pass on grant logs in random orders. `SEED=<n>` repeats one case, `CASES=<n>` runs more.
// Real identities and signatures; what `createGrantLogService()` sends is sent here directly, so that the order is known.
import { describe, it, before } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { GrantLog } from '../src/grant-log.mjs'
import { GrantLog as PublishedGrantLog } from 'browsermesh-apps-0.39.0'
import { IdentityWallet, MeshIdentityManager } from '@johnhenry/browsermesh-core'

const RESOURCE = 's3:photos'
const WRITE = `${RESOURCE}:write`
/** alice made the resource; the first three are admins. bob is the one whose access changes. */
const NAMES = ['alice', 'carol', 'dave', 'emma', 'frank', 'gina']
const ADMINS = NAMES.slice(0, 3)
const registry = { grantCapabilities() {}, revokeCapabilities() {} }

const ids = {}
before(async () => {
  for (const name of [...NAMES, 'bob']) {
    const wallet = new IdentityWallet({ identityManager: new MeshIdentityManager({}) })
    ids[name] = { wallet, podId: (await wallet.createIdentity(name)).podId }
  }
})

function randomFrom(seed) { // mulberry32
  let state = seed >>> 0
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), state | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32
  }
  return { next, pick: (list) => list[Math.floor(next() * list.length)], shuffle: (list) => list.map((one) => [next(), one]).sort(([a], [b]) => a - b).map(([, one]) => one) }
}

const orSet = (elements) => ({ elements: elements.map((element) => ({ element, tags: ['r'] })), tombstones: [] })
const elementsOf = (log) => log.toJSON().elements.map(({ element }) => element)
/** The name of a record in `after`: the hash of what its first signature covers. */
const nameOf = ({ action, at, pubKey, scope, signedBy }) => createHash('sha256').update(JSON.stringify({ action, at, pubKey, scope, signedBy })).digest('base64url')

class World {
  /** @param {string[]} published - The names of those that run 0.39.0. @param {object} [random] - Also for the times of the records. */
  constructor(published = [], random = null) {
    this.published = published
    /** Who signs as 0.39.0 does, also when `published` is changed later. */
    this.signsAsPublished = new Set(published.map((name) => ids[name].podId))
    this.random = random
    this.logs = {}
    this.now = 1.8e12
    /** How far the clock of each is ahead, in ms. */
    this.ahead = {}
    /** What the signer of a record really knew about the same: what it held then, and what those knew. By `keyOf()`. */
    this.truth = new Map()
    this.names = new Set()
    this.all = new Set()
    for (const name of NAMES) this.open(name)
  }

  open(name) {
    const Log = this.published.includes(name) ? PublishedGrantLog : GrantLog
    this.logs[name] = new Log({ resource: RESOURCE, wallet: ids[name].wallet, localPodId: ids[name].podId, founder: ids.alice.podId, registry })
  }

  about(name) {
    return elementsOf(this.logs[name]).map((element) => JSON.parse(element)).filter(({ pubKey, scope }) => pubKey === ids.bob.podId && scope === WRITE)
  }

  can(name) { return this.logs[name].effective().grants[ids.bob.podId]?.includes(WRITE) ?? false }

  isAdmin(name, by = name) { return this.logs[by].effective().admins.includes(ids[name].podId) }

  async at(name, fn) {
    const { now } = Date
    this.now += 1000
    Date.now = () => this.now + (this.ahead[name] ?? 0)
    const { random } = this
    if (random) crypto.getRandomValues = (array) => array.map(() => Math.floor(random.next() * 2 ** (8 * array.BYTES_PER_ELEMENT)))
    try { return await fn() } finally {
      Date.now = now
      if (random) delete crypto.getRandomValues // the one of its prototype
    }
  }

  async start() {
    await this.at('alice', () => this.logs.alice.bootstrapAdmin())
    for (const name of ADMINS.slice(1)) await this.at('alice', () => this.logs.alice.grant(ids[name].podId, 'admin'))
    for (const name of NAMES.slice(3)) await this.at('alice', () => this.logs.alice.grant(ids[name].podId, 'read'))
    await this.settle(NAMES)
  }

  /**
   * Which record it is: not by its name, or two with the same one would pass for one here too. 0.39.0 can sign two with the same name,
   * when its clock is behind and its store was opened again. That ends when it is updated, so those are one here.
   */
  keyOf(record) { return this.signsAsPublished.has(record.signedBy) ? nameOf(record) : JSON.stringify(record) }

  async change(name, action) {
    const held = this.about(name)
    const knew = new Set(held.flatMap((record) => [this.keyOf(record), ...this.truth.get(this.keyOf(record))]))
    const names = new Set([...knew].map((key) => key.startsWith('{') ? nameOf(JSON.parse(key)) : key))
    await this.at(name, () => this.logs[name][action](ids.bob.podId, 'write'))
    const before = new Set(held.map((record) => JSON.stringify(record)))
    const made = this.about(name).filter((record) => !before.has(JSON.stringify(record))).sort((a, b) => a.at - b.at)
    for (const record of made) {
      assert.ok(record.after.length <= 64, `${record.after.length} names`)
      for (const other of record.after) assert.ok(names.has(other), 'it names only what its signer knew')
      const key = this.keyOf(record)
      // Otherwise who knew the earlier one would know this one too.
      if (key !== nameOf(record)) assert.ok(!this.truth.has(key) && !this.names.has(nameOf(record)), 'a change is a record that was never there before')
      this.names.add(nameOf(record))
      this.truth.set(key, new Set([...this.truth.get(key) ?? [], ...knew]))
      knew.add(key)
      names.add(nameOf(record))
    }
    this.remember()
    return made
  }

  /** Every record that was ever held somewhere, for somebody who passes on old ones. */
  remember() {
    for (const log of Object.values(this.logs)) for (const element of elementsOf(log)) this.all.add(element)
  }

  /** Somebody who is no admin passes on old records, in any order and not all of them. */
  async replay(from, to, { next, shuffle }) {
    const some = shuffle([...this.all].filter(() => next() < 0.5))
    await this.logs[to].mergeFrom(ids[from].podId, orSet(some))
  }

  /** An admin sends its log, and gets back what it has forgotten, as the service does it. */
  async send(from, to, { later = false } = {}) {
    if (from === to || !this.isAdmin(from)) return
    const elements = this.logs[from].outgoing()
    await this.logs[to].mergeFrom(ids[from].podId, orSet(elements))
    if (!this.isAdmin(from, to)) return
    const back = this.logs[to].forgottenBy([ids[from].podId], new Set(), new Set(elements))
    if (back.length === 0) return
    const answer = () => this.logs[from].mergeFrom(ids[to].podId, orSet(back))
    if (later) return answer
    await answer()
  }

  async settle(online) {
    for (let i = 0; i < 3; i += 1) for (const from of online) for (const to of online) await this.send(from, to)
  }

  /** Who was an admin since when, as far as the log shows. Nobody is removed here. */
  adminsSince(name) {
    const since = new Map()
    const made = elementsOf(this.logs[name]).map((element) => JSON.parse(element)).filter(({ scope }) => scope === `${RESOURCE}:admin`).sort((a, b) => a.at - b.at)
    for (const { pubKey, signedBy, at } of made) if (!since.has(pubKey) && (signedBy === pubKey || since.has(signedBy))) since.set(pubKey, at)
    return since
  }

  /**
   * Access only through a grant whose signer really knew every revocation that is held there. Not one of which the log does not show
   * that its signer was an admin then: who passes on a revocation can leave that out, as he can leave out the revocation.
   * With wrong clocks, one grant can have known one revocation, and another grant the other one: that ends both.
   */
  checkSafe() {
    for (const name of NAMES) {
      if (!this.can(name)) continue
      const records = this.about(name)
      const since = this.adminsSince(name)
      const revocations = records.filter(({ action, signedBy, at }) => action === 'revoke' && since.get(signedBy) < at).map((record) => this.keyOf(record))
      const grants = records.filter(({ action }) => action === 'grant').map((record) => this.truth.get(this.keyOf(record)))
      const safe = Object.keys(this.ahead).length > 0
        ? grants.length > 0 && revocations.every((one) => grants.some((knew) => knew.has(one)))
        : grants.some((knew) => revocations.every((one) => knew.has(one)))
      assert.ok(safe, `${name} gives access over a revocation that no grant knew`)
    }
  }
}

/** A case: changes, lost messages, reopened stores. Then only `online` are there. */
async function play(seed, publishedOf, { replays = false, wrongClocks = false, forgetful = false } = {}) {
  const random = randomFrom(seed)
  const world = new World(publishedOf(random), random)
  if (wrongClocks) for (const name of ADMINS) world.ahead[name] = random.pick([0, -600_000, 600_000])
  await world.start()
  for (let step = 0; step < (forgetful ? 30 : 14); step += 1) {
    const what = random.next()
    const admin = random.pick(ADMINS)
    if (what < 0.45) {
      if (world.isAdmin(admin)) await world.change(admin, random.pick(['grant', 'revoke'])).catch((err) => { if (!/still has/.test(err.message)) throw err })
    } else if (what < 0.8) await world.send(admin, random.pick(NAMES))
    else if (what < (forgetful ? 0.8 : 0.9)) {
      if (replays) await world.replay(random.pick(NAMES.slice(3)), random.pick(NAMES), random)
    } else {
      world.open(admin)
      if (admin === 'alice') await world.at('alice', () => world.logs.alice.bootstrapAdmin())
      else if (forgetful) for (const from of random.shuffle(ADMINS).slice(0, 2)) await world.send(from, admin)
    }
    world.checkSafe()
  }
  // One admin opens its store again while another one is away.
  const away = random.pick(ADMINS.slice(1))
  const online = NAMES.filter((name) => name !== away && (name === 'alice' || random.next() < 0.8))
  world.open('alice')
  await world.at('alice', () => world.logs.alice.bootstrapAdmin())
  for (const name of NAMES.slice(3)) await world.at('alice', () => world.logs.alice.grant(ids[name].podId, 'read'))
  return { world, random, online }
}

const denied = (world, names) => names.filter((name) => world.isAdmin('alice', name) && !world.can(name))

/** alice grants, all get it at once, and then their answers come, in any order. @returns {Promise<boolean>} Whether all have the access, and alice was told of nothing. */
async function grantOnce({ world, random, online }) {
  await world.change('alice', 'grant')
  const answers = []
  for (const name of random.shuffle(online)) answers.push(await world.send('alice', name, { later: true }))
  world.checkSafe()
  for (const answer of random.shuffle(answers)) { await answer?.(); world.checkSafe() }
  return !answers.some(Boolean) && denied(world, online).length === 0
}

/** All records in any order, one by one or in parts, into the logs of admins and of another peer, with both releases: the same access at the end. */
async function checkSame({ world, random }) {
  world.remember()
  const show = (log) => {
    const { admins, grants } = log.effective()
    return JSON.stringify([admins.toSorted(), Object.entries(grants).map(([id, scopes]) => [id, scopes.toSorted()]).toSorted()])
  }
  const results = new Set()
  for (const [name, published] of [['gina', false], ['gina', true], ['alice', false], ['alice', true], ['carol', false], ['dave', true]]) {
    world.published = published ? [name] : []
    world.open(name)
    const rest = random.shuffle([...world.all])
    while (rest.length > 0) await world.logs[name].mergeRemote(orSet(rest.splice(0, 1 + Math.floor(random.next() * 4))))
    world.checkSafe()
    results.add(show(world.logs[name]) + world.logs[name].digest())
  }
  assert.equal(results.size, 1, 'the order, or the release, makes a difference')
}

/** Runs `test` for many seeds, and says with which one it failed. */
async function cases(count, test) {
  const only = process.env.SEED
  for (const seed of only ? [Number(only)] : Array.from({ length: Number(process.env.CASES ?? count) }, (_, i) => i + 1)) {
    try { await test(seed) } catch (err) {
      throw new Error(`SEED=${seed}: ${err.message}`, { cause: err })
    }
  }
}

it('a peer that holds only an older revocation, and an admin that is away: the second grant() counts everywhere', async () => {
  const world = new World()
  await world.start()
  const [first] = await world.change('alice', 'revoke')
  for (const name of ['carol', 'emma', 'frank']) await world.send('alice', name)
  await world.change('carol', 'revoke') // knows the first
  await world.send('carol', 'frank') // emma does not hear of it
  world.open('alice')
  await world.at('alice', () => world.logs.alice.bootstrapAdmin())
  const online = ['alice', 'emma', 'frank']
  const random = randomFrom(1)
  assert.equal(await grantOnce({ world, random, online }), false)
  assert.deepEqual(online.map((name) => world.can(name)), [false, false, false])
  assert.equal(await grantOnce({ world, random, online }), true)
  assert.deepEqual(online.map((name) => world.can(name)), [true, true, true])
  const grant = world.about('alice').filter(({ action }) => action === 'grant').at(-1)
  assert.ok(grant.after.includes(nameOf(first)), 'the older one is named too: emma cannot find it through the other one')
  // The next one names only the last grant again.
  const [next] = await world.change('alice', 'grant')
  assert.deepEqual(next.after, [nameOf(grant)])
})

it('many revocations by an admin that is not known any more: at most 64 names in each record, and none is left out', async () => {
  const world = new World()
  await world.start()
  const base = elementsOf(world.logs.carol)
  for (let i = 0; i < 150; i += 1) { // carol is on many devices
    world.open('carol')
    await world.logs.carol.mergeRemote(orSet(base))
    await world.change('carol', 'revoke')
    await world.send('carol', 'emma')
  }
  world.open('alice')
  await world.at('alice', () => world.logs.alice.bootstrapAdmin())
  const all = { world, random: randomFrom(1), online: ['alice', 'emma', 'gina'] }
  await grantOnce(all)
  const made = await world.change('alice', 'grant') // `change()` checks the number of names
  assert.equal(made.length, 3)
  await world.settle(['alice', 'emma', 'gina'])
  assert.deepEqual(['alice', 'emma', 'gina'].map((name) => world.can(name)), [true, true, true])
})

describe('random orders', () => {
  /** With more disagreements than one, a peer may see that the grant lacks something only when another peer has told its part. */
  const MAX_GRANTS = 4
  const kinds = [
    ['this release', () => []],
    ['together with 0.39.0', ({ next }) => NAMES.slice(1).filter(() => next() < 0.5)],
  ]
  for (const [name, publishedOf] of kinds) {
    it(`${name}: a revoked peer has access only by a grant that knew, all agree, and a few grants are enough`, { timeout: 240_000 }, async (t) => {
      const needed = {}
      await cases(130, async (seed) => {
        const state = await play(seed, publishedOf)
        let grants = 1
        while (!await grantOnce(state)) {
          assert.ok(grants < MAX_GRANTS, `after ${grants} grants, without access: ${denied(state.world, state.online)}`)
          grants += 1
        }
        needed[grants] = (needed[grants] ?? 0) + 1
        await checkSame(state)
      })
      t.diagnostic(`grants needed: ${JSON.stringify(needed)}`)
    })
  }

  it('with old records that somebody passes on again, wrong clocks, and 0.39.0 anywhere: a revoked peer has access only by a grant that knew, and all agree', { timeout: 240_000 }, async () => {
    await cases(90, async (seed) => {
      const state = await play(seed, ({ next }) => NAMES.filter(() => next() < 0.4), { replays: true, wrongClocks: seed % 2 === 0 })
      for (let i = 0; i < 2; i += 1) await grantOnce(state)
      await checkSame(state)
    })
  })

  // An admin that counts up from the same record as before it forgot: two of its records must not pass for one.
  it('wrong clocks, and admins whose page is loaded again and again: a revoked peer has access only by a grant that knew, and all agree', { timeout: 240_000 }, async () => {
    await cases(60, async (seed) => {
      const state = await play(seed, () => [], { wrongClocks: true, forgetful: true })
      for (let i = 0; i < 2; i += 1) await grantOnce(state)
      await checkSame(state)
    })
  })
})

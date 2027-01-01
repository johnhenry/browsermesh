// Run with: node --import ./test/_setup-globals.mjs --test test/grant-log-known.test.mjs
//
// Which of a grant and a revocation counts when their admins did not know of each other, whatever their clocks say (#657).
// Real identities and signatures. "An earlier release" is the published one, which keeps the records without what they knew.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { GrantLog } from '../src/grant-log.mjs'
import { Weighing, work } from '../src/internal/grant-weigh.mjs'
import { GrantLog as OldGrantLog } from 'browsermesh-apps-0.38.1'
import { IdentityWallet, MeshIdentityManager } from '@johnhenry/browsermesh-core'

const RESOURCE = 's3:photos'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const WRITE = `${RESOURCE}:write`

async function createPeer(label) {
  const wallet = new IdentityWallet({ identityManager: new MeshIdentityManager({}) })
  const { podId } = await wallet.createIdentity(label)
  return { label, podId, wallet }
}

/** Some admins, whose logs are the same, and `bob`, who may write. `clocks`: how far the clock of each is ahead. */
async function admins(t, names, { clocks = {}, old = [], granted = true } = {}) {
  const peers = Object.fromEntries(await Promise.all([...names, 'bob'].map(async (name) => [name, await createPeer(name)])))
  const [first] = names
  const heldBack = []
  const { now } = Date
  const open = (name) => {
    const { wallet, podId } = peers[name]
    const Log = old.includes(name) ? OldGrantLog : GrantLog
    const log = new Log({
      resource: RESOURCE, wallet, localPodId: podId, founder: peers[first].podId, registry: { grantCapabilities() {}, revokeCapabilities() {} },
      onHeldBack: ({ pubKey, scopes, by }) => heldBack.push([name, pubKey === peers.bob.podId ? 'bob' : pubKey, scopes, by.map((id) => names.find((n) => peers[n].podId === id))]),
    })
    const change = (what) => async (...args) => {
      const ahead = clocks[name] ?? 0
      t.mock.method(Date, 'now', () => now() + ahead)
      try { return await log[what](...args) } finally { Date.now.mock.restore() }
    }
    return { log, podId, grant: change('grant'), revoke: change('revoke'), bootstrapAdmin: change('bootstrapAdmin') }
  }
  const all = Object.fromEntries(names.map((name) => [name, open(name)]))
  await all[first].bootstrapAdmin()
  for (const name of names.slice(1)) await all[first].grant(peers[name].podId, 'admin')
  if (granted) await all[first].grant(peers.bob.podId, 'write')
  /** `from` gives `to` its whole log. */
  const give = async (from, ...to) => { for (const name of to) await all[name].log.mergeRemote(all[from].log.toJSON()) }
  const giveAll = async () => { for (let i = 0; i < 2; i += 1) for (const from of names) await give(from, ...names.filter((n) => n !== from)) }
  await giveAll()
  const can = (log) => (log.log ?? log).effective().grants[peers.bob.podId]?.includes(WRITE) ?? false
  return { all, peers, bob: peers.bob.podId, heldBack, open, give, giveAll, can, whoCan: () => names.map((name) => can(all[name])) }
}

const elementsOf = ({ log }) => log.toJSON().elements.map(({ element }) => element)
const orSet = (elements) => ({ elements: elements.map((element) => ({ element, tags: ['r'] })), tombstones: [] })
const without = (element) => { const { v, after, signature2, ...rest } = JSON.parse(element); return JSON.stringify(rest) }
/** The records about bob that `after` has and `before` does not. */
const added = (before, after) => after.filter((element) => !before.includes(element))

function * permutations(list) {
  if (list.length < 2) { yield list; return }
  for (const [i, one] of list.entries()) for (const rest of permutations(list.toSpliced(i, 1))) yield [one, ...rest]
}

for (const [what, clocks] of [['of the one that grants is ahead', { alice: 600_000 }], ['of the one that revokes is ahead', { carol: 600_000 }], ['are right', {}]]) {
  it(`the clocks ${what}: a revocation counts over a grant that did not know of it, until somebody who does grants again`, async (t) => {
    const { all: { alice, carol }, bob, heldBack, giveAll, whoCan } = await admins(t, ['alice', 'carol'], { clocks })
    await carol.revoke(bob, 'write')
    await sleep(5)
    await alice.grant(bob, 'write')
    assert.deepEqual(whoCan(), [true, false])
    await giveAll()
    assert.deepEqual(whoCan(), [false, false])
    assert.deepEqual(heldBack.toSorted(), [['alice', 'bob', [WRITE], ['alice']], ['carol', 'bob', [WRITE], ['alice']]])
    await alice.grant(bob, 'write')
    await giveAll()
    assert.deepEqual(whoCan(), [true, true])
    // And the other way round.
    await alice.revoke(bob, 'write')
    await giveAll()
    assert.deepEqual(whoCan(), [false, false])
    assert.equal(heldBack.length, 2)
  })
}

it('two admins that hold back the grants of each other: after their logs are the same, one grant() is enough', async (t) => {
  for (const who of ['alice', 'carol']) {
    const { all, bob, giveAll, whoCan } = await admins(t, ['alice', 'carol'], { clocks: { alice: 600_000 } })
    for (let round = 0; round < 3; round += 1) {
      for (const name of ['alice', 'carol']) { await all[name].revoke(bob, 'write'); await all[name].grant(bob, 'write') }
      assert.deepEqual(whoCan(), [true, true])
      await giveAll()
      assert.deepEqual(whoCan(), [false, false], `round ${round}`)
    }
    await all[who].grant(bob, 'write')
    await giveAll()
    assert.deepEqual(whoCan(), [true, true])
  }
})

it('three admins, and their records in every order: never access while a revocation is not known to the grant, and the same at the end', async (t) => {
  const { all: { alice, carol, dave }, bob, give, can, open } = await admins(t, ['alice', 'carol', 'dave'], { clocks: { alice: 600_000, dave: -600_000 } })
  const base = elementsOf(alice)
  await carol.revoke(bob, 'write')
  await alice.grant(bob, 'write') // does not know of it
  await dave.revoke(bob, 'write') // neither
  await give('alice', 'dave'); await give('carol', 'dave')
  await dave.grant(bob, 'write') // knows all three
  await give('dave', 'carol')
  await carol.revoke(bob, 'write')
  await carol.grant(bob, 'write') // knows all through the one before
  await give('carol', 'alice', 'dave')
  const records = added(base, elementsOf(carol))
  assert.equal(records.length, 6)
  assert.ok(JSON.parse(records.at(-1)).after)
  const parsed = records.map((element) => JSON.parse(element))
  const revocations = records.filter((_, i) => parsed[i].action === 'revoke')
  const last = records.find((_, i) => parsed[i].signedBy === carol.podId && parsed[i].action === 'grant')
  let orders = 0
  for (const order of permutations(records)) {
    const log = open('dave')
    await log.log.mergeRemote(orSet(base))
    const here = new Set()
    for (const element of order) {
      await log.log.mergeRemote(orSet([element]))
      here.add(element)
      const held = revocations.filter((one) => here.has(one)).length
      // With all of them it is there. With a revocation and without the last grant or the one before it, only if a grant knows each that is here.
      if (held > 0 && ![...here].some((one) => JSON.parse(one).action === 'grant')) assert.equal(can(log), false)
      if (here.size === records.length) assert.equal(can(log), true)
      if (held === 3 && !here.has(last)) assert.equal(can(log), false)
    }
    orders += 1
  }
  assert.equal(orders, 720)
  for (const log of [alice, carol, dave]) assert.equal(can(log), true)
})

it('a grant that names a record that is not here does not count over a revocation, and does when it arrives', async (t) => {
  const { all: { alice, carol }, bob, give, can, open } = await admins(t, ['alice', 'carol'])
  const base = elementsOf(alice)
  await alice.revoke(bob, 'write')
  const [first] = added(base, elementsOf(alice))
  await give('alice', 'carol')
  await carol.revoke(bob, 'write') // knows the first
  const [middle] = added([...base, first], elementsOf(carol))
  await carol.grant(bob, 'write') // knows the middle one only, and the first through it
  const [grant] = added([...base, first, middle], elementsOf(carol))
  assert.equal(JSON.parse(grant).after.length, 1)
  const log = open('alice')
  await log.log.mergeRemote(orSet(base))
  await log.log.mergeRemote(orSet([first]))
  await log.log.mergeRemote(orSet([grant]))
  assert.equal(can(log), false)
  await log.log.mergeRemote(orSet([middle]))
  assert.equal(can(log), true)
})

it('more records that nothing knows than one can name: none is left out', async (t) => {
  const { all: { alice, carol }, peers, bob, give, giveAll, whoCan } = await admins(t, ['alice', 'carol'])
  const base = alice.log.toJSON()
  // carol is on many devices, none of which has heard of the others.
  const { now } = Date
  for (let i = 0; i < 150; i += 1) {
    t.mock.method(Date, 'now', () => now() + i * 1000)
    const one = new GrantLog({ resource: RESOURCE, wallet: peers.carol.wallet, localPodId: carol.podId, founder: alice.podId, registry: { grantCapabilities() {}, revokeCapabilities() {} } })
    await one.mergeRemote(base)
    await one.revoke(bob, 'write')
    await carol.log.mergeRemote(one.toJSON())
    Date.now.mock.restore()
  }
  await give('carol', 'alice')
  const before = elementsOf(alice)
  await alice.grant(bob, 'write')
  const made = added(before, elementsOf(alice)).map((element) => JSON.parse(element))
  assert.equal(made.length, 3)
  for (const { after, action } of made) { assert.ok(after.length <= 64); assert.equal(action, 'grant') }
  await giveAll()
  assert.deepEqual(whoCan(), [true, true])
  await carol.revoke(bob, 'write')
  await giveAll()
  assert.deepEqual(whoCan(), [false, false])
})

it('an admin that was just opened grants before the logs have come: held back, and told; after them one grant() is enough', async (t) => {
  const { all, bob, heldBack, open, giveAll, whoCan, can } = await admins(t, ['alice', 'carol'])
  await all.carol.revoke(bob, 'write')
  await giveAll()
  all.alice = open('alice') // its log is empty
  await all.alice.bootstrapAdmin()
  await all.alice.grant(bob, 'write')
  assert.equal(can(all.alice), true)
  await giveAll()
  assert.deepEqual(whoCan(), [false, false])
  assert.deepEqual(heldBack.toSorted(), [['alice', 'bob', [WRITE], ['alice']], ['carol', 'bob', [WRITE], ['alice']]])
  await all.alice.grant(bob, 'write')
  await giveAll()
  assert.deepEqual(whoCan(), [true, true])
})

it('who may be an admin follows the same rule', async (t) => {
  const { all: { alice, carol, dave }, giveAll } = await admins(t, ['alice', 'carol', 'dave'], { clocks: { carol: 600_000 } })
  await alice.revoke(dave.podId, 'admin')
  await carol.grant(dave.podId, 'admin')
  await giveAll()
  for (const { log } of [alice, carol]) assert.deepEqual(log.effective().admins.toSorted(), [alice.podId, carol.podId].toSorted())
  await carol.grant(dave.podId, 'admin')
  await giveAll()
  for (const { log } of [alice, carol, dave]) assert.equal(log.effective().admins.length, 3)
})

it('since when a scope is revoked: since the revocation that no grant knew', async (t) => {
  const { all: { alice, carol }, bob, giveAll } = await admins(t, ['alice', 'carol'], { clocks: { alice: 600_000 } })
  await carol.revoke(bob, 'write')
  const { at } = elementsOf(carol).map((element) => JSON.parse(element)).find(({ action }) => action === 'revoke')
  await alice.grant(bob, 'write')
  await giveAll()
  for (const { log } of [alice, carol]) assert.equal(log.revokedAt(bob, 'write'), at)
  await alice.grant(bob, 'write')
  assert.equal(alice.log.revokedAt(bob, 'write'), undefined)
  await alice.revoke(bob, 'write')
  assert.ok(alice.log.revokedAt(bob, 'write') > at)
})

describe('a record from which somebody took what it knew', () => {
  /** carol revoked, and alice, whose clock is ahead, granted without knowing of it. */
  async function setup(t) {
    const clocks = { alice: 600_000 }
    const made = await admins(t, ['alice', 'carol'], { clocks })
    const { all: { alice, carol }, bob } = made
    const base = elementsOf(alice)
    await carol.revoke(bob, 'write')
    clocks.alice += 10_000
    await alice.grant(bob, 'write') // later by the clocks
    const [[revocation], [grant]] = [added(base, elementsOf(carol)), added(base, elementsOf(alice))]
    return { ...made, base, revocation, grant }
  }

  it('is judged by its time, and never takes the place of the whole one, whichever comes first', async (t) => {
    const { base, revocation, grant, open, can } = await setup(t)
    for (const changed of [without(revocation), revocation.replace('"v":2', '"v":3'), revocation.replace(/"after":\["./, '"after":["_')]) {
      assert.notEqual(changed, revocation)
      const log = open('carol')
      await log.log.mergeRemote(orSet([...base, changed, grant]))
      assert.equal(can(log), true) // the README says so
      await log.log.mergeRemote(orSet([revocation]))
      assert.equal(can(log), false)
      await log.log.mergeRemote(orSet([changed]))
      assert.equal(can(log), false)
      assert.equal(elementsOf(log).length, base.length + 2)

      const together = open('carol')
      await together.log.mergeRemote(orSet([...base, changed, grant, revocation]))
      assert.equal(can(together), false)
      assert.equal(together.log.digest(), log.log.digest())
    }
  })

  it('in the whole log of an admin, and the whole record from somebody else: the grant of the admin stays as it was', async (t) => {
    const { all: { alice }, bob, base, revocation, open, can, peers } = await setup(t)
    await alice.log.mergeRemote(orSet([revocation]))
    await alice.grant(bob, 'write') // knows both
    const [grant] = elementsOf(alice).filter((element) => { const r = JSON.parse(element); return r.action === 'grant' && r.pubKey === bob }).toSorted((a, b) => JSON.parse(b).at - JSON.parse(a).at)
    const log = open('carol')
    await log.log.mergeRemote(orSet([...base, revocation, ...elementsOf(alice).filter((e) => !base.includes(e) && e !== revocation).map(without)]))
    assert.equal(can(log), false) // nobody can see that it knew
    await log.log.mergeFrom(peers.bob.podId, orSet([grant])) // bob is no admin
    assert.equal(can(log), false)
    await log.log.mergeFrom(alice.podId, orSet(elementsOf(alice)))
    assert.equal(can(log), true)
  })
})

describe('together with an earlier release', () => {
  it('it takes every record, and passes on what it can keep', async (t) => {
    const { all: { alice, carol, olga }, bob, giveAll, whoCan } = await admins(t, ['alice', 'carol', 'olga'], { old: ['olga'] })
    assert.deepEqual(whoCan(), [true, true, true])
    await alice.revoke(bob, 'write')
    await giveAll()
    assert.deepEqual(whoCan(), [false, false, false])
    await carol.grant(bob, 'write')
    await giveAll()
    assert.deepEqual(whoCan(), [true, true, true])
    assert.equal(carol.log.oldDigest(), olga.log.digest())
    assert.equal(carol.log.digest(), alice.log.digest())
    assert.notEqual(carol.log.digest(), olga.log.digest())
    for (const element of elementsOf(olga)) assert.equal(JSON.parse(element).after, undefined)
  })

  it('its clock does not bring back what was revoked, also when it knew; its revocations are judged by their time', async (t) => {
    const { all: { alice, olga }, bob, heldBack, giveAll, whoCan } = await admins(t, ['alice', 'olga'], { old: ['olga'], clocks: { olga: 600_000 } })
    await alice.revoke(bob, 'write')
    await giveAll()
    await olga.grant(bob, 'write')
    await giveAll()
    assert.deepEqual(whoCan(), [false, true])
    assert.deepEqual(heldBack, [['alice', 'bob', [WRITE], ['olga']]])
    // alice agrees.
    await alice.grant(bob, 'write')
    await giveAll()
    assert.deepEqual(whoCan(), [true, true])
    await olga.revoke(bob, 'write')
    await giveAll()
    assert.deepEqual(whoCan(), [false, false])
  })

  it('a log of before the update is read as before', async (t) => {
    const { all: { olga, otto }, bob, open, peers, giveAll } = await admins(t, ['olga', 'otto'], { old: ['olga', 'otto'], clocks: { otto: 600_000 } })
    await olga.revoke(bob, 'write')
    await otto.grant(bob, 'write')
    await olga.grant(bob, 'read')
    await otto.revoke(olga.podId, 'admin')
    await giveAll()
    const log = new GrantLog({ resource: RESOURCE, wallet: peers.otto.wallet, localPodId: otto.podId, founder: olga.podId, registry: { grantCapabilities() {}, revokeCapabilities() {} } })
    await log.mergeRemote(otto.log.toJSON())
    const sorted = ({ admins: some, grants }) => [some.toSorted(), Object.entries(grants).map(([k, v]) => [k, v.toSorted()]).toSorted()]
    assert.deepEqual(sorted(log.effective()), sorted(otto.log.effective()))
    assert.equal(log.oldDigest(), otto.log.digest())
    assert.equal(log.digest(), otto.log.digest())
    assert.ok(open)
  })
})

describe('weighing grows linearly with the number of records', () => {
  const stepsOf = async (fn) => { const before = work.steps; await fn(); return work.steps - before }

  /** `n` records of different shapes. `names`: how many of those before it each one names. */
  const shapes = {
    'none knows another': () => [],
    'each knows the one before': (i) => [i - 1],
    'grants that each know one half of the revocations': (i, n) => (i < n / 2 ? [] : [i - n / 2]),
    'each names many': (i) => Array.from({ length: 40 }, (_, k) => i - 1 - 3 * k),
  }
  for (const [name, names] of Object.entries(shapes)) {
    it(name, async () => {
      const steps = []
      for (const n of [1000, 4000]) {
        const records = Array.from({ length: n }, (_, i) => ({
          name: `r${i}`, at: i, action: name.startsWith('grants') ? (i < n / 2 ? 'revoke' : 'grant') : i % 3 === 0 ? 'revoke' : 'grant',
          after: names(i, n).filter((k) => k >= 0).map((k) => `r${k}`),
        }))
        steps.push(await stepsOf(() => {
          const weighing = new Weighing((record) => record.name)
          for (const record of records) weighing.add(record)
          weighing.result()
        }))
      }
      // The bits of 64 revocations are one step. Only where many know many, and not all, that part grows faster.
      assert.ok(steps[1] < (name.startsWith('grants') ? 12 : 5) * steps[0], `${steps}`)
      assert.ok(steps[1] < 4000 * 40 * 12, `${steps}`)
    })
  }

  it('a log with many records about one admin, by one that was removed since', async (t) => {
    const { all: { alice, carol, dave }, peers } = await admins(t, ['alice', 'carol', 'dave'])
    const base = alice.log.toJSON()
    const many = []
    for (let i = 0; i < 400; i += 1) {
      const one = new GrantLog({ resource: RESOURCE, wallet: peers.carol.wallet, localPodId: carol.podId, founder: alice.podId, registry: { grantCapabilities() {}, revokeCapabilities() {} } })
      await one.mergeRemote(base)
      await one[i === 0 ? 'revoke' : 'grant'](dave.podId, 'admin')
      many.push(...added(base.elements.map(({ element }) => element), elementsOf({ log: one })))
    }
    await sleep(5)
    await alice.revoke(carol.podId, 'admin')
    const steps = []
    for (const some of [many.slice(0, 100), many]) {
      steps.push(await stepsOf(() => alice.log.mergeFrom(carol.podId, orSet(some))))
      steps.push(await stepsOf(() => alice.grant(peers.bob.podId, 'read')))
    }
    assert.ok(steps[2] < 6 * steps[0] && steps[3] < 6 * steps[1], `${steps}`)
    assert.ok(steps[3] < 400 * 40, `${steps}`)
    assert.equal(alice.log.effective().admins.includes(dave.podId), false)
    await alice.grant(dave.podId, 'admin')
    assert.equal(alice.log.effective().admins.includes(dave.podId), true)
  })
})

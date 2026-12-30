// Many timings of a WebRTC dial, on a clock that is not real (test/helpers/dial-world.mjs says what is real and what is modelled):
// who dials first, how long after that the other one does, the latency each way, a page that is busy or asleep, one that is loaded
// again, one that loses the signalling server, offers that arrive twice. Each runs with this version on both sides, with it on one side
// and release 0.36.0 on the other, and with 0.36.0 on both sides, which is what the rest is compared with.
import { it, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { install, runScenario } from './helpers/dial-world.mjs'
import { scenarios } from './helpers/dial-scenarios.mjs'

const SEEDS = [1, 2, 3]
const PAIRS = [['new', 'new'], ['new', 'old'], ['old', 'new']]

const live = (r) => r.dials.filter((d) => d.live)
const fine = (r) => r.connected && r.unknown === 0 && live(r).every((d) => d.ok)
const tell = (r) => r.dials.map((d) => `${d.by} ${d.ok ? 'connected' : `failed (${d.error})`} after ${d.ms} ms`).join(', ')

const families = Map.groupBy(scenarios(), (s) => s.family)

describe('WebRTC dials at many timings', () => {
  let undo
  before(async () => { undo = await install() })
  after(() => undo())

  const run = async (family, check) => {
    const wrong = []
    for (const scenario of families.get(family)) {
      const released = []
      for (const seed of SEEDS) released.push(await runScenario({ ...scenario, seed }, { lower: 'old', higher: 'old' }))
      const connects = released.every(fine)
      for (const [lower, higher] of PAIRS) {
        for (const seed of SEEDS) {
          const r = await runScenario({ ...scenario, seed }, { lower, higher })
          // Release 0.36.0 fails its own dial if that begins in the few milliseconds in which it answers an offer.
          if (r.collided.includes('old')) continue
          const what = check(r, { before: connects, both: lower === higher })
          if (what) wrong.push(`${what}: ${scenario.name} (lower ${lower}, higher ${higher}, seed ${seed}): ${tell(r)}`)
        }
      }
    }
    assert.equal(wrong.length, 0, `${wrong.length} wrong, among them\n${wrong.slice(0, 8).join('\n')}`)
  }

  const asBefore = (r, { before, both }) => {
    if (before && !r.connected) return 'not connected, and 0.36.0 is'
    if (before && !live(r).every((d) => d.ok)) return 'a dial failed that does not with 0.36.0'
    if (both && r.connected && !live(r).every((d) => d.ok)) return 'a dial failed, and the pair is connected'
    if (both && r.shared !== 0) return 'a connection was made on an offer that an earlier life of the page had taken'
    if (both && r.unknown !== 0) return 'a connection that the manager does not know'
    return null
  }
  // With this version on both sides these all connect, whatever 0.36.0 does.
  const always = (r, about) => asBefore(r, about) ?? (about.both && !fine(r) ? 'not connected' : null)

  for (const family of ['one dial', 'both dial', 'peer just arriving', 'asleep', 'peer comes later', 'reload and dial']) {
    it(family, () => run(family, always))
  }
  // Two offers that arrive together are what 0.36.0 cannot take, so nothing is asked of a pair with it.
  it('offers together', () => run('offers together', (r, about) => (about.both ? always(r, about) : null)))
  it('offers twice', () => run('offers twice', (r, about) => (about.both ? always(r, about) : null)))
  it('registers again', () => run('registers again', asBefore))

  it('a page that is loaded again before the dial is through connects, if this version dials', () => run('reload', (r, about) => (
    asBefore(r, about) ?? (!fine(r) && about.both ? 'not connected' : null)
  )))

  it('both dial, and one is off the server', () => run('both dial, and one is off the server', always))

  it('dialled twice', () => run('dialled twice', always))
  // Also with 0.36.0 on one side: this version closes the connection before the new one, and the other side sees it closed.
  it('connected, and both dial again: one connection is left (#701)', () => run('connected, and both dial again', (r, about) => (
    always(r, about) ?? (r.unknown !== 0 ? 'the connection before is still open' : null)
  )))
  it('dialled again when the peer is back, and no server says so', () => run('dialled again', always))

  // Issue #706. The peer says that it still makes the connection, so the other call does not begin all over.
  it('a connection that is only slow is not replaced by another call', async () => {
    let asked = 0
    const wrong = []
    for (const scenario of families.get('slow, and dialled again')) {
      const { events, name } = scenario
      for (const seed of SEEDS) {
        const alone = await runScenario({ ...scenario, seed, events: events.slice(0, 2) }, { lower: 'new', higher: 'new' })
        const r = await runScenario({ ...scenario, seed }, { lower: 'new', higher: 'new' })
        asked += r.asked
        if (!fine(r) || r.made !== alone.made || r.dials[0].ms !== alone.dials[0].ms) wrong.push(`${name} (seed ${seed}, ${r.made} offers and not ${alone.made}): ${tell(r)}`)
      }
    }
    assert.ok(asked > 100, `the timings meet the case: ${asked}`)
    assert.equal(wrong.length, 0, `${wrong.length} wrong, among them\n${wrong.slice(0, 8).join('\n')}`)
  })
  it('nor is 0.36.0 asked, which would not reply', async () => {
    for (const scenario of families.get('slow, and dialled again')) {
      for (const [lower, higher] of PAIRS.slice(1)) assert.equal((await runScenario(scenario, { lower, higher })).asked, 0, scenario.name)
    }
  })
  it('another call when the peer whose offer won is back, and no server says so', () => run('gave way, and dialled again', always))

  it('where the reply takes too long, asking does not cost a connection that there is without', async () => {
    let asked = 0
    const wrong = []
    for (const scenario of ['slow', 'gave way'].flatMap((what) => families.get(`${what}, and dialled again, 1 s each way`))) {
      for (const seed of SEEDS) {
        const without = await runScenario({ ...scenario, seed }, { lower: 'old', higher: 'new' }) // 0.36.0 is not asked
        const r = await runScenario({ ...scenario, seed }, { lower: 'new', higher: 'new' })
        asked += r.asked
        if (fine(without) && !fine(r)) wrong.push(`${scenario.name} (seed ${seed}): ${tell(r)}`)
      }
    }
    assert.ok(asked > 100, `the timings meet the case: ${asked}`)
    assert.equal(wrong.length, 0, `${wrong.length} wrong, among them\n${wrong.slice(0, 8).join('\n')}`)
  })

  it('a page that is loaded again after its reply is found, as it is where nobody can be asked', async () => {
    let asked = 0
    const wrong = []
    for (const scenario of families.get('reloaded after its reply')) {
      const without = await runScenario(scenario, { lower: 'old', higher: 'new' }) // 0.36.0 is not asked
      const r = await runScenario(scenario, { lower: 'new', higher: 'new' })
      asked += r.asked
      if (fine(without) && !fine(r)) wrong.push(`${scenario.name}: ${tell(r)}`)
    }
    assert.ok(asked > 500, `the timings meet the case: ${asked}`)
    assert.equal(wrong.length, 0, `${wrong.length} wrong, among them\n${wrong.slice(0, 8).join('\n')}`)
  })

  it('a dial that gave way to a page that is gone connects when that page is back (#719)', async () => {
    const wrong = []
    for (const scenario of families.get('gave way to a page that is gone')) {
      // The dial of the lower id does not give way: its own offer is out, and nobody says that the page is back.
      if (scenario.silent && scenario.name.startsWith('higher')) continue
      const r = await runScenario(scenario, { lower: 'new', higher: 'new' })
      if (!fine(r)) wrong.push(`${scenario.name}: ${tell(r)}`)
    }
    assert.equal(wrong.length, 0, `${wrong.length} wrong, among them\n${wrong.slice(0, 8).join('\n')}`)
  })

  it('a no about the offer before does not end the connection that the peer has just offered (#719)', async () => {
    const wrong = []
    for (const scenario of families.get('dials as it is asked, slow devices')) {
      const r = await runScenario(scenario, { lower: 'new', higher: 'new' })
      if (!fine(r)) wrong.push(`${scenario.name}: ${tell(r)}`)
    }
    assert.equal(wrong.length, 0, `${wrong.length} wrong, among them\n${wrong.slice(0, 8).join('\n')}`)
  })

  // Issue #700. Here the runs count too in which 0.36.0 begins its dial while it answers, and its own dial may fail; the pair connects.
  // Not asked where the page on 0.36.0 has the lower id: there each side can give way to the offer of the other, whatever this one does.
  it('a page that is loaded again dials as the fresh offer comes, and never connects to one offer twice', async () => {
    let collided = 0
    const wrong = []
    for (const scenario of families.get('dials as the fresh offer comes')) {
      for (const higher of ['new', 'old']) {
        for (const seed of SEEDS) {
          const r = await runScenario({ ...scenario, seed }, { lower: 'new', higher })
          if (r.collided.includes('old')) collided += 1
          if (!r.connected || r.shared !== 0 || (higher === 'new' && !fine(r))) wrong.push(`${scenario.name} (higher ${higher}, seed ${seed}, ${r.shared} shared): ${tell(r)}`)
        }
      }
    }
    assert.ok(collided > 20, `the timings meet the case: ${collided}`)
    assert.equal(wrong.length, 0, `${wrong.length} wrong, among them\n${wrong.slice(0, 8).join('\n')}`)
  })

  it('a page that is busy as the fresh offer comes does not find another one waiting beside it', async () => {
    const wrong = []
    for (const scenario of families.get('dials and is busy as the fresh offer comes')) {
      for (const higher of ['new', 'old']) {
        for (const seed of SEEDS) {
          const r = await runScenario({ ...scenario, seed }, { lower: 'new', higher })
          if (!r.connected || r.together.length || (higher === 'new' && !fine(r))) wrong.push(`${scenario.name} (higher ${higher}, seed ${seed}, ${r.together.length} together): ${tell(r)}`)
        }
      }
    }
    assert.equal(wrong.length, 0, `${wrong.length} wrong, among them\n${wrong.slice(0, 8).join('\n')}`)
  })

  it('0.36.0 does not get there, so the comparison means something', async () => {
    for (const scenario of families.get('reload')) {
      const r = await runScenario(scenario, { lower: 'old', higher: 'old' })
      assert.equal(fine(r), false, scenario.name)
    }
  })
})

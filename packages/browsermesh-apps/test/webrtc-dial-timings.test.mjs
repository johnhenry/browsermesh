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

  // Both dials share one connection, and the second replaces what the first made, here and in 0.36.0.
  it('dialled twice', { todo: 'https://github.com/johnhenry/browsermesh/issues/697' }, () => run('dialled twice', always))

  it('0.36.0 does not get there, so the comparison means something', async () => {
    for (const scenario of families.get('reload')) {
      const r = await runScenario(scenario, { lower: 'old', higher: 'old' })
      assert.equal(fine(r), false, scenario.name)
    }
  })
})

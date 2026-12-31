// The real-peer tests start over once if the library ends their first connection (#570), and never for another reason.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { patient, watched } from './real-peer/_patience.mjs'

class PC extends EventTarget {
  connectionState = 'new'
  become(state) { this.connectionState = state; this.dispatchEvent(new Event('connectionstatechange')) }
  close() { this.connectionState = 'closed' }
}
const Watched = watched(PC)

/** How often a test runs, what it says, and what it ends with. */
async function outcome(run) {
  let runs = 0
  const said = []
  const start = patient((name, body) => body(), (line) => said.push(line))
  const error = await start('a test', async () => { runs += 1; await run(runs) }).then(() => null, (err) => err.message)
  return { runs, said: said.length, error }
}
const pair = () => [new Watched(), new Watched()]

describe('the patience of the real-peer tests', () => {
  it('starts over, once, when the first connection ends by itself', async () => {
    const ends = () => { const [a, b] = pair(); a.become('connecting'); a.become('closed'); b.close(); throw new Error('timed out') }
    assert.deepEqual(await outcome((n) => { if (n === 1) ends() }), { runs: 2, said: 1, error: null })
    assert.deepEqual(await outcome(ends), { runs: 2, said: 1, error: 'timed out' })
  })

  it('notices it also when the event has not come yet as the test closes the other side', async () => {
    assert.deepEqual(await outcome((n) => { const [a, b] = pair(); if (n > 1) return; a.connectionState = 'closed'; b.close(); throw new Error('x') }), { runs: 2, said: 1, error: null })
  })

  it('does not start over for anything else', async () => {
    const once = { runs: 1, said: 0, error: 'x' }
    const fail = () => { throw new Error('x') }
    assert.deepEqual(await outcome(fail), once, 'no connection')
    assert.deepEqual(await outcome(() => { const [a, b] = pair(); b.close(); a.become('closed'); fail() }), once, 'the code under test closed it')
    assert.deepEqual(await outcome(() => { const [a, b] = pair(); a.become('connected'); b.become('connected'); a.become('closed'); fail() }), once, 'it was up')
    assert.deepEqual(await outcome(() => { pair(); const [c] = pair(); c.become('closed'); fail() }), once, 'a later connection')
  })
})

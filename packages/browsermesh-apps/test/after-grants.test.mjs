import { it } from 'node:test'
import assert from 'node:assert/strict'

import { afterGrants, MAX_HELD_MESSAGES } from '../src/internal/after-grants.mjs'

it('without pending grants a message is handled at once', () => {
  const seen = []
  afterGrants()(() => seen.push('no option'))
  afterGrants(() => null)(() => seen.push('nothing pending'))
  assert.deepEqual(seen, ['no option', 'nothing pending'])
})

it('messages wait in their order, only a limited number of them, and there is room again afterwards', async () => {
  let done
  const pending = new Promise((resolve) => { done = resolve })
  const seen = []
  const after = afterGrants(() => pending)
  for (let i = 0; i <= MAX_HELD_MESSAGES; i++) after(() => seen.push(i))
  assert.deepEqual(seen, [MAX_HELD_MESSAGES], 'the one over the limit does not wait')
  done()
  await pending
  await null
  assert.deepEqual(seen.slice(1), Array.from({ length: MAX_HELD_MESSAGES }, (_, i) => i))
  after(() => seen.push('later'))
  assert.notEqual(seen.at(-1), 'later')
  await null
  assert.equal(seen.at(-1), 'later')
})

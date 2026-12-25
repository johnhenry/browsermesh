import { it } from 'node:test'
import assert from 'node:assert/strict'

import { afterGrants, MAX_HELD_MESSAGES } from '../src/internal/after-grants.mjs'

const flush = () => new Promise((resolve) => setImmediate(resolve))

it('without pending grants a message is handled at once', () => {
  const seen = []
  afterGrants()('a', () => seen.push('no option'))
  afterGrants(() => null)('a', () => seen.push('nothing pending'))
  assert.deepEqual(seen, ['no option', 'nothing pending'])
})

it('each sender has its own queue, in order: a message waits for the earlier ones, also if nothing is pending for it', async () => {
  const gate = Promise.withResolvers()
  let pending = gate.promise
  const seen = []
  const after = afterGrants((from) => (from === 'a' ? pending : null))
  after('a', () => seen.push('a1'))
  pending = null
  after('a', () => seen.push('a2'))
  after('b', () => seen.push('b1'))
  assert.deepEqual(seen, ['b1'])
  gate.resolve()
  await flush()
  assert.deepEqual(seen, ['b1', 'a1', 'a2'])
  after('a', () => seen.push('a3'))
  assert.equal(seen.at(-1), 'a3', 'the queue is empty again')
})

it('when too many of one sender wait, the oldest are dropped and reported, nothing overtakes, and other senders keep theirs', async () => {
  const gate = Promise.withResolvers()
  const seen = []
  const dropped = []
  const after = afterGrants(() => gate.promise, (from) => dropped.push(from))
  after('b', () => seen.push('b'))
  for (let i = 0; i < MAX_HELD_MESSAGES + 3; i++) after('a', () => seen.push(i))
  assert.deepEqual([seen, dropped], [[], ['a', 'a', 'a']])
  gate.resolve()
  await flush()
  assert.deepEqual(seen.filter((x) => x !== 'b'), Array.from({ length: MAX_HELD_MESSAGES }, (_, i) => i + 3))
  assert.ok(seen.includes('b'))
})

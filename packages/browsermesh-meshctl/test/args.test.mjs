// argv tokenizing. A pod id is 43 base64url characters, so about 1 in 4096 begins with `--`; no flag is that long.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseCommand, tokenize } from '../src/args.mjs'

const POD = `--${'A'.repeat(41)}`

test('a pod id that begins with -- is a positional, not a flag', () => {
  const { positionals, flags } = tokenize(['pods', 'spawn', POD, '--name', 'worker'])
  assert.deepEqual(positionals, ['pods', 'spawn', POD])
  assert.deepEqual(flags, { name: 'worker' })
  assert.deepEqual(parseCommand(['pods', 'spawn', POD]).positionals, [POD])
})

test('a pod id that begins with -- is the value of the flag before it', () => {
  assert.deepEqual(tokenize(['pods', 'list', '--host', POD, '--json']).flags, { host: POD, json: true })
  assert.deepEqual(tokenize(['pods', 'list', `--host=${POD}`]).flags, { host: POD })
})

test('a pod id after a flag that takes no value stays a positional', () => {
  const { positionals, flags } = tokenize(['pods', 'kill', '--json', POD])
  assert.deepEqual(positionals, ['pods', 'kill', POD])
  assert.deepEqual(flags, { json: true })
})

test('anything that is not exactly 43 base64url characters is still a flag', () => {
  for (const tok of [`--${'a'.repeat(40)}`, `--${'a'.repeat(42)}`, `--${'a'.repeat(40)}.`]) {
    assert.deepEqual(tokenize([tok]), { positionals: [], flags: { [tok.slice(2)]: true }, rest: [] })
    assert.deepEqual(tokenize(['--host', tok]).flags, { host: true, [tok.slice(2)]: true })
  }
  assert.deepEqual(tokenize(['--host', '--json']).flags, { host: true, json: true })
})

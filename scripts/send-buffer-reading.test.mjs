// scripts/send-buffer-reading.mjs (#491): its options and its table. The reading itself needs two real peers and is run by hand.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULTS, parseArgs, summary, table } from './send-buffer-reading.mjs'

describe('send-buffer-reading', () => {
  it('reads its options and refuses what it does not know', () => {
    assert.deepEqual(parseArgs([]), DEFAULTS)
    assert.deepEqual(parseArgs(['--rounds', '3', '--high', '1000', '--low', '10']), { ...DEFAULTS, rounds: 3, high: 1000, low: 10 })
    for (const bad of [['--round', '3'], ['rounds', '3'], ['--rounds', '0'], ['--rounds'], ['--low', '999999']]) assert.throws(() => parseArgs(bad), Error, bad.join(' '))
  })

  it('gives the median, the lowest and the highest', () => {
    assert.deepEqual(summary([3, 1, 2]), ['2.0', '1.0', '3.0'])
    assert.deepEqual(summary([4, 1, 2, 3]), ['2.5', '1.0', '4.0'])
    const run = (bulk, control, held) => ({ bulk, control, held })
    assert.match(table({ off: [run(10, 9, 0)], on: [run(11, 1, 40), run(13, 2, 50)] }), /\| off \| 10\.0 \(10\.0 to 10\.0\) \| 9\.0 .*\n\| on \| 12\.0 \(11\.0 to 13\.0\) \| 1\.5 \(1\.0 to 2\.0\) \| 50 \|$/)
  })
})

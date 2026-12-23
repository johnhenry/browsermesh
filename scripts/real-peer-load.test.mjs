// scripts/real-peer-load.mjs (#495): the measurement script's own logic, with the commands faked.
// It does not run the real-peer suites.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import {
  CONDITIONS, DEFAULT_RUNS, DEFAULT_TIMEOUT_MS, HEAVY_COMMAND,
  parseArgs, realPeerCommand, runMatrix, summarise, renderSummary, loadedNodeDatachannelVersion,
} from './real-peer-load.mjs'

describe('real-peer-load: options', () => {
  it('defaults to 40 runs of every condition, every suite, the CI timeout', () => {
    assert.deepEqual(parseArgs([]), { runs: DEFAULT_RUNS, conditions: CONDITIONS, workspace: null, timeoutMs: DEFAULT_TIMEOUT_MS, out: null })
    assert.equal(DEFAULT_RUNS, 40)
    assert.equal(DEFAULT_TIMEOUT_MS, 15 * 60 * 1000)
  })

  it('reads its flags, and keeps the conditions in their fixed order', () => {
    const o = parseArgs(['--runs', '3', '--conditions', 'paired,idle', '--workspace', '@johnhenry/browsermesh-transport', '--timeout-ms', '5000', '--out', 'x.json'])
    assert.deepEqual(o, { runs: 3, conditions: ['idle', 'paired'], workspace: '@johnhenry/browsermesh-transport', timeoutMs: 5000, out: 'x.json' })
  })

  it('refuses what it does not understand', () => {
    assert.throws(() => parseArgs(['--runs', '0']), /positive integer/)
    assert.throws(() => parseArgs(['--runs']), /needs a value/)
    assert.throws(() => parseArgs(['--conditions', 'idle,busy']), /subset of/)
    assert.throws(() => parseArgs(['--frobnicate']), /Unknown option/)
  })

  it('runs the root script, or one workspace', () => {
    assert.deepEqual(realPeerCommand(null), ['npm', ['run', 'test:real-peer']])
    assert.deepEqual(realPeerCommand('@johnhenry/browsermesh-apps'), ['npm', ['run', 'test:real-peer', '--workspace=@johnhenry/browsermesh-apps']])
  })
})

describe('real-peer-load: the matrix', () => {
  /** A fake `exec` that records what ran and how many ran at once. */
  function fake(outcome = () => ({ ok: true, timedOut: false, code: 0, ms: 1000 })) {
    const calls = []
    let running = 0
    let peak = 0
    const exec = async (command, o) => {
      const heavy = command === HEAVY_COMMAND
      calls.push({ heavy, command, env: o.env, timeoutMs: o.timeoutMs })
      if (!heavy) { running++; peak = Math.max(peak, running) }
      await new Promise((r) => setImmediate(r))
      if (!heavy) running--
      return heavy ? { ok: true, timedOut: false, code: 0, ms: 1 } : outcome(calls.filter((c) => !c.heavy).length)
    }
    return { exec, calls, peak: () => peak }
  }
  const opts = (o) => ({ ...parseArgs([]), runs: 3, ...o })

  it('idle: one run at a time, with REQUIRE_REAL_PEER=1 so a missing binding fails instead of skipping', async () => {
    const f = fake()
    const results = await runMatrix(opts({ conditions: ['idle'] }), { exec: f.exec, load: () => 0.5 })
    assert.equal(results.length, 3)
    assert.equal(f.peak(), 1)
    assert.ok(f.calls.every((c) => c.env.REQUIRE_REAL_PEER === '1'))
    assert.deepEqual(results.map((r) => r.round), [1, 2, 3])
    assert.ok(results.every((r) => r.loadBefore === 0.5))
  })

  it('after-heavy: the heavy command runs before every real-peer run', async () => {
    const f = fake()
    const results = await runMatrix(opts({ conditions: ['after-heavy'] }), { exec: f.exec, load: () => 9 })
    assert.equal(results.length, 3)
    assert.deepEqual(f.calls.map((c) => c.heavy), [true, false, true, false, true, false])
    assert.ok(HEAVY_COMMAND[1].includes('--force'), 'a cached turbo run would not load the machine')
  })

  it('paired: two real-peer runs at the same time, each round', async () => {
    const f = fake()
    const results = await runMatrix(opts({ conditions: ['paired'] }), { exec: f.exec, load: () => 1 })
    assert.equal(results.length, 6)
    assert.equal(f.peak(), 2)
  })

  it('counts a non-zero exit as a failure and a killed run as a stall, and keeps a failing run\'s output', async () => {
    const f = fake((n) => n === 2 ? { ok: false, timedOut: false, code: 1, ms: 3000, tail: 'not ok' }
      : n === 3 ? { ok: false, timedOut: true, code: null, ms: 5000, tail: 'hung' }
        : { ok: true, timedOut: false, code: 0, ms: 1000, tail: 'fine' })
    const results = await runMatrix(opts({ conditions: ['idle'] }), { exec: f.exec, load: () => 2.25 })
    assert.equal(results[0].tail, undefined, 'a passing run does not carry its output')
    assert.equal(results[1].tail, 'not ok')
    const summary = summarise(results)
    assert.deepEqual(summary, [{ condition: 'idle', runs: 3, passed: 1, failed: 1, stalled: 1, medianSeconds: 3, maxLoadBefore: 2.3 }])
    const table = renderSummary(summary)
    assert.match(table, /\| idle \| 3 \| 1 \| 1 \| 1 \| 3 s \| 2\.3 \|/)
  })

  it('summarises only the conditions that ran, in the fixed order', () => {
    const row = (condition, ok) => ({ condition, ok, timedOut: false, ms: 1000, loadBefore: 0 })
    const summary = summarise([row('paired', true), row('idle', false), row('paired', true)])
    assert.deepEqual(summary.map((s) => [s.condition, s.runs, s.passed]), [['idle', 1, 0], ['paired', 2, 2]])
  })
})

describe('real-peer-load: the binding it reports', () => {
  it('is the copy the transport package resolves, which is the one its devDependency allows', async () => {
    const version = await loadedNodeDatachannelVersion()
    if (version === null) return // optional native dependency not installed here
    const pkg = JSON.parse(await readFile(fileURLToPath(new URL('../packages/browsermesh-transport/package.json', import.meta.url)), 'utf8'))
    const floor = pkg.devDependencies['node-datachannel'].replace(/^[\^~]/, '').split('.').map(Number)
    const got = version.split('.').map(Number)
    const cmp = got[0] - floor[0] || got[1] - floor[1] || got[2] - floor[2]
    assert.ok(cmp >= 0, `loaded ${version}, package.json asks for ${pkg.devDependencies['node-datachannel']}`)
  })

  it('is null when it does not resolve', async () => {
    assert.equal(await loadedNodeDatachannelVersion('/nonexistent-root'), null)
  })
})

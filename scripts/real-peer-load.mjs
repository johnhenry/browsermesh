/**
 * real-peer-load.mjs -- measure how often the real-peer suites fail or stall
 * under machine load (#495).
 *
 * The real-peer suites are serialised and kept out of `turbo run test` because
 * they stalled when the machine was busy. This script repeats them under three
 * conditions and counts the failures, so that claim has current numbers:
 *
 *   idle         one run at a time, nothing else started by this script
 *   after-heavy  the heavy command (the whole unit suite, uncached) and then,
 *                at once, one real-peer run
 *   paired       two real-peer runs at the same time
 *
 *   node scripts/real-peer-load.mjs                          40 runs per condition, every real-peer suite
 *   node scripts/real-peer-load.mjs --runs 10 --workspace @johnhenry/browsermesh-transport
 *   node scripts/real-peer-load.mjs --conditions idle,paired --out real-peer-load.json
 *
 * Options:
 *   --runs N            runs per condition (default 40; `paired` does N rounds of two)
 *   --conditions LIST   comma-separated subset of idle,after-heavy,paired (default all, in that order)
 *   --workspace NAME    only that workspace's `test:real-peer` (default: the root script, every suite)
 *   --timeout-ms N      a run still going after this is killed and counted as a stall (default 900000,
 *                       the CI step's 15 minutes)
 *   --out FILE          also write the result as JSON
 *
 * Run it on a machine that is otherwise idle and say so with the numbers: the
 * load average before every run is recorded, and a reading taken while
 * something else is busy measures that something else. A full default run is
 * long (three conditions, 40 runs, minutes each); start with one workspace.
 *
 * The exit code is 0 when the measurement completed, whatever it found.
 */
import { spawn } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { cpus, loadavg } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

export const CONDITIONS = ['idle', 'after-heavy', 'paired']
export const DEFAULT_RUNS = 40
export const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000

/** The heavy command: the unit suites the way `npm test` runs them, with turbo's cache off so they really run. */
export const HEAVY_COMMAND = ['npx', ['turbo', 'run', 'test', '--concurrency=4', '--continue', '--force']]

/**
 * @param {string[]} argv - Arguments after the script name.
 * @returns {{ runs: number, conditions: string[], workspace: string|null, timeoutMs: number, out: string|null }}
 */
export function parseArgs(argv) {
  const opts = { runs: DEFAULT_RUNS, conditions: [...CONDITIONS], workspace: null, timeoutMs: DEFAULT_TIMEOUT_MS, out: null }
  const positive = (flag, value) => {
    const n = Number(value)
    if (!Number.isSafeInteger(n) || n < 1) throw new Error(`${flag} needs a positive integer, got ${value}`)
    return n
  }
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    const value = () => {
      if (i + 1 >= argv.length) throw new Error(`${flag} needs a value`)
      return argv[++i]
    }
    if (flag === '--runs') opts.runs = positive(flag, value())
    else if (flag === '--timeout-ms') opts.timeoutMs = positive(flag, value())
    else if (flag === '--workspace') opts.workspace = value()
    else if (flag === '--out') opts.out = value()
    else if (flag === '--conditions') {
      const list = value().split(',').map((s) => s.trim()).filter(Boolean)
      const unknown = list.filter((c) => !CONDITIONS.includes(c))
      if (unknown.length > 0 || list.length === 0) {
        throw new Error(`--conditions takes a comma-separated subset of ${CONDITIONS.join(',')}, got ${list.join(',') || 'nothing'}`)
      }
      opts.conditions = CONDITIONS.filter((c) => list.includes(c))
    } else throw new Error(`Unknown option: ${flag}`)
  }
  return opts
}

/** The real-peer command for the whole repository, or for one workspace. */
export function realPeerCommand(workspace) {
  return ['npm', workspace ? ['run', 'test:real-peer', `--workspace=${workspace}`] : ['run', 'test:real-peer']]
}

/**
 * The version of `node-datachannel` the real-peer suites load: the one that
 * resolves from the transport package, which is not necessarily the only copy
 * installed (`webrtc-polyfill` nests an older one).
 * @returns {Promise<string|null>} `null` when it is not installed.
 */
export async function loadedNodeDatachannelVersion(root = ROOT) {
  try {
    const require = createRequire(join(root, 'packages', 'browsermesh-transport', 'package.json'))
    const entry = require.resolve('node-datachannel')
    const marker = `${join('node_modules', 'node-datachannel')}`
    const dir = entry.slice(0, entry.lastIndexOf(marker) + marker.length)
    return JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')).version
  } catch {
    return null
  }
}

/** Run one command to its end. Never rejects. */
function execute([cmd, args], { timeoutMs, env }) {
  return new Promise((resolve) => {
    const started = Date.now()
    const child = spawn(cmd, args, { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let tail = ''
    const keep = (chunk) => { tail = (tail + chunk).slice(-4000) }
    child.stdout.on('data', keep)
    child.stderr.on('data', keep)
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL') }, timeoutMs)
    const done = (code) => {
      clearTimeout(timer)
      resolve({ ok: code === 0 && !timedOut, timedOut, code, ms: Date.now() - started, tail })
    }
    child.on('error', (err) => { keep(String(err)); done(null) })
    child.on('exit', (code) => done(code))
  })
}

/**
 * Run the matrix.
 *
 * @param {object} opts - From `parseArgs`.
 * @param {object} [hooks]
 * @param {(command: [string, string[]], o: { timeoutMs: number, env: object }) => Promise<{ ok: boolean, timedOut: boolean, code: number|null, ms: number, tail?: string }>} [hooks.exec]
 * @param {() => number} [hooks.load] - The one-minute load average.
 * @param {(line: string) => void} [hooks.log]
 * @returns {Promise<Array<{ condition: string, round: number, ok: boolean, timedOut: boolean, code: number|null, ms: number, loadBefore: number, tail?: string }>>}
 */
export async function runMatrix(opts, { exec = execute, load = () => loadavg()[0], log = () => {} } = {}) {
  const env = { ...process.env, REQUIRE_REAL_PEER: '1' }
  const command = realPeerCommand(opts.workspace)
  const one = async (condition, round) => {
    const loadBefore = load()
    const r = await exec(command, { timeoutMs: opts.timeoutMs, env })
    log(`${condition} ${round}/${opts.runs}: ${r.ok ? 'pass' : r.timedOut ? 'STALL (killed)' : `FAIL (exit ${r.code})`} in ${(r.ms / 1000).toFixed(1)} s, load before ${loadBefore.toFixed(1)}`)
    return { condition, round, loadBefore, ...r, ...(r.ok ? { tail: undefined } : {}) }
  }
  const results = []
  for (const condition of opts.conditions) {
    for (let round = 1; round <= opts.runs; round++) {
      if (condition === 'idle') results.push(await one(condition, round))
      else if (condition === 'after-heavy') {
        // The heavy run's own result is not the measurement; only that it ran.
        await exec(HEAVY_COMMAND, { timeoutMs: opts.timeoutMs, env: process.env })
        results.push(await one(condition, round))
      } else results.push(...await Promise.all([one(condition, round), one(condition, round)]))
    }
  }
  return results
}

/**
 * @param {Array<{ condition: string, ok: boolean, timedOut: boolean, ms: number, loadBefore: number }>} results
 * @returns {Array<{ condition: string, runs: number, passed: number, failed: number, stalled: number, medianSeconds: number, maxLoadBefore: number }>}
 */
export function summarise(results) {
  return CONDITIONS.filter((c) => results.some((r) => r.condition === c)).map((condition) => {
    const rows = results.filter((r) => r.condition === condition)
    const times = rows.map((r) => r.ms).sort((a, b) => a - b)
    const mid = Math.floor(times.length / 2)
    const median = times.length % 2 ? times[mid] : (times[mid - 1] + times[mid]) / 2
    return {
      condition,
      runs: rows.length,
      passed: rows.filter((r) => r.ok).length,
      failed: rows.filter((r) => !r.ok && !r.timedOut).length,
      stalled: rows.filter((r) => r.timedOut).length,
      medianSeconds: Math.round(median / 100) / 10,
      maxLoadBefore: Math.round(Math.max(...rows.map((r) => r.loadBefore)) * 10) / 10,
    }
  })
}

/** The summary as a Markdown table, ready to paste into the issue. */
export function renderSummary(summary) {
  const lines = [
    '| Condition | Runs | Passed | Failed | Stalled (killed) | Median run | Highest load before a run |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ]
  for (const s of summary) {
    lines.push(`| ${s.condition} | ${s.runs} | ${s.passed} | ${s.failed} | ${s.stalled} | ${s.medianSeconds} s | ${s.maxLoadBefore} |`)
  }
  return lines.join('\n')
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let opts
  try { opts = parseArgs(process.argv.slice(2)) } catch (err) {
    console.error(err.message)
    process.exit(2)
  }
  const version = await loadedNodeDatachannelVersion()
  if (!version) {
    console.error('node-datachannel does not resolve from packages/browsermesh-transport: run `npm install` first.')
    process.exit(2)
  }
  const machine = { node: process.version, platform: `${process.platform} ${process.arch}`, cores: cpus().length, loadAtStart: loadavg()[0] }
  console.log(`node-datachannel ${version} (the copy the real-peer suites load), Node ${machine.node}, ${machine.platform}, ${machine.cores} cores, load average ${machine.loadAtStart.toFixed(1)}`)
  console.log(`${opts.runs} runs per condition (${opts.conditions.join(', ')}), ${opts.workspace ?? 'every real-peer suite'}`)
  const results = await runMatrix(opts, { log: console.log })
  const summary = summarise(results)
  console.log(`\n${renderSummary(summary)}`)
  if (opts.out) {
    await writeFile(opts.out, `${JSON.stringify({ nodeDatachannel: version, machine, options: opts, summary, results }, null, 2)}\n`)
    console.log(`\nWrote ${opts.out}`)
  }
}

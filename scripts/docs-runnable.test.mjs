// Every fenced JS block whose first line is `// runnable` is run as written,
// as an ES module, against the workspace packages (README, docs/getting-started.md,
// docs/guide/*, package READMEs). A block that needs a network or a relay is
// marked `// runnable-exempt: <reason>` instead, and the reason is required.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT, trackedMarkdown, packageDirs, runnableBlocks } from './docs-lib.mjs'

const TIMEOUT_MS = 30_000
const CONCURRENCY = 4
// Packages whose Quick start is not a JavaScript module, with the reason.
const NO_RUNNABLE = {
  'browsermesh-meshctl': 'a command line tool: its quick start is shell commands',
}

const SCOPE = (f) => f === 'README.md' || f === 'docs/getting-started.md' || f.startsWith('docs/guide/') || /^packages\/[^/]+\/README\.md$/.test(f)
const blocks = trackedMarkdown().filter(SCOPE).flatMap((f) => runnableBlocks(f, readFileSync(join(ROOT, f), 'utf8')))

describe('runnable documentation blocks', () => {
  it('finds blocks in the root README, the getting-started page and the package READMEs', () => {
    const files = new Set(blocks.map((b) => b.file))
    assert.ok(files.has('README.md'))
    assert.ok(files.has('docs/getting-started.md'))
    for (const d of packageDirs()) {
      if (NO_RUNNABLE[d]) continue
      assert.ok(files.has(`packages/${d}/README.md`), `${d}'s README has a "// runnable" Quick start (or a reasoned entry in NO_RUNNABLE)`)
    }
  })

  it('every exemption carries a reason', () => {
    for (const b of blocks.filter((x) => x.exempt !== null)) {
      assert.ok(b.exempt.length >= 10, `${b.file}:${b.line}: "// runnable-exempt:" needs a reason (say what it needs: a network, a relay)`)
    }
    for (const [d, why] of Object.entries(NO_RUNNABLE)) assert.ok(why.length >= 10, d)
  })

  it('every runnable block runs and exits 0', async () => {
    const tmp = join(ROOT, 'node_modules', '.cache', 'docs-runnable')
    rmSync(tmp, { recursive: true, force: true })
    mkdirSync(tmp, { recursive: true })
    const todo = blocks.filter((b) => b.exempt === null).map((b, i) => ({ ...b, path: join(tmp, `block-${i}.mjs`) }))
    const failures = []
    let next = 0
    const worker = async () => {
      while (next < todo.length) {
        const b = todo[next++]
        writeFileSync(b.path, b.code)
        const r = await run(b.path)
        if (r.code !== 0) failures.push(`${b.file}:${b.line}: ${r.timedOut ? `no exit within ${TIMEOUT_MS / 1000}s` : `exit ${r.code}`}\n${r.stderr.trim().split('\n').slice(0, 8).join('\n')}`)
      }
    }
    try {
      await Promise.all(Array.from({ length: CONCURRENCY }, worker))
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
    assert.deepEqual(failures, [])
  })
})

function run(path) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path], { cwd: ROOT, stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    let timedOut = false
    child.stderr.on('data', (d) => { stderr += d })
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL') }, TIMEOUT_MS)
    child.on('close', (code) => { clearTimeout(timer); resolve({ code: timedOut ? null : code, stderr, timedOut }) })
  })
}

describe('the block parser', () => {
  const md = (first, rest = 'console.log(1)') => `text\n\n\`\`\`js\n${first}\n${rest}\n\`\`\`\n`
  it('picks the marker only on the first line of a js block', () => {
    assert.equal(runnableBlocks('a.md', md('// runnable')).length, 1)
    assert.equal(runnableBlocks('a.md', md('const x = 1', '// runnable')).length, 0)
    assert.equal(runnableBlocks('a.md', '```sh\n// runnable\n```\n').length, 0)
  })
  it('reads an exemption and its reason', () => {
    const [b] = runnableBlocks('a.md', md('// runnable-exempt: needs a signaling server'))
    assert.equal(b.exempt, 'needs a signaling server')
    assert.equal(runnableBlocks('a.md', md('// runnable-exempt:'))[0].exempt, '')
  })
})

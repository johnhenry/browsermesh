// Facts the docs state that the repository can answer: package and example
// counts, the example scripts, peer dependency floors, the root changelog's
// package list, the imports shown in docs, and the command line references.
// (docs/security.md's status table is checked by status-facts.test.mjs, the
// API index by api-index.mjs --check, the design status lines by
// design-status.test.mjs and the wsh peer table by wsh-boundary.test.mjs.)
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT, packageDirs, readJson, trackedMarkdown, importsIn } from './docs-lib.mjs'

const read = (f) => readFileSync(join(ROOT, f), 'utf8')
const NUMBER_WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20 }
const asNumber = (w) => (/^\d+$/.test(w) ? Number(w) : NUMBER_WORDS[w.toLowerCase()])

/** "17 packages", "seventeen npm packages": every count of packages a doc states. */
export function packageCountClaims(text) {
  // A line about where the repository started ("the 11 packages it started with") is history, not a count.
  const current = text.split('\n').filter((l) => !/\b(started with|originally|previously|were consolidated)\b/i.test(l)).join('\n')
  return [...current.matchAll(/\b(\d+|[a-z]+)\s+(?:npm\s+|workspace\s+)?packages\b/gi)]
    .map((m) => ({ n: asNumber(m[1]), text: m[0] }))
    .filter((c) => c.n !== undefined && c.n >= 10)
}

/** "28 examples" and the like. */
export function exampleCountClaims(text) {
  return [...text.matchAll(/\b(\d+|[a-z]+)\s+(?:runnable\s+)?examples\b/gi)]
    .map((m) => ({ n: asNumber(m[1]), text: m[0] }))
    .filter((c) => c.n !== undefined && c.n >= 10)
}

const tuple = (v) => v.replace(/^>=\s*/, '').split('.').map(Number)
const below = (a, b) => { for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i]; return false }

/**
 * `@johnhenry/x` `>=1.2.3` quoted next to each other: a quoted floor may be higher than the
 * peer range's (one entry point can need a newer release), never lower (that install would break).
 */
export function peerFloorProblems(file, text, peers) {
  const problems = []
  for (const m of text.matchAll(/`(@johnhenry\/[\w-]+)`\s*\(?`(>=\s*\d+\.\d+\.\d+)(?:\s*<[\d.]+)?`/g)) {
    const range = peers[m[1]]
    if (!range) continue
    const quoted = m[2].replace(/\s/g, '')
    const actual = range.replace(/\s.*$/, '').replace(/\s/g, '')
    if (below(tuple(quoted), tuple(actual))) problems.push(`${file}: ${m[1]} is quoted as ${quoted} but the peer range is ${range}`)
  }
  return problems
}

/** Long flags a `--help` text lists, one per option line. */
export function helpFlags(help) {
  return [...new Set([...help.matchAll(/^\s{2}(--[\w-]+)/gm)].map((m) => m[1]))].filter((f) => f !== '--help')
}

const dirs = packageDirs()

describe('counts the docs state', () => {
  it('the number of packages written in prose equals the number under packages/', () => {
    const wrong = []
    for (const f of trackedMarkdown().filter((x) => !x.startsWith('docs/api/') && !/CHANGELOG\.md$/.test(x) && !x.startsWith('.changeset/') && !x.startsWith('spikes/'))) {
      for (const c of packageCountClaims(read(f))) if (c.n !== dirs.length) wrong.push(`${f}: "${c.text}" but there are ${dirs.length}`)
    }
    assert.deepEqual(wrong, [])
  })

  it('the number of examples written in prose equals the numbered files in examples/', () => {
    const n = readdirSync(join(ROOT, 'examples')).filter((f) => /^\d\d-.*\.mjs$/.test(f)).length
    const wrong = []
    for (const f of ['README.md', 'AGENTS.md', 'RELEASING.md', 'docs/getting-started.md', 'examples/README.md', 'examples/TOUR.md']) {
      for (const c of exampleCountClaims(read(f))) if (c.n !== n) wrong.push(`${f}: "${c.text}" but there are ${n}`)
    }
    assert.deepEqual(wrong, [])
  })

  it('each numbered example has an example:NN script, and each script names an existing file', () => {
    const scripts = readJson(join(ROOT, 'package.json')).scripts
    const files = readdirSync(join(ROOT, 'examples')).filter((f) => /^\d\d-.*\.mjs$/.test(f))
    for (const f of files) assert.equal(scripts[`example:${f.slice(0, 2)}`], `node examples/${f}`, `example:${f.slice(0, 2)}`)
    const numbered = Object.keys(scripts).filter((k) => /^example:\d\d$/.test(k))
    assert.equal(numbered.length, files.length, 'one example:NN script per numbered example')
  })

  it('every numbered example has a row in examples/README.md', () => {
    const readme = read('examples/README.md')
    for (const f of readdirSync(join(ROOT, 'examples')).filter((x) => /^\d\d-.*\.mjs$/.test(x))) assert.ok(readme.includes(f), `${f} is listed in examples/README.md`)
  })

  it('the count claims are caught when stale', () => {
    assert.deepEqual(packageCountClaims('It is 17 npm packages; seventeen packages; the 3 packages here').map((c) => c.n), [17, 17])
    assert.deepEqual(exampleCountClaims('all 28 examples, two examples').map((c) => c.n), [28])
  })
})

describe('the root changelog', () => {
  it('links the changelog of every package, and only existing ones', () => {
    const text = read('CHANGELOG.md')
    for (const d of dirs) assert.ok(text.includes(`packages/${d}/CHANGELOG.md`), `${d} is listed in CHANGELOG.md`)
    const listed = [...text.matchAll(/packages\/(browsermesh-[\w-]+)\/CHANGELOG\.md/g)].map((m) => m[1])
    for (const d of listed) assert.ok(dirs.includes(d), `${d} no longer exists`)
  })
})

describe('peer dependency floors quoted in package READMEs', () => {
  it('equal the package.json peerDependencies', () => {
    const problems = dirs.flatMap((d) => peerFloorProblems(`packages/${d}/README.md`, read(`packages/${d}/README.md`), readJson(join(ROOT, 'packages', d, 'package.json')).peerDependencies || {}))
    assert.deepEqual(problems, [])
  })

  it('a stale floor is caught', () => {
    const peers = { '@johnhenry/browsermesh-apps': '>=0.21.0 <1.0.0' }
    assert.equal(peerFloorProblems('x.md', 'needs `@johnhenry/browsermesh-apps` `>=0.20.0`', peers).length, 1)
    assert.equal(peerFloorProblems('x.md', 'needs `@johnhenry/browsermesh-apps` `>=0.21.0`', peers).length, 0)
    assert.equal(peerFloorProblems('x.md', 'one entry needs `@johnhenry/browsermesh-apps` `>=0.25.0`', peers).length, 0)
    assert.equal(peerFloorProblems('x.md', 'needs `@johnhenry/browsermesh-apps` (`>=0.21.0 <1.0.0`)', peers).length, 0)
  })
})

describe('imports shown in the docs', () => {
  const exportsCache = new Map()
  const exportsOf = async (spec) => {
    if (!exportsCache.has(spec)) exportsCache.set(spec, import(spec).then((m) => Object.keys(m), (e) => e))
    return exportsCache.get(spec)
  }

  it('every named import from a browsermesh package is a real export of that entry point', async () => {
    const problems = []
    for (const f of trackedMarkdown().filter((x) => !x.startsWith('docs/api/') && !/CHANGELOG\.md$/.test(x) && !x.startsWith('.changeset/') && !x.startsWith('spikes/'))) {
      for (const imp of importsIn(read(f))) {
        const names = await exportsOf(imp.spec)
        if (names instanceof Error) { problems.push(`${f}:${imp.line}: cannot import ${imp.spec}: ${names.message.split('\n')[0]}`); continue }
        if (imp.hasDefault && !names.includes('default')) problems.push(`${f}:${imp.line}: ${imp.spec} has no default export`)
        for (const n of imp.names) if (!names.includes(n)) problems.push(`${f}:${imp.line}: ${n} is not exported by ${imp.spec}`)
      }
    }
    assert.deepEqual(problems, [])
  })

  it('the import reader handles named, default and aliased imports', () => {
    const md = '```js\nimport A, { b, c as d } from \'@johnhenry/browsermesh-pod\'\nimport { e } from "@johnhenry/browsermesh-apps/node"\n```\n'
    const found = importsIn(md)
    assert.deepEqual(found.map((i) => [i.spec, i.names, i.hasDefault]), [['@johnhenry/browsermesh-pod', ['b', 'c'], true], ['@johnhenry/browsermesh-apps/node', ['e'], false]])
  })
})

describe('command line references', () => {
  const run = (bin) => execFileSync(process.execPath, [join(ROOT, bin), '--help'], { encoding: 'utf8' })

  for (const [pkg, bin] of [['browsermesh-ingress', 'bin/browsermesh-ingress.mjs'], ['browsermesh-egress', 'bin/browsermesh-egress.mjs']]) {
    it(`${pkg}: every flag in --help appears in the README`, () => {
      const readme = read(`packages/${pkg}/README.md`)
      const flags = helpFlags(run(`packages/${pkg}/${bin}`))
      assert.ok(flags.length > 10, 'parsed the options')
      assert.deepEqual(flags.filter((f) => !readme.includes(f)), [])
    })
  }

  it('meshctl: every global flag and command word in --help appears in the README', () => {
    const readme = read('packages/browsermesh-meshctl/README.md')
    const doc = JSON.parse(run('packages/browsermesh-meshctl/bin/meshctl.mjs')).result
    const flags = Object.keys(doc.globalFlags).flatMap((k) => k.match(/--[\w-]+/g) || [])
    assert.ok(flags.length > 8, 'parsed the flags')
    assert.deepEqual(flags.filter((f) => !readme.includes(f)), [])
    const words = [...new Set(doc.commands.map((c) => c.split(/\s+/)[0]))]
    assert.deepEqual(words.filter((w) => !readme.includes(`meshctl ${w}`) && !readme.includes(`\`${w}`) && !new RegExp(`\\b${w}\\b`).test(readme)), [])
  })

  it('a flag missing from the README is caught', () => {
    assert.deepEqual(helpFlags('Options:\n  --listen HOST   where\n  --brand-new N   x\n  --help   this'), ['--listen', '--brand-new'])
  })
})

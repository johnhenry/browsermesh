import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { check, generate, write, firstSentence } from './api-index.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

const SRC = `/** A documented thing. It has a second sentence. */
export function alpha(a, b = 1) {}

export class Beta extends Object {
  constructor(x) { super() }
}

export const GAMMA = 'g'

export { delta } from './other.mjs'
`

// Each scenario gets its own directory: Node caches imported modules by path.
async function fixture(sub = '/** Sub export. */\nexport function subFn() {}\n', index = SRC) {
  const root = await mkdtemp(join(tmpdir(), 'api-index-'))
  const put = async (path, content) => {
    await mkdir(join(root, path, '..'), { recursive: true })
    await writeFile(join(root, path), content)
  }
  await put('packages/browsermesh-x/package.json', JSON.stringify({ name: '@scope/browsermesh-x', exports: { '.': './src/index.mjs', './sub': './src/sub.mjs' } }))
  await put('packages/browsermesh-x/src/index.mjs', index)
  await put('packages/browsermesh-x/src/other.mjs', '/** Re-exported helper. */\nexport const delta = () => 1\n')
  await put('packages/browsermesh-x/src/sub.mjs', sub)
  return { root, put }
}

describe('api index: the repository', () => {
  it('docs/api matches the source and the baseline', async () => {
    assert.deepEqual(await check(ROOT), [])
  })

  it('names every runtime export of every package, and gives apps a section per entry point', async () => {
    const { models, files } = await generate(ROOT)
    let total = 0
    for (const m of models) {
      const page = files.get(`docs/api/${m.dirName.replace(/^browsermesh-/, '')}.md`)
      for (const e of m.entries) {
        assert.ok(page.includes(`## \`${e.specifier}\``), `${e.specifier} has no section`)
        for (const i of e.items) {
          total++
          assert.ok(page.includes(`| \`${i.name}\` |`), `${e.specifier}: ${i.name} is not listed`)
          assert.ok(i.source, `${e.specifier}: ${i.name} has no source file`)
        }
      }
    }
    assert.ok(total > 1300, `expected over 1300 names, found ${total}`)
    const apps = models.find((m) => m.dirName === 'browsermesh-apps')
    assert.equal(apps.entries.length, 12)
  })
})

describe('api index: drift detection', () => {
  const SUB = '/** Sub export. */\nexport function subFn() {}\n'

  it('renders kind, signature, summary and source for each entry point', async () => {
    const { root } = await fixture()
    try {
      await write(root, { initBaseline: true })
      assert.deepEqual(await check(root), [])
      const page = await readFile(join(root, 'docs/api/x.md'), 'utf8')
      assert.match(page, /`alpha` \| function \| `alpha\(a, b = 1\)` \| A documented thing\./)
      assert.match(page, /`Beta` \| class \| `new Beta\(x\) extends Object`/)
      assert.match(page, /`delta` \| function \| `delta\(\)` \| Re-exported helper\./)
      assert.match(page, /## `@scope\/browsermesh-x\/sub`/)
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it('fails when the source gained an export and the page was not regenerated', async () => {
    const a = await fixture()
    try {
      await write(a.root, { initBaseline: true })
      // same pages, source with one more documented export
      const b = await fixture(SUB + '/** New. */\nexport function subTwo() {}\n')
      await write(a.root, { initBaseline: true }) // keep a's pages
      const { cp } = await import('node:fs/promises')
      await cp(join(a.root, 'docs'), join(b.root, 'docs'), { recursive: true })
      await cp(join(a.root, 'scripts'), join(b.root, 'scripts'), { recursive: true })
      const problems = await check(b.root)
      assert.ok(problems.some((p) => /docs\/api\/x\.md is out of date/.test(p)), problems.join('\n'))
      await rm(b.root, { recursive: true, force: true })
    } finally { await rm(a.root, { recursive: true, force: true }) }
  })

  it('fails on a new export with no doc comment even after regeneration (the baseline never grows by itself)', async () => {
    const { root } = await fixture(SUB + 'export function subThree() {}\n')
    try {
      await write(root)
      const problems = await check(root)
      assert.ok(problems.some((p) => p.includes('`subThree` has no doc comment')), problems.join('\n'))
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it('fails when a baseline entry gained a comment and was not pruned (shrink-only)', async () => {
    const a = await fixture(SUB + 'export function subThree() {}\n')
    const b = await fixture(SUB + '/** Now documented. */\nexport function subThree() {}\n')
    try {
      await write(a.root, { initBaseline: true })
      const { cp } = await import('node:fs/promises')
      await cp(join(a.root, 'scripts'), join(b.root, 'scripts'), { recursive: true })
      await write(b.root) // pages regenerated, baseline pruned
      assert.deepEqual(await check(b.root), [])
      await cp(join(a.root, 'scripts'), join(b.root, 'scripts'), { recursive: true }) // stale baseline back
      const problems = await check(b.root)
      assert.ok(problems.some((p) => p.includes('subThree') && p.includes('remove it')), problems.join('\n'))
    } finally {
      await rm(a.root, { recursive: true, force: true })
      await rm(b.root, { recursive: true, force: true })
    }
  })

  it('is deterministic', async () => {
    const a = await generate(ROOT)
    const b = await generate(ROOT)
    assert.deepEqual([...a.files], [...b.files])
  })
})

describe('api index: summaries', () => {
  it('takes the first sentence, skips tags, escapes table characters', () => {
    assert.equal(firstSentence(['Does a | b with <T>. More text.', '@param x']), 'Does a \\| b with &lt;T&gt;.')
    assert.equal(firstSentence(['@returns nothing']), '')
    assert.equal(firstSentence(null), '')
  })
})

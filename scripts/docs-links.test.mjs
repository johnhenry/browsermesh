// Relative links and anchors in every tracked Markdown file resolve, and a
// package README (rendered on npm, away from the repository) has no
// repo-relative link at all. External links are not checked here.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT, trackedMarkdown, packageDirs, linkProblems, npmPageLinkProblems, existsIn, isDirIn } from './docs-lib.mjs'

describe('relative links and anchors', () => {
  it('every relative link in tracked Markdown points at a real file and heading', () => {
    const files = trackedMarkdown()
    assert.ok(files.length > 50, 'found the tracked Markdown files')
    const problems = linkProblems({ files, read: (f) => readFileSync(join(ROOT, f), 'utf8'), exists: existsIn(ROOT), isDir: isDirIn(ROOT) })
    assert.deepEqual(problems, [])
  })

  it('catches a missing file, a missing anchor and a link out of the repository', () => {
    const tree = { 'a.md': '# Title\n\n[ok](b.md#there) [bad file](nope.md) [bad anchor](b.md#absent) [out](../../x.md)\n', 'b.md': '## There\n' }
    const problems = linkProblems({ files: Object.keys(tree), read: (f) => tree[f], exists: (p) => p in tree })
    assert.equal(problems.length, 3)
    assert.match(problems[0], /missing file nope\.md/)
    assert.match(problems[1], /missing anchor b\.md#absent/)
    assert.match(problems[2], /leaves the repository/)
  })

  it('ignores links in code, and repeats a heading as -1', () => {
    const tree = { 'a.md': '```\n[x](gone.md)\n```\nUse `[y](gone.md)`. [r](b.md#same-1)\n', 'b.md': '# Same\n# Same\n' }
    assert.deepEqual(linkProblems({ files: Object.keys(tree), read: (f) => tree[f], exists: (p) => p in tree }), [])
  })
})

describe('npm package pages', () => {
  it('every package README links only to absolute URLs and in-page anchors', () => {
    const problems = packageDirs().flatMap((d) => npmPageLinkProblems(`packages/${d}/README.md`, readFileSync(join(ROOT, 'packages', d, 'README.md'), 'utf8')))
    assert.deepEqual(problems, [])
  })

  it('flags repo-relative links, including the license badge target and HTML attributes', () => {
    const text = '[a](../../docs/x.md) [b](LICENSE) ![i](img.png) <img src="shot.png"> [ok](https://example.com) [here](#top)\n'
    assert.equal(npmPageLinkProblems('packages/x/README.md', text).length, 4)
  })
})

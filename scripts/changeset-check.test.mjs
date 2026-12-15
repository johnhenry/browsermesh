import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { changesetPackages, changesetProblems } from './changeset-check.mjs'

const pkg = (extra = {}) => JSON.stringify({ name: '@johnhenry/browsermesh-x', version: '1.0.0', description: 'd', scripts: { test: 'a' }, ...extra })
const run = ({ changed, base, head, changesets = [] }) => changesetProblems({
  changed,
  readBase: () => base ?? null,
  readHead: (p) => (p.endsWith('package.json') ? head ?? pkg() : '# x'),
  changesets,
})
const cs = '---\n"@johnhenry/browsermesh-x": patch\n---\n\nDocs.\n'

describe('changeset check', () => {
  it('reads package names from a changeset', () => {
    assert.deepEqual(changesetPackages('---\n"@a/b": patch\n"@a/c": minor\n---\ntext'), ['@a/b', '@a/c'])
    assert.deepEqual(changesetPackages('no frontmatter'), [])
  })
  it('a changed README with no changeset fails, and passes with one', () => {
    const changed = ['packages/browsermesh-x/README.md']
    assert.equal(run({ changed }).length, 1)
    assert.match(run({ changed })[0], /README\.md changed/)
    assert.deepEqual(run({ changed, changesets: [cs] }), [])
  })
  it('a changed published package.json field needs a changeset; a version, script or devDependency change does not', () => {
    const changed = ['packages/browsermesh-x/package.json']
    assert.equal(run({ changed, base: pkg(), head: pkg({ description: 'new' }) }).length, 1)
    assert.equal(run({ changed, base: pkg(), head: pkg({ keywords: ['a'] }) }).length, 1)
    assert.deepEqual(run({ changed, base: pkg(), head: pkg({ version: '1.0.1' }) }), [])
    assert.deepEqual(run({ changed, base: pkg(), head: pkg({ scripts: { test: 'b' }, devDependencies: { y: '1' } }) }), [])
  })
  it('a changeset for another package does not cover this one; other files do not need one', () => {
    assert.equal(run({ changed: ['packages/browsermesh-x/README.md'], changesets: ['---\n"@johnhenry/browsermesh-y": patch\n---\n'] }).length, 1)
    assert.deepEqual(run({ changed: ['docs/security.md', 'packages/browsermesh-x/src/index.mjs', 'packages/browsermesh-x/CHANGELOG.md'] }), [])
  })
})

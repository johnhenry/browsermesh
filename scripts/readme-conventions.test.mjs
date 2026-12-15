// What every published package's README and package.json must have, so the npm
// page reads the same across the 17 packages (AGENTS.md, "New-package definition
// of done"): a badge row under the title, then Install, Quick start and License
// in that order; and package metadata npm and editors show.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT, packageDirs, readJson } from './docs-lib.mjs'

const REPO = 'https://github.com/johnhenry/browsermesh'
const SITE = 'https://opensource.johnhenry.me/browsermesh/'

/** Problems with one package README. `name` is the scoped npm name. */
export function readmeProblems(dir, text, name) {
  const problems = []
  const lines = text.split('\n')
  if (lines[0] !== `# ${dir}`) problems.push(`${dir}: the title line is "${lines[0]}", expected "# ${dir}"`)
  const encoded = encodeURIComponent(name)
  const head = lines.slice(1, 12).join('\n')
  if (!head.includes(`img.shields.io/npm/v/${encoded}.svg`) || !head.includes(`https://www.npmjs.com/package/${name}`)) problems.push(`${dir}: no npm version badge linking to the npm page in the first lines`)
  if (!head.includes(`img.shields.io/npm/l/${encoded}.svg`)) problems.push(`${dir}: no license badge in the first lines`)
  const headings = lines.map((l, i) => ({ l, i })).filter(({ l }) => /^## /.test(l)).map(({ l }) => l.slice(3).trim())
  const at = (h) => headings.indexOf(h)
  for (const h of ['Install', 'Quick start', 'License']) {
    if (headings.filter((x) => x === h).length !== 1) problems.push(`${dir}: needs exactly one "## ${h}" section`)
  }
  if (at('Install') >= 0 && at('Quick start') >= 0 && at('Install') > at('Quick start')) problems.push(`${dir}: "Install" must come before "Quick start"`)
  if (at('Quick start') >= 0 && at('License') >= 0 && at('Quick start') > at('License')) problems.push(`${dir}: "License" must come after "Quick start"`)
  if (at('License') >= 0 && at('License') !== headings.length - 1) problems.push(`${dir}: "License" must be the last section`)
  return problems
}

/** Problems with one package.json. `has` says whether a package-relative path exists. */
export function metadataProblems(dir, pkg, has) {
  const problems = []
  const need = (ok, what) => { if (!ok) problems.push(`${dir}: package.json ${what}`) }
  need(pkg.name === `@johnhenry/${dir}`, `name is "${pkg.name}", expected "@johnhenry/${dir}"`)
  need(typeof pkg.description === 'string' && pkg.description.length >= 30, 'needs a description of at least 30 characters')
  need(Array.isArray(pkg.keywords) && pkg.keywords.length >= 3, 'needs at least three keywords')
  need(typeof pkg.homepage === 'string' && (pkg.homepage === SITE || pkg.homepage.startsWith(REPO)), `homepage must be ${SITE} or under ${REPO}`)
  need(pkg.repository?.url?.includes('johnhenry/browsermesh') && pkg.repository.directory === `packages/${dir}`, `repository must name johnhenry/browsermesh with directory "packages/${dir}"`)
  need(pkg.license === 'MIT', 'license must be MIT')
  need(pkg.engines?.node === '>=26.0.0', 'engines.node must be ">=26.0.0"')
  need(Array.isArray(pkg.files) && ['README.md', 'LICENSE'].every((f) => pkg.files.includes(f)), 'files must include README.md and LICENSE')
  need(has('LICENSE') && has('README.md'), 'package directory needs LICENSE and README.md')
  if (has('src/index.d.ts')) {
    const types = pkg.types ?? pkg.exports?.['.']?.types
    need(types === './src/index.d.ts', 'declares no "types" for src/index.d.ts (top-level "types" or exports["."].types)')
    need(pkg.exports?.['.']?.types === './src/index.d.ts' || typeof pkg.exports?.['.'] === 'string', 'exports["."] must carry the types condition so it resolves under "exports"')
  }
  if (pkg.types) need(has(pkg.types.replace(/^\.\//, '')), `types points at ${pkg.types}, which does not exist`)
  return problems
}

describe('package READMEs', () => {
  it('every package README has the title, badge row, and Install, Quick start, License in order', () => {
    const problems = packageDirs().flatMap((d) => readmeProblems(d, readFileSync(join(ROOT, 'packages', d, 'README.md'), 'utf8'), `@johnhenry/${d}`))
    assert.deepEqual(problems, [])
  })

  const ok = '# browsermesh-x\n\n[![npm version](https://img.shields.io/npm/v/%40johnhenry%2Fbrowsermesh-x.svg)](https://www.npmjs.com/package/@johnhenry/browsermesh-x)\n[![license](https://img.shields.io/npm/l/%40johnhenry%2Fbrowsermesh-x.svg)](x)\n\n## Install\n\n## Quick start\n\n## License\n'
  it('catches a missing badge, a missing section and a wrong order', () => {
    assert.deepEqual(readmeProblems('browsermesh-x', ok, '@johnhenry/browsermesh-x'), [])
    assert.equal(readmeProblems('browsermesh-x', ok.replace(/\[!\[license.*\n/, ''), '@johnhenry/browsermesh-x').length, 1)
    assert.equal(readmeProblems('browsermesh-x', ok.replace('## Install\n\n', ''), '@johnhenry/browsermesh-x').length, 1)
    assert.ok(readmeProblems('browsermesh-x', ok.replace('## Install\n\n## Quick start\n', '## Quick start\n\n## Install\n'), '@johnhenry/browsermesh-x').some((p) => /before/.test(p)))
    assert.ok(readmeProblems('browsermesh-x', ok + '\n## Extra\n', '@johnhenry/browsermesh-x').some((p) => /last section/.test(p)))
  })
})

describe('package metadata', () => {
  it('every package has a description, keywords, homepage, repository, license, engines, files and types', () => {
    const problems = packageDirs().flatMap((d) => metadataProblems(d, readJson(join(ROOT, 'packages', d, 'package.json')), (p) => existsSync(join(ROOT, 'packages', d, p))))
    assert.deepEqual(problems, [])
  })

  const good = { name: '@johnhenry/browsermesh-x', description: 'A description that is long enough to read.', keywords: ['browsermesh', 'a', 'b'], homepage: SITE, repository: { url: 'git+https://github.com/johnhenry/browsermesh.git', directory: 'packages/browsermesh-x' }, license: 'MIT', engines: { node: '>=26.0.0' }, files: ['src', 'LICENSE', 'README.md'], exports: { '.': { types: './src/index.d.ts', default: './src/index.mjs' } }, types: './src/index.d.ts' }
  it('catches missing metadata and an undeclared .d.ts', () => {
    assert.deepEqual(metadataProblems('browsermesh-x', good, () => true), [])
    assert.equal(metadataProblems('browsermesh-x', { ...good, keywords: [] }, () => true).length, 1)
    assert.equal(metadataProblems('browsermesh-x', { ...good, homepage: undefined }, () => true).length, 1)
    const noTypes = { ...good, types: undefined, exports: { '.': './src/index.mjs' } }
    assert.ok(metadataProblems('browsermesh-x', noTypes, () => true).some((p) => /declares no "types"/.test(p)))
    assert.equal(metadataProblems('browsermesh-x', noTypes, (p) => p !== 'src/index.d.ts').length, 0)
  })
})

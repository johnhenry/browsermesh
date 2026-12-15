#!/usr/bin/env node
// A README or published package.json field that changes reaches npm only with a
// release, and a release needs a changeset. This is the pull-request check:
//   node scripts/changeset-check.mjs <base-ref>     (CI passes origin/<base branch>)
// It fails when a package's README.md or a published package.json field differs
// from the base and no changeset in .changeset/ names that package. The release PR
// ("chore: version packages", branch changeset-release/*) is exempt: it consumes them.
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// package.json fields npm shows or installs from; version, scripts and devDependencies are not among them.
export const PUBLISHED_FIELDS = ['name', 'description', 'keywords', 'homepage', 'repository', 'bugs', 'license', 'author', 'main', 'module', 'types', 'exports', 'bin', 'files', 'engines', 'dependencies', 'peerDependencies', 'peerDependenciesMeta', 'optionalDependencies', 'type', 'sideEffects']

/** Package names (from the frontmatter) that a changeset file bumps. */
export function changesetPackages(text) {
  const m = text.match(/^---\n([\s\S]*?)\n---/)
  if (!m) return []
  return [...m[1].matchAll(/^\s*["']?(@?[\w./-]+)["']?\s*:\s*(patch|minor|major)\s*$/gm)].map((x) => x[1])
}

const published = (pkg) => JSON.stringify(PUBLISHED_FIELDS.map((k) => pkg?.[k] ?? null))

/**
 * @param {{ changed: string[], readBase: (path: string) => string | null, readHead: (path: string) => string, changesets: string[] }} input
 * `changed`: repo-relative paths that differ from the base. `changesets`: the text of every changeset at head.
 * Returns one message per package that needs a changeset and has none.
 */
export function changesetProblems({ changed, readBase, readHead, changesets }) {
  const covered = new Set(changesets.flatMap(changesetPackages))
  const needs = new Map()
  for (const f of changed) {
    const m = f.match(/^packages\/([^/]+)\/(README\.md|package\.json)$/)
    if (!m) continue
    const [, dir, file] = m
    let name
    try { name = JSON.parse(readHead(`packages/${dir}/package.json`)).name } catch { continue }
    if (file === 'README.md') { needs.set(name, 'README.md'); continue }
    const before = readBase(f)
    let a = null
    try { a = before === null ? null : JSON.parse(before) } catch { /* treated as new */ }
    if (published(a) !== published(JSON.parse(readHead(f)))) needs.set(name, 'a published package.json field')
  }
  return [...needs].filter(([name]) => !covered.has(name)).map(([name, what]) => `${name}: ${what} changed, but no changeset in .changeset/ names it. Run \`npm run changeset\` and choose a patch bump.`)
}

function main() {
  const base = process.argv[2]
  if (!base) { console.error('usage: node scripts/changeset-check.mjs <base-ref>'); process.exit(2) }
  if ((process.env.GITHUB_HEAD_REF || '').startsWith('changeset-release/')) { console.log('release pull request: exempt'); return }
  const root = fileURLToPath(new URL('..', import.meta.url))
  const git = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26 })
  const changed = git('diff', '--name-only', `${base}...HEAD`).split('\n').filter(Boolean)
  const dir = join(root, '.changeset')
  const changesets = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.md') && f !== 'README.md').map((f) => readFileSync(join(dir, f), 'utf8')) : []
  const problems = changesetProblems({
    changed,
    readBase: (p) => { try { return git('show', `${base}:${p}`) } catch { return null } },
    readHead: (p) => readFileSync(join(root, p), 'utf8'),
    changesets,
  })
  if (problems.length) { console.error(problems.join('\n')); process.exit(1) }
  console.log(`ok: ${changed.length} changed files, every changed package README or package.json is covered by a changeset`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main()

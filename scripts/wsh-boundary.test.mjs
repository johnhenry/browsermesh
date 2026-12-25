// docs/wsh-and-browsermesh.md: the peer table is checked against every package's package.json, in both directions.
// A package that declares wsh as a peer or a dev dependency needs a row, a row needs a package, and the range, the
// required/optional word and "dev only" must be what package.json says. The page types no wsh release number for
// "tested with": the root devDependency is the single source for that.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const page = await readFile(join(ROOT, 'docs', 'wsh-and-browsermesh.md'), 'utf8')
const WSH = '@johnhenry/wsh'

const start = page.indexOf('\n## Versions')
const end = page.indexOf('\n## ', start + 5)
const section = page.slice(start, end)

const rows = new Map()
for (const m of section.matchAll(/^\| `(browsermesh-[a-z-]+)` \| ([^|]+?) \|/gm)) rows.set(m[1], m[2].trim())

const manifests = new Map()
for (const dir of await readdir(join(ROOT, 'packages'))) {
  try {
    const pkg = JSON.parse(await readFile(join(ROOT, 'packages', dir, 'package.json'), 'utf8'))
    manifests.set(dir, pkg)
  } catch { /* not a package */ }
}

describe('the wsh peer table in docs/wsh-and-browsermesh.md', () => {
  it('has a row for every package that declares wsh, and no row for one that does not', () => {
    const declaring = [...manifests].filter(([, p]) => p.peerDependencies?.[WSH] || p.devDependencies?.[WSH] || p.dependencies?.[WSH]).map(([d]) => d).sort()
    assert.deepEqual([...rows.keys()].sort(), declaring)
  })

  it('each row says what package.json says: required or optional with the range, or dev only', () => {
    for (const [name, cell] of rows) {
      const pkg = manifests.get(name)
      const peer = pkg.peerDependencies?.[WSH]
      if (!peer) {
        assert.match(cell, /^none \(dev only\)$/, `${name}: no wsh peer, so the row must say "none (dev only)"`)
        assert.ok(pkg.devDependencies?.[WSH], `${name}: a dev-only row needs a devDependency`)
        continue
      }
      const optional = pkg.peerDependenciesMeta?.[WSH]?.optional === true
      assert.equal(cell, `${optional ? 'optional' : 'required'}, \`${peer}\``, name)
    }
  })

  it('has no "Tested" column and does not type the installed release', async () => {
    const root = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'))
    assert.ok(root.devDependencies?.[WSH], 'the root installs wsh for the tests')
    const installed = root.devDependencies[WSH].replace(/^[^\d]*/, '')
    // A floor may be the installed release. The range column is checked against package.json above, so it is left out here.
    const outsideRanges = [...rows.values()].reduce((text, cell) => text.replace(cell, ''), section)
    assert.ok(!outsideRanges.includes(installed), `the page must not type the installed release (${installed})`)
    assert.ok(!/\| Tested \|/.test(section), 'no Tested column')
  })

  it('names the other packages as not depending on wsh, and they do not', () => {
    const named = [...section.matchAll(/\(`core`, [^)]*\)/g)][0]
    assert.ok(named, 'the "other packages" sentence exists')
    for (const short of [...named[0].matchAll(/`([a-z-]+)`/g)].map((m) => m[1])) {
      const pkg = manifests.get(`browsermesh-${short}`)
      assert.ok(pkg, `browsermesh-${short} exists`)
      assert.ok(!pkg.peerDependencies?.[WSH] && !pkg.devDependencies?.[WSH] && !pkg.dependencies?.[WSH], `${short} declares wsh`)
    }
  })
})

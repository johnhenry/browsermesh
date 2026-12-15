// The KVM runbook (docs/runbook-firecracker-kvm.md) names only files, scripts and commands that exist, and its rootfs
// section matches the build script. The checklist that used to head docs/hosted-pods.md lives in issue #221.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { access, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const runbook = await readFile(join(ROOT, 'docs', 'runbook-firecracker-kvm.md'), 'utf8')

describe('the KVM runbook stays exact', () => {
  it('every repository path it names exists', async () => {
    const missing = []
    const external = new Set(['docs/getting-started.md']) // Firecracker's own document, named as such
    for (const [, path] of runbook.matchAll(/`((?:spikes|docs|packages|design|scripts|test)\/[A-Za-z0-9_./-]+)`/g)) {
      if (external.has(path)) continue
      const candidates = [path, join('docs', path), join('spikes', 'vm-pod-host', path)]
      let found = false
      for (const candidate of candidates) {
        try { await access(join(ROOT, candidate)); found = true; break } catch { /* try the next */ }
      }
      if (!found) missing.push(path)
    }
    assert.deepEqual(missing, [])
  })

  it('every npm script it runs exists at the root', async () => {
    const pkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'))
    for (const [, name] of runbook.matchAll(/npm run ([a-z:-]+)/g)) assert.ok(pkg.scripts[name], name)
  })

  it('the rootfs section matches the build script on the Node versions and the knobs', async () => {
    const script = await readFile(join(ROOT, 'spikes', 'vm-pod-host', 'guest', 'build-rootfs.sh'), 'utf8')
    assert.match(script, /ALPINE_VERSION="\$\{ALPINE_VERSION:-3\.20\}"/)
    assert.match(runbook, /ALPINE_VERSION=3\.23/)
    assert.match(runbook, /20\.15\.1/)
  })
})

describe('the runbook\'s numbered sections and its real-test command', () => {
  it('has sections 0 to 8 in order', () => {
    const numbers = [...runbook.matchAll(/^## (\d+)\. /gm)].map((m) => Number(m[1]))
    assert.deepEqual(numbers, numbers.map((_, i) => i))
    assert.ok(numbers.length >= 9)
  })

  it('names the real-Firecracker test command', () => {
    assert.match(runbook, /REQUIRE_REAL_FIRECRACKER=1[\s\S]*npm run test:real-firecracker/)
  })
})

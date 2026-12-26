// The packages' own types pass a strict check without `skipLibCheck`: every entry that has types, together in one program.
import { it } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const ROOT = fileURLToPath(new URL('..', import.meta.url))

/** The specifier of every entry whose `exports` names types. */
async function typedEntries() {
  const out = []
  for (const dir of await readdir(join(ROOT, 'packages'))) {
    const text = await readFile(join(ROOT, 'packages', dir, 'package.json'), 'utf8').catch(() => null)
    if (!text) continue
    const { name, exports = {} } = JSON.parse(text)
    for (const [path, target] of Object.entries(exports)) if (JSON.stringify(target).includes('.d.ts')) out.push(name + path.slice(1))
  }
  return out
}

it('every typed entry passes tsc --strict without skipLibCheck', async (t) => {
  const entries = await typedEntries()
  assert.ok(entries.includes('@johnhenry/browsermesh-egress') && entries.length >= 12, entries.join(' '))
  // Inside node_modules, so that the packages are found as a project that installed them finds them.
  const cache = join(ROOT, 'node_modules', '.cache')
  await mkdir(cache, { recursive: true })
  const dir = await mkdtemp(join(cache, 'package-types-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  // A project on Node has `Buffer` from @types/node, which this repository does not install.
  await writeFile(join(dir, 'node.d.ts'), 'interface Buffer extends Uint8Array {}\n')
  await writeFile(join(dir, 'all.ts'), entries.map((name, i) => `export * as e${i} from '${name}'\n`).join(''))
  const args = [join(ROOT, 'node_modules/typescript/bin/tsc'), '--noEmit', '--strict', '--skipLibCheck', 'false', '--module', 'nodenext', '--target', 'esnext', '--lib', 'esnext,dom', '--types', '', 'all.ts', 'node.d.ts']
  const { stdout, ok } = await run(process.execPath, args, { cwd: dir }).then((r) => ({ ...r, ok: true }), (e) => ({ stdout: `${e.stdout}${e.stderr}`, ok: false }))
  assert.ok(ok, stdout)
})

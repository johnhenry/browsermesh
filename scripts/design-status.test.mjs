// Every design page says, near its title, how much of it exists: Built, Partly built, Proposed or Not built.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const DIR = join(fileURLToPath(new URL('..', import.meta.url)), 'docs', 'design')
const STATUS = /^Status: \*\*(Built|Partly built|Proposed|Not built)\*\*/m

describe('docs/design status lines', async () => {
  for (const name of (await readdir(DIR)).filter((f) => f.endsWith('.md')).sort()) {
    it(`${name} has a status line in its first 12 lines`, async () => {
      const head = (await readFile(join(DIR, name), 'utf8')).split('\n').slice(0, 12).join('\n')
      assert.match(head, STATUS)
    })
  }
})

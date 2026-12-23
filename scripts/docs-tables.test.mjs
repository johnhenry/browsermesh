// Every table row in tracked Markdown belongs to a table. A blank line inside
// a table cuts the rows after it loose, and they render as a line of pipes.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT, trackedMarkdown, orphanTableRows } from './docs-lib.mjs'

describe('Markdown tables', () => {
  it('no tracked Markdown file has table rows outside a table', () => {
    const files = trackedMarkdown()
    assert.ok(files.length > 50, 'found the tracked Markdown files')
    const problems = files.flatMap((f) => orphanTableRows(f, readFileSync(join(ROOT, f), 'utf8')))
    assert.deepEqual(problems, [])
  })

  it('catches rows cut loose by a blank line, and a lone row', () => {
    const text = '| a | b |\n| --- | --- |\n| 1 | 2 |\n\n| 3 | 4 |\n| 5 | 6 |\n\ntext\n\n| alone |\n'
    assert.deepEqual(orphanTableRows('x.md', text), [
      'x.md:5: 2 table row(s) with no header and separator above them',
      'x.md:10: 1 table row(s) with no header and separator above them',
    ])
  })

  it('accepts aligned separators, and ignores pipes inside a code fence', () => {
    const text = '| a | b |\n|:---|---:|\n| 1 | 2 |\n\n```\n| not | a table |\n```\n\n~~~sh\n| nor | this |\n~~~\n'
    assert.deepEqual(orphanTableRows('x.md', text), [])
  })
})

// compact-doc builds a sidecar from a document whose headings are indented, and still refuses one with no heading outside a code block.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { compactPathFor } from '../src/doc_compact.js'
import { cmdCompactDoc } from '../src/config_commands.js'

// HAND-DERIVED: ATX headings may be indented by up to three spaces in CommonMark, and buildExtractiveCompact trims each line before testing it.
describe('compact-doc and indented headings', () => {
  let dir: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-compact-indent-'))
  })
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('compacts a document whose only headings are indented by one space', () => {
    const src = path.join(dir, 'indented.md')
    fs.writeFileSync(src, ' # Title\n\nFirst sentence.\n\n ## Part\n\nSecond sentence.\n')
    cmdCompactDoc({ filePath: src, force: true })
    const stored = fs.readFileSync(compactPathFor(src), 'utf-8')
    expect(stored).toContain('# Title')
    expect(stored).toContain('## Part')
    expect(stored).toContain('Second sentence.')
  })

  it('compacts a document whose first heading has prose before it and is indented', () => {
    const src = path.join(dir, 'prose-first.md')
    fs.writeFileSync(src, 'Intro line.\n\n   ### Deep\n\nBody line.\n')
    cmdCompactDoc({ filePath: src, force: true })
    expect(fs.readFileSync(compactPathFor(src), 'utf-8')).toContain('### Deep')
  })

  it('still refuses a document whose only heading sits in a code block, and writes nothing', () => {
    const src = path.join(dir, 'fenced.md')
    fs.writeFileSync(src, 'Intro line.\n\n```\n# not a heading\n```\n\nMore prose.\n')
    expect(() => cmdCompactDoc({ filePath: src, force: true })).toThrow(/has no headings/)
    expect(fs.existsSync(compactPathFor(src))).toBe(false)
  })
})

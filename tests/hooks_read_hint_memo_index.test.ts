import * as fs from 'node:fs'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { surgicalHint } from '../src/hooks_read.js'
import { indexFileSync } from '../src/parser.js'
import { normalizePath } from '../src/paths.js'

// HAND-DERIVED: a page whose only heading sits past the 32 KB head that an unindexed section hint scans, so the name is reachable from the index alone.
const HTML_TEXT = `<!doctype html>\n<html>\n<body>\n${'<p>filler line</p>\n'.repeat(2000)}<h2>Target Heading</h2>\n</body>\n</html>\n`

const dirs: string[] = []

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

/** A fresh file under the gitignored .scratch folder of the checkout, so the file is not treated as a temp path. */
function makeFile(name: string, text: string): string {
  const scratch = path.join(process.cwd(), '.scratch')
  fs.mkdirSync(scratch, { recursive: true })
  const root = normalizePath(fs.mkdtempSync(path.join(scratch, 'tg-hint-memo-')))
  dirs.push(root)
  const file = path.join(root, name)
  fs.writeFileSync(file, text)
  // Backdate so a read right after the write is not inside the mtime tick that rereadIdentity treats as changed.
  const past = new Date(Date.now() - 60_000)
  fs.utimesSync(file, past, past)
  return file
}

describe('a section hint made before the file is indexed', () => {
  it('names the indexed heading on the next hint for the unchanged file', () => {
    const file = makeFile('page.html', HTML_TEXT)

    const before = surgicalHint(file, 'page.html', 1000)
    expect(before).not.toContain('Target Heading')

    indexFileSync(file, globalDbPath())

    const after = surgicalHint(file, 'page.html', 1000)
    expect(after).toContain('Target Heading')
  })

  it('control: a hint made after indexing names the same heading', () => {
    const file = makeFile('indexed-first.html', HTML_TEXT)
    indexFileSync(file, globalDbPath())

    expect(surgicalHint(file, 'indexed-first.html', 1000)).toContain('Target Heading')
  })
})

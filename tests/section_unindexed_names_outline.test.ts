/** `section FILE::Heading` on a code file that is not in the index and has no headings names one command that runs on it. Provenance: HAND-DERIVED -- a one-function TypeScript file written by the test; the command under test is the one src/read_section.ts prints, and it is run through runOutline, the function that `token-goat outline` calls. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { closeAllDbs } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'
import { runOutline } from '../src/read_outline.js'
import { runSection } from '../src/read_section.js'

const SOURCE = "export function greet(name: string): string {\n  return 'hi ' + name\n}\n"

let dir: string

beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-section-unindexed-')))
  fs.writeFileSync(path.join(dir, 'lib.ts'), SOURCE)
})

afterEach(() => {
  closeAllDbs()
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

describe('section on a code file that is not indexed', () => {
  it('names an outline command, and running that command prints the function', () => {
    const r = runSection({ spec: 'lib.ts::Anything', projectRoot: dir })
    expect(r.code).toBe(1)
    expect(r.text.split('\n')[0]).toContain('not found')
    expect(r.text).toContain('has no headings')
    const match = /token-goat outline ("[^"]+"|\S+)/.exec(r.text)
    expect(match, r.text).not.toBeNull()
    const file = (match?.[1] ?? '').replace(/^"|"$/g, '')
    const out = runOutline({ file, projectRoot: dir })
    expect(out.code, out.text).toBe(0)
    expect(out.text).toContain('greet')
  })

  it('keeps the same text once the file is indexed, with no outline line added', () => {
    indexFileSync(path.join(dir, 'lib.ts'))
    const r = runSection({ spec: 'lib.ts::Anything', projectRoot: dir })
    expect(r.code).toBe(1)
    expect(r.text).not.toContain('token-goat outline')
    expect(r.text).toBe(`Section "Anything" not found in "${path.join(dir, 'lib.ts')}"\n"lib.ts" has no headings`)
  })

  it('a file that does not exist keeps its own message and names no outline command', () => {
    const r = runSection({ spec: 'missing.ts::Anything', projectRoot: dir })
    expect(r.code).toBe(1)
    expect(r.text).not.toContain('token-goat outline')
  })
})

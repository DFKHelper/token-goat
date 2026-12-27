/** A Python module-level constant (MAX_SIZE = 10) is indexed as a symbol; lowercase names, locals and class attributes are not. Provenance: HAND-DERIVED from the Python source in the fixture. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs, getDb } from '../src/db.js'
import { indexFileSync } from '../src/parser.js'

let home: string

function symbolNames(): string[] {
  const conn = getDb(globalDbPath())
  return (conn.prepare('SELECT name FROM symbols').all() as { name: string }[]).map((r) => r.name)
}

beforeEach(() => {
  home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-pyconst-')))
  fs.writeFileSync(path.join(home, 'package.json'), '{}')
})
afterEach(() => {
  closeAllDbs()
  fs.rmSync(home, { recursive: true, force: true })
})

describe('python module constants', () => {
  it('indexes a top-level capitalised name and leaves the rest out', () => {
    const full = path.join(home, 'cfg.py')
    fs.writeFileSync(full, 'MAX_SIZE = 10\nDEFAULTS: dict = {}\nlower = 1\n\nclass K:\n    INNER = 2\n\ndef f():\n    LOCAL_X = 3\n')
    indexFileSync(full, globalDbPath())
    const names = symbolNames()
    expect(names).toContain('MAX_SIZE')
    expect(names).toContain('DEFAULTS')
    expect(names).not.toContain('lower')
    expect(names).not.toContain('INNER')
    expect(names).not.toContain('LOCAL_X')
  })
})

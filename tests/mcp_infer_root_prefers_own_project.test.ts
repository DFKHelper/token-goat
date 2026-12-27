import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { getDb } from '../src/db.js'
import { inferProjectRootFromTarget, inferredRootNote } from '../src/mcp_server.js'
import { resolveProjectRoot } from '../src/project.js'
import { normalizePath } from '../src/util.js'

// Provenance: HAND-DERIVED. The symbols table is read in rowid order when no ORDER BY is given, so the fixtures insert the other project first; the server's own project is the one resolveProjectRoot({}) names from the test's cwd.
describe('inferProjectRootFromTarget with the same name in two projects', () => {
  let scratch: string
  const name = 'zzInferDupSymbol'
  const addSymbol = (filePath: string): void => {
    getDb(globalDbPath()).prepare('INSERT INTO symbols (file_path, name, kind, line_start, line_end, body, docstring, parent) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(normalizePath(filePath), name, 'function', 1, 1, '', '', '')
  }
  const makeFile = (dir: string): string => {
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'a.ts')
    fs.writeFileSync(file, 'x')
    return file
  }

  beforeEach(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-infer-own-'))
  })
  afterEach(() => {
    getDb(globalDbPath()).prepare('DELETE FROM symbols WHERE name = ?').run(name)
    fs.rmSync(scratch, { recursive: true, force: true })
  })

  it('leaves the answer to the server project when it defines the name too', () => {
    addSymbol(makeFile(path.join(scratch, 'other')))
    addSymbol(path.join(resolveProjectRoot({}), 'src', 'zz_own_fixture.ts'))
    expect(inferProjectRootFromTarget(name)).toBeNull()
  })

  it('picks the same project every time when only other projects define the name', () => {
    const later = makeFile(path.join(scratch, 'b-project'))
    const earlier = makeFile(path.join(scratch, 'a-project'))
    addSymbol(later)
    addSymbol(earlier)
    const root = inferProjectRootFromTarget(name)
    expect(root).not.toBeNull()
    expect(normalizePath(root as string)).toContain('a-project')
  })

  it('names the project an inferred answer came from', () => {
    const note = inferredRootNote(name, path.join(scratch, 'a-project'))
    expect(note).toContain(name)
    expect(note).toContain('a-project')
  })
})

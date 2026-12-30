import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { getDb } from '../src/db.js'
import { inferProjectRootFromTarget } from '../src/mcp_server.js'
import { normalizePath } from '../src/util.js'

// Provenance: HAND-DERIVED. The server's own project is the one resolveProjectRoot({}) names from process.cwd(), which each row sets to a folder of its own. The other projects are made to sort ahead of it (a shorter path for the file-name lookup that keeps 5 rows, a smaller path for the symbol lookup that keeps 50), so a lookup that cuts at its limit before it looks for the own project never sees the own row.
describe('inferProjectRootFromTarget when other projects fill the lookup limit', () => {
  let scratch: string
  let own: string
  const fileName = 'zzInferLimitFile.ts'
  const symbol = 'zzInferLimitSymbol'
  const db = (): ReturnType<typeof getDb> => getDb(globalDbPath())
  const addFile = (p: string): void => {
    db().prepare('INSERT INTO files (path, sha, mtime, language, indexed_at) VALUES (?, ?, ?, ?, ?)').run(normalizePath(p), 's', 0, 'typescript', 0)
  }
  const addSymbol = (p: string): void => {
    db().prepare('INSERT INTO symbols (file_path, name, kind, line_start, line_end, body, docstring, parent) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(normalizePath(p), symbol, 'function', 1, 1, '', '', '')
  }
  const makeFile = (dir: string, name: string): string => {
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, name)
    fs.writeFileSync(file, 'x')
    return file
  }

  beforeEach(() => {
    scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-infer-limit-')))
    own = path.join(scratch, 'own')
    fs.mkdirSync(own)
    vi.spyOn(process, 'cwd').mockReturnValue(own)
  })
  afterEach(() => {
    vi.restoreAllMocks()
    db().prepare('DELETE FROM files WHERE path LIKE ?').run(`${normalizePath(scratch)}/%`)
    db().prepare('DELETE FROM symbols WHERE name = ?').run(symbol)
    fs.rmSync(scratch, { recursive: true, force: true })
  })

  it('leaves a file name to the server project when six shorter paths of other projects come first', () => {
    for (let i = 0; i < 6; i++) addFile(makeFile(path.join(scratch, 'o', String(i)), fileName))
    addFile(path.join(own, 'deep', 'er', fileName))
    expect(inferProjectRootFromTarget(fileName)).toBeNull()
  })

  it('leaves a symbol name to the server project when 51 other projects sort first', () => {
    for (let i = 0; i < 51; i++) addSymbol(makeFile(path.join(scratch, 'a', String(i).padStart(3, '0')), 'f.ts'))
    addSymbol(path.join(own, 'src', 'f.ts'))
    expect(inferProjectRootFromTarget(symbol)).toBeNull()
  })

  it('still names another project when the server project has no match', () => {
    const other = makeFile(path.join(scratch, 'o', '0'), fileName)
    addFile(other)
    const root = inferProjectRootFromTarget(fileName)
    expect(root === null ? null : normalizePath(root)).toBe(normalizePath(path.dirname(other)))
  })
})

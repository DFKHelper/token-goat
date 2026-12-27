import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { getDb } from '../src/db.js'
import { clearModuleCaches } from '../src/reset.js'
import { getNote, listNotes, upsertNote } from '../src/notes.js'

// HAND-DERIVED: a GitHub personal access token shape (ghp_ plus 36 characters), invented for this test.
const SECRET = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'
const dirs: string[] = []

function tmpDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-notes-mask-'))
  dirs.push(dir)
  return path.join(dir, 'index.db')
}

afterEach(() => {
  clearModuleCaches()
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

describe('notes keep secrets out of what is stored and printed', () => {
  it('masks a secret on store', () => {
    const db = tmpDbPath()
    upsertNote('/p/a.ts', '', `deploy with token ${SECRET} then restart`, 'fp', db)
    const stored = getDb(db).prepare('SELECT content FROM notes').get() as { content: string }
    expect(stored.content).not.toContain(SECRET)
    expect(stored.content).toContain('deploy with token')
  })

  it('masks a note stored unmasked by an older version when it is read back', () => {
    const db = tmpDbPath()
    upsertNote('/p/a.ts', '', 'placeholder', 'fp', db)
    getDb(db).prepare('UPDATE notes SET content = ?').run(`old note ${SECRET}`)
    expect(getNote('/p/a.ts', '', db)?.content).not.toContain(SECRET)
    expect(listNotes(db)[0]?.content).not.toContain(SECRET)
    expect(listNotes(db)[0]?.content).toContain('old note')
  })
})

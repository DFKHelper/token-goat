import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import Database from '../src/sqlite_driver.js'
import { GLOBAL_SCHEMA_SQL, recordStat } from '../src/stats.js'

// HAND-DERIVED: an AWS-format access key id written by hand (AKIA plus 16 characters), not captured output.
const SECRET = 'AKIAIOSFODNN7EXAMPLE'

describe('recordStat stores its detail redacted', () => {
  let dir: string
  let db: Database

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'fx2-stats-detail-'))
    // A stats table on production's own DDL, opened the way tests/stats.test.ts opens one.
    db = new Database(join(dir, 'stats.db'))
    db.exec(GLOBAL_SCHEMA_SQL)
  })

  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('stores a secret pattern in detail as a redaction marker, never the key', () => {
    recordStat('stale_served:stale', 0, 0, db, `fx2probe --token ${SECRET}`)
    const rows = db.prepare('SELECT detail FROM stats WHERE kind = ?').all('stale_served:stale') as { detail: string }[]
    const stored = rows.map((r) => r.detail).join('\n')
    expect(stored).toContain('fx2probe')
    expect(stored).not.toContain(SECRET)
    expect(stored).toContain('[REDACTED')
  })
})

import { describe, it, expect, afterEach, vi } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'

import Database from '../src/sqlite_driver.js'
import { dataDir } from '../src/constants.js'
import { beginStatBatch, endStatBatch, flushStatBatch, recordStat } from '../src/stats.js'

// Each case records under its own kind, so rows from one case never count toward another.
let caseNo = 0
function freshKind(): string {
  caseNo++
  return `hook:stat_batch_${process.pid}_${caseNo}`
}

// The stats table in the isolated global.db; a database not yet created holds no rows.
function rowsOf(kind: string): number {
  const file = path.join(dataDir(), 'global.db')
  if (!fs.existsSync(file)) return 0
  const db = new Database(file, { readonly: true })
  try {
    const row = db.prepare('SELECT COUNT(*) AS n FROM stats WHERE kind = ?').get(kind) as { n: number }
    return row.n
  } finally {
    db.close()
  }
}

describe('stat batch', () => {
  afterEach(() => {
    endStatBatch()
    vi.useRealTimers()
  })

  it('holds rows until a flush writes them', () => {
    const kind = freshKind()
    beginStatBatch()
    recordStat(kind, 1, 1)
    recordStat(kind, 1, 1)
    recordStat(kind, 1, 1)
    expect(rowsOf(kind)).toBe(0)
    flushStatBatch()
    expect(rowsOf(kind)).toBe(3)
  })

  it('writes the batch once it reaches the flush threshold, without a flush call', () => {
    const kind = freshKind()
    beginStatBatch()
    for (let i = 0; i < 64; i++) recordStat(kind, 1, 1)
    expect(rowsOf(kind)).toBe(64)
  })

  it('writes held rows once the quiet interval passes with no new row', () => {
    vi.useFakeTimers()
    const kind = freshKind()
    beginStatBatch()
    recordStat(kind, 1, 1)
    expect(rowsOf(kind)).toBe(0)
    vi.advanceTimersByTime(1000)
    expect(rowsOf(kind)).toBe(1)
  })

  it('writes held rows on close and then writes each later row at once', () => {
    const kind = freshKind()
    beginStatBatch()
    recordStat(kind, 1, 1)
    recordStat(kind, 1, 1)
    endStatBatch()
    expect(rowsOf(kind)).toBe(2)
    recordStat(kind, 1, 1)
    expect(rowsOf(kind)).toBe(3)
  })
})

import { describe, it, expect, afterEach, vi } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'

import Database from '../src/sqlite_driver.js'
import { dataDir } from '../src/constants.js'
import {
  STAT_BATCH_FLUSH_ROWS,
  STAT_BATCH_QUIET_MS,
  beginStatBatch,
  endStatBatch,
  flushStatBatch,
  recordStat,
  statBatchDroppedRows,
} from '../src/stats.js'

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
    for (let i = 0; i < STAT_BATCH_FLUSH_ROWS; i++) recordStat(kind, 1, 1)
    expect(rowsOf(kind)).toBe(STAT_BATCH_FLUSH_ROWS)
  })

  it('writes held rows once the quiet interval passes with no new row', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const kind = freshKind()
    beginStatBatch()
    recordStat(kind, 1, 1)
    expect(rowsOf(kind)).toBe(0)
    vi.advanceTimersByTime(STAT_BATCH_QUIET_MS)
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

  it('drops and counts the held rows of a flush that fails, and keeps recording', () => {
    const kind = freshKind()
    // Writing one row first creates global.db, so the trigger below has a stats table to attach to.
    recordStat(kind, 1, 1)
    beginStatBatch()
    recordStat(kind, 1, 1)
    recordStat(kind, 1, 1)
    const dropped = statBatchDroppedRows()
    const writer = new Database(path.join(dataDir(), 'global.db'))
    try {
      writer.exec("CREATE TRIGGER fail_stat_batch BEFORE INSERT ON stats BEGIN SELECT RAISE(ABORT, 'injected flush failure'); END")
      flushStatBatch()
    } finally {
      writer.exec('DROP TRIGGER fail_stat_batch')
      writer.close()
    }
    expect(statBatchDroppedRows() - dropped).toBe(2)
    endStatBatch()
    recordStat(kind, 1, 1)
    expect(rowsOf(kind)).toBe(2)
  })
})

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

function tokensOf(kind: string): number[] {
  const file = path.join(dataDir(), 'global.db')
  if (!fs.existsSync(file)) return []
  const db = new Database(file, { readonly: true })
  try {
    const rows = db.prepare('SELECT tokens_saved FROM stats WHERE kind = ? ORDER BY rowid').all(kind) as { tokens_saved: number }[]
    return rows.map((row) => row.tokens_saved)
  } finally {
    db.close()
  }
}

function holdGlobalWriteLock(): InstanceType<typeof Database> {
  const db = new Database(path.join(dataDir(), 'global.db'))
  db.exec('BEGIN IMMEDIATE')
  return db
}

describe('stat batch', () => {
  afterEach(() => {
    endStatBatch()
    vi.useRealTimers()
    vi.restoreAllMocks()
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

  it('retains a busy non-final flush and writes its rows exactly once after release', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const kind = freshKind()
    recordStat(kind, 1, 1)
    const before = tokensOf(kind)
    const dropped = statBatchDroppedRows()
    beginStatBatch()
    const lock = holdGlobalWriteLock()
    try {
      recordStat(kind, 1, 11)
      recordStat(kind, 1, 12)
      flushStatBatch({ final: false })
      expect(tokensOf(kind), 'busy rows remain queued, with no partial write').toEqual(before)
      expect(statBatchDroppedRows() - dropped, 'transient rows are not counted as dropped').toBe(0)
      expect(vi.getTimerCount(), 'one retry timer is pending').toBe(1)
    } finally {
      lock.exec('COMMIT')
      lock.close()
    }
    await vi.advanceTimersByTimeAsync(1000)
    expect(tokensOf(kind), 'the retry writes each queued row once and in order').toEqual([...before, 11, 12])
    expect(statBatchDroppedRows() - dropped, 'successful retry keeps the drop count unchanged').toBe(0)
  })

  it('holds threshold-sized enqueues during backoff behind one unrefed retry timer', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const timerSpy = vi.spyOn(globalThis, 'setTimeout')
    const kind = freshKind()
    recordStat(kind, 1, 1)
    const before = tokensOf(kind)
    beginStatBatch()
    const lock = holdGlobalWriteLock()
    try {
      for (let i = 0; i < STAT_BATCH_FLUSH_ROWS; i++) recordStat(kind, 1, i + 10)
      expect(vi.getTimerCount(), 'busy flush leaves only its retry timer').toBe(1)
      for (let i = 0; i < STAT_BATCH_FLUSH_ROWS; i++) recordStat(kind, 1, i + 100)
      expect(tokensOf(kind), 'enqueues during backoff do not trigger a write').toEqual(before)
      expect(vi.getTimerCount(), 'threshold enqueues do not add another timer').toBe(1)
      const retryTimer = timerSpy.mock.results.at(-1)?.value
      expect(retryTimer?.hasRef(), 'the active retry timer is unrefed').toBe(false)
    } finally {
      lock.exec('COMMIT')
      lock.close()
    }
  })

  it('keeps the newest 512 rows and counts every overflow drop', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const kind = freshKind()
    recordStat(kind, 1, 1)
    const before = tokensOf(kind)
    const dropped = statBatchDroppedRows()
    beginStatBatch()
    const lock = holdGlobalWriteLock()
    try {
      for (let i = 0; i < 64; i++) recordStat(kind, 1, i)
      for (let i = 64; i < 564; i++) recordStat(kind, 1, i)
      expect(statBatchDroppedRows() - dropped, 'oldest overflow rows are counted exactly').toBe(52)
      expect(tokensOf(kind), 'held rows are still uncommitted under the lock').toEqual(before)
      expect(vi.getTimerCount(), 'overflow does not multiply retry timers').toBe(1)
    } finally {
      lock.exec('COMMIT')
      lock.close()
    }
    await vi.advanceTimersByTimeAsync(1000)
    expect(tokensOf(kind), 'the newest 512 rows survive in insertion order').toEqual([
      ...before,
      ...Array.from({ length: 512 }, (_, index) => index + 52),
    ])
    expect(statBatchDroppedRows() - dropped, 'no additional rows were lost during retry').toBe(52)
  })

  it('resets the retry backoff after a successful retry', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const kind = freshKind()
    recordStat(kind, 1, 1)
    const before = tokensOf(kind)
    beginStatBatch()
    const firstLock = holdGlobalWriteLock()
    try {
      recordStat(kind, 1, 21)
      flushStatBatch({ final: false })
      expect(vi.getTimerCount()).toBe(1)
    } finally {
      firstLock.exec('COMMIT')
      firstLock.close()
    }
    await vi.advanceTimersByTimeAsync(1000)
    expect(tokensOf(kind), 'first retry succeeds at the base delay').toEqual([...before, 21])
    expect(vi.getTimerCount()).toBe(0)

    const secondLock = holdGlobalWriteLock()
    try {
      recordStat(kind, 1, 22)
      flushStatBatch({ final: false })
      expect(vi.getTimerCount()).toBe(1)
    } finally {
      secondLock.exec('COMMIT')
      secondLock.close()
    }
    await vi.advanceTimersByTimeAsync(999)
    expect(tokensOf(kind), 'second retry waits for the base delay, not doubled backoff').toEqual([...before, 21])
    await vi.advanceTimersByTimeAsync(1)
    expect(tokensOf(kind), 'second successful retry also writes once').toEqual([...before, 21, 22])
  })

  it('drops a non-busy failure immediately without scheduling a retry', () => {
    const kind = freshKind()
    recordStat(kind, 1, 1)
    const before = tokensOf(kind)
    const dropped = statBatchDroppedRows()
    const writer = new Database(path.join(dataDir(), 'global.db'))
    try {
      writer.exec("CREATE TRIGGER fail_stat_batch BEFORE INSERT ON stats BEGIN SELECT RAISE(ABORT, 'injected flush failure'); END")
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      beginStatBatch()
      recordStat(kind, 1, 11)
      flushStatBatch({ final: false })
      expect(tokensOf(kind), 'the failed transaction writes no partial row').toEqual(before)
      expect(statBatchDroppedRows() - dropped, 'failed rows are dropped immediately').toBe(1)
      expect(vi.getTimerCount(), 'a permanent error schedules no retry').toBe(0)
    } finally {
      writer.exec('DROP TRIGGER fail_stat_batch')
      writer.close()
    }
  })

  it('clears a pending retry and drops rows when the final batch flush fails', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const kind = freshKind()
    recordStat(kind, 1, 1)
    const before = tokensOf(kind)
    const dropped = statBatchDroppedRows()
    beginStatBatch()
    const lock = holdGlobalWriteLock()
    try {
      recordStat(kind, 1, 11)
      flushStatBatch({ final: false })
      expect(vi.getTimerCount(), 'busy refusal schedules one retry').toBe(1)
    } finally {
      lock.exec('COMMIT')
      lock.close()
    }
    const writer = new Database(path.join(dataDir(), 'global.db'))
    try {
      writer.exec("CREATE TRIGGER fail_stat_batch BEFORE INSERT ON stats BEGIN SELECT RAISE(ABORT, 'injected final flush failure'); END")
      endStatBatch()
      expect(tokensOf(kind), 'final failure leaves the row uncommitted').toEqual(before)
      expect(statBatchDroppedRows() - dropped, 'final failure drops the remaining row').toBe(1)
      expect(vi.getTimerCount(), 'final flush clears the retry timer').toBe(0)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(tokensOf(kind), 'cleared retry does not write later').toEqual(before)
    } finally {
      writer.exec('DROP TRIGGER fail_stat_batch')
      writer.close()
    }
  })
})

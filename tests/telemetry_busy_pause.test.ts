/** After one SQLITE_BUSY refusal, a hook drops its other telemetry writes at once for a short while instead of waiting out each one. Fixtures: a held write lock from a second connection to the isolated global.db (HAND-DERIVED: BEGIN IMMEDIATE is SQLite's documented way to hold the write lock); the clock is the process Date, set with fake timers. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { globalDbPath } from '../src/constants.js'
import { closeAllDbs, getDb, limitDbWaitsForHook } from '../src/db.js'
import { logHintEmission, resolvePendingHintsForEvent } from '../src/hint_stats.js'
import type { HookEvent } from '../src/hook_registry.js'
import { clearRecallEntriesForTesting, indexRecallEntry, searchRecall } from '../src/recall_index.js'
import { clearModuleCaches } from '../src/reset.js'
import Database from '../src/sqlite_driver.js'
import { getGlobalDb, withTelemetryWriteDb } from '../src/stats.js'

const PAUSE_ENDS_AFTER_MS = 1100
const T0 = Date.UTC(2026, 0, 1)

let holder: InstanceType<typeof Database> | undefined

function holdWriteLock(): void {
  getGlobalDb()
  holder = new Database(globalDbPath())
  holder.exec('BEGIN IMMEDIATE')
}

function releaseWriteLock(): void {
  if (holder === undefined) return
  try {
    holder.exec('ROLLBACK')
  } finally {
    holder.close()
    holder = undefined
  }
}

/** Calls withTelemetryWriteDb and reports whether its write ran and what it threw. */
function attempt(write: () => void = () => undefined): { ran: boolean; error: unknown } {
  let ran = false
  let error: unknown
  try {
    withTelemetryWriteDb((db) => {
      ran = true
      write()
      db.prepare('INSERT INTO stats (ts, kind, bytes_saved, tokens_saved) VALUES (1, ?, 0, 0)').run('pause_probe')
    })
  } catch (e) {
    error = e
  }
  return { ran, error }
}

beforeEach(() => {
  clearModuleCaches()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(T0)
  limitDbWaitsForHook()
})

afterEach(() => {
  releaseWriteLock()
  limitDbWaitsForHook(false)
  vi.useRealTimers()
  closeAllDbs()
  clearModuleCaches()
})

describe('telemetry writes after a busy refusal', () => {
  it('drops the next telemetry write at once with a busy error, without trying it', () => {
    holdWriteLock()
    const first = attempt()
    expect(first.ran, 'the first write is tried and refused').toBe(true)
    expect((first.error as { code?: string }).code).toBe('SQLITE_BUSY')
    const second = attempt()
    expect(second.ran, 'the second write is dropped without a wait').toBe(false)
    expect((second.error as { code?: string }).code).toBe('SQLITE_BUSY')
  })

  it('tries a write again once the pause is over', () => {
    holdWriteLock()
    attempt()
    releaseWriteLock()
    vi.setSystemTime(T0 + PAUSE_ENDS_AFTER_MS)
    const later = attempt()
    expect(later.ran).toBe(true)
    expect(later.error).toBeUndefined()
  })

  it('starts no pause when a write fails for another reason', () => {
    const failed = attempt(() => {
      throw new Error('disk image is malformed')
    })
    expect(failed.ran).toBe(true)
    const next = attempt()
    expect(next.ran, 'the write after a non-busy failure is tried').toBe(true)
    expect(next.error).toBeUndefined()
  })

  it('leaves a CLI or worker process alone: its writes are all tried', () => {
    limitDbWaitsForHook(false)
    holdWriteLock()
    attempt()
    expect(attempt().ran, 'no pause outside a hook').toBe(true)
  })

  it('lets an index write and a hint emission go ahead during the pause', () => {
    holdWriteLock()
    attempt()
    releaseWriteLock()
    logHintEmission('bash_redirect', 'pause-session-a', 'src/paths.ts', false, 10)
    const row = getDb(globalDbPath()).prepare('SELECT COUNT(*) AS n FROM hint_emissions WHERE session_id = ?').get('pause-session-a') as { n: number }
    expect(row.n, 'the emission that a decision reads is written').toBe(1)
  })

  it('skips the hint-resolution write and the recall row while paused', () => {
    logHintEmission('bash_redirect', 'pause-session-b', 'src/paths.ts', false, 10)
    clearRecallEntriesForTesting()
    const before = callsRemaining()
    holdWriteLock()
    attempt()
    releaseWriteLock()
    const event: HookEvent = { eventName: 'post_tool_use', toolName: 'Bash', toolInput: { command: 'ls' }, sessionId: 'pause-session-b', agentId: undefined, raw: {} }
    resolvePendingHintsForEvent(event)
    indexRecallEntry('bash', 'pause-recall-id', 'label', 'label\npausedcontent', T0)
    expect(callsRemaining(), 'the pending hint was not advanced').toBe(before)
    expect(searchRecall('pausedcontent').length, 'the recall row was dropped').toBe(0)
    vi.setSystemTime(T0 + PAUSE_ENDS_AFTER_MS)
    indexRecallEntry('bash', 'pause-recall-id', 'label', 'label\npausedcontent', T0)
    expect(searchRecall('pausedcontent').length, 'the same write after the pause is stored').toBe(1)
  })
})

function callsRemaining(): number {
  const row = getDb(globalDbPath()).prepare('SELECT calls_remaining AS c FROM hint_emissions WHERE session_id = ?').get('pause-session-b') as { c: number }
  return row.c
}

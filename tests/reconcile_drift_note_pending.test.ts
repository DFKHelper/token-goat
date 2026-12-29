/** The session-start drift note counts what the queue refused, and a path the queue already holds is pending, not refused (src/reconcile.ts::reconcileDriftNote; src/reconcile.ts line 225 does the same subtraction for the report). HAND-DERIVED: each count is built here, not read off the sweep. */
import { describe, expect, it } from 'vitest'

import { reconcileDriftNote, type ReconcileResult } from '../src/reconcile.js'

/** A sweep that left no file waiting for its embedding. */
const NOTHING_OWED = { embedDeferred: 0 }

function sweep(over: Partial<ReconcileResult>): ReconcileResult {
  return {
    scanned: 10,
    changed: [],
    added: [],
    removed: [],
    mtimeOnly: 0,
    parserStale: 0,
    embedStale: 0,
    ...NOTHING_OWED,
    budgetExhausted: false,
    deletionsIncomplete: false,
    cursorSaved: false,
    trackedUnavailable: false,
    gitTimedOut: false,
    unscanned: 0,
    enqueued: 0,
    alreadyPending: 0,
    budgetMs: 1000,
    elapsedMs: 5,
    ...over,
  }
}

describe('reconcileDriftNote and files the queue already holds', () => {
  it('says reindexing, not "could not be queued", when every drifted file was already pending', () => {
    const note = reconcileDriftNote(sweep({ changed: ['a.ts', 'b.ts'], alreadyPending: 2 }), false)
    expect(note).toContain('reindexing 2 files that changed outside this session')
    expect(note).not.toContain('could not be queued')
  })

  it('counts only the refused files when some were queued, some pending and some refused', () => {
    const note = reconcileDriftNote(sweep({ changed: ['a.ts', 'b.ts', 'c.ts', 'd.ts'], enqueued: 1, alreadyPending: 2 }), false)
    expect(note).toContain('but 1 of them could not be queued for reindexing')
  })

  it('still says all of them could not be queued when nothing was queued and nothing was pending', () => {
    const note = reconcileDriftNote(sweep({ changed: ['a.ts', 'b.ts'] }), false)
    expect(note).toContain('but they could not be queued for reindexing')
  })
})

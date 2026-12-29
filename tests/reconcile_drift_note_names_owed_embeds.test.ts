/** The session-start note says how many owed embeddings a sweep held back for the next one. */
import { describe, expect, it } from 'vitest'

import { reconcileDriftNote, type ReconcileResult } from '../src/reconcile.js'

// PROVENANCE: HAND-DERIVED. A result is the shape reconcileProjectWith returns; every field is set by hand to the state each row names.
function result(over: Partial<ReconcileResult>): ReconcileResult {
  return {
    scanned: 10,
    changed: [],
    added: [],
    removed: [],
    mtimeOnly: 0,
    parserStale: 0,
    embedStale: 0,
    embedDeferred: 0,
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

describe('reconcileDriftNote and owed embeddings', () => {
  it('stays silent when nothing drifted and nothing is owed', () => {
    expect(reconcileDriftNote(result({}), false)).toBeNull()
  })

  it('names the owed files a sweep left for a later one, when nothing else drifted', () => {
    const note = reconcileDriftNote(result({ embedDeferred: 120 }), false)
    expect(note, 'the note said nothing about 120 owed embeddings').toMatch(/120 more files owe an embedding and were left for a later sweep/)
  })

  it('says it in the singular for one file', () => {
    expect(reconcileDriftNote(result({ embedDeferred: 1 }), false)).toMatch(/1 more file owes an embedding and was left for a later sweep/)
  })

  it('adds the number to a note about drift and keeps the drift text', () => {
    const note = reconcileDriftNote(result({ changed: ['/p/a.ts'], enqueued: 1, embedDeferred: 7 }), false)
    expect(note).toMatch(/reindexing 1 file that changed outside this session/)
    expect(note).toMatch(/7 more files owe an embedding and were left for a later sweep/)
  })

  it('adds it to a partial-sweep note that found nothing', () => {
    const note = reconcileDriftNote(result({ budgetExhausted: true, unscanned: 3, embedDeferred: 2 }), false)
    expect(note).toMatch(/found nothing in the part it had time to scan/)
    expect(note).toMatch(/2 more files owe an embedding and were left for a later sweep/)
  })

  it('adds it to a note about files the queue refused', () => {
    const note = reconcileDriftNote(result({ added: ['/p/b.ts'], enqueued: 0, embedDeferred: 4 }), false)
    expect(note).toMatch(/could not be queued/)
    expect(note).toMatch(/4 more files owe an embedding/)
  })
})

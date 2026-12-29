/** Each SerializedSession field: cleared and epoch-filtered on compaction, or a reason it survives. */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { serializedSessionFields } from './serialized_session_fields.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SESSION_STORE_TS = path.join(HERE, '..', '..', 'src', 'session_store.ts')

type Compaction = 'cleared-and-epoch-filtered' | 'survives'

interface CompactionAnswer {
  readonly how: Compaction
  readonly reason: string
}

// Unclassified fields fail the first row below, so a new session-state field must say what compaction does to it.
const COMPACTION_ANSWERS: ReadonlyMap<string, CompactionAnswer> = new Map<string, CompactionAnswer>([
  ['files', { how: 'survives', reason: 'read counts are kept per compaction epoch (epochReadCounts)' }],
  ['hintsShown', { how: 'survives', reason: 'once-per-session hint markers; they withhold a nudge, never a read' }],
  ['scheduledPromptCounts', { how: 'survives', reason: 'delivery counts for scheduled prompts; no content in context' }],
  ['webFetches', { how: 'cleared-and-epoch-filtered', reason: 'a fetched page the model saw is out of context after compaction' }],
  ['earlierWebFetches', { how: 'survives', reason: 'display-only rows of pages fetched before a compaction, so the recovery text names them and their recall id; never read to refuse a repeat fetch' }],
  ['bashOutputs', { how: 'survives', reason: 'id to stored body; the recall hint serves that body via bash-output' }],
  ['bashReruns', { how: 'survives', reason: 'feeds only the compaction manifest superseded-rerun list; refuses nothing' }],
  ['curlDownloads', { how: 'survives', reason: 'URL to an on-disk download path; the file stays on disk' }],
  ['fileLineRanges', { how: 'cleared-and-epoch-filtered', reason: 'sed line-range ledger; markCompacted clears it' }],
  ['readRangeEvasion', { how: 'cleared-and-epoch-filtered', reason: 'range evasion ledger; markCompacted clears it' }],
  ['fileLineRangeIdentities', { how: 'cleared-and-epoch-filtered', reason: 'size and mtime of ranged files; cleared with the ranges' }],
  ['fileServedOutputs', { how: 'cleared-and-epoch-filtered', reason: 'bash-output bodies served as file reads; out of context after compaction' }],
  ['cliReads', { how: 'cleared-and-epoch-filtered', reason: 'token-goat read repeat ledger; out of context after compaction' }],
  ['pendingLargeFileHints', { how: 'survives', reason: 'hints queued and not yet delivered; compaction delivers nothing' }],
  ['bashStartCwds', { how: 'survives', reason: 'start directory of an in-flight Bash call, between its pre and post hooks' }],
  ['grepQueries', { how: 'survives', reason: 'dedup hint reads a prior match count; it refuses no search' }],
  ['globQueries', { how: 'survives', reason: 'dedup hint reads a prior match count; it refuses no search' }],
  ['outstandingAgentSpawns', { how: 'survives', reason: 'agent spawns still in flight; not content the model holds' }],
  ['seenImageHashes', { how: 'cleared-and-epoch-filtered', reason: 'fingerprints of screenshots the model was shown' }],
  ['verificationRuns', { how: 'survives', reason: 'record of verification commands run; a run that happened stays run' }],
  ['tasks', { how: 'survives', reason: "the model's own task list: state it keeps, not content it was shown" }],
  ['compactedAt', { how: 'survives', reason: 'the compaction epoch that the epoch filters compare against' }],
  ['created_ts', { how: 'survives', reason: 'cache creation time in seconds; records nothing shown' }],
])

/** The text of mergeSessionState, from its declaration to the next top-level function. */
function mergeSessionStateSource(): string {
  const src = fs.readFileSync(SESSION_STORE_TS, 'utf8')
  const start = src.indexOf('function mergeSessionState(')
  if (start < 0) throw new Error('mergeSessionState not found -- session_store.ts moved or was renamed')
  const next = src.slice(start + 1).search(/\n(?:export )?function /)
  return src.slice(start, next < 0 ? src.length : start + 1 + next)
}

describe('SerializedSession compaction classification', () => {
  const fields = serializedSessionFields()

  it('answers for every field the interface declares', () => {
    expect(fields.filter((f) => !COMPACTION_ANSWERS.has(f))).toEqual([])
  })

  it('has no answer for a field the interface no longer declares', () => {
    expect([...COMPACTION_ANSWERS.keys()].filter((f) => !fields.includes(f))).toEqual([])
  })

  it('gives every answer a reason', () => {
    expect([...COMPACTION_ANSWERS].filter(([, a]) => a.reason.trim() === '').map(([f]) => f)).toEqual([])
  })

  // Each cleared field needs an epoch filter on both the disk side and the mem side of the merge.
  it('filters every cleared field by compaction epoch on both sides of mergeSessionState', () => {
    const lines = mergeSessionStateSource().split('\n')
    const filtered = (side: 'disk' | 'mem', field: string): boolean => {
      const ref = new RegExp(`\\b${side}\\.${field}\\b`)
      return lines.some((line) => ref.test(line) && line.includes('compactedAt'))
    }
    const unfiltered = [...COMPACTION_ANSWERS]
      .filter(([, a]) => a.how === 'cleared-and-epoch-filtered')
      .map(([f]) => f)
      .filter((f) => !filtered('disk', f) || !filtered('mem', f))
    expect(unfiltered).toEqual([])
  })
})

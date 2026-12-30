/** Every session field that keeps an `AtLoad` snapshot names the test that shows a value dropped by another process stays dropped, or a reason none applies. */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SRC = path.join(HERE, '..', '..', 'src')
const TESTS = path.join(HERE, '..')

interface DroppedTest {
  readonly file: string
  readonly title: string
}
type Answer = DroppedTest | { readonly notApplicable: string }

// Provenance: HAND-DERIVED. The field list below is checked against the source by the first row, so a new `AtLoad` snapshot with no entry fails there.
const ANSWERS: ReadonlyMap<string, Answer> = new Map<string, Answer>([
  ['_filesAtLoad', { notApplicable: 'a per-file read counter: the merge adds this process\'s delta over the snapshot, and no process removes a counted file' }],
  ['_filesFullReadCountAtLoad', { notApplicable: 'a per-file full-read counter reconciled by delta like _filesAtLoad; nothing is dropped' }],
  ['_outstandingAgentSpawnsAtLoad', { file: 'session_store_dropped_elsewhere.test.ts', title: 'outstandingAgentSpawns: a spawn the other process finished is not put back' }],
  ['_curlDownloadsAtLoad', { file: 'session_store.test.ts', title: 'does not resurrect an untouched carried curl download when a concurrent process legitimately cleared it' }],
  ['_fileLineRangesAtLoad', { file: 'session_store_range_merge.test.ts', title: 'does not put back a range the other process reset' }],
  ['_fileServedOutputsAtLoad', { file: 'session_store_dropped_elsewhere.test.ts', title: 'fileServedOutputs: a served-output id the other process cleared at compaction is not put back' }],
  ['_fileLineRangeIdentitiesAtLoad', { file: 'session_store_range_merge.test.ts', title: 'does not put back a range the other process reset' }],
  ['_pendingLargeFileHintsAtLoad', { file: 'session_store.test.ts', title: 'does not resurrect a key a process merely carried from load when a concurrent process legitimately consumed and removed it' }],
  ['_bashStartCwdsAtLoad', { file: 'session_store_dropped_elsewhere.test.ts', title: 'bashStartCwds: a start directory the other process took is not put back' }],
  ['_pairsAtLoad', { notApplicable: 'web fetch, bash output, grep and glob pairs only ever gain or change entries across processes (a changed pair counts as newest); none is removed by a hook, so no drop exists to keep' }],
])

function snapshotFields(): string[] {
  const found = new Set<string>()
  for (const file of ['session.ts', 'session_store.ts']) {
    const text = fs.readFileSync(path.join(SRC, file), 'utf8')
    for (const m of text.matchAll(/^let (_\w*AtLoad)\b/gm)) found.add(m[1] as string)
  }
  return [...found].sort()
}

describe('every AtLoad snapshot field has a dropped-elsewhere test', () => {
  it('finds the fields in the source and answers each one, no more and no fewer', () => {
    const fields = snapshotFields()
    expect(fields.length).toBeGreaterThan(5)
    expect(fields).toEqual([...ANSWERS.keys()].sort())
  })

  it.each([...ANSWERS.entries()])('%s names a test that exists, or a reason', (_field, answer) => {
    if ('notApplicable' in answer) {
      expect(answer.notApplicable.length).toBeGreaterThan(20)
      return
    }
    const text = fs.readFileSync(path.join(TESTS, answer.file), 'utf8')
    expect(text, `${answer.file} has no test titled "${answer.title}"`).toMatch(new RegExp(`\\b(it|test)\\(\\s*'${answer.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
  })
})

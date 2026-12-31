/** The list of files a compaction summary left out is given once per compaction, whichever of PostCompact and SessionStart(compact) runs first. Claude Code 2.1.352 runs PostCompact after the session start has been answered (0.2 to 0.64 s later in 22 pairs checked), so the list written by PostCompact used to be read by the NEXT compaction's packet. Epochs are written into the `.compacted-at` sidecar by hand, so no row depends on the clock. */
import { parse, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { HookEvent } from '../src/hook_registry.js'
import { postCompactHandler } from '../src/hooks_compact.js'
import { peekPendingContext, commitPendingContext } from '../src/pending_context.js'
import { clearModuleCaches } from '../src/reset.js'
import { recordFileRead } from '../src/session.js'
import { COMPACTED_AT_SUFFIX, saveSessionState, sessionSidecarPath } from '../src/session_store.js'
import { recordSessionStartSettled } from '../src/session_start_owed.js'

vi.mock('../src/git_async.js', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return { ...actual, runGitAsync: async () => ({ exitCode: 1, stdout: '', stderr: '' }) }
})

const { buildResumePacket } = await import('../src/resume.js')

const ROOT = `${parse(tmpdir()).root.split(sep).join('/')}tg-compact-epoch-project`
// The packet's heading for the files the summary left out; a packet with no such heading left none out.
const ALSO = '## Also not in the compaction summary'
let seq = 0

// FORMAT-DERIVED: the PostCompact input shape of tests/resume_names_compaction_dropped_paths.test.ts (Claude Code 2.1.284 hook-input schema); the epochs are HAND-DERIVED round numbers.
function event(sid: string, raw: Record<string, unknown>): HookEvent {
  return { eventName: 'post_compact', toolName: undefined, toolInput: {}, sessionId: sid, agentId: undefined, raw: { session_id: sid, ...raw } }
}

function compactedAt(sid: string, epoch: number): void {
  const p = sessionSidecarPath(sid, COMPACTED_AT_SUFFIX)
  if (p === null) throw new Error('no sidecar path')
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, String(epoch), 'utf8')
}

function sessionStartAnswered(sid: string, finishedAtMs: number): void {
  recordSessionStartSettled(event(sid, {}), { finishedAtMs, deadlineEpoch: null })
}

function postCompact(sid: string): void {
  postCompactHandler(event(sid, { hook_event_name: 'PostCompact', trigger: 'auto', compact_summary: 'A summary that names no file.' }))
}

function takePending(sid: string): string {
  const text = peekPendingContext(sid) ?? ''
  if (text !== '') commitPendingContext(sid, text)
  return text
}

/** A saved session that read `names`, under a fresh id and folder. */
function session(names: string[]): { sid: string; read: (n: string) => void } {
  seq += 1
  const sid = `compact-epoch-${seq}`
  const read = (n: string): void => {
    recordFileRead(`${ROOT}/run-${seq}/${n}`)
    saveSessionState(sid)
  }
  for (const n of names) read(n)
  return { sid, read }
}

/** The text under a heading, up to the next section; '' when the packet has no such heading. */
function section(packet: string, heading: string): string {
  const start = packet.indexOf(heading)
  if (start === -1) return ''
  const rest = packet.slice(start + heading.length)
  const next = rest.indexOf('\n## ')
  return next === -1 ? rest : rest.slice(0, next)
}

beforeEach(() => clearModuleCaches())
afterEach(() => clearModuleCaches())

describe('the left-out list when PostCompact runs first', () => {
  it('is in the packet of its own compaction, twice, and never queued', async () => {
    const { sid } = session(['first_a.ts'])
    compactedAt(sid, 1000)
    postCompact(sid)
    expect(section((await buildResumePacket(sid)) ?? '', ALSO)).toContain('first_a.ts')
    expect(takePending(sid)).toBe('')
    sessionStartAnswered(sid, 1005)

    compactedAt(sid, 2000)
    postCompact(sid)
    expect(section((await buildResumePacket(sid)) ?? '', ALSO)).toContain('first_a.ts')
    expect(takePending(sid)).toBe('')
  })
})

describe('the left-out list when PostCompact runs last', () => {
  it('is queued once per compaction and never shown by a packet of another compaction', async () => {
    const { sid, read } = session(['late_a.ts'])
    compactedAt(sid, 1000)
    sessionStartAnswered(sid, 1001)
    expect(await buildResumePacket(sid)).not.toContain(ALSO)
    postCompact(sid)
    const firstQueue = takePending(sid)
    expect(firstQueue).toContain('late_a.ts')
    // A packet built now, for the same compaction, repeats nothing.
    expect(await buildResumePacket(sid)).not.toContain(ALSO)

    read('late_b.ts')
    compactedAt(sid, 2000)
    sessionStartAnswered(sid, 2001)
    expect(await buildResumePacket(sid)).not.toContain(ALSO)
    postCompact(sid)
    const secondQueue = takePending(sid)
    expect(secondQueue).toContain('late_b.ts')
    expect(takePending(sid)).toBe('')
  })

  it('never shows the record of an earlier compaction whose PostCompact ran first', async () => {
    const { sid, read } = session(['mixed_a.ts'])
    compactedAt(sid, 1000)
    postCompact(sid)
    expect(section((await buildResumePacket(sid)) ?? '', ALSO)).toContain('mixed_a.ts')
    sessionStartAnswered(sid, 1005)

    read('mixed_b.ts')
    compactedAt(sid, 2000)
    sessionStartAnswered(sid, 2001)
    expect(await buildResumePacket(sid)).not.toContain(ALSO)
    postCompact(sid)
    const queued = takePending(sid)
    expect(queued).toContain('mixed_a.ts')
    expect(queued).toContain('mixed_b.ts')
    expect(await buildResumePacket(sid)).not.toContain(ALSO)
  })

  it('keeps the old order when no pre-compact epoch was ever stamped', async () => {
    const { sid } = session(['unstamped_a.ts'])
    postCompact(sid)
    expect(section((await buildResumePacket(sid)) ?? '', ALSO)).toContain('unstamped_a.ts')
    expect(takePending(sid)).toBe('')
  })
})

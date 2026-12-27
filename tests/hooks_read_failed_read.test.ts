import * as fs from 'node:fs'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { HookEvent } from '../src/hook_registry.js'
import { preReadHandler } from '../src/hooks_read.js'
import { postReadHandler } from '../src/hooks_read_post.js'
import { postToolUseFailureWithExtras } from '../src/hooks_tool_failure.js'
import { normalizePath } from '../src/paths.js'
import { confirmFileReadDelivered, exportSessionState, getFileLineRanges, markCompacted, recordFileRead, unrecordRefusedRead } from '../src/session.js'
import { getRecentReadRanges } from '../src/read_range_evasion.js'
import { foldPath } from '../src/path_containment.js'
import { loadSessionState, saveSessionState, sessionSidecarPath } from '../src/session_store.js'
import { clearModuleCaches } from '../src/reset.js'

// HAND-DERIVED: a markdown file of about 100 KB with a heading per section, the size and shape of the large .md read the host refused in the bug report. The failure text follows the host wording the reached-model test cites ('exceeds maximum allowed tokens ... use offset and limit').
const LINES = Array.from({ length: 1600 }, (_, i) => `## Section ${i}\n\nParagraph ${i} with enough text to make the document a realistic size.\n`)
const DOC = LINES.join('\n')
const TOO_LARGE_TEXT = 'File content (30000 tokens) exceeds maximum allowed tokens (25000). Use offset and limit parameters to read specific portions of the file, or search for specific content instead of reading the whole file.'

const T0 = 1_700_000_000_000
const dirs: string[] = []

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

/** Under the gitignored .scratch folder of the checkout, so the file is not treated as a temp path. */
function makeDoc(): string {
  const scratch = path.join(process.cwd(), '.scratch')
  fs.mkdirSync(scratch, { recursive: true })
  const root = normalizePath(fs.mkdtempSync(path.join(scratch, 'tg-failed-read-')))
  dirs.push(root)
  const file = path.join(root, 'GUIDE.md')
  fs.writeFileSync(file, DOC)
  return file
}

function newSession(): string {
  return `s-failed-read-${process.pid}-${Math.random().toString(36).slice(2)}`
}

async function asHook<T>(sid: string, handle: () => T | Promise<T>): Promise<T> {
  loadSessionState(sid)
  try {
    return await handle()
  } finally {
    saveSessionState(sid)
  }
}

function readEvent(sid: string, filePath: string, offset?: number, limit?: number): HookEvent {
  const toolInput: Record<string, unknown> = offset === undefined ? { file_path: filePath } : { file_path: filePath, offset, limit }
  return { eventName: 'pre_tool_use', toolName: 'Read', toolInput, sessionId: sid, agentId: undefined, raw: { tool_name: 'Read', tool_input: toolInput } }
}

function readSuccess(sid: string, filePath: string, text: string): HookEvent {
  const toolInput: Record<string, unknown> = { file_path: filePath }
  const raw: Record<string, unknown> = { tool_name: 'Read', tool_input: toolInput, tool_response: { type: 'text', file: { content: text } } }
  return { eventName: 'post_tool_use', toolName: 'Read', toolInput, sessionId: sid, agentId: undefined, raw }
}

function readFailure(sid: string, filePath: string, error: string, offset?: number, limit?: number): HookEvent {
  const toolInput: Record<string, unknown> = offset === undefined ? { file_path: filePath } : { file_path: filePath, offset, limit }
  const raw: Record<string, unknown> = { tool_name: 'Read', tool_input: toolInput, error }
  return { eventName: 'post_tool_use_failure', toolName: 'Read', toolInput, sessionId: sid, agentId: undefined, raw }
}

describe('a Read the host failed was never delivered (Claude Code payloads)', () => {
  it('a failed whole Read then a ranged Read is allowed', async () => {
    const file = makeDoc()
    const sid = newSession()
    await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    await asHook(sid, () => postToolUseFailureWithExtras(readFailure(sid, file, TOO_LARGE_TEXT)))
    const retry = await asHook(sid, () => preReadHandler(readEvent(sid, file, 1, 50)))
    expect(retry.hookType).not.toBe('deny')
  })

  it('a delivered Read, then a failed Read, then the same Read again behaves as after the delivered Read alone', async () => {
    const control = makeDoc()
    const controlSid = newSession()
    await asHook(controlSid, () => preReadHandler(readEvent(controlSid, control)))
    await asHook(controlSid, () => postReadHandler(readSuccess(controlSid, control, DOC)))
    const expected = await asHook(controlSid, () => preReadHandler(readEvent(controlSid, control)))

    const file = makeDoc()
    const sid = newSession()
    await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    await asHook(sid, () => postReadHandler(readSuccess(sid, file, DOC)))
    // The retry is a ranged read the pre-hook allows; the host fails it, so its booking is taken back.
    await asHook(sid, () => preReadHandler(readEvent(sid, file, 1, 50)))
    await asHook(sid, () => postToolUseFailureWithExtras(readFailure(sid, file, TOO_LARGE_TEXT, 1, 50)))
    const again = await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    expect(again.hookType).toBe(expected.hookType)
  })

  it('a later delivered Read clears the failed one, so a repeat is refused again', async () => {
    const file = makeDoc()
    const sid = newSession()
    await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    await asHook(sid, () => postToolUseFailureWithExtras(readFailure(sid, file, TOO_LARGE_TEXT)))
    const retry = await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    expect(retry.hookType).not.toBe('deny')
    await asHook(sid, () => postReadHandler(readSuccess(sid, file, DOC)))
    const repeat = await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    expect(repeat.hookType).toBe('deny')
  })
})

// HAND-DERIVED: the compaction order is fixed by a faked clock; the failed Read is the host's own failure payload shape used above.
describe('a failed Read takes back only the booking it made, across a compaction (Claude Code payloads)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(T0)
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('control: a whole read delivered before a compaction is served again after it', async () => {
    const file = makeDoc()
    const sid = newSession()
    await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    await asHook(sid, () => postReadHandler(readSuccess(sid, file, DOC)))
    vi.setSystemTime(T0 + 1000)
    await asHook(sid, () => markCompacted(T0 + 1000))
    vi.setSystemTime(T0 + 2000)
    const again = await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    expect(again.hookType).not.toBe('deny')
  })

  it('a failed whole Read after a compaction leaves the file readable, as the compaction alone does', async () => {
    const file = makeDoc()
    const sid = newSession()
    await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    await asHook(sid, () => postReadHandler(readSuccess(sid, file, DOC)))
    vi.setSystemTime(T0 + 1000)
    await asHook(sid, () => markCompacted(T0 + 1000))
    vi.setSystemTime(T0 + 2000)
    await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    await asHook(sid, () => postToolUseFailureWithExtras(readFailure(sid, file, TOO_LARGE_TEXT)))
    vi.setSystemTime(T0 + 3000)
    const after = await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    expect(after.hookType).not.toBe('deny')
  })

  it('control: a refused repeat read leaves the earlier delivered read in place', async () => {
    const file = makeDoc()
    const sid = newSession()
    await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    await asHook(sid, () => postReadHandler(readSuccess(sid, file, DOC)))
    vi.setSystemTime(T0 + 1000)
    const refused = await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    expect(refused.hookType).toBe('deny')
    vi.setSystemTime(T0 + 2000)
    const repeat = await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    expect(repeat.hookType).toBe('deny')
  })

  it('a failed Read whose pre hook booked nothing does not lower an earlier delivered read', async () => {
    const file = makeDoc()
    const sid = newSession()
    await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    await asHook(sid, () => postReadHandler(readSuccess(sid, file, DOC)))
    vi.setSystemTime(T0 + 1000)
    await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    vi.setSystemTime(T0 + 2000)
    await asHook(sid, () => postToolUseFailureWithExtras(readFailure(sid, file, TOO_LARGE_TEXT)))
    const repeat = await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    expect(repeat.hookType).toBe('deny')
  })
})

// HAND-DERIVED: two processes are simulated by load, change, save in turn; the counts are the session module's own reads.
describe('a lower count this process holds for another reason keeps the count another process saved', () => {
  it('an entry evicted and re-created does not erase the count saved by another process', async () => {
    const file = makeDoc()
    const sid = newSession()
    await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    await asHook(sid, () => postReadHandler(readSuccess(sid, file, DOC)))
    // Another process loads the one read on disk and saves four more of its own.
    loadSessionState(sid)
    for (let i = 0; i < 4; i++) recordFileRead(file)
    saveSessionState(sid)
    // This process loads that count of five, drops its entry and re-creates it with one read.
    loadSessionState(sid)
    unrecordRefusedRead(file, undefined)
    recordFileRead(file)
    saveSessionState(sid)
    loadSessionState(sid)
    const saved = exportSessionState().files.find((e) => e.path.endsWith('GUIDE.md'))
    expect(saved?.readCount).toBeGreaterThanOrEqual(5)
  })
})

// HAND-DERIVED: a Copilot CLI view reaches the hooks remapped to Read with file_path (copilot_cli.ts remapToolInput, TOOL_TO_TG.view); the failure text is the host's too-large text.
function viewEvent(sid: string, filePath: string): HookEvent {
  return { eventName: 'pre_tool_use', toolName: 'Read', toolInput: { path: filePath, file_path: filePath }, sessionId: sid, agentId: undefined, raw: { sessionId: sid, toolName: 'view', toolArgs: { path: filePath } } }
}

function viewFailure(sid: string, filePath: string): HookEvent {
  return { eventName: 'post_tool_use_failure', toolName: 'Read', toolInput: { path: filePath, file_path: filePath }, sessionId: sid, agentId: undefined, raw: { sessionId: sid, toolName: 'view', toolArgs: { path: filePath }, error: TOO_LARGE_TEXT } }
}

function sessionLockPath(sid: string): string {
  const p = sessionSidecarPath(sid, '.json')
  if (p === null) throw new Error('no session path')
  return `${p}.lock`
}

describe('a takeback whose session save was skipped under a held lock survives the next save', () => {
  it('a failed Read whose save was skipped leaves the stored read count back at zero', async () => {
    const file = makeDoc()
    const sid = newSession()
    await asHook(sid, () => preReadHandler(readEvent(sid, file)))
    const lock = sessionLockPath(sid)
    fs.writeFileSync(lock, `${process.pid}:1`)
    await asHook(sid, () => postToolUseFailureWithExtras(readFailure(sid, file, TOO_LARGE_TEXT)))
    fs.rmSync(lock)
    saveSessionState(sid)
    clearModuleCaches()
    loadSessionState(sid)
    expect(exportSessionState().files.find((e) => e.path.endsWith('GUIDE.md'))?.readCount).toBe(0)
  })

  it('a taken-back whole read whose save was skipped restores the stored lastFullReadAt', async () => {
    const file = makeDoc()
    const sid = newSession()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() - 60_000)
    try {
      await asHook(sid, () => preReadHandler(readEvent(sid, file)))
      await asHook(sid, () => postReadHandler(readSuccess(sid, file, DOC)))
      loadSessionState(sid)
      const delivered = exportSessionState().files.find((e) => e.path.endsWith('GUIDE.md'))?.lastFullReadAt
      expect(delivered).toBeDefined()
      clock.mockRestore()
      fs.appendFileSync(file, '\nA later line.\n')
      await asHook(sid, () => preReadHandler(readEvent(sid, file)))
      const lock = sessionLockPath(sid)
      fs.writeFileSync(lock, `${process.pid}:1`)
      await asHook(sid, () => postToolUseFailureWithExtras(readFailure(sid, file, TOO_LARGE_TEXT)))
      fs.rmSync(lock)
      saveSessionState(sid)
      clearModuleCaches()
      loadSessionState(sid)
      expect(exportSessionState().files.find((e) => e.path.endsWith('GUIDE.md'))?.lastFullReadAt).toBe(delivered)
    } finally {
      clock.mockRestore()
    }
  })
})

describe('a failed Copilot CLI view takes back its own read (stored entry)', () => {
  it('a failed whole view leaves the stored read count where it was before the view', async () => {
    const file = makeDoc()
    const sid = newSession()
    await asHook(sid, () => preReadHandler(viewEvent(sid, file)))
    loadSessionState(sid)
    expect(exportSessionState().files.find((e) => e.path.endsWith('GUIDE.md'))?.readCount).toBe(1)
    await asHook(sid, () => postToolUseFailureWithExtras(viewFailure(sid, file)))
    loadSessionState(sid)
    expect(exportSessionState().files.find((e) => e.path.endsWith('GUIDE.md'))?.readCount).toBe(0)
  })
})

// HAND-DERIVED: a Copilot CLI view_range is [start, end] (hooks_read_slice.ts readRequestedSliceWindow); the retry of the same window after a host failure must not meet "already read".
function viewRangeEvent(sid: string, filePath: string, name: 'pre_tool_use' | 'post_tool_use_failure', range: [number, number]): HookEvent {
  const toolInput: Record<string, unknown> = { path: filePath, view_range: range }
  return { eventName: name, toolName: 'view', toolInput, sessionId: sid, agentId: undefined, raw: { tool_name: 'view', tool_input: toolInput, error: TOO_LARGE_TEXT } }
}

function viewWhole(sid: string, filePath: string, name: 'pre_tool_use' | 'post_tool_use'): HookEvent {
  const toolInput: Record<string, unknown> = { path: filePath, file_path: filePath }
  const raw: Record<string, unknown> = { tool_name: 'view', tool_input: toolInput, ...(name === 'post_tool_use' ? { tool_response: { type: 'text', file: { content: DOC } } } : {}) }
  return { eventName: name, toolName: 'view', toolInput, sessionId: sid, agentId: undefined, raw }
}

describe('a refused view is taken back like a refused Read', () => {
  it('a refused repeat view leaves the stored read count where the delivered view left it', async () => {
    const file = makeDoc()
    const sid = newSession()
    await asHook(sid, () => preReadHandler(viewWhole(sid, file, 'pre_tool_use')))
    // The host's post event for a view is not registered, so the delivery is confirmed by hand.
    await asHook(sid, () => confirmFileReadDelivered(file))
    const refused = await asHook(sid, () => preReadHandler(viewWhole(sid, file, 'pre_tool_use')))
    expect(refused.hookType).toBe('deny')
    loadSessionState(sid)
    expect(exportSessionState().files.find((e) => e.path.endsWith('GUIDE.md'))?.readCount).toBe(1)
  })
})

describe('a failed ranged read takes its window back out of the range ledger', () => {
  it('Claude Code Read: the same window retried after a host failure is not refused', async () => {
    const file = makeDoc()
    const sid = newSession()
    const first = await asHook(sid, () => preReadHandler(readEvent(sid, file, 1, 50)))
    expect(first.hookType).not.toBe('deny')
    await asHook(sid, () => postToolUseFailureWithExtras(readFailure(sid, file, TOO_LARGE_TEXT, 1, 50)))
    const retry = await asHook(sid, () => preReadHandler(readEvent(sid, file, 1, 50)))
    expect(retry.hookType).not.toBe('deny')
  })

  it('Copilot CLI view with a view_range: the same window retried after a host failure is not refused', async () => {
    const file = makeDoc()
    const sid = newSession()
    const first = await asHook(sid, () => preReadHandler(viewRangeEvent(sid, file, 'pre_tool_use', [1, 50])))
    expect(first.hookType).not.toBe('deny')
    await asHook(sid, () => postToolUseFailureWithExtras(viewRangeEvent(sid, file, 'post_tool_use_failure', [1, 50])))
    const retry = await asHook(sid, () => preReadHandler(viewRangeEvent(sid, file, 'pre_tool_use', [1, 50])))
    expect(retry.hookType).not.toBe('deny')
  })

  it('a later window of a file read before: the same window retried after a host failure is not refused', async () => {
    const file = makeDoc()
    const sid = newSession()
    await asHook(sid, () => preReadHandler(readEvent(sid, file, 1, 50)))
    await asHook(sid, () => postReadHandler(readSuccess(sid, file, DOC)))
    await asHook(sid, () => preReadHandler(readEvent(sid, file, 400, 50)))
    await asHook(sid, () => postToolUseFailureWithExtras(readFailure(sid, file, TOO_LARGE_TEXT, 400, 50)))
    loadSessionState(sid)
    expect(getFileLineRanges(file)).not.toContainEqual([400, 449])
    expect(getRecentReadRanges(foldPath(normalizePath(file)))).not.toContainEqual([400, 449])
  })
})

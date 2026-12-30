import { tempConfigPath } from './helpers/temp-config.js'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// vi.mock is hoisted -- redirect configPath() to a per-file temp config so protect_recent_reads can be pinned to 0 deterministically (the default of 4 would otherwise exempt the single re-read under test from the doc-diff branch entirely). Mirrors tests/hooks_read.test.ts's config mock.
vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return {
    ...original,
    configPath: () => _testConfigPath,
  }
})

const _testConfigPath = tempConfigPath('tg-hooks-compact-epoch-config-test.toml')

import type { HookEvent } from '../src/hook_registry.js'
import { preCompactHandler } from '../src/hooks_compact.js'
import { preReadHandler } from './helpers/delivered_pre_read.js'
import { postReadHandler } from '../src/hooks_read_post.js'
import { normalizePath } from '../src/paths.js'
import { clearModuleCaches } from '../src/reset.js'
import { recordFileLineRange, recordFileRead, recordSymbolRead, markFileTruncated, unrecordRefusedRead,wasFileReadThisSession, markCompacted, getCompactedAt, epochReadCounts, getSessionFileEntry,exportSessionState, importSessionState, type SerializedSession } from '../src/session.js'
import { loadSessionState, saveSessionState } from '../src/session_store.js'
import { defaultConfig, invalidateConfigCache, saveConfig } from '../src/config.js'
import { makeHookEvent } from './helpers/hook-event.js'

const tmpFiles: string[] = []

function tmpDoc(content: string): string {
  const p = path.join(os.tmpdir(), `tg-epoch-${process.pid}-${Math.random().toString(36).slice(2)}.md`)
  fs.writeFileSync(p, content)
  tmpFiles.push(p)
  return p
}

// Drive the real first-read path: postReadHandler captures the snapshot the doc-diff branch later diffs against, and recordFileRead marks the read in the session ledger.
function firstRead(p: string, content: string): void {
  const postEvent: HookEvent = makeHookEvent({
    eventName: 'post_tool_use',
    toolName: 'Read',
    toolInput: { file_path: p },
    sessionId: 'test',
    raw: { tool_response: content },
  })
  postReadHandler(postEvent)
  recordFileRead(normalizePath(p))
}

function readEvent(p: string): HookEvent {
  return makeHookEvent({ toolInput: { file_path: p }, sessionId: 'test' })
}

describe('compaction epoch invalidates in-context read state', () => {
  beforeEach(() => {
    clearModuleCaches()
    invalidateConfigCache()
    const cfg = defaultConfig()
    cfg.hints.protect_recent_reads = 0
    saveConfig(cfg)
  })

  afterEach(() => {
    for (const f of tmpFiles.splice(0)) {
      try {
        fs.rmSync(f, { force: true })
      } catch {
        // best-effort
      }
    }
    invalidateConfigCache()
  })

  it('re-read with no intervening compaction still denies with "unchanged" exactly as today', () => {
    const content = '# Title\n\nSome content.\n'
    const p = tmpDoc(content)
    firstRead(p, content)

    expect(wasFileReadThisSession(normalizePath(p))).toBe(true)
    const result = preReadHandler(readEvent(p))
    expect(result.hookType).toBe('deny')
    if (result.hookType === 'deny') {
      expect(result.message).toContain('unchanged since last read')
    }
  })

  it('re-read AFTER a compaction epoch is passed through as a full read (no diff, no "unchanged", no deny)', () => {
    const content = '# Title\n\nSome content.\n'
    const p = tmpDoc(content)
    firstRead(p, content)

    // The read is at or before Date.now(); step the clock past it so the epoch strictly follows the read even at coarse timer granularity.
    markCompacted(Date.now() + 1000)

    expect(wasFileReadThisSession(normalizePath(p))).toBe(false)
    const result = preReadHandler(readEvent(p))
    expect(result.hookType).not.toBe('deny')
    const message = 'message' in result ? String(result.message ?? '') : ''
    expect(message).not.toContain('unchanged since last read')
    expect(message).not.toContain('already read this session')
    expect(message).not.toContain('```diff')
  })

  it('a changed doc re-read after the epoch serves the full read instead of a diff against an invisible baseline', () => {
    const content = '# Title\n\nSome content.\n'
    const p = tmpDoc(content)
    firstRead(p, content)
    fs.writeFileSync(p, '# Title\n\nSome content.\n\nA brand new paragraph that changed.\n')

    markCompacted(Date.now() + 1000)

    const result = preReadHandler(readEvent(p))
    expect(result.hookType).not.toBe('deny')
    const message = 'message' in result ? String(result.message ?? '') : ''
    expect(message).not.toContain('```diff')
  })

  it('a read made after the epoch is in context again and denies on its own re-read', () => {
    const content = '# Title\n\nSome content.\n'
    const p = tmpDoc(content)
    firstRead(p, content)
    markCompacted(Date.now() + 1000)

    // Re-establish the read on the far side of the epoch, stamping lastReadAt at the current clock. recordFileRead uses Date.now(), which is below the epoch we set 1s into the future, so pin the epoch back to a real past value first to model a compaction that has actually elapsed.
    importSessionState({ ...exportSessionState(), compactedAt: Date.now() - 1000 })
    firstRead(p, content)

    expect(wasFileReadThisSession(normalizePath(p))).toBe(true)
    const result = preReadHandler(readEvent(p))
    expect(result.hookType).toBe('deny')
  })

  /** A small source file under the OS temp directory, so the count-based source deny (two whole reads) is the only deny it can reach. */
  function tmpSource(): string {
    const p = path.join(os.tmpdir(), `tg-epoch-${process.pid}-${Math.random().toString(36).slice(2)}.ts`)
    fs.writeFileSync(p, 'export const a = 1\n')
    // The tests below backdate their reads by seconds; backdate the file too so it does not look modified after them.
    const old = new Date(Date.now() - 60_000)
    fs.utimesSync(p, old, old)
    tmpFiles.push(p)
    return p
  }

  /** Record a whole-file read of `p` with Date.now() pinned to `ms`. */
  function readAt(p: string, ms: number): void {
    const now = vi.spyOn(Date, 'now').mockReturnValue(ms)
    try {
      recordFileRead(normalizePath(p))
    } finally {
      now.mockRestore()
    }
  }

  // HAND-DERIVED: two whole reads before a compaction were dropped from context with it, so one read after it is the only copy the model holds; the third Read is its first re-read, not its third.
  it('does not count reads from before the last compaction toward the source re-read deny', () => {
    const p = tmpSource()
    const t = Date.now()
    readAt(p, t - 5000)
    readAt(p, t - 4000)
    markCompacted(t - 3000)
    readAt(p, t - 2000)

    const result = preReadHandler(readEvent(p))
    expect(result.hookType).not.toBe('deny')
    expect(result.hookType).toBe('context')
    if (result.hookType === 'context') {
      expect(result.context).toContain('(1 read)')
      expect(result.context).not.toContain('(3 reads)')
    }
  })

  // HAND-DERIVED: two whole reads after the compaction are both in context, so the deny still fires and quotes those two.
  it('still denies a source file read whole twice since the last compaction, quoting only those reads', () => {
    const p = tmpSource()
    const t = Date.now()
    readAt(p, t - 5000)
    markCompacted(t - 3000)
    readAt(p, t - 2000)
    readAt(p, t - 1000)

    const result = preReadHandler(readEvent(p))
    expect(result.hookType).toBe('deny')
    if (result.hookType === 'deny') {
      expect(result.message).toContain('Tried to read this file 2 times already.')
    }
  })

  // HAND-DERIVED: a hook process that loaded the session before another one stamped the compaction records its read at t-2000 without snapshotting the two reads the compaction dropped; the model holds that one copy, so the next Read is its first re-read and must not be refused on the lifetime count of three.
  it('does not refuse a source re-read when a read after the compaction was recorded without knowing of it', () => {
    const p = tmpSource()
    const t = Date.now()
    readAt(p, t - 5000)
    readAt(p, t - 4000)
    readAt(p, t - 2000)
    markCompacted(t - 3000)

    const result = preReadHandler(readEvent(p))
    expect(result.hookType).not.toBe('deny')
    if (result.hookType === 'context') {
      expect(result.context).toContain('(1 read)')
      expect(result.context).not.toContain('(3 reads)')
    }
  })

  // HAND-DERIVED: protect_recent_reads gives up on a file read four times, but four reads before a compaction left nothing in context; the two since are what a fresh file with the same two reads would have, and that file is protected.
  it('keeps protecting a recent read whose fourth read came before the last compaction', () => {
    const cfg = defaultConfig()
    cfg.hints.protect_recent_reads = 4
    saveConfig(cfg)
    invalidateConfigCache()
    const p = tmpSource()
    const t = Date.now()
    for (let i = 5; i >= 2; i--) readAt(p, t - i * 1000)
    markCompacted(t - 1500)
    readAt(p, t - 1000)
    readAt(p, t - 500)

    expect(preReadHandler(readEvent(p)).hookType).not.toBe('deny')
  })

  // HAND-DERIVED: a file whose first read came after the compaction holds both of its reads in context, so the source re-read deny still fires on them.
  it('still denies a source file first read after the compaction and read whole twice since', () => {
    const p = tmpSource()
    const t = Date.now()
    markCompacted(t - 3000)
    readAt(p, t - 2000)
    readAt(p, t - 1000)

    const result = preReadHandler(readEvent(p))
    expect(result.hookType).toBe('deny')
    if (result.hookType === 'deny') expect(result.message).toContain('Tried to read this file 2 times already.')
  })

  // HAND-DERIVED: a truncated read made the file's entry after the compaction and one whole read followed it, so both reads are in context.
  it('counts both reads of a file whose entry a truncated read made after the compaction', () => {
    const p = tmpSource()
    const t = Date.now()
    markCompacted(t - 3000)
    markFileTruncated(normalizePath(p))
    readAt(p, t + 1000)

    const entry = getSessionFileEntry(normalizePath(p))
    expect(entry !== undefined ? epochReadCounts(entry) : null).toEqual({ reads: 2, fullReads: 2 })
  })

  // HAND-DERIVED: a symbol read made the file's entry after the compaction without counting as a Read; the two whole reads after it are both in context.
  it('counts both reads of a file whose entry a symbol read made after the compaction', () => {
    const p = tmpSource()
    const t = Date.now()
    markCompacted(t - 3000)
    recordSymbolRead(normalizePath(p), 'a')
    readAt(p, t + 1000)
    readAt(p, t + 2000)

    const entry = getSessionFileEntry(normalizePath(p))
    expect(entry !== undefined ? epochReadCounts(entry) : null).toEqual({ reads: 2, fullReads: 2 })
  })

  // HAND-DERIVED: both reads came before the compaction, and the first Read after it was refused, so nothing of the file is in context once the refused read is taken back.
  it('leaves no read in the epoch when the first Read after a compaction is refused and taken back', () => {
    const p = tmpSource()
    const t = Date.now()
    readAt(p, t - 5000)
    readAt(p, t - 4000)
    markCompacted(t - 3000)
    const before = getSessionFileEntry(normalizePath(p))
    readAt(p, t - 2000)
    unrecordRefusedRead(normalizePath(p), before)

    const entry = getSessionFileEntry(normalizePath(p))
    expect(entry !== undefined ? epochReadCounts(entry) : null).toEqual({ reads: 0, fullReads: 0 })
  })

  // HAND-DERIVED: one whole read put the file in context; the second Read is refused as unchanged and PostToolUse never fires for a refused call, so the one read that reached the model is still the only one.
  it('does not count a Read refused as unchanged as another read', () => {
    const content = '# Title\n\nSome content.\n'
    const p = tmpDoc(content)
    firstRead(p, content)

    const result = preReadHandler(readEvent(p))
    expect(result.hookType).toBe('deny')
    if (result.hookType === 'deny') expect(result.message).toContain('unchanged since last read')
    const entry = getSessionFileEntry(normalizePath(p))
    expect(entry !== undefined ? epochReadCounts(entry) : null).toEqual({ reads: 1, fullReads: 1 })
  })

  // HAND-DERIVED: two whole reads reached the model; the refusal after them hands over nothing, so the next attempt (which the per-file circuit breaker lets through as an advisory note, not a second refusal) still quotes those two reads.
  it('quotes the same read count on the attempt after a refusal of a source re-read', () => {
    const p = tmpSource()
    const t = Date.now()
    readAt(p, t - 2000)
    readAt(p, t - 1000)

    const refused = preReadHandler(readEvent(p))
    expect(refused.hookType).toBe('deny')
    if (refused.hookType === 'deny') expect(refused.message).toContain('Tried to read this file 2 times already.')
    const retried = preReadHandler(readEvent(p))
    expect(retried.hookType).toBe('context')
    if (retried.hookType === 'context') expect(retried.context).toContain('(2 reads)')
  })

  // HAND-DERIVED: a re-read answered with the diff hands the model the current content, so it counts as the read it replaced.
  it('still counts a re-read answered with the diff of what changed', () => {
    const lines = Array.from({ length: 400 }, (_, i) => `Line ${i} of a long document that keeps going on.`)
    const content = '# Title\n\n' + lines.join('\n') + '\n'
    const p = tmpDoc(content)
    firstRead(p, content)
    fs.writeFileSync(p, content.replace('Line 7 of', 'Line seven of'))

    const result = preReadHandler(readEvent(p))
    expect(result.hookType).toBe('deny')
    if (result.hookType === 'deny') expect(result.message).toContain('Here is what changed:')
    const entry = getSessionFileEntry(normalizePath(p))
    expect(entry !== undefined ? epochReadCounts(entry) : null).toEqual({ reads: 2, fullReads: 2 })
  })

  it('preserves wasEdited across the epoch (an edit is durable knowledge about the repo, not about context)', () => {
    const p = tmpDoc('# Title\n')
    const before = exportSessionState()
    importSessionState({
      ...before,
      files: [{ path: normalizePath(p), readCount: 1, lastReadAt: 1000, wasEdited: true, sizeBytes: 8 }],
    })

    markCompacted(5000)

    const entry = exportSessionState().files.find((f) => f.path === normalizePath(p))
    expect(entry?.wasEdited).toBe(true)
    expect(entry?.readCount).toBe(1)
    expect(wasFileReadThisSession(normalizePath(p))).toBe(false)
  })
})

// The merge is exercised through the real save -> disk -> merge -> load path (mergeSessionState is module-private and stays that way), matching how tests/session_store.test.ts covers every other merged key. A key that coerce() or mergeSessionState() silently drops fails here, which is the specific way this fix would ship as a cross-process no-op.
describe('compaction epoch persistence and merge', () => {
  let tmpHome: string
  let prevHome: string | undefined

  function empty(): SerializedSession {
    return { files: [], hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [] }
  }

  // Write `state` to disk as the pre-existing session, then merge `mem` over it the way a second concurrent hook process would, and return the merged result.
  function saveThenMerge(sid: string, disk: SerializedSession, mem: SerializedSession): SerializedSession {
    importSessionState(disk)
    saveSessionState(sid)
    importSessionState(mem)
    saveSessionState(sid)
    importSessionState(empty())
    loadSessionState(sid)
    return exportSessionState()
  }

  beforeEach(() => {
    clearModuleCaches()
    invalidateConfigCache()
    prevHome = process.env['TOKEN_GOAT_HOME']
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-epoch-home-'))
    process.env['TOKEN_GOAT_HOME'] = tmpHome
  })

  afterEach(() => {
    if (prevHome === undefined) delete process.env['TOKEN_GOAT_HOME']
    else process.env['TOKEN_GOAT_HOME'] = prevHome
    try {
      fs.rmSync(tmpHome, { recursive: true, force: true })
    } catch {
      // best-effort
    }
  })

  it('round-trips compactedAt through export/import', () => {
    markCompacted(1234567)
    expect(exportSessionState().compactedAt).toBe(1234567)
    importSessionState(exportSessionState())
    expect(getCompactedAt()).toBe(1234567)
  })

  it('is absent from the serialized state when no compaction happened', () => {
    expect(exportSessionState().compactedAt).toBeUndefined()
  })

  it('never moves the epoch backwards', () => {
    markCompacted(5000)
    markCompacted(1000)
    expect(getCompactedAt()).toBe(5000)
  })

  it('survives a save/load round-trip through disk', () => {
    importSessionState({ ...empty(), compactedAt: 4242 })
    saveSessionState('epoch-rt')
    importSessionState(empty())
    expect(getCompactedAt()).toBe(0)
    loadSessionState('epoch-rt')
    expect(getCompactedAt()).toBe(4242)
  })

  it('merges max-wins so a concurrent hook process cannot roll the epoch back', () => {
    expect(saveThenMerge('epoch-hi-disk', { ...empty(), compactedAt: 9000 }, { ...empty(), compactedAt: 3000 }).compactedAt).toBe(9000)
    expect(saveThenMerge('epoch-hi-mem', { ...empty(), compactedAt: 3000 }, { ...empty(), compactedAt: 9000 }).compactedAt).toBe(9000)
  })

  it('omits compactedAt from the merged state when neither side has one', () => {
    expect(saveThenMerge('epoch-none', empty(), empty()).compactedAt).toBeUndefined()
  })

  // 6a160fdab: a snapshot imported whole counts as loaded, so a range only in it is carried and left out of the merge. Each side therefore records its ranges after the import, as a hook process does when it serves a line range.
  function saveRangesAt(sid: string, compactedAt: number, served: string[]): void {
    importSessionState({ ...empty(), compactedAt })
    for (const file of served) recordFileLineRange(file, 5, 15)
    saveSessionState(sid)
  }

  function servedFile(name: string): string {
    const file = path.join(tmpHome, name)
    fs.writeFileSync(file, 'x'.repeat(2000))
    return file
  }

  function mergedRangeNames(sid: string): string[] {
    importSessionState(empty())
    loadSessionState(sid)
    return (exportSessionState().fileLineRanges ?? []).map(([p]) => path.basename(p))
  }

  it('drops the sed line-range ledger of a side that predates the winning epoch', () => {
    saveRangesAt('epoch-ranges-drop', 1000, [servedFile('a.txt')])
    saveRangesAt('epoch-ranges-drop', 9000, [servedFile('b.txt')])
    const names = mergedRangeNames('epoch-ranges-drop')
    expect(names).toContain('b.txt')
    expect(names).not.toContain('a.txt')
  })

  it("keeps both sides' line ranges when they agree on the epoch", () => {
    saveRangesAt('epoch-ranges-keep', 9000, [servedFile('a.txt')])
    saveRangesAt('epoch-ranges-keep', 9000, [servedFile('b.txt')])
    const names = mergedRangeNames('epoch-ranges-keep')
    expect(names).toContain('a.txt')
    expect(names).toContain('b.txt')
  })

  it('drops the served-output index of a side that predates the winning epoch', () => {
    // Same reason as the line ranges above, and it matters more here: a stale range only produces a wrong hint, while a stale served-output id justifies *withholding* a read's body on the grounds the model already holds it. After a compaction it no longer does.
    const stale: SerializedSession = { ...empty(), compactedAt: 1000, fileServedOutputs: [['/a.txt', ['id-a']]] }
    const fresh: SerializedSession = { ...empty(), compactedAt: 9000, fileServedOutputs: [['/b.txt', ['id-b']]] }
    const paths = (saveThenMerge('epoch-served-drop', stale, fresh).fileServedOutputs ?? []).map(([p]) => p)
    expect(paths).toContain('/b.txt')
    expect(paths).not.toContain('/a.txt')
  })

  it("keeps both sides' served-output indexes when they agree on the epoch", () => {
    const a: SerializedSession = { ...empty(), compactedAt: 9000, fileServedOutputs: [['/a.txt', ['id-a']]] }
    const b: SerializedSession = { ...empty(), compactedAt: 9000, fileServedOutputs: [['/b.txt', ['id-b']]] }
    const paths = (saveThenMerge('epoch-served-keep', a, b).fileServedOutputs ?? []).map(([p]) => p)
    expect(paths).toContain('/a.txt')
    expect(paths).toContain('/b.txt')
  })

  it('does not resurrect a stale readCount-based read across processes -- the epoch, not the counter, is what invalidates', () => {
    const entry = { path: '/x.ts', readCount: 3, lastReadAt: 1000, wasEdited: true, sizeBytes: 10 }
    const merged = saveThenMerge('epoch-vs-count', { ...empty(), files: [entry] }, { ...empty(), files: [entry], compactedAt: 5000 })
    expect(merged.compactedAt).toBe(5000)
    expect(merged.files[0]?.readCount).toBeGreaterThan(0)
    expect(merged.files[0]?.wasEdited).toBe(true)
    expect(wasFileReadThisSession('/x.ts')).toBe(false)
  })

  // HAND-DERIVED: an entry read twice (both whole) before a compaction at 5000 snapshots those two reads when it is read again, and the snapshot must survive the process boundary every hook crosses, or the next process counts all three as in context.
  it('round-trips the epoch snapshot through disk so the next process counts only the reads since the compaction', () => {
    const p = normalizePath(path.join(tmpHome, 'snap.ts'))
    importSessionState({ ...empty(), files: [{ path: p, readCount: 2, fullReadCount: 2, lastReadAt: 1000, lastFullReadAt: 1000, wasEdited: false, sizeBytes: 10 }], compactedAt: 5000 })
    const now = vi.spyOn(Date, 'now').mockReturnValue(6000)
    try {
      recordFileRead(p)
    } finally {
      now.mockRestore()
    }
    saveSessionState('epoch-base-rt')
    importSessionState(empty())
    loadSessionState('epoch-base-rt')
    const entry = exportSessionState().files.find((f) => f.path === p)
    expect(entry?.epochBase).toEqual({ at: 5000, readCount: 2, fullReadCount: 2 })
    expect(entry !== undefined && epochReadCounts(entry, 5000)).toEqual({ reads: 1, fullReads: 1 })
  })

  // HAND-DERIVED: a process only snapshots while every read it has seen predates the epoch, so for one epoch the larger snapshot has seen more of the dropped reads; a later epoch replaces an earlier one outright.
  it('merges the epoch snapshot: the later epoch wins, and the larger snapshot within one epoch', () => {
    const base = { path: '/snap.ts', readCount: 4, fullReadCount: 4, lastReadAt: 9500, lastFullReadAt: 9500, wasEdited: false, sizeBytes: 10 }
    const sameEpoch = saveThenMerge('epoch-base-same', { ...empty(), compactedAt: 9000, files: [{ ...base, epochBase: { at: 9000, readCount: 3, fullReadCount: 3 } }] }, { ...empty(), compactedAt: 9000, files: [{ ...base, epochBase: { at: 9000, readCount: 2, fullReadCount: 1 } }] })
    expect(sameEpoch.files[0]?.epochBase).toEqual({ at: 9000, readCount: 3, fullReadCount: 3 })
    const laterEpoch = saveThenMerge('epoch-base-later', { ...empty(), compactedAt: 9000, files: [{ ...base, epochBase: { at: 9000, readCount: 1, fullReadCount: 1 } }] }, { ...empty(), compactedAt: 9000, files: [{ ...base, epochBase: { at: 4000, readCount: 3, fullReadCount: 3 } }] })
    expect(laterEpoch.files[0]?.epochBase).toEqual({ at: 9000, readCount: 1, fullReadCount: 1 })
  })

  // HAND-DERIVED: the edit stamp is what lets the manifest tell an edit still in context from one a compaction dropped, so it must survive the save -> load round-trip.
  it('round-trips the last edit time through disk', () => {
    const p = normalizePath(path.join(tmpHome, 'edited.ts'))
    importSessionState({ ...empty(), files: [{ path: p, readCount: 1, lastReadAt: 1000, wasEdited: true, lastEditedAt: 2000, sizeBytes: 10 }] })
    saveSessionState('edit-at-rt')
    importSessionState(empty())
    loadSessionState('edit-at-rt')
    expect(exportSessionState().files.find((f) => f.path === p)?.lastEditedAt).toBe(2000)
  })
})

describe('preCompactHandler stamps the epoch', () => {
  beforeEach(() => {
    clearModuleCaches()
    invalidateConfigCache()
  })

  afterEach(() => {
    invalidateConfigCache()
  })

  it('stamps the epoch when compact_assist is enabled, and still emits the manifest', () => {
    const cfg = defaultConfig()
    cfg.compact_assist.enabled = true
    saveConfig(cfg)
    recordFileRead(normalizePath(tmpDoc('# Doc\n')))

    expect(getCompactedAt()).toBe(0)
    const out = preCompactHandler(makeHookEvent({ eventName: 'pre_compact', toolName: '', sessionId: 'test' }))
    expect(getCompactedAt()).toBeGreaterThan(0)
    expect(out.hookType).toBe('context')
  })

  it('stamps the epoch even when compact_assist is disabled -- compaction happens either way', () => {
    const cfg = defaultConfig()
    cfg.compact_assist.enabled = false
    saveConfig(cfg)

    expect(getCompactedAt()).toBe(0)
    const out = preCompactHandler(makeHookEvent({ eventName: 'pre_compact', toolName: '', sessionId: 'test' }))
    expect(out.hookType).toBe('pass')
    expect(getCompactedAt()).toBeGreaterThan(0)
  })

  it('builds the manifest from the pre-compaction read set, before the epoch invalidates it', () => {
    const cfg = defaultConfig()
    cfg.compact_assist.enabled = true
    saveConfig(cfg)
    // A project-shaped path rather than one under the OS temp root: the manifest filters noise paths out of its read rows before capping them, and every OS temp root is a noise path, so a fixture written there would never reach the rows this asserts on. Nothing reads the bytes here -- the row renderer stats the path for a size and floors it at 1kb.
    const p = `${path.parse(os.tmpdir()).root.split(path.sep).join('/')}tg-epoch-project/src/pre-compaction-read.md`
    recordFileRead(normalizePath(p))

    const out = preCompactHandler(makeHookEvent({ eventName: 'pre_compact', toolName: '', sessionId: 'test' }))
    expect(out.hookType).toBe('context')
    if (out.hookType === 'context') {
      expect(out.context).toContain(path.basename(p))
    }
  })
})

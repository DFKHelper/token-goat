import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { loadSessionState, readSessionStateFile, saveSessionState } from '../src/session_store.js'
import { normalizePath } from '../src/paths.js'
import {
  clearCurlDownload,
  exportSessionState,
  getCurlDownloadPath,
  getOutstandingAgentSpawns,
  importSessionState,
  isLatestSeenImage,
  MAX_RANGES_PER_FILE,
  recordSeenImage,
  recordCurlDownload,
  recordFileEdit,
  recordFileLineRange,
  recordFileRead,
  recordFileServedOutput,
  recordGrepQuery,
  recordLargeFileHintPending,
  recordOutstandingAgentSpawn,
  recordSymbolRead,
  removeOutstandingAgentSpawn,
  takePendingLargeFileHint,
  type FileEntry,
  type SerializedSession,
  MAX_SEEN_IMAGE_HASHES,
} from '../src/session.js'
import { shortFingerprint } from '../src/fingerprint.js'

// The persisted key is a digest of the url, not the url itself: a download url routinely carries a credential and this file is written without the redaction pass every other cache gets (see session.ts::curlDownloadKey). The merge semantics below are unchanged and are what these tests are about; `curlKey` just spells the stored key so the assertions stay exact.
const curlKey = (url: string): string => shortFingerprint(url)

let tmpHome: string
let prevHome: string | undefined

beforeEach(() => {
  prevHome = process.env['TOKEN_GOAT_HOME']
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-sess-'))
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

function file(p: string, lastReadAt: number, extra: Partial<FileEntry> = {}): FileEntry {
  return { path: p, readCount: 1, lastReadAt, wasEdited: false, sizeBytes: 100, ...extra }
}

function empty(): SerializedSession {
  return { files: [], hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [] }
}

function sessionFile(sid: string): string {
  return path.join(tmpHome, 'sessions', `${sid}.json`)
}

describe('save/load round-trip', () => {
  it('persists and restores the full session shape', () => {
    importSessionState({
      files: [file('/a.ts', 10), file('/b.ts', 20, { wasEdited: true, wasTruncated: true })],
      hintsShown: ['hint:1', 'hint:2'],
      webFetches: [['http://x', 'idx']],
      bashOutputs: [['cmdhash', 'outid']],
      curlDownloads: [[curlKey('http://dl'), '/tmp/f']],
      grepQueries: [['["useEffect","/src","content",""]', 12]],
    })
    saveSessionState('sid-1')

    importSessionState(empty())
    expect(exportSessionState().files).toHaveLength(0)

    loadSessionState('sid-1')
    const got = exportSessionState()
    expect(got.files.map((f) => f.path).sort()).toEqual(['/a.ts', '/b.ts'])
    expect(got.hintsShown.sort()).toEqual(['hint:1', 'hint:2'])
    expect(got.webFetches).toEqual([['http://x', 'idx']])
    expect(got.bashOutputs).toEqual([['cmdhash', 'outid']])
    expect(got.curlDownloads).toEqual([[curlKey('http://dl'), '/tmp/f']])
    expect(got.grepQueries).toEqual([['["useEffect","/src","content",""]', 12]])
    expect(got.files.find((f) => f.path === '/b.ts')?.wasTruncated).toBe(true)
  })

  it('persists and restores bashReruns across a save/load round-trip (regression: coerce() and mergeSessionState() both omitted bashReruns entirely, so it never survived the disk round-trip even though exportSessionState/importSessionState carry it in-process -- silently making hooks_compact.ts\'s cross-process SAFE_TO_DISCARD rerun detection inert)', () => {
    importSessionState({ ...empty(), bashReruns: ['cmdhash-1', 'cmdhash-2'] })
    saveSessionState('sid-bashreruns')

    importSessionState(empty())
    expect(exportSessionState().bashReruns).toEqual([])

    loadSessionState('sid-bashreruns')
    expect(exportSessionState().bashReruns?.sort()).toEqual(['cmdhash-1', 'cmdhash-2'])
  })

  it('persists session-scoped scheduled prompt counts across hook processes', () => {
    importSessionState({ ...empty(), scheduledPromptCounts: [['session-a', 24]] })
    saveSessionState('sid-scheduled-prompts')

    importSessionState(empty())
    loadSessionState('sid-scheduled-prompts')

    expect(exportSessionState().scheduledPromptCounts).toEqual([['session-a', 24]])
  })

  it('does not lower a scheduled prompt count when a stale hook process saves later', () => {
    importSessionState({ ...empty(), scheduledPromptCounts: [['session-a', 24]] })
    const staleSnapshot = exportSessionState()
    saveSessionState('sid-scheduled-prompts-stale')

    importSessionState({ ...empty(), scheduledPromptCounts: [['session-a', 25]] })
    saveSessionState('sid-scheduled-prompts-stale')

    importSessionState(staleSnapshot)
    saveSessionState('sid-scheduled-prompts-stale')

    importSessionState(empty())
    loadSessionState('sid-scheduled-prompts-stale')
    expect(exportSessionState().scheduledPromptCounts).toEqual([['session-a', 25]])
  })

  it('persists and restores lastTabContext across a save/load round-trip (regression: coerce() and mergeSessionState() both omitted lastTabContext entirely, so it never survived the disk round-trip even though exportSessionState/importSessionState carry it in-process -- silently making hooks_browser_image.ts\'s cross-process Tab Context dedup inert)', () => {
    importSessionState({ ...empty(), lastTabContextDigest: 'abc123def4567890' })
    saveSessionState('sid-tabcontext')

    importSessionState(empty())
    expect(exportSessionState().lastTabContextDigest).toBeUndefined()

    loadSessionState('sid-tabcontext')
    expect(exportSessionState().lastTabContextDigest).toBe('abc123def4567890')
  })

  it('persists and restores seenImageHashes across a save/load round-trip, so screenshot dedup survives between hook processes', () => {
    // Same six touch points lastTabContext needed, and the test above records what happens when two of them are missed: the feature works inside one process, every test passes, and the thing it exists for -- recognising a repeat sent by the NEXT hook process -- never happens once.
    importSessionState({ ...empty(), seenImageHashes: ['aaa', 'bbb'] })
    saveSessionState('sid-seenimages')

    importSessionState(empty())
    expect(exportSessionState().seenImageHashes).toBeUndefined()

    loadSessionState('sid-seenimages')
    expect(exportSessionState().seenImageHashes).toEqual(['aaa', 'bbb'])
  })

  it('unions seenImageHashes from two concurrent writers instead of letting the later save clobber the earlier', () => {
    // Unlike lastTabContext this is an accumulating collection: two hook processes can each see a screenshot the other never did, and picking one writer's list would forget the other's.
    importSessionState({ ...empty(), seenImageHashes: ['aaa'] })
    saveSessionState('sid-seenimages-merge')

    importSessionState({ ...empty(), seenImageHashes: ['bbb'] })
    saveSessionState('sid-seenimages-merge')

    loadSessionState('sid-seenimages-merge')
    expect(exportSessionState().seenImageHashes?.slice().sort()).toEqual(['aaa', 'bbb'])
  })

  it('caps a merged seenImageHashes list, keeping the newest, so a long browsing session cannot grow the file without bound', () => {
    const disk = Array.from({ length: MAX_SEEN_IMAGE_HASHES }, (_, i) => `d${i}`)
    importSessionState({ ...empty(), seenImageHashes: disk })
    saveSessionState('sid-seenimages-cap')

    importSessionState({ ...empty(), seenImageHashes: ['newest-a', 'newest-b'] })
    saveSessionState('sid-seenimages-cap')

    loadSessionState('sid-seenimages-cap')
    const got = exportSessionState().seenImageHashes ?? []
    expect(got).toHaveLength(MAX_SEEN_IMAGE_HASHES)
    expect(got.slice(-2)).toEqual(['newest-a', 'newest-b'])
    expect(got).not.toContain('d0')
  })

  // HAND-DERIVED. A, B, A, B shown in turn: each save merges with the list the earlier save left on disk, and a picture shown again must move to the newest place, or the fourth is withheld although A was shown last.
  it('puts a picture shown again back in the newest place across saves, so the picture shown last is the latest', () => {
    importSessionState(empty())
    for (const hash of ['pic-a', 'pic-b', 'pic-a']) {
      recordSeenImage(hash)
      saveSessionState('sid-seenimages-order')
    }
    importSessionState(empty())
    loadSessionState('sid-seenimages-order')
    expect(exportSessionState().seenImageHashes).toEqual(['pic-b', 'pic-a'])
    expect(isLatestSeenImage('pic-a')).toBe(true)
    expect(isLatestSeenImage('pic-b')).toBe(false)
  })

  it('keeps the order on disk when this process recorded no picture', () => {
    importSessionState({ ...empty(), seenImageHashes: ['pic-a', 'pic-b'] })
    saveSessionState('sid-seenimages-disk-order')
    importSessionState({ ...empty(), seenImageHashes: ['pic-b', 'pic-a'] })
    saveSessionState('sid-seenimages-disk-order')
    loadSessionState('sid-seenimages-disk-order')
    expect(exportSessionState().seenImageHashes).toEqual(['pic-a', 'pic-b'])
  })
})

describe('grepQueries merge-on-save (concurrent writer not clobbered)', () => {
  it('unions grepQueries from two saves under the same session id, mem overlays disk on key collision', () => {
    importSessionState({ ...empty(), grepQueries: [['sig-a', 3]] })
    saveSessionState('sid-grep-1')

    importSessionState({ ...empty(), grepQueries: [['sig-b', 7], ['sig-a', 9]] })
    saveSessionState('sid-grep-1')

    const disk = JSON.parse(fs.readFileSync(sessionFile('sid-grep-1'), 'utf8')) as SerializedSession
    expect(new Map(disk.grepQueries ?? [])).toEqual(
      new Map([
        ['sig-a', 9],
        ['sig-b', 7],
      ]),
    )
  })
})

describe('pair values carried from load (finding 14)', () => {
  it('keeps the grep count a concurrent process raised after this process loaded it', () => {
    const sid = 'sid-carried-grep'
    // Seed disk: an earlier process recorded a Grep count and saved it.
    importSessionState({ ...empty(), grepQueries: [['sig-a', 3]] })
    saveSessionState(sid)

    // Process A loads the disk snapshot and carries sig-a along, unchanged.
    importSessionState(empty())
    loadSessionState(sid)
    const aSnapshot = exportSessionState()
    expect(aSnapshot.grepQueries).toEqual([['sig-a', 3]])

    // Process B loads, raises the count, and saves it.
    importSessionState(empty())
    loadSessionState(sid)
    recordGrepQuery('sig-a', 9)
    saveSessionState(sid)
    expect(new Map(readSessionStateFile(sid)?.grepQueries ?? []).get('sig-a')).toBe(9)

    // Process A saves its stale view. Its sig-a is only carried from load, so B's newer 9 must survive; an overlay of A's 3 would lower it.
    importSessionState(aSnapshot)
    saveSessionState(sid)
    expect(new Map(readSessionStateFile(sid)?.grepQueries ?? []).get('sig-a')).toBe(9)
  })
})

describe('empty session id', () => {
  it('save is a no-op and writes no file', () => {
    importSessionState({ ...empty(), hintsShown: ['x'] })
    saveSessionState('')
    expect(fs.existsSync(path.join(tmpHome, 'sessions'))).toBe(false)
  })

  // A bridge host serves one session after another in one process, so what is in memory at an event with no session id belongs to whichever session came before it.
  it('load starts an empty id clean rather than keeping the previous session in memory', () => {
    importSessionState({ ...empty(), hintsShown: ['previous-session'] })
    loadSessionState('')
    expect(exportSessionState().hintsShown).toEqual([])
  })
})

describe('merge-on-save (concurrent writer not clobbered)', () => {
  it('unions hints and keeps both processes file edits', () => {
    // Process 1 saves its view.
    importSessionState({ ...empty(), files: [file('/a.ts', 10)], hintsShown: ['h1'] })
    saveSessionState('sid-2')

    // Process 2 starts cold, sees a different file + hint, and saves.
    importSessionState({ ...empty(), files: [file('/b.ts', 20)], hintsShown: ['h2'] })
    saveSessionState('sid-2')

    // The on-disk state must carry both processes' contributions.
    const disk = JSON.parse(fs.readFileSync(sessionFile('sid-2'), 'utf8')) as SerializedSession
    expect(disk.hintsShown.sort()).toEqual(['h1', 'h2'])
    expect(disk.files.map((f) => f.path).sort()).toEqual(['/a.ts', '/b.ts'])
  })

  it('field-merges the same file: keeps the edit flag and newest size', () => {
    importSessionState({ ...empty(), files: [file('/a.ts', 10, { readCount: 3 })] })
    saveSessionState('sid-3')
    importSessionState({
      ...empty(),
      files: [file('/a.ts', 25, { wasEdited: true, sizeBytes: 999 })],
    })
    saveSessionState('sid-3')

    const disk = JSON.parse(fs.readFileSync(sessionFile('sid-3'), 'utf8')) as SerializedSession
    expect(disk.files).toHaveLength(1)
    const a = disk.files[0]!
    expect(a.wasEdited).toBe(true) // edit flag never lost
    expect(a.readCount).toBe(3) // max of the two
    expect(a.lastReadAt).toBe(25) // newest
    expect(a.sizeBytes).toBe(999) // size from the newest read
  })
})

describe('concurrent readCount increments are not lost on merge (task #110)', () => {
  it('sums two processes genuine reads instead of collapsing them via Math.max', () => {
    // Two processes both start from the same on-disk baseline (readCount 5 for the same file) and each independently records exactly one new, real read via recordFileRead -- the actual production increment path, not a hand-built FileEntry -- simulating a realistic race where two hook invocations read the same file close together.
    const filePath = path.join(tmpHome, 'shared.ts')
    fs.writeFileSync(filePath, 'export const x = 1\n')
    const normalized = normalizePath(filePath)
    const baseline: SerializedSession = { ...empty(), files: [file(normalized, 100, { readCount: 5 })] }

    // Process A: loads the shared baseline, records one genuine new read, saves first.
    importSessionState(baseline)
    recordFileRead(filePath)
    saveSessionState('sid-race')

    // Process B: independently loads the SAME baseline -- unaware of A's write -- records its own genuine new read, and saves after A.
    importSessionState(baseline)
    recordFileRead(filePath)
    saveSessionState('sid-race')

    // Two distinct real reads happened (one per process) on top of a shared baseline of 5, so the correct total is 7. Math.max(a.readCount, b.readCount) collapses this to 6, silently losing process B's read.
    const disk = JSON.parse(fs.readFileSync(sessionFile('sid-race'), 'utf8')) as SerializedSession
    const entry = disk.files.find((f) => f.path === normalized)
    expect(entry?.readCount).toBe(7)
  })
})

// HAND-DERIVED: mirrors the readCount race test above (task #110) for fullReadCount, the counter hooks_read.ts's whole-file re-read denies gate on -- mergeFileEntry previously Math.max'd it, the same defect readCount's own merge had before the #110 fix.
describe('concurrent fullReadCount increments are not lost on merge', () => {
  it('sums two processes genuine full reads instead of collapsing them via Math.max', () => {
    const filePath = path.join(tmpHome, 'shared-full.ts')
    fs.writeFileSync(filePath, 'export const x = 1\n')
    const normalized = normalizePath(filePath)
    const baseline: SerializedSession = { ...empty(), files: [file(normalized, 100, { readCount: 5, fullReadCount: 5, lastFullReadAt: 100 })] }

    // Process A: loads the shared baseline, records one genuine new full read, saves first.
    importSessionState(baseline)
    recordFileRead(filePath)
    saveSessionState('sid-full-race')

    // Process B: independently loads the SAME baseline, records its own genuine new full read, saves after A.
    importSessionState(baseline)
    recordFileRead(filePath)
    saveSessionState('sid-full-race')

    // Two distinct real full reads happened on top of a shared baseline of 5, so the correct total is 7. Math.max(a.fullReadCount, b.fullReadCount) collapses this to 6, silently losing process B's full read.
    const disk = JSON.parse(fs.readFileSync(sessionFile('sid-full-race'), 'utf8')) as SerializedSession
    const entry = disk.files.find((f) => f.path === normalized)
    expect(entry?.fullReadCount).toBe(7)
  })
})

describe('case-insensitive filesystem path matching (#48)', () => {
  const prevCaseEnv = process.env.TOKEN_GOAT_CASE_INSENSITIVE_FS
  afterEach(() => {
    if (prevCaseEnv === undefined) delete process.env.TOKEN_GOAT_CASE_INSENSITIVE_FS
    else process.env.TOKEN_GOAT_CASE_INSENSITIVE_FS = prevCaseEnv
  })

  // Regression: mergeSessionState keyed its byPath Map by the raw, case-preserved FileEntry.path. A file recorded under one literal casing on disk (from an earlier save) and the SAME physical file recorded under different casing in the fresh in-memory snapshot (case-insensitive filesystems -- Windows/macOS) were treated as two distinct entries, producing duplicate FileEntry rows for one physical file on every saveSessionState() call. Fold the merge key with foldPath(), matching the fix already applied in session.ts (#47) and compact.ts.
  it('merges disk and in-memory entries for the same physical file recorded under different casing', () => {
    process.env.TOKEN_GOAT_CASE_INSENSITIVE_FS = '1'

    // Process 1 saves its view, recording the file under one casing.
    importSessionState({ ...empty(), files: [file('C:/foo/Bar.ts', 10)] })
    saveSessionState('sid-case-1')

    // Process 2 starts cold, records the SAME physical file under different casing, and saves. readDiskState() at save time still sees process 1's entry under its original casing.
    importSessionState({ ...empty(), files: [file('c:/foo/bar.ts', 20)] })
    saveSessionState('sid-case-1')

    const disk = JSON.parse(fs.readFileSync(sessionFile('sid-case-1'), 'utf8')) as SerializedSession
    expect(disk.files).toHaveLength(1)
  })

  it('control: case-sensitive FS keeps differently-cased paths for the same file as distinct entries', () => {
    process.env.TOKEN_GOAT_CASE_INSENSITIVE_FS = '0'

    importSessionState({ ...empty(), files: [file('C:/foo/Bar.ts', 10)] })
    saveSessionState('sid-case-2')

    importSessionState({ ...empty(), files: [file('c:/foo/bar.ts', 20)] })
    saveSessionState('sid-case-2')

    const disk = JSON.parse(fs.readFileSync(sessionFile('sid-case-2'), 'utf8')) as SerializedSession
    expect(disk.files).toHaveLength(2)
  })
})

describe('wasTruncated merge-on-save follows the newer whole read on disk', () => {
  it('drops a cut whole read this process holds when the disk copy has a newer full read', () => {
    fs.mkdirSync(path.join(tmpHome, 'sessions'), { recursive: true })
    fs.writeFileSync(sessionFile('sid-trunc-newer-disk'),JSON.stringify({ ...empty(), files: [file('/c.ts', 200, { lastFullReadAt: 200 })] }))
    importSessionState({ ...empty(), files: [file('/c.ts', 100, { lastFullReadAt: 100, wasTruncated: true })] })
    saveSessionState('sid-trunc-newer-disk')

    const disk = JSON.parse(fs.readFileSync(sessionFile('sid-trunc-newer-disk'), 'utf8')) as SerializedSession
    expect(disk.files.find((f) => f.path === '/c.ts')?.wasTruncated).toBeUndefined()
  })

  it('keeps the cut when this process holds the newer whole read and the disk copy is older', () => {
    fs.mkdirSync(path.join(tmpHome, 'sessions'), { recursive: true })
    fs.writeFileSync(sessionFile('sid-trunc-newer-mem'),JSON.stringify({ ...empty(), files: [file('/c.ts', 100, { lastFullReadAt: 100 })] }))
    importSessionState({ ...empty(), files: [file('/c.ts', 200, { lastFullReadAt: 200, wasTruncated: true })] })
    saveSessionState('sid-trunc-newer-mem')

    const disk = JSON.parse(fs.readFileSync(sessionFile('sid-trunc-newer-mem'), 'utf8')) as SerializedSession
    expect(disk.files.find((f) => f.path === '/c.ts')?.wasTruncated).toBe(true)
  })

  it('round-trips the cut-short repeat count with the stat identity it was taken against', () => {
    const repeats = { epoch: 0, count: 2, identity: { size: 12, mtimeMs: 1_700_000_000_000 } }
    importSessionState({ ...empty(), files: [file('/d.ts', 100, { wasTruncated: true, truncatedRepeats: repeats })] })
    saveSessionState('sid-trunc-repeats-roundtrip')
    importSessionState(empty())
    loadSessionState('sid-trunc-repeats-roundtrip')
    expect(exportSessionState().files.find((f) => f.path === '/d.ts')?.truncatedRepeats).toEqual(repeats)
  })

  it('on equal whole-read stamps the repeat count of this process wins over the disk record of another file version', () => {
    const diskRepeats = { epoch: 0, count: 0, identity: { size: 10, mtimeMs: 1_700_000_000_000 } }
    const memRepeats = { epoch: 0, count: 3, identity: { size: 12, mtimeMs: 1_700_000_000_500 } }
    fs.mkdirSync(path.join(tmpHome, 'sessions'), { recursive: true })
    fs.writeFileSync(sessionFile('sid-trunc-repeats-tie'), JSON.stringify({ ...empty(), files: [file('/e.ts', 100, { lastFullReadAt: 100, wasTruncated: true, truncatedRepeats: diskRepeats })] }))
    importSessionState({ ...empty(), files: [file('/e.ts', 100, { lastFullReadAt: 100, wasTruncated: true, truncatedRepeats: memRepeats })] })
    saveSessionState('sid-trunc-repeats-tie')

    const disk = JSON.parse(fs.readFileSync(sessionFile('sid-trunc-repeats-tie'), 'utf8')) as SerializedSession
    expect(disk.files.find((f) => f.path === '/e.ts')?.truncatedRepeats).toEqual(memRepeats)
  })
})

describe('pendingLargeFileHints merge (consumed hints stay consumed)', () => {
  it('does not resurrect a hint this process consumed, even though a fresh disk read at save time still has it (fail-on-buggy: a plain union-of-entries merge restores the deleted key)', () => {
    // Process A: a pre-read hook fires a pending hint for a large file and saves.
    importSessionState(empty())
    recordLargeFileHintPending('/big.md', 999999)
    saveSessionState('sid-pending-1')

    const diskAfterA = JSON.parse(fs.readFileSync(sessionFile('sid-pending-1'), 'utf8')) as SerializedSession
    expect(diskAfterA.pendingLargeFileHints).toEqual([['/big.md', 999999]])

    // Process B: a fresh hook process loads that session, resolves the hint (the CLI read that followed it), and saves. Nothing else touches the file in between, so the disk read at B's save time still shows the entry — the merge must still drop it, not resurrect it.
    importSessionState(empty())
    loadSessionState('sid-pending-1')
    expect(takePendingLargeFileHint('/big.md')).toBe(999999)
    saveSessionState('sid-pending-1')

    const diskAfterB = JSON.parse(fs.readFileSync(sessionFile('sid-pending-1'), 'utf8')) as SerializedSession
    expect(diskAfterB.pendingLargeFileHints ?? []).toEqual([])
  })

  it('still preserves an unrelated pending hint recorded by a concurrent process', () => {
    importSessionState(empty())
    recordLargeFileHintPending('/a.md', 100)
    saveSessionState('sid-pending-2')

    // Process B loads and consumes /a.md...
    importSessionState(empty())
    loadSessionState('sid-pending-2')
    takePendingLargeFileHint('/a.md')

    // ...but before B saves, a concurrent process records a different pending hint.
    const diskState = JSON.parse(fs.readFileSync(sessionFile('sid-pending-2'), 'utf8')) as SerializedSession
    diskState.pendingLargeFileHints = [['/a.md', 100], ['/c.md', 200]]
    fs.writeFileSync(sessionFile('sid-pending-2'), JSON.stringify(diskState))

    saveSessionState('sid-pending-2')

    const finalDisk = JSON.parse(fs.readFileSync(sessionFile('sid-pending-2'), 'utf8')) as SerializedSession
    expect((finalDisk.pendingLargeFileHints ?? []).map(([k]: [string, number]) => k).sort()).toEqual(['/c.md'])
  })
})

describe('pendingLargeFileHints merge does not resurrect an untouched carried key (#M22)', () => {
  it('does not resurrect a key a process merely carried from load when a concurrent process legitimately consumed and removed it', () => {
    const sid = 'sid-pending-3'

    // Seed disk: an earlier process recorded and persisted a pending hint for /k.md.
    importSessionState(empty())
    recordLargeFileHintPending('/k.md', 555)
    saveSessionState(sid)

    // Process A: loads the disk snapshot (sees /k.md) but never touches it — it's just carried along in memory, unconsumed and unmodified.
    importSessionState(empty())
    loadSessionState(sid)
    expect(exportSessionState().pendingLargeFileHints).toEqual([['/k.md', 555]])
    const aSnapshot = exportSessionState()

    // Process B: independently loads the same disk snapshot, legitimately consumes /k.md (resolves the hint), and saves — removing it from disk.
    importSessionState(empty())
    loadSessionState(sid)
    expect(takePendingLargeFileHint('/k.md')).toBe(555)
    saveSessionState(sid)
    const afterB = JSON.parse(fs.readFileSync(sessionFile(sid), 'utf8')) as SerializedSession
    expect(afterB.pendingLargeFileHints ?? []).toEqual([])

    // Process A now saves its own (stale) view. Its own bookkeeping correctly shows it never consumed /k.md (it never touched it, so the key is not in its own "consumed since load" set) — a plain union-of-entries overlay would still resurrect it from A's stale in-memory copy. It must not: B already legitimately removed the key.
    importSessionState(aSnapshot)
    saveSessionState(sid)

    const finalDisk = JSON.parse(fs.readFileSync(sessionFile(sid), 'utf8')) as SerializedSession
    expect(finalDisk.pendingLargeFileHints ?? []).toEqual([])
  })

  it('still persists a genuinely new pending hint a process added after loading', () => {
    const sid = 'sid-pending-4'
    importSessionState(empty())
    recordLargeFileHintPending('/existing.md', 10)
    saveSessionState(sid)

    importSessionState(empty())
    loadSessionState(sid)
    recordLargeFileHintPending('/new.md', 20)
    saveSessionState(sid)

    const disk = JSON.parse(fs.readFileSync(sessionFile(sid), 'utf8')) as SerializedSession
    expect((disk.pendingLargeFileHints ?? []).slice().sort()).toEqual([
      ['/existing.md', 10],
      ['/new.md', 20],
    ])
  })
})

describe('curlDownloads merge (cleared downloads stay cleared)', () => {
  it('does not resurrect a curl download this process cleared, even though a fresh disk read at save time still has it (fail-on-buggy: a plain union-of-entries merge restores the deleted key)', () => {
    // Process A: a curl -o download is recorded and saved.
    importSessionState(empty())
    recordCurlDownload('http://x/f.zip', '/repo/a/downloads/f.zip')
    saveSessionState('sid-curl-1')

    const diskAfterA = JSON.parse(fs.readFileSync(sessionFile('sid-curl-1'), 'utf8')) as SerializedSession
    expect(diskAfterA.curlDownloads).toEqual([[curlKey('http://x/f.zip'), '/repo/a/downloads/f.zip']])

    // Process B: a fresh hook process loads that session, clears the download (its saved file is gone), and saves. Nothing else touches the file in between, so the disk read at B's save time still shows the entry — the merge must still drop it, not resurrect it.
    importSessionState(empty())
    loadSessionState('sid-curl-1')
    clearCurlDownload('http://x/f.zip')
    saveSessionState('sid-curl-1')

    const diskAfterB = JSON.parse(fs.readFileSync(sessionFile('sid-curl-1'), 'utf8')) as SerializedSession
    expect(diskAfterB.curlDownloads).toEqual([])
  })

  it('does not resurrect an untouched carried curl download when a concurrent process legitimately cleared it', () => {
    const sid = 'sid-curl-2'

    // Seed disk: an earlier process recorded and persisted a curl download.
    importSessionState(empty())
    recordCurlDownload('http://y/g.zip', '/repo/a/downloads/g.zip')
    saveSessionState(sid)

    // Process A: loads the disk snapshot (sees the URL) but never touches it — it's just carried along in memory, unconsumed and unmodified.
    importSessionState(empty())
    loadSessionState(sid)
    expect(exportSessionState().curlDownloads).toEqual([[curlKey('http://y/g.zip'), '/repo/a/downloads/g.zip']])
    const aSnapshot = exportSessionState()

    // Process B: independently loads the same disk snapshot, legitimately clears the URL (its saved file is gone), and saves — removing it from disk.
    importSessionState(empty())
    loadSessionState(sid)
    clearCurlDownload('http://y/g.zip')
    saveSessionState(sid)
    const afterB = JSON.parse(fs.readFileSync(sessionFile(sid), 'utf8')) as SerializedSession
    expect(afterB.curlDownloads).toEqual([])

    // Process A now saves its own (stale) view. A plain union-of-entries overlay would still resurrect the URL from A's stale in-memory copy. It must not: B already legitimately cleared it.
    importSessionState(aSnapshot)
    saveSessionState(sid)

    const finalDisk = JSON.parse(fs.readFileSync(sessionFile(sid), 'utf8')) as SerializedSession
    expect(finalDisk.curlDownloads).toEqual([])
  })

  it('still persists a genuinely new curl download a process recorded after loading', () => {
    const sid = 'sid-curl-3'
    importSessionState(empty())
    recordCurlDownload('http://existing/a.zip', '/repo/downloads/a.zip')
    saveSessionState(sid)

    importSessionState(empty())
    loadSessionState(sid)
    recordCurlDownload('http://new/b.zip', '/repo/downloads/b.zip')
    saveSessionState(sid)

    const disk = JSON.parse(fs.readFileSync(sessionFile(sid), 'utf8')) as SerializedSession
    expect(disk.curlDownloads.slice().sort()).toEqual([
      [curlKey('http://existing/a.zip'), '/repo/downloads/a.zip'],
      [curlKey('http://new/b.zip'), '/repo/downloads/b.zip'],
    ])
    expect(getCurlDownloadPath('http://new/b.zip')).toBe('/repo/downloads/b.zip')
  })
})

describe('sed line-range overlap persistence (#87)', () => {
  it('persists and restores per-file served line ranges', () => {
    importSessionState({
      ...empty(),
      fileLineRanges: [['src/app.ts', [[1, 50], [40, 90]]]],
    })
    saveSessionState('sid-lr-1')

    importSessionState(empty())
    expect(exportSessionState().fileLineRanges ?? []).toHaveLength(0)

    loadSessionState('sid-lr-1')
    expect(exportSessionState().fileLineRanges).toEqual([['src/app.ts', [[1, 50], [40, 90]]]])
  })

  it('unions ranges for one file across two writers, deduping identical ranges', () => {
    importSessionState({ ...empty(), fileLineRanges: [['f.ts', [[1, 20]]]] })
    saveSessionState('sid-lr-2')
    importSessionState({ ...empty(), fileLineRanges: [['f.ts', [[1, 20], [30, 60]]]] })
    saveSessionState('sid-lr-2')

    const disk = JSON.parse(fs.readFileSync(sessionFile('sid-lr-2'), 'utf8')) as SerializedSession
    expect(disk.fileLineRanges).toEqual([['f.ts', [[1, 20], [30, 60]]]])
  })

  it('drops malformed range entries on load without throwing', () => {
    importSessionState(empty())
    const sid = 'sid-lr-3'
    fs.mkdirSync(path.join(tmpHome, 'sessions'), { recursive: true })
    fs.writeFileSync(
      sessionFile(sid),
      JSON.stringify({
        files: [],
        hintsShown: [],
        fileLineRanges: [['ok.ts', [[1, 9]]], 'garbage', ['bad.ts', 'notarray'], ['mixed.ts', [[2, 5], [99]]]],
      }),
    )
    expect(() => loadSessionState(sid)).not.toThrow()
    expect(exportSessionState().fileLineRanges ?? []).toEqual([['ok.ts', [[1, 9]]], ['mixed.ts', [[2, 5]]]])
  })
})

describe('line-range merge cap eviction fairness (#M6)', () => {
  it('does not evict already-persisted disk ranges to make room for a new local range at the cap', () => {
    const sid = 'sid-lr-cap'
    fs.mkdirSync(path.join(tmpHome, 'sessions'), { recursive: true })
    const diskRanges: Array<[number, number]> = []
    for (let i = 0; i < 64; i++) diskRanges.push([i * 10, i * 10 + 5])
    fs.writeFileSync(
      sessionFile(sid),
      JSON.stringify({ ...empty(), fileLineRanges: [['big.ts', diskRanges]] }),
    )

    // This process only saw one brand-new, small range for the same file — far less than what another process already had confirmed on disk.
    importSessionState({ ...empty(), fileLineRanges: [['big.ts', [[9999, 10005]]]] })
    saveSessionState(sid)

    const disk = JSON.parse(fs.readFileSync(sessionFile(sid), 'utf8')) as SerializedSession
    const savedRanges = disk.fileLineRanges!.find(([f]) => f === 'big.ts')![1]
    // Every one of the other process's already-persisted ranges must survive the merge — none may be evicted just to make room for this process's own not-yet-persisted contribution.
    for (const r of diskRanges) {
      expect(savedRanges).toContainEqual(r)
    }
    // Regression (mutation-testing gap): the cap itself must actually be enforced -- the merge was already at MAX_RANGES_PER_FILE from disk alone, so this process's new range must be REJECTED, not silently appended past the cap. A mutation dropping the `prev.length >= MAX_RANGES_PER_FILE` guard still passed every prior assertion here since they only checked survival of the disk ranges, never the total count or the new range's absence.
    expect(savedRanges.length).toBe(MAX_RANGES_PER_FILE)
    expect(savedRanges).not.toContainEqual([9999, 10005])
  })
})

describe('corrupt / malformed disk state', () => {
  it('load treats a corrupt file as an empty session (fail-soft)', () => {
    fs.mkdirSync(path.join(tmpHome, 'sessions'), { recursive: true })
    fs.writeFileSync(sessionFile('sid-4'), '{ broken', 'utf8')
    importSessionState({ ...empty(), hintsShown: ['preexisting'] })
    expect(() => loadSessionState('sid-4')).not.toThrow()
    // Nothing readable on disk loads as a clean session: a process that served another session before this one must not hand it that session's state.
    expect(exportSessionState().hintsShown).toEqual([])
  })

  it('save drops malformed file entries already on disk', () => {
    fs.mkdirSync(path.join(tmpHome, 'sessions'), { recursive: true })
    fs.writeFileSync(
      sessionFile('sid-5'),
      JSON.stringify({ files: [{ path: 123 }, { nope: true }], hintsShown: ['ok'] }),
      'utf8',
    )
    importSessionState({ ...empty(), files: [file('/good.ts', 5)] })
    saveSessionState('sid-5')
    const disk = JSON.parse(fs.readFileSync(sessionFile('sid-5'), 'utf8')) as SerializedSession
    expect(disk.files.map((f) => f.path)).toEqual(['/good.ts'])
    expect(disk.hintsShown).toEqual(['ok'])
  })
})

describe('Python-format session file compatibility', () => {
  it('loads file entries from a Python-format files dict', () => {
    const sid = 'py-compat-1'
    fs.mkdirSync(path.join(tmpHome, 'sessions'), { recursive: true })
    // Write a Python-format session file (files is an object, not an array).
    const pySession = {
      schema_version: 1,
      created_by: 'token-goat',
      session_id: sid,
      files: {
        '/c/projects/bugcrowd/report.md': {
          rel_or_abs: '/c/projects/bugcrowd/report.md',
          read_count: 42,
          last_read_ts: 1700000000.5,
          read_size: 8192,
          last_edit_ts: 0,
          line_ranges: [[1, 50], [51, 100]],
        },
        '/c/projects/bugcrowd/scratch.md': {
          rel_or_abs: '/c/projects/bugcrowd/scratch.md',
          read_count: 7,
          last_read_ts: 1700000100.25,
          read_size: 512,
          last_edit_ts: 1700000200.0,
        },
      },
      hints_seen: ['hint-a', 'hint-b'],
      greps: [],
    }
    fs.writeFileSync(sessionFile(sid), JSON.stringify(pySession), 'utf8')

    importSessionState({ files: [], hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [] })
    loadSessionState(sid)

    const got = exportSessionState()
    expect(got.files).toHaveLength(2)
    const report = got.files.find((f) => f.path === '/c/projects/bugcrowd/report.md')
    expect(report).toBeDefined()
    expect(report!.readCount).toBe(42)
    expect(report!.lastReadAt).toBe(1700000000.5 * 1000)
    expect(report!.sizeBytes).toBe(8192)
    expect(report!.wasEdited).toBe(false)

    const scratch = got.files.find((f) => f.path === '/c/projects/bugcrowd/scratch.md')
    expect(scratch).toBeDefined()
    expect(scratch!.readCount).toBe(7)
    expect(scratch!.wasEdited).toBe(true)

    // hints_seen imported as hintsShown
    expect(got.hintsShown.sort()).toEqual(['hint-a', 'hint-b'])
  })

  it('uses dict key as path fallback when rel_or_abs is absent', () => {
    const sid = 'py-compat-2'
    fs.mkdirSync(path.join(tmpHome, 'sessions'), { recursive: true })
    fs.writeFileSync(
      sessionFile(sid),
      JSON.stringify({
        files: {
          '/c/projects/fallback-key.md': {
            read_count: 3,
            last_read_ts: 1700000000,
            read_size: 256,
          },
        },
      }),
      'utf8',
    )
    importSessionState({ files: [], hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [] })
    loadSessionState(sid)
    const got = exportSessionState()
    expect(got.files).toHaveLength(1)
    expect(got.files[0]!.path).toBe('/c/projects/fallback-key.md')
  })

  it('Python-format session is migrated to TS format after save', () => {
    const sid = 'py-compat-migrate'
    fs.mkdirSync(path.join(tmpHome, 'sessions'), { recursive: true })
    fs.writeFileSync(
      sessionFile(sid),
      JSON.stringify({
        schema_version: 1,
        files: {
          '/mig.ts': { rel_or_abs: '/mig.ts', read_count: 5, last_read_ts: 1700000000, read_size: 1024 },
        },
        hints_seen: ['h1'],
      }),
      'utf8',
    )
    importSessionState({ files: [], hintsShown: [], webFetches: [], bashOutputs: [], curlDownloads: [] })
    loadSessionState(sid)
    saveSessionState(sid)

    // The saved file must now use the TS format (files as array with the migrated entry).
    const saved = JSON.parse(fs.readFileSync(sessionFile(sid), 'utf8')) as { files: unknown[] }
    expect(Array.isArray(saved.files)).toBe(true)
    expect(saved.files).toHaveLength(1)
  })
})

describe('created_ts (session-cache creation timestamp)', () => {
  // Regression: compact.ts::buildManifestAdaptive derives the session-age budget multiplier from `created_ts`, but nothing ever wrote it, so age was always 0 and the multiplier was permanently stuck at the young/0.6 tier. saveSessionState must stamp it once, in seconds, and never bump it on later writes.
  it('stamps created_ts once on first save and preserves it across later saves', () => {
    importSessionState(empty())
    const before = Date.now() / 1000
    recordFileRead('/proj/x.ts')
    saveSessionState('sid-created')
    const after = Date.now() / 1000

    const first = readSessionStateFile('sid-created')
    expect(first?.created_ts).toBeTypeOf('number')
    // Unit is seconds (matches compact.ts's `Date.now() / 1000 - created_ts`), not ms.
    expect(first!.created_ts!).toBeGreaterThanOrEqual(before)
    expect(first!.created_ts!).toBeLessThanOrEqual(after)

    const originalTs = first!.created_ts!
    // A later save (even after more activity and wall-clock movement) must not move created_ts forward — it marks creation, not last modification.
    recordFileRead('/proj/y.ts')
    saveSessionState('sid-created')
    const second = readSessionStateFile('sid-created')
    expect(second!.created_ts!).toBe(originalTs)
  })

  it('does not resurrect created_ts as "now" after a write that inherits an older value', () => {
    importSessionState(empty())
    // Pre-seed a backdated created_ts on disk, then drive a real save; the merge must keep the old value rather than overwrite it with the current time.
    recordFileRead('/proj/z.ts')
    saveSessionState('sid-backdate')
    const p = sessionFile('sid-backdate')
    const raw = JSON.parse(fs.readFileSync(p, 'utf8')) as SerializedSession
    const backdated = Math.floor(Date.now() / 1000) - 4000
    raw.created_ts = backdated
    fs.writeFileSync(p, JSON.stringify(raw), 'utf8')

    recordFileRead('/proj/z2.ts')
    saveSessionState('sid-backdate')
    expect(readSessionStateFile('sid-backdate')!.created_ts).toBe(backdated)
  })
})

describe('symbols_read (surgical-read tokens) persistence', () => {
  // Regression: compact.ts::computeAdaptiveBudget rewards files with a non-empty symbols_read via symbolsBonus, but the field was never written and, even if present, asFileEntry/mergeFileEntry dropped it — so the bonus was always 0. Drive the real writer (recordSymbolRead) through the real store round-trip.
  it('preserves symbols_read across a save -> load round-trip', () => {
    importSessionState(empty())
    recordSymbolRead('/proj/src/foo.ts', 'myFunc')
    recordSymbolRead('/proj/src/foo.ts', 'otherFunc')
    saveSessionState('sid-symbols')

    const disk = readSessionStateFile('sid-symbols')
    const entry = disk?.files.find((f) => f.path.endsWith('foo.ts'))
    expect(entry).toBeDefined()
    expect(entry!.symbols_read).toEqual(['myFunc', 'otherFunc'])
    // A surgical CLI read is not a Read-tool fire, so readCount stays 0.
    expect(entry!.readCount).toBe(0)
  })

  it('unions symbols_read from disk and memory on merge (concurrent writer not clobbered)', () => {
    importSessionState(empty())
    // Landed on disk by another process: foo.ts read for symbol "a".
    recordSymbolRead('/proj/src/foo.ts', 'a')
    saveSessionState('sid-symbols-merge')

    // This process starts fresh and records a different symbol for the same file, then saves — the merge must keep both, not drop the disk one.
    importSessionState(empty())
    recordSymbolRead('/proj/src/foo.ts', 'b')
    saveSessionState('sid-symbols-merge')

    const entry = readSessionStateFile('sid-symbols-merge')?.files.find((f) => f.path.endsWith('foo.ts'))
    expect(entry?.symbols_read?.sort()).toEqual(['a', 'b'])
  })

  it('keeps the newest 25 symbols per file across save rounds, dropping the first at 26', () => {
    for (let i = 0; i < 26; i++) {
      importSessionState(empty())
      recordSymbolRead('/proj/src/foo.ts', `sym${i}`)
      saveSessionState('sid-symbol-cap')
    }
    const entry = readSessionStateFile('sid-symbol-cap')?.files.find((f) => f.path.endsWith('foo.ts'))
    expect(entry?.symbols_read).toHaveLength(25)
    expect(entry?.symbols_read).not.toContain('sym0')
    expect(entry?.symbols_read).toContain('sym25')
  })
})

// HAND-DERIVED: found while dogfooding the built bundle for finding 4 (hooks_read.ts's no-snapshot repeated-range deny) -- asFileEntry whitelists fields by name when loading disk JSON, the same defect class symbols_read had above, and rangeFileIdentity was never added to that whitelist, so it survived within one process but was silently dropped on every save -> load round-trip, which every real hook invocation is (a fresh process each time). The bug was invisible to an in-memory-only unit test and only surfaced by actually spawning the built bundle twice against the same TOKEN_GOAT_HOME.
describe('rangeFileIdentity persistence', () => {
  it('preserves rangeFileIdentity across a save -> load round-trip', () => {
    const filePath = path.join(tmpHome, 'range.ts')
    fs.writeFileSync(filePath, 'export const x = 1\n')
    importSessionState(empty())
    recordFileRead(filePath)
    recordFileLineRange(filePath, 10, 30)
    saveSessionState('sid-range-identity')

    const disk = readSessionStateFile('sid-range-identity')
    const entry = disk?.files.find((f) => f.path.endsWith('range.ts'))
    expect(entry?.rangeFileIdentity).toBeDefined()
    expect(typeof entry?.rangeFileIdentity?.size).toBe('number')
    expect(typeof entry?.rangeFileIdentity?.mtimeMs).toBe('number')
  })

  it('preserves the content hash of the recorded bytes in both identity stores across a save -> load round-trip', () => {
    const filePath = path.join(tmpHome, 'range_fp.ts')
    const content = 'export const x = 1\n'
    fs.writeFileSync(filePath, content)
    importSessionState(empty())
    recordFileRead(filePath)
    recordFileLineRange(filePath, 10, 30)
    saveSessionState('sid-range-fp')

    // HAND-DERIVED: SHA-256 of the file's bytes, computed here with node:crypto rather than the code's own fingerprint helper.
    const expected = createHash('sha256').update(content).digest('hex')
    const disk = readSessionStateFile('sid-range-fp')
    expect(disk?.files.find((f) => f.path.endsWith('range_fp.ts'))?.rangeFileIdentity?.fp).toBe(expected)
    expect(disk?.fileLineRangeIdentities?.find(([p]) => p.endsWith('range_fp.ts'))?.[1].fp).toBe(expected)
  })

  // HAND-DERIVED: the expected digests are computed with node:crypto from the two byte strings written here, not with the code's fingerprint helper. recordFileLineRange itself drops the ranges of a file that changed (no hook call before it), and the range it then records must carry the hash of the new bytes in both identity stores.
  it('stamps the hash of the bytes now on disk when recording a range drops the ranges of a changed file', () => {
    const filePath = path.join(tmpHome, 'range_rehash.ts')
    const before = 'export const x = 1\n'
    const after = 'export const x = 2222\n'
    fs.writeFileSync(filePath, before)
    importSessionState(empty())
    recordFileRead(filePath)
    recordFileLineRange(filePath, 10, 30)
    fs.writeFileSync(filePath, after)
    recordFileLineRange(filePath, 40, 50)

    const expected = createHash('sha256').update(after).digest('hex')
    const got = exportSessionState()
    expect(got.files.find((f) => f.path.endsWith('range_rehash.ts'))?.rangeFileIdentity?.fp).toBe(expected)
    expect(got.fileLineRangeIdentities?.find(([p]) => p.endsWith('range_rehash.ts'))?.[1].fp).toBe(expected)
  })

  // HAND-DERIVED: a SHA-256 hex digest is 64 characters of [0-9a-f] (FIPS 180-4 gives 256 bits, two hex digits per byte); the cases are a wrong length, an upper-case spelling and a non-hex character of the right length, none of which the session ever writes.
  it.each([
    ['too short', 'abc123'],
    ['upper case', 'A'.repeat(64)],
    ['not hex', 'g'.repeat(64)],
  ])('comes back without a content hash that is %s, in both identity stores', (_label, bad) => {
    const filePath = path.join(tmpHome, 'range_bad_fp.ts')
    fs.writeFileSync(filePath, 'export const x = 1\n')
    importSessionState(empty())
    recordFileRead(filePath)
    recordFileLineRange(filePath, 10, 30)
    saveSessionState('sid-range-bad-fp')

    const onDisk = JSON.parse(fs.readFileSync(sessionFile('sid-range-bad-fp'), 'utf8')) as SerializedSession
    const tampered = {
      ...onDisk,
      files: onDisk.files.map((f) => (f.rangeFileIdentity === undefined ? f : { ...f, rangeFileIdentity: { ...f.rangeFileIdentity, fp: bad } })),
      fileLineRangeIdentities: (onDisk.fileLineRangeIdentities ?? []).map(([p, id]) => [p, { ...id, fp: bad }]),
    }
    fs.writeFileSync(sessionFile('sid-range-bad-fp'), JSON.stringify(tampered))

    importSessionState(empty())
    loadSessionState('sid-range-bad-fp')
    const got = exportSessionState()
    const entryIdentity = got.files.find((f) => f.path.endsWith('range_bad_fp.ts'))?.rangeFileIdentity
    const rangeIdentity = got.fileLineRangeIdentities?.find(([p]) => p.endsWith('range_bad_fp.ts'))?.[1]
    expect(entryIdentity).toBeDefined()
    expect(rangeIdentity).toBeDefined()
    expect(entryIdentity?.fp).toBeUndefined()
    expect(rangeIdentity?.fp).toBeUndefined()
  })
})

// Bug: recordFileEdit clears a file's line-range history in memory (an edit moves the numbers those ranges are matched on), but mergeLineRanges did a plain per-file union against whatever was already on disk, so the very next save resurrected the cleared entries straight off the disk copy written before the edit -- the clearing never actually persisted. Simulates two writer processes through the real save path: the first process records ranges/served output for two files and saves; the second process loads that disk state (as a fresh process would), edits one of the two files, and saves again. The edited file's ranges must be gone from disk while the other file's, which no process touched after the first save, must survive untouched. The served-output ids are matched on the served bytes rather than on line position, so they are deliberately NOT cleared by an edit and must survive on both files -- asserted here so a re-introduced delete cannot pass this merge test.
describe('recordFileEdit clearing survives the merge-on-save', () => {
  it('drops an edited file\'s line ranges from disk instead of resurrecting them from a stale read, and keeps its served outputs', () => {
    const editedFile = path.join(tmpHome, 'edited.ts')
    const untouchedFile = path.join(tmpHome, 'untouched.ts')
    fs.writeFileSync(editedFile, 'export const a = 1\n')
    fs.writeFileSync(untouchedFile, 'export const b = 1\n')

    // Writer 1: records history for both files, saves.
    importSessionState(empty())
    recordFileLineRange(editedFile, 1, 10)
    recordFileServedOutput(editedFile, 'id-before-edit')
    recordFileLineRange(untouchedFile, 1, 5)
    recordFileServedOutput(untouchedFile, 'id-untouched')
    saveSessionState('sid-edit-clear')

    // Writer 2: a fresh process loads the same disk state, edits `editedFile`, saves again.
    const diskAfterWrite1 = readSessionStateFile('sid-edit-clear')
    importSessionState({ ...empty(), ...diskAfterWrite1 })
    recordFileEdit(editedFile)
    saveSessionState('sid-edit-clear')

    const diskAfterEdit = readSessionStateFile('sid-edit-clear')
    const editedKey = normalizePath(editedFile).toLowerCase()
    const untouchedKey = normalizePath(untouchedFile).toLowerCase()
    expect((diskAfterEdit?.fileLineRanges ?? []).some(([f]) => f.toLowerCase() === editedKey)).toBe(false)
    expect((diskAfterEdit?.fileServedOutputs ?? []).find(([f]) => f.toLowerCase() === editedKey)?.[1]).toEqual(['id-before-edit'])
    expect((diskAfterEdit?.fileLineRanges ?? []).find(([f]) => f.toLowerCase() === untouchedKey)?.[1]).toEqual([[1, 5]])
    expect((diskAfterEdit?.fileServedOutputs ?? []).find(([f]) => f.toLowerCase() === untouchedKey)?.[1]).toEqual(['id-untouched'])
  })
})

describe('pair merge order', () => {
  // HAND-DERIVED: disk holds a, b, c; this process re-ran a (a new id), so a is the newest pair and belongs last after the merge.
  it('moves a changed bash-output key to the end of the merged list', () => {
    importSessionState({ ...empty(), bashOutputs: [['a', 'id-a1'], ['b', 'id-b'], ['c', 'id-c']] })
    saveSessionState('sid-pair-order')
    importSessionState({ ...empty(), bashOutputs: [['b', 'id-b'], ['c', 'id-c'], ['a', 'id-a2']] })
    saveSessionState('sid-pair-order')
    const disk = JSON.parse(fs.readFileSync(sessionFile('sid-pair-order'), 'utf8')) as SerializedSession
    expect(disk.bashOutputs).toEqual([['b', 'id-b'], ['c', 'id-c'], ['a', 'id-a2']])
  })
})

describe('file cap', () => {
  it('keeps only the most-recently-read entries past the cap', () => {
    const many: FileEntry[] = []
    for (let i = 0; i < 600; i++) many.push(file(`/f${i}.ts`, i))
    importSessionState({ ...empty(), files: many })
    saveSessionState('sid-6')
    const disk = JSON.parse(fs.readFileSync(sessionFile('sid-6'), 'utf8')) as SerializedSession
    expect(disk.files).toHaveLength(500)
    const minKept = Math.min(...disk.files.map((f) => f.lastReadAt))
    expect(minKept).toBe(100) // the 100 oldest (lastReadAt 0..99) are evicted
  })

  // HAND-DERIVED: the timestamps are chosen from recordFileEdit's own documented behaviour (a file edited but never read is stored with `lastReadAt: 0`), not read back from a capped session. That zero put edited files at the very bottom of a lastReadAt ordering, so they were the first thing evicted -- and they are what the compaction manifest and the resume packet's edited-files list are built from.
  it('keeps files this session edited, even when they were never read and every other file was', () => {
    const many: FileEntry[] = []
    // One edited-never-read file, then a full cap's worth of files each read more recently than it.
    many.push({ ...file('/edited-never-read.ts', 0), wasEdited: true })
    for (let i = 0; i < 600; i++) many.push(file(`/f${i}.ts`, i + 1))
    importSessionState({ ...empty(), files: many })
    saveSessionState('sid-edit-cap')
    const disk = JSON.parse(fs.readFileSync(sessionFile('sid-edit-cap'), 'utf8')) as SerializedSession
    expect(disk.files).toHaveLength(500)
    expect(disk.files.map((f) => f.path)).toContain('/edited-never-read.ts')
  })

  // HAND-DERIVED: counts follow the brief's rule (100 places held for reads that are not edits, 500 in all), not a capped session read back.
  it('still records a file read after 500 edited files, across a save and a load', () => {
    const edited: FileEntry[] = []
    for (let i = 0; i < 500; i++) edited.push({ ...file(`/e${i}.ts`, i), wasEdited: true, lastEditedAt: i })
    importSessionState({ ...empty(), files: edited })
    recordFileRead('/late-read.ts')
    saveSessionState('sid-cap-read')
    importSessionState(empty())
    loadSessionState('sid-cap-read')
    const paths = exportSessionState().files.map((f) => f.path)
    expect(paths).toContain('/late-read.ts')
    expect(paths).toHaveLength(500)
  })

  it('drops nothing with 40 read and 460 edited files, and keeps the newest edited before older ones', () => {
    const files: FileEntry[] = []
    for (let i = 0; i < 40; i++) files.push(file(`/r${i}.ts`, i))
    for (let i = 0; i < 460; i++) files.push({ ...file(`/e${i}.ts`, i), wasEdited: true, lastEditedAt: i })
    importSessionState({ ...empty(), files })
    saveSessionState('sid-cap-fit')
    const disk = JSON.parse(fs.readFileSync(sessionFile('sid-cap-fit'), 'utf8')) as SerializedSession
    expect(disk.files).toHaveLength(500)

    const over: FileEntry[] = []
    for (let i = 0; i < 40; i++) over.push(file(`/r${i}.ts`, i))
    for (let i = 0; i < 600; i++) over.push({ ...file(`/e${i}.ts`, i), wasEdited: true, lastEditedAt: i })
    importSessionState({ ...empty(), files: over })
    saveSessionState('sid-cap-over')
    const kept = (JSON.parse(fs.readFileSync(sessionFile('sid-cap-over'), 'utf8')) as SerializedSession).files
    expect(kept).toHaveLength(500)
    expect(kept.filter((f) => !f.wasEdited)).toHaveLength(40)
    const editedKept = kept.filter((f) => f.wasEdited).map((f) => f.path)
    expect(editedKept).toContain('/e599.ts')
    expect(editedKept).not.toContain('/e139.ts')
    expect(editedKept).toContain('/e140.ts')
  })
})

describe('saveSessionState redaction backstop (CLAUDE.arch.md Security Boundaries)', () => {
  // Regression (HAND-DERIVED credential): a new SerializedSession field (outstandingAgentSpawns) shipped holding a raw, unredacted prompt with no redaction call anywhere in its path -- not a truncate-before-redact ordering bug, a field that never called redactSecrets at all. Rather than trust every future field's author to remember redaction at its own construction site, saveSessionState now sweeps the fully-serialized JSON through redactSerializedJson immediately before the one atomicWriteText call that ever writes this file, so a field is covered whether or not its author remembered. Reads the raw bytes actually on disk, not the parsed/re-imported object, and asserts absence of a FRAGMENT, matching this repo's own fixture-provenance discipline (a full-key-only assertion would pass even while a fragment leaks).
  it('never leaves a raw credential fragment in the on-disk session state file', () => {
    importSessionState(empty())
    recordOutstandingAgentSpawn('billing key sk-ant-A1b2C3d4E5f6G7h8I9J0K1L2M3N4O5P6Q7R8S9T0 rotate it')
    saveSessionState('sid-secret-spawn')
    const raw = fs.readFileSync(sessionFile('sid-secret-spawn'), 'utf8')
    expect(raw).not.toMatch(/sk-ant-[A-Za-z0-9]{4,}/)
    expect(raw).not.toMatch(/AKIA[0-9A-Z]{4,}/)
  })

  // HAND-DERIVED: a spawn prompt quoting an .env file whose first key has a secret-shaped name and no value. The raw pass leaves the prompt unchanged, so it has to come back from disk unchanged too: the finished spawn clears its entry by matching its own prompt against the stored one.
  it('round-trips a multi-line spawn prompt so the finished spawn still clears it', () => {
    const prompt = 'Fix the loader so it accepts this .env:\nAPI_KEY=\nDEBUG=true\nReport what changed.'
    importSessionState(empty())
    recordOutstandingAgentSpawn(prompt)
    saveSessionState('sid-multiline-spawn')

    importSessionState(empty())
    loadSessionState('sid-multiline-spawn')
    expect(getOutstandingAgentSpawns().map((e) => e.prompt)).toEqual([prompt])
    removeOutstandingAgentSpawn(prompt)
    expect(getOutstandingAgentSpawns()).toEqual([])
  })
})

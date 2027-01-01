/** The lock-holder recorder in src/db_write_marks.ts: the marker around a write, the live-marker read, the capped holder log, the report line. Fixture provenance: marker files and log rows are this module's own format and nothing outside it produces them (HAND-DERIVED from the field lists documented on WriteMark and recordLockHolders); the dead pid is CAPTURE (the pid of a real child this file spawned and waited for); the live foreign pid is CAPTURE (the real parent of this test process); the SQLITE_ code strings are FORMAT-DERIVED from the extended-code names src/index_reclaim.ts's vacuumOrDefer comment lists (unverified against sqlite.org this run; the real code a lock raises is captured in db_write_marks_wiring.test.ts). Every case counts work (files, lines, calls), none waits on a clock. */
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { dataDirForHome } from '../src/constants.js'
import {
  isLockContention,
  liveWriteMarks,
  LOCK_HOLDER_LOG_MAX_BYTES,
  LOCK_HOLDER_LOG_NAME,
  lockHoldersLine,
  markRemoveFailureCount,
  readLockHolderSummary,
  recordLockHolders,
  scanWriteMarks,
  setProcessWriteKind,
  sweepUnreadableMarks,
  UNMARKED_HOLDER,
  UNREADABLE_HOLDER,
  WRITE_MARK_MAX_AGE_MS,
  withDbWriteMark,
} from '../src/db_write_marks.js'
import { queryProcessStartTime } from '../src/resident_process.js'
import { clearModuleCaches } from '../src/reset.js'
import { removeTree } from './helpers/remove_tree.js'

const DAY_MS = 24 * 60 * 60 * 1000

let tmpRoot: string
/** Stands in for the data directory: readLockHolderSummary(tmpRoot, ...) resolves to it through dataDirForHome. */
let dir: string

const markDir = (): string => path.join(dir, 'write-marks')
const logFile = (): string => path.join(dir, LOCK_HOLDER_LOG_NAME)

function markNames(): string[] {
  try {
    return fs.readdirSync(markDir()).sort()
  } catch {
    return []
  }
}

function readMarkerOf(pid: number): { pid: number; kind: string; started: number } {
  return JSON.parse(fs.readFileSync(path.join(markDir(), `${pid}.json`), 'utf8')) as { pid: number; kind: string; started: number }
}

function plantMarker(pid: number, kind: string, started: number, fileName = `${pid}.json`): void {
  fs.mkdirSync(markDir(), { recursive: true })
  fs.writeFileSync(path.join(markDir(), fileName), JSON.stringify({ pid, kind, started }))
}

function logRows(): Array<Record<string, unknown>> {
  return fs
    .readFileSync(logFile(), 'utf8')
    .split('\n')
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as Record<string, unknown>)
}

const row = (ts: number, kind: string, holders: string[]): string => `${JSON.stringify({ ts, kind, holders })}\n`

/** The pid of a child that has already exited and been reaped: a real dead pid, never an invented one. */
function deadPid(): number {
  const child = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true, timeout: 60_000 })
  expect(child.status, 'the pid fixture needs a child that ran to completion').toBe(0)
  return child.pid
}

beforeEach(() => {
  clearModuleCaches()
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-write-marks-'))
  dir = dataDirForHome(tmpRoot)
  fs.mkdirSync(dir, { recursive: true })
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  clearModuleCaches()
  removeTree(tmpRoot)
})

describe('withDbWriteMark', () => {
  it('has this pid and the named kind on disk while run executes, and nothing after', () => {
    let during: { pid: number; kind: string; started: number } | undefined
    const before = Date.now()
    const result = withDbWriteMark(dir, 'maintenance', () => {
      during = readMarkerOf(process.pid)
      return 'the write result'
    })

    expect(result).toBe('the write result')
    expect(during?.pid).toBe(process.pid)
    expect(during?.kind).toBe('maintenance')
    expect(during?.started, 'started is read just before the marker is written').toBeGreaterThanOrEqual(before)
    expect(markNames(), 'the marker must be gone once run returns').toEqual([])
  })

  it('removes the marker when run throws, and rethrows the very error', () => {
    const boom = new Error('write failed')
    let seen = 0
    expect(() =>
      withDbWriteMark(dir, 'maintenance', () => {
        seen = markNames().length
        throw boom
      }),
    ).toThrow(boom)

    expect(seen, 'the marker must exist while run is inside the write').toBe(1)
    expect(markNames(), 'a throwing write must still take its marker down').toEqual([])
  })

  it('joins an outer mark: one marker, the outer kind, still there when the inner call returns', () => {
    const during: string[][] = []
    withDbWriteMark(dir, 'maintenance', () => {
      withDbWriteMark(dir, 'reclaim', () => {
        during.push(markNames())
        expect(readMarkerOf(process.pid).kind).toBe('maintenance')
      })
      during.push(markNames())
    })

    expect(during).toEqual([[`${process.pid}.json`], [`${process.pid}.json`]])
    expect(markNames()).toEqual([])
  })

  it('names the marker after the process when no kind is given, and setProcessWriteKind renames it', () => {
    withDbWriteMark(dir, null, () => {
      expect(readMarkerOf(process.pid).kind, 'the default process kind').toBe('cli')
    })
    setProcessWriteKind('worker')
    withDbWriteMark(dir, null, () => {
      expect(readMarkerOf(process.pid).kind).toBe('worker')
    })
    withDbWriteMark(dir, 'reclaim', () => {
      expect(readMarkerOf(process.pid).kind, 'an explicit kind wins over the process kind').toBe('reclaim')
    })
  })

  it('cuts a kind to word characters and a bounded length before it reaches disk', () => {
    withDbWriteMark(dir, 'bad kind/with*chars:ok.v1@x-y', () => {
      expect(readMarkerOf(process.pid).kind).toBe('bad_kind_with_chars:ok.v1@x-y')
    })
    withDbWriteMark(dir, 'k'.repeat(200), () => {
      expect(readMarkerOf(process.pid).kind).toBe('k'.repeat(48))
    })
  })

  it('goes ahead unmarked when the marker cannot be written, and stops trying until the pause ends', () => {
    // A regular file where the marker directory belongs: every write under it fails, whatever the platform calls the error.
    fs.writeFileSync(markDir(), 'not a directory')
    expect(withDbWriteMark(dir, 'maintenance', () => 'first')).toBe('first')

    // The directory is usable again, but the failed attempt paused marking: this write goes unmarked and costs no disk work.
    fs.rmSync(markDir())
    expect(withDbWriteMark(dir, 'maintenance', () => markNames()), 'inside the pause no marker is written').toEqual([])
    expect(fs.existsSync(markDir()), 'inside the pause the marker directory is not even created').toBe(false)

    // Past the pause the same call marks again; only Date is faked, so no test waits on a clock.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + 61_000)
    expect(withDbWriteMark(dir, 'maintenance', () => markNames()), 'past the pause marking resumes').toEqual([`${process.pid}.json`])
  })
})

describe('liveWriteMarks: unreadable markers', () => {
  it('leaves an unreadable marker on disk at any age, since the hook path only skips it', () => {
    fs.mkdirSync(markDir(), { recursive: true })
    fs.writeFileSync(path.join(markDir(), '4242.json'), '{not json')
    const now = Date.now()

    expect(liveWriteMarks(dir, now + WRITE_MARK_MAX_AGE_MS + 1000), 'an unreadable marker names no holder').toEqual([])
    expect(markNames(), 'the hook path never removes a file, so the age sweep stays off it').toEqual(['4242.json'])
  })
})

describe('sweepUnreadableMarks: unreadable markers and failed removals', () => {
  it('sweeps an unreadable marker only once its file is past the age bound, judged by the injected clock', () => {
    fs.mkdirSync(markDir(), { recursive: true })
    fs.writeFileSync(path.join(markDir(), '4242.json'), '{not json')
    const now = Date.now()

    sweepUnreadableMarks(dir, now)
    expect(markNames(), 'a body that cannot be read is not yet old enough to be swept').toEqual(['4242.json'])

    sweepUnreadableMarks(dir, now + WRITE_MARK_MAX_AGE_MS + 1000)
    expect(markNames(), 'past the bound the unreadable file is swept').toEqual([])
  })

  it('counts a marker file it cannot remove, without throwing into the reader', () => {
    fs.mkdirSync(path.join(markDir(), '4343.json'), { recursive: true })
    const before = markRemoveFailureCount()
    const later = Date.now() + WRITE_MARK_MAX_AGE_MS + 1000

    expect(() => sweepUnreadableMarks(dir, later), 'a failed removal must not throw').not.toThrow()
    expect(markRemoveFailureCount() - before, 'one failed removal, counted once').toBe(1)
  })

  it('reports a write-marks path that is a regular file as a reason and never throws', () => {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(markDir(), 'a file where the marker directory belongs')

    expect(() => sweepUnreadableMarks(dir, Date.now()), 'a listing failure must not throw').not.toThrow()
    expect(sweepUnreadableMarks(dir, Date.now()), 'the listing failure is named, not silent').toContain('could not be listed')
    expect(scanWriteMarks(tmpRoot, queryProcessStartTime).unreadable_reason, 'the explicit scan reports the same reason').toContain('could not be listed')
  })

  it('the explicit scan sweeps an aged unreadable marker and counts a removal it cannot make', () => {
    fs.mkdirSync(markDir(), { recursive: true })
    fs.writeFileSync(path.join(markDir(), '4444.json'), '{not json')
    fs.mkdirSync(path.join(markDir(), '4343.json'), { recursive: true })
    const later = Date.now() + WRITE_MARK_MAX_AGE_MS + 1000

    const scan = scanWriteMarks(tmpRoot, queryProcessStartTime, later)
    expect(markNames(), 'the scan removes the aged unreadable file, and only that one').toEqual(['4343.json'])
    expect(scan, 'the directory it cannot unlink is one remove failure').toEqual({ unreadable_reason: null, remove_failures: 1, reused_stale: 0 })
  })

  it('the explicit scan drops a live marker whose pid started after the marker was placed', () => {
    const now = Date.now()
    plantMarker(process.pid, 'maintenance', now)
    const later = (): string => new Date(now + 60_000).toISOString()
    expect(scanWriteMarks(tmpRoot, later, now).reused_stale, 'a pid that started after its mark names a reused pid').toBe(1)
    expect(markNames(), 'the reused pid marker is removed').toEqual([])
  })

  it('the explicit scan keeps a live marker whose pid started before the mark, or whose start time is unreadable', () => {
    const now = Date.now()
    plantMarker(process.pid, 'maintenance', now)
    const earlier = (): string => new Date(now - 60_000).toISOString()
    expect(scanWriteMarks(tmpRoot, earlier, now).reused_stale, 'the writer started before its own mark').toBe(0)
    expect(scanWriteMarks(tmpRoot, () => null, now).reused_stale, 'an unreadable start time is not judged').toBe(0)
    expect(markNames(), 'and the marker is kept').toEqual([`${process.pid}.json`])
  })

  it('the real start-time query parses on this host: a pid that started after epoch 0 is a reused pid', () => {
    plantMarker(process.pid, 'maintenance', 0)
    expect(scanWriteMarks(tmpRoot, queryProcessStartTime, Date.now()).reused_stale, 'an unparsed start time reads as kept, so this row fails').toBe(1)
  })

  it('never reads a marker that is a directory or a symlink as a holder', () => {
    const now = Date.now()
    fs.mkdirSync(markDir(), { recursive: true })
    const target = path.join(dir, 'real-marker.json')
    fs.writeFileSync(target, JSON.stringify({ pid: process.pid, kind: 'maintenance', started: now }))
    fs.mkdirSync(path.join(markDir(), '4646.json'))
    fs.symlinkSync(target, path.join(markDir(), '4747.json'), 'file')

    expect(liveWriteMarks(dir, now), 'a directory or a link named N.json names no holder').toEqual([])
  })
})

describe('liveWriteMarks', () => {
  it('keeps a marker whose pid is alive and whose start is inside the age bound, this process and a foreign live pid alike', () => {
    const now = Date.now()
    plantMarker(process.pid, 'maintenance', now)
    plantMarker(process.ppid, 'worker', now - 1000)

    const live = liveWriteMarks(dir, now)

    expect(live?.map((m) => `${m.pid}:${m.kind}`).sort()).toEqual([`${process.pid}:maintenance`, `${process.ppid}:worker`].sort())
  })

  it('drops a marker whose pid is gone and takes its file off the disk', () => {
    const gone = deadPid()
    plantMarker(gone, 'maintenance', Date.now())

    expect(liveWriteMarks(dir)).toEqual([])
    expect(markNames(), 'a dead owner leaves a file nobody will ever remove, so the reader does').toEqual([])
  })

  it('drops a live pid past the age bound, keeps one just inside it, and leaves the stale file alone', () => {
    const now = Date.now()
    plantMarker(process.pid, 'reclaim', now - WRITE_MARK_MAX_AGE_MS - 1)
    expect(liveWriteMarks(dir, now), 'one millisecond past the bound').toEqual([])
    expect(markNames(), 'an age-stale file may belong to a live writer, so it is not deleted').toEqual([`${process.pid}.json`])

    plantMarker(process.pid, 'reclaim', now - WRITE_MARK_MAX_AGE_MS)
    expect(liveWriteMarks(dir, now)?.map((m) => m.kind), 'exactly at the bound').toEqual(['reclaim'])
  })

  it('names nobody for junk: bad json, wrong field types, a non-positive pid, and file names that are not <pid>.json', () => {
    const now = Date.now()
    fs.mkdirSync(markDir(), { recursive: true })
    fs.writeFileSync(path.join(markDir(), '11.json'), '{not json')
    fs.writeFileSync(path.join(markDir(), '12.json'), JSON.stringify({ pid: String(process.pid), kind: 'maintenance', started: now }))
    fs.writeFileSync(path.join(markDir(), '13.json'), JSON.stringify({ pid: 0, kind: 'maintenance', started: now }))
    fs.writeFileSync(path.join(markDir(), '14.json'), JSON.stringify({ pid: process.pid, kind: 7, started: now }))
    fs.writeFileSync(path.join(markDir(), '15.json'), JSON.stringify([process.pid]))
    plantMarker(process.pid, 'maintenance', now, 'abc.json')
    plantMarker(process.pid, 'maintenance', now, `${process.pid}.json.tmp`)

    expect(liveWriteMarks(dir, now)).toEqual([])
  })

  it('answers none for a data directory with no marker directory, and unknown for one that cannot be read', () => {
    expect(liveWriteMarks(dir)).toEqual([])
    fs.writeFileSync(markDir(), 'not a directory')
    expect(liveWriteMarks(dir), 'an unreadable marker directory is not the same as no markers').toBeNull()
  })
})

describe('recordLockHolders', () => {
  it('logs the held maintenance marker as the holder of a failed stat write', () => {
    withDbWriteMark(dir, 'maintenance', () => recordLockHolders(dir, 'read_replacement'))

    const rows = logRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]?.['kind']).toBe('read_replacement')
    expect(rows[0]?.['holders']).toEqual(['maintenance'])
    expect(typeof rows[0]?.['ts']).toBe('number')
  })

  it('logs no holder when nothing is marked, which the report reads as unmarked', () => {
    recordLockHolders(dir, 'read_replacement')

    expect(logRows()[0]?.['holders']).toEqual([])
    expect(readLockHolderSummary(tmpRoot, 7)?.by_holder).toEqual({ [UNMARKED_HOLDER]: 1 })
  })

  it('ignores a marker whose pid is dead', () => {
    plantMarker(deadPid(), 'maintenance', Date.now())

    recordLockHolders(dir, 'read_replacement')

    expect(logRows()[0]?.['holders'], 'a crashed writer is not holding anything').toEqual([])
  })

  it('lists each live kind once, sorted, with one row per failure', () => {
    const now = Date.now()
    plantMarker(process.ppid, 'worker', now)
    withDbWriteMark(dir, 'maintenance', () => {
      recordLockHolders(dir, 'read_replacement', now)
      recordLockHolders(dir, 'hook:post_tool_use', now)
    })

    const rows = logRows()
    expect(rows.map((r) => r['kind'])).toEqual(['read_replacement', 'hook:post_tool_use'])
    expect(rows.map((r) => r['holders'])).toEqual([['maintenance', 'worker'], ['maintenance', 'worker']])
  })

  it('records the holder as unknown, never as none, when the marker directory cannot be read', () => {
    fs.writeFileSync(markDir(), 'not a directory')

    recordLockHolders(dir, 'read_replacement')

    expect(logRows()[0]?.['holders']).toEqual([UNREADABLE_HOLDER])
  })

  it('never throws and never creates the data directory when the log cannot be written', () => {
    const missing = path.join(tmpRoot, 'no', 'such', 'dir')

    expect(() => recordLockHolders(missing, 'read_replacement')).not.toThrow()
    expect(fs.existsSync(path.join(tmpRoot, 'no'))).toBe(false)
  })

  it('holds the log under its byte bound across a trim, keeping the newest rows and marking the trim', () => {
    const seed = row(1, 'seed', ['maintenance'])
    const seeded = Math.floor((LOCK_HOLDER_LOG_MAX_BYTES - 100) / seed.length)
    fs.writeFileSync(logFile(), seed.repeat(seeded))
    const sizes: number[] = []

    for (let i = 0; i < 40; i++) {
      recordLockHolders(dir, `append_${i}`)
      sizes.push(fs.statSync(logFile()).size)
    }

    expect(Math.max(...sizes), 'no append may leave the log past its bound').toBeLessThanOrEqual(LOCK_HOLDER_LOG_MAX_BYTES)
    const rows = logRows()
    expect(rows[0]?.['trimmed'], 'the first line says the log was trimmed').toBe(true)
    expect(rows.at(-1)?.['kind'], 'the newest failure is the last line').toBe('append_39')
    expect(rows.filter((r) => r['kind'] === 'seed').length, 'a trim drops older rows').toBeLessThan(seeded)
    expect(rows.filter((r) => typeof r['kind'] === 'string' && r['kind'].startsWith('append_')), 'every new row survives the trim').toHaveLength(40)
    expect(rows.filter((r) => r['trimmed'] === true), 'a second trim replaces the marker instead of stacking it').toHaveLength(1)
  })
})

describe('readLockHolderSummary and lockHoldersLine', () => {
  it('is null for an absent log and for a log with no failure in the window', () => {
    expect(readLockHolderSummary(tmpRoot, 7)).toBeNull()

    const now = 100 * DAY_MS
    fs.writeFileSync(logFile(), row(now - 8 * DAY_MS, 'read_replacement', ['maintenance']))
    expect(readLockHolderSummary(tmpRoot, 7, now), 'the only failure is older than the window').toBeNull()
  })

  it('leaves an aged unreadable marker alone: the statusline and hint read through here and never sweep', () => {
    fs.mkdirSync(markDir(), { recursive: true })
    fs.writeFileSync(path.join(markDir(), '4444.json'), '{not json')

    readLockHolderSummary(tmpRoot, 7, Date.now() + WRITE_MARK_MAX_AGE_MS + 1000)
    expect(markNames(), 'the reader must neither list nor unlink: the aged marker survives').toEqual(['4444.json'])
  })

  it('counts each failure once per holder it names, and an empty holder list as unmarked', () => {
    const now = 100 * DAY_MS
    fs.writeFileSync(logFile(), row(now - 1, 'a', ['maintenance']) + row(now - 2, 'b', ['maintenance', 'worker']) + row(now - 3, 'c', []) + row(now - 4, 'd', ['worker', 'worker']))

    const summary = readLockHolderSummary(tmpRoot, 7, now)

    expect(summary?.failures).toBe(4)
    expect(summary?.by_holder).toEqual({ maintenance: 2, worker: 2, [UNMARKED_HOLDER]: 1 })
    expect(summary?.count_is_lower_bound).toBe(false)
    expect(summary?.unreadable_reason).toBeNull()
  })

  it('includes a row exactly at the window start and excludes one millisecond older; a zero window reads everything', () => {
    const now = 100 * DAY_MS
    fs.writeFileSync(logFile(), row(now - 7 * DAY_MS, 'edge', ['maintenance']) + row(now - 7 * DAY_MS - 1, 'old', ['worker']) + row(now, 'new', ['maintenance']))

    expect(readLockHolderSummary(tmpRoot, 7, now)?.by_holder).toEqual({ maintenance: 2 })
    expect(readLockHolderSummary(tmpRoot, 0, now)?.failures, 'a zero window is the whole log').toBe(3)
  })

  it('skips torn and foreign lines instead of failing the report', () => {
    const now = 100 * DAY_MS
    fs.writeFileSync(
      logFile(),
      ['not json', '[]', 'null', JSON.stringify({ ts: 'x', holders: [] }), JSON.stringify({ ts: now, holders: 'maintenance' }), row(now, 'ok', ['maintenance']).trim(), '{"ts":'].join('\n') + '\n',
    )

    const summary = readLockHolderSummary(tmpRoot, 7, now)

    expect(summary?.failures).toBe(1)
    expect(summary?.by_holder).toEqual({ maintenance: 1 })
  })

  it('reports a count as a floor only when a trim happened inside the window', () => {
    const now = 100 * DAY_MS
    const failure = row(now - 1, 'a', ['maintenance'])
    const trim = (ts: number): string => `${JSON.stringify({ ts, trimmed: true })}\n`

    fs.writeFileSync(logFile(), trim(now - 2 * DAY_MS) + failure)
    expect(readLockHolderSummary(tmpRoot, 7, now)?.count_is_lower_bound, 'a trim inside the window may have dropped rows in it').toBe(true)

    fs.writeFileSync(logFile(), trim(now - 8 * DAY_MS) + failure)
    expect(readLockHolderSummary(tmpRoot, 7, now)?.count_is_lower_bound, 'a trim before the window opened dropped only older rows').toBe(false)
    expect(readLockHolderSummary(tmpRoot, 0, now)?.count_is_lower_bound, 'with no window every trim counts').toBe(true)
  })

  it('reports a log that exists but cannot be read as unknown, never as absent', () => {
    fs.mkdirSync(logFile())

    const summary = readLockHolderSummary(tmpRoot, 7)

    expect(summary?.failures).toBeNull()
    expect(summary?.unreadable_reason).toContain(`${LOCK_HOLDER_LOG_NAME} exists but could not be read`)
    expect(lockHoldersLine(summary!, 7)).toMatch(/^Stats write lock holders unknown: lock-holders\.log exists but could not be read/)
  })

  it('renders holders most frequent first, in the plain form the stats surfaces print', () => {
    const line = lockHoldersLine({ failures: 3, by_holder: { [UNMARKED_HOLDER]: 1, maintenance: 2 }, count_is_lower_bound: false, unreadable_reason: null }, 7)
    expect(line).toBe('Stats write lock holders (last 7 days, 3 failed writes): maintenance 2, unmarked (hook or other) 1')

    expect(lockHoldersLine({ failures: 1, by_holder: { worker: 1 }, count_is_lower_bound: true, unreadable_reason: null }, 1)).toBe(
      'Stats write lock holders (last 1 day, at least 1 failed write): worker 1',
    )
    expect(lockHoldersLine({ failures: 2, by_holder: { reclaim: 1, maintenance: 1 }, count_is_lower_bound: false, unreadable_reason: null }, 0)).toBe(
      'Stats write lock holders (all logged, 2 failed writes): maintenance 1, reclaim 1',
    )
  })
})

describe('isLockContention', () => {
  it.each(['SQLITE_BUSY', 'SQLITE_BUSY_SNAPSHOT', 'SQLITE_LOCKED', 'SQLITE_LOCKED_SHAREDCACHE'])('counts %s as lock contention', (code) => {
    expect(isLockContention(Object.assign(new Error('x'), { code }))).toBe(true)
  })

  it.each([
    ['another sqlite failure', Object.assign(new Error('x'), { code: 'SQLITE_CONSTRAINT' })],
    ['a code that only contains the word', Object.assign(new Error('x'), { code: 'NOT_SQLITE_BUSY' })],
    ['a numeric code', Object.assign(new Error('x'), { code: 5 })],
    ['an error with no code', new Error('database is locked')],
    ['a string', 'SQLITE_BUSY'],
    ['null', null],
    ['undefined', undefined],
  ])('does not count %s', (_name, err) => {
    expect(isLockContention(err)).toBe(false)
  })
})

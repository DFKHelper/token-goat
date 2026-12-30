import { spawn } from 'node:child_process'
import type * as cp from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// vi.spyOn cannot patch node:child_process either (same non-configurable-namespace-export issue as node:fs below), so verifying the timeoutMs -> spawnSync `timeout` pass-through needs the same hoisted-mock pattern: every call passes straight through to the real spawnSync, and the mock only exists so its call args are inspectable via vi.mocked(...). spawn is wrapped the same way so a test can assert withFileLock never starts a process.
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof cp>()
  return {
    ...actual,
    spawn: vi.fn((...args: Parameters<typeof actual.spawn>) => actual.spawn(...args)),
    spawnSync: vi.fn((...args: Parameters<typeof actual.spawnSync>) => actual.spawnSync(...args)),
  }
})

// vi.spyOn cannot patch node:fs (its namespace exports are non-configurable: "Cannot redefine property"), so simulating a writeSync failure needs a module mock with a hoisted flag -- same pattern as tests/index_prune.test.ts. Every other fs call passes straight through to the real module untouched; only writeSync is ever intercepted, and only for the one call after the flag is set.
const mockState = vi.hoisted(() => ({ failNextWrite: false, writeMode: '' as '' | 'half' | 'zero', writeCalls: 0, fakeOwnerOf: '', chownThrows: false, unlinkFailures: 0, events: [] as string[], failNextMkdir: '', lockCreateEperm: '', lockCreateEpermPersist: false, lockStatEperm: '', lockStolenAfterRead: '' }))
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>()
  const guardedWriteSync = ((...args: Parameters<typeof fs.writeSync>) => {
    mockState.writeCalls += 1
    if (mockState.writeMode === 'zero') return 0
    if (mockState.writeMode === 'half') {
      mockState.writeMode = ''
      const [fd, buf, off = 0, len = 0] = args as unknown as [number, Buffer, number?, number?]
      return actual.writeSync(fd, buf, off, Math.ceil(len / 2))
    }
    if (mockState.failNextWrite) {
      mockState.failNextWrite = false
      throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })
    }
    return actual.writeSync(...args)
  }) as typeof fs.writeSync
  // The destination reports another owner; chown and rename are recorded in order, and chown is never really run.
  const guardedLstatSync = ((file: Parameters<typeof fs.lstatSync>[0], ...rest: unknown[]) => {
    const st = (actual.lstatSync as (...a: unknown[]) => fs.Stats | undefined)(file, ...rest)
    if (st === undefined || mockState.fakeOwnerOf === '' || String(file) !== mockState.fakeOwnerOf) return st
    return Object.create(st, { uid: { value: st.uid + 1 }, gid: { value: st.gid + 2 } }) as fs.Stats
  }) as typeof fs.lstatSync
  const guardedChownSync = ((file: string, uid: number, gid: number) => {
    mockState.events.push(`chown:${path.basename(String(file)).includes('.tmp') ? 'tmp' : file}:${uid}:${gid}`)
    if (mockState.chownThrows) {
      throw Object.assign(new Error('EPERM: operation not permitted, chown'), { code: 'EPERM' })
    }
  }) as typeof fs.chownSync
  const guardedRenameSync = ((...args: Parameters<typeof fs.renameSync>) => {
    mockState.events.push('rename')
    return actual.renameSync(...args)
  }) as typeof fs.renameSync
  // The temp unlink is refused this many times (a scanner holding the file), then really runs.
  const guardedUnlinkSync = ((file: Parameters<typeof fs.unlinkSync>[0]) => {
    if (mockState.unlinkFailures > 0 && String(file).endsWith('.tmp')) {
      mockState.unlinkFailures -= 1
      throw Object.assign(new Error('EBUSY: resource busy, unlink'), { code: 'EBUSY' })
    }
    return actual.unlinkSync(file)
  }) as typeof fs.unlinkSync
  const guardedMkdirSync = ((...args: Parameters<typeof fs.mkdirSync>) => {
    if (mockState.failNextMkdir) {
      const code = mockState.failNextMkdir
      mockState.failNextMkdir = ''
      throw Object.assign(new Error(`${code}: simulated mkdir failure`), { code })
    }
    return actual.mkdirSync(...args)
  }) as typeof fs.mkdirSync
  // A lock create or stat that fails once with EPERM, the way Windows answers either call on a lock file another holder is still deleting.
  const eperm = (call: string): Error => Object.assign(new Error(`EPERM: operation not permitted, ${call}`), { code: 'EPERM' })
  const guardedWriteFileSync = ((file: Parameters<typeof fs.writeFileSync>[0], ...rest: unknown[]) => {
    if (mockState.lockCreateEperm !== '' && String(file) === mockState.lockCreateEperm) {
      if (!mockState.lockCreateEpermPersist) mockState.lockCreateEperm = ''
      throw eperm('open')
    }
    return (actual.writeFileSync as (...a: unknown[]) => void)(file, ...rest)
  }) as typeof fs.writeFileSync
  const guardedStatSync = ((file: Parameters<typeof fs.statSync>[0], ...rest: unknown[]) => {
    if (mockState.lockStatEperm !== '' && String(file) === mockState.lockStatEperm) {
      mockState.lockStatEperm = ''
      throw eperm('stat')
    }
    return (actual.statSync as (...a: unknown[]) => unknown)(file, ...rest)
  }) as typeof fs.statSync
  // Another waiter that judged the same abandoned lock stale, stealing it and taking its own lock just after this process read the old holder's token.
  const guardedReadFileSync = ((file: Parameters<typeof fs.readFileSync>[0], ...rest: unknown[]) => {
    const content = (actual.readFileSync as (...a: unknown[]) => unknown)(file, ...rest)
    if (mockState.lockStolenAfterRead !== '' && String(file) === mockState.lockStolenAfterRead) {
      mockState.lockStolenAfterRead = ''
      actual.unlinkSync(String(file))
      actual.writeFileSync(String(file), `${process.ppid}:competitor`, { flag: 'wx' })
    }
    return content
  }) as typeof fs.readFileSync
  return { ...actual, default: actual, writeSync: guardedWriteSync, lstatSync: guardedLstatSync, chownSync: guardedChownSync, renameSync: guardedRenameSync, unlinkSync: guardedUnlinkSync, mkdirSync: guardedMkdirSync, writeFileSync: guardedWriteFileSync, statSync: guardedStatSync, readFileSync: guardedReadFileSync }
})

import type * as fs from 'node:fs'
import * as childProcess from 'node:child_process'

import { GIT_DEFAULT_TIMEOUT_MS, GIT_UNBOUNDED, atomicWriteBytes, atomicWriteText, ensureDirSync, escapeRegExp, gitInvocation, hookCommandFor, isCodeFenceDelimiter, isWithinQuietHours, normalizePathForwardSlash, quoteShellPath, removeFileInScope, requireNonNegativeStrictInt, requirePositiveStrictInt, requireStrictInt, runGit, sanitizeIdForFilename, sleepSync, noWindowCreationFlags, safeSlice, stripLower, takeFailedRemovals, windowsCmdQuoteArg, withFileLock } from '../src/util.js'
import { stripDelimitedBlock, stripOwnHooksFromMap, stripStaleGroupHooks, upsertDelimitedBlock } from '../src/util_config.js'
import { backupFile } from '../src/backup_files.js'
import { commandHookFields, type HookEntryLike, isOwnHookEntry } from '../src/util_config.js'
import { levenshteinDistance } from '../src/util_suggest.js'
import { ROOT } from './helpers/bundle.js'
import { tsxProcessArgs } from './helpers/tsx_process.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const LOCK_HOLDER = path.join(HERE, 'fixtures', 'lock_holder.ts')

describe('sleepSync', () => {
  it('blocks for approximately the requested duration', () => {
    const start = Date.now()
    sleepSync(120)
    const elapsed = Date.now() - start
    // Allow generous slack for scheduler jitter, but it must actually sleep.
    expect(elapsed).toBeGreaterThanOrEqual(90)
  })

  it('returns immediately for non-positive durations', () => {
    // Assert the underlying behavior (never blocks via Atomics.wait) instead of a wall-clock bound: a machine-speed reading can't distinguish "returned fast" from "returned instantly without blocking at all", which is what this guards.
    const waitSpy = vi.spyOn(Atomics, 'wait')
    sleepSync(0)
    sleepSync(-50)
    expect(waitSpy).not.toHaveBeenCalled()
    waitSpy.mockRestore()
  })
})

describe('atomic writes', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'tg-util-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('atomicWriteText creates the file with the given content', () => {
    const target = path.join(dir, 'note.txt')
    atomicWriteText(target, 'hello goat')
    expect(existsSync(target)).toBe(true)
    expect(readFileSync(target, 'utf-8')).toBe('hello goat')
  })

  it('atomicWriteText leaves no temp files behind', () => {
    const target = path.join(dir, 'note.txt')
    atomicWriteText(target, 'data')
    // Directory should contain only the final file, no *.tmp siblings.
    const entries = readdirSync(dir)
    expect(entries).toEqual(['note.txt'])
  })

  it('leaves no orphaned .tmp files after a successful write', () => {
    // Regression guard: the cleanup condition in atomicWriteCore was `wrote && !renamed`, which would skip cleanup when writeSync threw before `wrote = true` (the temp file is created before the write attempt so it always needs cleanup on any non-rename path). On a successful write, this verifies no extra .tmp files accumulate alongside the dest.
    const target = path.join(dir, 'multi.txt')
    atomicWriteText(target, 'first')
    atomicWriteText(target, 'second')
    atomicWriteText(target, 'third')
    const entries = readdirSync(dir)
    const temps = entries.filter((e) => e.endsWith('.tmp'))
    expect(temps).toHaveLength(0)
    expect(readFileSync(target, 'utf-8')).toBe('third')
  })

  it('leaves no orphaned .tmp file and leaves an existing destination untouched when writeSync throws (regression: atomicWriteCore only cleaned up the temp file on a rename failure, not a write failure -- a write-time error like ENOSPC used to leak the temp file forever)', () => {
    const target = path.join(dir, 'fails.txt')
    atomicWriteText(target, 'original')

    mockState.failNextWrite = true
    try {
      expect(() => atomicWriteText(target, 'new content')).toThrow('ENOSPC')
    } finally {
      mockState.failNextWrite = false
    }

    // The failed write never reached rename, so the pre-existing destination survives untouched.
    expect(readFileSync(target, 'utf-8')).toBe('original')

    // No orphaned .tmp file should remain in the directory.
    const entries2 = readdirSync(dir)
    const temps2 = entries2.filter((e) => e.endsWith('.tmp'))
    expect(temps2).toHaveLength(0)
  })

  it('a writeSync that returns half still ends with the full content in the destination', () => {
    const target = path.join(dir, 'half.txt')
    atomicWriteText(target, 'original')
    mockState.writeMode = 'half'
    try {
      atomicWriteText(target, 'the full new content')
    } finally {
      mockState.writeMode = ''
    }
    expect(readFileSync(target, 'utf-8')).toBe('the full new content')
    expect(readdirSync(dir)).toEqual(['half.txt'])
  })

  it('a writeSync that returns zero throws, keeps the old bytes and leaves no temp file', () => {
    const target = path.join(dir, 'zero.txt')
    atomicWriteText(target, 'original')
    mockState.writeMode = 'zero'
    try {
      expect(() => atomicWriteText(target, 'new content')).toThrow(/short write/)
    } finally {
      mockState.writeMode = ''
    }
    expect(readFileSync(target, 'utf-8')).toBe('original')
    expect(readdirSync(dir)).toEqual(['zero.txt'])
  })

  it('the plain path makes exactly one writeSync call per write, text or bytes', () => {
    mockState.writeCalls = 0
    atomicWriteText(path.join(dir, 'plain.txt'), 'abc')
    expect(mockState.writeCalls).toBe(1)
    atomicWriteBytes(path.join(dir, 'plain.bin'), Buffer.from([1, 2, 3]))
    expect(mockState.writeCalls).toBe(2)
  })

  describe('temp cleanup after a failed write', () => {
    afterEach(() => {
      mockState.unlinkFailures = 0
      mockState.failNextWrite = false
    })

    it('tries the unlink again, so one refusal leaves no temp and the original error is thrown', () => {
      const target = path.join(dir, 'retry.txt')
      writeFileSync(target, 'old')
      mockState.failNextWrite = true
      mockState.unlinkFailures = 1
      expect(() => atomicWriteText(target, 'new')).toThrow('ENOSPC')
      expect(readdirSync(dir)).toEqual(['retry.txt'])
    })

    it('throws the original error, not the unlink error, when both unlink tries are refused', () => {
      const target = path.join(dir, 'stuck.txt')
      writeFileSync(target, 'old')
      mockState.failNextWrite = true
      mockState.unlinkFailures = 2
      expect(() => atomicWriteText(target, 'new')).toThrow('ENOSPC')
      expect(readFileSync(target, 'utf-8')).toBe('old')
    })
  })

  describe('owner of the destination', () => {
    beforeEach(() => {
      mockState.events = []
    })

    afterEach(() => {
      mockState.fakeOwnerOf = ''
      mockState.chownThrows = false
      mockState.events = []
    })

    function withPlatform<T>(platform: string, work: () => T): T {
      const original = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor
      Object.defineProperty(process, 'platform', { value: platform })
      try {
        return work()
      } finally {
        Object.defineProperty(process, 'platform', original)
      }
    }

    it('gives the temp the destination owner with one chown call before the rename', () => {
      const target = path.join(dir, 'owned.txt')
      writeFileSync(target, 'old')
      const st = statSync(target)
      mockState.fakeOwnerOf = target
      withPlatform('linux', () => atomicWriteText(target, 'new'))
      expect(mockState.events).toEqual([`chown:tmp:${st.uid + 1}:${st.gid + 2}`, 'rename'])
      expect(readFileSync(target, 'utf-8')).toBe('new')
    })

    it('makes no chown call when owner and group already match', () => {
      const target = path.join(dir, 'same.txt')
      writeFileSync(target, 'old')
      withPlatform('linux', () => atomicWriteText(target, 'new'))
      expect(mockState.events).toEqual(['rename'])
    })

    it('still completes the write when the chown is refused', () => {
      const target = path.join(dir, 'refused.txt')
      writeFileSync(target, 'old')
      mockState.fakeOwnerOf = target
      mockState.chownThrows = true
      withPlatform('linux', () => atomicWriteText(target, 'new'))
      expect(mockState.events.filter((e) => e.startsWith('chown'))).toHaveLength(1)
      expect(readFileSync(target, 'utf-8')).toBe('new')
      expect(readdirSync(dir)).toEqual(['refused.txt'])
    })

    it('makes no chown call on Windows', () => {
      const target = path.join(dir, 'win.txt')
      writeFileSync(target, 'old')
      mockState.fakeOwnerOf = target
      withPlatform('win32', () => atomicWriteText(target, 'new'))
      expect(mockState.events).toEqual(['rename'])
    })
  })

  it('atomicWriteText does not double newlines (no CRLF expansion)', () => {
    const target = path.join(dir, 'crlf.txt')
    atomicWriteText(target, 'a\r\nb\n')
    const bytes = readFileSync(target)
    expect(bytes.toString('latin1')).toBe('a\r\nb\n')
  })

  it('atomicWriteBytes creates the file with the given bytes', () => {
    const target = path.join(dir, 'blob.bin')
    const payload = Buffer.from([0x00, 0x01, 0x0d, 0x0a, 0xff])
    atomicWriteBytes(target, payload)
    expect(existsSync(target)).toBe(true)
    const read = readFileSync(target)
    expect(Buffer.compare(read, payload)).toBe(0)
  })
})

describe('withFileLock', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'tg-lock-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('runs fn while holding the lock, then releases it so a later acquire succeeds', () => {
    const lockPath = path.join(dir, 'a.lock')
    const calls: number[] = []

    const first = withFileLock(lockPath, () => {
      calls.push(1)
      return 'first'
    })
    expect(first).toBe('first')
    expect(existsSync(lockPath)).toBe(false) // released after fn returns

    const second = withFileLock(lockPath, () => {
      calls.push(2)
      return 'second'
    })
    expect(second).toBe('second')
    expect(calls).toEqual([1, 2])
  })

  it('releases the lock even when fn throws, and propagates the error', () => {
    const lockPath = path.join(dir, 'b.lock')
    expect(() =>
      withFileLock(lockPath, () => {
        throw new Error('boom')
      }),
    ).toThrow('boom')
    expect(existsSync(lockPath)).toBe(false)
  })

  it('gives up within waitMs (never hangs) when a live holder keeps the lock', () => {
    const lockPath = path.join(dir, 'c.lock')
    // Simulate another process holding a freshly-created (non-stale) lock.
    writeFileSync(lockPath, 'live-holder', { flag: 'wx' })

    let called = false
    const start = Date.now()
    const result = withFileLock(
      lockPath,
      () => {
        called = true
        return true
      },
      { waitMs: 200, staleMs: 60_000 },
    )
    const elapsed = Date.now() - start

    expect(result).toBeUndefined()
    expect(called).toBe(false)
    expect(elapsed).toBeGreaterThanOrEqual(150) // it actually waited/retried, not an instant give-up
    expect(elapsed).toBeLessThan(2000) // bounded: a live holder can never wedge the caller forever
  })

  it('tells the caller when it gave up on a held lock, and not when it ran or could not lock at all', () => {
    const held = path.join(dir, 'e.lock')
    writeFileSync(held, 'live-holder', { flag: 'wx' })
    let contended = 0
    expect(withFileLock(held, () => true, { waitMs: 50, staleMs: 60_000, onContended: () => { contended++ } })).toBeUndefined()
    expect(contended).toBe(1)

    const free = path.join(dir, 'f.lock')
    expect(withFileLock(free, () => 'ran', { onContended: () => { contended++ } })).toBe('ran')
    const noDir = path.join(dir, 'missing', 'g.lock')
    expect(withFileLock(noDir, () => 'ran', { onContended: () => { contended++ } })).toBeUndefined()
    expect(contended).toBe(1)
  })

  it('steals a lock file abandoned by a crashed holder instead of waiting out the full timeout (regression: task #15)', () => {
    const lockPath = path.join(dir, 'd.lock')
    // Simulate a holder that crashed without releasing: an old lock file with a stale mtime.
    writeFileSync(lockPath, 'crashed-holder', { flag: 'wx' })
    const old = new Date(Date.now() - 60_000)
    utimesSync(lockPath, old, old)

    const start = Date.now()
    const result = withFileLock(lockPath, () => 'stolen', { waitMs: 2000, staleMs: 50 })
    const elapsed = Date.now() - start

    expect(result).toBe('stolen')
    expect(existsSync(lockPath)).toBe(false) // released after the steal + run
    expect(elapsed).toBeLessThan(1000) // stealing is immediate, not bounded by the full waitMs
  })

  // FORMAT-DERIVED: libuv maps Windows ERROR_ACCESS_DENIED to EPERM, which is what CreateFile and the stat of a file in the delete-pending state return (libuv src/win/error.c, uv_translate_sys_error). CAPTURE: a 12-process withFileLock stress run on Windows 11 logged EPERM from the `wx` create while another holder was releasing; the stat case follows from the same mapping.
  describe('a lock file another holder is still deleting on Windows', () => {
    const onPlatform = <T>(platform: NodeJS.Platform, fn: () => T): T => {
      const original = Object.getOwnPropertyDescriptor(process, 'platform')!
      Object.defineProperty(process, 'platform', { ...original, value: platform })
      try {
        return fn()
      } finally {
        Object.defineProperty(process, 'platform', original)
        mockState.lockCreateEperm = ''
        mockState.lockCreateEpermPersist = false
        mockState.lockStatEperm = ''
      }
    }

    it('retries a create refused with EPERM and takes the lock once the old file is gone', () => {
      const lockPath = path.join(dir, 'eperm-create.lock')
      mockState.lockCreateEperm = lockPath
      const result = onPlatform('win32', () => withFileLock(lockPath, () => 'ran', { waitMs: 2000 }))
      expect(result).toBe('ran')
      expect(existsSync(lockPath)).toBe(false)
    })

    it('gives up on a create Windows keeps refusing with EPERM long before the wait runs out', () => {
      const lockPath = path.join(dir, 'eperm-lasting.lock')
      mockState.lockCreateEperm = lockPath
      mockState.lockCreateEpermPersist = true
      const start = Date.now()
      const result = onPlatform('win32', () => withFileLock(lockPath, () => 'ran', { waitMs: 15_000 }))
      expect(result).toBeUndefined()
      expect(Date.now() - start).toBeLessThan(5000)
    })

    it('still reports no lock at once off Windows, where EPERM on create is a real permission error', () => {
      const lockPath = path.join(dir, 'eperm-posix.lock')
      mockState.lockCreateEperm = lockPath
      const start = Date.now()
      const result = onPlatform('linux', () => withFileLock(lockPath, () => 'ran', { waitMs: 2000 }))
      expect(result).toBeUndefined()
      expect(Date.now() - start).toBeLessThan(1000)
    })

    it('never deletes a held lock whose stat failed with EPERM, so a second holder cannot get in', () => {
      const lockPath = path.join(dir, 'eperm-stat.lock')
      writeFileSync(lockPath, 'live-holder', { flag: 'wx' })
      mockState.lockStatEperm = lockPath
      const result = withFileLock(lockPath, () => 'ran', { waitMs: 200, staleMs: 60_000 })
      expect(result).toBeUndefined()
      expect(readFileSync(lockPath, 'utf8')).toBe('live-holder')
    })
  })

  // HAND-DERIVED: each token below is built in the `<pid>:<hrtime>` shape withFileLock writes, with a pid whose state (running elsewhere, exited, this process) is arranged by the test itself.
  describe('an aged lock is judged by whether the pid in its token is still running', () => {
    const agedLock = (name: string, pid: number, ageMs: number): string => {
      const lockPath = path.join(dir, name)
      writeFileSync(lockPath, `${pid}:123456789`, { flag: 'wx' })
      const old = new Date(Date.now() - ageMs)
      utimesSync(lockPath, old, old)
      return lockPath
    }

    it('keeps a lock whose holder is another process that is still running', () => {
      const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' })
      try {
        expect(holder.pid).toBeGreaterThan(0)
        const lockPath = agedLock('live.lock', holder.pid!, 10_000)
        const result = withFileLock(lockPath, () => 'stolen', { waitMs: 300, staleMs: 50 })
        expect(result).toBeUndefined()
        expect(readFileSync(lockPath, 'utf8')).toBe(`${holder.pid}:123456789`)
      } finally {
        holder.kill()
      }
    })

    it('steals a lock whose holder has exited', () => {
      const gone = childProcess.spawnSync(process.execPath, ['-e', '0'])
      expect(gone.pid).toBeGreaterThan(0)
      const lockPath = agedLock('dead.lock', gone.pid!, 10_000)
      expect(withFileLock(lockPath, () => 'stolen', { waitMs: 2000, staleMs: 50 })).toBe('stolen')
    })

    it('steals a lock carrying this process own pid, since a synchronous holder here has already released', () => {
      const lockPath = agedLock('own.lock', process.pid, 10_000)
      expect(withFileLock(lockPath, () => 'stolen', { waitMs: 2000, staleMs: 50 })).toBe('stolen')
    })

    it('steals a lock dated a day in the future whose holder has exited', () => {
      const gone = childProcess.spawnSync(process.execPath, ['-e', '0'])
      expect(gone.pid).toBeGreaterThan(0)
      const lockPath = agedLock('future-dead.lock', gone.pid!, -86_400_000)
      expect(withFileLock(lockPath, () => 'stolen', { waitMs: 2000, staleMs: 50 })).toBe('stolen')
    })

    it('keeps a lock dated a day in the future whose holder is still running', () => {
      const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' })
      try {
        expect(holder.pid).toBeGreaterThan(0)
        const lockPath = agedLock('future-live.lock', holder.pid!, -86_400_000)
        expect(withFileLock(lockPath, () => 'stolen', { waitMs: 300, staleMs: 50 })).toBeUndefined()
        expect(readFileSync(lockPath, 'utf8')).toBe(`${holder.pid}:123456789`)
      } finally {
        holder.kill()
      }
    })

    it('steals a lock older than the live-holder ceiling even when its pid is running, since a pid can be reused', () => {
      const lockPath = agedLock('reused.lock', process.ppid, 61_000)
      expect(withFileLock(lockPath, () => 'stolen', { waitMs: 2000, staleMs: 50 })).toBe('stolen')
    })

    // HAND-DERIVED: the interleaving is two waiters reading the same dead holder's token, the other one unlinking and recreating first; the mock replays it at the read so it happens on every run instead of one in thousands.
    it('leaves alone the lock a competing waiter took after both judged the old one abandoned', () => {
      const gone = childProcess.spawnSync(process.execPath, ['-e', '0'])
      const lockPath = agedLock('raced.lock', gone.pid!, 10_000)
      mockState.lockStolenAfterRead = lockPath
      try {
        const result = withFileLock(lockPath, () => 'ran', { waitMs: 300, staleMs: 50 })
        expect(mockState.lockStolenAfterRead, 'calibration: the competitor stole the lock mid-check').toBe('')
        expect(result).toBeUndefined()
        expect(readFileSync(lockPath, 'utf8')).toBe(`${process.ppid}:competitor`)
        expect(existsSync(`${lockPath}.steal`)).toBe(false)
      } finally {
        mockState.lockStolenAfterRead = ''
      }
    })

    it('keeps a lock younger than staleMs even when its pid has exited', () => {
      const gone = childProcess.spawnSync(process.execPath, ['-e', '0'])
      const lockPath = path.join(dir, 'fresh.lock')
      writeFileSync(lockPath, `${gone.pid}:1`, { flag: 'wx' })
      expect(withFileLock(lockPath, () => 'stolen', { waitMs: 200, staleMs: 60_000 })).toBeUndefined()
    })
  })

  it('never spawns a process to hold a lock, since a session save on every hook would pay for it', () => {
    const before = [vi.mocked(childProcess.spawn).mock.calls.length, vi.mocked(childProcess.spawnSync).mock.calls.length]
    expect(withFileLock(path.join(dir, 'nospawn.lock'), () => 'ran')).toBe('ran')
    expect([vi.mocked(childProcess.spawn).mock.calls.length, vi.mocked(childProcess.spawnSync).mock.calls.length]).toEqual(before)
  })

  it(
    'never steals the lock while its real holder is still actively running, because its pid is alive (regression)',
    async () => {
      const lockPath = path.join(dir, 'e.lock')

      // A real child process holds the lock and busy-spins *synchronously* for holdMs (well past staleMs) inside fn(). Nothing in that process can refresh the lock file's mtime while its single thread is pinned, so the lock goes stale by age and only the liveness of the pid in its token keeps it from being taken.
      const holdMs = 8000
      const staleMs = 4000
      let signalAcquired: () => void = () => {}
      const holderAcquired = new Promise<void>((resolve) => {
        signalAcquired = resolve
      })
      const holderExit = new Promise<string>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          tsxProcessArgs(LOCK_HOLDER, lockPath, String(holdMs), String(staleMs)),
          {
            cwd: ROOT,
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        )
        let stdout = ''
        let stderr = ''
        child.stdout.on('data', (d: Buffer) => (stdout += d.toString()))
        child.stderr.on('data', (d: Buffer) => {
          stderr += d.toString()
          if (stderr.includes('acquired')) signalAcquired()
        })
        child.on('error', reject)
        child.on('exit', (code) => {
          if (code === 0) resolve(stdout)
          else reject(new Error(`lock_holder exited with code ${code}: ${stderr}`))
        })
      })

      // Wait for the holder to say it has the lock, rather than polling for the lock file within a window chosen in advance. The holder writes that line on stderr as its first act inside fn(). A four-second poll here used to stand in for the signal, and under a loaded parallel full-suite run tsx's own transpile-and-start cost exceeded it, failing this test at its setup for a reason that has nothing to do with the liveness check it exists to cover. There is no window to pick correctly: what is being waited for is another process starting up, and only that process knows when it is ready. Racing the exit promise so a holder that dies before acquiring reports its own error instead of hanging until the test times out.
      await Promise.race([
        holderAcquired,
        holderExit.then(() => {
          throw new Error('lock holder exited before it acquired the lock')
        }),
      ])
      expect(existsSync(lockPath)).toBe(true)
      // Backdate the lock past staleMs, so the only thing standing between the stealer and the lock is the holder's pid; staleMs + 5 s stays far below LOCK_LIVE_HOLDER_MAX_MS (60 s), the age past which a live holder no longer counts.
      const past = Date.now() / 1000 - (staleMs / 1000 + 5)
      utimesSync(lockPath, past, past)

      const start = Date.now()
      const stolen = withFileLock(lockPath, () => 'stealer-ran', { staleMs, waitMs: 4000 })
      const elapsed = Date.now() - start

      // The holder is still busy-spinning here (holdMs=8000, comfortably longer than the wait above plus waitMs), so this caller must give up rather than steal. With the age check alone the lock is stale from the first retry and is taken well before waitMs elapses.
      expect(stolen).toBeUndefined()
      expect(elapsed).toBeGreaterThanOrEqual(3500) // it genuinely waited out waitMs, not an instant steal

      const holderStdout = await holderExit
      expect(JSON.parse(holderStdout)).toEqual({ result: 'holder-done' }) // holder ran fn() to completion, unmolested

      // Once the holder has actually released the lock, a fresh acquire must still succeed normally: the liveness check must not leave the lock wedged either.
      const after = withFileLock(lockPath, () => 'post-release', { staleMs, waitMs: 1000 })
      expect(after).toBe('post-release')
    },
    // Generous because the holder's startup is now waited for rather than assumed: a slow start must delay this test, never fail it.
    45_000,
  )
})

describe('noWindowCreationFlags', () => {
  it('returns 0x08000000 on win32', () => {
    const original = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { value: 'win32' })
    try {
      expect(noWindowCreationFlags()).toBe(0x08000000)
    } finally {
      if (original) Object.defineProperty(process, 'platform', original)
    }
  })

  it('returns 0 on POSIX', () => {
    const original = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { value: 'linux' })
    try {
      expect(noWindowCreationFlags()).toBe(0)
    } finally {
      if (original) Object.defineProperty(process, 'platform', original)
    }
  })
})

describe('runGit', () => {
  it('runs git --version and returns exit code 0', () => {
    const result = runGit(['--version'])
    expect(result.exitCode).toBe(0)
    expect(result.stdout.toLowerCase()).toContain('git version')
  })

  it('returns a non-zero exit code for an invalid subcommand', () => {
    const result = runGit(['definitely-not-a-real-subcommand'])
    expect(result.exitCode).not.toBe(0)
  })

  it('includes core.quotepath=false in git args for non-ASCII filename handling', () => {
    // This test verifies that runGit now includes core.quotepath=false in git args. Without this, git will quote/escape non-ASCII filenames (e.g., "café.ts"), causing changed --symbol to miss those files.
    vi.mocked(childProcess.spawnSync).mockClear()
    runGit(['status'])
    const args = vi.mocked(childProcess.spawnSync).mock.calls[0]?.[1] as string[] | undefined
    const at = args?.indexOf('core.quotepath=false') ?? -1
    expect(at).toBeGreaterThan(0)
    expect(args?.[at - 1]).toBe('-c')
  })

  // hints.git_hint_max_ms wiring: hooks_session.ts's advisory-only git calls (branch-name hint, uncommitted-changes check) pass this through as timeoutMs so a slow git invocation can never stall a hook. Verified here as a spawnSync option pass-through rather than a genuinely slow subprocess, since forcing git itself to run past a timeout portably isn't practical -- the timeout enforcement itself is Node's spawnSync, not code in this repo.
  it('forwards timeoutMs to spawnSync as its `timeout` option', () => {
    vi.mocked(childProcess.spawnSync).mockClear()
    runGit(['--version'], { timeoutMs: 1234 })
    const opts = vi.mocked(childProcess.spawnSync).mock.calls[0]?.[2] as Record<string, unknown> | undefined
    expect(opts?.['timeout']).toBe(1234)
  })

  // Changed with the task that made every git call bounded: this test used to pin the opposite (no `timeout` key at all when timeoutMs was omitted), which is the unbounded call the default exists to end.
  it('passes GIT_DEFAULT_TIMEOUT_MS as the timeout when timeoutMs is not provided', () => {
    vi.mocked(childProcess.spawnSync).mockClear()
    runGit(['--version'])
    const opts = vi.mocked(childProcess.spawnSync).mock.calls[0]?.[2] as Record<string, unknown> | undefined
    expect(opts?.['timeout']).toBe(GIT_DEFAULT_TIMEOUT_MS)
  })

  it('omits the timeout option only for the named GIT_UNBOUNDED opt-out', () => {
    vi.mocked(childProcess.spawnSync).mockClear()
    runGit(['--version'], { timeoutMs: GIT_UNBOUNDED })
    const opts = vi.mocked(childProcess.spawnSync).mock.calls[0]?.[2] as Record<string, unknown> | undefined
    expect(opts).not.toHaveProperty('timeout')
  })

  // Provenance: HAND-DERIVED from the contract that only a positive number is a bound; 0 is what hints.git_hint_max_ms accepts (src/config.ts bounds {min: 0}) and spawnSync reads as no limit.
  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])('treats timeoutMs %s as no bound named and applies the default', (timeoutMs) => {
    vi.mocked(childProcess.spawnSync).mockClear()
    runGit(['--version'], { timeoutMs })
    const opts = vi.mocked(childProcess.spawnSync).mock.calls[0]?.[2] as Record<string, unknown> | undefined
    expect(opts?.['timeout']).toBe(GIT_DEFAULT_TIMEOUT_MS)
  })

  // Provenance: HAND-DERIVED. The expected list is the fixed prefix runGit has always sent, written out from the doc comment above runGit, plus the diff-only flags.
  it('builds the argument list from gitInvocation, with the diff flags only for diff', () => {
    expect(gitInvocation(['status'])).toEqual(['--no-optional-locks', '-c', 'core.fsmonitor=', '-c', 'core.quotepath=false', 'status'])
    expect(gitInvocation(['diff', '--stat'])).toEqual(['--no-optional-locks', '-c', 'core.fsmonitor=', '-c', 'core.quotepath=false', '-c', 'diff.autoRefreshIndex=false', 'diff', '--no-ext-diff', '--no-textconv', '--stat'])
    expect(gitInvocation(['diff', '--name-only'])).toEqual(['--no-optional-locks', '-c', 'core.fsmonitor=', '-c', 'core.quotepath=false', 'diff', '--no-ext-diff', '--no-textconv', '--name-only'])
  })

  it('inserts --no-ext-diff --no-textconv right after a diff subcommand, to block a repo-local .gitattributes diff driver/textconv filter from running', () => {
    // Defense-in-depth: a repo-local .gitattributes textconv filter or a configured diff.external command could otherwise run as a side effect of this codebase's own `git diff` calls (e.g. gitDirtySignals in hooks_compact.ts, runDiff in read_commands.ts) on an untrusted repo.
    vi.mocked(childProcess.spawnSync).mockClear()
    runGit(['diff', '--stat', 'HEAD'])
    const args = vi.mocked(childProcess.spawnSync).mock.calls[0]?.[1] as string[] | undefined
    expect(args).toEqual(expect.arrayContaining(['diff', '--no-ext-diff', '--no-textconv', '--stat', 'HEAD']))
  })

  it('passes --no-optional-locks before the subcommand, so a killed status call cannot orphan .git/index.lock', () => {
    // Every git call here runs against someone else's working repo, and a `status` that refreshes the index writes .git/index.lock. The hint paths spawn under a short timeout, so being killed mid-call is expected rather than exceptional; on 2026-08-05 that left an orphaned lock that blocked every commit in the target repo until a human deleted it.
    vi.mocked(childProcess.spawnSync).mockClear()
    runGit(['status', '--porcelain'])
    const args = vi.mocked(childProcess.spawnSync).mock.calls[0]?.[1] as string[] | undefined
    expect(args?.[0]).toBe('--no-optional-locks')
    // It is a git-level flag, not a status-level one: after the subcommand it is rejected as an unknown option.
    expect(args?.indexOf('--no-optional-locks')).toBeLessThan(args?.indexOf('status') ?? -1)
  })

  it('passes --no-optional-locks for a diff subcommand too', () => {
    vi.mocked(childProcess.spawnSync).mockClear()
    runGit(['diff', '--stat', 'HEAD'])
    const args = vi.mocked(childProcess.spawnSync).mock.calls[0]?.[1] as string[] | undefined
    expect(args?.[0]).toBe('--no-optional-locks')
  })

  it('does not inject diff-only flags for a non-diff subcommand (they are not valid options there)', () => {
    vi.mocked(childProcess.spawnSync).mockClear()
    runGit(['status', '--porcelain'])
    const args = vi.mocked(childProcess.spawnSync).mock.calls[0]?.[1] as string[] | undefined
    expect(args).not.toContain('--no-ext-diff')
    expect(args).not.toContain('--no-textconv')
  })

  it('a real repo-local diff.external config does not run when runGit diffs it, and the normal diff output is still returned', () => {
    // End-to-end proof against a real repo, not just an args-array assertion: a naive `-c diff.external=` (empty-string) approach was tried first and made every diff fail outright ("cannot spawn : No such file or directory") rather than actually disabling the driver -- this test would have caught that regression, unlike the args-only test above.
    const dir = mkdtempSync(path.join(tmpdir(), 'tg-rungit-extdiff-'))
    try {
      runGit(['init'], { cwd: dir })
      runGit(['config', 'user.email', 'test@token-goat.local'], { cwd: dir })
      runGit(['config', 'user.name', 'Token Goat Test'], { cwd: dir })
      runGit(['config', 'commit.gpgsign', 'false'], { cwd: dir })
      const markerFile = path.join(dir, 'external-diff-ran.txt')
      // Node's spawnSync argv handling on Windows can mangle a raw shell one-liner passed as a single git-config string, so drive the marker write through a tiny script file instead of an inline `echo`/redirection command -- portable across cmd.exe and POSIX shells.
      const markerScriptExt = process.platform === 'win32' ? '.cmd' : '.sh'
      const markerScript = path.join(dir, `write-marker${markerScriptExt}`)
      writeFileSync(
        markerScript,
        process.platform === 'win32' ? `@echo ran > "${markerFile}"\n` : `#!/bin/sh\necho ran > "${markerFile}"\n`,
      )
      if (process.platform !== 'win32') runGit(['update-index', '--chmod=+x', markerScript], { cwd: dir })
      runGit(['config', 'diff.external', markerScript], { cwd: dir })
      writeFileSync(path.join(dir, 'a.txt'), 'hello\n')
      runGit(['add', 'a.txt'], { cwd: dir })
      runGit(['commit', '-m', 'init'], { cwd: dir })
      writeFileSync(path.join(dir, 'a.txt'), 'hello\nworld\n')

      const result = runGit(['diff', '--unified=0', 'HEAD'], { cwd: dir })

      expect(result.exitCode).toBe(0)
      expect(result.stdout).toContain('+world')
      expect(existsSync(markerFile)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

})

describe('runGit large output handling', () => {
  let repoDir: string
  let blobSha: string

  // One 1.1 MB blob in a bare object store is enough to push more than 1 MiB of stdout through runGit's spawnSync: no commits, no identity config.
  beforeAll(() => {
    repoDir = mkdtempSync(path.join(tmpdir(), 'tg-biglog-repo-'))
    runGit(['init'], { cwd: repoDir })
    const filePath = path.join(repoDir, 'big.txt')
    writeFileSync(filePath, 'x'.repeat(Math.ceil(1.1 * 1024 * 1024)))
    blobSha = runGit(['hash-object', '-w', filePath], { cwd: repoDir }).stdout.trim()
  })

  afterAll(() => {
    rmSync(repoDir, { recursive: true, force: true })
  })

  it('handles large git output (>1MB) without ENOBUFS truncation', () => {
    // Regression test for: runGit() previously had no maxBuffer option, causing Node's default 1 MiB limit to truncate large git commands (ls-files, log, diff). When output exceeded 1 MiB, spawnSync would set result.error=ENOBUFS, and runGit would return { stdout: '', stderr: <error>, exitCode: -1 }, silently losing output.
    //
    // This drives a synthetic temp repo (built above) instead of this project's own git history: CI's actions/checkout runs with the default fetch-depth (a shallow, effectively single-commit clone), so `git log --all` against the real repo would return only a few hundred bytes there, and this assertion would never actually exercise runGit's maxBuffer handling in CI.
    const result = runGit(['cat-file', '-p', blobSha], { cwd: repoDir })
    expect(result.exitCode).toBe(0)
    expect(result.stdout).not.toBe('')
    expect(result.stdout.length).toBeGreaterThan(1024 * 1024)
    expect(result.stderr).toBe('')
  })
})

describe('ensureDirSync', () => {
  let testDir: string

  beforeEach(() => {
    testDir = mkdtempSync(path.join(tmpdir(), 'tg-ensure-dir-'))
  })

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true })
  })

  it('creates a directory if it does not exist', () => {
    const newDir = path.join(testDir, 'new-dir')
    ensureDirSync(newDir)
    expect(existsSync(newDir)).toBe(true)
  })

  it('swallows a synthetic EEXIST from a racing mkdirSync (recursive:true does not fully close this window)', () => {
    const racyDir = path.join(testDir, 'racy-dir')
    mockState.failNextMkdir = 'EEXIST'
    expect(() => {
      ensureDirSync(racyDir)
    }).not.toThrow()
  })

  it('still propagates a non-EEXIST mkdirSync error (e.g. EACCES)', () => {
    const deniedDir = path.join(testDir, 'denied-dir')
    mockState.failNextMkdir = 'EACCES'
    expect(() => {
      ensureDirSync(deniedDir)
    }).toThrow(/EACCES/)
  })

  it('creates nested directories with recursive behavior', () => {
    const nestedDir = path.join(testDir, 'a', 'b', 'c')
    ensureDirSync(nestedDir)
    expect(existsSync(nestedDir)).toBe(true)
  })
})

describe('backupFile', () => {
  let testDir: string

  beforeEach(() => {
    testDir = mkdtempSync(path.join(tmpdir(), 'tg-backup-'))
  })

  afterEach(() => {
    vi.useRealTimers()
    rmSync(testDir, { recursive: true, force: true })
  })

  it('prunes older backups beyond a fixed cap instead of accumulating one per call forever', () => {
    // Regression: backupFile ran on every install/uninstall of a harness's hook config (install.ts, codex_install.ts, copilot_cli_install.ts, gemini_install.ts, openclaw_install.ts) and wrote a new .bak.<timestamp> sibling with no cleanup, so a config directory a user re-installs into repeatedly accumulated one backup forever.
    const target = path.join(testDir, 'config.json')
    writeFileSync(target, 'v0')

    vi.useFakeTimers()
    const base = new Date('2026-01-01T00:00:00.000Z').getTime()
    for (let i = 0; i < 8; i++) {
      vi.setSystemTime(base + i * 1000)
      backupFile(target)
    }
    vi.useRealTimers()

    const backups = readdirSync(testDir)
      .filter((f) => f.startsWith('config.json.bak.'))
      .sort()
    expect(backups.length).toBe(5)
    // Keeps the newest ones (i=3..7), not the oldest (i=0..2).
    expect(backups[0]).toContain('2026-01-01T00-00-03')
    expect(backups[4]).toContain('2026-01-01T00-00-07')
  })
})

describe('removeFileInScope', () => {
  let testDir: string
  let stderr: string[]

  beforeEach(() => {
    testDir = mkdtempSync(path.join(tmpdir(), 'tg-remove-'))
    stderr = []
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      stderr.push(String(chunk))
      return true
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    takeFailedRemovals()
    rmSync(testDir, { recursive: true, force: true })
  })

  it('names a path it could not delete on stderr and records it for uninstall, instead of returning false silently', () => {
    // HAND-DERIVED: a non-empty directory at the path makes unlink fail with a non-ENOENT error (EISDIR or EPERM) on every platform.
    const stuck = path.join(testDir, 'token-goat.json')
    mkdirSync(stuck)
    writeFileSync(path.join(stuck, 'occupant'), 'x')
    expect(removeFileInScope(stuck)).toBe(false)
    expect(stderr.join('')).toContain(`token-goat: could not remove ${stuck}:`)
    expect(takeFailedRemovals()).toEqual([stuck])
    expect(takeFailedRemovals()).toEqual([])
  })

  it('stays silent and records nothing when the file is already gone', () => {
    expect(removeFileInScope(path.join(testDir, 'absent.json'))).toBe(false)
    expect(stderr.join('')).toBe('')
    expect(takeFailedRemovals()).toEqual([])
  })
})

describe('isWithinQuietHours', () => {
  it('returns false for an empty spec (disabled, the default)', () => {
    expect(isWithinQuietHours('', new Date(2026, 0, 1, 23, 0))).toBe(false)
  })

  it('returns false for a spec that fails to parse', () => {
    expect(isWithinQuietHours('not-a-window', new Date(2026, 0, 1, 23, 0))).toBe(false)
    expect(isWithinQuietHours('25:00-06:00', new Date(2026, 0, 1, 23, 0))).toBe(false)
  })

  it('is true inside a same-day window and false outside it', () => {
    expect(isWithinQuietHours('09:00-17:00', new Date(2026, 0, 1, 12, 0))).toBe(true)
    expect(isWithinQuietHours('09:00-17:00', new Date(2026, 0, 1, 8, 59))).toBe(false)
    expect(isWithinQuietHours('09:00-17:00', new Date(2026, 0, 1, 17, 0))).toBe(false)
  })

  it('handles a window that wraps past midnight', () => {
    expect(isWithinQuietHours('22:00-06:00', new Date(2026, 0, 1, 23, 30))).toBe(true)
    expect(isWithinQuietHours('22:00-06:00', new Date(2026, 0, 1, 3, 0))).toBe(true)
    expect(isWithinQuietHours('22:00-06:00', new Date(2026, 0, 1, 12, 0))).toBe(false)
    expect(isWithinQuietHours('22:00-06:00', new Date(2026, 0, 1, 21, 59))).toBe(false)
    expect(isWithinQuietHours('22:00-06:00', new Date(2026, 0, 1, 6, 0))).toBe(false)
  })

  it('treats an identical start and end as always-false', () => {
    expect(isWithinQuietHours('09:00-09:00', new Date(2026, 0, 1, 9, 0))).toBe(false)
  })
})

// Mutation-testing gap: levenshteinDistance's length-diff fast-path had no direct unit coverage (only indirect e2e coverage via dep_docs.test.ts's "did you mean" assertions, which only exercise near-miss/far-miss cases well inside or outside the cap, never the exact length-diff == cap boundary). Mutating `> cap` to `>= cap` survived the full e2e suite.
describe('levenshteinDistance', () => {
  it('still computes a real distance when the length difference exactly equals the cap (mutation-testing gap: the fast-path guard must be `>`, not `>=`)', () => {
    // 'ab' -> 'abcde': length diff is exactly 3 (== cap), true edit distance is 3 (insert 'cde'). A `>=` fast-path would short-circuit to cap+1 (4) here instead of computing the real, in-range distance, wrongly excluding a legitimate distance-3 match from suggestPackageNames.
    expect(levenshteinDistance('ab', 'abcde', 3)).toBe(3)
  })

  it('short-circuits to cap+1 once the length difference exceeds the cap', () => {
    expect(levenshteinDistance('ab', 'abcdef', 3)).toBe(4)
  })
})

// Mutation-testing gap: escapeRegExp had zero test coverage anywhere in the suite (direct or indirect) before this. It's used to build dynamic regexes from arbitrary strings (a config key in read_commands.ts, an install marker in install.ts), so a dropped character from its escape class is a real correctness bug, not just a style nit -- an unescaped regex metacharacter changes what the resulting pattern actually matches.
describe('escapeRegExp', () => {
  it('escapes every JS regex metacharacter, including $ (mutation-testing gap: dropping it from the character class went unnoticed by the full suite)', () => {
    const special = '.*+?^${}()|[]\\'
    const escaped = escapeRegExp(special)
    // The escaped string, compiled as a regex, must match the original literal string exactly.
    expect(new RegExp(`^${escaped}$`).test(special)).toBe(true)
  })

  it('does not escape ordinary characters', () => {
    expect(escapeRegExp('hello_world-123')).toBe('hello_world-123')
  })

  it('a literal $ in the input is escaped, not treated as an end-of-string anchor', () => {
    // If $ were left unescaped, this pattern would match "abc" followed by end-of-string, not the literal three characters "abc$".
    expect(new RegExp(escapeRegExp('abc$')).test('abc$xyz')).toBe(true)
    expect(new RegExp(escapeRegExp('abc$')).test('abcxyz')).toBe(false)
  })
})

// windowsCmdQuoteArg's output has to survive two sequential parsing passes before it becomes an argv entry again: cmd.exe's own pass (which strips a caret used to escape the character right after it -- the only place `^` appears in this function's output is immediately before a `"`, `%`, or `!`, each emitted outside any quoted span, so a blanket strip is faithful to what cmd.exe actually does here), then the CRT/CommandLineToArgvW argv-splitting pass used by the invoked .cmd/.bat wrapper's underlying executable (node.exe, npm-cli.js, etc.) to re-parse the string cmd hands it (a run of backslashes immediately before a real quote-span boundary decodes to half as many backslashes, plus a literal quote if the run was odd). This two-stage decoder mirrors both passes so the round-trip tests below prove the encoding is actually invertible end to end, not just "looks escaped". The algorithm itself (including the specific interaction bug this function's design comment describes -- caret-escaping a character _inside_ a quoted span leaves the caret as a literal instead of stripping it, and a naive backslash-escaped embedded quote silently closes cmd's own quote tracking early) was verified against a real `cmd.exe /d /s /c` invocation of a `.cmd` wrapper forwarding to node.exe before being written into src/util.ts; this decoder is the offline (non-cmd.exe) re-check of that same behavior for CI, where a real Windows cmd.exe may not be available to shell out to.
function decodeCmdThenCrt(s: string): string {
  const afterCmd = s.replace(/\^(["%!])/g, '$1')
  let out = ''
  let i = 0
  while (i < afterCmd.length) {
    if (afterCmd[i] === '\\') {
      let j = i
      while (afterCmd[j] === '\\') j++
      const nBackslashes = j - i
      if (afterCmd[j] === '"') {
        out += '\\'.repeat(Math.floor(nBackslashes / 2))
        if (nBackslashes % 2 === 1) out += '"'
        i = j + 1
      } else {
        out += '\\'.repeat(nBackslashes)
        i = j
      }
    } else if (afterCmd[i] === '"') {
      i++
    } else {
      out += afterCmd[i]
      i++
    }
  }
  return out
}

describe('windowsCmdQuoteArg', () => {
  it('wraps a plain argument in double quotes', () => {
    expect(windowsCmdQuoteArg('foo')).toBe('"foo"')
  })

  it('encodes an empty string as an empty quoted pair, not an empty (vanishing) output', () => {
    expect(windowsCmdQuoteArg('')).toBe('""')
  })

  it('round-trips an argument containing whitespace', () => {
    const arg = 'hello world'
    expect(decodeCmdThenCrt(windowsCmdQuoteArg(arg))).toBe(arg)
  })

  it('round-trips an embedded double quote without letting it terminate the argument early (regression: the previous quoteIfNeeded lambda never escaped an embedded quote)', () => {
    const arg = 'a"b'
    expect(decodeCmdThenCrt(windowsCmdQuoteArg(arg))).toBe(arg)
    // The embedded quote must break out of the quoted span and be caret-escaped (`\^"`), not left as a bare backslash-escaped quote inside the quotes -- cmd.exe's own quote-state tracking flips on every literal `"` it sees regardless of a preceding backslash, so a naive `\"` would close cmd's quoted span early and expose the rest of the argument to cmd's own tokenizer.
    expect(windowsCmdQuoteArg(arg)).toBe('"a"\\^""b"')
  })

  it('round-trips a trailing backslash immediately before the closing quote (must be doubled or it escapes the closing quote instead of terminating the argument)', () => {
    const arg = 'C:\\some\\path\\'
    expect(decodeCmdThenCrt(windowsCmdQuoteArg(arg))).toBe(arg)
  })

  it('round-trips a backslash immediately preceding an embedded quote', () => {
    const arg = 'a\\"b'
    expect(decodeCmdThenCrt(windowsCmdQuoteArg(arg))).toBe(arg)
  })

  it('round-trips cmd.exe metacharacters that have no special meaning once inside a quoted argument (regression: the previous quoteIfNeeded lambda left these raw whenever the arg had no whitespace, so cmd.exe could reinterpret them)', () => {
    const arg = 'a&b|c<d>e^f(g)h'
    expect(decodeCmdThenCrt(windowsCmdQuoteArg(arg))).toBe(arg)
  })

  it('caret-escapes a literal % outside any quoted span so cmd.exe cannot expand it as an environment variable reference (quoting alone does not suppress %-expansion, unlike every other metacharacter)', () => {
    const arg = '%PATH%'
    expect(windowsCmdQuoteArg(arg)).toBe('^%"PATH"^%')
    expect(decodeCmdThenCrt(windowsCmdQuoteArg(arg))).toBe(arg)
  })

  it('caret-escapes a literal ! so cmd.exe cannot expand it under delayed variable expansion', () => {
    const arg = 'a!b'
    expect(windowsCmdQuoteArg(arg)).toBe('"a"^!"b"')
    expect(decodeCmdThenCrt(windowsCmdQuoteArg(arg))).toBe(arg)
  })

  it('round-trips a kitchen-sink argument combining every special class in one string (embedded quote, cmd metacharacters, %, !, and a backslash)', () => {
    const arg = 'a&b|c<d>e^f(g)h%i!j"k\\l'
    expect(decodeCmdThenCrt(windowsCmdQuoteArg(arg))).toBe(arg)
  })

  it('round-trips a realistic multi-flag argument list unchanged (the common case: no metacharacters at all)', () => {
    const args = ['exec', '--ephemeral', '--output-last-message', 'C:\\Temp\\tg-ask-1234-abcd.txt']
    for (const arg of args) {
      expect(decodeCmdThenCrt(windowsCmdQuoteArg(arg))).toBe(arg)
    }
  })

  // Regression coverage for a defect in the escaping shipped by 31a60efd: doubling the pending backslash run before an emitted `"` only happened on one of the three code paths that emit a quote, so `CommandLineToArgvW` halved an undoubled run on the other two and silently dropped the embedded quote -- `%\"` round-tripped back out as `%\`, `!\"` as `!\`. This table drives every case that was hand-verified against a real cmd.exe /d /s /c invocation (see the win32-only describe block below for the live-process version of the same cases) through the offline decodeCmdThenCrt double-parse, so a regression on any of these classes -- a backslash run before the in-quote-close path, the else-branch close path, or the open-quote path -- is caught cross-platform in CI without needing a real Windows shell. `%!&|^"\ mix` is deliberately excluded here: decodeCmdThenCrt's caret-stripping regex is context-free (it strips any `^"`/`^%`/`^!` regardless of quote state), but real cmd.exe only strips a caret emitted OUTSIDE a quoted span and leaves one emitted INSIDE quotes as a literal character, so a literal caret from the input landing right before this function's own quote-closing `"` makes the offline emulator over-strip in a way the real interpreter does not -- this input is still covered end to end by the live cmd.exe table below, where it passes.
  it.each([
    '%\\"', '!\\"', '%\\\\"', 'a\\"b', 'q"q', '"lead', 'trail"', '%x', 'a&calc', 'with space',
    '%PATH%', 'a|b', 'a^b', 'a\\', '%\\', '\\', 'C:\\Users\\Temp\\f.txt',
    'a b\\\\"c d', '!x!', '%a%b%', '\\a', '%\\a', '"\\a', '\\"\\', 'a\\\\\\"b', '&&calc.exe',
    '%TEMP%\\tg-1234-abcd.txt', 'x y\\', '!\\!',
  ])('round-trips %j', (arg) => {
    expect(decodeCmdThenCrt(windowsCmdQuoteArg(arg))).toBe(arg)
  })

  it('rejects an argument that both starts and ends with a literal quote instead of silently handing cmd.exe a command line it will misexecute (cmd\'s own /s first-token scan toggles quote-state per literal `"`, ignoring the caret this function uses to escape one, so the back-to-back quotes this shape emits reset that naive parity to "unquoted" for the rest of the token and a later metacharacter ends the perceived program name early)', () => {
    expect(() => windowsCmdQuoteArg('"&calc&"')).toThrow(/cannot faithfully encode/)
  })

  it('rejects a lone double-quote character (both starts and ends with the same literal quote)', () => {
    expect(() => windowsCmdQuoteArg('"')).toThrow(/cannot faithfully encode/)
  })

  it('does not reject an argument that only starts or only ends with a literal quote', () => {
    expect(() => windowsCmdQuoteArg('"lead')).not.toThrow()
    expect(() => windowsCmdQuoteArg('trail"')).not.toThrow()
  })
})

// Live cmd.exe round-trip: decodeCmdThenCrt above re-implements cmd.exe's and CommandLineToArgvW's parsing offline so this regression suite runs everywhere, but that reimplementation is itself only as trustworthy as its own correctness -- this block instead spawns a real cmd.exe /d /s /c invocation of a .cmd wrapper forwarding to node.exe (the exact shape of the npm-shim target windowsCmdQuoteArg exists for) and reads back the actual argv Node received, so a divergence between the offline decoder and real cmd.exe behavior cannot hide behind a decoder bug. Skipped off Windows since there is no cmd.exe to invoke.
describe.skipIf(process.platform !== 'win32')('windowsCmdQuoteArg real cmd.exe round-trip', () => {
  let dir: string
  let wrapPath: string

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'tg-cmdquote-'))
    writeFileSync(path.join(dir, 'echoargs.js'), 'for (const a of process.argv.slice(2)) console.log(JSON.stringify(a))\n')
    wrapPath = path.join(dir, 'wrap.cmd')
    writeFileSync(wrapPath, '@echo off\nnode "%~dp0echoargs.js" %*\n')
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it.each([
    '%\\"', '!\\"', '%\\\\"', 'a\\"b', 'q"q', '"lead', 'trail"', '%x', 'plain', 'a&calc',
    'with space', '%PATH%', 'a|b', 'a^b', '', 'a\\', '%\\', '\\', 'C:\\Users\\Temp\\f.txt',
    '%!&|^"\\ mix', 'a b\\\\"c d', '!x!', '%a%b%', '\\a', '%\\a', '"\\a', '\\"\\', 'a\\\\\\"b',
    '&&calc.exe', '%TEMP%\\tg-1234-abcd.txt', 'x y\\', '!\\!',
  ])('round-trips %j through a real cmd.exe /d /s /c invocation', (arg) => {
    const quoted = windowsCmdQuoteArg(arg)
    const result = childProcess.spawnSync('cmd.exe', ['/d', '/s', '/c', `"${wrapPath} ${quoted}"`], {
      encoding: 'utf8', windowsVerbatimArguments: true,
    })
    const got: unknown = JSON.parse((result.stdout ?? '').trim().split(/\r?\n/)[0] ?? '""')
    expect(got).toBe(arg)
  })

  it('rejects "&calc&" rather than handing cmd.exe a command it misparses (documents the residual case windowsCmdQuoteArg cannot encode: cmd would otherwise try to execute a stray quote fragment as the program name)', () => {
    expect(() => windowsCmdQuoteArg('"&calc&"')).toThrow(/cannot faithfully encode/)
  })
})

// Mutation-testing gap: normalizePathForwardSlash had no direct unit test, only indirect coverage through compact.ts's manifest builders -- and every path fixture those tests use is already all-lowercase (alpha.ts, beta.ts, readonly.ts, edited.ts), so none of them could ever catch a regression that unconditionally lowercases the result regardless of the toLowerCase flag. compact.ts's "Edited files"/"Files read" manifest sections rely on the flag defaulting to false (case preserved) so a displayed path like "MyComponent.tsx" isn't silently mangled.
describe('normalizePathForwardSlash', () => {
  it('preserves original casing when toLowerCase is omitted', () => {
    expect(normalizePathForwardSlash('C:/Proj/MyComponent.tsx')).toBe('c:/Proj/MyComponent.tsx')
  })

  it('preserves original casing when toLowerCase is explicitly false', () => {
    expect(normalizePathForwardSlash('C:/Proj/MyComponent.tsx', false)).toBe('c:/Proj/MyComponent.tsx')
  })

  it('lowercases the whole path when toLowerCase is true', () => {
    expect(normalizePathForwardSlash('C:/Proj/MyComponent.tsx', true)).toBe('c:/proj/mycomponent.tsx')
  })
})

// Mutation-testing gap: stripLower had no direct unit test. skill_cache.ts's extractNamedSection/extractChecklistSection rely on the trim() half specifically to make a heading like "##  Double Space" (an extra space after the "## " marker, which stripped.slice(3) alone wouldn't remove) or a caller-supplied heading argument with stray whitespace compare equal to a clean heading string -- removing trim() survived the full skill_cache suite because none of its fixtures happen to exercise that whitespace case.
describe('stripLower', () => {
  it('trims surrounding whitespace as well as lowercasing', () => {
    expect(stripLower('  Heading Text  ')).toBe('heading text')
  })

  it('makes an extra-space markdown heading remainder compare equal to its clean form', () => {
    // "##  Double Space" sliced past "## " (3 chars) leaves " Double Space" (one leading space); stripLower must fold that to the same string as a normally-spaced heading's stripLower.
    expect(stripLower(' Double Space'.slice(0))).toBe(stripLower('Double Space'))
  })
})

// sanitizeIdForFilename had zero test coverage anywhere in the suite, despite being shared by 5 call sites (compact.ts, disk_cache.ts, doc_compact.ts, session_store.ts x2, snapshots.ts) that all turn a session/content id into a safe directory or file name. Note: mutating the `fallback ?? safe` fallback join to `fallback || safe` was investigated and found to be a dead mutation, not a genuine gap -- `safe` is always '' in that branch (only reached when `safe.length === 0`), so for every possible fallback value the two operators produce an identical result; no test was added for that case.
describe('sanitizeIdForFilename', () => {
  it('replaces every character outside [A-Za-z0-9_-] with an underscore', () => {
    expect(sanitizeIdForFilename('abc:123/def.ts')).toBe('abc_123_def_ts')
  })

  it('leaves an already-safe id unchanged', () => {
    expect(sanitizeIdForFilename('abc_123-DEF')).toBe('abc_123-DEF')
  })

  it('caps the result to maxLen characters', () => {
    expect(sanitizeIdForFilename('abcdefghij', 4)).toBe('abcd')
  })

  it('returns the sanitized (possibly empty) result unchanged when no fallback is given', () => {
    expect(sanitizeIdForFilename(':::')).toBe('___')
    expect(sanitizeIdForFilename('', 8)).toBe('')
  })

  it('substitutes fallback when sanitization yields an empty string', () => {
    expect(sanitizeIdForFilename('', 8, 'anon')).toBe('anon')
  })

  it('does not truncate when maxLen is omitted', () => {
    const longId = 'a'.repeat(100)
    expect(sanitizeIdForFilename(longId)).toBe(longId)
  })
})

// stripDelimitedBlock/upsertDelimitedBlock had zero test coverage anywhere in the suite despite being the exact functions install.ts uses to insert/remove token-goat's block in the user's own CLAUDE.md/AGENTS.md file on install/uninstall -- a bug here corrupts real user files.
describe('stripDelimitedBlock / upsertDelimitedBlock', () => {
  let dir: string
  let filePath: string
  const BEGIN = '<!-- BEGIN -->'
  const END = '<!-- END -->'

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'tg-delimited-block-'))
    filePath = path.join(dir, 'CLAUDE.md')
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('stripDelimitedBlock removes the marked span and joins surrounding content with a blank line', () => {
    writeFileSync(filePath, `# Intro\n${BEGIN}\nblock content\n${END}\n# Outro\n`, 'utf8')
    expect(stripDelimitedBlock(filePath, BEGIN, END)).toBe(true)
    expect(readFileSync(filePath, 'utf8')).toBe('# Intro\n\n# Outro\n')
  })

  it('stripDelimitedBlock returns false and does not touch the file when the end marker precedes the begin marker (mutation-testing gap: a corrupted/hand-edited file with markers out of order must not be sliced)', () => {
    const original = `${END}\nstray\n${BEGIN}\n`
    writeFileSync(filePath, original, 'utf8')
    expect(stripDelimitedBlock(filePath, BEGIN, END)).toBe(false)
    expect(readFileSync(filePath, 'utf8')).toBe(original)
  })

  it('stripDelimitedBlock returns false and leaves the file untouched when either marker is missing', () => {
    const original = '# No markers here\n'
    writeFileSync(filePath, original, 'utf8')
    expect(stripDelimitedBlock(filePath, BEGIN, END)).toBe(false)
    expect(readFileSync(filePath, 'utf8')).toBe(original)
  })

  it('stripDelimitedBlock returns false for a missing file and does not create one (mutation-testing gap: false alone doesn\'t rule out a buggy write happening before the return)', () => {
    const missing = path.join(dir, 'nonexistent.md')
    expect(stripDelimitedBlock(missing, BEGIN, END)).toBe(false)
    expect(existsSync(missing)).toBe(false)
  })

  it('upsertDelimitedBlock inserts the block into an empty/missing file', () => {
    expect(upsertDelimitedBlock(filePath, BEGIN, END, `${BEGIN}\nblock\n${END}`)).toBe(true)
    expect(readFileSync(filePath, 'utf8')).toBe(`${BEGIN}\nblock\n${END}\n`)
  })

  it('upsertDelimitedBlock appends after existing content with a blank-line separator', () => {
    writeFileSync(filePath, '# Existing content\n', 'utf8')
    expect(upsertDelimitedBlock(filePath, BEGIN, END, `${BEGIN}\nblock\n${END}`)).toBe(true)
    expect(readFileSync(filePath, 'utf8')).toBe(`# Existing content\n\n${BEGIN}\nblock\n${END}\n`)
  })

  it('upsertDelimitedBlock replaces an existing block in place', () => {
    writeFileSync(filePath, `# Intro\n${BEGIN}\nold\n${END}\n# Outro\n`, 'utf8')
    expect(upsertDelimitedBlock(filePath, BEGIN, END, `${BEGIN}\nnew\n${END}`)).toBe(true)
    expect(readFileSync(filePath, 'utf8')).toBe(`# Intro\n${BEGIN}\nnew\n${END}\n# Outro\n`)
  })

  // HAND-DERIVED: the input bytes are written out literally below and the expected bytes are the same text with every line ending CRLF, computed independently of the helpers. The round trip (install then uninstall must give back the original bytes) is the spec the JSONC bridges already meet.
  it('upsertDelimitedBlock writes the block with CRLF into a CRLF file, and stripDelimitedBlock restores the original bytes', () => {
    const original = '# Project\r\n\r\nRules here.\r\n'
    writeFileSync(filePath, original, 'utf8')
    expect(upsertDelimitedBlock(filePath, BEGIN, END, `${BEGIN}\nblock\n${END}`)).toBe(true)
    expect(readFileSync(filePath, 'utf8')).toBe(`${original}\r\n${BEGIN}\r\nblock\r\n${END}\r\n`)
    expect(stripDelimitedBlock(filePath, BEGIN, END)).toBe(true)
    expect(readFileSync(filePath, 'utf8')).toBe(original)
  })

  it('upsertDelimitedBlock replaces a CRLF block in place with CRLF, and a re-run with the same block is a no-op', () => {
    writeFileSync(filePath, `# Intro\r\n${BEGIN}\r\nold\r\n${END}\r\n# Outro\r\n`, 'utf8')
    expect(upsertDelimitedBlock(filePath, BEGIN, END, `${BEGIN}\nnew\n${END}`)).toBe(true)
    expect(readFileSync(filePath, 'utf8')).toBe(`# Intro\r\n${BEGIN}\r\nnew\r\n${END}\r\n# Outro\r\n`)
    expect(upsertDelimitedBlock(filePath, BEGIN, END, `${BEGIN}\nnew\n${END}`)).toBe(false)
  })

  it('stripDelimitedBlock joins the surrounding content of a CRLF file with CRLF', () => {
    writeFileSync(filePath, `# Intro\r\n\r\n${BEGIN}\r\nx\r\n${END}\r\n\r\n# Outro\r\n`, 'utf8')
    expect(stripDelimitedBlock(filePath, BEGIN, END)).toBe(true)
    expect(readFileSync(filePath, 'utf8')).toBe('# Intro\r\n\r\n# Outro\r\n')
  })

  it('upsertDelimitedBlock keeps an LF file all-LF', () => {
    writeFileSync(filePath, '# Project\n\nRules here.\n', 'utf8')
    upsertDelimitedBlock(filePath, BEGIN, END, `${BEGIN}\nblock\n${END}`)
    expect(readFileSync(filePath, 'utf8')).toBe(`# Project\n\nRules here.\n\n${BEGIN}\nblock\n${END}\n`)
  })

  it('upsertDelimitedBlock returns false without writing when the block is already exactly current (mutation-testing gap: a no-op re-run must not touch the file or its mtime)', () => {
    const content = `# Intro\n${BEGIN}\nsame\n${END}\n# Outro\n`
    writeFileSync(filePath, content, 'utf8')
    // Back-date mtime so a redundant rewrite that happens to preserve the same bytes is still caught: a real write always bumps mtime, a genuine no-op leaves this untouched.
    const pastMtime = new Date(Date.now() - 60_000)
    utimesSync(filePath, pastMtime, pastMtime)
    const mtimeBefore = statSync(filePath).mtimeMs

    expect(upsertDelimitedBlock(filePath, BEGIN, END, `${BEGIN}\nsame\n${END}`)).toBe(false)

    expect(readFileSync(filePath, 'utf8')).toBe(content)
    expect(statSync(filePath).mtimeMs).toBe(mtimeBefore)
  })

  // Real incident: an install --vscode run's *own* base-install scope bug (fixed separately) was compounded by this file having no recovery copy at all -- unlike writeJsonSettings's settings.json, upsertDelimitedBlock rewrote ~/.claude/CLAUDE.md in place with zero backup, so the only reason a hand-edited version survived was luck (an out-of-band verbatim copy), not a mechanism. writeJsonSettings has always called backupFile before its own overwrite -- this is the positive control proving that pattern exists and works, so the *absence* on the delimited-block path was a real asymmetry, not a false read of a consistent codebase.
  it('upsertDelimitedBlock backs up the prior file before an in-place block replacement (regression: it used to write with no backup at all)', () => {
    writeFileSync(filePath, `# Intro\n${BEGIN}\nold\n${END}\n# Outro\n`, 'utf8')
    expect(upsertDelimitedBlock(filePath, BEGIN, END, `${BEGIN}\nnew\n${END}`)).toBe(true)
    const backups = readdirSync(dir).filter((f) => f.startsWith('CLAUDE.md.bak.'))
    expect(backups, 'no CLAUDE.md.bak.<ISO> sibling was written before the in-place rewrite').toHaveLength(1)
    expect(readFileSync(path.join(dir, backups[0]!), 'utf8')).toBe(`# Intro\n${BEGIN}\nold\n${END}\n# Outro\n`)
  })

  it('upsertDelimitedBlock backs up the prior file before an append, and does not back up a missing file', () => {
    writeFileSync(filePath, '# Existing content\n', 'utf8')
    expect(upsertDelimitedBlock(filePath, BEGIN, END, `${BEGIN}\nblock\n${END}`)).toBe(true)
    expect(readdirSync(dir).filter((f) => f.startsWith('CLAUDE.md.bak.'))).toHaveLength(1)

    const fresh = path.join(dir, 'fresh.md')
    expect(upsertDelimitedBlock(fresh, BEGIN, END, `${BEGIN}\nblock\n${END}`)).toBe(true)
    expect(readdirSync(dir).filter((f) => f.startsWith('fresh.md.bak.'))).toHaveLength(0)
  })

  it('stripDelimitedBlock backs up the prior file before removing the block, and removes the backups it (and any prior install) made', () => {
    writeFileSync(filePath, `# Intro\n${BEGIN}\nold\n${END}\n# Outro\n`, 'utf8')
    // Simulate an earlier install-side backup this uninstall should also clean up, mirroring install.ts's uninstallHooks calling removeCreatedBackups(p) after its own uninstall write.
    expect(upsertDelimitedBlock(filePath, BEGIN, END, `${BEGIN}\nold\n${END}`)).toBe(false) // already current, no extra backup
    expect(stripDelimitedBlock(filePath, BEGIN, END)).toBe(true)
    expect(readFileSync(filePath, 'utf8')).toBe('# Intro\n\n# Outro\n')
    // The strip's own backup is removed as part of the uninstall action, not left behind as litter.
    expect(readdirSync(dir).filter((f) => f.startsWith('CLAUDE.md.bak.'))).toHaveLength(0)
  })
})

// isCodeFenceDelimiter had zero direct test coverage anywhere in the suite -- only exercised indirectly via skill_cache.ts's 7 call sites, all of which happen to pre-trim their input before calling it. That masks a genuine gap in the function's own trim() call: removing it survives every test in the suite (including the full skill_cache.test.ts run) because no caller currently passes untrimmed input, even though the function is exported and its doc comment makes no such assumption.
describe('isCodeFenceDelimiter', () => {
  it('recognizes a backtick fence', () => {
    expect(isCodeFenceDelimiter('```')).toBe(true)
    expect(isCodeFenceDelimiter('```ts')).toBe(true)
  })

  it('recognizes a tilde fence', () => {
    expect(isCodeFenceDelimiter('~~~')).toBe(true)
    expect(isCodeFenceDelimiter('~~~python')).toBe(true)
  })

  it('trims leading/trailing whitespace before checking (mutation-testing gap: every current call site pre-trims, so this is otherwise unexercised)', () => {
    expect(isCodeFenceDelimiter('  ```  ')).toBe(true)
    expect(isCodeFenceDelimiter('\t~~~\t')).toBe(true)
  })

  it('returns false for a non-fence line', () => {
    expect(isCodeFenceDelimiter('regular text')).toBe(false)
    expect(isCodeFenceDelimiter('')).toBe(false)
    expect(isCodeFenceDelimiter('`` not a fence')).toBe(false)
  })
})

// requireStrictInt/requireNonNegativeStrictInt/requirePositiveStrictInt had only a dedup guard (tests/guards/require_int_dedup.test.ts) confirming callers import the shared helper instead of reimplementing it -- no test anywhere actually exercised the helpers' own behavior. Note: the `Number.isFinite(n)` guard in requireStrictInt was investigated and found to be dead code, not a genuine gap -- removing it survives the full suite, because every input that passes the `^-?\d+$` regex is a plain decimal digit string, which Number.parseInt always turns into a finite number (even an enormous one loses precision, it doesn't become Infinity/NaN).
describe('requireStrictInt / requireNonNegativeStrictInt / requirePositiveStrictInt', () => {
  it('requireStrictInt accepts a plain integer literal, including negative', () => {
    expect(requireStrictInt('--n', '30')).toBe(30)
    expect(requireStrictInt('--n', '-30')).toBe(-30)
    expect(requireStrictInt('--n', '0')).toBe(0)
  })

  it('requireStrictInt rejects trailing garbage (mutation-testing gap: the whole point of this helper over bare parseInt is rejecting "30x" -> 30)', () => {
    expect(() => requireStrictInt('--n', '30x')).toThrow('--n must be a number, got: "30x"')
  })

  it('requireStrictInt rejects exponential notation (mutation-testing gap: bare parseFloat would accept "1e3" -> 1000)', () => {
    expect(() => requireStrictInt('--n', '1e3')).toThrow('--n must be a number, got: "1e3"')
  })

  it('requireStrictInt rejects a decimal, empty string, and whitespace-padded input', () => {
    expect(() => requireStrictInt('--n', '3.5')).toThrow()
    expect(() => requireStrictInt('--n', '')).toThrow()
    expect(() => requireStrictInt('--n', ' 30 ')).toThrow()
  })

  it('requireNonNegativeStrictInt accepts zero but rejects a negative value (mutation-testing gap: the sign check must be `< 0`, not `<= 0`)', () => {
    expect(requireNonNegativeStrictInt('--n', '0')).toBe(0)
    expect(() => requireNonNegativeStrictInt('--n', '-1')).toThrow('--n must be a non-negative number, got: "-1"')
  })

  it('requirePositiveStrictInt rejects zero as well as a negative value (mutation-testing gap: the sign check must be `<= 0`, not `< 0`)', () => {
    expect(() => requirePositiveStrictInt('--n', '0')).toThrow('--n must be a positive number, got: "0"')
    expect(() => requirePositiveStrictInt('--n', '-1')).toThrow()
    expect(requirePositiveStrictInt('--n', '1')).toBe(1)
  })
})

describe('stripOwnHooksFromMap', () => {
  it('removes a matching hook entry from an array-of-tables event', () => {
    const hooks: Record<string, Array<{ hooks?: Array<{ command: string }> }> | undefined> = {
      PreToolUse: [{ hooks: [{ command: 'token-goat hook pre_tool_use' }, { command: 'other-tool' }] }],
    }
    const removed = stripOwnHooksFromMap(hooks, (c) => c.includes('token-goat'))
    expect(removed).toBe(true)
    expect(hooks['PreToolUse']).toEqual([{ hooks: [{ command: 'other-tool' }] }])
  })

  it('does not throw when an event key holds a single table object instead of an array (malformed TOML shape) -- skips it rather than crashing', () => {
    // TOML's `[hooks.SomeEvent]` (single table) parses to a plain object, not the array-of-tables `[[hooks.SomeEvent]]` shape this function otherwise assumes -- regression for a real "groups is not iterable" crash hit against a live config.toml.
    const hooks: Record<string, unknown> = {
      PreToolUse: [{ hooks: [{ command: 'token-goat hook pre_tool_use' }] }],
      SomeEvent: { hooks: [{ command: 'not-ours' }] },
    }
    expect(() =>
      stripOwnHooksFromMap(hooks as Record<string, Array<{ hooks?: Array<{ command: string }> }> | undefined>, (c) =>
        c.includes('token-goat'),
      ),
    ).not.toThrow()
    expect(hooks['SomeEvent']).toEqual({ hooks: [{ command: 'not-ours' }] })
  })

  it('preserves an empty matcher group (user data token-goat never wrote)', () => {
    const hooks: Record<string, Array<{ hooks?: Array<{ command: string }> }> | undefined> = {
      PreToolUse: [{ hooks: [] }],
    }
    const removed = stripOwnHooksFromMap(hooks, (c) => c.includes('token-goat'))
    expect(removed).toBe(false)
    expect(hooks['PreToolUse']).toEqual([{ hooks: [] }])
  })

  it('deletes an event key whose every group was fully stripped', () => {
    const hooks: Record<string, Array<{ hooks?: Array<{ command: string }> }> | undefined> = {
      PreToolUse: [{ hooks: [{ command: 'token-goat hook pre_tool_use' }] }],
    }
    stripOwnHooksFromMap(hooks, (c) => c.includes('token-goat'))
    expect(hooks['PreToolUse']).toBeUndefined()
  })
})

describe('stripStaleGroupHooks', () => {
  it('strips a stale token-goat entry out of a normal matcher-group array', () => {
    const groups = [
      { matcher: 'Read', hooks: [{ type: 'command', command: 'token-goat hook pre_tool_use --old' }, { type: 'command', command: 'other' }] },
    ]
    const next = stripStaleGroupHooks(groups, (c) => c.includes('token-goat'), { matcher: 'Read' })
    expect(next).toEqual([{ matcher: 'Read', hooks: [{ type: 'command', command: 'other' }] }])
  })

  // HAND-DERIVED: every current caller (installCodex, installGemini, installQwen) already guards with `Array.isArray(hooks[event]) ? [...hooks[event]] : []` before this call, per src/bridges/codex_install.ts, src/bridges/gemini_install.ts and src/bridges/qwen_install.ts. This drives an unguarded scalar straight into the function itself to prove the defensive check inside stripStaleGroupHooks (not just at the four existing call sites) is what stops the corruption class described in project_codex_install_scalar_hooks_field_spread_into_chars.
  it('does not iterate a bare string character by character when a future caller forgets to shape-check its input', () => {
    const scalarGroups = 'ab' as unknown as Array<{ matcher?: string; hooks?: Array<{ command: string }> }>
    const next = stripStaleGroupHooks(scalarGroups, (c) => c.includes('token-goat'))
    expect(next).toEqual([])
  })
})

// FORMAT-DERIVED: Claude Code's `prompt`, `http` and `mcp_tool` handler shapes, from https://code.claude.com/docs/en/hooks.md; none carries a `command`.
const COMMANDLESS: readonly HookEntryLike[] = [
  { type: 'prompt', prompt: 'Evaluate whether this command is safe to run: $ARGUMENTS' },
  { type: 'http', url: 'http://localhost:8080/hooks/pre-tool-use', timeout: 30 },
  { type: 'mcp_tool', server: 'my_server', tool: 'security_scan' },
] as ReadonlyArray<Record<string, unknown>>

describe('commandHookFields / isOwnHookEntry', () => {
  it('returns the command and a string argv, and drops an argv that is not all strings', () => {
    expect(commandHookFields({ command: 'node', args: ['shim.cjs', 'pre_tool_use'] })).toEqual({ command: 'node', args: ['shim.cjs', 'pre_tool_use'] })
    expect(commandHookFields({ command: 'token-goat hook stop' })).toEqual({ command: 'token-goat hook stop', args: undefined })
    expect(commandHookFields({ command: 'node', args: ['shim.cjs', 7] })).toEqual({ command: 'node', args: undefined })
    expect(commandHookFields({ command: 'node', args: 'shim.cjs' })).toEqual({ command: 'node', args: undefined })
  })

  it('returns undefined for an entry that runs no command, a non-string command, null and undefined', () => {
    for (const h of [...COMMANDLESS, { command: 42 }, { command: ['node'] }, null, undefined]) expect(commandHookFields(h)).toBeUndefined()
  })

  it('never calls the predicate for an entry with no command', () => {
    const seen: string[] = []
    const isOurs = (c: string): boolean => {
      seen.push(c)
      return true
    }
    for (const h of [...COMMANDLESS, null]) expect(isOwnHookEntry(h, isOurs)).toBe(false)
    expect(seen).toEqual([])
    expect(isOwnHookEntry({ command: 'token-goat hook stop' }, isOurs)).toBe(true)
  })

  it('stripOwnHooksFromMap and stripStaleGroupHooks keep commandless and null entries and strip only ours', () => {
    const ours = { type: 'command', command: 'token-goat hook pre_tool_use' }
    const hooks: Record<string, Array<{ hooks?: unknown[] }> | undefined> = { PreToolUse: [{ hooks: [ours, ...COMMANDLESS, null] }] }
    expect(stripOwnHooksFromMap(hooks as Record<string, Array<{ hooks?: Array<{ command?: unknown }> }>>, (c) => c.includes('token-goat'))).toBe(true)
    expect(hooks['PreToolUse']).toEqual([{ hooks: [...COMMANDLESS, null] }])

    const groups = [{ matcher: 'Read', hooks: [ours, ...COMMANDLESS] }]
    expect(stripStaleGroupHooks(groups, (c) => c.includes('token-goat'))).toEqual([{ matcher: 'Read', hooks: COMMANDLESS }])
  })

  // HAND-DERIVED: a hand-edited file can hold a null group or non-array `hooks`; uninstall keeps both as found.
  it('stripOwnHooksFromMap and stripStaleGroupHooks skip a null group and a non-array hooks value', () => {
    const ours = { type: 'command', command: 'token-goat hook pre_tool_use' }
    const isOurs = (c: string): boolean => c.includes('token-goat')
    const hooks = { PreToolUse: [null, { hooks: 'nope' }, { hooks: [ours] }] } as unknown as Record<string, Array<{ hooks?: Array<{ command?: unknown }> }>>
    let removed = false
    expect(() => {
      removed = stripOwnHooksFromMap(hooks, isOurs)
    }).not.toThrow()
    expect(removed).toBe(true)
    expect(hooks['PreToolUse']).toEqual([null, { hooks: 'nope' }])

    const groups = [null, { matcher: 'Read', hooks: 'nope' }, { matcher: 'Read', hooks: [ours] }] as unknown as Array<{ matcher?: string; hooks?: Array<{ command?: unknown }> }>
    let next: Array<{ matcher?: string; hooks?: Array<{ command?: unknown }> }> = []
    expect(() => {
      next = stripStaleGroupHooks(groups, isOurs)
    }).not.toThrow()
    expect(next).toEqual([null, { matcher: 'Read', hooks: 'nope' }])
  })
})

describe('safeSlice', () => {
  it('slices normally when the cut point is not inside a surrogate pair', () => {
    expect(safeSlice('hello world', 5)).toBe('hello')
  })

  // Regression: a naive str.slice(0, n) can land exactly between a UTF-16 surrogate pair's high and low code units (astral-plane characters, e.g. emoji, are represented as two code units), producing a lone unpaired surrogate -- an invalid/malformed string. safeSlice must back up one index so the pair stays intact.
  it('backs up one index when the cut point splits a surrogate pair', () => {
    const astral = '\u{1F600}' // 😀 -- a single code point, two UTF-16 code units
    const str = 'ab' + astral + 'cd'
    // str.charCodeAt(3) is the low surrogate of the pair (high surrogate is at index 2).
    expect(str.charCodeAt(3)).toBeGreaterThanOrEqual(0xdc00)
    expect(str.charCodeAt(3)).toBeLessThanOrEqual(0xdfff)

    const sliced = safeSlice(str, 3)
    // Must not end on a lone unpaired surrogate.
    expect(sliced).toBe('ab')
    expect(sliced.charCodeAt(sliced.length - 1)).not.toBeGreaterThanOrEqual(0xd800)
  })

  it('is a no-op when endIndex is 0 or >= the string length', () => {
    expect(safeSlice('hello', 0)).toBe('')
    expect(safeSlice('hello', 100)).toBe('hello')
  })
})

// Regression for the shell-injection lead in enterprise security loop 10: a script or entry path reaching hookCommandFor was wrapped in bare double quotes with no escaping, so an embedded literal double quote (a legal filename character on macOS and Linux, though illegal on Windows) could break out of the quoted argument once an external harness (Claude Code, Grok, Kimi, Gemini CLI, Qwen Code) parsed the generated command line through its own shell. Fixture provenance: HAND-DERIVED -- a synthetic path built to contain the dangerous character class, never captured from a real install and never executed against any real shell.
describe('quoteShellPath / hookCommandFor path escaping', () => {
  function withPlatform(value: string, fn: () => void): void {
    const original = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { value })
    try {
      fn()
    } finally {
      if (original) Object.defineProperty(process, 'platform', original)
    }
  }

  it('escapes an embedded double quote, backslash, dollar sign, and backtick on POSIX', () => {
    withPlatform('linux', () => {
      const hostile = '/home/user/proj"ect/$(marker)/`marker`/shim.js'
      expect(quoteShellPath(hostile)).toBe('"/home/user/proj\\"ect/\\$(marker)/\\`marker\\`/shim.js"')
    })
  })

  it('does not escape on win32, where a double quote cannot appear in a real path', () => {
    withPlatform('win32', () => {
      const value = 'C:\\Users\\name with spaces\\shim.js'
      expect(quoteShellPath(value)).toBe(`"${value}"`)
    })
  })

  it.each([
    ['a dollar sign', 'C:\\Users\\$name\\shim.js'],
    ['a backtick', 'C:\\Users\\name`x\\shim.js'],
    ['a double quote', 'C:\\Users\\name"x\\shim.js'],
  ])('refuses a win32 path with %s, since no double-quoted form survives every hook shell', (_label, value) => {
    withPlatform('win32', () => {
      expect(() => quoteShellPath(value)).toThrow('cannot be quoted')
      expect(() => hookCommandFor(value, 'pre_tool_use')).toThrow('cannot be quoted')
    })
  })

  it('hookCommandFor escapes a literal double quote in scriptPath and entryPath on POSIX instead of letting it break out of the quoted argument', () => {
    withPlatform('linux', () => {
      const originalArgv1 = process.argv[1]
      process.argv[1] = '/home/user/proj"ect/entry.mjs'
      try {
        const scriptPath = '/home/user/proj"ect/shim.js'
        const command = hookCommandFor(scriptPath, 'pre_tool_use')
        // The naive unescaped form must never appear: a raw `"` here would close the quoted argument early and hand the rest of the path to the shell as unquoted tokens.
        expect(command).not.toContain('proj"ect')
        expect(command).toContain('proj\\"ect/shim.js')
        expect(command).toContain('proj\\"ect/entry.mjs')
        expect(command).toBe(
          `${quoteShellPath(process.execPath)} "/home/user/proj\\"ect/shim.js" pre_tool_use "/home/user/proj\\"ect/entry.mjs"`,
        )
      } finally {
        process.argv[1] = originalArgv1
      }
    })
  })
})

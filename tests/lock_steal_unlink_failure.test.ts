/** A steal of an abandoned lock whose unlink fails (Windows answers EPERM or EBUSY while another process holds the file open) made no progress, but `stealAbandoned` reported success, so `withFileLock` retried at once with no pause and no deadline check and spun on it. The unlink result now decides: a removed lock, or one already gone (ENOENT), is progress; a refusal falls to the deadline check and the pause. Counted in tries against an injected clock, never in elapsed time. Provenance: HAND-DERIVED. The errno codes are the ones Node reports for a file another process holds open on Windows (EPERM, EBUSY) and for a missing file (ENOENT); the fake clock advances a fixed step per read, so the number of tries is a function of the code, not of machine speed. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const probe = vi.hoisted(() => ({
  lockPath: '' as string,
  unlinkMode: 'real' as 'real' | 'EPERM' | 'EBUSY' | 'gone',
  unlinkAttempts: 0,
  createAttempts: 0,
  releaseAfter: 300,
}))

vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof fs>()
  const errno = (code: string): NodeJS.ErrnoException => Object.assign(new Error(`${code}: injected`), { code })
  return {
    ...original,
    unlinkSync: (target: fs.PathLike) => {
      if (String(target) !== probe.lockPath || probe.unlinkMode === 'real') return original.unlinkSync(target)
      probe.unlinkAttempts += 1
      if (probe.unlinkMode === 'gone') {
        original.unlinkSync(target)
        throw errno('ENOENT')
      }
      // Let a runaway loop end instead of hanging the run: a correct caller never gets this far.
      if (probe.unlinkAttempts > probe.releaseAfter) return original.unlinkSync(target)
      throw errno(probe.unlinkMode)
    },
    writeFileSync: ((target: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (String(target) === probe.lockPath) probe.createAttempts += 1
      return (original.writeFileSync as (...a: unknown[]) => void)(target, ...rest)
    }) as typeof fs.writeFileSync,
  }
})

import { withFileLock } from '../src/util.js'

const CLOCK_STEP_MS = 25
const MAX_TRIES = 12

describe('withFileLock when the unlink of an abandoned lock fails', () => {
  let dir: string
  let lockPath: string
  let now: number

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-lock-steal-'))
    lockPath = path.join(dir, 'x.lock')
    probe.lockPath = lockPath
    probe.unlinkMode = 'real'
    probe.unlinkAttempts = 0
    probe.createAttempts = 0
    fs.writeFileSync(lockPath, '')
    const old = new Date(Date.now() - 3_600_000)
    fs.utimesSync(lockPath, old, old)
    probe.createAttempts = 0
    now = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => (now += CLOCK_STEP_MS))
  })

  afterEach(() => {
    vi.restoreAllMocks()
    probe.lockPath = ''
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it.each(['EPERM', 'EBUSY'] as const)('gives up at the deadline after a bounded number of tries when the unlink fails with %s', (mode) => {
    probe.unlinkMode = mode
    let contended = 0
    const result = withFileLock(lockPath, () => 'ran', { waitMs: 100, staleMs: 1000, onContended: () => (contended += 1) })
    expect(result).toBeUndefined()
    expect(contended).toBe(1)
    expect(probe.createAttempts).toBeLessThanOrEqual(MAX_TRIES)
    expect(probe.unlinkAttempts).toBeLessThanOrEqual(MAX_TRIES)
  })

  it('counts a lock that was already gone (ENOENT) as free and takes it', () => {
    probe.unlinkMode = 'gone'
    let unlinksWhenHeld = -1
    const result = withFileLock(lockPath, () => (unlinksWhenHeld = probe.unlinkAttempts), { waitMs: 100, staleMs: 1000 })
    expect(result).toBe(1)
    expect(unlinksWhenHeld).toBe(1)
  })

  it('still steals and takes a lock whose unlink works', () => {
    expect(withFileLock(lockPath, () => 'ran', { waitMs: 100, staleMs: 1000 })).toBe('ran')
  })
})

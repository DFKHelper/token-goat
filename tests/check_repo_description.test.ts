/** Checks check-repo-description.mjs figures against README.md and src/ocr_languages.ts; hand-chosen. */

// Not read from the repo, so the test does not depend on the live counts.
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { endTree, findMismatches, main, readmeFilterCount, runGhRepoView } from '../scripts/check-repo-description.mjs'

const README = fileURLToPath(new URL('../README.md', import.meta.url))

// A stand-in gh child that records the signals sent to it; no real process. HAND-DERIVED: fixed pid.
const fakeChild = () => {
  const kills: string[] = []
  return { pid: 4242, kills, kill: (sig: string) => kills.push(sig) }
}

describe('findMismatches', () => {
  it('reports nothing when the description states the README and shipped figures', () => {
    expect(findMismatches({ readmeFilters: 300, descriptionFilters: 300, descriptionOcr: 12, shippedOcr: 12 })).toEqual([])
  })

  it('names both numbers when the description states a wrong filter count', () => {
    expect(findMismatches({ readmeFilters: 300, descriptionFilters: 250, descriptionOcr: 12, shippedOcr: 12 })).toEqual([
      'the description states 250+ filter & interception rules; README.md states 300+',
    ])
  })

  it('reports a description that states no filter count at all', () => {
    expect(findMismatches({ readmeFilters: 300, descriptionOcr: 12, shippedOcr: 12 })).toEqual([
      'the description states no "NNN+ filter & interception rules" figure; README.md states 300+',
    ])
  })
})

// Stand-in gh reader, not a real call. HAND-DERIVED: 1 is never README's count; the match case reads README.
describe('main exit code when gh cannot verify the description', () => {
  const unverified = (reason: string) => async () => ({ ok: false, reason })
  const answered = (stdout: string) => async () => ({ ok: true, stdout })

  it('exits 1 when gh is absent, so an unverified description is never a pass', async () => {
    expect(await main({ viewRepo: unverified('gh is not installed or not on PATH') })).toBe(1)
  })

  it('exits 1 when gh exits non-zero', async () => {
    expect(await main({ viewRepo: unverified('gh repo view exited 1; run gh auth status') })).toBe(1)
  })

  it('exits 1 when gh returns output that is not JSON', async () => {
    expect(await main({ viewRepo: answered('not json') })).toBe(1)
  })
})

describe('main exit code when gh verifies the description', () => {
  it('exits 0 when the description states the README filter figure', async () => {
    const figure = readmeFilterCount(readFileSync(README, 'utf8'))
    const description = `Surgical companion that ships ${figure}+ filter & interception rules`
    expect(await main({ viewRepo: async () => ({ ok: true, stdout: JSON.stringify({ description }) }) })).toBe(0)
  })

  it('exits 1 when the description states a wrong filter figure', async () => {
    const description = 'Surgical companion that ships 1+ filter & interception rules'
    expect(await main({ viewRepo: async () => ({ ok: true, stdout: JSON.stringify({ description }) }) })).toBe(1)
  })
})

// A stand-in gh child whose stdout stays open until the test closes it. HAND-DERIVED: fixed pid, no spawn.
const ghStub = () => Object.assign(new EventEmitter(), { pid: 4242, stdout: Object.assign(new EventEmitter(), { setEncoding: () => undefined }) })

describe('runGhRepoView after gh exits', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('sends no signal once gh has exited, even while its stdout stays open', async () => {
    vi.useFakeTimers()
    const child = ghStub()
    const endTreeImpl = vi.fn(() => null)
    const pending = runGhRepoView({ spawnImpl: () => child, endTreeImpl })
    child.emit('exit', 0, null)
    vi.advanceTimersByTime(30_000)
    expect(endTreeImpl, 'the timeout signalled a pid that gh had already reaped').not.toHaveBeenCalled()
    child.emit('close', 0)
    await pending
  })

  it('settles once gh has exited, even while its stdout stays open', async () => {
    vi.useFakeTimers()
    const child = ghStub()
    let settled: unknown = null
    void runGhRepoView({ spawnImpl: () => child, endTreeImpl: vi.fn(() => null) }).then((result) => {
      settled = result
    })
    child.emit('exit', 0, null)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(settled, 'gh had exited and its stdout never closed, yet the wait did not settle').toEqual({ ok: true, stdout: '' })
  })

  it('settles and releases its listeners when the timeout kills a gh that never exits', async () => {
    vi.useFakeTimers()
    const child = ghStub()
    const intBefore = process.listenerCount('SIGINT')
    const termBefore = process.listenerCount('SIGTERM')
    const endTreeImpl = vi.fn(() => null)
    let settled: unknown = null
    void runGhRepoView({ spawnImpl: () => child, endTreeImpl }).then((result) => {
      settled = result
    })
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000)
    expect(endTreeImpl).toHaveBeenCalledTimes(1)
    expect(settled, 'the timeout killed gh, which never emitted exit, yet the wait did not settle').toMatchObject({ ok: false })
    expect(process.listenerCount('SIGINT'), 'a SIGINT listener outlived the timed-out wait').toBe(intBefore)
    expect(process.listenerCount('SIGTERM'), 'a SIGTERM listener outlived the timed-out wait').toBe(termBefore)
  })

  it('holds SIGINT and SIGTERM listeners only while gh runs', async () => {
    const intBefore = process.listenerCount('SIGINT')
    const termBefore = process.listenerCount('SIGTERM')
    const child = ghStub()
    const pending = runGhRepoView({ spawnImpl: () => child, endTreeImpl: vi.fn(() => null) })
    expect(process.listenerCount('SIGINT')).toBe(intBefore + 1)
    expect(process.listenerCount('SIGTERM')).toBe(termBefore + 1)
    child.emit('close', 0)
    await pending
    expect(process.listenerCount('SIGINT'), 'a SIGINT listener outlived the child').toBe(intBefore)
    expect(process.listenerCount('SIGTERM'), 'a SIGTERM listener outlived the child').toBe(termBefore)
  })
})

describe('endTree on Windows', () => {
  it('bounds taskkill with a timeout and SIGKILL, and reports nothing when it succeeds', () => {
    const child = fakeChild()
    const run = vi.fn(() => ({ status: 0, error: undefined }))
    expect(endTree(child, { platform: 'win32', run, env: { SystemRoot: 'C:\\Windows' } })).toBeNull()
    expect(run).toHaveBeenCalledTimes(1)
    const [cmd, args, opts] = run.mock.calls[0] as unknown as [string, string[], { timeout?: number; killSignal?: string }]
    expect(cmd, 'taskkill was resolved by bare name, so a planted taskkill in the working directory can run').toBe('C:\\Windows\\System32\\taskkill.exe')
    expect(args).toEqual(['/T', '/F', '/PID', '4242'])
    expect(opts.timeout, 'taskkill is unbounded, so a hung kill blocks the check forever').toBeGreaterThan(0)
    expect(opts.killSignal).toBe('SIGKILL')
    expect(child.kills, 'a successful taskkill must not also kill the child').toEqual([])
  })

  it('falls back to C:\\Windows for taskkill when SystemRoot is unset', () => {
    const run = vi.fn(() => ({ status: 0, error: undefined }))
    endTree(fakeChild(), { platform: 'win32', run, env: {} })
    const [cmd] = run.mock.calls[0] as unknown as [string]
    expect(cmd).toBe('C:\\Windows\\System32\\taskkill.exe')
  })

  it('kills the gh child and names the cause when taskkill exits non-zero', () => {
    const child = fakeChild()
    const run = vi.fn(() => ({ status: 128, error: undefined }))
    expect(endTree(child, { platform: 'win32', run })).toBe('taskkill exited 128')
    expect(child.kills, 'a failed taskkill left gh running with no fallback').toEqual(['SIGKILL'])
  })

  it('kills the gh child and names the cause when taskkill times out', () => {
    const child = fakeChild()
    const run = vi.fn(() => ({ status: null, error: Object.assign(new Error('spawnSync taskkill ETIMEDOUT'), { code: 'ETIMEDOUT' }) }))
    expect(endTree(child, { platform: 'win32', run })).toBe('taskkill could not end it (ETIMEDOUT)')
    expect(child.kills).toEqual(['SIGKILL'])
  })
})

describe('runGhRepoView on Windows', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('reports gh missing without spawning when no PATH entry holds gh.exe', async () => {
    vi.useFakeTimers()
    const empty = mkdtempSync(path.join(tmpdir(), 'tg-gh-empty-'))
    const spawnImpl = vi.fn(() => ghStub())
    try {
      const pending = runGhRepoView({ spawnImpl, endTreeImpl: vi.fn(() => null), platform: 'win32', env: { PATH: empty } })
      expect(spawnImpl, 'gh was spawned by bare name although no gh.exe is on PATH').not.toHaveBeenCalled()
      expect(await pending).toEqual({ ok: false, reason: 'gh is not installed or not on PATH' })
    } finally {
      rmSync(empty, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform !== 'win32')('spawns gh by the absolute path of the gh.exe found on PATH', () => {
    vi.useFakeTimers()
    const bin = mkdtempSync(path.join(tmpdir(), 'tg-gh-bin-'))
    writeFileSync(path.join(bin, 'gh.exe'), '')
    const spawnImpl = vi.fn<(command: string, args: readonly string[], options: object) => unknown>(() => ghStub())
    try {
      void runGhRepoView({ spawnImpl, endTreeImpl: vi.fn(() => null), platform: 'win32', env: { PATH: bin } })
      expect(spawnImpl.mock.calls[0]?.[0], 'gh was spawned by bare name').toBe(path.join(bin, 'gh.exe'))
    } finally {
      rmSync(bin, { recursive: true, force: true })
    }
  })
})

describe('endTree on POSIX', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('signals the whole process group with SIGKILL, and treats an already-gone group as ended', () => {
    // The stub is installed before the call, so no real signal is ever sent.
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('gone'), { code: 'ESRCH' })
    })
    const child = fakeChild()
    expect(endTree(child, { platform: 'linux' })).toBeNull()
    expect(kill).toHaveBeenCalledWith(-4242, 'SIGKILL')
  })
})

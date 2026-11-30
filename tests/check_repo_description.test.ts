/** scripts/check-repo-description.mjs compares the GitHub description's figures with README.md and src/ocr_languages.ts. The figures below are chosen by hand, not read from the repo, so the test does not depend on the live counts. */
import { afterEach, describe, expect, it, vi } from 'vitest'

import { endTree, findMismatches } from '../scripts/check-repo-description.mjs'

// A stand-in gh child: records the signals it was sent, never a real process. HAND-DERIVED: the pid is a fixed number, not a live one.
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

describe('endTree on Windows', () => {
  it('bounds taskkill with a timeout and SIGKILL, and reports nothing when it succeeds', () => {
    const child = fakeChild()
    const run = vi.fn(() => ({ status: 0, error: undefined }))
    expect(endTree(child, { platform: 'win32', run })).toBeNull()
    expect(run).toHaveBeenCalledTimes(1)
    const [cmd, args, opts] = run.mock.calls[0] as unknown as [string, string[], { timeout?: number; killSignal?: string }]
    expect(cmd).toBe('taskkill')
    expect(args).toEqual(['/T', '/F', '/PID', '4242'])
    expect(opts.timeout, 'taskkill is unbounded, so a hung kill blocks the check forever').toBeGreaterThan(0)
    expect(opts.killSignal).toBe('SIGKILL')
    expect(child.kills, 'a successful taskkill must not also kill the child').toEqual([])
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

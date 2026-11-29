// The Windows tree end is ended only once the root is observed gone, whatever taskkill answered: a root still seen running is a failure that names its pid, and a root seen gone is a success even when taskkill reported status 128 ("not found"). taskkill is a stand-in in the spawnSync seam, so nothing is signalled; the liveness probe is injected through TreeEndSeam, and the one row that reaches the default probe stubs process.kill and Atomics.wait, so no clock is read. The platform is set to win32 so the Windows branch runs on every host. Provenance: FORMAT-DERIVED for status 128 "process not found", from Microsoft's taskkill documentation (learn.microsoft.com, windows-commands/taskkill); HAND-DERIVED for the rule (done only once observed gone).
import type * as ChildProcessModule from 'node:child_process'
import type { KillResult, TreeEndSeam } from '../src/process_tree.js'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const forced = vi.hoisted(() => ({
  status: 0 as number | null,
  error: undefined as Error | undefined,
  calls: [] as string[][],
}))

vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof ChildProcessModule>()
  const scripted = ((file: string, args: string[]) => {
    if (!file.toLowerCase().endsWith('taskkill.exe')) return { status: null, signal: null, output: [], pid: 0, stdout: '', stderr: '', error: new Error(`no helper ${file} in this test`) }
    forced.calls.push(args)
    return { status: forced.status, signal: null, output: [], pid: 0, stdout: '', stderr: '', ...(forced.error === undefined ? {} : { error: forced.error }) }
  }) as unknown as typeof real.spawnSync
  return { ...real, spawnSync: scripted }
})

const { killProcessTree } = await import('../src/process_tree.js')
const { terminateProcessTree } = await import('../src/resident_process.js')

const TREE = 4100
const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor

beforeEach(() => {
  Object.defineProperty(process, 'platform', { ...realPlatform, value: 'win32' })
})

afterEach(() => {
  vi.restoreAllMocks()
  forced.status = 0
  forced.error = undefined
  forced.calls.length = 0
  Object.defineProperty(process, 'platform', realPlatform)
})

/** The one tree end these rows make: TREE is a made-up pid and taskkill is a spawnSync stand-in, so no process is signalled. */
function endTree(seam: TreeEndSeam): KillResult {
  return killProcessTree(TREE, seam)
}

/** The one resident forced end these rows make, on the same made-up TREE pid as endTree. */
function endResident(): boolean {
  return terminateProcessTree(TREE, true)
}

/** A liveness probe that reports the root running (`alive`) or gone, recording each pid it is asked about. */
function probe(alive: boolean): { seam: TreeEndSeam; asked: number[] } {
  const asked: number[] = []
  return { asked, seam: { isGone: (pid) => { asked.push(pid); return !alive }, pause: () => {} } }
}

describe('the Windows tree end is done only once the root is observed gone', () => {
  it('taskkill status 0 with the root still seen running is a failure naming the pid', () => {
    forced.status = 0
    const { seam, asked } = probe(true)
    const result = endTree(seam)
    expect(result.ok, 'a root still running after taskkill was reported ended').toBe(false)
    expect(result.note, 'the surviving root is not named').toContain(`pid ${TREE} still running`)
    expect(asked, 'the root was never probed after taskkill').toContain(TREE)
  })

  it('taskkill status 0 with the root seen gone is success', () => {
    forced.status = 0
    expect(endTree(probe(false).seam)).toEqual({ ok: true })
  })

  it('taskkill status 128 (not found) with the root seen gone is success', () => {
    forced.status = 128
    expect(endTree(probe(false).seam), 'a vanished root was read as a failed tree end').toEqual({ ok: true })
    expect(forced.calls).toEqual([['/T', '/F', '/PID', String(TREE)]])
  })

  it('taskkill status 128 with the root still seen running is a failure naming the status and the pid', () => {
    forced.status = 128
    const result = endTree(probe(true).seam)
    expect(result.ok).toBe(false)
    expect(result.note).toContain('status 128')
    expect(result.note).toContain(`pid ${TREE} still running`)
  })

  it('a nonzero status other than 128 with the root seen gone is success', () => {
    forced.status = 1
    expect(endTree(probe(false).seam)).toEqual({ ok: true })
  })

  it('a helper that could not run, with the root still running, is a failure carrying the error', () => {
    forced.status = null
    forced.error = new Error('spawnSync taskkill.exe ENOENT')
    const result = endTree(probe(true).seam)
    expect(result.ok).toBe(false)
    expect(result.note).toContain('ENOENT')
  })
})

describe('terminateProcessTree on Windows reads the same liveness as the tree end', () => {
  it('a forced end whose pid is gone answers true', () => {
    forced.status = 0
    vi.spyOn(process, 'kill').mockImplementation(((pid: number, signal?: string | number) => {
      if (signal === 0) throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' })
      return true
    }) as typeof process.kill)
    expect(endResident()).toBe(true)
  })

  it('a forced end whose pid is still running answers false and names the pid', () => {
    forced.status = 0
    vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out')
    vi.spyOn(process, 'kill').mockImplementation(() => true)
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    expect(endResident(), 'a root still running after taskkill was reported ended').toBe(false)
    expect(stderr.mock.calls.map((call) => String(call[0])).join('')).toContain(`pid ${TREE} still running`)
  })

  it('a taskkill that exits 0 is recorded as taskkillOk in the outcome', () => {
    forced.status = 0
    vi.spyOn(process, 'kill').mockImplementation(((pid: number, signal?: string | number) => {
      if (signal === 0) throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' })
      return true
    }) as typeof process.kill)
    const outcome: { taskkillOk?: boolean } = {}
    expect(terminateProcessTree(TREE, true, outcome)).toBe(true)
    expect(outcome.taskkillOk, 'a taskkill that exited 0 was not recorded as ok').toBe(true)
  })
})

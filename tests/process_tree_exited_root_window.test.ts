import type * as ChildProcessModule from 'node:child_process'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ExitedRootDeps } from '../src/process_tree.js'

const stub = vi.hoisted(() => ({ listing: '', failRead: false, ended: [] as number[], afterEnd: undefined as (() => void) | undefined }))

vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof ChildProcessModule>()
  const answering = ((file: string, ...rest: unknown[]) => {
    if (file.toLowerCase().endsWith('taskkill.exe')) {
      stub.ended.push(Number((rest[0] as string[])[3]))
      stub.afterEnd?.()
      return { status: 0, signal: null, output: [], pid: 0, stdout: '', stderr: '' }
    }
    return { status: stub.failRead ? 1 : 0, signal: null, output: [], pid: 0, stdout: stub.listing, stderr: '' }
  }) as unknown as typeof real.spawnSync
  return { ...real, spawnSync: answering }
})

const { killChildrenOfExitedRoot, killChildrenOfExitedRootOutcomes } = await import('../src/process_tree.js')

const ROOT = 500
const SPAWNED = 1_000_000
const EXITED = 1_010_000

afterEach(() => {
  stub.listing = ''
  stub.failRead = false
  stub.ended = []
  stub.afterEnd = undefined
})

// The Windows branch ends children through taskkill, so the rows run only where that is the real call.
describe.skipIf(process.platform !== 'win32')(
  'killChildrenOfExitedRoot only ends children created in its own window',
  () => {
  it('a child created just before the spawn is left alone', () => {
    stub.listing = `601 ${ROOT} ${SPAWNED - 1}\n602 ${ROOT} ${SPAWNED - 1500}\n`
    killChildrenOfExitedRoot(ROOT, SPAWNED, EXITED)
    expect(stub.ended, 'a child older than the spawn was ended').toEqual([])
  })

  it('a row whose creation time is not a number is left alone', () => {
    stub.listing = `603 ${ROOT} NaN\n604 ${ROOT} abc\n605 ${ROOT} Infinity\n`
    killChildrenOfExitedRoot(ROOT, SPAWNED, EXITED)
    expect(stub.ended, 'a row with no usable creation time was ended').toEqual([])
  })

  it('a child created inside the window is still ended', () => {
    stub.listing = `606 ${ROOT} ${SPAWNED}\n607 ${ROOT} ${SPAWNED + 500}\n608 ${ROOT} ${EXITED}\n`
    killChildrenOfExitedRoot(ROOT, SPAWNED, EXITED)
    expect(stub.ended, 'a child inside the window was not ended').toEqual([606, 607, 608])
  })

  it('a child created after the shell exited, or of another parent, is left alone', () => {
    stub.listing = `609 ${ROOT} ${EXITED + 1}\n610 ${ROOT + 1} ${SPAWNED + 5}\n`
    killChildrenOfExitedRoot(ROOT, SPAWNED, EXITED)
    expect(stub.ended, 'a child outside the window or of another parent was ended').toEqual([])
  })

  it('a later child whose pid was reused during an earlier end is left alone', () => {
    stub.listing = `611 ${ROOT} ${SPAWNED}\n612 ${ROOT} ${SPAWNED + 500}\n`
    // Ending 611 waits; by the time 612 is its turn, its pid belongs to a process created at another time.
    stub.afterEnd = () => {
      stub.listing = `611 ${ROOT} ${SPAWNED}\n612 ${ROOT} ${SPAWNED + 5000}\n`
    }
    killChildrenOfExitedRoot(ROOT, SPAWNED, EXITED)
    expect(stub.ended, 'a reused pid was ended without a fresh creation-time check').toEqual([611])
  })

  it('a later child whose re-read fails is left alone and the end is reported as not ok', () => {
    stub.listing = `613 ${ROOT} ${SPAWNED}\n614 ${ROOT} ${SPAWNED + 500}\n`
    // Ending 613 waits; the listing cannot be read again before 614's turn.
    stub.afterEnd = () => {
      stub.failRead = true
    }
    const result = killChildrenOfExitedRoot(ROOT, SPAWNED, EXITED)
    expect(stub.ended, 'a child whose re-read failed was ended').toEqual([613])
    expect(result.ok, 'a later child was left unchecked but the end reported ok').toBe(false)
  })
})

describe('the exited-shell cleanup shares one overall deadline', () => {
  it('children past the shared deadline are not signalled and their verdict is notTried', () => {
    let clock = 0
    const killed: number[] = []
    const deps: ExitedRootDeps = {
      rows: () => [[601, ROOT, SPAWNED], [602, ROOT, SPAWNED], [603, ROOT, SPAWNED], [604, ROOT, SPAWNED]],
      // Each re-read costs 10 ms of the fake clock, so the 25 ms budget covers three children and not the fourth.
      recheck: () => {
        clock += 10
        return 'same'
      },
      kill: (pid) => {
        killed.push(pid)
        return { ok: true }
      },
      now: () => clock,
      budgetMs: 25,
    }
    const { result, outcomes } = killChildrenOfExitedRootOutcomes(ROOT, SPAWNED, EXITED, deps)
    expect(killed, 'the children past the shared deadline were signalled').toEqual([601, 602, 603])
    expect(outcomes.get(604), 'the child past the deadline was not reported notTried').toBe('notTried')
    expect(result.ok, 'a cleanup that ran out of its deadline was reported ok').toBe(false)
    expect(result.note, 'the deadline is not named').toContain('deadline')
  })
})

import type * as ChildProcessModule from 'node:child_process'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { LEADER_TREE_END, stillRunning, type TreeEndSeam } from '../src/process_gone.js'
import { installPosixPs, type PosixPsSeam } from './helpers/posix_ps_seam.js'

// Provenance: HAND-DERIVED from ps(1) columns pid, pgid, stat and the Z zombie state; no process spawned.
const LEADER = 4242

// Scripted ps: a run advances the fake clock by its latency, or by its timeout when that is shorter.
const scripts = vi.hoisted(() => ({
  clock: 0,
  latencyMs: 0,
  ownRow: '',
  groupRows: '',
  psTarget: '',
}))

vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof ChildProcessModule>()
  const scripted = (file: string, args: readonly string[], opts?: { timeout?: number }) => {
    if (file !== scripts.psTarget) throw new Error(`unexpected helper ${file}`)
    const budget = opts?.timeout ?? Number.POSITIVE_INFINITY
    if (scripts.latencyMs > budget) {
      scripts.clock += budget
      return { status: null, stdout: '', stderr: '', pid: 0, output: [], signal: 'SIGKILL', error: Object.assign(new Error('spawnSync ps ETIMEDOUT'), { code: 'ETIMEDOUT' }) }
    }
    scripts.clock += scripts.latencyMs
    const group = args.some((arg) => arg.includes('pgid='))
    return { status: 0, stdout: group ? scripts.groupRows : scripts.ownRow, stderr: '', pid: 0, output: [], signal: null }
  }
  return { ...real, spawnSync: scripted }
})

describe('a group leader is judged by one ps run that the full budget covers', () => {
  let seam: PosixPsSeam | undefined

  beforeEach(() => {
    seam = installPosixPs()
    scripts.psTarget = seam.target
  })

  afterEach(() => {
    seam?.restore()
    seam = undefined
    vi.restoreAllMocks()
  })

  /** The production leader seam, on a fake clock that the scripted ps advances. */
  const onFakeClock = (): TreeEndSeam => ({ ...LEADER_TREE_END, now: () => scripts.clock, pause: (ms) => { scripts.clock += ms } })

  it('a zombie leader whose group listing costs 300 ms of the 500 ms budget reads ended', () => {
    vi.spyOn(process, 'kill').mockImplementation((() => true) as typeof process.kill)
    scripts.clock = 0
    scripts.latencyMs = 300
    scripts.ownRow = `${LEADER} Z\n`
    scripts.groupRows = `${LEADER} ${LEADER} Z\n`
    expect(stillRunning([LEADER], onFakeClock()), 'the leader is a zombie and its group holds nothing live: the tree is ended').toEqual([])
  })

  it('a live member still listed in the leader group keeps the leader running', () => {
    vi.spyOn(process, 'kill').mockImplementation((() => true) as typeof process.kill)
    scripts.clock = 0
    scripts.latencyMs = 10
    scripts.ownRow = `${LEADER} Z\n`
    scripts.groupRows = `${LEADER} ${LEADER} Z\n${LEADER + 1} ${LEADER} S\n`
    expect(stillRunning([LEADER], onFakeClock()), 'a non-zombie member of the group is still running').toEqual([LEADER])
  })
})

describe('stillRunning probes once more after its final pause', () => {
  /** A seam whose clock only the injected pause advances; a pid is gone when `isGone` says so at that moment. */
  const fakeClock = (isGone: () => boolean): TreeEndSeam => ({ isGone, now: () => scripts.clock, pause: (ms) => { scripts.clock += ms } })

  it('a pid that exits during the final pause is not reported running from the probe before it', () => {
    scripts.clock = 0
    // Gone from 490 ms on, inside the last 25 ms pause (475 to 500): the probe at 475 still reads it running.
    expect(stillRunning([LEADER], fakeClock(() => scripts.clock >= 490)), 'a pid gone during the last pause was reported running').toEqual([])
  })

  it('a pid still running after the final pause stays reported running', () => {
    scripts.clock = 0
    expect(stillRunning([LEADER], fakeClock(() => false)), 'a pid still running after the pauses was reported gone').toEqual([LEADER])
  })
})

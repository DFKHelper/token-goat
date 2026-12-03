// A POSIX SIGKILL is reported done only once the leader is judged gone: the group listing judges the leader (LEADER_TREE_END), and a leader or group still running past the bounded checks is reported false and named on stderr. Provenance: HAND-DERIVED from the rule (a group is busy while one member is not a zombie, and a gone leader with an empty group needs no pause), with the seam injected through endedAfterKill and a stepping clock, so no real ps, pid or wall clock decides any row.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { type KillSpy, spyProcessKill } from './helpers/kill_spy.js'

beforeEach(() => {
  vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out')
})

const { endedAfterKill, terminateProcessTree } = await import('../src/resident_process.js')

const TARGET = 987654
const STEP_MS = 100

let spy: KillSpy | undefined

afterEach(() => {
  spy?.restore()
  spy = undefined
  vi.restoreAllMocks()
})

/** A clock that moves STEP_MS on every read, so the bounded loop in stillRunning always reaches its deadline. */
function steppingClock(): () => number {
  let t = 0
  return () => {
    t += STEP_MS
    return t
  }
}

describe.skipIf(process.platform === 'win32')('a POSIX SIGKILL is reported done only once the leader is judged gone', () => {
  it('answers true without a pause when the leader is gone and its group is empty', () => {
    const pause = vi.fn()
    expect(endedAfterKill(TARGET, { isGone: () => true, groupBusy: () => false, pause, now: steppingClock() })).toBe(true)
    expect(pause, 'a gone leader with an empty group is never waited on').not.toHaveBeenCalled()
  })

  it('answers false and names the pid when the leader is still seen alive past the bounded checks', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    expect(endedAfterKill(TARGET, { isGone: () => false, groupBusy: () => false, pause: () => undefined, now: steppingClock() }), 'a leader never seen gone is not reported ended').toBe(false)
    expect(stderr.mock.calls.map((call) => String(call[0])).join(''), 'the survivor is named on stderr').toContain(`pid ${TARGET} still running after SIGKILL`)
  })

  it('answers false and names the pid while the leader group still has a live member past the bounded checks', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    expect(endedAfterKill(TARGET, { isGone: () => true, groupBusy: () => true, pause: () => undefined, now: steppingClock() }), 'a busy group keeps the leader counted as running').toBe(false)
    expect(stderr.mock.calls.map((call) => String(call[0])).join(''), 'the survivor is named on stderr').toContain(`pid ${TARGET} still running after SIGKILL`)
  })

  it('sends the SIGKILL to the group before judging, and answers true once the group is empty, with no ps run', () => {
    spy = spyProcessKill({ probesBeforeGone: 0 })
    expect(terminateProcessTree(TARGET, true), 'an empty group after the kill is reported ended').toBe(true)
    expect(spy.calls[0], 'the group is killed first').toMatchObject({ pid: -TARGET, signal: 'SIGKILL' })
  })

  it('a SIGTERM is accepted without probing the pid, so it does not wait', () => {
    spy = spyProcessKill({ probesBeforeGone: Infinity })
    expect(terminateProcessTree(TARGET, false), 'a graceful stop is reported as accepted').toBe(true)
    expect(spy.calls.filter((call) => call.signal === 0), 'no probe follows a SIGTERM').toEqual([])
  })
})

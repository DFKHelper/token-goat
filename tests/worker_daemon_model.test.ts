/** Exhaustive exploration of tests/model/worker_daemon_model.ts, a HAND-DERIVED model of the worker daemon's start, lease, idle-exit and upgrade cycle: every interleaving of 3 hooks and 2 worker lifecycles to depth 24. The mirror of the code explores clean; each of the 2.9.30 pile-up variants is flagged on the invariant it breaks, with the shortest trace pinned inline, so an empty or cut-short trace fails. Nothing here touches the clock, the disk or a process. */
import { describe, expect, it } from 'vitest'

import { explore, type ExploreModel } from './model/explore.js'
import {
  GOOD_RULES,
  HOOK_WAITS_RULES,
  PILEUP_2930_CHECK_THEN_ACT_RULES,
  PILEUP_2930_NO_EXIT_RULES,
  RULE_IDS,
  initialState,
  invariantsFor,
  stateKey,
  successors,
  type ModelState,
  type RuleSet,
} from './model/worker_daemon_model.js'

const DEPTH = 24

function modelOf(rules: RuleSet): ExploreModel<ModelState> {
  return { initial: initialState(), key: stateKey, successors: (s) => successors(s, rules), invariants: invariantsFor(rules) }
}

describe('worker daemon model', () => {
  it('the rules that mirror the code explore clean, every state reached, none cut off by the depth bound', () => {
    const result = explore(modelOf(GOOD_RULES), DEPTH)

    expect(result.violation, 'the mirror of the code must break no invariant').toBeNull()
    expect(result.exhaustive, 'the search must run out of states before the depth bound').toBe(true)
    expect(result.depth, 'deepest level expanded').toBeLessThan(DEPTH)
    expect({ states: result.states, depth: result.depth }, 'explored state count and depth').toEqual({ states: 18690, depth: 21 })
  })

  it('every rule fires somewhere in the clean exploration, so a clean result is not an empty one', () => {
    const fired = new Set<string>()
    const recording: ExploreModel<ModelState> = {
      ...modelOf(GOOD_RULES),
      successors: (s) => {
        const steps = successors(s, GOOD_RULES)
        for (const step of steps) for (const m of step.label.matchAll(/\[([a-z.-]+)\]/g)) fired.add(m[1]!)
        return steps
      },
    }
    explore(recording, DEPTH)

    expect([...fired].sort(), 'rule ids named by a step label').toEqual([...RULE_IDS].sort())
  })

  it('2.9.30 variant (a), no idle exit and no retirement of a displaced worker, breaks I2', () => {
    const result = explore(modelOf(PILEUP_2930_NO_EXIT_RULES), DEPTH)

    expect(result.violation?.invariant, 'the pile-up must be flagged on I2').toBe('I2')
    expect(result.violation?.trace).toMatchInlineSnapshot(`
      [
        "1. hook0 check [hook.check-live]: no worker with a fresh heartbeat, start one",
        "2. hook0 spawn [hook.spawn]: start worker0",
        "3. hook0 claim [hook.claim-create]: the exclusive create makes the pid file for worker0",
        "4. worker0 idle period elapses with an empty queue [env.idle-elapse]",
        "5. worker0 cycle: first sight of its own pid, polls and writes its first heartbeat [worker.heartbeat]",
        "6. worker0 cycle: polls",
      ]
    `)
  })

  it('2.9.30 variant (b), a check-then-act start with no exclusive create, breaks I1', () => {
    const result = explore(modelOf(PILEUP_2930_CHECK_THEN_ACT_RULES), DEPTH)

    expect(result.violation?.invariant, 'two daemons holding a lease must be flagged on I1').toBe('I1')
    expect(result.violation?.trace).toMatchInlineSnapshot(`
      [
        "1. hook0 check [hook.check-live]: no worker with a fresh heartbeat, start one",
        "2. hook0 spawn [hook.spawn]: start worker0",
        "3. hook0 claim [hook.claim-create]: read the pid file, none yet",
        "4. hook1 check [hook.check-live]: no worker with a fresh heartbeat, start one",
        "5. hook1 spawn [hook.spawn]: start worker1",
        "6. hook1 claim [hook.claim-create]: read the pid file, none yet",
        "7. hook0 claim [hook.claim-create]: write worker0 over the pid file without a check",
        "8. hook1 claim [hook.claim-create]: write worker1 over the pid file without a check",
      ]
    `)
  })

  it('a hook that waits for the reclaim lock breaks I3', () => {
    const result = explore(modelOf(HOOK_WAITS_RULES), DEPTH)

    expect(result.violation?.invariant, 'a hook that waits on another process must be flagged on I3').toBe('I3')
    expect(result.violation?.trace).toMatchInlineSnapshot(`
      [
        "1. hook0 check [hook.check-live]: no worker with a fresh heartbeat, start one",
        "2. hook0 spawn [hook.spawn]: start worker0",
        "3. hook0 claim [hook.claim-create]: the exclusive create makes the pid file for worker0",
        "4. hook1 check [hook.check-live]: no worker with a fresh heartbeat, start one",
        "5. hook1 spawn [hook.spawn]: start worker1",
        "6. hook1 claim [hook.claim-create]: the exclusive create finds the pid file, judge its owner",
        "7. hook1 lock [hook.reclaim-lock]: take the reclaim lock",
        "8. hook2 check [hook.check-live]: no worker with a fresh heartbeat, start one",
        "9. hook2 spawn [hook.spawn]: start worker2",
        "10. hook2 claim [hook.claim-create]: the exclusive create finds the pid file, judge its owner",
      ]
    `)
  })

  // HAND-DERIVED: the displaced note is the model's own record of workers a reclaim replaced; only the retire rule ends them.
  it('a rule set that never retires a displaced worker leaves it running past its successor, flagged on I4', () => {
    const result = explore(modelOf({ ...GOOD_RULES, name: 'no-retire-displaced', retireDisplaced: false }), DEPTH)

    expect(result.violation?.invariant, 'a displaced worker still running once its successor owns the pid file must be flagged on I4').toBe('I4')
  })
})

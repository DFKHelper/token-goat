/** A pure model of the worker daemon's start, lease, idle-exit and upgrade cycle, small enough to explore every interleaving (see explore.ts). No imports: it cannot lean on the code it describes. Every rule is HAND-DERIVED from the symbol its `source` names, read off that symbol's branches and none captured from a run; tests/worker_daemon_model_conformance.test.ts checks each rule against the real function. Simplifications, each chosen to keep the state space finite and none hiding a rule: a heartbeat that went stale never turns fresh again; time is only the three heartbeat states (grace, fresh, stale); a hook that loses a claim kills its spawned child in the same step; a worker that was spawned but has not yet been claimed takes no step. */

/** Hooks that may each run one check-lock -> start-worker -> give-up pass. */
export const HOOKS = 3
/** Worker lifecycles the run may allocate in total. */
export const WORKERS = 2
/** I2: scheduled cycles a worker may take after its idle exit became enabled and still be running. */
export const IDLE_GRACE_CYCLES = 2
/** I3: the most steps one hook takes, the longest path through its rules (stop, recheck, spawn, claim, lock, reclaim, recreate, plus the check). */
export const HOOK_STEP_BOUND = 8

export type WorkerStatus = 'spawned' | 'running' | 'exited' | 'crashed'
/** What backs a running worker's pid: nothing yet inside the startup grace ('grace'), a fresh heartbeat naming it ('fresh'), or neither ('stale'). */
export type Heartbeat = 'grace' | 'fresh' | 'stale'
export type HookPc = 'start' | 'stopping' | 'stopped' | 'judged' | 'spawned' | 'claimWrite' | 'exists' | 'locked' | 'removed' | 'done'

export interface ModelWorker {
  readonly status: WorkerStatus
  readonly hb: Heartbeat
  /** The bundle the daemon was spawned from. */
  readonly stamp: 0 | 1
  /** True once the daemon has seen its own pid in the pid file. */
  readonly owned: boolean
  /** True once the idle period has elapsed with an empty queue. */
  readonly idle: boolean
  /** Cycles taken since the idle period elapsed, saturating at IDLE_GRACE_CYCLES. */
  readonly idleCycles: number
}

export interface ModelHook {
  readonly pc: HookPc
  /** The worker the pid file named when the hook decided to stop it, or -1. */
  readonly seen: number
  /** The worker this hook spawned, or -1. */
  readonly w: number
  readonly steps: number
}

export interface ModelState {
  /** The worker the pid file names, or -1 for no pid file. */
  readonly pid: number
  /** The displaced note: the workers whose slot a claim took over, ascending. */
  readonly note: readonly number[]
  /** The hook holding the reclaim lock, or -1. */
  readonly lock: number
  /** The bundle on disk now. */
  readonly bundle: 0 | 1
  readonly crashes: number
  /** Workers allocated so far. */
  readonly spawned: number
  readonly hooks: readonly ModelHook[]
  readonly workers: readonly ModelWorker[]
}

export const RULE_IDS = [
  'hook.check-live',
  'hook.upgrade-stop',
  'hook.spawn',
  'hook.claim-create',
  'hook.claim-refuse-live',
  'hook.reclaim-lock',
  'hook.reclaim-replace',
  'worker.heartbeat',
  'worker.first-own-retire',
  'worker.slot-lost-exit',
  'worker.idle-exit',
  'worker.exit-releases-pid',
  'env.age',
  'env.idle-elapse',
  'env.crash',
  'env.upgrade',
] as const
export type RuleId = (typeof RULE_IDS)[number]

/** The code each rule is read from. */
export const RULE_SOURCES: Readonly<Record<RuleId, string>> = {
  'hook.check-live': 'src/worker_lifecycle.ts::ensureWorkerAlive',
  'hook.upgrade-stop': 'src/worker_lifecycle.ts::workerBundleMatches',
  'hook.spawn': 'src/worker_lifecycle.ts::startDetachedWorker',
  'hook.claim-create': 'src/worker_lifecycle.ts::createPidFileExclusive',
  'hook.claim-refuse-live': 'src/worker_lifecycle.ts::judgeWorkerLease',
  'hook.reclaim-lock': 'src/worker_lifecycle.ts::claimWorkerPidFile',
  'hook.reclaim-replace': 'src/worker_lifecycle.ts::reclaimStalePidFile',
  'worker.heartbeat': 'src/worker_lifecycle.ts::writeDrainHeartbeat',
  'worker.first-own-retire': 'src/worker_lifecycle.ts::retireDisplacedWorker',
  'worker.slot-lost-exit': 'src/worker.ts::runWorkerLoop',
  'worker.idle-exit': 'src/worker.ts::resolveIdleExitMs',
  'worker.exit-releases-pid': 'src/worker.ts::runDetachedWorkerDaemon',
  'env.age': 'src/worker_lifecycle.ts::hasFreshWorkerHeartbeat',
  'env.idle-elapse': 'src/worker.ts::runWorkerLoop',
  'env.crash': 'src/worker_lifecycle.ts::judgeWorkerLease',
  'env.upgrade': 'src/worker_lifecycle.ts::currentDaemonStamp',
}

export interface RuleSet {
  readonly name: string
  /** Worker lifecycles the run may allocate in total. */
  readonly workers: number
  /** The pid file is created exclusively (`wx`): a create over an existing file fails. False reads the file and then writes it, with a gap between. */
  readonly exclusiveCreate: boolean
  /** A claimer that finds the reclaim lock held loses at once (waitMs 0). False makes it wait, a step enabled only once the lock is free. */
  readonly lockNeverWaits: boolean
  /** A running daemon exits on its own after the idle period. */
  readonly idleExit: boolean
  /** A daemon that has just found its own pid ends the workers the displaced note names. */
  readonly retireDisplaced: boolean
  /** A daemon that owned the slot and finds another pid there exits. */
  readonly slotLostExit: boolean
}

/** Mirrors the code today. */
export const GOOD_RULES: RuleSet = {
  name: 'good',
  workers: WORKERS,
  exclusiveCreate: true,
  lockNeverWaits: true,
  idleExit: true,
  retireDisplaced: true,
  slotLostExit: true,
}

/** The 2.9.30 pile-up, variant (a): daemons never took the idle exit and never retired a displaced worker. */
export const PILEUP_2930_NO_EXIT_RULES: RuleSet = { ...GOOD_RULES, name: 'pileup-2930-a-no-exit', idleExit: false, retireDisplaced: false, slotLostExit: false }

/** The 2.9.30 pile-up, variant (b): the start is check-then-act, with no exclusive create. */
export const PILEUP_2930_CHECK_THEN_ACT_RULES: RuleSet = { ...GOOD_RULES, name: 'pileup-2930-b-check-then-act', exclusiveCreate: false }

/** A hook that waits for the reclaim lock instead of losing at once; one more worker lifecycle, since the waiter is the third hook to spawn (creator, lock holder, waiter). */
export const HOOK_WAITS_RULES: RuleSet = { ...GOOD_RULES, name: 'hook-waits-for-lock', workers: WORKERS + 1, lockNeverWaits: false }

export interface Step {
  readonly label: string
  readonly next: ModelState
}

export function initialState(): ModelState {
  return {
    pid: -1,
    note: [],
    lock: -1,
    bundle: 0,
    crashes: 0,
    spawned: 0,
    hooks: Array.from({ length: HOOKS }, () => ({ pc: 'start' as const, seen: -1, w: -1, steps: 0 })),
    workers: [],
  }
}

/** Names a state up to a permutation of the hooks, which run the same rules: each hook is written with whether it holds the reclaim lock, and the list is sorted, so two states that differ only in which hook is which are one. */
export function stateKey(s: ModelState): string {
  const hooks = s.hooks.map((h, i) => `${h.pc}.${h.seen}.${h.w}.${h.steps}${s.lock === i ? 'L' : ''}`).sort().join(',')
  const workers = s.workers.map((w) => `${w.status}.${w.hb}.${w.stamp}.${w.owned ? 1 : 0}.${w.idle ? 1 : 0}.${w.idleCycles}`).join(',')
  return `${s.pid}|${s.note.join('.')}|${s.bundle}|${s.crashes}|${s.spawned}|${hooks}|${workers}`
}

function alive(s: ModelState, w: number): boolean {
  const st = s.workers[w]?.status
  return st === 'running' || st === 'spawned'
}

type Lease = 'none' | 'dead' | 'heartbeat' | 'grace' | 'unproven'

/** What backs the pid the pid file names: the model of judgeWorkerLease with its grace proof. */
function leaseOf(s: ModelState, pid: number): Lease {
  if (pid < 0) return 'none'
  const w = s.workers[pid]!
  if (w.status !== 'running') return 'dead'
  switch (w.hb) {
    case 'fresh':
      return 'heartbeat'
    case 'grace':
      return 'grace'
    default:
      return 'unproven'
  }
}

function withWorker(s: ModelState, i: number, patch: Partial<ModelWorker>): ModelState {
  return { ...s, workers: s.workers.map((w, j) => (j === i ? { ...w, ...patch } : w)) }
}

function withHook(s: ModelState, i: number, patch: Partial<ModelHook>): ModelState {
  return { ...s, hooks: s.hooks.map((h, j) => (j === i ? { ...h, ...patch, steps: h.steps + 1 } : h)) }
}

/** The worker is gone: its pid file goes with it only when the file names it, as the exit handler does. */
function exitWorker(s: ModelState, i: number, status: 'exited' | 'crashed'): ModelState {
  const gone = withWorker(s, i, { status })
  return status === 'exited' && s.pid === i ? { ...gone, pid: -1 } : gone
}

/** A hook that lost its claim ends the child it spawned, and its pass is over. */
function loseClaim(s: ModelState, h: number): ModelState {
  const w = s.hooks[h]!.w
  const killed = w >= 0 ? withWorker(s, w, { status: 'exited' }) : s
  return withHook(killed, h, { pc: 'done' })
}

function claimed(s: ModelState, h: number): ModelState {
  const w = s.hooks[h]!.w
  const named: ModelState = { ...withWorker(s, w, { status: 'running', hb: 'grace' }), pid: w }
  return withHook(named, h, { pc: 'done' })
}

function hookSteps(s: ModelState, h: number, rules: RuleSet): Step[] {
  const hook = s.hooks[h]!
  const tag = `hook${h}`
  switch (hook.pc) {
    case 'start': {
      const o = s.pid
      if (o >= 0 && alive(s, o) && leaseOf(s, o) === 'heartbeat') {
        if (s.workers[o]!.stamp === s.bundle) return [{ label: `${tag} check [hook.check-live]: worker${o} holds a fresh heartbeat on the current bundle, give up`, next: withHook(s, h, { pc: 'done' }) }]
        return [{ label: `${tag} check [hook.upgrade-stop]: worker${o} runs a bundle that no longer matches, stop it`, next: withHook(s, h, { pc: 'stopping', seen: o }) }]
      }
      return [{ label: `${tag} check [hook.check-live]: no worker with a fresh heartbeat, start one`, next: withHook(s, h, { pc: 'judged' }) }]
    }
    case 'stopping': {
      const o = hook.seen
      return [{ label: `${tag} stop [hook.upgrade-stop]: end worker${o}`, next: withHook(exitWorker(s, o, 'exited'), h, { pc: 'stopped' }) }]
    }
    case 'stopped': {
      if (s.pid >= 0 && s.pid !== hook.seen) return [{ label: `${tag} recheck [hook.upgrade-stop]: the pid file names worker${s.pid}, another hook replaced it, give up`, next: withHook(s, h, { pc: 'done' }) }]
      return [{ label: `${tag} recheck [hook.upgrade-stop]: the slot is free, start a replacement`, next: withHook(s, h, { pc: 'judged' }) }]
    }
    case 'judged': {
      if (s.spawned >= rules.workers) return [{ label: `${tag} spawn [hook.spawn]: worker allowance used up, give up`, next: withHook(s, h, { pc: 'done' }) }]
      const w = s.spawned
      const spawned: ModelWorker = { status: 'spawned', hb: 'grace', stamp: s.bundle, owned: false, idle: false, idleCycles: 0 }
      return [{ label: `${tag} spawn [hook.spawn]: start worker${w}`, next: withHook({ ...s, spawned: w + 1, workers: [...s.workers, spawned] }, h, { pc: 'spawned', w }) }]
    }
    case 'spawned': {
      if (rules.exclusiveCreate) {
        if (s.pid < 0) return [{ label: `${tag} claim [hook.claim-create]: the exclusive create makes the pid file for worker${hook.w}`, next: claimed(s, h) }]
        return [{ label: `${tag} claim [hook.claim-create]: the exclusive create finds the pid file, judge its owner`, next: withHook(s, h, { pc: 'exists' }) }]
      }
      if (s.pid < 0) return [{ label: `${tag} claim [hook.claim-create]: read the pid file, none yet`, next: withHook(s, h, { pc: 'claimWrite' }) }]
      return [{ label: `${tag} claim [hook.claim-create]: read the pid file, one exists, judge its owner`, next: withHook(s, h, { pc: 'exists' }) }]
    }
    case 'claimWrite':
      return [{ label: `${tag} claim [hook.claim-create]: write worker${hook.w} over the pid file without a check`, next: claimed(s, h) }]
    case 'exists': {
      if (s.lock >= 0) {
        if (rules.lockNeverWaits) return [{ label: `${tag} lock [hook.reclaim-lock]: held by hook${s.lock}, lose the claim`, next: loseClaim(s, h) }]
        return []
      }
      return [{ label: `${tag} lock [hook.reclaim-lock]: take the reclaim lock`, next: withHook({ ...s, lock: h }, h, { pc: 'locked' }) }]
    }
    case 'locked': {
      const o = s.pid
      const lease = leaseOf(s, o)
      if (lease === 'heartbeat' || lease === 'grace') return [{ label: `${tag} reclaim [hook.claim-refuse-live]: worker${o} holds a ${lease} lease, release the lock and lose`, next: loseClaim({ ...s, lock: -1 }, h) }]
      const held = s.note.filter((p) => p !== hook.w && alive(s, p))
      if (o >= 0 && o !== hook.w && alive(s, o) && !held.includes(o)) held.push(o)
      held.sort((a, b) => a - b)
      return [{ label: `${tag} reclaim [hook.reclaim-replace]: owner is ${lease === 'none' ? 'absent' : lease}, leave a note for ${held.length === 0 ? 'nobody' : held.map((p) => `worker${p}`).join(' and ')} and remove the pid file`, next: withHook({ ...s, pid: -1, note: held }, h, { pc: 'removed' }) }]
    }
    case 'removed': {
      if (!rules.exclusiveCreate) return [{ label: `${tag} recreate [hook.reclaim-replace]: write worker${hook.w} over the pid file without a check`, next: claimed({ ...s, lock: -1 }, h) }]
      if (s.pid < 0) return [{ label: `${tag} recreate [hook.reclaim-replace]: the exclusive create makes the pid file for worker${hook.w}, release the lock`, next: claimed({ ...s, lock: -1 }, h) }]
      return [{ label: `${tag} recreate [hook.reclaim-replace]: a first-time claimer's file landed first, release the lock and lose`, next: loseClaim({ ...s, lock: -1, note: [] }, h) }]
    }
    default:
      return []
  }
}

function workerSteps(s: ModelState, i: number, rules: RuleSet): Step[] {
  const w = s.workers[i]!
  if (w.status !== 'running') return []
  const tag = `worker${i}`
  const steps: Step[] = []
  const slot = s.pid === i ? 'own' : s.pid < 0 ? 'unnamed' : 'other'
  // One loop cycle: slot check, then idle exit, else a poll that writes the heartbeat.
  let cur = s
  const did: string[] = []
  let leaves = false
  if (slot === 'own' && !w.owned) {
    if (rules.retireDisplaced) {
      for (const p of s.note) if (p !== i && alive(cur, p) && cur.workers[p]!.hb !== 'fresh') cur = exitWorker(cur, p, 'exited')
      cur = { ...cur, note: [] }
      did.push(`first sight of its own pid [worker.first-own-retire], ends the workers the note names`)
    } else {
      did.push('first sight of its own pid')
    }
    cur = withWorker(cur, i, { owned: true })
  } else if (slot === 'other' && w.owned && rules.slotLostExit) {
    cur = exitWorker(cur, i, 'exited')
    did.push(`finds worker${s.pid} in its slot [worker.slot-lost-exit], exits`)
    leaves = true
  }
  if (!leaves && w.idle && rules.idleExit) {
    cur = exitWorker(cur, i, 'exited')
    did.push('idle period over [worker.idle-exit], exits and releases the pid file [worker.exit-releases-pid]')
    leaves = true
  }
  if (!leaves) {
    const cw = cur.workers[i]!
    cur = withWorker(cur, i, { hb: cw.hb === 'grace' ? 'fresh' : cw.hb, idleCycles: cw.idle ? Math.min(IDLE_GRACE_CYCLES, cw.idleCycles + 1) : cw.idleCycles })
    did.push(cw.hb === 'grace' ? 'polls and writes its first heartbeat [worker.heartbeat]' : 'polls')
  }
  steps.push({ label: `${tag} cycle: ${did.join(', ')}`, next: cur })
  if (!w.idle) steps.push({ label: `${tag} idle period elapses with an empty queue [env.idle-elapse]`, next: withWorker(s, i, { idle: true }) })
  if (w.hb !== 'stale') steps.push({ label: `${tag} heartbeat goes stale [env.age]`, next: withWorker(s, i, { hb: 'stale' }) })
  if (s.crashes < 1) steps.push({ label: `${tag} crashes and leaves its pid file [env.crash]`, next: { ...exitWorker(s, i, 'crashed'), crashes: s.crashes + 1 } })
  return steps
}

/** Every step enabled in `s` under `rules`, in a fixed order. */
export function successors(s: ModelState, rules: RuleSet): Step[] {
  const steps: Step[] = []
  for (let h = 0; h < s.hooks.length; h++) steps.push(...hookSteps(s, h, rules))
  for (let i = 0; i < s.workers.length; i++) steps.push(...workerSteps(s, i, rules))
  if (s.bundle === 0) steps.push({ label: 'the bundle on disk is replaced [env.upgrade]', next: { ...s, bundle: 1 } })
  return steps
}

export interface Invariant {
  readonly id: 'I1' | 'I2' | 'I3' | 'I4'
  readonly text: string
  /** The reason the state breaks the invariant, or null when it holds. */
  readonly check: (s: ModelState) => string | null
}

export const INVARIANTS: readonly Invariant[] = [
  {
    id: 'I1',
    text: 'at most one live worker holds a lease',
    check: (s) => {
      const holders = s.workers.flatMap((w, i) => ((w.status === 'running' && w.hb !== 'stale') ? [i] : []))
      return holders.length > 1 ? `workers ${holders.join(' and ')} are both live and hold a lease` : null
    },
  },
  {
    id: 'I2',
    text: `no worker still runs once its idle exit is enabled and it has been scheduled ${IDLE_GRACE_CYCLES} more times`,
    check: (s) => {
      const stuck = s.workers.flatMap((w, i) => (w.status === 'running' && w.idle && w.idleCycles >= IDLE_GRACE_CYCLES ? [i] : []))
      return stuck.length > 0 ? `worker${stuck[0]} is idle, was scheduled ${IDLE_GRACE_CYCLES} more times and still runs` : null
    },
  },
  {
    id: 'I3',
    text: 'every hook finishes in its own fixed step count and never waits on another process',
    check: (s) => {
      const over = s.hooks.findIndex((h) => h.steps > HOOK_STEP_BOUND)
      if (over >= 0) return `hook${over} took more than ${HOOK_STEP_BOUND} steps`
      return null
    },
  },
  {
    id: 'I4',
    text: 'no worker the displaced note names still runs once its successor owns the pid file',
    check: (s) => {
      const owner = s.pid
      if (owner < 0 || !s.workers[owner]!.owned) return null
      const left = s.note.filter((p) => alive(s, p))
      return left.length > 0 ? `worker${owner} owns the pid file and displaced worker${left[0]} still runs` : null
    },
  },
]

/** The invariants under `rules`: I3 also needs them, since a hook that has not finished and has no step enabled is waiting on someone else. */
export function invariantsFor(rules: RuleSet): readonly Invariant[] {
  return INVARIANTS.map((inv) =>
    inv.id !== 'I3'
      ? inv
      : {
          ...inv,
          check: (s: ModelState) => {
            const bound = inv.check(s)
            if (bound !== null) return bound
            const blocked = s.hooks.findIndex((hook, h) => hook.pc !== 'done' && hookSteps(s, h, rules).length === 0)
            return blocked >= 0 ? `hook${blocked} has not finished and has no step it can take on its own` : null
          },
        },
  )
}

import * as fs from 'node:fs'

import { type KillOutcome } from '../../src/kill_verdict.js'
import { killChildrenOfExitedRootOutcomes, killProcessTree, recheckChild, windowsProcessRows } from '../../src/process_tree.js'

/** A run that ended by itself: `root` is its shell's pid; its children were created between `spawnedAt` and `exitedAt`. */
export interface DeferredRun {
  readonly root: number
  readonly spawnedAt: number
  readonly exitedAt: number
}

export interface DeferredSweep {
  /** Takes a run for the sweep. False once sweep has run, so the caller ends that run's leftovers at once. */
  readonly defer: (run: DeferredRun) => boolean
  /** Ends the children of every deferred run off one process listing; one line per leftover that could not be ended. */
  readonly sweep: () => string[]
}

// Outcomes that leave a child of an exited run running. notOurs (pid reused) and skippedGone (already exited) are not leftovers.
const UNENDED: ReadonlySet<KillOutcome> = new Set<KillOutcome>(['survivor', 'notTried', 'unconfirmed'])

/** Sweeps the children of runs that ended by themselves once per file: each Windows process listing blocks for about a second. */
export function createDeferredSweep(): DeferredSweep {
  let pending: DeferredRun[] = []
  let swept = false
  // The exit listener is synchronous, as process 'exit' listeners must be; sweep is.
  function sweep(): string[] {
    swept = true
    process.off('exit', onExit)
    const runs = pending
    pending = []
    if (runs.length === 0) return []
    const rows = windowsProcessRows()
    if (rows === null) return [`the process list could not be read, so runs ${runs.map((run) => String(run.root)).join(', ')} were not checked`]
    const failures: string[] = []
    for (const run of runs) {
      const { result, outcomes } = killChildrenOfExitedRootOutcomes(run.root, run.spawnedAt, run.exitedAt, {
        rows: () => rows,
        recheck: recheckChild,
        kill: killProcessTree,
      })
      for (const [pid, outcome] of outcomes) {
        if (UNENDED.has(outcome)) failures.push(`child ${String(pid)} of run ${String(run.root)}: ${outcome}`)
      }
      if (!result.ok) failures.push(`run ${String(run.root)}: ${result.note ?? 'a child could not be ended'}`)
    }
    return failures
  }
  // Covers a worker that exits before the file's afterAll: the root's own spawnOwned hook has already let go of it.
  function onExit(): void {
    const failures = sweep()
    if (failures.length > 0) fs.writeSync(2, `${failures.join('\n')}\n`)
  }
  return {
    defer: (run) => {
      if (swept) return false
      if (pending.length === 0) process.on('exit', onExit)
      pending.push(run)
      return true
    },
    sweep,
  }
}

// Provenance: FORMAT-DERIVED. A worker daemon's command line is `node <launcher> --worker-daemon --install-id <id> --data-dir <dir>`, the argv startDetachedWorker spawns (src/worker_lifecycle.ts) and the shape src/resident_process.ts::isResidentOfInstall accepts; the claim is checked against the real query in tests/worker_stop_reaps_held_git.test.ts.
/** stopWorker identity options for a test whose stand-in process is not really `node <launcher> --worker-daemon`: the lookup reports that line for every pid, so the code under test sees a confirmed worker of the launcher given. */
import { ensureInstallId, installIdArgs, type CommandLineQuery } from '../../src/resident_process.js'
import type { StopWorkerOptions } from '../../src/worker_lifecycle.js'

export const STAND_IN_LAUNCHER = 'C:/stand-in/token-goat.mjs'

/** The line of a worker token-goat started: with `dir` it carries that data directory's install id (which `worker stop` requires), without it the id-less line of a stranger. */
export function workerCommandLine(launcher: string = STAND_IN_LAUNCHER, dir?: string): string {
  return ['node', launcher, '--worker-daemon', ...(dir === undefined ? [] : installIdArgs(dir))].join(' ')
}

export function claimsToBeWorker(dir: string, launcher: string = STAND_IN_LAUNCHER): StopWorkerOptions {
  // The id file exists before the stop reads it: a worker token-goat started could only carry an id the data directory already holds.
  ensureInstallId(dir)
  return { entryScript: launcher, queryCommandLine: (): CommandLineQuery => ({ status: 'found', commandLine: workerCommandLine(launcher, dir) }) }
}

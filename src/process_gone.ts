import { spawnSync } from 'node:child_process'

/** Block the calling thread for `ms` milliseconds without spawning a process. Uses `Atomics.wait` on a throwaway SharedArrayBuffer: the wait never resolves (no other thread writes to it), so it always times out after `ms`. This is a true synchronous sleep, unlike a busy-loop, and burns no CPU. */
export function sleepSync(ms: number): void {
  if (ms <= 0) return
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

// taskkill and ps are local utilities that answer in milliseconds; the bound only keeps a wedged one from holding the caller.
export const HELPER_TIMEOUT_MS = 10_000

// Total wall-clock budget, probes and pauses together, for a killed member to be seen gone.
const GONE_BUDGET_MS = 500
const GONE_PAUSE_MS = 25

/** Injected probes for the tree end: `isGone` reads one pid, `pause` waits ms, `now` reads the clock in ms, `groupBusy` reads whether group `pgid` still has a live member. */
export interface TreeEndSeam {
  isGone?: (pid: number) => boolean
  pause?: (ms: number) => void
  now?: () => number
  groupBusy?: (pgid: number, budgetMs: number) => boolean
}

/** The `[pid, ...fields]` rows one `ps` run printed, or null when the run failed (a spawn error, a non-zero exit, or a line that does not start with a pid): a failed run says nothing about any pid. */
function psRows(args: readonly string[], budgetMs: number): string[][] | null {
  const run = spawnSync('ps', args, { encoding: 'utf8', timeout: Math.ceil(budgetMs), windowsHide: true })
  if (run.error !== undefined || run.status !== 0 || typeof run.stdout !== 'string') return null
  const rows = run.stdout.split('\n').map((line) => line.trim().split(/\s+/)).filter((row) => row[0] !== '')
  return rows.every((row) => /^\d+$/.test(row[0] ?? '')) ? rows : null
}

/** Pids still running: signal 0 finds no process, or a successful `ps` lists it as a zombie (killed, not reaped) or lists no row for it. */
function stillAlive(pids: readonly number[], budgetMs: number): number[] {
  const alive = pids.filter((pid) => {
    try {
      process.kill(pid, 0)
      return true
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== 'ESRCH'
    }
  })
  if (alive.length === 0) return alive
  // budgetMs is above zero at every call (stillRunning stops at zero), and a zero spawnSync timeout means no timeout at all.
  const rows = psRows(['-o', 'pid=,stat=', '-p', alive.join(',')], budgetMs)
  if (rows === null) return alive
  return alive.filter((pid) => rows.some((row) => Number(row[0]) === pid && !(row[1] ?? '').startsWith('Z')))
}

/** Whether process group `pgid` still has a member that is not a zombie. Signal 0 to `-pgid` answers ESRCH only once the group is empty; otherwise one bounded `ps` reads the members, and a failed `ps` keeps the group busy. */
export function groupHasLiveMember(pgid: number, budgetMs: number): boolean {
  try {
    process.kill(-pgid, 0)
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
  const rows = psRows(['-A', '-o', 'pid=,pgid=,stat='], budgetMs)
  return rows === null || rows.some((row) => Number(row[1]) === pgid && !(row[2] ?? '').startsWith('Z'))
}

/** The pids still running: the injected `isGone` per pid, else one bounded `ps` call for the whole pass; a pid whose group is still busy counts as running too. */
function probeAlive(pids: readonly number[], seam: TreeEndSeam, budgetMs: number): number[] {
  const { isGone, groupBusy = () => false } = seam
  const alive = isGone === undefined ? stillAlive(pids, budgetMs) : pids.filter((pid) => !isGone(pid))
  return pids.filter((pid) => alive.includes(pid) || groupBusy(pid, budgetMs))
}

/** The pids still running once GONE_BUDGET_MS of wall-clock time is spent; each pass probes only what is still alive. */
export function stillRunning(pids: readonly number[], seam: TreeEndSeam = {}): number[] {
  const now = seam.now ?? (() => performance.now())
  const pause = seam.pause ?? ((ms: number) => sleepSync(ms))
  const deadline = now() + GONE_BUDGET_MS
  let alive = probeAlive(pids, seam, GONE_BUDGET_MS)
  while (alive.length > 0) {
    const left = deadline - now()
    if (left <= 0) break
    pause(Math.min(GONE_PAUSE_MS, left))
    const rest = deadline - now()
    if (rest <= 0) break
    alive = probeAlive(alive, seam, rest)
  }
  return alive
}

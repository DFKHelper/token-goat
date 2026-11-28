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

/** Injected probes for the tree end: `isGone` reads one pid, `pause` waits ms, `now` reads the clock in ms. */
export interface TreeEndSeam {
  isGone?: (pid: number) => boolean
  pause?: (ms: number) => void
  now?: () => number
}

/** Pids still running: signal 0 finds no process, or `ps` lists one as a zombie (killed, not reaped). */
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
  const listed = spawnSync('ps', ['-o', 'pid=,stat=', '-p', alive.join(',')], { encoding: 'utf8', timeout: Math.ceil(budgetMs), windowsHide: true })
  const zombies = new Set<number>()
  for (const line of typeof listed.stdout === 'string' ? listed.stdout.split('\n') : []) {
    const [pid, stat] = line.trim().split(/\s+/)
    if (stat?.startsWith('Z') === true) zombies.add(Number(pid))
  }
  return alive.filter((pid) => !zombies.has(pid))
}

/** The pids still running: the injected `isGone` per pid, else one bounded `ps` call for the whole pass. */
function probeAlive(pids: readonly number[], seam: TreeEndSeam, budgetMs: number): number[] {
  const { isGone } = seam
  if (isGone === undefined) return stillAlive(pids, budgetMs)
  return pids.filter((pid) => !isGone(pid))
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

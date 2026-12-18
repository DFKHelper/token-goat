/** Scheduling priority for the processes that index. Indexing is never the user's foreground task. It is either a detached daemon draining a dirty queue with `stdio: 'ignore'`, or a bulk walk the user started and then went back to their editor. Until this existed, both ran at normal priority and competed with the desktop on equal terms, which on a machine with a large index is felt as the whole box stalling for as long as the walk lasts. Lowering the priority class costs nothing when the machine is idle: the scheduler only demotes a process when something else actually wants the CPU. That makes it the cheapest of the two levers here -- the other being `worker.embed_threads`, which caps how wide one inference can fan out. They are independent and compose: the cap bounds the ceiling, the priority decides who yields. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import { execFileSync } from 'node:child_process'

import { loadConfig } from './config.js'

/** The three names `worker.priority` accepts, mapped to Node's portable priority constants. Nothing above `PRIORITY_NORMAL` is reachable by any name. A config file must not be able to raise a background indexer over the user's own work, and leaving the door open would mean a checked-in `.token-goat.toml` could do exactly that on every machine that clones the repo. */
const PRIORITY_BY_NAME: Record<string, number> = {
  normal: os.constants.priority.PRIORITY_NORMAL,
  below_normal: os.constants.priority.PRIORITY_BELOW_NORMAL,
  low: os.constants.priority.PRIORITY_LOW,
}

/** The name used when the configured one is not recognized. Matches config.ts's own default. */
export const DEFAULT_PRIORITY_NAME = 'below_normal'

/** Resolve a `worker.priority` name to a Node priority constant. An unrecognized name falls back to the default rather than to the OS default. config.ts's `ENUM_FIELD_VALUES` only constrains `config set`; a hand-edited or hand-committed TOML reaches `validatedStr`, which accepts any string. Mapping the unknown value to "no change" would make a typo silently restore exactly the behaviour this module exists to stop, and it would do so without a single error anywhere -- the failure would present as "indexing still freezes my PC", which is not a report anyone traces back to a misspelled config key. */
export function resolveWorkerPriority(name: string | undefined): number {
  const wanted = PRIORITY_BY_NAME[name ?? '']
  return wanted ?? PRIORITY_BY_NAME[DEFAULT_PRIORITY_NAME]!
}

/** Ask the OS to run this process at the configured indexing priority. Best-effort by design, and silent on failure. `os.setPriority` throws `EPERM` where the platform or the container refuses the change (some hardened Linux configurations forbid even lowering one's own niceness, and a few CI sandboxes reject it outright). A failure means indexing runs exactly as it did before this module existed, which is a worse experience but a correct one, so it is not worth failing an index run or writing a line the user cannot act on. Returns whether the change was applied, for tests and for `doctor` to report on. */
export function applyIndexingPriority(): boolean {
  return applyIndexingPriorityTo(0)
}

/** The same request for another process, by pid: the launcher of a detached daemon calls it right after the spawn, so the daemon is not running at normal priority through the seconds its own boot takes before {@link applyIndexingPriority} can run (on a slow or busy machine that is the stretch a user feels). Same rules: configured name, never above normal, best-effort and silent (a child that already exited, or a host that refuses, just leaves the daemon to lower itself). */
export function applyIndexingPriorityTo(pid: number): boolean {
  let priority: number
  try {
    priority = resolveWorkerPriority(loadConfig().worker.priority)
  } catch {
    return false
  }
  let applied = true
  try {
    if (!alreadyAtOrBelow(pid, priority)) os.setPriority(pid, priority)
    lowerOtherThreads(pid, priority)
  } catch {
    applied = false
  }
  if (process.platform === 'linux' && priority > os.constants.priority.PRIORITY_NORMAL) {
    try {
      execFileSync('ionice', ['-c', '3', '-p', String(pid)], { timeout: 250, killSignal: 'SIGKILL', stdio: 'ignore' })
    } catch {
      // Optional on hosts without ionice or permission to change I/O scheduling.
    }
  }
  return applied
}

/** Whether the target already runs at or below the wanted class (numerically >= it, on Node's inverted scale), so asking for the wanted class would RAISE it. Raising is refused with EPERM for an unprivileged POSIX process and silently accepted on Windows; either way a background indexer must only ever be demoted, so the caller leaves such a target alone and counts the goal as met. A lookup that throws is an unknown, not a yes: the caller attempts the set and reports whatever happens. */
function alreadyAtOrBelow(pid: number, priority: number): boolean {
  try {
    return os.getPriority(pid) >= priority
  } catch {
    return false
  }
}

/** Linux only: `setpriority` on a pid changes that one thread, not the process, so the helper threads V8 and libuv had already started (garbage collection and compilation, which run in step with the indexer's allocation) stayed at normal after the main thread was lowered. Threads created later inherit from their creator and need nothing. Each thread is lowered by its own id; a thread that ended meanwhile, or a host that refuses, is skipped. The other platforms set a whole-process class and have nothing to do here. */
function lowerOtherThreads(pid: number, priority: number): void {
  if (process.platform !== 'linux') return
  let threads: string[]
  try {
    threads = fs.readdirSync(`/proc/${pid === 0 ? 'self' : String(pid)}/task`)
  } catch {
    return
  }
  for (const thread of threads) {
    try {
      const id = Number(thread)
      if (!alreadyAtOrBelow(id, priority)) os.setPriority(id, priority)
    } catch {
      // ended meanwhile, or refused
    }
  }
}

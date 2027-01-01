/** The time a hook may still spend on its waits before its watchdog or the shim ends it. A leaf module: it imports nothing from src. */

/** The bound on one git call a hook makes, well under the watchdog's cap so git gives up before the hook is ended. */
export const HOOK_GIT_TIMEOUT_MS = 5_000

/** Kept back from a hook's budget so its reply is written after the last wait, not cut off by the watchdog. */
export const HOOK_REPLY_RESERVE_MS = 1_000

/** The margin when the shim handed down its own deadline: the shim ends its spawn at that instant, so a short lead is enough. */
export const WATCHDOG_DEADLINE_MARGIN_MS = 200

/** The shim's end-to-end deadline (epoch ms) for this hook call; undefined when unset or not a plain integer. */
export function hookDeadlineAt(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const raw = env['TOKEN_GOAT_HOOK_DEADLINE_AT']
  return raw !== undefined && /^[0-9]{1,15}$/.test(raw) ? Number(raw) : undefined
}

// A process with an armed watchdog answers one hook, so the instant is set once and never re-armed per request.
let watchdogFiresAt: number | undefined

/** Record when the armed watchdog ends this process (epoch ms), or undefined to forget it. */
export function setWatchdogFiresAt(at: number | undefined): void {
  watchdogFiresAt = at
}

/** Milliseconds left for a hook's waits, or undefined when nothing ends it early: the env deadline first, then the watchdog. */
export function hookBudgetMs(now: number = Date.now(), env: NodeJS.ProcessEnv = process.env): number | undefined {
  const deadline = hookDeadlineAt(env)
  if (deadline !== undefined) return deadline - WATCHDOG_DEADLINE_MARGIN_MS - HOOK_REPLY_RESERVE_MS - now
  return watchdogFiresAt === undefined ? undefined : watchdogFiresAt - HOOK_REPLY_RESERVE_MS - now
}

// Held here, not in db.ts, so a module that only needs to know whether it serves a hook does not load the database.
let hookWaits = false

/** True while this process waits as a hook does: db.ts::limitDbWaitsForHook and withHookDbWaits set it. */
export function hookWaitsLimited(): boolean {
  return hookWaits
}

/** Set by db.ts alone. */
export function setHookWaits(on: boolean): void {
  hookWaits = on
}

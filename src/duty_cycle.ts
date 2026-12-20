/** A work-to-rest throttle for the worker's idle embedding backlog walk. A token bucket in CPU-seconds: every wall second earns `maxCores` of budget, every CPU second the process spends (inference threads included, which a wall-clock duty cycle would miss) is charged, and a new batch may start only while the balance is not negative. A batch that overspends is paid back by a rest, so the average over any long window stays near `maxCores`. */
export interface CpuClock {
  /** Wall-clock milliseconds. */
  wallMs(): number
  /** CPU milliseconds (user plus system) the whole process has used so far. */
  cpuMs(): number
}

export const systemCpuClock: CpuClock = {
  wallMs: () => performance.now(),
  cpuMs: () => {
    const usage = process.cpuUsage()
    return (usage.user + usage.system) / 1000
  },
}

/** Default cap, in cores averaged over time, for the idle backlog; the rest of the ceiling is headroom for foreground drains. */
export const DEFAULT_BACKLOG_MAX_CORES = 0.7
/** Default cap, in cores averaged over time, for active dirty-queue drains. */
export const DEFAULT_DRAIN_MAX_CORES = 0.75
const MAX_DRAIN_MAX_CORES = 0.84

/** How many wall seconds of budget an idle daemon may bank, which bounds the first burst after a long quiet period. */
const BURST_SECONDS = 5

/** Reads the cap from `TG_WORKER_BACKLOG_MAX_CORES`, falling back to the default for an absent, non-numeric or non-positive value. */
export function resolveBacklogMaxCores(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env['TG_WORKER_BACKLOG_MAX_CORES'])
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_BACKLOG_MAX_CORES
}

/** Reads the active-drain cap from `TG_WORKER_DRAIN_MAX_CORES`, falling back for absent or invalid values. */
export function resolveDrainMaxCores(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env['TG_WORKER_DRAIN_MAX_CORES'])
  return Number.isFinite(raw) && raw > 0 ? Math.min(raw, MAX_DRAIN_MAX_CORES) : DEFAULT_DRAIN_MAX_CORES
}

export class DutyCycleThrottle {
  private balanceMs: number
  private lastWallMs: number
  private lastCpuMs: number

  constructor(
    private readonly maxCores: number,
    private readonly clock: CpuClock = systemCpuClock,
  ) {
    this.balanceMs = maxCores * BURST_SECONDS * 1000
    this.lastWallMs = clock.wallMs()
    this.lastCpuMs = clock.cpuMs()
  }

  /** Settles the budget earned and the CPU spent since the previous call. Call once per loop cycle, whether or not the backlog ran. */
  sample(): void {
    const wall = this.clock.wallMs()
    const cpu = this.clock.cpuMs()
    this.balanceMs += this.maxCores * Math.max(0, wall - this.lastWallMs) - Math.max(0, cpu - this.lastCpuMs)
    this.balanceMs = Math.min(this.balanceMs, this.maxCores * BURST_SECONDS * 1000)
    this.lastWallMs = wall
    this.lastCpuMs = cpu
  }

  /** Whether the backlog may queue its next batch now. */
  allowed(): boolean {
    return this.balanceMs >= 0
  }

  /** Bounded rest needed to repay a negative CPU budget; zero when another cycle may start. */
  restMs(maxRestMs: number): number {
    return this.allowed() ? 0 : Math.min(maxRestMs, Math.ceil(-this.balanceMs / this.maxCores))
  }
}

const DEFAULT_CPU_SATURATION_THRESHOLD_PERCENT = 85
const DEFAULT_CPU_SATURATION_WINDOW_MS = 30_000
export const DEFAULT_CPU_RETIRE_AFTER_MS = 120_000
const DEFAULT_CPU_MAX_SLEEP_MS = 5_000
const MAX_CPU_SATURATION_SLEEP_MS = 5_000

type CpuInterval = {
  startMs: number
  endMs: number
  cpuMs: number
}

export interface CpuSaturationSample {
  action: 'ok' | 'yield' | 'retire'
  sleepMs: number
  coreEquivalents: number
}

function integerEnv(
  env: NodeJS.ProcessEnv,
  key: string,
  defaultValue: number,
  min: number,
  max: number,
): number {
  const raw = env[key]?.trim()
  if (raw === undefined || raw === '' || !/^[+-]?\d+$/.test(raw)) return defaultValue
  const value = Number.parseInt(raw, 10)
  if (!Number.isSafeInteger(value)) return defaultValue
  return Math.max(min, Math.min(max, value))
}

export class CpuSaturationGuard {
  private readonly threshold: number
  private readonly windowMs: number
  private readonly retireAfterMs: number
  private readonly maxSleepMs: number
  private samples: CpuInterval[] = []
  private lastWallMs: number
  private lastCpuMs: number
  private sustainedSinceMs: number | undefined
  private retired = false

  constructor(
    private readonly clock: CpuClock = systemCpuClock,
    env: NodeJS.ProcessEnv = process.env,
  ) {
    this.threshold =
      integerEnv(env, 'TG_WORKER_CPU_SATURATION_THRESHOLD_PERCENT', DEFAULT_CPU_SATURATION_THRESHOLD_PERCENT, 1, 100) /
      100
    this.windowMs = integerEnv(env, 'TG_WORKER_CPU_SATURATION_WINDOW_MS', DEFAULT_CPU_SATURATION_WINDOW_MS, 1, 600_000)
    this.retireAfterMs = integerEnv(env, 'TG_WORKER_CPU_RETIRE_AFTER_MS', DEFAULT_CPU_RETIRE_AFTER_MS, 1, 86_400_000)
    this.maxSleepMs = integerEnv(env, 'TG_WORKER_CPU_MAX_SLEEP_MS', DEFAULT_CPU_MAX_SLEEP_MS, 1, MAX_CPU_SATURATION_SLEEP_MS)
    this.lastWallMs = clock.wallMs()
    this.lastCpuMs = clock.cpuMs()
  }

  get shouldRetire(): boolean {
    return this.retired
  }

  sample(): CpuSaturationSample {
    const wallMs = this.clock.wallMs()
    const cpuMs = this.clock.cpuMs()
    const wallDeltaMs = wallMs - this.lastWallMs
    const cpuDeltaMs = Math.max(0, cpuMs - this.lastCpuMs)
    if (wallDeltaMs > 0) {
      this.samples.push({ startMs: this.lastWallMs, endMs: wallMs, cpuMs: cpuDeltaMs })
    } else if (wallDeltaMs < 0) {
      this.samples = []
      this.sustainedSinceMs = undefined
    }
    this.lastWallMs = wallMs
    this.lastCpuMs = cpuMs

    const windowStartMs = wallMs - this.windowMs
    while (this.samples[0] !== undefined && this.samples[0].endMs <= windowStartMs) this.samples.shift()

    let coveredMs = 0
    let coveredCpuMs = 0
    for (const interval of this.samples) {
      const overlapMs = Math.max(0, Math.min(interval.endMs, wallMs) - Math.max(interval.startMs, windowStartMs))
      if (overlapMs === 0) continue
      coveredMs += overlapMs
      coveredCpuMs += interval.cpuMs * (overlapMs / (interval.endMs - interval.startMs))
    }
    const coreEquivalents = coveredMs > 0 ? coveredCpuMs / coveredMs : 0
    const windowReady = coveredMs >= this.windowMs

    if (!windowReady || coreEquivalents < this.threshold) {
      this.sustainedSinceMs = undefined
    } else {
      this.sustainedSinceMs ??= wallMs
      if (wallMs - this.sustainedSinceMs >= this.retireAfterMs) this.retired = true
    }

    if (this.retired) return { action: 'retire', sleepMs: 0, coreEquivalents }
    if (!windowReady || coreEquivalents < this.threshold) return { action: 'ok', sleepMs: 0, coreEquivalents }
    return {
      action: 'yield',
      sleepMs: Math.min(this.maxSleepMs, Math.max(1, Math.ceil(coreEquivalents * this.maxSleepMs))),
      coreEquivalents,
    }
  }

  reset(): void {
    this.samples = []
    this.sustainedSinceMs = undefined
    this.retired = false
    this.lastWallMs = this.clock.wallMs()
    this.lastCpuMs = this.clock.cpuMs()
  }
}

export function isSqliteLockError(error: unknown): boolean {
  let code: unknown
  let message: unknown
  if (typeof error === 'string') {
    message = error
  } else if (typeof error === 'object' && error !== null) {
    if ('code' in error) code = error.code
    if ('message' in error) message = error.message
  }
  return [code, message].some(
    value =>
      typeof value === 'string' &&
      (/\bSQLITE_(?:BUSY|LOCKED)\b/i.test(value) || /database(?: table)? is locked/i.test(value)),
  )
}

export type LockStormAdvice =
  | { action: 'abort-batch'; backoffMs: number }
  | { action: 'retire'; backoffMs: number }

export interface LockStormBreakerOptions {
  consecutiveLockFailureThreshold?: number
  maxAbortedCycles?: number
}

const DEFAULT_LOCK_FAILURE_THRESHOLD = 5
const DEFAULT_LOCK_ABORT_CYCLE_LIMIT = 10
const LOCK_BACKOFF_BASE_MS = 1_000
const LOCK_BACKOFF_MAX_MS = 30_000

function positiveInteger(value: number | undefined, defaultValue: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : defaultValue
}

export class LockStormBreaker {
  private readonly failureThreshold: number
  private readonly abortedCycleLimit: number
  private consecutiveLockFailures = 0
  private consecutiveAbortedCycles = 0

  constructor(options: LockStormBreakerOptions = {}) {
    this.failureThreshold = positiveInteger(options.consecutiveLockFailureThreshold, DEFAULT_LOCK_FAILURE_THRESHOLD)
    this.abortedCycleLimit = positiveInteger(options.maxAbortedCycles, DEFAULT_LOCK_ABORT_CYCLE_LIMIT)
  }

  recordLockFailure(error?: unknown): LockStormAdvice | undefined {
    if (error !== undefined && !isSqliteLockError(error)) {
      this.consecutiveLockFailures = 0
      return undefined
    }
    if (this.consecutiveAbortedCycles >= this.abortedCycleLimit) {
      return { action: 'retire', backoffMs: this.backoffMs(this.consecutiveAbortedCycles - 1) }
    }
    this.consecutiveLockFailures++
    if (this.consecutiveLockFailures < this.failureThreshold) return undefined
    return { action: 'abort-batch', backoffMs: this.backoffMs(this.consecutiveAbortedCycles) }
  }

  recordAbortedCycle(): LockStormAdvice | undefined {
    this.consecutiveLockFailures = 0
    this.consecutiveAbortedCycles++
    if (this.consecutiveAbortedCycles < this.abortedCycleLimit) return undefined
    return { action: 'retire', backoffMs: this.backoffMs(this.consecutiveAbortedCycles - 1) }
  }

  recordProgress(): void {
    this.consecutiveLockFailures = 0
    this.consecutiveAbortedCycles = 0
  }

  reset(): void {
    this.recordProgress()
  }

  private backoffMs(abortedCycles: number): number {
    return Math.min(LOCK_BACKOFF_MAX_MS, LOCK_BACKOFF_BASE_MS * 2 ** abortedCycles)
  }
}

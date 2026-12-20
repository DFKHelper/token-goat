import { describe, expect, it } from 'vitest'
import {
  type CpuClock,
  CpuSaturationGuard,
  DEFAULT_BACKLOG_MAX_CORES,
  DEFAULT_CPU_RETIRE_AFTER_MS,
  DEFAULT_DRAIN_MAX_CORES,
  DutyCycleThrottle,
  isSqliteLockError,
  LockStormBreaker,
  resolveBacklogMaxCores,
  resolveDrainMaxCores,
} from '../src/duty_cycle.js'

// Provenance: HAND-DERIVED. The expected averages are computed from the token-bucket arithmetic (earn maxCores per wall second, spend CPU seconds), not from the implementation.
function fakeClock(): CpuClock & { advance(wallMs: number, cpuMs: number): void } {
  let wall = 0
  let cpu = 0
  return {
    wallMs: () => wall,
    cpuMs: () => cpu,
    advance(w, c) {
      wall += w
      cpu += c
    },
  }
}

describe('DutyCycleThrottle', () => {
  it('holds the average CPU of a backlog that burns four cores per batch to the cap', () => {
    const clock = fakeClock()
    const throttle = new DutyCycleThrottle(1, clock)
    let batches = 0
    // One simulated hour in 1 s ticks; a batch runs for 1 s of wall at 4 cores whenever allowed.
    for (let tick = 0; tick < 3600; tick++) {
      throttle.sample()
      if (throttle.allowed()) {
        batches++
        clock.advance(1000, 4000)
      } else {
        clock.advance(1000, 0)
      }
    }
    const avgCores = (batches * 4000) / (3600 * 1000)
    expect(avgCores).toBeLessThanOrEqual(1.05)
    expect(avgCores).toBeGreaterThan(0.8)
  })

  it('does not hold back a backlog that stays under the cap', () => {
    const clock = fakeClock()
    const throttle = new DutyCycleThrottle(1, clock)
    for (let tick = 0; tick < 100; tick++) {
      throttle.sample()
      expect(throttle.allowed()).toBe(true)
      clock.advance(1000, 200)
    }
  })

  it('banks at most a few seconds of budget across a long quiet period', () => {
    const clock = fakeClock()
    const throttle = new DutyCycleThrottle(1, clock)
    clock.advance(3_600_000, 0)
    throttle.sample()
    clock.advance(1000, 60_000)
    throttle.sample()
    expect(throttle.allowed()).toBe(false)
  })

  it('returns a bounded rest between active drain cycles after overspending', () => {
    const clock = fakeClock()
    const throttle = new DutyCycleThrottle(DEFAULT_DRAIN_MAX_CORES, clock)
    clock.advance(0, 4_000)
    throttle.sample()

    expect(throttle.allowed()).toBe(false)
    expect(throttle.restMs(5_000)).toBe(334)
    expect(throttle.restMs(100)).toBe(100)

    clock.advance(334, 0)
    throttle.sample()
    expect(throttle.allowed()).toBe(true)
    expect(throttle.restMs(5_000)).toBe(0)
  })
})

describe('resolveBacklogMaxCores', () => {
  it('reads a positive number and ignores anything else', () => {
    expect(resolveBacklogMaxCores({ TG_WORKER_BACKLOG_MAX_CORES: '2' })).toBe(2)
    expect(resolveBacklogMaxCores({ TG_WORKER_BACKLOG_MAX_CORES: 'x' })).toBe(DEFAULT_BACKLOG_MAX_CORES)
    expect(resolveBacklogMaxCores({ TG_WORKER_BACKLOG_MAX_CORES: '0' })).toBe(DEFAULT_BACKLOG_MAX_CORES)
    expect(resolveBacklogMaxCores({})).toBe(DEFAULT_BACKLOG_MAX_CORES)
  })

  describe('resolveDrainMaxCores', () => {
    it('uses the active-drain default, accepts valid overrides, and caps them below 85%', () => {
      expect(DEFAULT_DRAIN_MAX_CORES).toBeLessThan(0.85)
      expect(resolveDrainMaxCores({})).toBe(DEFAULT_DRAIN_MAX_CORES)
      expect(resolveDrainMaxCores({ TG_WORKER_DRAIN_MAX_CORES: '0.8' })).toBe(0.8)
      expect(resolveDrainMaxCores({ TG_WORKER_DRAIN_MAX_CORES: '2' })).toBe(0.84)
      expect(resolveDrainMaxCores({ TG_WORKER_DRAIN_MAX_CORES: 'invalid' })).toBe(DEFAULT_DRAIN_MAX_CORES)
    })
  })
})

describe('CpuSaturationGuard', () => {
  it('retires after the default two-minute sustained saturation limit', () => {
    const clock = fakeClock()
    const guard = new CpuSaturationGuard(clock, {})
    expect(DEFAULT_CPU_RETIRE_AFTER_MS).toBe(120_000)

    for (let interval = 0; interval <= DEFAULT_CPU_RETIRE_AFTER_MS; interval += 30_000) {
      clock.advance(30_000, 30_000)
      expect(guard.sample().action).toBe(interval === DEFAULT_CPU_RETIRE_AFTER_MS ? 'retire' : 'yield')
    }
    expect(guard.shouldRetire).toBe(true)
  })

  it('yields on sustained saturation, retires after the continuous limit, and resets', () => {
    const clock = fakeClock()
    const guard = new CpuSaturationGuard(clock, {
      TG_WORKER_CPU_SATURATION_WINDOW_MS: '1000',
      TG_WORKER_CPU_RETIRE_AFTER_MS: '2000',
    })

    clock.advance(1000, 900)
    expect(guard.sample()).toEqual({ action: 'yield', sleepMs: 4500, coreEquivalents: 0.9 })
    clock.advance(1000, 900)
    expect(guard.sample().action).toBe('yield')
    clock.advance(1000, 0)
    expect(guard.sample().action).toBe('ok')
    clock.advance(1000, 900)
    expect(guard.sample().action).toBe('yield')
    clock.advance(2000, 1800)
    expect(guard.sample().action).toBe('retire')
    expect(guard.shouldRetire).toBe(true)

    guard.reset()
    expect(guard.shouldRetire).toBe(false)
  })

  it('rejects fractional environment overrides', () => {
    const clock = fakeClock()
    const guard = new CpuSaturationGuard(clock, {
      TG_WORKER_CPU_SATURATION_THRESHOLD_PERCENT: '100.5',
      TG_WORKER_CPU_SATURATION_WINDOW_MS: '1000',
      TG_WORKER_CPU_MAX_SLEEP_MS: '1.5',
    })

    clock.advance(1000, 900)
    expect(guard.sample()).toEqual({ action: 'yield', sleepMs: 4500, coreEquivalents: 0.9 })
  })
})

describe('SQLite lock storm circuit breaker', () => {
  it('recognizes SQLite lock codes and messages only', () => {
    expect(isSqliteLockError({ code: 'SQLITE_BUSY' })).toBe(true)
    expect(isSqliteLockError({ message: 'SQLITE_LOCKED: database table is locked' })).toBe(true)
    expect(isSqliteLockError(new Error('DATABASE IS LOCKED'))).toBe(true)
    expect(isSqliteLockError({ code: 'SQLITE_CANTOPEN', message: 'file missing' })).toBe(false)
    expect(isSqliteLockError(null)).toBe(false)
  })

  it('backs off exponentially, retires after repeated aborted cycles, and resets on progress', () => {
    const breaker = new LockStormBreaker({
      consecutiveLockFailureThreshold: 2,
      maxAbortedCycles: 2,
    })

    expect(breaker.recordLockFailure({ code: 'SQLITE_BUSY' })).toBeUndefined()
    expect(breaker.recordLockFailure({ code: 'SQLITE_LOCKED' })).toEqual({
      action: 'abort-batch',
      backoffMs: 1000,
    })
    expect(breaker.recordAbortedCycle()).toBeUndefined()
    expect(breaker.recordLockFailure()).toBeUndefined()
    expect(breaker.recordLockFailure()).toEqual({ action: 'abort-batch', backoffMs: 2000 })
    expect(breaker.recordAbortedCycle()).toEqual({ action: 'retire', backoffMs: 2000 })

    breaker.recordProgress()
    expect(breaker.recordLockFailure()).toBeUndefined()
  })

  it('caps exponential backoff at 30 seconds', () => {
    const breaker = new LockStormBreaker({ consecutiveLockFailureThreshold: 1, maxAbortedCycles: 10 })
    const expectedBackoffs = [1000, 2000, 4000, 8000, 16_000, 30_000]

    for (const [index, backoffMs] of expectedBackoffs.entries()) {
      expect(breaker.recordLockFailure()).toEqual({ action: 'abort-batch', backoffMs })
      if (index < expectedBackoffs.length - 1) breaker.recordAbortedCycle()
    }
  })
})

/** `maxWorkers` is derived from the machine, and the risk of deriving it is that a formula change silently raises it on a CI runner. That is not a hypothetical: 6 workers on the 4-vCPU windows-latest runner pushed ordinary tests past the 30s bound across three consecutive workflow attempts. So the runner shapes are pinned here by value, not left to be re-reasoned about. */
import * as os from 'node:os'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { SPAWN_CONCURRENCY } from './helpers/spawn_async.js'
import { idleCpuCount, idleForRun, medianIdleCpus, resolveMaxWorkers, sampleIdleCpus, ROOMY_CPUS, ROOMY_MEMORY_GB, WORKER_CEILING, WORKER_CEILING_WIN32 } from './setup/max-workers.js'

// The assertions pin worker counts, so the caller's environment must not reach them: clear the two variables that change the resolved count and restore the caller's values afterwards.
const HERMETIC_KEYS = ['TOKEN_GOAT_TEST_MAX_WORKERS', 'CI'] as const
const savedEnv: Record<string, string | undefined> = {}

beforeEach(() => {
  for (const key of HERMETIC_KEYS) {
    savedEnv[key] = process.env[key]
    delete process.env[key]
  }
})

afterEach(() => {
  for (const key of HERMETIC_KEYS) {
    const value = savedEnv[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

describe('resolveMaxWorkers', () => {
  // The exact shapes CI runs on. Each must resolve to the value the suite was last green on.
  it.each([
    ['windows-latest', 'win32', 4, 16, 4],
    ['ubuntu-latest', 'linux', 4, 16, 4],
    ['macos-latest', 'darwin', 4, 16, 4],
    ['macos-latest (3-vCPU)', 'darwin', 3, 7, 3],
  ])('%s keeps its known-stable worker count', (_label, platform, cpus, gb, expected) => {
    expect(resolveMaxWorkers(platform, cpus, gb)).toBe(expected)
  })

  it('goes above the base only on a machine with both many cores and much memory', () => {
    expect(resolveMaxWorkers('linux', 26, 128)).toBe(WORKER_CEILING)
    // Either half of the bar missing means the base, unchanged.
    expect(resolveMaxWorkers('linux', 26, 16)).toBe(6)
    expect(resolveMaxWorkers('linux', 8, 128)).toBe(6)
  })

  it('holds the base right below the bar and clears it exactly at the bar', () => {
    expect(resolveMaxWorkers('linux', ROOMY_CPUS - 1, ROOMY_MEMORY_GB)).toBe(6)
    expect(resolveMaxWorkers('linux', ROOMY_CPUS, ROOMY_MEMORY_GB - 1)).toBe(6)
    expect(resolveMaxWorkers('linux', ROOMY_CPUS, ROOMY_MEMORY_GB)).toBe(WORKER_CEILING)
  })

  it('caps a small win32 machine at WORKER_CEILING_WIN32 and a roomy one at 12', () => {
    expect(resolveMaxWorkers('win32', 26, 128)).toBe(12)
    expect(resolveMaxWorkers('win32', 4, 16)).toBe(WORKER_CEILING_WIN32)
  })

  it('holds win32 at 4 right below each bar and clears it exactly at the bar', () => {
    expect(resolveMaxWorkers('win32', 23, 128)).toBe(4)
    expect(resolveMaxWorkers('win32', 26, 59)).toBe(4)
    expect(resolveMaxWorkers('win32', 24, 60)).toBe(12)
  })

  it('keeps every win32 CI run at 4, even on a roomy machine', () => {
    process.env['CI'] = 'true'
    expect(resolveMaxWorkers('win32', 26, 128)).toBe(4)
  })

  it.skipIf(process.platform !== 'win32')('keeps the in-test spawn width at 4 on win32 whatever the worker width', () => {
    expect(SPAWN_CONCURRENCY).toBe(WORKER_CEILING_WIN32)
  })

  it('never returns fewer workers than the platform base', () => {
    for (const platform of ['win32', 'linux', 'darwin']) {
      for (const cpus of [1, 2, 4, 8, 16, 17, 26, 128]) {
        const expectedMin = platform === 'win32' ? 4 : Math.min(6, Math.max(2, cpus))
        expect(resolveMaxWorkers(platform, cpus, 128)).toBeGreaterThanOrEqual(expectedMin)
      }
    }
  })

  it('caps a very large machine at the ceiling', () => {
    expect(resolveMaxWorkers('linux', 256, 512)).toBe(WORKER_CEILING)
  })

  it('honors TOKEN_GOAT_TEST_MAX_WORKERS env override when set', () => {
    const previous = process.env['TOKEN_GOAT_TEST_MAX_WORKERS']
    process.env['TOKEN_GOAT_TEST_MAX_WORKERS'] = '2'
    try {
      expect(resolveMaxWorkers('win32', 26, 128)).toBe(2)
      expect(resolveMaxWorkers('linux', 4, 16)).toBe(2)
    } finally {
      if (previous === undefined) delete process.env['TOKEN_GOAT_TEST_MAX_WORKERS']
      else process.env['TOKEN_GOAT_TEST_MAX_WORKERS'] = previous
    }
  })
})

// Provenance: HAND-DERIVED. Every expected width is min(width, max(floor, floor(idle cores))), with floor 2 from 8 cores up and 1 below, worked out on paper from the row's own numbers; the 26-core row with 8 idle cores is the shape of the rejected pre-push run (log C:/tgwt/push_fail2_7f42686d9.tests.log: 40 forks workers failed to start), where 8 free cores still carry the full 4 workers.
describe('resolveMaxWorkers follows the idle CPU', () => {
  it('keeps the full width on a big busy machine that still has free cores', () => {
    // 26 cores, 8 idle, win32 width 12: min(12, floor(8)) = 8
    expect(resolveMaxWorkers('win32', 26, 128, 8)).toBe(8)
  })

  it('narrows a large busy machine to its free cores, below the roomy width', () => {
    // 26 cores, 3 idle, win32 width 12: floor(3) = 3
    expect(resolveMaxWorkers('win32', 26, 128, 3)).toBe(3)
  })

  it('narrows the pool to the free cores when they are fewer than the workers', () => {
    // 26 cores, 2.5 idle, width 4: floor(2.5) = 2
    expect(resolveMaxWorkers('win32', 26, 128, 2.5)).toBe(2)
    // roomy linux, 26 cores, 5.9 idle, width 12: floor(5.9) = 5
    expect(resolveMaxWorkers('linux', 26, 128, 5.9)).toBe(5)
  })

  it('gives one worker when under one core is free', () => {
    // 4 cores, 0.4 idle, width 4: floor(0.4) = 0, floored to 1
    expect(resolveMaxWorkers('win32', 4, 16, 0.4)).toBe(1)
  })

  it('keeps the roomy width of 12 on a fully idle 16-core machine', () => {
    expect(resolveMaxWorkers('linux', 16, 32, 16)).toBe(WORKER_CEILING)
  })

  it('never goes below two workers on a machine with 8 or more cores', () => {
    expect(resolveMaxWorkers('win32', 26, 128, 0)).toBe(2)
    expect(resolveMaxWorkers('linux', 26, 128, -3)).toBe(2)
    expect(resolveMaxWorkers('win32', 8, 16, 0)).toBe(2)
  })

  it('never goes below one worker on a smaller machine', () => {
    expect(resolveMaxWorkers('win32', 7, 16, 0)).toBe(1)
    expect(resolveMaxWorkers('linux', 4, 16, -3)).toBe(1)
  })

  it('never goes above the width the machine shape gives', () => {
    expect(resolveMaxWorkers('win32', 26, 128, 500)).toBe(12)
    expect(resolveMaxWorkers('linux', 26, 128, 500)).toBe(WORKER_CEILING)
  })

  it('leaves the width alone when there is no sample', () => {
    expect(resolveMaxWorkers('win32', 26, 128, undefined)).toBe(12)
    expect(resolveMaxWorkers('win32', 26, 128, Number.NaN)).toBe(12)
  })

  it('lets the env override win over the idle narrowing', () => {
    const previous = process.env['TOKEN_GOAT_TEST_MAX_WORKERS']
    process.env['TOKEN_GOAT_TEST_MAX_WORKERS'] = '5'
    try {
      expect(resolveMaxWorkers('win32', 26, 128, 0)).toBe(5)
    } finally {
      if (previous === undefined) delete process.env['TOKEN_GOAT_TEST_MAX_WORKERS']
      else process.env['TOKEN_GOAT_TEST_MAX_WORKERS'] = previous
    }
  })
})

describe('idleForRun', () => {
  it('does not narrow a CI run, where a sample taken during the job setup reads busy', () => {
    expect(idleForRun({ CI: 'true' }, 1)).toBeUndefined()
    // the 4-vCPU linux shape with a 1-core sample: narrowed to 1 locally, the width 6 on CI
    expect(resolveMaxWorkers('linux', 4, 16, idleForRun({ CI: 'true' }, 1))).toBe(4)
  })

  it('keeps the idle narrowing on a local run, with or without an empty CI variable', () => {
    expect(idleForRun({}, 1)).toBe(1)
    expect(idleForRun({ CI: '' }, 1)).toBe(1)
    expect(resolveMaxWorkers('linux', 4, 16, idleForRun({}, 1))).toBe(1)
  })
})

describe('idleCpuCount', () => {
  const core = (user: number, idle: number) => ({ times: { user, nice: 0, sys: 0, idle, irq: 0 } })

  it('sums each core idle fraction over the ticks that elapsed', () => {
    // core 0: 100 ticks, 25 idle = 0.25; core 1: 200 ticks, 200 idle = 1.0; mean 0.625 over 2 cores = 1.25 cores
    expect(idleCpuCount([core(0, 0), core(0, 0)], [core(75, 25), core(0, 200)])).toBeCloseTo(1.25, 10)
  })

  it('counts a core that did not tick as no information, not as idle', () => {
    // only core 0 ticked (50 of 100 idle = 0.5); mean 0.5 over 2 cores = 1
    expect(idleCpuCount([core(0, 0), core(7, 7)], [core(50, 50), core(7, 7)])).toBeCloseTo(1, 10)
  })

  it('returns undefined when nothing ticked or the snapshots do not pair', () => {
    expect(idleCpuCount([core(1, 1)], [core(1, 1)])).toBeUndefined()
    expect(idleCpuCount([], [])).toBeUndefined()
    expect(idleCpuCount([core(0, 0)], [core(1, 1), core(1, 1)])).toBeUndefined()
  })

  it('samples a real machine into a count between 0 and its core count', () => {
    const idle = sampleIdleCpus(() => os.cpus(), 20)
    if (idle === undefined) throw new Error('sampleIdleCpus returned no sample for the real machine')
    expect(idle).toBeGreaterThanOrEqual(0)
    expect(idle).toBeLessThanOrEqual(os.cpus().length)
  })
})

// Provenance: HAND-DERIVED. 16 cores gain 16 ticks per window, so n fully idle cores read as n.
describe('sampleIdleCpus takes the median of its windows', () => {
  const CORES = 16
  const TICKS = 16
  // Frame k: cumulative ticks after window k; the first n cores gain idle ticks, the rest user ticks.
  const scriptedReads = (idleCoresPerWindow: number[]) => {
    let cores = Array.from({ length: CORES }, () => ({ user: 0, nice: 0, sys: 0, idle: 0, irq: 0 }))
    const frames = [cores.map((times) => ({ times: { ...times } }))]
    for (const idleCores of idleCoresPerWindow) {
      cores = cores.map((times, i) =>
        i < idleCores ? { ...times, idle: times.idle + TICKS } : { ...times, user: times.user + TICKS },
      )
      frames.push(cores.map((times) => ({ times: { ...times } })))
    }
    let next = 0
    return () => {
      const frame = frames[next]
      if (frame === undefined) throw new Error('scripted reads exhausted')
      next += 1
      return frame
    }
  }

  // The old single-sample code reads only the first window, so a spike there is what it sees.
  it('ignores a busy spike in the first window', () => {
    expect(sampleIdleCpus(scriptedReads([2, 16, 16]), 0)).toBe(16)
  })

  it('ignores a busy spike in the middle window', () => {
    expect(sampleIdleCpus(scriptedReads([16, 2, 16]), 0)).toBe(16)
  })

  it('takes the median of the window counts, not their mean', () => {
    expect(medianIdleCpus([16, 2, 16])).toBe(16)
    expect(medianIdleCpus([undefined, 4, 8, 20])).toBe(8)
    expect(medianIdleCpus([4, 8, 20, 40])).toBe(14)
    expect(medianIdleCpus([undefined, undefined])).toBeUndefined()
  })
})

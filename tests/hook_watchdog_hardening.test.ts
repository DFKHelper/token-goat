// HAND-DERIVED: the deadlines, EAGAIN counts and harness argv below are written by hand from the timer limit (2^31 - 1 ms), the stdout EAGAIN failure mode and the --harness spelling, not copied from the implementation.
import type { EventEmitter } from 'node:events'
import type * as workerThreads from 'node:worker_threads'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { workers, terminations } = vi.hoisted(() => ({
  workers: [] as EventEmitter[],
  terminations: [] as unknown[],
}))

vi.mock('node:worker_threads', async (importOriginal) => {
  const actual = await importOriginal<typeof workerThreads>()
  class RecordingWorker extends actual.Worker {
    constructor(...args: ConstructorParameters<typeof actual.Worker>) {
      super(...args)
      workers.push(this)
    }
    override terminate(): Promise<number> {
      terminations.push(this)
      return super.terminate()
    }
  }
  return { ...actual, Worker: RecordingWorker }
})

vi.mock('../src/stats.js', () => ({ recordStat: vi.fn() }))

import { hookHarnessFlag } from '../src/cli.js'
import { hookBudgetMs } from '../src/hook_budget.js'
import { recordStat } from '../src/stats.js'
import {
  WATCHDOG_SOURCE,
  armHookWatchdog,
  currentHookWatchdog,
  resetHookWatchdog,
  watchdogDelayMs,
} from '../src/hook_watchdog.js'

const NOW = 1_700_000_000_000
const FAR_DEADLINE_ENV = { TOKEN_GOAT_HOOK_DEADLINE_AT: String(Date.now() + 60_000) }
const TIMER_LIMIT_MS = 2_147_483_647

beforeEach(() => {
  workers.length = 0
  terminations.length = 0
  vi.mocked(recordStat).mockClear()
  resetHookWatchdog()
})

afterEach(() => {
  resetHookWatchdog()
})

describe('resetHookWatchdog ends the worker it forgets', () => {
  it('a reset after arming terminates the armed worker and forgets it', () => {
    const armed = armHookWatchdog({ env: FAR_DEADLINE_ENV })
    expect(armed).toBeDefined()
    const worker = workers.at(-1)
    resetHookWatchdog()
    expect(terminations).toContain(worker)
    expect(currentHookWatchdog()).toBeUndefined()
  })
})

describe('the watchdog deadline stays under the timer limit', () => {
  it('a 15-digit deadline is clamped to the setTimeout maximum instead of firing at once', () => {
    expect(watchdogDelayMs({ TOKEN_GOAT_HOOK_DEADLINE_AT: '999999999999999' }, NOW)).toBe(TIMER_LIMIT_MS)
  })

  it('a deadline inside the limit keeps the margin-adjusted delay', () => {
    expect(watchdogDelayMs({ TOKEN_GOAT_HOOK_DEADLINE_AT: String(NOW + 10_000) }, NOW)).toBe(9_800)
  })
})

describe('the watchdog timer runs to the absolute deadline, not an arm-time delay', () => {
  it('a deadline 1.5 s away ends the hook near then, though the arm call saw a clock 10 s behind', async () => {
    const realNow = Date.now()
    armHookWatchdog({ env: { TOKEN_GOAT_HOOK_DEADLINE_AT: String(realNow + 1_500) }, now: () => realNow - 10_000 })
    const worker = workers.at(-1)!
    const exited = new Promise<number>((resolve) => worker.once('exit', () => resolve(Date.now())))
    currentHookWatchdog()!.claimAnswer()
    currentHookWatchdog()!.markFlushed()
    const endedAt = await exited
    expect(endedAt - realNow, 'the worker ends at the deadline less its margin, not 11.3 s later').toBeLessThan(5_000)
  }, 20_000)
})

describe('a worker that fails after arming is recorded', () => {
  it('an error event from the armed worker is recorded with its message', () => {
    armHookWatchdog({ env: FAR_DEADLINE_ENV })
    workers.at(-1)!.emit('error', new Error('worker boot failed'))
    expect(recordStat).toHaveBeenCalledWith('hook_watchdog_worker_error', 0, 0, undefined, 'worker boot failed')
  })
})

describe('the worker writes {} before its kill, through EAGAIN', () => {
  // Runs the shipped worker source with stdout refusing the first `eagainCount` writes, and returns its events in order.
  async function runWatchdogWorker(eagainCount: number): Promise<string[]> {
    const actual = await vi.importActual<typeof workerThreads>('node:worker_threads')
    const script = `
const { parentPort } = require('node:worker_threads')
const fsMod = require('node:fs')
const realWait = Atomics.wait
let attempts = 0
fsMod.writeSync = (fd, text) => {
  attempts++
  if (attempts <= ${eagainCount}) { const e = new Error('EAGAIN'); e.code = 'EAGAIN'; throw e }
  parentPort.postMessage('wrote')
  return text.length
}
Atomics.wait = (...args) => { parentPort.postMessage('paused'); return realWait(...args) }
process.kill = (pid, signal) => { parentPort.postMessage('killed ' + signal) }
${WATCHDOG_SOURCE}`
    const flag = new SharedArrayBuffer(4)
    const worker = new actual.Worker(script, { eval: true, execArgv: [], workerData: { flag, firesAt: Date.now() + 1 } })
    const events: string[] = []
    await new Promise<void>((resolve) => {
      worker.on('message', (m: unknown) => {
        events.push(String(m))
        if (String(m).startsWith('killed')) resolve()
      })
      worker.on('exit', () => resolve())
    })
    await worker.terminate().catch(() => undefined)
    return events
  }

  it('a first write that lands writes {} and kills, with no pause', async () => {
    expect(await runWatchdogWorker(0)).toEqual(['wrote', 'killed SIGKILL'])
  })

  it('fifty EAGAIN refusals still lead to {} being written before the kill', async () => {
    const events = await runWatchdogWorker(50)
    expect(events).toContain('wrote')
    expect(events.indexOf('wrote')).toBeLessThan(events.indexOf('killed SIGKILL'))
    expect(events).toContain('paused')
  })
})

describe('the --harness value is never another flag', () => {
  it('takes the harness name that follows --harness', () => {
    expect(hookHarnessFlag(['hook', 'pre_tool_use', '--harness', 'claudecode'])).toBe('claudecode')
  })

  it('takes the value of --harness=<name>', () => {
    expect(hookHarnessFlag(['hook', 'pre_tool_use', '--harness=codex'])).toBe('codex')
  })

  it('takes no value when the next token is a flag', () => {
    expect(hookHarnessFlag(['hook', '--harness', '--event', 'X'])).toBeUndefined()
  })

  it('takes no value when --harness is the last token', () => {
    expect(hookHarnessFlag(['hook', 'pre_tool_use', '--harness'])).toBeUndefined()
  })
})

// HAND-DERIVED: caps of 20 s (claudecode) and 45 s (copilot), less the 1 s watchdog margin, 1 s uptime and 1 s reply.
describe('an armed watchdog gives a hook its budget', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it.each([
    ['claudecode', 17_000],
    ['copilot', 42_000],
  ] as const)('%s has its own budget, forgotten on reset', (harness, budget) => {
    vi.spyOn(process, 'uptime').mockReturnValue(1)
    // In the future, so the real worker cannot fire during the row.
    const armAt = Date.now() + 3_600_000
    expect(armHookWatchdog({ env: {}, harness, now: () => armAt })).toBeDefined()
    expect(hookBudgetMs(armAt, {})).toBe(budget)
    resetHookWatchdog()
    expect(hookBudgetMs(armAt, {})).toBeUndefined()
  })
})

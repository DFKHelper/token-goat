/** The stats surfaces print the lock holders from lock-holders.log; summarize() never opens that log. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { runStats } from '../src/cli_stats.js'
import { dataDirForHome } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { LOCK_HOLDER_LOG_NAME, readLockHolderSummary } from '../src/db_write_marks.js'
import { renderHookLatencyStats } from '../src/hook_latency.js'
import { clearModuleCaches } from '../src/reset.js'
import { getGlobalDb, recordStat, summarize } from '../src/stats.js'
import { removeTree } from './helpers/remove_tree.js'

type NodeFs = typeof fs

// Reads of the lock-holder log by any module under test, counted at call time; probes are stat, exists and open calls on it.
const logOpens = vi.hoisted(() => ({ file: '', count: 0, probes: 0 }))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<NodeFs>()
  const onLog = (p: unknown): boolean => logOpens.file !== '' && String(p).endsWith(logOpens.file)
  return {
    ...actual,
    default: actual,
    readFileSync: (p: Parameters<typeof actual.readFileSync>[0], ...rest: unknown[]) => {
      if (onLog(p)) logOpens.count++
      return (actual.readFileSync as (...a: unknown[]) => unknown)(p, ...rest)
    },
    statSync: (p: Parameters<typeof actual.statSync>[0], ...rest: unknown[]) => {
      if (onLog(p)) logOpens.probes++
      return (actual.statSync as (...a: unknown[]) => unknown)(p, ...rest)
    },
    existsSync: (p: Parameters<typeof actual.existsSync>[0]) => {
      if (onLog(p)) logOpens.probes++
      return actual.existsSync(p)
    },
    openSync: (p: Parameters<typeof actual.openSync>[0], ...rest: unknown[]) => {
      if (onLog(p)) logOpens.probes++
      return (actual.openSync as (...a: unknown[]) => unknown)(p, ...rest)
    },
  }
})

logOpens.file = LOCK_HOLDER_LOG_NAME

let home: string

const HOLDER_LINE = 'Stats write lock holders (last 30 days, 2 failed writes): maintenance 2, worker 1'

// Provenance: HAND-DERIVED from the row shape recordLockHolders writes (src/db_write_marks.ts).
function plantLog(): void {
  const now = Date.now()
  const rows = [
    { ts: now - 1000, kind: 'read_replacement', holders: ['maintenance'] },
    { ts: now - 2000, kind: 'hook:pre_tool_use', holders: ['maintenance', 'worker'] },
  ]
  fs.writeFileSync(path.join(dataDirForHome(home), LOCK_HOLDER_LOG_NAME), rows.map((r) => `${JSON.stringify(r)}\n`).join(''))
}

function printed(run: () => void): string {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  const isTty = process.stdout.isTTY
  Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true })
  try {
    run()
    return log.mock.calls.map((args) => args.join(' ')).join('\n')
  } finally {
    Object.defineProperty(process.stdout, 'isTTY', { value: isTty, configurable: true })
    log.mockRestore()
  }
}

// Parses the one JSON document the JSON view writes to stdout.
function runJson(): Record<string, unknown> {
  const writes: string[] = []
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    writes.push(String(chunk))
    return true
  })
  try {
    runStats({ homeDir: home, windowDays: 30, json: true })
  } finally {
    spy.mockRestore()
  }
  return JSON.parse(writes.join('')) as Record<string, unknown>
}

beforeEach(() => {
  clearModuleCaches()
  logOpens.count = 0
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-lock-holders-surface-'))
  recordStat('read_replacement', 400, 100, getGlobalDb(home), 'one real stat so the totals view renders')
})

afterEach(() => {
  closeAllDbs()
  removeTree(home)
})

describe('the stats surfaces and lock-holders.log', () => {
  it('prints the holder breakdown under the totals when the log has failures in the window', () => {
    plantLog()

    const out = printed(() => runStats({ homeDir: home, windowDays: 30, full: true }))

    expect(out).toContain(HOLDER_LINE)
  })

  it('prints no holder line when the log is absent', () => {
    const out = printed(() => runStats({ homeDir: home, windowDays: 30, full: true }))

    expect(out).not.toContain('lock holders')
  })

  it('prints no holder line when every logged failure is older than the window', () => {
    const old = { ts: Date.now() - 40 * 24 * 60 * 60 * 1000, kind: 'read_replacement', holders: ['maintenance'] }
    fs.writeFileSync(path.join(dataDirForHome(home), LOCK_HOLDER_LOG_NAME), `${JSON.stringify(old)}\n`)

    const out = printed(() => runStats({ homeDir: home, windowDays: 30, full: true }))

    expect(out).not.toContain('lock holders')
  })

  it('carries the summary in the JSON payload, and null when there is nothing to report', () => {
    expect(runJson()['lock_holders']).toBeNull()

    plantLog()
    logOpens.count = 0

    expect(runJson()['lock_holders']).toEqual({
      failures: 2,
      by_holder: { maintenance: 2, worker: 1 },
      count_is_lower_bound: false,
      unreadable_reason: null,
    })
    expect(logOpens.count).toBe(1)
  })

  it('summarize() does not open the lock-holder log', () => {
    plantLog()
    logOpens.count = 0
    logOpens.probes = 0

    const summary = summarize(30, undefined, home)

    expect(logOpens.count).toBe(0)
    expect(logOpens.probes).toBe(0)
    expect(summary.lock_holders).toBeNull()
  })

  it('readLockHolderSummary reads the planted log, so the count above can see a read', () => {
    plantLog()
    logOpens.count = 0

    expect(readLockHolderSummary(home, 30)?.failures).toBe(2)
    expect(logOpens.count).toBeGreaterThan(0)
  })

  it('the probe counter sees a stat of the planted log, so the zero in the summarize case is a real zero', () => {
    plantLog()
    logOpens.probes = 0

    fs.statSync(path.join(dataDirForHome(home), LOCK_HOLDER_LOG_NAME))

    expect(logOpens.probes).toBeGreaterThan(0)
  })

  it.each([
    { label: 'bare', extra: {} },
    { label: '--short', extra: { short: true } },
    { label: '--full', extra: { full: true } },
  ])('$label prints the holder line from one read of the log', ({ extra }) => {
    plantLog()
    logOpens.count = 0

    const out = printed(() => runStats({ homeDir: home, windowDays: 30, ...extra }))

    expect(logOpens.count).toBe(1)
    expect(out).toContain(HOLDER_LINE)
  })

  it('prints the holder breakdown in the hook view too', () => {
    plantLog()

    const out = printed(() => renderHookLatencyStats(getGlobalDb(home), home))

    expect(out).toMatch(/Stats write lock holders \(last \d+ days, 2 failed writes\): maintenance 2, worker 1/)
  })
})

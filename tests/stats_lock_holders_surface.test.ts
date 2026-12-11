/** The stats surfaces print what lock-holders.log holds: `stats`, `stats --json` and `stats --hooks`, and print nothing extra when the log has no failure in the window. Provenance: the log rows are HAND-DERIVED from the `{ts, kind, holders}` line recordLockHolders writes (src/db_write_marks.ts); the printed text is asserted against the strings lockHoldersLine builds, quoted here, never read back from the function. Each row counts lines of output; none waits on a clock. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { statsJsonPayload } from '../src/cli_stats.js'
import { dataDirForHome } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { LOCK_HOLDER_LOG_NAME } from '../src/db_write_marks.js'
import { renderHookLatencyStats } from '../src/hook_latency.js'
import { clearModuleCaches } from '../src/reset.js'
import { getGlobalDb, recordStat, summarize } from '../src/stats.js'
import { renderStats } from '../src/stats_report.js'

let home: string

const HOLDER_LINE = 'Stats write lock holders (last 30 days, 2 failed writes): maintenance 2, worker 1'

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

beforeEach(() => {
  clearModuleCaches()
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-lock-holders-surface-'))
  recordStat('read_replacement', 400, 100, getGlobalDb(home), 'one real stat so the totals view renders')
})

afterEach(() => {
  closeAllDbs()
  fs.rmSync(home, { recursive: true, force: true })
})

describe('the stats surfaces and lock-holders.log', () => {
  it('prints the holder breakdown under the totals when the log has failures in the window', () => {
    plantLog()

    const out = printed(() => renderStats({ windowDays: 30, homeDir: home }))

    expect(out).toContain(HOLDER_LINE)
  })

  it('prints no holder line when the log is absent', () => {
    const out = printed(() => renderStats({ windowDays: 30, homeDir: home }))

    expect(out).not.toContain('lock holders')
  })

  it('prints no holder line when every logged failure is older than the window', () => {
    const old = { ts: Date.now() - 40 * 24 * 60 * 60 * 1000, kind: 'read_replacement', holders: ['maintenance'] }
    fs.writeFileSync(path.join(dataDirForHome(home), LOCK_HOLDER_LOG_NAME), `${JSON.stringify(old)}\n`)

    const out = printed(() => renderStats({ windowDays: 30, homeDir: home }))

    expect(out).not.toContain('lock holders')
  })

  it('carries the summary in the JSON payload, and null when there is nothing to report', () => {
    expect(statsJsonPayload(summarize(30, undefined, home))['lock_holders']).toBeNull()

    plantLog()

    expect(statsJsonPayload(summarize(30, undefined, home))['lock_holders']).toEqual({
      failures: 2,
      by_holder: { maintenance: 2, worker: 1 },
      count_is_lower_bound: false,
      unreadable_reason: null,
    })
  })

  it('prints the holder breakdown in the hook view too', () => {
    plantLog()

    const out = printed(() => renderHookLatencyStats(getGlobalDb(home), home))

    expect(out).toMatch(/Stats write lock holders \(last \d+ days, 2 failed writes\): maintenance 2, worker 1/)
  })
})

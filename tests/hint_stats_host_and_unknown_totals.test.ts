import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { runHintStatsCommand } from '../src/cli_hint_stats.js'
import { logHintEmission, resetHintStats } from '../src/hint_stats.js'
import { getHintStatsSummary, getHintStatsTotals } from '../src/hint_stats_read.js'

import { getGlobalDb, recordStat } from '../src/stats.js'
import { clearModuleCaches } from '../src/reset.js'

// HAND-DERIVED: rows are written through the production logHintEmission under a forced host name (TOKEN_GOAT_HARNESS_OVERRIDE, read by detectHarness); the expected host names are the values the test set, not read from the code under test.

function captureStdout(fn: () => void): string {
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  try {
    fn()
    return spy.mock.calls.map((c) => String(c[0])).join('')
  } finally {
    spy.mockRestore()
  }
}

function asHost(host: string, fn: () => void): void {
  vi.stubEnv('TOKEN_GOAT_HARNESS_OVERRIDE', host)
  clearModuleCaches()
  try {
    fn()
  } finally {
    vi.unstubAllEnvs()
    clearModuleCaches()
  }
}

function nonce(): string {
  return `hh${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
}

beforeEach(() => {
  clearModuleCaches()
  resetHintStats()
})

afterEach(() => {
  vi.unstubAllEnvs()
  resetHintStats()
  clearModuleCaches()
})

describe('hint-stats names the host its rows cover', () => {
  it('rows for another host only: names that host instead of the "none recorded" line', () => {
    asHost('codex', () => logHintEmission('bash_redirect', nonce(), null, false, 10))
    let text = ''
    asHost('claudecode', () => {
      text = captureStdout(() => runHintStatsCommand())
    })
    expect(text).toContain('Host: claudecode')
    expect(text).not.toContain('No hint emissions recorded yet')
    expect(text).toContain('codex')
    expect(text).toMatch(/other hosts?/)
  })

  it('rows for both hosts: names this host and lists no "none recorded" line', () => {
    asHost('codex', () => logHintEmission('bash_redirect', nonce(), null, false, 10))
    asHost('claudecode', () => logHintEmission('bash_redirect', nonce(), null, false, 10))
    let text = ''
    asHost('claudecode', () => {
      text = captureStdout(() => runHintStatsCommand())
    })
    expect(text).toContain('Host: claudecode')
    expect(text).not.toContain('No hint emissions recorded yet')
  })

  it('no rows at all keeps the present line and still names the host', () => {
    let text = ''
    asHost('claudecode', () => {
      text = captureStdout(() => runHintStatsCommand())
    })
    expect(text).toContain('No hint emissions recorded yet')
    expect(text).toContain('Host: claudecode')
  })

  it('JSON keeps the bare row array and every row carries the host', () => {
    asHost('codex', () => logHintEmission('bash_redirect', nonce(), null, false, 10))
    let json: unknown
    asHost('claudecode', () => {
      json = JSON.parse(captureStdout(() => runHintStatsCommand({ json: true })))
    })
    expect(Array.isArray(json)).toBe(true)
    for (const r of json as Array<{ harness: string }>) expect(r.harness).toBe('claudecode')
  })

  it('the per-host counts stay per host', () => {
    asHost('codex', () => logHintEmission('bash_redirect', nonce(), null, false, 10))
    asHost('claudecode', () => {
      const r = getHintStatsSummary().find((x) => x.category === 'bash_redirect')
      expect((r?.emitted ?? 0) + (r?.pending ?? 0) + (r?.unobservable ?? 0)).toBe(0)
    })
  })
})

describe('getHintStatsTotals when the stats totals are unknown', () => {
  it('returns null saved bytes with the reason, never a zero', () => {
    recordStat('session_hint', 1000, 0)
    const db = getGlobalDb()
    db.exec('ALTER TABLE stats_daily_rollup RENAME TO stats_daily_rollup_kept; CREATE TABLE stats_daily_rollup (day TEXT, kind TEXT)')
    try {
      const totals = getHintStatsTotals()
      expect(totals.savedBytes).toBeNull()
      expect(totals.savedUnknownReason).toContain('stats_daily_rollup could not be read')
      const text = captureStdout(() => runHintStatsCommand())
      expect(text).toContain('saved-bytes=unknown')
    } finally {
      db.exec('DROP TABLE stats_daily_rollup; ALTER TABLE stats_daily_rollup_kept RENAME TO stats_daily_rollup')
    }
  })

  it('a readable ledger keeps the number', () => {
    recordStat('session_hint', 1000, 0)
    const totals = getHintStatsTotals()
    expect(typeof totals.savedBytes).toBe('number')
    expect(totals.savedBytes).toBeGreaterThan(0)
    expect(totals.savedUnknownReason).toBeUndefined()
  })
})

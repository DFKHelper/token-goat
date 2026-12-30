// Provenance: HAND-DERIVED. Hook rows are kept HOOK_STATS_RETENTION_DAYS days (src/stats.ts pruneHookStats); each fixture row is one hook call, so the expected count is the number inserted.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { statsJsonPayload } from '../src/cli_stats.js'
import { dataDirForHome } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { clearModuleCaches } from '../src/reset.js'
import Database from '../src/sqlite_driver.js'
import { GLOBAL_SCHEMA_SQL, HOOK_STATS_RETENTION_DAYS, summarize } from '../src/stats.js'
import { _buildStatsDataForTest, renderShortStats, renderStats } from '../src/stats_report.js'
import { stripAnsiEscapes } from '../src/render/ansi.js'
import { renderStats as renderRichStats } from '../src/render/stats_renderer.js'

const COUNTED = `last ${HOOK_STATS_RETENTION_DAYS} days`

function seededHome(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hook-days-'))
  const dataDir = dataDirForHome(home)
  fs.mkdirSync(dataDir, { recursive: true })
  const db = new Database(path.join(dataDir, 'global.db'))
  db.exec(GLOBAL_SCHEMA_SQL)
  const now = Math.floor(Date.now() / 1000)
  const stmt = db.prepare("INSERT INTO stats (ts, kind, bytes_saved, tokens_saved, detail, harness) VALUES (?, ?, ?, ?, NULL, 'claudecode')")
  stmt.run(now, 'read_replacement', 400, 100)
  for (let i = 0; i < 3; i++) stmt.run(now, 'hook:pre_tool_use', 0, 0)
  db.close()
  return home
}

function capture(run: () => void): string {
  let output = ''
  const originalLog = console.log
  const originalIsTty = process.stdout.isTTY
  const originalForce = process.env['FORCE_COLOR']
  Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true })
  delete process.env['FORCE_COLOR']
  console.log = (msg: string) => {
    output += msg + '\n'
  }
  try {
    run()
  } finally {
    console.log = originalLog
    Object.defineProperty(process.stdout, 'isTTY', { value: originalIsTty, configurable: true })
    if (originalForce === undefined) delete process.env['FORCE_COLOR']
    else process.env['FORCE_COLOR'] = originalForce
  }
  return output
}

describe('hook calls say the days they count', () => {
  let home = ''

  beforeEach(() => {
    clearModuleCaches()
    home = seededHome()
  })

  afterEach(() => {
    closeAllDbs()
    clearModuleCaches()
    fs.rmSync(home, { recursive: true, force: true })
  })

  const WIDER = [30, 0]

  for (const windowDays of WIDER) {
    it(`labels the plain totals for a window of ${windowDays} days`, () => {
      const out = capture(() => renderStats({ windowDays, homeDir: home }))
      expect(out).toMatch(/^Hook calls:\s+3$/m)
      expect(out).toMatch(new RegExp(`^Hook window:\\s+${COUNTED}`, 'm'))
    })

    it(`labels the short totals for a window of ${windowDays} days`, () => {
      const out = capture(() => renderShortStats({ windowDays, homeDir: home }))
      expect(out).toMatch(/^Hook calls:\s+3$/m)
      expect(out).toMatch(new RegExp(`^Hook window:\\s+${COUNTED}`, 'm'))
    })

    it(`labels the rich view for a window of ${windowDays} days`, () => {
      const rendered = stripAnsiEscapes(renderRichStats(_buildStatsDataForTest(summarize(windowDays, undefined, home), windowDays)))
      expect(rendered).toContain(`Hook calls  3 (${COUNTED})`)
    })

    it(`keeps hook_calls and adds the days counted to the JSON for a window of ${windowDays} days`, () => {
      const payload = statsJsonPayload(summarize(windowDays, undefined, home))
      expect(payload['hook_calls']).toBe(3)
      expect(payload['hook_calls_days_counted']).toBe(HOOK_STATS_RETENTION_DAYS)
    })
  }

  for (const windowDays of [HOOK_STATS_RETENTION_DAYS, 3]) {
    it(`prints a window of ${windowDays} days, within the kept days, as before`, () => {
      const plain = capture(() => renderStats({ windowDays, homeDir: home }))
      expect(plain).toMatch(/^Hook calls:\s+3$/m)
      expect(plain).not.toContain('Hook window')
      const short = capture(() => renderShortStats({ windowDays, homeDir: home }))
      expect(short).not.toContain('Hook window')
      const rendered = stripAnsiEscapes(renderRichStats(_buildStatsDataForTest(summarize(windowDays, undefined, home), windowDays)))
      expect(rendered).toMatch(/Hook calls\s+3\s*$/m)
      expect(rendered).not.toContain('(last')
      const payload = statsJsonPayload(summarize(windowDays, undefined, home))
      expect(payload['hook_calls']).toBe(3)
      expect(payload['hook_calls_days_counted']).toBe(windowDays)
    })
  }
})

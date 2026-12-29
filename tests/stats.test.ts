import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as path from 'node:path'
import * as fs from 'node:fs'
import * as os from 'node:os'
import { randomUUID } from 'node:crypto'
import Database, { type SqliteDatabase } from '../src/sqlite_driver.js'
import { closeAllDbs, getDb } from '../src/db.js'
import { LOCK_HOLDER_LOG_NAME } from '../src/db_write_marks.js'
import { dataDir, dataDirForHome, globalDbPath } from '../src/constants.js'
import type { HookEvent } from '../src/hook_registry.js'
import { readUnmappedInputKeys, recordUnmappedPathKeys } from '../src/input_key_drift.js'
import {
  getGlobalDb,
  UNMAPPED_TOOL_RETENTION_DAYS,
  summarize,
  claimFirstSavingsReceipt,
  kindToSource,
  recordStat,
  toLocalDateKey,
  formatLocalTimestamp,
  SOURCE_IMAGE,
  SOURCE_HINT,
  SOURCE_READ,
  SOURCE_BASH,
  SOURCE_WEB,
  SOURCE_MCP,
  SOURCE_SKILL,
  SOURCE_CONTENT,
  SOURCE_OTHER,
  GLOBAL_SCHEMA_SQL,
  HARNESS_UNRECORDED,
  PRICING_VERSION_UNRECORDED,
  rollupAndPruneStats,
  pruneTestIsolationLeakRows,
  maybeRunStatsMaintenance,
  withTelemetryWriteDb,
} from '../src/stats.js'
import { renderStats as _renderStats, renderShortStats as _renderShortStats, _useRichStats } from '../src/stats_report.js'

/** A `stats` table standing on production's own DDL rather than a copy of it. `GLOBAL_SCHEMA_SQL` is exported for exactly this, and its comment says why: a restated schema drifts from the real one silently, and a test running against a schema production no longer has proves nothing. This file used to restate it twenty-three times. */
function openStatsDb(dbPath: string): Database {
  const db = new Database(dbPath)
  db.exec(GLOBAL_SCHEMA_SQL)
  return db
}

/** A throwaway HOME with the platform's real data directory created inside it, plus the `global.db` path `--home-dir` will look for there. The layout comes from `dataDirForHome` instead of being spelled out per platform. That branch has been hand-copied and left to drift once already (see tests/constants.test.ts, which pins the layout), and tests/content_store.test.ts records what the copy costs: hardcoding the win32 shape passes on Windows and leaves every stat assertion reading zero on macOS and Linux. */
function makeStatsHome(prefix: string): { customHome: string; dbPath: string } {
  const customHome = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const homeDataDir = dataDirForHome(customHome)
  fs.mkdirSync(homeDataDir, { recursive: true })
  return { customHome, dbPath: path.join(homeDataDir, 'global.db') }
}

// Shared with both the predicate test and the wiring test below: the measured 2026-06-03..06-22 test-isolation leak window (1780406895..1782119331), see pruneTestIsolationLeakRows's doc comment.
const windowTs = 1780406895 + 1000 // inside the measured leak window
const outsideWindowTs = 1782119331 + 86400 // one day past the window's end

describe('stats', () => {
  let tempDir: string

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-test-'))
  })

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  describe('toLocalDateKey / formatLocalTimestamp', () => {
    const originalTz = process.env['TZ']

    afterEach(() => {
      if (originalTz === undefined) delete process.env['TZ']
      else process.env['TZ'] = originalTz
    })

    it('renders the local calendar day, not the UTC day, near a UTC day-boundary crossing', () => {
      process.env['TZ'] = 'Etc/GMT+5' // fixed UTC-5, no DST
      const d = new Date(Date.UTC(2026, 0, 16, 3, 0, 0)) // 2026-01-15T22:00:00 local
      expect(toLocalDateKey(d)).toBe('2026-01-15')
    })

    it('renders local wall-clock time in formatLocalTimestamp, matching toLocalDateKey plus HH:MM:SS', () => {
      process.env['TZ'] = 'Etc/GMT+5'
      const d = new Date(Date.UTC(2026, 0, 16, 3, 30, 15))
      expect(formatLocalTimestamp(d)).toBe('2026-01-15T22:30:15')
    })
  })

  describe('kindToSource', () => {
    it('maps known kinds to their source', () => {
      expect(kindToSource('image_shrink')).toBe(SOURCE_IMAGE)
      expect(kindToSource('session_hint')).toBe(SOURCE_HINT)
      expect(kindToSource('read_replacement')).toBe(SOURCE_READ)
      expect(kindToSource('diff_hint')).toBe(SOURCE_HINT)
    })

    // hint_stats.ts's savedBytes reads by_source[SOURCE_HINT] wholesale, so any real-savings kind misfiled under SOURCE_HINT silently inflates the hint ledger's net benefit with bytes no hint produced. grep:fold is a lossless rewrite with real bytes removed, not an advisory, so it must classify as content -- same distinction agent_report_compact already documents against its advisory session_hint sibling.
    it('classifies grep:fold as content, not hint, so it cannot inflate the hint ledger', () => {
      expect(kindToSource('grep:fold')).toBe(SOURCE_CONTENT)
      expect(kindToSource('grep:fold')).not.toBe(SOURCE_HINT)
      // The advisory sibling stays a hint -- this fix must not drag it along.
      expect(kindToSource('grep_dedup_hint')).toBe(SOURCE_HINT)
    })

    it('classifies glob:fold as content, not hint', () => {
      expect(kindToSource('glob:fold')).toBe(SOURCE_CONTENT)
      expect(kindToSource('glob:fold')).not.toBe(SOURCE_HINT)
    })

    it('maps overhead kinds to their base source', () => {
      expect(kindToSource('image_shrink_overhead')).toBe(SOURCE_IMAGE)
      expect(kindToSource('session_hint_overhead')).toBe(SOURCE_HINT)
    })

    it('maps prefix-based kinds', () => {
      expect(kindToSource('bash_compress:filter')).toBe(SOURCE_BASH)
      expect(kindToSource('webfetch:output')).toBe(SOURCE_WEB)
      expect(kindToSource('mcp:read')).toBe(SOURCE_MCP)
      expect(kindToSource('skill_body:compact')).toBe(SOURCE_SKILL)
    })

    it('falls back to SOURCE_OTHER for unknown kinds', () => {
      expect(kindToSource('unknown_kind')).toBe(SOURCE_OTHER)
      expect(kindToSource('future_kind_v2')).toBe(SOURCE_OTHER)
    })

    it('maps the large-file-hint and read-count-deny lifecycle kinds to SOURCE_HINT, not SOURCE_OTHER', () => {
      expect(kindToSource('large_file_hint_followed')).toBe(SOURCE_HINT)
      expect(kindToSource('large_file_hint_ignored')).toBe(SOURCE_HINT)
      expect(kindToSource('read_count_deny')).toBe(SOURCE_HINT)
    })

    it('maps the imports kind to SOURCE_READ, mirroring its exports sibling', () => {
      expect(kindToSource('exports')).toBe(SOURCE_READ)
      expect(kindToSource('imports')).toBe(SOURCE_READ)
    })

    it('maps the dep_docs kind to SOURCE_READ (regression: dep-docs recordStat calls existed but this kind was never registered)', () => {
      expect(kindToSource('dep_docs')).toBe(SOURCE_READ)
    })
  })

  describe('summarize', () => {
    it('returns empty summary when no stats exist', () => {
      const dbPath = path.join(tempDir, 'test.db')
      const db = openStatsDb(dbPath)

      const summary = summarize(30, db)
      db.close()

      expect(summary.total_events).toBe(0)
      expect(summary.total_bytes_saved).toBe(0)
      expect(summary.total_tokens_saved).toBe(0)
      expect(Object.keys(summary.by_kind)).toHaveLength(0)
    })

    it('aggregates stats by kind', () => {
      const dbPath = path.join(tempDir, 'test.db')
      const db = openStatsDb(dbPath)

      const now = Math.floor(Date.now() / 1000)
      const insert = db.prepare(
        'INSERT INTO stats (ts, kind, tokens_saved, bytes_saved) VALUES (?, ?, ?, ?)',
      )

      insert.run(now, 'image_shrink', 100, 500)
      insert.run(now, 'image_shrink', 150, 750)
      insert.run(now, 'symbol_read', 50, 200)

      const summary = summarize(30, db)
      db.close()

      expect(summary.total_events).toBe(3)
      expect(summary.total_bytes_saved).toBe(1450)
      expect(summary.total_tokens_saved).toBe(300)

      expect(summary.by_kind['image_shrink']).toEqual({
        events: 2,
        bytes_saved: 1250,
        tokens_saved: 250,
      })
      expect(summary.by_kind['symbol_read']).toEqual({
        events: 1,
        bytes_saved: 200,
        tokens_saved: 50,
      })
    })

    it('aggregates stats by source', () => {
      const dbPath = path.join(tempDir, 'test.db')
      const db = openStatsDb(dbPath)

      const now = Math.floor(Date.now() / 1000)
      const insert = db.prepare(
        'INSERT INTO stats (ts, kind, tokens_saved, bytes_saved) VALUES (?, ?, ?, ?)',
      )

      insert.run(now, 'image_shrink', 100, 500)
      insert.run(now, 'session_hint', 50, 200)
      insert.run(now, 'read_replacement', 75, 300)
      insert.run(now, 'grep:fold', 25, 900)

      const summary = summarize(30, db)
      db.close()

      // End-to-end proof of the classification above: a grep:fold row must aggregate into the content bucket and leave the hint bucket at exactly the one session_hint row's totals. If grep:fold were misfiled as a hint, SOURCE_HINT below would read 2 events / 1100 bytes and hint_stats.ts would report savings no hint earned.
      expect(summary.by_source[SOURCE_CONTENT]).toEqual({
        events: 1,
        bytes_saved: 900,
        tokens_saved: 25,
      })

      expect(summary.by_source[SOURCE_IMAGE]).toEqual({
        events: 1,
        bytes_saved: 500,
        tokens_saved: 100,
      })
      expect(summary.by_source[SOURCE_HINT]).toEqual({
        events: 1,
        bytes_saved: 200,
        tokens_saved: 50,
      })
      expect(summary.by_source[SOURCE_READ]).toEqual({
        events: 1,
        bytes_saved: 300,
        tokens_saved: 75,
      })
    })

    it('aggregates stats by day', () => {
      const dbPath = path.join(tempDir, 'test.db')
      const db = openStatsDb(dbPath)

      const now = Math.floor(Date.now() / 1000)
      const yesterday = now - 24 * 60 * 60
      const insert = db.prepare(
        'INSERT INTO stats (ts, kind, tokens_saved, bytes_saved) VALUES (?, ?, ?, ?)',
      )

      insert.run(now, 'image_shrink', 100, 500)
      insert.run(now, 'image_shrink', 50, 250)
      insert.run(yesterday, 'symbol_read', 75, 300)

      const summary = summarize(30, db)
      db.close()

      expect(summary.by_day.length).toBeGreaterThanOrEqual(2)
      const todayRow = summary.by_day.find((row) => row.date.includes(toLocalDateKey(new Date())))
      expect(todayRow).toBeDefined()
      if (todayRow) {
        expect(todayRow.events).toBe(2)
        expect(todayRow.bytes_saved).toBe(750)
        expect(todayRow.tokens_saved).toBe(150)
      }
    })

    it('aggregates raw events across reporting dimensions without counting redactions as tokens', () => {
      const dbPath = path.join(tempDir, 'test.db')
      const db = openStatsDb(dbPath)
      const now = Math.floor(Date.now() / 1000)
      const insert = db.prepare(
        'INSERT INTO stats (ts, kind, tokens_saved, bytes_saved, harness, tg_version) VALUES (?, ?, ?, ?, ?, ?)',
      )

      insert.run(now, 'secret_redacted', 2, 100, 'copilot_cli', '2.1')
      insert.run(now, 'secret_redacted', 3, 200, 'copilot_cli', '2.1')
      insert.run(now, 'image_shrink', 80, 500, null, null)
      insert.run(now, 'image_shrink', 20, 200, '', '')

      const summary = summarize(30, db)
      db.close()

      expect(summary.total_events).toBe(4)
      expect(summary.total_bytes_saved).toBe(1000)
      expect(summary.total_tokens_saved).toBe(100)
      expect(summary.counts['secret_redacted']).toBe(5)
      expect(summary.by_kind['secret_redacted']).toEqual({
        events: 2,
        bytes_saved: 300,
        tokens_saved: 0,
      })
      expect(summary.by_harness['copilot_cli']).toEqual({
        events: 2,
        bytes_saved: 300,
        tokens_saved: 0,
      })
      expect(summary.by_harness[HARNESS_UNRECORDED]).toEqual({
        events: 2,
        bytes_saved: 700,
        tokens_saved: 100,
      })
      expect(summary.by_pricing_version['2.1']).toEqual({
        events: 2,
        bytes_saved: 300,
        tokens_saved: 0,
      })
      expect(summary.by_pricing_version[PRICING_VERSION_UNRECORDED]).toEqual({
        events: 2,
        bytes_saved: 700,
        tokens_saved: 100,
      })
    })

    it('buckets an evening-local timestamp into the local day, not the later UTC day it rolls into', () => {
      const originalTz = process.env['TZ']
      process.env['TZ'] = 'Etc/GMT+12'
      try {
        const ts = Math.floor(Date.UTC(2026, 0, 16, 11, 30, 0) / 1000)

        const dbPath = path.join(tempDir, 'test.db')
        const db = openStatsDb(dbPath)
        db.prepare('INSERT INTO stats (ts, kind, tokens_saved, bytes_saved) VALUES (?, ?, ?, ?)').run(
          ts,
          'image_shrink',
          100,
          500,
        )

        const summary = summarize(0, db)
        db.close()

        const localRow = summary.by_day.find((row) => row.date === '2026-01-15')
        const utcRow = summary.by_day.find((row) => row.date === '2026-01-16')
        expect(localRow).toBeDefined()
        expect(localRow?.events).toBe(1)
        expect(utcRow).toBeUndefined()
      } finally {
        if (originalTz === undefined) delete process.env['TZ']
        else process.env['TZ'] = originalTz
      }
    })

    it('respects windowDays filter', () => {
      const dbPath = path.join(tempDir, 'test.db')
      const db = openStatsDb(dbPath)

      const now = Math.floor(Date.now() / 1000)
      const old = now - 100 * 24 * 60 * 60
      const insert = db.prepare(
        'INSERT INTO stats (ts, kind, tokens_saved, bytes_saved) VALUES (?, ?, ?, ?)',
      )

      insert.run(old, 'image_shrink', 100, 500)
      insert.run(now, 'symbol_read', 50, 200)

      const summary = summarize(30, db)
      db.close()

      expect(summary.total_events).toBe(1)
      expect(summary.by_kind['image_shrink']).toBeUndefined()
      // Pin the real aggregated bucket content instead of just presence, so a regression that aggregated the wrong row into this bucket (still "defined") is caught too.
      expect(summary.by_kind['symbol_read']).toEqual({ events: 1, bytes_saved: 200, tokens_saved: 50 })
    })

    it('aggregates stats by command', () => {
      const dbPath = path.join(tempDir, 'test.db')
      const db = openStatsDb(dbPath)

      const now = Math.floor(Date.now() / 1000)
      const insert = db.prepare(
        'INSERT INTO stats (ts, kind, tokens_saved, bytes_saved) VALUES (?, ?, ?, ?)',
      )

      insert.run(now, 'symbol_lookup', 100, 500)
      insert.run(now, 'read_replacement', 50, 200)
      insert.run(now, 'section_replacement', 75, 300)
      insert.run(now, 'section_read', 25, 100)

      const summary = summarize(30, db)
      db.close()

      const symbolCmd = summary.by_command.find((r) => r.command === 'symbol')
      expect(symbolCmd).toBeDefined()
      if (symbolCmd) {
        expect(symbolCmd.events).toBe(1)
        expect(symbolCmd.tokens_saved).toBe(100)
      }

      const sectionCmd = summary.by_command.find((r) => r.command === 'section')
      expect(sectionCmd).toBeDefined()
      if (sectionCmd) {
        expect(sectionCmd.events).toBe(2)
        expect(sectionCmd.tokens_saved).toBe(100)
        expect(sectionCmd.bytes_saved).toBe(400)
      }
    })

    it('groups imports kind under the imports command bucket, mirroring exports', () => {
      const dbPath = path.join(tempDir, 'test-imports.db')
      const db = openStatsDb(dbPath)

      const now = Math.floor(Date.now() / 1000)
      const insert = db.prepare(
        'INSERT INTO stats (ts, kind, tokens_saved, bytes_saved) VALUES (?, ?, ?, ?)',
      )
      insert.run(now, 'imports', 60, 240)

      const summary = summarize(30, db)
      db.close()

      const importsCmd = summary.by_command.find((r) => r.command === 'imports')
      expect(importsCmd).toBeDefined()
      if (importsCmd) {
        expect(importsCmd.events).toBe(1)
        expect(importsCmd.tokens_saved).toBe(60)
        expect(importsCmd.bytes_saved).toBe(240)
      }

      // Pin the exact aggregated bucket -- only one 'imports' row was inserted -- instead of just presence, so a regression that double-counted the row into SOURCE_READ is caught.
      expect(summary.by_source[SOURCE_READ]).toEqual({ events: 1, bytes_saved: 240, tokens_saved: 60 })
      expect(summary.by_source[SOURCE_OTHER]).toBeUndefined()
    })

    it('groups dep_docs kind under the dep-docs command bucket (regression: dep_docs was never registered in COMMAND_KINDS/KIND_TO_SOURCE)', () => {
      const dbPath = path.join(tempDir, 'test-dep-docs.db')
      const db = openStatsDb(dbPath)

      const now = Math.floor(Date.now() / 1000)
      const insert = db.prepare(
        'INSERT INTO stats (ts, kind, tokens_saved, bytes_saved) VALUES (?, ?, ?, ?)',
      )
      insert.run(now, 'dep_docs', 90, 360)

      const summary = summarize(30, db)
      db.close()

      const depDocsCmd = summary.by_command.find((r) => r.command === 'dep-docs')
      expect(depDocsCmd).toBeDefined()
      if (depDocsCmd) {
        expect(depDocsCmd.events).toBe(1)
        expect(depDocsCmd.tokens_saved).toBe(90)
        expect(depDocsCmd.bytes_saved).toBe(360)
      }

      // Pin the exact aggregated bucket -- only one 'dep_docs' row was inserted -- instead of just presence, so a regression that double-counted the row into SOURCE_READ is caught.
      expect(summary.by_source[SOURCE_READ]).toEqual({ events: 1, bytes_saved: 360, tokens_saved: 90 })
      expect(summary.by_source[SOURCE_OTHER]).toBeUndefined()
    })

    it('handles NULL bytes_saved and tokens_saved', () => {
      const dbPath = path.join(tempDir, 'test.db')
      const db = openStatsDb(dbPath)

      const now = Math.floor(Date.now() / 1000)
      db.exec(`INSERT INTO stats (ts, kind) VALUES (${now}, 'symbol_lookup')`)

      const summary = summarize(30, db)
      db.close()

      expect(summary.total_events).toBe(1)
      expect(summary.total_bytes_saved).toBe(0)
      expect(summary.total_tokens_saved).toBe(0)
    })
  })

  describe('renderStats', () => {
    // These two tests used to reimplement the "No stats recorded yet" / formatted-summary logic inline instead of calling the real renderStats() -- so they always passed regardless of what renderStats() actually does, providing zero coverage of the production code path. Route through a homeDir-threaded temp DB and the real _renderStats(), matching the pattern the other tests in this describe block use.
    it('prints "No stats recorded yet" when empty', () => {
      const { customHome, dbPath } = makeStatsHome('tg-home-empty-')
      const db = openStatsDb(dbPath)
      db.close()

      let output = ''
      const originalLog = console.log
      const origIsTty = process.stdout.isTTY
      Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true })
      console.log = (msg: string) => {
        output += msg + '\n'
      }

      try {
        _renderStats({ windowDays: 30, homeDir: customHome })
      } finally {
        console.log = originalLog
        Object.defineProperty(process.stdout, 'isTTY', { value: origIsTty, configurable: true })
        closeAllDbs()
        fs.rmSync(customHome, { recursive: true, force: true })
      }

      expect(output).toContain('No stats recorded yet')
    })

    // Regression: a stat row that exists but falls outside the --window-days cutoff used to render byte-identical to "no stats ever recorded" -- the empty-vs-filtered-store trap (see runDead's --exclude-tests handling) applied to the time-window filter.
    it('distinguishes "outside window" from "never recorded" when a stat exists before the cutoff', () => {
      const { customHome, dbPath } = makeStatsHome('tg-home-outside-window-')
      const db = openStatsDb(dbPath)
      const sixtyDaysAgo = Math.floor(Date.now() / 1000) - 60 * 24 * 60 * 60
      db.prepare('INSERT INTO stats (ts, kind, bytes_saved, tokens_saved) VALUES (?, ?, ?, ?)').run(
        sixtyDaysAgo,
        'symbol_read',
        100,
        20,
      )
      db.close()

      let output = ''
      const originalLog = console.log
      const origIsTty = process.stdout.isTTY
      Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true })
      console.log = (msg: string) => {
        output += msg + '\n'
      }

      try {
        _renderStats({ windowDays: 30, homeDir: customHome })
      } finally {
        console.log = originalLog
        Object.defineProperty(process.stdout, 'isTTY', { value: origIsTty, configurable: true })
        closeAllDbs()
        fs.rmSync(customHome, { recursive: true, force: true })
      }

      expect(output).not.toContain('No stats recorded yet')
      expect(output).toContain('outside this window')
      expect(output).toContain('1 recorded outside this window')
    })

    // --window-days 1 is a reachable flag value, and the window label used to read "last 1 days". A 30-day assertion passes whether or not the singular branch works, so pin count==1 directly.
    it('renders "last 1 day", not "last 1 days", when --window-days is 1', () => {
      const { customHome, dbPath } = makeStatsHome('tg-home-window-one-')
      const db = openStatsDb(dbPath)
      const sixtyDaysAgo = Math.floor(Date.now() / 1000) - 60 * 24 * 60 * 60
      db.prepare('INSERT INTO stats (ts, kind, bytes_saved, tokens_saved) VALUES (?, ?, ?, ?)').run(sixtyDaysAgo, 'symbol_read', 100, 20)
      db.close()

      let output = ''
      const originalLog = console.log
      const origIsTty = process.stdout.isTTY
      Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true })
      console.log = (msg: string) => {
        output += msg + '\n'
      }

      try {
        _renderStats({ windowDays: 1, homeDir: customHome })
      } finally {
        console.log = originalLog
        Object.defineProperty(process.stdout, 'isTTY', { value: origIsTty, configurable: true })
        closeAllDbs()
        fs.rmSync(customHome, { recursive: true, force: true })
      }

      expect(output).toContain('No stats in the last 1 day (')
      expect(output).not.toContain('last 1 days')
    })

    it('formats and prints stats summary', () => {
      const { customHome, dbPath } = makeStatsHome('tg-home-summary-')
      const db = openStatsDb(dbPath)

      const now = Math.floor(Date.now() / 1000)
      const insert = db.prepare(
        'INSERT INTO stats (ts, kind, tokens_saved, bytes_saved) VALUES (?, ?, ?, ?)',
      )

      insert.run(now, 'image_shrink', 1000, 5000)
      insert.run(now, 'symbol_read', 500, 2000)
      db.close()

      let output = ''
      const originalLog = console.log
      const origIsTty = process.stdout.isTTY
      Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true })
      console.log = (msg: string) => {
        output += msg + '\n'
      }

      try {
        _renderStats({ windowDays: 30, homeDir: customHome })
      } finally {
        console.log = originalLog
        Object.defineProperty(process.stdout, 'isTTY', { value: origIsTty, configurable: true })
        closeAllDbs()
        fs.rmSync(customHome, { recursive: true, force: true })
      }

      expect(output).toContain('# token-goat stats')
      expect(output).toContain('Total events:   2')
      expect(output).toContain('Tokens saved:   1500')
      expect(output).toContain('## By Source')
      expect(output).toContain('## By Command')
    })

    it('threads a custom homeDir through the human-readable output (not the default global DB)', () => {
      const { customHome, dbPath } = makeStatsHome('tg-home-')
      const db = openStatsDb(dbPath)
      const now = Math.floor(Date.now() / 1000)
      db.prepare(
        'INSERT INTO stats (ts, kind, tokens_saved, bytes_saved) VALUES (?, ?, ?, ?)',
      ).run(now, 'image_shrink', 1000, 5000)
      db.close()

      const origIsTty = process.stdout.isTTY
      Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true })
      let output = ''
      const originalLog = console.log
      console.log = (msg: string) => {
        output += msg + '\n'
      }
      try {
        _renderStats({ windowDays: 30, homeDir: customHome })
      } finally {
        console.log = originalLog
        Object.defineProperty(process.stdout, 'isTTY', { value: origIsTty, configurable: true })
        closeAllDbs()
        fs.rmSync(customHome, { recursive: true, force: true })
      }

      // Without homeDir threading, this would read the (empty, isolated) default global DB and print "No stats recorded yet." instead of the seeded row.
      expect(output).not.toContain('No stats recorded yet')
      expect(output).toContain('Total events:   1')
      expect(output).toContain('Tokens saved:   1000')
    })

    it('flags zero direct command invocations when hints fired but no commands were run', () => {
      const { customHome, dbPath } = makeStatsHome('tg-home-hints-')
      const db = openStatsDb(dbPath)
      const now = Math.floor(Date.now() / 1000)
      // Only hint kinds -- no symbol_lookup/read_replacement/outline/etc -- so by_command stays empty while by_source[hint] is non-zero.
      db.prepare(
        'INSERT INTO stats (ts, kind, tokens_saved, bytes_saved) VALUES (?, ?, ?, ?)',
      ).run(now, 'session_hint', 100, 500)
      db.close()
      // HAND-DERIVED: one hint shown, observable, resolved and not followed is the only row `stats` may call ignored (columns per src/db.ts hint_emissions).
      const ledger = getDb(dbPath, { create: true })
      ledger.prepare("INSERT INTO hint_emissions (category, session_id, harness, emitted_at, resolved, acted_on, observable, displayed) VALUES ('read_dedup', 's1', 'claudecode', ?, 1, 0, 1, 1)").run(Date.now())
      closeAllDbs()

      let output = ''
      const originalLog = console.log
      const origIsTty = process.stdout.isTTY
      // Force the plain-text (non-TTY) render path deterministically -- ambient TTY detection varies by shell/CI runner and must not decide which code path this test exercises.
      Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true })
      console.log = (msg: string) => {
        output += msg + '\n'
      }
      try {
        _renderStats({ windowDays: 30, homeDir: customHome })
      } finally {
        console.log = originalLog
        Object.defineProperty(process.stdout, 'isTTY', { value: origIsTty, configurable: true })
        closeAllDbs()
        fs.rmSync(customHome, { recursive: true, force: true })
      }

      expect(output).toContain('0 direct command')
      expect(output).toContain('1 hint ignored')
    })
  })

  describe('renderShortStats', () => {
    it('prints only the totals block plus a --full hint, no breakdown sections', () => {
      const { customHome, dbPath } = makeStatsHome('tg-home-short-')
      const db = openStatsDb(dbPath)
      const now = Math.floor(Date.now() / 1000)
      db.prepare(
        'INSERT INTO stats (ts, kind, tokens_saved, bytes_saved) VALUES (?, ?, ?, ?)',
      ).run(now, 'image_shrink', 1000, 5000)
      db.close()

      const origIsTty = process.stdout.isTTY
      Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true })
      let output = ''
      const originalLog = console.log
      console.log = (msg: string) => {
        output += msg + '\n'
      }
      try {
        _renderShortStats({ windowDays: 30, homeDir: customHome })
      } finally {
        console.log = originalLog
        Object.defineProperty(process.stdout, 'isTTY', { value: origIsTty, configurable: true })
        closeAllDbs()
        fs.rmSync(customHome, { recursive: true, force: true })
      }

      expect(output).toContain('Total events:   1')
      expect(output).toContain('Bytes saved:')
      expect(output).toContain('Tokens saved:   1000')
      expect(output).toContain('Window:         30 days')
    })

    // HAND-DERIVED: windowDays 0 means all time (hookCallsDaysCounted in src/stats.ts documents it); the expected line is the owner's wording.
    it('says all time, never 0 days, when no window was asked for', () => {
      const { customHome, dbPath } = makeStatsHome('tg-home-short-all-')
      const db = openStatsDb(dbPath)
      db.prepare('INSERT INTO stats (ts, kind, tokens_saved, bytes_saved) VALUES (?, ?, ?, ?)').run(Math.floor(Date.now() / 1000), 'image_shrink', 1000, 5000)
      db.close()
      const origIsTty = process.stdout.isTTY
      Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true })
      let output = ''
      const originalLog = console.log
      console.log = (msg: string) => {
        output += msg + '\n'
      }
      try {
        _renderShortStats({ windowDays: 0, homeDir: customHome })
      } finally {
        console.log = originalLog
        Object.defineProperty(process.stdout, 'isTTY', { value: origIsTty, configurable: true })
        closeAllDbs()
        fs.rmSync(customHome, { recursive: true, force: true })
      }
      expect(output).toContain('Window:         all time')
      expect(output).not.toContain('0 days')
      expect(output).toContain('--full')
      expect(output).not.toContain('## By Source')
      expect(output).not.toContain('## By Command')
      expect(output).not.toContain('## Last 7 Days')
    })

    it('carries a saved-byte total across the MB boundary in the plain report', () => {
      const { customHome, dbPath } = makeStatsHome('tg-home-short-bytes-')
      const db = openStatsDb(dbPath)
      const now = Math.floor(Date.now() / 1000)
      db.prepare(
        'INSERT INTO stats (ts, kind, tokens_saved, bytes_saved) VALUES (?, ?, ?, ?)',
      ).run(now, 'image_shrink', 1000, 1048575)
      db.close()

      const origNoColor = process.env['NO_COLOR']
      process.env['NO_COLOR'] = '1'
      let output = ''
      const originalLog = console.log
      console.log = (msg: string) => {
        output += msg + '\n'
      }
      try {
        _renderShortStats({ windowDays: 30, homeDir: customHome })
      } finally {
        console.log = originalLog
        if (origNoColor === undefined) delete process.env['NO_COLOR']
        else process.env['NO_COLOR'] = origNoColor
        closeAllDbs()
        fs.rmSync(customHome, { recursive: true, force: true })
      }

      expect(output).toContain('Bytes saved:    1.0MB')
    })

    it('prints "No stats recorded yet" when empty', () => {
      const { customHome, dbPath } = makeStatsHome('tg-home-short-empty-')
      openStatsDb(dbPath).close()
      let output = ''
      const originalLog = console.log
      console.log = (msg: string) => {
        output += msg + '\n'
      }
      try {
        _renderShortStats({ windowDays: 30, homeDir: customHome })
      } finally {
        console.log = originalLog
        closeAllDbs()
        fs.rmSync(customHome, { recursive: true, force: true })
      }
      expect(output).toContain('No stats recorded yet')
    })

    it('uses the rich header + KPI section (no breakdown sections) on a TTY', () => {
      const { customHome, dbPath } = makeStatsHome('tg-home-short-tty-')
      const db = openStatsDb(dbPath)
      const now = Math.floor(Date.now() / 1000)
      db.prepare(
        'INSERT INTO stats (ts, kind, tokens_saved, bytes_saved) VALUES (?, ?, ?, ?)',
      ).run(now, 'image_shrink', 1000, 5000)
      db.close()

      const origIsTty = process.stdout.isTTY
      const origNoColor = process.env['NO_COLOR']
      Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true })
      delete process.env['NO_COLOR']

      let output = ''
      const origWrite = process.stdout.write.bind(process.stdout)
      process.stdout.write = ((chunk: string) => {
        output += chunk
        return true
      }) as typeof process.stdout.write

      try {
        _renderShortStats({ windowDays: 30, homeDir: customHome })
      } finally {
        process.stdout.write = origWrite
        Object.defineProperty(process.stdout, 'isTTY', { value: origIsTty, configurable: true })
        if (origNoColor !== undefined) process.env['NO_COLOR'] = origNoColor
        closeAllDbs()
        fs.rmSync(customHome, { recursive: true, force: true })
      }

      expect(output).toContain('token-goat')
      expect(output).toContain('events')
      expect(output).toContain('--full')
      expect(output).not.toContain('By source')
      expect(output).not.toContain('By command')
      expect(output).not.toContain('By day')
      expect(output).not.toContain('Insights')
    })

    it('force:true reaches the rich KPI view even when stdout is not a TTY (piped)', () => {
      const { customHome, dbPath } = makeStatsHome('tg-home-short-force-')
      const db = openStatsDb(dbPath)
      const now = Math.floor(Date.now() / 1000)
      db.prepare(
        'INSERT INTO stats (ts, kind, tokens_saved, bytes_saved) VALUES (?, ?, ?, ?)',
      ).run(now, 'image_shrink', 1000, 5000)
      db.close()

      const origIsTty = process.stdout.isTTY
      const origNoColor = process.env['NO_COLOR']
      // The key assertion: isTTY is explicitly false, simulating an agent invoking through a pipe (no TTY at all) -- exactly the case `--short`/`force` exists to unblock.
      Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true })
      delete process.env['NO_COLOR']

      let output = ''
      const origWrite = process.stdout.write.bind(process.stdout)
      process.stdout.write = ((chunk: string) => {
        output += chunk
        return true
      }) as typeof process.stdout.write

      try {
        _renderShortStats({ windowDays: 30, homeDir: customHome, force: true })
      } finally {
        process.stdout.write = origWrite
        Object.defineProperty(process.stdout, 'isTTY', { value: origIsTty, configurable: true })
        if (origNoColor !== undefined) process.env['NO_COLOR'] = origNoColor
        closeAllDbs()
        fs.rmSync(customHome, { recursive: true, force: true })
      }

      // Same shape as the TTY-rich assertions above: the rich KPI view, not the flat totals dump.
      expect(output).toContain('token-goat')
      expect(output).toContain('events')
      expect(output).toContain('--full')
      expect(output).not.toContain('By source')
      expect(output).not.toContain('By command')
      expect(output).not.toContain('By day')
      expect(output).not.toContain('Insights')
    })

    it('force:true still respects an explicit NO_COLOR preference (falls back to flat totals)', () => {
      const { customHome, dbPath } = makeStatsHome('tg-home-short-force-nocolor-')
      const db = openStatsDb(dbPath)
      const now = Math.floor(Date.now() / 1000)
      db.prepare(
        'INSERT INTO stats (ts, kind, tokens_saved, bytes_saved) VALUES (?, ?, ?, ?)',
      ).run(now, 'image_shrink', 1000, 5000)
      db.close()

      let output = ''
      const originalLog = console.log
      const origNoColor = process.env['NO_COLOR']
      process.env['NO_COLOR'] = '1'
      console.log = (msg: string) => {
        output += msg + '\n'
      }
      try {
        _renderShortStats({ windowDays: 30, homeDir: customHome, force: true })
      } finally {
        console.log = originalLog
        if (origNoColor === undefined) delete process.env['NO_COLOR']
        else process.env['NO_COLOR'] = origNoColor
        closeAllDbs()
        fs.rmSync(customHome, { recursive: true, force: true })
      }
      // NO_COLOR wins over force -- the flat plain-text totals path (_renderShortTotals), not the rich KPI renderer.
      expect(output).toContain('Total events:   1')
      expect(output).toContain('--full')
    })

    it('formats a gigabyte-scale total_bytes_saved as GB, not a raw MB figure (regression: stats.ts kept its own fmtBytes capped at the MB tier instead of importing the shared, GB/TB-aware fmtBytes from render/ansi.ts)', () => {
      const { customHome, dbPath } = makeStatsHome('tg-home-short-gb-')
      const db = openStatsDb(dbPath)
      const now = Math.floor(Date.now() / 1000)
      db.prepare(
        'INSERT INTO stats (ts, kind, tokens_saved, bytes_saved) VALUES (?, ?, ?, ?)',
      ).run(now, 'image_shrink', 1000, 2_000_000_000)
      db.close()

      let output = ''
      const originalLog = console.log
      const origNoColor = process.env['NO_COLOR']
      process.env['NO_COLOR'] = '1'
      console.log = (msg: string) => {
        output += msg + '\n'
      }
      try {
        _renderShortStats({ windowDays: 30, homeDir: customHome, force: true })
      } finally {
        console.log = originalLog
        if (origNoColor === undefined) delete process.env['NO_COLOR']
        else process.env['NO_COLOR'] = origNoColor
        closeAllDbs()
        fs.rmSync(customHome, { recursive: true, force: true })
      }
      expect(output).toContain('Bytes saved:    1.9GB')
      expect(output).not.toContain('MB')
    })
  })

  describe('recordStat', () => {
    it('inserts a row into the stats table and summarize picks it up', () => {
      const dbPath = path.join(tempDir, 'record-test.db')
      const db = openStatsDb(dbPath)

      recordStat('session_hint', 1024, 50, db)

      const summary = summarize(30, db)
      db.close()

      expect(summary.total_events).toBe(1)
      expect(summary.total_bytes_saved).toBe(1024)
      expect(summary.total_tokens_saved).toBe(50)
      expect(summary.by_kind['session_hint']).toMatchObject({ events: 1, bytes_saved: 1024, tokens_saved: 50 })
      expect(summary.by_source[SOURCE_HINT]).toMatchObject({ events: 1 })
    })

    it('silently no-ops when the stats table is missing', () => {
      // An in-memory DB with no stats table — recordStat must not throw.
      expect(() => recordStat('session_hint', 0, 0, new Database(':memory:'))).not.toThrow()
    })

    it('web_fetch maps to SOURCE_WEB and skill_load maps to SOURCE_SKILL', () => {
      const dbPath = path.join(tempDir, 'source-mapping-test.db')
      const db = openStatsDb(dbPath)

      recordStat('web_fetch', 0, 0, db)
      recordStat('skill_load', 0, 0, db)

      const summary = summarize(30, db)
      db.close()

      expect(summary.by_source[SOURCE_WEB]).toMatchObject({ events: 1 })
      expect(summary.by_source[SOURCE_SKILL]).toMatchObject({ events: 1 })
    })
  })

  // A rollup committing between the raw and rollup reads double-counts; each test forces that order.
  describe('a rollup committed between the reads of one summary', () => {
    function openRaceDbs(name: string): { writer: Database; reader: Database } {
      const dbPath = path.join(tempDir, name)
      const writer = openStatsDb(dbPath)
      writer.exec('PRAGMA journal_mode = WAL')
      const hourAgo = Math.floor(Date.now() / 1000) - 3600
      for (let i = 0; i < 3; i++) {
        writer.prepare(`INSERT INTO stats (ts, kind, bytes_saved, tokens_saved) VALUES (?, 'read_replacement', 100, 10)`).run(hourAgo + i)
      }
      return { writer, reader: new Database(dbPath) }
    }

    it('summarize counts each event once when the rollup commits between its raw and rollup reads', () => {
      const { writer, reader } = openRaceDbs('summary-race.db')
      let rolledUp = false
      const realPrepare = reader.prepare.bind(reader)
      const spy = vi.spyOn(reader, 'prepare').mockImplementation((sql: string) => {
        if (!rolledUp && sql.includes('FROM stats_daily_rollup')) {
          rolledUp = true
          rollupAndPruneStats(writer, 0)
        }
        return realPrepare(sql)
      })
      try {
        const summary = summarize(0, reader)
        expect(rolledUp, 'the rollup must commit between the two reads').toBe(true)
        expect((writer.prepare('SELECT COUNT(*) AS c FROM stats').get() as { c: number }).c, 'raw rows left after the rollup').toBe(0)
        expect(summary.total_events, 'events in the summary').toBe(3)
        expect(summary.total_tokens_saved, 'tokens saved in the summary').toBe(30)
      } finally {
        spy.mockRestore()
        reader.close()
        writer.close()
      }
    })

    it('the first-receipt total counts each event once when the rollup commits between its raw and rollup reads', () => {
      const { writer, reader } = openRaceDbs('receipt-race.db')
      let rolledUp = false
      const realPrepare = reader.prepare.bind(reader)
      const spy = vi.spyOn(reader, 'prepare').mockImplementation((sql: string) => {
        if (!rolledUp && sql.includes('FROM stats_daily_rollup')) {
          rolledUp = true
          rollupAndPruneStats(writer, 0)
        }
        return realPrepare(sql)
      })
      try {
        expect(claimFirstSavingsReceipt(reader), 'all-time tokens saved in the receipt').toBe(30)
        expect(rolledUp, 'the rollup must commit between the two reads').toBe(true)
      } finally {
        spy.mockRestore()
        reader.close()
        writer.close()
      }
    })

    it('summarize over a read-only connection counts the rolled-up and the raw events once each', () => {
      const dbPath = path.join(tempDir, 'readonly-summary.db')
      const writer = openStatsDb(dbPath)
      const nowSec = Math.floor(Date.now() / 1000)
      writer.prepare(`INSERT INTO stats (ts, kind, bytes_saved, tokens_saved) VALUES (?, 'read_replacement', 100, 10)`).run(nowSec - 200 * 86400)
      writer.prepare(`INSERT INTO stats (ts, kind, bytes_saved, tokens_saved) VALUES (?, 'read_replacement', 100, 10)`).run(nowSec - 3600)
      rollupAndPruneStats(writer, 180)
      writer.close()
      const reader = new Database(dbPath, { readonly: true, fileMustExist: true })
      try {
        const summary = summarize(0, reader)
        expect(summary.total_events).toBe(2)
        expect(summary.total_tokens_saved).toBe(20)
      } finally {
        reader.close()
      }
    })

    it('summarize over a database with no stats_daily_rollup table still counts the raw rows', () => {
      const db = openStatsDb(path.join(tempDir, 'no-rollup-table.db'))
      db.exec('DROP TABLE stats_daily_rollup')
      db.prepare(`INSERT INTO stats (ts, kind, bytes_saved, tokens_saved) VALUES (?, 'read_replacement', 100, 10)`).run(Math.floor(Date.now() / 1000) - 3600)
      try {
        const summary = summarize(0, db)
        expect(summary.total_events).toBe(1)
        expect(summary.total_tokens_saved).toBe(10)
        expect(summary.totals_unknown_reason).toBeNull()
      } finally {
        db.close()
      }
    })
  })

  // S2 regression: `stats` had no retention policy at all (411,208 rows / ~54 MB with indexes measured on one real install) -- rollupAndPruneStats aggregates old rows into stats_daily_rollup and deletes them, and summarize() folds the rollup back in so a long --window-days report keeps its totals even after the raw rows are gone.
  describe('rollupAndPruneStats', () => {
    it('uses the same process-local day for rollups and summaries', () => {
      const originalTz = process.env['TZ']
      process.env['TZ'] = 'Etc/GMT+12'
      let db: Database | undefined
      try {
        db = openStatsDb(path.join(tempDir, 'rollup-local-day-test.db'))
        const ts = Math.floor(Date.UTC(2026, 0, 16, 11, 30, 0) / 1000)
        db.prepare(`INSERT INTO stats (ts, kind, bytes_saved, tokens_saved) VALUES (?, 'read_replacement', 100, 10)`).run(ts)

        rollupAndPruneStats(db, 0)

        const rollup = db.prepare(`SELECT day FROM stats_daily_rollup WHERE kind = 'read_replacement'`).get() as
          | { day: string }
          | undefined
        expect(rollup?.day).toBe('2026-01-15')
        expect(summarize(0, db).by_day.map((row) => row.date)).toEqual(['2026-01-15'])
      } finally {
        db?.close()
        if (originalTz === undefined) delete process.env['TZ']
        else process.env['TZ'] = originalTz
      }
    })

    it('aggregates rows older than retentionDays into stats_daily_rollup and deletes them, keeping recent rows raw', () => {
      const dbPath = path.join(tempDir, 'rollup-test.db')
      const db = openStatsDb(dbPath)
      const nowSec = Math.floor(Date.now() / 1000)
      const oldTs = nowSec - 200 * 86400
      db.prepare(`INSERT INTO stats (ts, kind, bytes_saved, tokens_saved, harness, tg_version) VALUES (?, 'read_replacement', 100, 10, 'claude-code', 'v1')`).run(oldTs)
      db.prepare(`INSERT INTO stats (ts, kind, bytes_saved, tokens_saved, harness, tg_version) VALUES (?, 'read_replacement', 200, 20, 'claude-code', 'v1')`).run(oldTs + 1)
      db.prepare(`INSERT INTO stats (ts, kind, bytes_saved, tokens_saved, harness, tg_version) VALUES (?, 'read_replacement', 5, 1, 'claude-code', 'v1')`).run(nowSec)

      rollupAndPruneStats(db, 180)

      const rawCount = (db.prepare('SELECT COUNT(*) as c FROM stats').get() as { c: number }).c
      expect(rawCount).toBe(1)
      const rollupRow = db
        .prepare(`SELECT events, bytes_saved, tokens_saved FROM stats_daily_rollup WHERE kind = 'read_replacement'`)
        .get() as { events: number; bytes_saved: number; tokens_saved: number }
      expect(rollupRow).toMatchObject({ events: 2, bytes_saved: 300, tokens_saved: 30 })
      db.close()
    })

    it('running twice does not double-count the rollup (interrupted-halfway safety)', () => {
      const dbPath = path.join(tempDir, 'rollup-idempotent-test.db')
      const db = openStatsDb(dbPath)
      const oldTs = Math.floor(Date.now() / 1000) - 200 * 86400
      db.prepare(`INSERT INTO stats (ts, kind, bytes_saved, tokens_saved) VALUES (?, 'read_replacement', 100, 10)`).run(oldTs)

      rollupAndPruneStats(db, 180)
      rollupAndPruneStats(db, 180) // second call: nothing left in `stats` to aggregate

      const rollupRow = db
        .prepare(`SELECT events, bytes_saved, tokens_saved FROM stats_daily_rollup WHERE kind = 'read_replacement'`)
        .get() as { events: number; bytes_saved: number; tokens_saved: number }
      expect(rollupRow).toMatchObject({ events: 1, bytes_saved: 100, tokens_saved: 10 })
      db.close()
    })

    it("summarize() with a window reaching a rolled-up day still reports that day's totals", () => {
      const dbPath = path.join(tempDir, 'rollup-summarize-test.db')
      const db = openStatsDb(dbPath)
      const oldTs = Math.floor(Date.now() / 1000) - 100 * 86400
      db.prepare(`INSERT INTO stats (ts, kind, bytes_saved, tokens_saved) VALUES (?, 'read_replacement', 100, 10)`).run(oldTs)
      db.prepare(`INSERT INTO stats (ts, kind, bytes_saved, tokens_saved) VALUES (?, 'read_replacement', 5, 1)`).run(Math.floor(Date.now() / 1000))

      rollupAndPruneStats(db, 90) // rolls up the 100-day-old row, keeps today's

      const summaryLongWindow = summarize(365, db)
      expect(summaryLongWindow.total_events).toBe(2)
      expect(summaryLongWindow.total_bytes_saved).toBe(105)
      expect(summaryLongWindow.by_kind['read_replacement']).toMatchObject({ events: 2, bytes_saved: 105, tokens_saved: 11 })

      // A window that never reaches the rolled-up day must not pull it in.
      const summaryShortWindow = summarize(1, db)
      expect(summaryShortWindow.total_events).toBe(1)
      db.close()
    })

    it('rolls a row up under the same local day summarize() gives it, across a DST change, under a TZ set at runtime', () => {
      // HAND-DERIVED from America/New_York offsets (EST UTC-5 in January, EDT UTC-4 in July); the zone is set after process start, which SQLite's own 'localtime' does not follow on Windows.
      const originalTz = process.env['TZ']
      process.env['TZ'] = 'America/New_York'
      try {
        const db = openStatsDb(path.join(tempDir, 'rollup-local-day.db'))
        const insert = db.prepare(`INSERT INTO stats (ts, kind, bytes_saved, tokens_saved) VALUES (?, 'read_replacement', 1, 1)`)
        // 2026-01-16T03:00Z is 2026-01-15 22:00 EST; 2025-07-16T04:30Z is 2025-07-16 00:30 EDT (a fixed UTC-5 would say the 15th).
        const winter = Math.floor(Date.UTC(2026, 0, 16, 3, 0, 0) / 1000)
        const summer = Math.floor(Date.UTC(2025, 6, 16, 4, 30, 0) / 1000)
        insert.run(winter)
        insert.run(summer)

        rollupAndPruneStats(db, 180)

        const days = (db.prepare(`SELECT day FROM stats_daily_rollup ORDER BY day`).all() as Array<{ day: string }>).map((r) => r.day)
        expect(days).toEqual(['2025-07-16', '2026-01-15'])
        expect(summarize(0, db).by_day.map((r) => r.date).sort()).toEqual(['2025-07-16', '2026-01-15'])
        db.close()
      } finally {
        if (originalTz === undefined) delete process.env['TZ']
        else process.env['TZ'] = originalTz
      }
    })
  })

  describe('rollupAndPruneStats on the global db', () => {
    afterEach(() => {
      closeAllDbs()
    })

    // HAND-DERIVED: the absolute_path and dir_path keys on a Read event are invented fixtures for the retention rule, not captured payloads.
    it('rollupAndPruneStats, run for real on the global db, deletes an unmapped_input_keys row past retention and keeps a fresh one', () => {
      const event = (toolInput: Record<string, unknown>): HookEvent => ({ eventName: 'pre_tool_use', toolName: 'Read', toolInput, sessionId: 's1', agentId: undefined, raw: {} })
      const db = getGlobalDb()
      db.exec('DROP TABLE IF EXISTS unmapped_input_keys')
      recordUnmappedPathKeys(event({ absolute_path: '/w/a.ts' }))
      recordUnmappedPathKeys(event({ dir_path: '/w/b' }))
      const expired = Math.floor(Date.now() / 1000) - (UNMAPPED_TOOL_RETENTION_DAYS + 1) * 86400
      db.prepare('UPDATE unmapped_input_keys SET last_seen = ? WHERE key_name = ?').run(expired, 'absolute_path')
      rollupAndPruneStats(db)
      expect(readUnmappedInputKeys().map((r) => r.key_name)).toEqual(['dir_path'])
    })

    // HAND-DERIVED: SQLite refuses a DELETE on a view, which stands in for any failure of the earlier unmapped_tools DELETE.
    it('still prunes unmapped_input_keys when the unmapped_tools DELETE throws before it', () => {
      const db = openStatsDb(path.join(tempDir, 'rollup-earlier-delete-throws.db'))
      try {
        db.exec('DROP TABLE unmapped_tools; CREATE VIEW unmapped_tools AS SELECT 1 AS last_seen')
        db.exec('CREATE TABLE unmapped_input_keys (key_name TEXT, last_seen INTEGER)')
        const nowSec = Math.floor(Date.now() / 1000)
        const insert = db.prepare('INSERT INTO unmapped_input_keys (key_name, last_seen) VALUES (?, ?)')
        insert.run('stale_key', nowSec - (UNMAPPED_TOOL_RETENTION_DAYS + 1) * 86400)
        insert.run('fresh_key', nowSec)
        rollupAndPruneStats(db)
        expect((db.prepare('SELECT key_name FROM unmapped_input_keys').all() as Array<{ key_name: string }>).map((r) => r.key_name)).toEqual(['fresh_key'])
      } finally {
        db.close()
      }
    })
  })

  // CAPTURE: read via `sqlite3 -readonly` off a real install's global.db. Before constants.ts's homeFallbackOrGuard started refusing to resolve DATA_DIR against the real home directory inside a Vitest worker, a Python test harness resolved the real LOCALAPPDATA/global.db anyway and wrote against it -- ~6,472 rows dated 2026-06-03 through 06-22, in exactly the two shapes below (image_shrink/large_read_redirect rows naming a pytest tempdir, hint_backoff_suppressed/session_hint_suppressed/indexed_cat_deny/ indexed_cat_advisory rows naming the literal fixture path /fake/...). A real session can produce both shapes too (reading pytest's own output, or a project with a fake/ directory), so the fix keys the DELETE on the leak's actual fingerprint instead: tg_version IS NULL (every real row after that column shipped carries one) and ts inside the measured 2026-06-03..06-22 window (1780406895..1782119331), never on shape alone.
  describe('pruneTestIsolationLeakRows (test-isolation-leak cleanup)', () => {
    it('deletes only rows matching both the leak window and a NULL tg_version, leaving a real session\'s same-shaped rows alone', () => {
      const dbPath = path.join(tempDir, 'prune-leak-test.db')
      const db = openStatsDb(dbPath)
      const insert = db.prepare(`INSERT INTO stats (ts, kind, bytes_saved, tokens_saved, detail, tg_version) VALUES (?, ?, 0, 0, ?, ?)`)
      insert.run(windowTs, 'large_read_redirect', 'C:\\Users\\dev\\AppData\\Local\\Temp\\pytest-of-dev\\pytest-1333\\popen-gw0\\test_large_image_additional_co0\\large.jpg', null)
      insert.run(windowTs, 'session_hint_suppressed', '/fake/src/foo.py', null)
      insert.run(windowTs, 'large_read_redirect', 'C:\\Users\\dev\\pytest-of-dev\\real-read.log', '2.9.20') // in-window, pytest-of- shape, but a real row (tg_version set) -- must survive
      insert.run(outsideWindowTs, 'session_hint_suppressed', '/fake/src/bar.py', null) // /fake/ shape, NULL tg_version, but outside the window -- must survive
      insert.run(windowTs, 'large_read_redirect', 'C:\\Projects\\real-project\\src\\index.ts size=112648', '2.9.20') // a genuine project path, must survive
      insert.run(windowTs, 'indexed_cat_deny', '/home/dev/real-project/src/foo.py', '2.9.20') // contains "real" but not the /fake/ shape, must survive

      pruneTestIsolationLeakRows(db)

      const remaining = db.prepare(`SELECT detail FROM stats ORDER BY id`).all() as Array<{ detail: string }>
      expect(remaining.map((r) => r.detail)).toEqual([
        'C:\\Users\\dev\\pytest-of-dev\\real-read.log',
        '/fake/src/bar.py',
        'C:\\Projects\\real-project\\src\\index.ts size=112648',
        '/home/dev/real-project/src/foo.py',
      ])
      db.close()
    })

    it('running twice deletes nothing further (idempotent)', () => {
      const dbPath = path.join(tempDir, 'prune-leak-idempotent-test.db')
      const db = openStatsDb(dbPath)
      db.prepare(`INSERT INTO stats (ts, kind, bytes_saved, tokens_saved, detail) VALUES (?, 'session_hint_suppressed', 0, 0, '/fake/src/foo.py')`).run(windowTs)
      db.prepare(`INSERT INTO stats (ts, kind, bytes_saved, tokens_saved, detail, tg_version) VALUES (?, 'large_read_redirect', 0, 0, 'C:\\Projects\\real-project\\src\\index.ts', '2.9.20')`).run(windowTs)

      pruneTestIsolationLeakRows(db)
      pruneTestIsolationLeakRows(db)

      const remaining = db.prepare(`SELECT COUNT(*) as c FROM stats`).get() as { c: number }
      expect(remaining.c).toBe(1)
      db.close()
    })
  })

  // Per-process opens never run this DELETE; only the throttled maintenance pass (maybeRunStatsMaintenance) does.
  describe('pruneTestIsolationLeakRows wiring (throttled maintenance only, never per-process schema setup)', () => {
    it('a fresh per-process db open leaves a leak-shaped row alone; the throttled maintenance pass removes it', () => {
      const db = getDb(globalDbPath())
      db.exec(GLOBAL_SCHEMA_SQL) // idempotent: same DDL production's getGlobalDb() applies
      db.prepare('DELETE FROM stats').run()
      db.prepare(`INSERT INTO stats (ts, kind, bytes_saved, tokens_saved, detail) VALUES (?, 'session_hint_suppressed', 0, 0, '/fake/src/foo.py')`).run(windowTs)

      summarize() // real entry point for a per-process open: summarize -> getGlobalDb -> migrateGlobalSchema, no maintenance call

      const afterOpen = db.prepare(`SELECT COUNT(*) as c FROM stats`).get() as { c: number }
      expect(afterOpen.c, 'per-process schema setup must not delete the leak row').toBe(1)

      db.prepare('DELETE FROM stats_maintenance').run() // force the throttle open so the call below runs the pass
      maybeRunStatsMaintenance(db) // the worker loop's entry point -> pruneTestIsolationLeakRows

      const afterMaintenance = db.prepare(`SELECT COUNT(*) as c FROM stats WHERE detail = '/fake/src/foo.py'`).get() as { c: number }
      expect(afterMaintenance.c, 'the throttled maintenance pass must delete the leak row').toBe(0)
      closeAllDbs()
    })
  })

  describe('dropRetiredPythonTables wiring (throttled maintenance only, never per-process schema setup)', () => {
    it('a fresh per-process db open leaves retired Python-era tables in place; the throttled maintenance pass removes them', () => {
      const db = getDb(globalDbPath())
      db.exec(GLOBAL_SCHEMA_SQL) // idempotent: same DDL production's getGlobalDb() applies
      db.prepare('CREATE TABLE IF NOT EXISTS grep_patterns (id INTEGER PRIMARY KEY)').run()
      db.prepare('CREATE TABLE IF NOT EXISTS miss_patterns (id INTEGER PRIMARY KEY)').run()
      db.prepare('CREATE TABLE IF NOT EXISTS wal_bloat (id INTEGER PRIMARY KEY)').run()
      db.prepare('INSERT INTO grep_patterns (id) VALUES (1)').run()
      db.prepare('INSERT INTO miss_patterns (id) VALUES (2)').run()
      db.prepare('INSERT INTO wal_bloat (id) VALUES (3)').run()

      summarize() // real entry point for a per-process open: summarize -> getGlobalDb -> migrateGlobalSchema, no maintenance call

      const afterOpen = db.prepare(`SELECT COUNT(*) as c FROM sqlite_master WHERE type='table' AND name IN ('grep_patterns', 'miss_patterns', 'wal_bloat')`).get() as { c: number }
      expect(afterOpen.c, 'per-process schema setup must not drop retired tables').toBe(3)

      db.prepare('DELETE FROM stats_maintenance').run() // force the throttle open so the call below runs the pass
      maybeRunStatsMaintenance(db) // the worker loop's entry point -> dropRetiredPythonTables

      const afterMaintenance = db.prepare(`SELECT COUNT(*) as c FROM sqlite_master WHERE type='table' AND name IN ('grep_patterns', 'miss_patterns', 'wal_bloat')`).get() as { c: number }
      expect(afterMaintenance.c, 'the throttled maintenance pass must drop the retired tables').toBe(0)

      db.prepare('DELETE FROM stats_maintenance').run() // force the maintenance pass again
      maybeRunStatsMaintenance(db) // running again should not throw (DROP TABLE IF EXISTS is idempotent)
      // If we reach here, the second maintenance pass succeeded without throwing

      closeAllDbs()
    })
  })
})

describe('_useRichStats', () => {
  let origIsTty: boolean | undefined
  let origNoColor: string | undefined
  let origForceColor: string | undefined

  beforeEach(() => {
    origIsTty = process.stdout.isTTY
    origNoColor = process.env['NO_COLOR']
    origForceColor = process.env['FORCE_COLOR']
    delete process.env['NO_COLOR']
    delete process.env['FORCE_COLOR']
  })

  afterEach(() => {
    Object.defineProperty(process.stdout, 'isTTY', { value: origIsTty, configurable: true })
    if (origNoColor === undefined) delete process.env['NO_COLOR']
    else process.env['NO_COLOR'] = origNoColor
    if (origForceColor === undefined) delete process.env['FORCE_COLOR']
    else process.env['FORCE_COLOR'] = origForceColor
  })

  // Regression: Node leaves isTTY unset (not false) for every non-TTY stdout -- a pipe, a redirected file, or an agent harness reading the child's stdout -- and the old gate treated that undefined the same as a real terminal, sending `token-goat stats --full`'s 80KB ANSI box renderer through what a harness expects to be plain, capped output. HAND-DERIVED: Node's own documented isTTY contract (set only on a real TTY stream, absent otherwise).
  it('is plain, not rich, when isTTY is undefined (a pipe/file/harness, not a real terminal)', () => {
    Object.defineProperty(process.stdout, 'isTTY', { value: undefined, configurable: true })
    expect(_useRichStats()).toBe(false)
  })

  it('is rich on an explicit real terminal (isTTY === true)', () => {
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true })
    expect(_useRichStats()).toBe(true)
  })

  it('is plain on a non-TTY stream even with FORCE_COLOR=0', () => {
    Object.defineProperty(process.stdout, 'isTTY', { value: undefined, configurable: true })
    process.env['FORCE_COLOR'] = '0'
    expect(_useRichStats()).toBe(false)
  })

  it('is rich on a non-TTY stream when FORCE_COLOR is explicitly set and not 0', () => {
    Object.defineProperty(process.stdout, 'isTTY', { value: undefined, configurable: true })
    process.env['FORCE_COLOR'] = '1'
    expect(_useRichStats()).toBe(true)
  })

  it('NO_COLOR wins over isTTY === true', () => {
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true })
    process.env['NO_COLOR'] = '1'
    expect(_useRichStats()).toBe(false)
  })
})

describe('telemetry writes reuse one connection, and lock-holder samples are throttled', () => {
  it('recordStat hands 200 writes the same telemetry connection', () => {
    const spy = vi.spyOn(Database.prototype, 'prepare')
    try {
      for (let i = 0; i < 200; i++) recordStat('reuse-probe')
      const writers = spy.mock.calls.flatMap((args, i) => (/INSERT INTO stats \(/.test(String(args[0])) ? [spy.mock.contexts[i]] : []))
      expect(writers.length).toBeGreaterThan(0)
      expect(new Set(writers).size).toBe(1)
    } finally {
      spy.mockRestore()
    }
  })

  it('a write that throws drops the reused connection and still rethrows', () => {
    const seen: SqliteDatabase[] = []
    withTelemetryWriteDb((db) => { seen.push(db) })
    expect(() => withTelemetryWriteDb((db) => { seen.push(db); throw new Error('boom') })).toThrow('boom')
    withTelemetryWriteDb((db) => { seen.push(db) })
    expect(seen).toHaveLength(3)
    expect(seen[2]).not.toBe(seen[1])
  })

  it('a busy telemetry write leaves the global handle a caller holds open', () => {
    const held = getGlobalDb()
    // HAND-DERIVED: another connection holds the write lock, so the telemetry write is refused as busy after its 200 ms wait.
    const blocker = new Database(globalDbPath())
    blocker.exec('BEGIN IMMEDIATE')
    try {
      expect(() => withTelemetryWriteDb((db) => { db.exec('CREATE TABLE tg_lock_probe (x INTEGER)') })).toThrow()
    } finally {
      blocker.exec('ROLLBACK')
      blocker.close()
    }
    expect((held.prepare('SELECT 1 AS one').get() as { one: number }).one).toBe(1)
  })

  it('lock-holder samples are taken at most one per kind per second', () => {
    const t0 = Date.now()
    const tag = `lock-sample-${randomUUID().slice(0, 8)}`
    const kind = `hook:${tag}`
    // A connection whose every statement is refused as locked, so recordStat takes its contention branch.
    const refusing = {
      prepare: () => {
        throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' })
      },
    } as unknown as SqliteDatabase
    const logPath = path.join(dataDir(), LOCK_HOLDER_LOG_NAME)
    const samples = (sampleTag: string): number =>
      fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').split('\n').filter((line) => line.includes(sampleTag)).length : 0
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(t0)
      for (let i = 0; i < 10; i++) recordStat(kind, 0, 0, refusing)
      expect(samples(tag)).toBe(1)
      vi.setSystemTime(t0 + 999)
      recordStat(kind, 0, 0, refusing)
      expect(samples(tag)).toBe(1)
      vi.setSystemTime(t0 + 1000)
      recordStat(kind, 0, 0, refusing)
      expect(samples(tag)).toBe(2)
      recordStat(`${kind}-b`, 0, 0, refusing)
      expect(samples(tag)).toBe(3)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('rollupAndPruneStats rolls up one day per transaction', () => {
  const dirs: string[] = []
  afterEach(() => {
    while (dirs.length > 0) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
  })
  // HAND-DERIVED: five raw rows three days apart, so each sits on its own local day, all far past the retention cutoff.
  function seeded(name: string): { db: Database; tsList: number[] } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-rollup-day-'))
    dirs.push(dir)
    const db = openStatsDb(path.join(dir, name))
    const base = Math.floor(Date.now() / 1000) - 400 * 86400
    const tsList = [0, 1, 2, 3, 4].map((i) => base + i * 3 * 86400)
    for (const ts of tsList) db.prepare(`INSERT INTO stats (ts, kind, bytes_saved, tokens_saved) VALUES (?, 'read_replacement', 100, 10)`).run(ts)
    return { db, tsList }
  }
  const rolled = (db: Database): unknown => db.prepare('SELECT day, kind, events, bytes_saved FROM stats_daily_rollup ORDER BY day').all()

  it('a failure on the third day leaves two days rolled up and the rest untouched, and a second run matches a single run', () => {
    const { db, tsList } = seeded('failing.db')
    db.exec(`CREATE TRIGGER fail_third BEFORE DELETE ON stats WHEN OLD.ts = ${tsList[2]} BEGIN SELECT RAISE(ABORT, 'injected'); END`)
    rollupAndPruneStats(db, 30)
    expect((db.prepare('SELECT COUNT(*) AS c FROM stats_daily_rollup').get() as { c: number }).c, 'days rolled up before the failure').toBe(2)
    expect((db.prepare('SELECT COUNT(*) AS c FROM stats').get() as { c: number }).c, 'raw rows of the unfinished days').toBe(3)
    db.exec('DROP TRIGGER fail_third')
    rollupAndPruneStats(db, 30)
    const single = seeded('single.db')
    rollupAndPruneStats(single.db, 30)
    expect(rolled(db)).toEqual(rolled(single.db))
    expect((db.prepare('SELECT COUNT(*) AS c FROM stats').get() as { c: number }).c).toBe(0)
    db.close()
    single.db.close()
  })
})

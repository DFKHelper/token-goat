// Provenance: harness keys FORMAT-DERIVED from cli_doctor_native.ts:80 and :93; wiring entries HAND-DERIVED.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { checkWiredHostSilence, hookCallsInWindow, readHookCallsInWindow, type HookCallReading, type NativeWiring } from '../src/cli_doctor_native.js'
import { closeDb } from '../src/db.js'
import Database from '../src/sqlite_driver.js'
import type { SqliteDatabase } from '../src/sqlite_driver.js'
import { GLOBAL_SCHEMA_SQL, HOOK_STATS_RETENTION_DAYS } from '../src/stats.js'

const DAY = 24 * 60 * 60
const NOW = 1_800_000_000

/** A wiring as nativeWirings reports it: only the entry count decides whether the host is wired. */
function wiringFor(label: string, install: string, harnesses: string[], wired: boolean): NativeWiring {
  return { label, install, harnesses, entries: wired ? [{ words: ['token-goat', 'hook'] }] : [] }
}

const CLAUDE = wiringFor('Claude Code (user)', 'token-goat install', ['claudecode'], true)
const CLAUDE_UNWIRED = wiringFor('Claude Code (user)', 'token-goat install', ['claudecode'], false)
const COPILOT = wiringFor('Copilot CLI (user)', 'token-goat install --copilot', ['copilot_cli', 'vscode'], true)

/** A readable count per harness, as readHookCallsInWindow returns it. */
const counted = (calls: Map<string, number>): HookCallReading => ({ calls })

describe('checkWiredHostSilence', () => {
  it('fails a wired Claude Code host with no hook call in the window, naming the host and the window', () => {
    const row = checkWiredHostSilence(CLAUDE, counted(new Map<string, number>()))
    expect(row?.status, 'a wired host with zero calls must FAIL').toBe('fail')
    expect(row?.message, 'the message names the host').toContain('Claude Code (user)')
    expect(row?.message, 'the message names the 7-day window').toContain('last 7 days')
  })

  it('fails a wired Copilot CLI host with no call from Copilot CLI or VS Code', () => {
    const row = checkWiredHostSilence(COPILOT, counted(new Map<string, number>([['claudecode', 5]])))
    expect(row?.status, 'Claude calls do not clear a Copilot CLI wiring').toBe('fail')
    expect(row?.message, 'the message names the Copilot CLI host').toContain('Copilot CLI (user)')
  })

  it('clears the row when a wired Claude Code host recorded a single call in the window', () => {
    expect(checkWiredHostSilence(CLAUDE, counted(new Map<string, number>([['claudecode', 1]]))), 'one call is enough').toBeNull()
  })

  it('counts VS Code calls toward a wired Copilot CLI host, as formatNativeCounts does', () => {
    expect(checkWiredHostSilence(COPILOT, counted(new Map<string, number>([['vscode', 2]]))), 'VS Code calls are Copilot calls').toBeNull()
  })

  it('returns no row for an unwired host, whatever the counts say', () => {
    expect(checkWiredHostSilence(CLAUDE_UNWIRED, counted(new Map<string, number>())), 'an unwired host stays silent').toBeNull()
    expect(checkWiredHostSilence(CLAUDE_UNWIRED, { unknown: 'the stats file is missing' }), 'an unwired host stays silent when unknown').toBeNull()
  })

  it('warns, never passes, when the calls are unknown, and names the reason', () => {
    const row = checkWiredHostSilence(CLAUDE, { unknown: 'the stats file is missing' })
    expect(row?.status, 'unknown calls must WARN, not pass silently').toBe('warn')
    expect(row?.message, 'the message says the calls are unknown').toContain('hook calls unknown')
    expect(row?.message, 'the message gives the reason').toContain('the stats file is missing')
  })

  it('returns no row for a refused wiring, which cannot be judged', () => {
    const refused = { ...CLAUDE, refusal: 'a home path cmd.exe cannot hold' }
    expect(checkWiredHostSilence(refused, counted(new Map<string, number>())), 'a refused wiring is not judged').toBeNull()
  })
})

describe('hookCallsInWindow', () => {
  let dir: string
  let db: SqliteDatabase

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-host-silence-'))
    db = new Database(path.join(dir, 'global.db'))
    db.exec(GLOBAL_SCHEMA_SQL)
  })

  afterEach(() => {
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('counts only hook rows inside the retention window, keyed by harness', () => {
    const insert = db.prepare('INSERT INTO stats (ts, kind, bytes_saved, tokens_saved, detail, harness) VALUES (?, ?, ?, ?, ?, ?)')
    insert.run(NOW - DAY, 'hook:pre_tool_use', 0, 0, null, 'claudecode')
    insert.run(NOW - (HOOK_STATS_RETENTION_DAYS + 1) * DAY, 'hook:pre_tool_use', 0, 0, null, 'claudecode')
    insert.run(NOW - 2 * DAY, 'hook:pre_tool_use', 0, 0, 'native', 'copilot_cli')
    insert.run(NOW - DAY, 'symbol_read', 400, 100, null, 'claudecode')
    const calls = hookCallsInWindow(db, NOW)
    expect(calls?.get('claudecode'), 'the 8-day-old row is outside the 7-day window').toBe(1)
    expect(calls?.get('copilot_cli'), 'a hook row inside the window is counted').toBe(1)
  })

  it('reads unknown, not zero, when the stats table has no harness column', () => {
    // The pre-harness table, as stats_harness_column.test.ts:16 describes it (FORMAT-DERIVED).
    const old = new Database(path.join(dir, 'old.db'))
    old.exec('CREATE TABLE stats (id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, kind TEXT NOT NULL, detail TEXT)')
    try {
      expect(hookCallsInWindow(old, NOW), 'no harness column means the rows cannot be told apart').toBeUndefined()
    } finally {
      old.close()
    }
  })
})

describe('readHookCallsInWindow', () => {
  let dir: string

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-host-silence-read-'))
  })

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('reads unknown, with the reason, when the stats file is missing, and a wired host WARNs', () => {
    const reading = readHookCallsInWindow(path.join(dir, 'absent.db'))
    expect(reading, 'a missing stats file is unknown, never zero').toEqual({ unknown: 'the stats file is missing' })
    expect(checkWiredHostSilence(CLAUDE, reading)?.status, 'a wired host over a missing stats file WARNs').toBe('warn')
  })

  it('reads unknown, with the reason, when the stats file cannot be read, and a wired host WARNs', () => {
    // HAND-DERIVED: bytes that are not an SQLite database stand in for a damaged stats file.
    const damaged = path.join(dir, 'damaged.db')
    fs.writeFileSync(damaged, 'this is not an SQLite database')
    const reading = readHookCallsInWindow(damaged)
    expect(reading, 'an unreadable stats file is unknown, never zero').toMatchObject({ unknown: expect.stringContaining('could not be read') })
    expect(checkWiredHostSilence(CLAUDE, reading)?.status, 'a wired host over an unreadable stats file WARNs').toBe('warn')
  })

  it('reads unknown when the stats table has no harness column', () => {
    const old = path.join(dir, 'old.db')
    const seed = new Database(old)
    seed.exec('CREATE TABLE stats (id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, kind TEXT NOT NULL, detail TEXT)')
    seed.close()
    try {
      expect(readHookCallsInWindow(old), 'no harness column is unknown, never a zero').toEqual({ unknown: 'the stats table has no harness column' })
    } finally {
      closeDb(old)
    }
  })

  it('reads the window counts from a readable stats file', () => {
    const file = path.join(dir, 'global.db')
    const seed = new Database(file)
    try {
      seed.exec(GLOBAL_SCHEMA_SQL)
      seed.prepare('INSERT INTO stats (ts, kind, bytes_saved, tokens_saved, detail, harness) VALUES (?, ?, ?, ?, ?, ?)').run(Math.floor(Date.now() / 1000), 'hook:pre_tool_use', 0, 0, null, 'claudecode')
    } finally {
      seed.close()
    }
    try {
      expect(readHookCallsInWindow(file), 'a readable stats file gives its counts').toEqual({ calls: new Map([['claudecode', 1]]) })
    } finally {
      closeDb(file)
    }
  })
})

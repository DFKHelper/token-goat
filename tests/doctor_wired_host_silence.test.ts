// FORMAT-DERIVED from `src/stats.ts::recordStat` and `src/stats.ts::rollupAndPruneStats`; wiring HAND-DERIVED.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { installCodex } from '../src/bridges/codex_install.js'
import { canonicalProjectRoot } from '../src/bridges/copilot_cli_install.js'
import { checkWiredHostSilence, hookCallsInWindow, nativeWirings, readHookCallsInWindow, type HookCallReading, type NativeWiring } from '../src/cli_doctor_native.js'
import { closeDb } from '../src/db.js'
import Database from '../src/sqlite_driver.js'
import type { SqliteDatabase } from '../src/sqlite_driver.js'
import { GLOBAL_SCHEMA_SQL, HOOK_STATS_RETENTION_DAYS, toLocalDateKey } from '../src/stats.js'

const DAY = 24 * 60 * 60
const NOW = 1_800_000_000

/** A wiring as nativeWirings reports it: only the entry count decides whether the host is wired. */
function wiringFor(label: string, install: string, harnesses: string[], wired: boolean): NativeWiring {
  return { label, install, harnesses, entries: wired ? [{ words: ['token-goat', 'hook'] }] : [] }
}

const CLAUDE = wiringFor('Claude Code (user)', 'token-goat install', ['claudecode'], true)
const CLAUDE_UNWIRED = wiringFor('Claude Code (user)', 'token-goat install', ['claudecode'], false)
const COPILOT = wiringFor('Copilot CLI (user)', 'token-goat install --copilot', ['copilot_cli', 'vscode'], true)

/** A readable count per harness, as readHookCallsInWindow returns it; windowObserved is the window's claim. */
const counted = (calls: Map<string, number>, windowObserved = false): HookCallReading => ({ calls, windowObserved })

type SeedRow = { readonly ts: number; readonly kind: string; readonly harness: string | null }

/** Writes a stats file holding `rows` and returns its path (columns ts, kind and harness: HAND-DERIVED). */
function seedStats(dir: string, rows: readonly SeedRow[]): string {
  const file = path.join(dir, 'global.db')
  const seed = new Database(file)
  try {
    seed.exec(GLOBAL_SCHEMA_SQL)
    const insert = seed.prepare('INSERT INTO stats (ts, kind, bytes_saved, tokens_saved, detail, harness) VALUES (?, ?, ?, ?, ?, ?)')
    for (const row of rows) insert.run(row.ts, row.kind, 0, 0, null, row.harness)
  } finally {
    seed.close()
  }
  return file
}

/** A wiring file whose mtime is `ageDays` before NOW, as a host's settings file is (HAND-DERIVED). */
function wiringFileAged(dir: string, ageDays: number): string {
  return wiringFileAt(dir, NOW - ageDays * DAY)
}

/** A wiring file whose mtime is the absolute second `mtime`, so a test can sit exactly on the window's edge (HAND-DERIVED). */
function wiringFileAt(dir: string, mtime: number): string {
  const file = path.join(dir, 'wiring.json')
  fs.writeFileSync(file, '{}')
  fs.utimesSync(file, mtime, mtime)
  return file
}

/** Drops the rollup table, the state a global.db written before that table existed is in (HAND-DERIVED). */
function withoutRollupTable(file: string): string {
  const db = new Database(file)
  try {
    db.exec('DROP TABLE stats_daily_rollup')
  } finally {
    db.close()
  }
  return file
}

describe('checkWiredHostSilence', () => {
  let dir: string

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-host-silence-row-'))
  })

  afterEach(() => {
    closeDb(path.join(dir, 'global.db'))
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('fails a wired Claude Code host with no hook call in the window, naming the host and the window', () => {
    const wiring = { ...CLAUDE, wiringFile: wiringFileAged(dir, 8) }
    const reading = readHookCallsInWindow(seedStats(dir, [{ ts: NOW - 8 * DAY, kind: 'symbol_read', harness: null }]), NOW)
    const row = checkWiredHostSilence(wiring, reading, NOW)
    expect(row?.status, 'a wired host with zero calls over an observed window must FAIL').toBe('fail')
    expect(row?.message, 'the message names the host').toContain('Claude Code (user)')
    expect(row?.message, 'the message names the 7-day window').toContain('last 7 days')
  })

  it('fails a wired Copilot CLI host with no call from Copilot CLI or VS Code', () => {
    const wiring = { ...COPILOT, wiringFile: wiringFileAged(dir, 8) }
    const hookRows = Array.from({ length: 5 }, () => ({ ts: NOW, kind: 'hook:pre_tool_use', harness: 'claudecode' }))
    const reading = readHookCallsInWindow(seedStats(dir, [...hookRows, { ts: NOW - 8 * DAY, kind: 'symbol_read', harness: null }]), NOW)
    const row = checkWiredHostSilence(wiring, reading, NOW)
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

  for (const host of [CLAUDE, COPILOT]) {
    it(`does not FAIL ${host.label} whose wiring is only a day old, even over old stats`, () => {
      const reading = readHookCallsInWindow(seedStats(dir, [{ ts: NOW - 8 * DAY, kind: 'symbol_read', harness: null }]), NOW)
      expect(checkWiredHostSilence({ ...host, wiringFile: wiringFileAged(dir, 1) }, reading, NOW), 'a wiring a day old is not a window').toBeNull()
    })

    it(`does not FAIL ${host.label} over an empty stats file, even with old wiring`, () => {
      const reading = readHookCallsInWindow(seedStats(dir, []), NOW)
      expect(checkWiredHostSilence({ ...host, wiringFile: wiringFileAged(dir, 8) }, reading, NOW), 'empty stats hold no observed window').toBeNull()
    })
  }

  it('does not FAIL a host with no wiring file path, as for hosts nativeWirings does not read', () => {
    const reading = readHookCallsInWindow(seedStats(dir, [{ ts: NOW - 8 * DAY, kind: 'symbol_read', harness: null }]), NOW)
    expect(checkWiredHostSilence(CLAUDE, reading, NOW), 'no wiring path gives no row, not a WARN').toBeNull()
  })

  it('does not FAIL a host whose wiring file cannot be statted', () => {
    const reading = readHookCallsInWindow(seedStats(dir, [{ ts: NOW - 8 * DAY, kind: 'symbol_read', harness: null }]), NOW)
    expect(checkWiredHostSilence({ ...COPILOT, wiringFile: path.join(dir, 'absent.json') }, reading, NOW), 'a stat error gives no row, not a WARN').toBeNull()
  })

  it('judges a stats file without the rollup table from its raw rows: a fresh one gives no row, not a WARN', () => {
    const reading = readHookCallsInWindow(withoutRollupTable(seedStats(dir, [{ ts: NOW - DAY, kind: 'symbol_read', harness: null }])), NOW)
    expect(checkWiredHostSilence({ ...CLAUDE, wiringFile: wiringFileAged(dir, 8) }, reading, NOW), 'fresh raw rows observe no window, so no row').toBeNull()
  })

  it('still FAILs a wired host over old raw rows when the rollup table is missing', () => {
    const reading = readHookCallsInWindow(withoutRollupTable(seedStats(dir, [{ ts: NOW - 8 * DAY, kind: 'symbol_read', harness: null }])), NOW)
    expect(checkWiredHostSilence({ ...CLAUDE, wiringFile: wiringFileAged(dir, 8) }, reading, NOW)?.status, 'old raw rows observe the window without the rollup table').toBe('fail')
  })

  it('does not FAIL a wired host whose raw rows are all inside the window, even with old wiring', () => {
    const rows = [{ ts: NOW - 6 * DAY, kind: 'symbol_read', harness: null }, { ts: NOW - DAY, kind: 'symbol_read', harness: null }]
    const reading = readHookCallsInWindow(seedStats(dir, rows), NOW)
    expect(checkWiredHostSilence({ ...CLAUDE, wiringFile: wiringFileAged(dir, 8) }, reading, NOW), 'no raw row a window old is no observed window').toBeNull()
  })

  it('FAILs at exactly a window old, on both the wiring file and the oldest row', () => {
    const reading = readHookCallsInWindow(seedStats(dir, [{ ts: NOW - 7 * DAY, kind: 'symbol_read', harness: null }]), NOW)
    expect(checkWiredHostSilence({ ...CLAUDE, wiringFile: wiringFileAt(dir, NOW - 7 * DAY) }, reading, NOW)?.status, 'the window edge is inclusive').toBe('fail')
  })

  it('does not FAIL when the oldest row is one second inside the window edge', () => {
    const reading = readHookCallsInWindow(seedStats(dir, [{ ts: NOW - 7 * DAY + 1, kind: 'symbol_read', harness: null }]), NOW)
    expect(checkWiredHostSilence({ ...CLAUDE, wiringFile: wiringFileAt(dir, NOW - 7 * DAY) }, reading, NOW), 'one second inside the edge is no window').toBeNull()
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
      seed.prepare('INSERT INTO stats (ts, kind, bytes_saved, tokens_saved, detail, harness) VALUES (?, ?, ?, ?, ?, ?)').run(NOW, 'hook:pre_tool_use', 0, 0, null, 'claudecode')
    } finally {
      seed.close()
    }
    try {
      expect(readHookCallsInWindow(file, NOW), 'a readable stats file gives its counts').toEqual({ calls: new Map([['claudecode', 1]]), windowObserved: false })
    } finally {
      closeDb(file)
    }
  })

  it('reads an observed window from a rollup row alone, once the raw rows are pruned', () => {
    const file = path.join(dir, 'rolled.db')
    const seed = new Database(file)
    try {
      seed.exec(GLOBAL_SCHEMA_SQL)
      seed.prepare('INSERT INTO stats_daily_rollup (day, kind, harness, tg_version, events, bytes_saved, tokens_saved) VALUES (?, ?, ?, ?, ?, ?, ?)').run(toLocalDateKey(new Date((NOW - 8 * DAY) * 1000)), 'symbol_read', '', '', 1, 0, 0)
    } finally {
      seed.close()
    }
    try {
      expect(readHookCallsInWindow(file, NOW), 'a rollup day a window old is an observed window').toEqual({ calls: new Map(), windowObserved: true })
    } finally {
      closeDb(file)
    }
  })
})

describe('nativeWirings', () => {
  let home: string
  const saved = new Map<string, string | undefined>()

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-host-silence-home-'))
    for (const key of ['HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR', 'COPILOT_HOME', 'CODEX_HOME', 'KIMI_CODE_HOME', 'HERMES_HOME']) saved.set(key, process.env[key])
    process.env['HOME'] = home
    process.env['USERPROFILE'] = home
    process.env['CLAUDE_CONFIG_DIR'] = path.join(home, 'claude')
    process.env['COPILOT_HOME'] = path.join(home, 'copilot')
    process.env['CODEX_HOME'] = path.join(home, 'codex')
    process.env['KIMI_CODE_HOME'] = path.join(home, 'kimi')
    process.env['HERMES_HOME'] = path.join(home, 'hermes')
  })

  afterEach(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    saved.clear()
    fs.rmSync(home, { recursive: true, force: true })
  })

  it('names the wiring file each native row reads, under an isolated home', () => {
    const wiringFiles = new Map(nativeWirings().map((w) => [w.label, w.wiringFile]))
    // FORMAT-DERIVED: src/install.ts::settingsPath, user scope under CLAUDE_CONFIG_DIR.
    expect(wiringFiles.get('Claude Code (user)'), 'the Claude user row reads settings.json under CLAUDE_CONFIG_DIR').toBe(path.join(home, 'claude', 'settings.json'))
    // FORMAT-DERIVED: src/install.ts::settingsPath, project scope under the cwd's .claude directory.
    expect(wiringFiles.get('Claude Code (project)'), 'the Claude project row reads settings.json under the cwd').toBe(path.join(process.cwd(), '.claude', 'settings.json'))
    // FORMAT-DERIVED: src/bridges/codex_install.ts::installCodexFiles writes codexConfigPath, under CODEX_HOME.
    expect(wiringFiles.get('Codex'), 'the Codex row reads config.toml under CODEX_HOME').toBe(path.join(home, 'codex', 'config.toml'))
    // FORMAT-DERIVED: src/bridges/grok_install.ts::installGrokFiles writes grokConfigPath, under ~/.grok/hooks.
    expect(wiringFiles.get('Grok CLI'), 'the Grok row reads token-goat.json under ~/.grok/hooks').toBe(path.join(home, '.grok', 'hooks', 'token-goat.json'))
    // FORMAT-DERIVED: src/bridges/kimi_install.ts::installKimiFiles writes kimiConfigPath, under KIMI_CODE_HOME.
    expect(wiringFiles.get('Kimi Code'), 'the Kimi row reads config.toml under KIMI_CODE_HOME').toBe(path.join(home, 'kimi', 'config.toml'))
    // FORMAT-DERIVED: src/bridges/hermes_install.ts::hermesPaths writes hermesConfigPath, under HERMES_HOME.
    expect(wiringFiles.get('Hermes Agent'), 'the Hermes row reads config.yaml under HERMES_HOME').toBe(path.join(home, 'hermes', 'config.yaml'))
    // FORMAT-DERIVED: src/bridges/copilot_cli_install.ts::copilotCliConfigPath, user scope under COPILOT_HOME/hooks.
    expect(wiringFiles.get('Copilot CLI (user)'), 'the Copilot user row reads token-goat.json under COPILOT_HOME/hooks').toBe(path.join(home, 'copilot', 'hooks', 'token-goat.json'))
    // FORMAT-DERIVED: src/bridges/copilot_cli_install.ts::copilotCliProjectHooksDir, .github/hooks under the canonical cwd.
    expect(wiringFiles.get('Copilot CLI (project)'), 'the Copilot project row reads token-goat.json under .github/hooks').toBe(path.join(canonicalProjectRoot(process.cwd()), '.github', 'hooks', 'token-goat.json'))
  })

  it('FAILs a wired Codex host whose config and stats are both a window old, with no Codex call', () => {
    const installed = installCodex()
    // FORMAT-DERIVED: src/bridges/codex_install.ts::installCodex returns the config it wrote as configPath.
    expect(installed.configPath, 'installCodex writes the config the Codex row reads').toBe(path.join(home, 'codex', 'config.toml'))
    fs.utimesSync(installed.configPath, NOW - 8 * DAY, NOW - 8 * DAY)
    const file = seedStats(home, [{ ts: NOW - 8 * DAY, kind: 'symbol_read', harness: null }])
    try {
      const codex = nativeWirings().find((w) => w.label === 'Codex')
      expect(codex?.entries.length, 'installCodex leaves the Codex host wired').toBeGreaterThan(0)
      const row = codex && checkWiredHostSilence(codex, readHookCallsInWindow(file, NOW), NOW)
      expect(row?.status, 'a wired Codex host with no Codex call over an observed window must FAIL').toBe('fail')
      expect(row?.message, 'the message names the Codex host').toContain('Codex')
    } finally {
      closeDb(file)
    }
  })
})

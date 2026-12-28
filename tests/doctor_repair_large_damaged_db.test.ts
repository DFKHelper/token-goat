import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { runDoctorRepair } from '../src/cli_doctor.js'
import { formatCommandError } from '../src/command_error.js'
import { _resetDataDirCacheForTesting, globalDbPath } from '../src/constants.js'
import { closeAllDbs, getDb } from '../src/db.js'
import { invalidateConfigCache } from '../src/config.js'
import { isSqliteCorruptionError, quickCheckDb, smokeCheckDb } from '../src/db_integrity.js'
import { clearUpdateCheck, seedUpdateCheck } from './helpers/update-check.js'

/** PROVENANCE: HAND-DERIVED. The damage is the one tests/doctor_malformed_global_db.test.ts uses for a page the light check skips (an out-of-range next-page number written at the start of a middle overflow page); the preconditions below assert that smokeCheckDb passes it and quickCheckDb fails it, so the case is checked against SQLite and not against the code under test. The wanted behaviour is the brief's ruling for a large database. */
describe('doctor --repair on a database larger than the full-check size limit', () => {
  let home: string
  let root: string
  let dbFile: string

  function damageOneMiddlePage(): void {
    const db = getDb(dbFile)
    const pageSize = db.pragma('page_size', { simple: true }) as number
    const initialPageCount = db.pragma('page_count', { simple: true }) as number
    db.prepare('INSERT INTO chunks (file_path, start_line, end_line, text) VALUES (?, ?, ?, ?)').run('large.ts', 1, 10, 'x'.repeat(2 * 1024 * 1024))
    const pageCount = db.pragma('page_count', { simple: true }) as number
    closeAllDbs()
    const damagedPage = Math.floor((initialPageCount + pageCount) / 2)
    const bytes = fs.readFileSync(dbFile)
    bytes.writeUInt32BE(pageCount + 1, (damagedPage - 1) * pageSize)
    fs.writeFileSync(dbFile, bytes)
  }

  function movedAside(): string[] {
    return fs.readdirSync(path.dirname(dbFile)).filter((f) => f.startsWith('global.db.') && f.endsWith('.malformed'))
  }

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), '.tg-repair-large-home-'))
    root = fs.mkdtempSync(path.join(os.tmpdir(), '.tg-repair-large-root-'))
    vi.spyOn(process, 'cwd').mockReturnValue(root)
    vi.stubEnv('TOKEN_GOAT_HOME', home)
    vi.stubEnv('LOCALAPPDATA', home)
    vi.stubEnv('XDG_DATA_HOME', home)
    vi.stubEnv('HOME', home)
    vi.stubEnv('USERPROFILE', home)
    vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(home, '.claude'))
    vi.stubEnv('COPILOT_HOME', path.join(home, '.copilot'))
    vi.stubEnv('TOKEN_GOAT_EMBEDDINGS_ENABLED', '0')
    _resetDataDirCacheForTesting()
    invalidateConfigCache()
    seedUpdateCheck()
    dbFile = globalDbPath()
    fs.mkdirSync(path.dirname(dbFile), { recursive: true })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    closeAllDbs()
    clearUpdateCheck()
    vi.unstubAllEnvs()
    _resetDataDirCacheForTesting()
    invalidateConfigCache()
    fs.rmSync(home, { recursive: true, force: true })
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('the scratch damage is invisible to the light check and visible to the full one', () => {
    damageOneMiddlePage()
    expect(smokeCheckDb(dbFile)).toEqual({ ok: true })
    expect(quickCheckDb(dbFile)).toMatchObject({ ok: false, corrupt: true })
  })

  it('runs the full check without --fast, moves the damaged file aside, and warns first that it can take minutes', async () => {
    damageOneMiddlePage()
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const result = await runDoctorRepair({ dataDir: path.dirname(dbFile), rootDir: root, maxFullScanBytes: 1 })
    expect(result.repairs.some((r) => r.includes('Moved the malformed global.db aside'))).toBe(true)
    expect(movedAside()).toHaveLength(1)
    expect(quickCheckDb(dbFile)).toEqual({ ok: true })
    const lines = log.mock.calls.map((c) => String(c[0]))
    expect(lines[0] ?? '').toMatch(/full check.*minutes/i)
  })

  it('keeps the light check, and moves nothing, with --fast', async () => {
    damageOneMiddlePage()
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const result = await runDoctorRepair({ dataDir: path.dirname(dbFile), rootDir: root, maxFullScanBytes: 1, fast: true })
    expect(result.repairs.some((r) => r.includes('Moved the malformed global.db aside'))).toBe(false)
    expect(result.checkedIntegrity).toEqual({ ok: true, mode: 'smoke' })
    expect(movedAside()).toHaveLength(0)
    expect(log.mock.calls.map((c) => String(c[0])).join('\n')).not.toMatch(/minutes/i)
  })

  it('leaves an intact large database in place and says it was fully checked', async () => {
    getDb(dbFile)
    closeAllDbs()
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const result = await runDoctorRepair({ dataDir: path.dirname(dbFile), rootDir: root, maxFullScanBytes: 1 })
    expect(result.checkedIntegrity).toEqual({ ok: true, mode: 'full' })
    expect(movedAside()).toHaveLength(0)
  })

  it('prints no warning for a database under the limit', async () => {
    getDb(dbFile)
    closeAllDbs()
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const result = await runDoctorRepair({ dataDir: path.dirname(dbFile), rootDir: root })
    expect(result.checkedIntegrity).toEqual({ ok: true, mode: 'full' })
    expect(log.mock.calls.map((c) => String(c[0])).join('\n')).not.toMatch(/minutes/i)
  })
})

/** PROVENANCE: CAPTURE of the code names. "database disk image is malformed" with code SQLITE_CORRUPT is what better-sqlite3 and node:sqlite raise (the same pairs tests/doctor_malformed_global_db.test.ts pins); a lock error and a missing table are the near misses that must not point at --repair. */
describe('a command error from a damaged database', () => {
  it('names doctor --repair for a corruption code', () => {
    const e = Object.assign(new Error('database disk image is malformed'), { code: 'SQLITE_CORRUPT' })
    expect(isSqliteCorruptionError(e)).toBe(true)
    const text = formatCommandError(e)
    expect(text.startsWith('token-goat: database disk image is malformed')).toBe(true)
    expect(text).toContain('token-goat doctor --repair')
  })

  it('names it for a corruption message that carries no code', () => {
    expect(formatCommandError(new Error('database disk image is malformed'))).toContain('token-goat doctor --repair')
  })

  it('does not name it twice when the message already does', () => {
    const text = formatCommandError(new Error('database disk image is malformed; run: token-goat doctor --repair'))
    expect(text.split('doctor --repair')).toHaveLength(2)
  })

  it.each([
    Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' }),
    Object.assign(new Error('no such table: corrupted_cache'), { code: 'SQLITE_ERROR' }),
    new Error('ENOENT: no such file'),
  ])('leaves other errors alone: %s', (e) => {
    expect(formatCommandError(e)).not.toContain('doctor --repair')
  })
})

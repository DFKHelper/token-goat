/** The lock-holder recorder reached through its production callers: db.ts's global.db connection marks its write transactions, stats.ts marks its maintenance pass and names the holders when a lock refuses a stat write, and a hook's stat write that succeeds does none of it. Provenance: the held lock is CAPTURE (a real second connection holding BEGIN EXCLUSIVE on a real scratch global.db, the fixture of tests/stats_write_fails_fast_under_contention.test.ts, with no busy_timeout override on the connection under test, so the real SQLITE_BUSY code reaches recordStat); the marker and log formats are HAND-DERIVED from src/db_write_marks.ts; the host names are CAPTURE (the names getHarnessName() returned for each override in this file's own run, which is also asserted per row). The marker code sits below the host layer, so the per-host rows prove one result under each host's override rather than a host-specific path. Every row counts calls, files and log lines; none waits on a clock. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as vm from 'node:vm'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as Marks from '../src/db_write_marks.js'

let _testDataDir: string
const probe = vi.hoisted(() => ({ onRun: null as null | ((kind: string | null) => void) }))

vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return {
    ...original,
    dataDir: () => _testDataDir,
  }
})

// The real module, wrapped so a row can count the calls and look at the disk at the moment a marked write begins.
vi.mock('../src/db_write_marks.js', async (importOriginal) => {
  const original = await importOriginal<typeof Marks>()
  return {
    ...original,
    withDbWriteMark: vi.fn(<T>(dir: string, kind: string | null, run: () => T): T =>
      original.withDbWriteMark(dir, kind, () => {
        probe.onRun?.(kind)
        return run()
      }),
    ),
    recordLockHolders: vi.fn(original.recordLockHolders),
  }
})

import { COPILOT_CLI_HOOK_SCRIPT } from '../src/bridges/copilot_cli.js'
import { getHarnessName } from '../src/bridges/registry.js'
import { closeAllDbs, getDb, limitDbWaitsForHook } from '../src/db.js'
import {
  LOCK_HOLDER_LOG_NAME,
  readLockHolderSummary,
  recordLockHolders,
  setProcessWriteKind,
  UNMARKED_HOLDER,
  withDbWriteMark,
} from '../src/db_write_marks.js'
import { registerHook } from '../src/hook_registry.js'
import { reclaimIndex } from '../src/index_reclaim.js'
import { relayInProcess } from '../src/relay.js'
import { clearModuleCaches, clearPerRequestCaches } from '../src/reset.js'
import Database from '../src/sqlite_driver.js'
import { getGlobalDb, maybeRunStatsMaintenance, recordStat } from '../src/stats.js'

import { HARNESS_HOOK_PAYLOADS } from './fixtures/harness_hook_payloads.js'

let savedHarness: string | undefined

const globalDbFile = (): string => path.join(_testDataDir, 'global.db')
const markDir = (): string => path.join(_testDataDir, 'write-marks')

function markNames(): string[] {
  try {
    return fs.readdirSync(markDir()).sort()
  } catch {
    return []
  }
}

function markedKind(): string | undefined {
  try {
    return (JSON.parse(fs.readFileSync(path.join(markDir(), `${process.pid}.json`), 'utf8')) as { kind: string }).kind
  } catch {
    return undefined
  }
}

function holderRows(): Array<Record<string, unknown>> {
  try {
    return fs
      .readFileSync(path.join(_testDataDir, LOCK_HOLDER_LOG_NAME), 'utf8')
      .split('\n')
      .filter((l) => l.length > 0)
      .map((l) => JSON.parse(l) as Record<string, unknown>)
  } catch {
    return []
  }
}

const markCalls = (): number => vi.mocked(withDbWriteMark).mock.calls.length

/** The Copilot shim's event map, read from the script text it ships (a constant there, not an export). */
function copilotEventMap(): Record<string, string | undefined> {
  const literal = /const COPILOT_TO_TG_EVENT = (\{[^}]*\})/.exec(COPILOT_CLI_HOOK_SCRIPT)?.[1]
  if (literal === undefined) throw new Error('the Copilot shim no longer declares COPILOT_TO_TG_EVENT as an object literal')
  return vm.runInNewContext(`(${literal})`) as Record<string, string | undefined>
}

/** One real stat write lost to a real lock: a second connection holds BEGIN EXCLUSIVE on global.db while recordStat runs. */
function loseOneStatWriteToALock(kind = 'read_replacement'): void {
  getGlobalDb()
  const blocker = new Database(globalDbFile())
  blocker.pragma('busy_timeout = 0')
  blocker.exec('BEGIN EXCLUSIVE')
  try {
    recordStat(kind, 10, 20, undefined, 'a lost measurement')
  } finally {
    blocker.exec('ROLLBACK')
    blocker.close()
  }
}

beforeEach(() => {
  clearModuleCaches()
  savedHarness = process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
  _testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-write-marks-wiring-'))
  vi.mocked(withDbWriteMark).mockClear()
  vi.mocked(recordLockHolders).mockClear()
  probe.onRun = null
})

afterEach(() => {
  probe.onRun = null
  closeAllDbs()
  if (savedHarness === undefined) delete process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
  else process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = savedHarness
  clearPerRequestCaches()
  fs.rmSync(_testDataDir, { recursive: true, force: true })
})

describe('SqliteOptions.aroundOutermostTransaction', () => {
  it('wraps the outermost BEGIN..COMMIT only, says whether it declares a write, and passes the result and the error through', () => {
    const declared: boolean[] = []
    const db = new Database(':memory:', {
      aroundOutermostTransaction: (declaresWrite, run) => {
        declared.push(declaresWrite)
        return run()
      },
    })
    db.exec('CREATE TABLE t (n INTEGER)')

    expect(db.transaction(() => 7).deferred()).toBe(7)
    expect(
      db
        .transaction(() => {
          db.prepare('INSERT INTO t VALUES (1)').run()
          return db.transaction(() => 8)()
        })
        .immediate(),
    ).toBe(8)
    expect(db.transaction(() => 9).exclusive()).toBe(9)
    expect(declared, 'deferred is not a declared write; immediate and exclusive are; a nested savepoint is not wrapped again').toEqual([false, true, true])

    expect(() =>
      db
        .transaction(() => {
          throw new Error('boom')
        })
        .immediate(),
    ).toThrow('boom')
    expect(declared).toEqual([false, true, true, true])
    db.close()
  })
})

describe('db.ts: the global.db connection marks the write transactions it takes', () => {
  it('writes this process\'s marker before an immediate transaction begins and removes it after the commit', () => {
    const db = getDb(globalDbFile())
    let during: string[] = []
    let kindDuring: string | undefined

    db.transaction(() => {
      during = markNames()
      kindDuring = markedKind()
    }).immediate()

    expect(during).toEqual([`${process.pid}.json`])
    expect(kindDuring, 'an unnamed write is marked with the process kind').toBe('cli')
    expect(markNames(), 'the commit takes the marker down').toEqual([])
  })

  it('marks an exclusive transaction under the worker kind once the process has named itself the worker', () => {
    setProcessWriteKind('worker')
    let kindDuring: string | undefined

    getDb(globalDbFile()).transaction(() => {
      kindDuring = markedKind()
    }).exclusive()

    expect(kindDuring).toBe('worker')
  })

  it('does not mark a deferred transaction, which only reads', () => {
    let during: string[] = ['sentinel']

    getDb(globalDbFile()).transaction(() => {
      during = markNames()
    }).deferred()

    expect(during).toEqual([])
    expect(markCalls()).toBe(0)
  })

  it('keeps one marker across a nested savepoint', () => {
    const db = getDb(globalDbFile())
    const names: string[][] = []

    db.transaction(() => {
      names.push(markNames())
      db.transaction(() => {
        names.push(markNames())
      })()
      names.push(markNames())
    }).immediate()

    expect(names).toEqual([[`${process.pid}.json`], [`${process.pid}.json`], [`${process.pid}.json`]])
    expect(markCalls(), 'the savepoint path never reaches the marker').toBe(1)
  })

  it('takes the marker down when the transaction throws, and rethrows the error', () => {
    const boom = new Error('write failed')
    let seen = 0

    expect(() =>
      getDb(globalDbFile()).transaction(() => {
        seen = markNames().length
        throw boom
      }).immediate(),
    ).toThrow(boom)

    expect(seen).toBe(1)
    expect(markNames()).toEqual([])
  })

  it('marks nothing for a database other than the machine-wide global.db', () => {
    let during: string[] = ['sentinel']

    getDb(path.join(_testDataDir, 'project-index.db')).transaction(() => {
      during = markNames()
    }).immediate()

    expect(during).toEqual([])
    expect(markCalls()).toBe(0)
    expect(fs.existsSync(markDir()), 'no marker directory is created beside a scratch database').toBe(false)
  })

  it('marks in a CLI process and not in a hook: the same transaction, before and after limitDbWaitsForHook', () => {
    const db = getDb(globalDbFile())
    let inHook: string[] = ['sentinel']
    let inCli: string[] = []

    limitDbWaitsForHook()
    db.transaction(() => {
      inHook = markNames()
    }).immediate()
    const callsInHook = markCalls()

    limitDbWaitsForHook(false)
    db.transaction(() => {
      inCli = markNames()
    }).immediate()

    expect(inHook, 'a hook transaction carries no marker').toEqual([])
    expect(callsInHook, 'a hook transaction never reaches the marker code').toBe(0)
    expect(inCli, 'control: the same transaction in a CLI process is marked').toEqual([`${process.pid}.json`])
  })
})

describe('stats.ts: the maintenance pass is marked and a lost stat names its holders', () => {
  it('marks the maintenance passes as maintenance, with the marker on disk while they run, and skips the mark when the throttle holds', () => {
    const db = getGlobalDb()
    const seen: Array<{ kind: string | null; names: string[]; marked: string | undefined }> = []
    probe.onRun = (kind) => seen.push({ kind, names: markNames(), marked: markedKind() })

    maybeRunStatsMaintenance(db)

    expect(seen[0]).toEqual({ kind: 'maintenance', names: [`${process.pid}.json`], marked: 'maintenance' })
    expect(
      seen.every((s) => s.names.length === 1 && s.marked === 'maintenance'),
      'a transaction inside the pass joins its marker instead of replacing it',
    ).toBe(true)
    expect(markNames(), 'the marker is down once the pass returns').toEqual([])

    const maintenanceCalls = (): number => vi.mocked(withDbWriteMark).mock.calls.filter(([, kind]) => kind === 'maintenance').length
    const afterFirstPass = maintenanceCalls()
    maybeRunStatsMaintenance(db)
    expect(maintenanceCalls(), 'a pass the throttle skips takes no marker').toBe(afterFirstPass)
  })

  it('marks the VACUUM of a reclaim as reclaim, with the marker on disk while it runs, and leaves another database unmarked', () => {
    getGlobalDb()
    const seen: Array<{ kind: string | null; names: string[]; marked: string | undefined }> = []
    probe.onRun = (kind) => seen.push({ kind, names: markNames(), marked: markedKind() })

    reclaimIndex(globalDbFile())

    expect(seen).toEqual([{ kind: 'reclaim', names: [`${process.pid}.json`], marked: 'reclaim' }])
    expect(markNames(), 'the marker is down once the vacuum returns').toEqual([])

    reclaimIndex(path.join(_testDataDir, 'other.db'))
    expect(seen.length, 'a database other than global.db is vacuumed without a marker').toBe(1)
  })

  it('names the held maintenance marker as the holder when a lock refuses a stat write', () => {
    withDbWriteMark(_testDataDir, 'maintenance', () => loseOneStatWriteToALock())

    const rows = holderRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ kind: 'read_replacement', holders: ['maintenance'] })
    expect(readLockHolderSummary(undefined, 7)?.by_holder).toEqual({ maintenance: 1 })
  })

  it('logs the failure as unmarked when no live marker is held', () => {
    loseOneStatWriteToALock()

    expect(holderRows()).toHaveLength(1)
    expect(holderRows()[0]?.['holders']).toEqual([])
    expect(readLockHolderSummary(undefined, 7)?.by_holder).toEqual({ [UNMARKED_HOLDER]: 1 })
  })

  it.each(['claudecode', 'copilot_cli', 'codex'])('logs the same holder under the %s host: the marker code reads no host field', (host) => {
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = host
    clearPerRequestCaches()
    expect(getHarnessName(), 'the override must have taken effect, or this row proves nothing per host').toBe(host)

    withDbWriteMark(_testDataDir, 'maintenance', () => loseOneStatWriteToALock())

    expect(holderRows().map((r) => r['holders'])).toEqual([['maintenance']])
  })

  it('records no holder line for a write that failed for another reason than a lock', () => {
    const failing = {
      prepare: () => {
        throw Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR' })
      },
    } as unknown as Parameters<typeof recordStat>[3]

    recordStat('read_replacement', 1, 1, failing)

    expect(vi.mocked(recordLockHolders)).not.toHaveBeenCalled()
    expect(holderRows()).toEqual([])
  })
})

describe('the hook success path', () => {
  it('places no marker, writes no holder log and never reaches the recorder when a stat write succeeds', () => {
    limitDbWaitsForHook()
    getGlobalDb()

    recordStat('read_replacement', 100, 25, undefined, 'hook success')

    const landed = (getDb(globalDbFile()).prepare('SELECT COUNT(*) AS n FROM stats WHERE detail = ?').get('hook success') as { n: number }).n
    expect(landed, 'the write itself must have gone through').toBe(1)
    expect(markCalls(), 'no marker call on a hook success').toBe(0)
    expect(vi.mocked(recordLockHolders), 'no holder lookup on a hook success').not.toHaveBeenCalled()
    expect(fs.existsSync(markDir()), 'the marker directory was never created').toBe(false)
    expect(fs.existsSync(path.join(_testDataDir, LOCK_HOLDER_LOG_NAME)), 'the holder log was never created').toBe(false)
  })

  it('still attributes a stat write a lock refused, on the failure path only', () => {
    limitDbWaitsForHook()

    loseOneStatWriteToALock()

    expect(markCalls(), 'the hook marked nothing even though its write failed').toBe(0)
    expect(vi.mocked(recordLockHolders)).toHaveBeenCalledTimes(1)
    expect(holderRows()[0]).toMatchObject({ kind: 'read_replacement', holders: [] })
  })
})

describe.each([
  { host: 'claudecode', name: 'short Bash result (async detach)' },
  { host: 'copilot_cli', name: 'view result' },
  { host: 'codex', name: 'Bash result' },
])('the hook path on $host', ({ host, name }) => {
  /** The real fixture for this host, with its placeholders filled by this run's synthetic project dir and session id. */
  function hookInput(): { event: string; payload: unknown } {
    const found = HARNESS_HOOK_PAYLOADS.find((c) => c.harness === host && c.name === name)
    if (found?.payload === undefined) throw new Error(`no ${host} fixture named ${name}`)
    // A Copilot fixture names its host event (postToolUse); the shim's own map turns it into the tg event.
    const event = host === 'copilot_cli' ? copilotEventMap()[found.event] : found.event
    if (event === undefined) throw new Error(`${host} event ${found.event} has no tg event`)
    const proj = _testDataDir.split(path.sep).join('/')
    const filled = JSON.stringify(found.payload).split('{{PROJ}}').join(proj).split('{{SID}}').join('wiring-session-0001')
    return { event, payload: JSON.parse(filled) as unknown }
  }

  it('places no marker and writes no holder log when the hook stat write lands', async () => {
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = host
    expect(getHarnessName(), 'the override names this host in this row').toBe(host)
    limitDbWaitsForHook()
    getGlobalDb()
    const input = hookInput()

    await relayInProcess(input.event, input.payload)

    const landed = (getDb(globalDbFile()).prepare("SELECT COUNT(*) AS n FROM stats WHERE kind LIKE 'hook:%'").get() as { n: number }).n
    expect(landed, 'the hook stat row must land, or the rest of this row proves nothing').toBeGreaterThanOrEqual(1)
    expect(markCalls(), 'no marker call on a hook success').toBe(0)
    expect(fs.existsSync(markDir()), 'the marker directory was never created').toBe(false)
    expect(fs.existsSync(path.join(_testDataDir, LOCK_HOLDER_LOG_NAME)), 'the holder log was never created').toBe(false)
  })

  it('records a holder row with no holders when a lock refuses the hook stat write', async () => {
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = host
    expect(getHarnessName(), 'the override names this host in this row').toBe(host)
    limitDbWaitsForHook()
    getGlobalDb()
    const input = hookInput()
    const blocker = new Database(globalDbFile())
    blocker.pragma('busy_timeout = 0')
    blocker.exec('BEGIN EXCLUSIVE')
    try {
      await relayInProcess(input.event, input.payload)
    } finally {
      blocker.exec('ROLLBACK')
      blocker.close()
    }

    expect(markCalls(), 'the hook marked nothing even though its write was refused').toBe(0)
    expect(holderRows(), 'the refused hook write is named in the holder log').toContainEqual(
      expect.objectContaining({ kind: expect.stringMatching(/^hook:/), holders: [] }),
    )
  })
})

describe('a declared-write transaction inside a hook handler', () => {
  afterEach(() => {
    clearModuleCaches()
  })

  it('places no marker when the handler opens an .immediate() transaction on global.db (W1)', async () => {
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'claudecode'
    expect(getHarnessName(), 'the override names this host in this row').toBe('claudecode')
    limitDbWaitsForHook()
    getGlobalDb()
    let handled = false
    registerHook('post_tool_use', () => {
      handled = true
      // .immediate() declares a write whatever the body does; the db.ts wrapper must stay quiet here.
      getGlobalDb().transaction(() => getGlobalDb().prepare('SELECT 1').get()).immediate()
      return { hookType: 'pass' }
    })
    const found = HARNESS_HOOK_PAYLOADS.find((c) => c.harness === 'claudecode' && c.name === 'short Bash result (async detach)')
    if (found?.payload === undefined) throw new Error('no claudecode fixture for the W1 row')
    const proj = _testDataDir.split(path.sep).join('/')
    const payload = JSON.parse(JSON.stringify(found.payload).split('{{PROJ}}').join(proj).split('{{SID}}').join('wiring-session-0002')) as unknown

    await relayInProcess('post_tool_use', payload)

    expect(handled, 'the registered handler ran, or the zero below proves nothing').toBe(true)
    expect(markCalls(), 'a declared-write transaction inside a hook must not place a marker').toBe(0)
    expect(fs.existsSync(markDir()), 'the marker directory was never created').toBe(false)
  })
})

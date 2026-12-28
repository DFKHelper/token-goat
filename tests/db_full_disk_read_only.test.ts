import type * as DriverModule from '../src/sqlite_driver.js'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { tempDir } from './helpers/temp-config.js'

// HAND-DERIVED: the codes are SQLite's own result-code names for a full disk (SQLITE_FULL, SQLITE_IOERR_TRUNCATE, SQLITE_IOERR_SHMSIZE, SQLITE_IOERR_SHMMAP); the driver error is scripted, no disk is filled.
const script = vi.hoisted(() => ({ code: '' as string, walAttempts: 0 }))

vi.mock('../src/sqlite_driver.js', async (importOriginal) => {
  const original = await importOriginal<typeof DriverModule>()
  class Scripted extends original.default {
    override pragma(sql: string, opts?: { simple?: boolean }): unknown {
      if (script.code !== '' && sql.startsWith('journal_mode = WAL')) {
        script.walAttempts += 1
        throw Object.assign(new Error('disk I/O error'), { code: script.code })
      }
      return super.pragma(sql, opts)
    }
  }
  return { ...original, default: Scripted }
})

const { allowReadOnlyIndex, enableWalWithRetry, getDb, isReadOnlyDb, withHookDbWaits } = await import('../src/db.js')
const { clearModuleCaches } = await import('../src/reset.js')

const CODES = ['SQLITE_FULL', 'SQLITE_IOERR_TRUNCATE', 'SQLITE_IOERR_SHMSIZE', 'SQLITE_IOERR_SHMMAP']

let dbPath: string

beforeEach(() => {
  script.code = ''
  script.walAttempts = 0
  dbPath = path.join(tempDir(), 'global.db')
})

afterEach(() => {
  script.code = ''
  clearModuleCaches()
})

describe('an index the disk is too full to open read-write', () => {
  for (const code of CODES) {
    it(`${code}: the read commands get the read-only index after one WAL attempt`, () => {
      const seed = getDb(dbPath)
      seed.exec("INSERT INTO files (path, sha, language) VALUES ('a.ts', 'x', 'typescript')")
      clearModuleCaches()
      script.code = code
      script.walAttempts = 0
      allowReadOnlyIndex(() => undefined)
      const conn = withHookDbWaits(() => getDb(dbPath))
      expect(isReadOnlyDb(dbPath)).toBe(true)
      expect(conn.prepare('SELECT path FROM files').get()).toEqual({ path: 'a.ts' })
      expect(script.walAttempts).toBe(1)
    })

    it(`${code}: a writer fails on the first refusal instead of waiting out the window`, () => {
      let attempts = 0
      const conn = {
        pragma: (sql: string): unknown => {
          if (sql.includes('=')) {
            attempts += 1
            throw Object.assign(new Error('disk I/O error'), { code })
          }
          return 'delete'
        },
      }
      expect(() => enableWalWithRetry(conn, 5_000)).toThrow(/failed to enable WAL mode/)
      expect(attempts).toBe(1)
    })
  }

  it('a lock is still waited out: SQLITE_BUSY retries', () => {
    let attempts = 0
    const conn = {
      pragma: (sql: string): unknown => {
        if (sql.includes('=')) {
          attempts += 1
          if (attempts < 3) throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' })
          return 'wal'
        }
        return 'delete'
      },
    }
    enableWalWithRetry(conn, 5_000)
    expect(attempts).toBe(3)
  })
})

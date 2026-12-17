/** A held indexer lock on global.db must not busy-fail recordStat. The row lands in stats.db and the failure log stays empty. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let dataDirPath: string

vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, dataDir: () => dataDirPath }
})

import Database from '../src/sqlite_driver.js'
import { closeAllDbs } from '../src/db.js'
import { clearModuleCaches } from '../src/reset.js'
import { getGlobalDb, recordStat } from '../src/stats.js'

beforeEach(() => {
  clearModuleCaches()
  dataDirPath = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-stats-global-lock-'))
})

afterEach(() => {
  closeAllDbs()
  fs.rmSync(dataDirPath, { recursive: true, force: true })
})

describe('recordStat ignores a held global.db write lock', () => {
  it('inserts into stats.db and writes no failure log while global.db is in BEGIN IMMEDIATE', () => {
    getGlobalDb()
    const holder = new Database(path.join(dataDirPath, 'global.db'))
    holder.pragma('busy_timeout = 0')
    holder.exec('BEGIN IMMEDIATE')
    try {
      recordStat('read_replacement', 11, 7, undefined, 'under global lock')
      const logPath = path.join(dataDirPath, 'stats-write-failed.log')
      expect(fs.existsSync(logPath), 'a global.db lock is not a stats write failure').toBe(false)
      const stats = new Database(path.join(dataDirPath, 'stats.db'), { readonly: true })
      try {
        const row = stats.prepare('SELECT bytes_saved, tokens_saved FROM stats WHERE detail = ?').get('under global lock') as { bytes_saved: number; tokens_saved: number }
        expect(row.bytes_saved).toBe(11)
        expect(row.tokens_saved).toBe(7)
      } finally {
        stats.close()
      }
    } finally {
      holder.exec('ROLLBACK')
      holder.close()
    }
  })
})

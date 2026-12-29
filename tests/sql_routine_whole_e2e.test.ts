/** A MySQL routine with an inner block comes back whole through both shipping seams: the worker's real default indexer (no injected callback) and the built bundle's index then read. */

import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { closeDb } from '../src/db.js'
import { querySymbols } from '../src/index_reader.js'
import { normalizePath } from '../src/paths.js'
import { drainOnce, pendingEmbeddings } from '../src/worker.js'

import { runBundle, tgIsolatedEnv } from './helpers/bundle.js'

// HAND-DERIVED: a MySQL stored procedure with a handler block, written from the CREATE PROCEDURE and DELIMITER documentation (https://dev.mysql.com/doc/refman/8.4/en/create-procedure.html); the line numbers are counted by hand.
const SCRIPT = [
  'DELIMITER $$', // 1
  'CREATE PROCEDURE transfer_funds(IN src INT, IN dst INT)', // 2
  'BEGIN', // 3
  '  DECLARE EXIT HANDLER FOR SQLEXCEPTION', // 4
  '  BEGIN', // 5
  '    ROLLBACK;', // 6
  '  END;', // 7
  '  START TRANSACTION;', // 8
  '  UPDATE accounts SET bal = 0 WHERE id = src;', // 9
  '  COMMIT;', // 10
  'END$$', // 11
  'DELIMITER ;', // 12
  '',
].join('\n')

const tempDirs = new Set<string>()

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.add(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true })
  tempDirs.clear()
})

describe('MySQL routine with an inner block, real index path', () => {
  it('the worker default indexer stores the whole routine', async () => {
    const repo = tempDir('tg-sql-whole-repo-')
    const dataDir = tempDir('tg-sql-whole-data-')
    const file = normalizePath(path.join(repo, 'routines.sql'))
    fs.writeFileSync(file, SCRIPT)
    const queue = path.join(dataDir, 'queue', 'dirty.txt')
    fs.mkdirSync(path.dirname(queue), { recursive: true })
    fs.writeFileSync(queue, `${file}\n`)

    expect(drainOnce(dataDir)).toBe(1)
    await pendingEmbeddings()
    const dbPath = path.join(dataDir, 'global.db')
    try {
      expect(querySymbols({ name: 'transfer_funds' }, dbPath)).toMatchObject([
        { kind: 'sql_procedure', lineStart: 2, lineEnd: 11 },
      ])
    } finally {
      closeDb(dbPath)
    }
  })

  it('the built bundle reads the routine to its END$$ line', () => {
    const repo = tempDir('tg-sql-whole-bundle-repo-')
    const dataBase = tempDir('tg-sql-whole-bundle-data-')
    fs.writeFileSync(path.join(repo, 'routines.sql'), SCRIPT)
    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' })
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' })
    const env = tgIsolatedEnv(dataBase)

    const indexed = runBundle(['index', repo], { cwd: repo, env })
    expect(indexed.status, indexed.stderr).toBe(0)
    const read = runBundle(['read', 'routines.sql::transfer_funds'], { cwd: repo, env })
    expect(read.status, read.stderr).toBe(0)
    expect(read.stdout).toContain('COMMIT;')
    expect(read.stdout).toContain('END$$')
  }, 60_000)
})

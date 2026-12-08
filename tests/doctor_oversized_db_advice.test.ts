/** The oversized-index warning names what is actually recoverable instead of always recommending a VACUUM. Provenance: the freelist cases are CAPTURE, a database SQLite itself just wrote, checked against SQLite's own `freelist_count` and `page_size` pragmas. The message cases are HAND-DERIVED from a real `token-goat doctor` run on a 2,250 MB index whose VACUUM freed 1.3 MB and which held 3,186 scratch files indexed under the OS temp dir. */
import Database from 'better-sqlite3'
import * as fs from 'node:fs'
import * as path from 'node:path'

import { describe, expect, it } from 'vitest'

import { checkDbExists, freelistBytes, oversizeDbMessage, tableRowEstimates } from '../src/cli_doctor_index.js'
import { stripUnsafeSuggestions } from '../src/hint_suggestion_guard.js'
import { tempDir } from './helpers/temp-config.js'

const MB = 1024 * 1024

describe('freelistBytes', () => {
  it.each([4096, 65536])('matches SQLite\'s own freelist accounting at page size %i', (pageSize) => {
    const dbPath = path.join(tempDir(), 'free.db')
    const db = new Database(dbPath)
    db.pragma(`page_size = ${pageSize}`)
    db.exec('CREATE TABLE t (b BLOB)')
    const insert = db.prepare('INSERT INTO t VALUES (?)')
    for (let i = 0; i < 50; i++) insert.run(Buffer.alloc(pageSize * 2))
    db.exec('DELETE FROM t')
    const expected = (db.pragma('freelist_count', { simple: true }) as number) * (db.pragma('page_size', { simple: true }) as number)
    db.close()

    expect(expected, 'the fixture left no free pages, so a zero reading would pass').toBeGreaterThan(0)
    expect(freelistBytes(fs.readFileSync(dbPath).subarray(0, 100))).toBe(expected)
  })
})

describe('oversizeDbMessage', () => {
  it('says the file is live data instead of recommending a reclaim that frees nothing', () => {
    const msg = oversizeDbMessage('/data/global.db', 2250 * MB, 1.3 * MB, 0)
    expect(msg).toContain('live index data')
    expect(msg).not.toContain('`token-goat reclaim-index` returns')
  })

  it('sends temp-dir scratch rows to project prune', () => {
    const msg = oversizeDbMessage('/data/global.db', 2250 * MB, 1.3 * MB, 3186)
    expect(msg).toContain('`token-goat project prune` removes 3186 scratch files')
    expect(msg).not.toContain('live index data')
  })

  it('sends a file that is largely free pages to reclaim-index', () => {
    expect(oversizeDbMessage('/data/global.db', 2000 * MB, 900 * MB, 0)).toContain('`token-goat reclaim-index` returns the 900 MB')
  })

  // HAND-DERIVED: category byte counts are constructed by this test, not read off the message's own formatter.
  it('names the dominant category and its shrink command before the smaller ones', () => {
    const msg = oversizeDbMessage('/data/global.db', 2250 * MB, 1.3 * MB, 0, [
      { name: 'embedding vectors', bytes: 320 * MB, command: "'token-goat reclaim-index --rebuild' drops them" },
      { name: 'symbol bodies', bytes: 160 * MB, command: "'token-goat reclaim-index --rebuild' drops and re-derives them" },
      { name: 'stats detail', bytes: 10 * MB, command: 'ages out on its own (180-day retention)' },
    ])
    expect(msg).toContain('embedding vectors 320 MB')
    expect(msg.indexOf('embedding vectors')).toBeLessThan(msg.indexOf('symbol bodies'))
    expect(msg).toContain("reclaim-index --rebuild")
  })

  // HAND-DERIVED: project roots and file counts are constructed by this test, not read off the message's own formatter.
  it('names top project consumers when present', () => {
    const msg = oversizeDbMessage('/data/global.db', 2250 * MB, 1.3 * MB, 0, [], [
      { root: '/repos/large-frontend', fileCount: 8400 },
      { root: '/repos/backend-service', fileCount: 3120 },
    ])
    expect(msg).toContain('Top index consumers:')
    expect(msg).toContain('large-frontend (8400 files)')
    expect(msg).toContain('backend-service (3120 files)')
  })

  // Regression: the warning named the largest projects and stopped, so the one command that shrinks symbols and refs (most of any large index) went unsaid, and the only remedies offered were a reclaim that re-derives the same rows and a prune of scratch files there were none of. HAND-DERIVED: roots, counts and sizes are constructed by this test.
  it('names the command that takes the largest project out of the index, by its full path, and the threshold as the alternative', () => {
    const msg = oversizeDbMessage('/data/global.db', 4899 * MB, 1.2 * MB, 0, [], [
      { root: '/repos/huge-monorepo', fileCount: 27051 },
      { root: '/repos/website', fileCount: 8306 },
    ])
    expect(msg).toContain('`token-goat project exclude "/repos/huge-monorepo"` removes its rows, then `token-goat reclaim-index` returns the space.')
    expect(msg).toContain('If this size is expected, raise indexing.max_db_size_mb above 4899.')
  })

  // Regression: the exclude command sat in single quotes, so the suggestion guard read on past its closing `"` to the line's end, met the `'` outside the quotes, and replaced the command with its omitted-command placeholder. HAND-DERIVED: the root, a path holding a space, is constructed by this test.
  it('keeps the exclude command intact through the suggestion guard, for a root holding a space', () => {
    const msg = oversizeDbMessage('/data/global.db', 4899 * MB, 1.2 * MB, 0, [], [{ root: '/repos/my monorepo', fileCount: 27051 }])
    expect(msg).toContain('`token-goat project exclude "/repos/my monorepo"`')
    expect(stripUnsafeSuggestions(msg)).toBe(msg)
  })

  it('still offers the threshold when no project can be named', () => {
    const msg = oversizeDbMessage('/data/global.db', 2250 * MB, 1.3 * MB, 0)
    expect(msg).not.toContain('project exclude')
    expect(msg).toContain('raise indexing.max_db_size_mb above 2250.')
  })

  // Both halves answer different questions -- which table holds the bytes, and which project put them there -- so the merged message must carry both rather than one displacing the other.
  it('carries the category breakdown and the top consumers in the same message', () => {
    const msg = oversizeDbMessage('/data/global.db', 2250 * MB, 1.3 * MB, 0, [{ name: 'symbol bodies', bytes: 160 * MB, command: "'token-goat reclaim-index --rebuild' drops and re-derives them" }], [{ root: '/repos/large-frontend', fileCount: 8400 }])
    expect(msg).toContain('symbol bodies 160 MB')
    expect(msg).toContain('large-frontend (8400 files)')
  })
})

// HAND-DERIVED: the table names and row counts are built here, not read off the doctor's own estimator.
function oversizedDataDir(): string {
  const dataDir = tempDir()
  const db = new Database(path.join(dataDir, 'global.db'))
  db.exec('CREATE TABLE small_t (x INTEGER)')
  db.exec('INSERT INTO small_t VALUES (1), (2), (3)')
  db.exec('CREATE TABLE big_rows (payload BLOB)')
  const insert = db.prepare('INSERT INTO big_rows VALUES (?)')
  for (let i = 0; i < 3000; i++) insert.run(Buffer.alloc(1024))
  // A dropped table leaves its pages on the freelist, so the file has free pages to report.
  db.exec('CREATE TABLE scratch (payload BLOB)')
  const scratch = db.prepare('INSERT INTO scratch VALUES (?)')
  for (let i = 0; i < 2000; i++) scratch.run(Buffer.alloc(1024))
  db.exec('DROP TABLE scratch')
  db.close()
  return dataDir
}

describe('checkDbExists when the page walk is skipped', () => {
  // maxFullScanBytes: 1 skips the walk by size alone; fast mode skips it too but names no tables.
  it('names the largest table by row estimate and keeps the skip notice', () => {
    const message = String(checkDbExists(oversizedDataDir(), 1, undefined, { maxFullScanBytes: 1 }).message)
    // big_rows is listed first, and the ';' means another table follows it in the same list.
    expect(message).toContain('Biggest tables (estimated rows; a full size check was skipped because the file is large): big_rows ~3000 rows;')
    expect(message).toContain('full page-by-page quick_check skipped due to size')
  })

  it('prints the free-page bytes on the same skipped-walk path', () => {
    const message = String(checkDbExists(oversizedDataDir(), 1, undefined, { maxFullScanBytes: 1 }).message)
    // the dropped scratch table leaves a nonzero figure, whichever sentence carries it
    expect(message).toMatch(/[1-9]\d* MB of it (?:that )?is free pages/)
  })

  it('names no table in fast mode, where the row estimate is not read', () => {
    const message = String(checkDbExists(oversizedDataDir(), 1, undefined, { fast: true, maxFullScanBytes: 1 }).message)
    expect(message).toContain('global.db is')
    expect(message).not.toContain('Biggest tables')
    expect(message).not.toContain('big_rows')
  })

  it('prints the free-page bytes in fast mode and still names no table', () => {
    const message = String(checkDbExists(oversizedDataDir(), 1, undefined, { fast: true, maxFullScanBytes: 1 }).message)
    expect(message).toMatch(/[1-9]\d* MB of it (?:that )?is free pages/)
    expect(message).not.toContain('Biggest tables')
    expect(message).not.toContain('big_rows')
  })

  it('says the row estimate is unavailable and why, instead of printing an empty list', () => {
    const missing = tableRowEstimates(path.join(tempDir(), 'missing.db'))
    expect(missing).toEqual({ tables: [], unavailable: expect.stringContaining('file not found') })
    const message = oversizeDbMessage(path.join(tempDir(), 'global.db'), 3 * MB, 0, 0, [], [], 1, false, missing)
    expect(message).toContain('Could not estimate which tables are biggest (file not found')
  })
})

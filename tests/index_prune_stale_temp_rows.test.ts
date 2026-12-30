/** The periodic sweep drops index rows of files under the system temp folder that were indexed more than a day ago, and keeps the rows of a project whose own root is under temp. Provenance: HAND-DERIVED from the `files` and `known_roots` tables in src/db.ts (`indexed_at` is seconds, `known_roots.root` is the project folder); the rows are inserted directly, so no producer is restated, and the sweep is driven with an injected clock. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { closeAllDbs, getDb } from '../src/db.js'
import { findStaleTempRows, sweepKnownRoots } from '../src/index_prune.js'
import { normalizePath } from '../src/util.js'

const NOW_MS = Date.UTC(2026, 11, 30, 12, 0, 0)
const DAY_S = 86_400

let dataDir: string
let dbPath: string
let tempProject: string
let strayDir: string
const farFromTemp = path.join(path.parse(os.tmpdir()).root, `tg-not-temp-${process.pid}`, 'a.ts')

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-stale-temp-data-'))
  dbPath = path.join(dataDir, 'global.db')
  tempProject = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-stale-temp-proj-'))
  strayDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-stale-temp-stray-'))
})

afterEach(() => {
  closeAllDbs()
  for (const d of [dataDir, tempProject, strayDir]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

function addRow(file: string, indexedAtSec: number | null): string {
  const key = normalizePath(file)
  getDb(dbPath)
    .prepare('INSERT INTO files (path, sha, mtime, language, indexed_at) VALUES (?, ?, ?, ?, ?)')
    .run(key, 'a'.repeat(40), 1, 'typescript', indexedAtSec)
  return key
}

function present(key: string): boolean {
  return getDb(dbPath).prepare('SELECT 1 FROM files WHERE path = ?').get(key) !== undefined
}

describe('sweepKnownRoots and rows under the system temp folder', () => {
  it('drops an old temp row, keeps a young one, a row with no time, a row outside temp, and a temp project row', () => {
    const old = addRow(path.join(strayDir, 'old.ts'), NOW_MS / 1000 - 2 * DAY_S)
    const young = addRow(path.join(strayDir, 'young.ts'), NOW_MS / 1000 - 3600)
    const unstamped = addRow(path.join(strayDir, 'unstamped.ts'), null)
    const outside = addRow(farFromTemp, NOW_MS / 1000 - 30 * DAY_S)
    const projectFile = path.join(tempProject, 'src', 'p.ts')
    fs.mkdirSync(path.dirname(projectFile), { recursive: true })
    fs.writeFileSync(projectFile, 'export const p = 1\n')
    const inProject = addRow(projectFile, NOW_MS / 1000 - 40 * DAY_S)
    getDb(dbPath).prepare('INSERT INTO known_roots (root, last_seen_ms) VALUES (?, ?)').run(normalizePath(tempProject), NOW_MS)

    const result = sweepKnownRoots(dbPath, { now: NOW_MS })

    expect(present(old), 'an old row under temp, in no temp project').toBe(false)
    expect(present(young)).toBe(true)
    expect(present(unstamped)).toBe(true)
    expect(present(outside)).toBe(true)
    expect(present(inProject), 'a project whose own root is under temp keeps its rows').toBe(true)
    expect(result.prunedRows).toBe(1)
  })

  it('counts and removes nothing in a dry run', () => {
    const old = addRow(path.join(strayDir, 'old.ts'), NOW_MS / 1000 - 2 * DAY_S)
    const result = sweepKnownRoots(dbPath, { now: NOW_MS, dryRun: true })
    expect(present(old)).toBe(true)
    expect(result.prunedRows).toBe(1)
  })
})

describe('findStaleTempRows and a scan limit', () => {
  it('finds an old row behind more young and protected rows than the limit', () => {
    const limit = 3
    for (let i = 0; i < limit + 2; i++) addRow(path.join(strayDir, `a-young-${i}.ts`), NOW_MS / 1000 - 60)
    for (let i = 0; i < limit + 2; i++) addRow(path.join(tempProject, `b-protected-${i}.ts`), NOW_MS / 1000 - 9 * DAY_S)
    const old = addRow(path.join(strayDir, 'z-old.ts'), NOW_MS / 1000 - 9 * DAY_S)

    const found = findStaleTempRows(dbPath, [normalizePath(tempProject)], NOW_MS, limit)

    expect(found).toEqual([old])
  })

  it('stops after the limit of old rows', () => {
    for (let i = 0; i < 5; i++) addRow(path.join(strayDir, `old-${i}.ts`), NOW_MS / 1000 - 9 * DAY_S)
    expect(findStaleTempRows(dbPath, [], NOW_MS, 2)).toHaveLength(2)
  })
})

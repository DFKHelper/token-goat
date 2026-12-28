import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { cmdProject } from '../src/config_commands.js'
import { invalidateConfigCache, loadPersistedConfig, saveConfig } from '../src/config.js'
import { globalDbPath } from '../src/constants.js'
import { closeAllDbs, getDb } from '../src/db.js'
import { BLOCKED_PURGE_BATCH, findFilesUnderBlockedRoot, pruneBlockedRoot, sweepKnownRoots } from '../src/index_prune.js'
import { canonicalizeIndexPath } from '../src/parser.js'
import { spyOnWrite, type WriteSpy } from './setup/spy-stdio.js'

// Provenance: HAND-DERIVED from the three ways the brief names for rows to outlive an exclusion: an index run that wrote them after the purge, a refused delete (a trigger stands in for the lock), and a blocked_roots entry added by hand. Rows are inserted straight into `files`, the table every purge reads; the paths are made up.
let root: string
let dbPath: string
let savedBlocked: string[]
let out: string[]
let spy: WriteSpy

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-repurge-'))
  dbPath = globalDbPath()
  savedBlocked = loadPersistedConfig().worker.blocked_roots
  out = []
  spy = spyOnWrite(process.stdout, out)
})

afterEach(() => {
  spy.mockRestore()
  const cfg = loadPersistedConfig()
  cfg.worker.blocked_roots = savedBlocked
  saveConfig(cfg)
  invalidateConfigCache()
  const db = getDb(dbPath)
  db.exec('DROP TRIGGER IF EXISTS refuse_file_delete')
  db.prepare("DELETE FROM files WHERE path LIKE ? ESCAPE '!'").run(`${canonicalizeIndexPath(root).replace(/[%_!]/g, '!$&')}%`)
  db.prepare('DELETE FROM known_roots WHERE root LIKE ?').run(`${canonicalizeIndexPath(root)}%`)
  closeAllDbs()
  fs.rmSync(root, { recursive: true, force: true })
})

function addRow(dir: string, name: string): string {
  // The file stays on disk: a row for a deleted file is pruned by the dead-row pass, which would hide the exclusion purge under test.
  fs.writeFileSync(path.join(dir, name), 'x')
  const full = canonicalizeIndexPath(path.join(dir, name))
  getDb(dbPath).prepare("INSERT INTO files (path, sha, mtime, language, indexed_at) VALUES (?, 'x', 0, 'typescript', 0)").run(full)
  return full
}

function blockByHand(dir: string): void {
  const cfg = loadPersistedConfig()
  cfg.worker.blocked_roots = [...cfg.worker.blocked_roots, dir]
  saveConfig(cfg)
  invalidateConfigCache()
}

const rowsUnder = (dir: string): number => findFilesUnderBlockedRoot(dir, dbPath).length

describe('project exclude on a folder that is already excluded', () => {
  it('purges the rows an index run wrote after the first exclusion, and says it removed them', () => {
    const dir = path.join(root, 'secrets')
    fs.mkdirSync(dir)
    blockByHand(dir)
    addRow(dir, 'a.ts')
    addRow(dir, 'b.ts')

    cmdProject({ action: 'exclude', pathArg: dir })

    expect(rowsUnder(dir)).toBe(0)
    const text = out.join('')
    expect(text).toContain('Already excluded')
    expect(text).toContain('Removed 2 already-indexed files')
  })

  it('says how many rows are left when a delete was refused, and keeps them listed as left', () => {
    const dir = path.join(root, 'secrets')
    fs.mkdirSync(dir)
    addRow(dir, 'a.ts')
    getDb(dbPath).exec("CREATE TRIGGER refuse_file_delete BEFORE DELETE ON files BEGIN SELECT RAISE(ABORT, 'database is locked'); END")

    cmdProject({ action: 'exclude', pathArg: dir })

    expect(rowsUnder(dir)).toBe(1)
    expect(out.join('')).toContain('1 indexed file under it could not be removed')
  })

  it('reports the rows left in the --json result too', () => {
    const dir = path.join(root, 'secrets')
    fs.mkdirSync(dir)
    addRow(dir, 'a.ts')
    getDb(dbPath).exec("CREATE TRIGGER refuse_file_delete BEFORE DELETE ON files BEGIN SELECT RAISE(ABORT, 'database is locked'); END")

    cmdProject({ action: 'exclude', pathArg: dir, json: true })

    const parsed = JSON.parse(out.join('')) as { leftInIndex: number }
    expect(parsed.leftInIndex).toBe(1)
  })
})

describe('sweepKnownRoots on an excluded folder inside a live project', () => {
  function liveProjectWithExcludedFolder(): { project: string; excluded: string } {
    const project = path.join(root, 'proj')
    const excluded = path.join(project, 'private')
    fs.mkdirSync(excluded, { recursive: true })
    getDb(dbPath).prepare('INSERT INTO known_roots (root, last_seen_ms, first_missing_ms) VALUES (?, 0, NULL)').run(canonicalizeIndexPath(project))
    blockByHand(excluded)
    return { project, excluded }
  }

  it('purges the rows under the excluded folder and keeps the project\'s other rows', () => {
    const { project, excluded } = liveProjectWithExcludedFolder()
    addRow(excluded, 'key.ts')
    const keep = addRow(project, 'keep.ts')

    const result = sweepKnownRoots(dbPath, { now: 10, missingGraceMs: 1000 })

    expect(rowsUnder(excluded)).toBe(0)
    expect((getDb(dbPath).prepare('SELECT path FROM files WHERE path = ?').get(keep) as { path: string } | undefined)?.path).toBe(keep)
    expect(result.prunedRows).toBe(1)
  })

  it('removes at most one batch per call of the purge and refreshes the heartbeat between batches', () => {
    const { excluded } = liveProjectWithExcludedFolder()
    const total = BLOCKED_PURGE_BATCH * 2 + 5
    const ins = getDb(dbPath).prepare("INSERT INTO files (path, sha, mtime, language, indexed_at) VALUES (?, 'x', 0, 'typescript', 0)")
    for (let i = 0; i < total; i++) {
      fs.writeFileSync(path.join(excluded, `f${i}.ts`), 'x')
      ins.run(canonicalizeIndexPath(path.join(excluded, `f${i}.ts`)))
    }

    expect(pruneBlockedRoot(excluded, dbPath, BLOCKED_PURGE_BATCH)).toHaveLength(BLOCKED_PURGE_BATCH)
    expect(rowsUnder(excluded)).toBe(total - BLOCKED_PURGE_BATCH)

    let beats = 0
    sweepKnownRoots(dbPath, { now: 10, missingGraceMs: 1000, onRoot: () => { beats += 1 } })

    expect(rowsUnder(excluded)).toBe(0)
    // One beat for the project, one per batch removed afterwards.
    expect(beats).toBeGreaterThanOrEqual(3)
  })

  it('leaves the rows alone on a dry run', () => {
    const { excluded } = liveProjectWithExcludedFolder()
    addRow(excluded, 'key.ts')

    const result = sweepKnownRoots(dbPath, { now: 10, missingGraceMs: 1000, dryRun: true })

    expect(rowsUnder(excluded)).toBe(1)
    expect(result.prunedRows).toBe(1)
  })

  it('does nothing and reports nothing when no folder is excluded', () => {
    const project = path.join(root, 'proj')
    fs.mkdirSync(project)
    getDb(dbPath).prepare('INSERT INTO known_roots (root, last_seen_ms, first_missing_ms) VALUES (?, 0, NULL)').run(canonicalizeIndexPath(project))
    const keep = addRow(project, 'keep.ts')
    fs.writeFileSync(path.join(project, 'keep.ts'), 'x')

    const result = sweepKnownRoots(dbPath, { now: 10, missingGraceMs: 1000 })

    expect(result.prunedRows).toBe(0)
    expect(result.prunedRoots).toEqual([])
    expect(getDb(dbPath).prepare('SELECT 1 AS x FROM files WHERE path = ?').get(keep)).toBeDefined()
  })
})

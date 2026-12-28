import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { invalidateConfigCache, loadPersistedConfig, saveConfig } from '../src/config.js'
import { closeAllDbs, getDb } from '../src/db.js'
import { canonicalizeIndexPath } from '../src/parser.js'
import { runWorkerLoop } from '../src/worker.js'
import { workerPidPath } from '../src/worker_lifecycle.js'

// Provenance: HAND-DERIVED. The real worker loop runs its known-roots sweep on its first pass, with the default sweep and no injected callback; the live project, the excluded folder inside it and the rows are made up.
let dir = ''
let savedBlocked: string[] = []

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-worker-excl-'))
  fs.mkdirSync(path.join(dir, 'queue'), { recursive: true })
  savedBlocked = loadPersistedConfig().worker.blocked_roots
})

afterEach(() => {
  const cfg = loadPersistedConfig()
  cfg.worker.blocked_roots = savedBlocked
  saveConfig(cfg)
  invalidateConfigCache()
  closeAllDbs()
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('the worker loop with an excluded folder inside a live project', () => {
  it('purges the folder\'s rows through the real sweep and keeps the rest of the project', async () => {
    const project = path.join(dir, 'projects', 'app')
    const excluded = path.join(project, 'private')
    fs.mkdirSync(excluded, { recursive: true })
    const db = getDb(path.join(dir, 'global.db'))
    db.prepare('INSERT INTO known_roots (root, last_seen_ms, first_missing_ms) VALUES (?, 0, NULL)').run(canonicalizeIndexPath(project))
    const ins = db.prepare("INSERT INTO files (path, sha, mtime, language, indexed_at) VALUES (?, 'x', 0, 'typescript', 0)")
    // Both files stay on disk: a row for a deleted file is pruned by the dead-row pass, which would hide the purge under test.
    fs.writeFileSync(path.join(excluded, 'key.ts'), 'x')
    ins.run(canonicalizeIndexPath(path.join(excluded, 'key.ts')))
    const keep = canonicalizeIndexPath(path.join(project, 'keep.ts'))
    ins.run(keep)
    fs.writeFileSync(path.join(project, 'keep.ts'), 'x')
    const cfg = loadPersistedConfig()
    cfg.worker.blocked_roots = [...cfg.worker.blocked_roots, excluded]
    saveConfig(cfg)
    invalidateConfigCache()
    fs.writeFileSync(workerPidPath(dir), `${process.pid}\n`)
    let clock = 0
    let checks = 0

    await runWorkerLoop(dir, 1, () => ++checks > 2, {
      pidFileGraceMs: 60_000,
      idleExitMs: 600_000,
      rssRetireBytes: 0,
      memoryRssBytes: () => 0,
      maxLifetimeMs: 600_000,
      maxRssBytes: Number.MAX_SAFE_INTEGER,
      clockMs: () => (clock += 1),
      rssBytes: () => 0,
    })

    const left = (getDb(path.join(dir, 'global.db')).prepare('SELECT path FROM files ORDER BY path').all() as Array<{ path: string }>).map((r) => r.path)
    expect(left).toEqual([keep])
  })
})

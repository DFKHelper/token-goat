// HAND-DERIVED: the daemon's 24-hour known-roots sweep hands the sweep a progress callback that refreshes the drain heartbeat for the daemon's own data dir, once per known root, while the sweep runs; the real sweep is used, only its entry is wrapped to mark when it is running.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as IndexPruneModule from '../src/index_prune.js'
import type * as LifecycleModule from '../src/worker_lifecycle.js'

const probe = vi.hoisted(() => ({ inSweep: false, beats: [] as string[] }))
vi.mock('../src/index_prune.js', async (importOriginal) => {
  const actual = await importOriginal<typeof IndexPruneModule>()
  return {
    ...actual,
    sweepKnownRoots: (...args: Parameters<typeof actual.sweepKnownRoots>) => {
      probe.inSweep = true
      try {
        return actual.sweepKnownRoots(...args)
      } finally {
        probe.inSweep = false
      }
    },
  }
})
vi.mock('../src/worker_lifecycle.js', async (importOriginal) => {
  const actual = await importOriginal<typeof LifecycleModule>()
  return {
    ...actual,
    writeDrainHeartbeat: (dir: string, force?: boolean) => {
      if (probe.inSweep) probe.beats.push(dir)
      actual.writeDrainHeartbeat(dir, force)
    },
  }
})

import { closeAllDbs, getDb } from '../src/db.js'
import { runWorkerLoop } from '../src/worker.js'
import { workerPidPath } from '../src/worker_lifecycle.js'

let dir = ''

describe('the worker loop known-roots sweep', () => {
  beforeEach(() => {
    probe.inSweep = false
    probe.beats = []
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-sweep-beat-'))
    fs.mkdirSync(path.join(dir, 'queue'), { recursive: true })
  })
  afterEach(() => {
    closeAllDbs()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('refreshes the daemon heartbeat once per known root while the real sweep runs', async () => {
    const insert = getDb(path.join(dir, 'global.db')).prepare('INSERT INTO known_roots (root, last_seen_ms) VALUES (?, ?)')
    for (const name of ['a', 'b', 'c']) insert.run(path.join(dir, 'projects', name), Date.now())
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
    expect(probe.beats).toEqual([dir, dir, dir])
  })
})

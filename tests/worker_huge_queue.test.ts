/** A queue of 200,000 paths drains on the worker's default path without a RangeError from spread arguments, and an edited real file among them is indexed. HAND-DERIVED: the 120,000-125,000 argument limit was measured on this Node by the bugcheck; the count here is above it. */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { closeDb } from '../src/db.js'
import { readPendingDirtyPathsStrict } from '../src/dirty_queue.js'
import { querySymbols } from '../src/index_reader.js'
import { normalizePath } from '../src/paths.js'
import { drainOnce, pendingEmbeddings } from '../src/worker.js'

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

const HUGE = 200_000

describe('a huge dirty queue', () => {
  it('drains 200,000 pending paths without a throw and indexes the real file among them', async () => {
    const repo = tempDir('tg-huge-queue-repo-')
    const real = normalizePath(path.join(repo, 'real.ts'))
    fs.writeFileSync(real, 'export function hugeQueueSurvivor(): number {\n  return 1\n}\n')
    const dataDir = tempDir('tg-huge-queue-data-')
    const queue = path.join(dataDir, 'queue', 'dirty.txt')
    fs.mkdirSync(path.dirname(queue), { recursive: true })
    const lines = [real]
    for (let i = 0; i < HUGE; i++) lines.push(path.join(repo, 'ghost', `f${i}.ts`).replaceAll('\\', '/'))
    fs.writeFileSync(queue, `${lines.join('\n')}\n`)

    expect(() => drainOnce(dataDir)).not.toThrow()
    await pendingEmbeddings()

    const dbPath = path.join(dataDir, 'global.db')
    try {
      expect(querySymbols({ name: 'hugeQueueSurvivor' }, dbPath)).toHaveLength(1)
    } finally {
      closeDb(dbPath)
    }
  })

  it('reads 200,000 pending paths strictly without a RangeError', () => {
    const dataDir = tempDir('tg-huge-queue-read-')
    const queue = path.join(dataDir, 'queue', 'dirty.txt')
    fs.mkdirSync(path.dirname(queue), { recursive: true })
    const lines: string[] = []
    for (let i = 0; i < HUGE; i++) lines.push(`/x/f${i}.ts`)
    fs.writeFileSync(queue, `${lines.join('\n')}\n`)
    expect(readPendingDirtyPathsStrict(dataDir)).toHaveLength(HUGE)
  })
})

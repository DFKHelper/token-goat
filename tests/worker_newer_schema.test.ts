/** A worker that meets an index written by a newer build ends and hands the index over: it logs one line, keeps the queued paths and removes its own pid file, and no other database error ends it. */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { closeAllDbs, getDb, SCHEMA_VERSION } from '../src/db.js'
import { dirtyQueuePathFor, listDrainingFiles } from '../src/dirty_queue.js'
import { runWorkerLoop } from '../src/worker.js'
import { workerErrorLogPath, workerPidPath } from '../src/worker_lifecycle.js'

let dir = ''
let source = ''

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-newer-schema-'))
  fs.mkdirSync(path.join(dir, 'queue'), { recursive: true })
  source = path.join(dir, 'a.ts')
  fs.writeFileSync(source, 'export const a = 1\n')
})

afterEach(() => {
  closeAllDbs()
  fs.rmSync(dir, { recursive: true, force: true })
})

function stampDatabase(version: number): void {
  const db = getDb(path.join(dir, 'global.db'))
  db.pragma(`user_version = ${version}`)
  closeAllDbs()
}

async function runLoop(maxChecks: number): Promise<number> {
  fs.writeFileSync(workerPidPath(dir), `${process.pid}\n`)
  fs.writeFileSync(dirtyQueuePathFor(dir), `${source}\n`)
  let checks = 0
  await runWorkerLoop(dir, 1, () => ++checks > maxChecks, { pidFileGraceMs: 60_000, idleExitMs: 600_000 })
  return checks
}

function queuedText(): string {
  const files = [dirtyQueuePathFor(dir), ...listDrainingFiles(dirtyQueuePathFor(dir))]
  return files.map((f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '')).join('')
}

describe('a worker meeting an index from a newer build', () => {
  it('logs one line, removes its pid file, keeps the queued path and ends', async () => {
    stampDatabase(SCHEMA_VERSION + 1)
    const checks = await runLoop(40)
    expect(checks, 'the loop ended on its own, well before the test would have stopped it').toBeLessThan(40)
    expect(fs.existsSync(workerPidPath(dir))).toBe(false)
    const lines = fs.readFileSync(workerErrorLogPath(dir), 'utf8').split('\n').filter((l) => l.includes('newer'))
    expect(lines.filter((l) => l.includes('worker ending'))).toHaveLength(1)
    expect(queuedText()).toContain(source)
  })

  it('keeps running through a database error that is not the newer-schema one', async () => {
    stampDatabase(SCHEMA_VERSION)
    fs.writeFileSync(path.join(dir, 'global.db'), 'not a database, but long enough to be read as one'.repeat(40))
    const checks = await runLoop(8)
    expect(checks, 'only the test stopped the loop').toBeGreaterThan(8)
    expect(fs.existsSync(workerPidPath(dir))).toBe(true)
  })
})

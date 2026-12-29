import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { closeDb } from '../src/db.js'
import { appendDirtyQueuePaths } from '../src/dirty_queue.js'
import { runWorkerLoop, type WorkerRetirePolicy } from '../src/worker.js'
import { workerErrorLogPath, workerPidPath } from '../src/worker_lifecycle.js'

// Provenance: HAND-DERIVED. The retirement is forced by a lifetime of 1 ms on an injected counting clock; the claim failure is a pid-file writer that always reports EEXIST while no pid file names this process. Both rows run the default indexing callback (undefined third argument), the production path, never an injected one.
const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    closeDb(path.join(dir, 'global.db'))
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

function scratch(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-retire-log-'))
  dirs.push(dir)
  fs.writeFileSync(workerPidPath(dir), `${process.pid}\n`)
  return dir
}

function policy(overrides: Partial<WorkerRetirePolicy> = {}): WorkerRetirePolicy {
  let clock = 0
  return {
    pidFileGraceMs: 60_000,
    idleExitMs: 3_600_000,
    rssRetireBytes: 0,
    memoryRssBytes: () => 0,
    maxLifetimeMs: 1,
    maxRssBytes: Number.MAX_SAFE_INTEGER,
    clockMs: () => (clock += 1_000),
    rssBytes: () => 0,
    ...overrides,
  }
}

function endingLine(dir: string): string {
  const lines = fs.readFileSync(workerErrorLogPath(dir), 'utf8').split('\n').filter((line) => line.includes('worker ending:'))
  expect(lines, 'the loop logs exactly one ending line').toHaveLength(1)
  return lines[0] ?? ''
}

describe('the line a worker logs when it retires past its ceiling', () => {
  it('names the ceiling, not a lost pid file, when nothing was queued', async () => {
    const dir = scratch()
    await runWorkerLoop(dir, 10, undefined, policy())
    const line = endingLine(dir)
    expect(line).toContain('past its lifetime or memory ceiling with nothing queued')
    expect(line).not.toContain('not re-claimable')
  })

  it('says the pid file could not be re-claimed when an edit was queued and the claim failed', async () => {
    const dir = scratch()
    const queued = path.join(dir, 'late-edit.ts')
    fs.writeFileSync(queued, 'export const late = 1\n')
    let appended = false
    const io = {
      readText: (file: string): string => fs.readFileSync(file, 'utf8'),
      readDir: (queueDir: string): string[] => {
        if (!appended && !fs.existsSync(workerPidPath(dir))) {
          appended = true
          appendDirtyQueuePaths(dir, [queued])
        }
        return fs.existsSync(queueDir) ? fs.readdirSync(queueDir) : []
      },
    }
    await runWorkerLoop(dir, 10, undefined, policy({
      dirtyQueueIo: io,
      pidFileWriter: () => { throw Object.assign(new Error('EEXIST: file already exists'), { code: 'EEXIST' }) },
    }))
    expect(appended, 'the edit landed after the pid file was removed').toBe(true)
    const line = endingLine(dir)
    expect(line).toContain('pid file lost and not re-claimable')
  })
})

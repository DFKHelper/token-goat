import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type * as ChildProcess from 'node:child_process'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { closeDb } from '../src/db.js'
import { appendDirtyQueuePaths } from '../src/dirty_queue.js'
import { runDetachedWorkerDaemon } from '../src/worker.js'
import { workerPidPath } from '../src/worker_lifecycle.js'

// Provenance: HAND-DERIVED. The stop is delivered through the handler the daemon itself registers on process.on('SIGTERM'); the successor spawn is counted at node:child_process.spawn, the one call startDetachedWorker makes. No fixture is read from the code's own matcher.
const controls = vi.hoisted(() => ({ spawn: vi.fn() }))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>()
  return { ...actual, spawn: (...args: Parameters<typeof actual.spawn>) => controls.spawn(...args) }
})

const dirs: string[] = []
const savedEnv: Record<string, string | undefined> = {}
const ENV_KEYS = ['TG_WORKER_DATA_DIR', 'TG_WORKER_RSS_RETIRE_BYTES', 'TG_WORKER_POLL_MS', 'TOKEN_GOAT_EMBEDDINGS_ENABLED']

beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key]
  controls.spawn.mockReset()
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  for (const dir of dirs.splice(0)) {
    closeDb(path.join(dir, 'global.db'))
    fs.rmSync(dir, { recursive: true, force: true })
  }
  vi.restoreAllMocks()
})

describe('a daemon that was told to stop', () => {
  it('starts no successor when the memory handoff finishes after the stop arrived', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-worker-stop-'))
    dirs.push(dir)
    fs.mkdirSync(path.join(dir, '.git'))
    const files = Array.from({ length: 40 }, (_, index) => {
      const file = path.join(dir, `item-${index}.ts`)
      fs.writeFileSync(file, `export const item${index} = ${index}\n`)
      return file
    })
    fs.writeFileSync(workerPidPath(dir), `${process.pid}\n`)
    appendDirtyQueuePaths(dir, files)
    process.env['TG_WORKER_DATA_DIR'] = dir
    process.env['TG_WORKER_RSS_RETIRE_BYTES'] = '1'
    process.env['TG_WORKER_POLL_MS'] = '50'
    process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = '0'

    const handlers = new Map<string, () => void>()
    vi.spyOn(process, 'on').mockImplementation(((event: string, handler: () => void) => {
      handlers.set(event, handler)
      return process
    }) as typeof process.on)
    vi.spyOn(process, 'chdir').mockImplementation(() => undefined)
    let exits = 0
    const bothExited = new Promise<void>((resolve) => {
      vi.spyOn(process, 'exit').mockImplementation(((): never => {
        exits += 1
        if (exits >= 2) resolve()
        return undefined as never
      }) as typeof process.exit)
    })

    runDetachedWorkerDaemon()
    const stop = handlers.get('SIGTERM')
    expect(stop, 'the daemon registers a stop handler').toBeTypeOf('function')
    stop?.()
    await bothExited

    expect(controls.spawn, 'a daemon told to stop must not start a successor').not.toHaveBeenCalled()
  })
})

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type * as ChildProcess from 'node:child_process'
import type * as WorkerLifecycle from '../src/worker_lifecycle.js'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { closeDb } from '../src/db.js'
import { appendDirtyQueuePaths } from '../src/dirty_queue.js'
import { runDetachedWorkerDaemon } from '../src/worker.js'
import { workerPidPath } from '../src/worker_lifecycle.js'

// Provenance: HAND-DERIVED. The stop is delivered through the handler the daemon itself registers on process.on('SIGTERM'); the successor spawn is counted at node:child_process.spawn, the one call startDetachedWorker makes. No fixture is read from the code's own matcher.
const controls = vi.hoisted(() => ({ spawn: vi.fn(), onHardCeilingLog: undefined as (() => void) | undefined }))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>()
  return { ...actual, spawn: (...args: Parameters<typeof actual.spawn>) => controls.spawn(...args) }
})

// The wrapper only observes the line the loop writes when the hard ceiling starts its handoff, so a test can send the stop at that moment; the real writer still runs.
vi.mock('../src/worker_lifecycle.js', async (importOriginal) => {
  const actual = await importOriginal<typeof WorkerLifecycle>()
  return {
    ...actual,
    appendWorkerErrorLog: (dir: string, line: string) => {
      if (line.includes('hard RSS ceiling')) controls.onHardCeilingLog?.()
      return actual.appendWorkerErrorLog(dir, line)
    },
  }
})

const dirs: string[] = []
const savedEnv: Record<string, string | undefined> = {}
const ENV_KEYS = ['TG_WORKER_DATA_DIR', 'TG_WORKER_RSS_RETIRE_BYTES', 'TG_WORKER_MAX_RSS_BYTES', 'TG_WORKER_POLL_MS', 'TOKEN_GOAT_EMBEDDINGS_ENABLED']
const savedArgv = [...process.argv]

beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key]
  controls.spawn.mockReset()
  controls.onHardCeilingLog = undefined
})

afterEach(() => {
  process.argv.splice(0, process.argv.length, ...savedArgv)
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

  it('starts no successor when the stop arrives while the hard-limit handoff waits', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-worker-stop-hard-'))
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
    process.env['TG_WORKER_RSS_RETIRE_BYTES'] = '0'
    process.env['TG_WORKER_MAX_RSS_BYTES'] = '1'
    process.env['TG_WORKER_POLL_MS'] = '50'
    process.env['TOKEN_GOAT_EMBEDDINGS_ENABLED'] = '0'
    process.argv.push('--worker-daemon')

    const handlers = new Map<string, () => void>()
    vi.spyOn(process, 'on').mockImplementation(((event: string, handler: () => void) => {
      handlers.set(event, handler)
      return process
    }) as typeof process.on)
    vi.spyOn(process, 'chdir').mockImplementation(() => undefined)
    let hardCeilingReached = false
    // The stop lands in a microtask: after the handoff began and before its wait for in-flight embeds ends.
    controls.onHardCeilingLog = () => {
      hardCeilingReached = true
      queueMicrotask(() => handlers.get('SIGTERM')?.())
    }
    const handoffEnded = new Promise<void>((resolve) => {
      vi.spyOn(process, 'exit').mockImplementation(((code?: number): never => {
        if (code === 1) resolve()
        return undefined as never
      }) as typeof process.exit)
    })

    runDetachedWorkerDaemon()
    expect(handlers.get('SIGTERM'), 'the daemon registers a stop handler').toBeTypeOf('function')
    await handoffEnded

    expect(hardCeilingReached, 'the hard-limit handoff must have started, or this row tests nothing').toBe(true)
    expect(controls.spawn, 'a daemon told to stop during the hard-limit handoff must not start a successor').not.toHaveBeenCalled()
  })
})

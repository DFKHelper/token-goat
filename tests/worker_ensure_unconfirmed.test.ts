// Provenance: FORMAT-DERIVED. Daemon command line per src/resident_process.ts; spawn and query are fakes.
/** ensureWorkerAlive leaves an unconfirmed live daemon alone and starts no second worker beside it. */
import type * as ChildProcessModule from 'node:child_process'
import type * as ResidentProcessModule from '../src/resident_process.js'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const spawnMock = vi.hoisted(() => vi.fn())
const queryMock = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcessModule>()
  return { ...actual, spawn: spawnMock }
})
vi.mock('../src/resident_process.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ResidentProcessModule>()
  return { ...actual, queryProcessCommandLine: queryMock }
})

import { claimWorkerPidFile, daemonEntryScript, drainHeartbeatPathFor, ensureWorkerAlive, readPidFile } from '../src/worker_lifecycle.js'
import { workerCommandLine } from './helpers/worker_identity.js'
import { removeTree } from './helpers/remove_tree.js'

const FAKE_PID = 424242

describe('ensureWorkerAlive with an unconfirmed live daemon', () => {
  let dir = ''
  let savedNoSpawn: string | undefined

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fx3c-ensure-'))
    savedNoSpawn = process.env['TOKEN_GOAT_NO_WORKER_SPAWN']
    delete process.env['TOKEN_GOAT_NO_WORKER_SPAWN']
    spawnMock.mockReset()
    spawnMock.mockImplementation(() => ({ pid: FAKE_PID, on: () => undefined, unref: () => undefined }))
    queryMock.mockReset()
    queryMock.mockImplementation(() => ({ status: 'found', commandLine: workerCommandLine(daemonEntryScript()) }))
  })

  afterEach(() => {
    if (savedNoSpawn === undefined) delete process.env['TOKEN_GOAT_NO_WORKER_SPAWN']
    else process.env['TOKEN_GOAT_NO_WORKER_SPAWN'] = savedNoSpawn
    removeTree(dir)
  })

  it('leaves an id-less live daemon in the pid file alone, with no spawn and no signal', () => {
    expect(claimWorkerPidFile(dir, process.pid)).toBe(true)
    const heartbeat = drainHeartbeatPathFor(dir)
    fs.mkdirSync(path.dirname(heartbeat), { recursive: true })
    fs.writeFileSync(heartbeat, `${process.pid}\n`)
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true)
    try {
      let thrown: unknown = null
      try {
        ensureWorkerAlive(dir)
      } catch (e) {
        thrown = e
      }
      expect(spawnMock).not.toHaveBeenCalled()
      expect(thrown).toBeNull()
      expect(killSpy.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([])
      expect(readPidFile(dir)).toBe(process.pid)
    } finally {
      killSpy.mockRestore()
    }
  })
})

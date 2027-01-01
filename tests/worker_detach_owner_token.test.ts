// Provenance: FORMAT-DERIVED. Owner-token name from src/process_tree.ts; spawn is an in-process fake.
/** A detached worker must not inherit the owner token, or the tree killer ends it when its launcher exits. */
import type * as ChildProcessModule from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const spawnMock = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcessModule>()
  return { ...actual, spawn: spawnMock }
})

import { claimWorkerPidFile, drainHeartbeatPathFor, startDetachedWorker, WorkerAlreadyRunningError } from '../src/worker_lifecycle.js'
import { removeTree } from './helpers/remove_tree.js'

const OWNER_TOKEN = 'TOKEN_GOAT_OWNED_BY'
const FAKE_PID = 424242

describe('startDetachedWorker environment', () => {
  let dir = ''
  let savedToken: string | undefined

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fx3a-detach-'))
    savedToken = process.env[OWNER_TOKEN]
    spawnMock.mockReset()
    spawnMock.mockImplementation(() => ({ pid: FAKE_PID, on: () => undefined, unref: () => undefined }))
  })

  afterEach(() => {
    if (savedToken === undefined) delete process.env[OWNER_TOKEN]
    else process.env[OWNER_TOKEN] = savedToken
    removeTree(dir)
  })

  it('drops the owner token from the environment the detached worker inherits', () => {
    process.env[OWNER_TOKEN] = 'owner-chain-for-test'
    startDetachedWorker({ dataDir: dir })
    const options = spawnMock.mock.calls[0]?.[2] as { env: NodeJS.ProcessEnv }
    expect(options.env[OWNER_TOKEN]).toBeUndefined()
  })

  it('creates the install id in a fresh data directory and passes it on the daemon argv', () => {
    expect(fs.existsSync(path.join(dir, 'install-id'))).toBe(false)
    startDetachedWorker({ dataDir: dir })
    const argv = spawnMock.mock.calls[0]?.[1] as string[]
    const id = fs.readFileSync(path.join(dir, 'install-id'), 'utf8').trim()
    expect(id).toMatch(/^[0-9a-f]{32}$/)
    expect(argv).toContain('--install-id')
    expect(argv[argv.indexOf('--install-id') + 1]).toBe(id)
  })

  it('ends a just-spawned child by its pid when it loses the pid file claim, whatever its command line shows', () => {
    expect(claimWorkerPidFile(dir, process.pid)).toBe(true)
    const heartbeat = drainHeartbeatPathFor(dir)
    fs.mkdirSync(path.dirname(heartbeat), { recursive: true })
    fs.writeFileSync(heartbeat, `${process.pid}\n`)
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true)
    try {
      expect(() => startDetachedWorker({ dataDir: dir })).toThrow(WorkerAlreadyRunningError)
      expect(killSpy.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([[FAKE_PID]])
    } finally {
      killSpy.mockRestore()
    }
  })
})

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as HookClient from '../src/hook_client.js'
import type * as WorkerLifecycle from '../src/worker_lifecycle.js'
import { cmdUninstall } from '../src/cli_install.js'
import { _resetDataDirCacheForTesting, dataDir } from '../src/constants.js'
import { closeAllDbs } from '../src/db.js'
import { getGlobalDb } from '../src/stats.js'
import { installHooks } from '../src/install.js'
import { takeFailedRemovals } from '../src/util.js'

// The worker and the hook server belong to the real machine, so both stops are stubbed; the data folders, the Claude settings file and the database handles are real, in a scratch home.
vi.mock('../src/hook_client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof HookClient>()
  return { ...actual, queryServers: () => Promise.resolve([]) }
})
vi.mock('../src/worker_lifecycle.js', async (importOriginal) => {
  const actual = await importOriginal<typeof WorkerLifecycle>()
  return { ...actual, stopWorkerAndStraysDetailed: () => Promise.resolve({}), isWorkerRunning: () => false, workerIdentityUnsettled: () => false }
})

const ENV_KEYS = ['HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR', 'TOKEN_GOAT_HOME', 'TOKEN_GOAT_DATA_DIR', 'LOCALAPPDATA', 'XDG_DATA_HOME', 'CODEX_HOME', 'COPILOT_HOME'] as const

describe('uninstall --purge after the hooks were removed in the same process', () => {
  const saved: Record<string, string | undefined> = {}
  let home: string
  let cwd: string
  let stderr: string[]
  let stdout: string[]

  beforeEach(() => {
    for (const key of ENV_KEYS) saved[key] = process.env[key]
    home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-purge-handles-')))
    process.env.HOME = home
    process.env.USERPROFILE = home
    process.env.CLAUDE_CONFIG_DIR = path.join(home, '.claude')
    process.env.CODEX_HOME = path.join(home, '.codex')
    process.env.COPILOT_HOME = path.join(home, '.copilot')
    process.env.TOKEN_GOAT_HOME = path.join(home, '.token-goat')
    process.env.TOKEN_GOAT_DATA_DIR = path.join(home, 'data')
    delete process.env.LOCALAPPDATA
    delete process.env.XDG_DATA_HOME
    _resetDataDirCacheForTesting()
    cwd = process.cwd()
    process.chdir(home)
    stderr = []
    stdout = []
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      stderr.push(String(chunk))
      return true
    })
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      stdout.push(String(chunk))
      return true
    })
  })

  afterEach(() => {
    process.chdir(cwd)
    vi.restoreAllMocks()
    closeAllDbs()
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
    _resetDataDirCacheForTesting()
    fs.rmSync(home, { recursive: true, force: true })
    process.exitCode = undefined
    takeFailedRemovals()
  })

  it('exits 0 and leaves no data folder, even though a cached database handle was open', async () => {
    installHooks('user')
    // A real open connection on the shared database, the state the stat the hook removal books leaves behind.
    getGlobalDb().prepare('SELECT 1').get()
    expect(fs.existsSync(path.join(dataDir(), 'global.db'))).toBe(true)
    await expect(cmdUninstall({ claudecode: true, purge: true })).resolves.toBeUndefined()
    expect(stderr.join('')).not.toContain('could not purge')
    expect(process.exitCode).toBeUndefined()
    expect(fs.existsSync(dataDir())).toBe(false)
    expect(fs.existsSync(process.env.TOKEN_GOAT_HOME as string)).toBe(false)
  })
})

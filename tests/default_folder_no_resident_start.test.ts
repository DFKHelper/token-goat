import type * as ChildProcessModule from 'node:child_process'
import type * as FsModule from 'node:fs'
import type * as HookIpcModule from '../src/hook_ipc.js'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Provenance: HAND-DERIVED. A resident (hook server, worker) is counted by calls to the child_process spawn it would make; nothing real starts. FORMAT-DERIVED: the launcher redirect mirrors tests/hook_client_spawn_cwd.test.ts.
const state = vi.hoisted(() => ({ launcher: '' }))

vi.mock('../src/hook_ipc.js', async (importOriginal) => {
  const actual = await importOriginal<typeof HookIpcModule>()
  return { ...actual, launcherPath: (): string => state.launcher }
})

// Counts every package.json read through the fs module the source uses; the real read still happens.
const packageJsonReads = vi.hoisted(() => ({ count: 0 }))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof FsModule>()
  const readFileSync = ((...args: Parameters<typeof actual.readFileSync>) => {
    if (String(args[0]).endsWith('package.json')) packageJsonReads.count += 1
    return actual.readFileSync(...args)
  }) as typeof actual.readFileSync
  return { ...actual, default: { ...actual, readFileSync }, readFileSync }
})

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcessModule>()
  const { EventEmitter } = await import('node:events')
  class FakeChild extends EventEmitter {
    pid = 2147483000
    unref(): void {}
  }
  return { ...actual, spawn: vi.fn(() => new FakeChild()) }
})

import { spawn } from 'node:child_process'
import { _resetDataDirCacheForTesting, buildMustAvoidDefaultFolder, dataDir } from '../src/constants.js'
import { callServer } from '../src/hook_client.js'
import { ensureWorkerAlive } from '../src/worker_lifecycle.js'
import { removeTree } from './helpers/remove_tree.js'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const RUNS_FROM_LINKED_WORKTREE = fs.statSync(path.join(REPO_ROOT, '.git')).isFile()

const ENV_KEYS = ['HOME', 'USERPROFILE', 'LOCALAPPDATA', 'XDG_DATA_HOME', 'TOKEN_GOAT_DATA_DIR', 'TOKEN_GOAT_HOOK_SERVER', 'TOKEN_GOAT_NO_WORKER_SPAWN', 'TG_SESSION_START_DEFER_WORKER'] as const
const saved: Record<string, string | undefined> = {}
const scratch: string[] = []

function scratchDir(): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-resident-start-')))
  scratch.push(dir)
  return dir
}

/** Point the home folder and the platform data folder at one scratch home, so the data folder is the default one for it. */
function useDefaultDataFolder(): string {
  const home = scratchDir()
  process.env['HOME'] = home
  process.env['USERPROFILE'] = home
  process.env['LOCALAPPDATA'] = path.join(home, 'AppData', 'Local')
  process.env['XDG_DATA_HOME'] = path.join(home, '.local', 'share')
  delete process.env['TOKEN_GOAT_DATA_DIR']
  _resetDataDirCacheForTesting()
  fs.mkdirSync(dataDir(), { recursive: true })
  return dataDir()
}

/** A data folder named only by TOKEN_GOAT_DATA_DIR, outside both default folders. */
function useExplicitDataFolder(): string {
  useDefaultDataFolder()
  process.env['TOKEN_GOAT_DATA_DIR'] = path.join(scratchDir(), 'own-data')
  _resetDataDirCacheForTesting()
  fs.mkdirSync(dataDir(), { recursive: true })
  return dataDir()
}

beforeEach(() => {
  for (const key of ENV_KEYS) saved[key] = process.env[key]
  process.env['TOKEN_GOAT_HOOK_SERVER'] = '1'
  process.env['TOKEN_GOAT_NO_WORKER_SPAWN'] = '0'
  delete process.env['TG_SESSION_START_DEFER_WORKER']
  state.launcher = path.join(scratchDir(), 'token-goat.mjs')
  fs.writeFileSync(state.launcher, '')
  vi.mocked(spawn).mockClear()
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
  _resetDataDirCacheForTesting()
  for (const dir of scratch.splice(0)) removeTree(dir)
})

describe.skipIf(!RUNS_FROM_LINKED_WORKTREE)('a linked-worktree build and the default data folder', () => {
  it('starts no hook server from a hook call and answers in the calling process', async () => {
    useDefaultDataFolder()
    expect(await callServer({ kind: 'status' })).toBeUndefined()
    expect(spawn).toHaveBeenCalledTimes(0)
  })

  it('still starts the hook server when the data folder is its own TOKEN_GOAT_DATA_DIR', async () => {
    useExplicitDataFolder()
    expect(await callServer({ kind: 'status' })).toBeUndefined()
    expect(spawn).toHaveBeenCalledTimes(1)
  })

  it('starts no worker after an edit', () => {
    ensureWorkerAlive(useDefaultDataFolder())
    expect(spawn).toHaveBeenCalledTimes(0)
  })

  it('still starts the worker for its own TOKEN_GOAT_DATA_DIR', () => {
    ensureWorkerAlive(useExplicitDataFolder())
    expect(spawn).toHaveBeenCalledTimes(1)
  })
})

describe('buildMustAvoidDefaultFolder', () => {
  function root(kind: 'worktree' | 'clone' | 'plain' | 'installed'): string {
    const base = scratchDir()
    const dir = kind === 'installed' ? path.join(base, 'node_modules', 'token-goat') : path.join(base, 'pkg')
    fs.mkdirSync(dir, { recursive: true })
    if (kind === 'worktree') fs.writeFileSync(path.join(dir, '.git'), 'gitdir: elsewhere\n')
    if (kind === 'clone') fs.mkdirSync(path.join(dir, '.git'))
    return dir
  }

  it.each([
    ['a linked worktree', 'worktree', true],
    ['a plain folder', 'plain', true],
    ['a clone with a .git folder', 'clone', false],
    ['a package under node_modules', 'installed', false],
  ] as const)('on the default folder, %s is judged as %s', (_label, kind, avoid) => {
    expect(buildMustAvoidDefaultFolder(useDefaultDataFolder(), root(kind))).toBe(avoid)
  })

  it('reads no package.json on a later call in the same process', () => {
    const dir = useDefaultDataFolder()
    const first = buildMustAvoidDefaultFolder(dir)
    const before = packageJsonReads.count
    expect(buildMustAvoidDefaultFolder(dir)).toBe(first)
    ensureWorkerAlive(dir)
    expect(packageJsonReads.count - before).toBe(0)
  })

  it('judges a build with no package root as one that must avoid the default folder', () => {
    expect(buildMustAvoidDefaultFolder(useDefaultDataFolder(), null)).toBe(true)
  })

  it.each(['worktree', 'plain'] as const)('leaves a folder named only by TOKEN_GOAT_DATA_DIR free for %s', (kind) => {
    expect(buildMustAvoidDefaultFolder(useExplicitDataFolder(), root(kind))).toBe(false)
  })
})

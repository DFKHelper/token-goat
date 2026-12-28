import { spawnSync } from 'node:child_process'
import type * as FsModule from 'node:fs'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Every path this file's modules hand to these four calls, in order; the fs behaviour itself is untouched.
const seen = vi.hoisted(() => ({ paths: [] as string[] }))
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof FsModule>()
  const watch = <F extends (...a: never[]) => unknown>(fn: F): F => ((...args: never[]) => (seen.paths.push(String(args[0])), fn(...args))) as F
  return { ...actual, default: actual, statSync: watch(actual.statSync), existsSync: watch(actual.existsSync), readFileSync: watch(actual.readFileSync), realpathSync: Object.assign(watch(actual.realpathSync), actual.realpathSync) }
})

import { _resetDataDirCacheForTesting, dataDir, dataDirForHome, runningPackageRoot } from '../src/constants.js'
import { closeAllDbs, getDb, SCHEMA_VERSION } from '../src/db.js'
import Database from '../src/sqlite_driver.js'

/** The checkout the bundle under test runs from: a linked worktree holds a `.git` file, a main checkout a `.git` directory. */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const RUNS_FROM_LINKED_WORKTREE = fs.statSync(path.join(REPO_ROOT, '.git')).isFile()

const ENV_KEYS = ['HOME', 'USERPROFILE', 'LOCALAPPDATA', 'XDG_DATA_HOME', 'TOKEN_GOAT_DATA_DIR'] as const
const saved: Record<string, string | undefined> = {}
const scratch: string[] = []

function scratchDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-linked-raise-'))
  scratch.push(dir)
  return dir
}

/** Point the home folder and the platform data folder at one scratch home, so the data folder is the default one for it. */
function useDefaultDataFolderUnder(home: string): void {
  process.env['HOME'] = home
  process.env['USERPROFILE'] = home
  process.env['LOCALAPPDATA'] = path.join(home, 'AppData', 'Local')
  process.env['XDG_DATA_HOME'] = path.join(home, '.local', 'share')
  delete process.env['TOKEN_GOAT_DATA_DIR']
  _resetDataDirCacheForTesting()
}

/** An index written by an older build: one table and a stored schema version. */
function writeOldIndex(file: string, version: number): void {
  const conn = new Database(file)
  conn.exec('CREATE TABLE legacy_marker (x INTEGER)')
  conn.pragma(`user_version = ${version}`)
  conn.close()
}

function storedVersion(file: string): number {
  const conn = new Database(file, { readonly: true })
  try {
    return Number(conn.pragma('user_version', { simple: true }))
  } finally {
    conn.close()
  }
}

beforeEach(() => {
  for (const key of ENV_KEYS) saved[key] = process.env[key]
})

afterEach(() => {
  closeAllDbs()
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
  _resetDataDirCacheForTesting()
  for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('a build from a linked worktree and the default index', () => {
  it('leaves an index in the default data folder at its version when this build runs from a linked worktree', () => {
    useDefaultDataFolderUnder(scratchDir())
    fs.mkdirSync(dataDir(), { recursive: true })
    const file = path.join(dataDir(), 'default-index.db')
    writeOldIndex(file, SCHEMA_VERSION - 1)

    if (RUNS_FROM_LINKED_WORKTREE) {
      let message = ''
      try {
        getDb(file)
      } catch (e) {
        message = e instanceof Error ? e.message : String(e)
      }
      expect(message).toContain('linked worktree')
      expect(message).not.toContain('\n')
      expect(storedVersion(file)).toBe(SCHEMA_VERSION - 1)
    } else {
      getDb(file)
      expect(storedVersion(file)).toBe(SCHEMA_VERSION)
    }
  })

  it('still raises an index that lives outside the default data folder', () => {
    useDefaultDataFolderUnder(scratchDir())
    const elsewhere = scratchDir()
    const file = path.join(elsewhere, 'named-index.db')
    writeOldIndex(file, SCHEMA_VERSION - 1)

    getDb(file)
    expect(storedVersion(file)).toBe(SCHEMA_VERSION)
  })

  it('still creates a fresh index in the default data folder', () => {
    useDefaultDataFolderUnder(scratchDir())
    fs.mkdirSync(dataDir(), { recursive: true })
    const file = path.join(dataDir(), 'fresh-index.db')

    getDb(file, { create: true })
    expect(storedVersion(file)).toBe(SCHEMA_VERSION)
  })

  it('leaves the default index alone when the default folder is reached through LOCALAPPDATA and not through the home folder', () => {
    const home = scratchDir()
    const platformBase = scratchDir()
    process.env['HOME'] = home
    process.env['USERPROFILE'] = home
    process.env['LOCALAPPDATA'] = platformBase
    process.env['XDG_DATA_HOME'] = platformBase
    delete process.env['TOKEN_GOAT_DATA_DIR']
    _resetDataDirCacheForTesting()
    expect(path.relative(home, dataDir()).startsWith('..')).toBe(true)
    fs.mkdirSync(dataDir(), { recursive: true })
    const file = path.join(dataDir(), 'platform-default-index.db')
    writeOldIndex(file, SCHEMA_VERSION - 1)

    if (RUNS_FROM_LINKED_WORKTREE) {
      expect(() => getDb(file)).toThrow(/linked worktree/)
      expect(storedVersion(file)).toBe(SCHEMA_VERSION - 1)
    } else {
      getDb(file)
      expect(storedVersion(file)).toBe(SCHEMA_VERSION)
    }
  })

  it('names the build folder in the refusal', () => {
    useDefaultDataFolderUnder(scratchDir())
    fs.mkdirSync(dataDir(), { recursive: true })
    const file = path.join(dataDir(), 'named-folder-index.db')
    writeOldIndex(file, SCHEMA_VERSION - 1)
    if (RUNS_FROM_LINKED_WORKTREE) {
      expect(() => getDb(file)).toThrow(path.basename(REPO_ROOT))
    } else {
      getDb(file)
      expect(storedVersion(file)).toBe(SCHEMA_VERSION)
    }
  })

  it('does no package or .git file access when the index is already current', () => {
    useDefaultDataFolderUnder(scratchDir())
    fs.mkdirSync(dataDir(), { recursive: true })
    const file = path.join(dataDir(), 'current-index.db')
    getDb(file, { create: true })
    closeAllDbs()
    const packageFiles = (): string[] => seen.paths.filter((p) => /[\\/](\.git|package\.json)$/.test(p))
    seen.paths.length = 0
    getDb(file)
    const afterOpen = packageFiles()
    // Positive control: the recorder does see the package lookup this refusal would make.
    runningPackageRoot()
    expect(afterOpen).toEqual([])
    expect(packageFiles().length).toBeGreaterThan(0)
  })
})

/** Run a copy of the built bundle from a chosen place, against a scratch index; nothing here reaches the real data folder. */
type Layout = 'plain' | 'worktree' | 'clone' | 'installed'
type Folder = 'home' | 'platform' | 'explicit'

function placeBundle(layout: Layout): string {
  const base = scratchDir()
  const root = layout === 'plain' ? base : layout === 'installed' ? path.join(base, 'node_modules', 'token-goat') : path.join(base, 'pkg')
  fs.mkdirSync(root, { recursive: true })
  const dist = layout === 'plain' ? root : path.join(root, 'dist')
  fs.cpSync(path.join(REPO_ROOT, 'dist'), dist, { recursive: true })
  if (layout !== 'plain') fs.copyFileSync(path.join(REPO_ROOT, 'package.json'), path.join(root, 'package.json'))
  if (layout === 'worktree') fs.writeFileSync(path.join(root, '.git'), 'gitdir: ../elsewhere\n')
  if (layout === 'clone') fs.mkdirSync(path.join(root, '.git'))
  return path.join(dist, 'token-goat.mjs')
}

interface BundleRun {
  status: number | null
  stdout: string
  stderr: string
  file: string
}

/** The index file a bundle run with this folder kind reads, and the environment that makes it the default (or the named) one. */
function bundleEnv(kind: Folder): { env: NodeJS.ProcessEnv; dir: string } {
  const home = scratchDir()
  const env: NodeJS.ProcessEnv = { ...process.env, TOKEN_GOAT_HOME: path.join(scratchDir(), 'tg'), HOME: home, USERPROFILE: home, TOKEN_GOAT_NO_WORKER_SPAWN: '1', TOKEN_GOAT_HOOK_SERVER: '0', TOKEN_GOAT_NATIVE_HOOKS: '0' }
  for (const key of ['VITEST', 'VITEST_WORKER_ID', 'VITEST_POOL_ID', 'TOKEN_GOAT_DATA_DIR', 'LOCALAPPDATA', 'XDG_DATA_HOME']) delete env[key]
  if (kind === 'home') return { env, dir: dataDirForHome(home) }
  if (kind === 'explicit') {
    const dir = scratchDir()
    env['TOKEN_GOAT_DATA_DIR'] = dir
    return { env, dir }
  }
  const base = scratchDir()
  env['LOCALAPPDATA'] = base
  env['XDG_DATA_HOME'] = base
  return { env, dir: process.platform === 'win32' ? path.join(base, 'dfk-helper', 'token-goat') : path.join(base, 'token-goat') }
}

function runBundle(layout: Layout, kind: Folder, index: 'old' | 'empty', args: string[], extra: { input?: string; env?: NodeJS.ProcessEnv } = {}): BundleRun {
  const bundle = placeBundle(layout)
  const { env, dir } = bundleEnv(kind)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'global.db')
  if (index === 'old') writeOldIndex(file, SCHEMA_VERSION - 1)
  else fs.writeFileSync(file, '')
  const res = spawnSync(process.execPath, [bundle, ...args], { cwd: scratchDir(), env: { ...env, ...extra.env }, encoding: 'utf8', timeout: 60_000, ...(extra.input === undefined ? {} : { input: extra.input }) })
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '', file }
}

describe('a copied bundle and the default index', () => {
  it.each([
    ['a plain folder with no package.json', 'plain', 'home'],
    ['a plain folder, default folder through LOCALAPPDATA', 'plain', 'platform'],
    ['a linked worktree, default folder through LOCALAPPDATA', 'worktree', 'platform'],
    ['a linked worktree, default folder through the home folder', 'worktree', 'home'],
  ] as const)('leaves an older default index at its version: %s', (_name, layout, kind) => {
    const run = runBundle(layout, kind, 'old', ['stats'])
    expect(storedVersion(run.file)).toBe(SCHEMA_VERSION - 1)
  })

  it.each([
    ['a clone with a .git folder', 'clone', 'home'],
    ['an installed package under node_modules', 'installed', 'home'],
    ['a plain folder with its own data folder named by TOKEN_GOAT_DATA_DIR', 'plain', 'explicit'],
    ['a linked worktree with its own data folder named by TOKEN_GOAT_DATA_DIR', 'worktree', 'explicit'],
  ] as const)('still raises an older index: %s', (_name, layout, kind) => {
    const run = runBundle(layout, kind, 'old', ['stats'])
    expect(storedVersion(run.file)).toBe(SCHEMA_VERSION)
  })

  it('still creates the tables of an empty default index from a plain folder', () => {
    const run = runBundle('plain', 'home', 'empty', ['stats'])
    expect(storedVersion(run.file)).toBe(SCHEMA_VERSION)
  })

  // FORMAT-DERIVED: the Claude Code payload keys from https://code.claude.com/docs/en/hooks; the Copilot CLI ones from tests/bridges/shims.test.ts (COPILOT_PAYLOAD). A hook that meets the refusal must still answer.
  it.each([
    ['claudecode', 'claudecode', { session_id: 'refusal-cc', hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: 'notes.md' } }],
    ['copilot_cli', 'copilot_cli', { sessionId: 'refusal-cp', workingDirectory: '.', toolName: 'view', toolArgs: { path: 'notes.md' } }],
  ] as const)('a %s hook that meets the refusal answers {} with exit 0', (_name, harness, payload) => {
    const run = runBundle('plain', 'home', 'old', ['hook', 'pre_tool_use'], { input: JSON.stringify(payload), env: { TOKEN_GOAT_HARNESS_OVERRIDE: harness } })
    expect(run.status).toBe(0)
    expect(JSON.parse(run.stdout)).toEqual({})
    expect(storedVersion(run.file)).toBe(SCHEMA_VERSION - 1)
  })
})

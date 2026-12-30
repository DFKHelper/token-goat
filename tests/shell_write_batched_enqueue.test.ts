/** The post-shell hook queues the files a restore, a status sweep or a head-moving git command names in one append, and past the cap asks for the reconcile that covers the rest. PROVENANCE: the Claude Code Bash envelope is FORMAT-DERIVED from https://code.claude.com/docs/en/hooks.md (tool_input.command, tool_response.exit_code, cwd); the Copilot envelope shape is copied from tests/shell_write_requests.test.ts shellCall (FORMAT-DERIVED from tests/fixtures/copilot_cli_1_0_88/C6-006-postToolUse-powershell.json); the repositories are built by the real git, so the file lists are CAPTURE of its own output. */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { HookEvent } from '../src/hook_registry.js'
import { makeHookEvent } from './helpers/hook-event.js'
import { gitRepoWithCommit } from './helpers/git-repo.js'
import { tempConfigPath } from './helpers/temp-config.js'

vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, configPath: () => _testConfigPath, dataDir: () => _testDataDir }
})

// Every append to the dirty queue goes through this function, so its call count is the number of appends.
vi.mock('../src/dirty_queue.js', async (importOriginal) => {
  const original = await importOriginal<{ appendDirtyQueuePaths: typeof appendDirtyQueuePaths }>()
  return { ...original, appendDirtyQueuePaths: vi.fn(original.appendDirtyQueuePaths) }
})

const _testConfigPath = tempConfigPath('tg-shell-write-batched-config.toml')
const _testDataDir = mkdtempSync(join(tmpdir(), 'tg-shell-write-batched-'))

import { postBashHandler } from '../src/hooks_bash_post.js'
import { appendDirtyQueuePaths, parseReconcileRequests, reconcileRequestPathFor } from '../src/dirty_queue.js'
import { clearDirtyQueue, getDirtyPaths } from '../src/hooks_index.js'
import { normalizePath, resolveIndexPath } from '../src/paths.js'
import { clearModuleCaches } from '../src/reset.js'
import { foldPath } from '../src/util.js'

const appends = vi.mocked(appendDirtyQueuePaths)

function reconcileRequests(): string[] {
  try {
    return parseReconcileRequests(readFileSync(reconcileRequestPathFor(_testDataDir), 'utf8')).map((d) => foldPath(normalizePath(d)))
  } catch {
    return []
  }
}

function shellCall(command: string, cwd: string, shape: 'claude' | 'copilot'): HookEvent {
  const toolInput = shape === 'copilot' ? { command, description: 'run', initial_wait: 30, mode: 'sync', shellId: 'synthetic-shell' } : { command }
  const toolResponse = shape === 'copilot' ? { resultType: 'success', textResultForLlm: 'done\n<shellId: 0 completed with exit code 0>' } : { stdout: 'done', stderr: '', exit_code: 0 }
  return makeHookEvent({ eventName: 'post_tool_use', toolName: 'Bash', toolInput, sessionId: 'shell-write-batched-session', raw: { tool_name: 'Bash', tool_input: toolInput, tool_response: toolResponse, cwd } })
}

const GIT = ['-c', 'core.hooksPath=/dev/null', '-c', 'maintenance.auto=false', '-c', 'user.email=t@t.t', '-c', 'user.name=t']
function git(dir: string, ...args: string[]): void {
  execFileSync('git', [...GIT, ...args], { cwd: dir, stdio: 'ignore' })
}

/** Writes `count` tracked files named f<n>.txt below `dir` and commits them. */
function trackFiles(dir: string, count: number): string[] {
  mkdirSync(join(dir, 'many'), { recursive: true })
  const names: string[] = []
  for (let n = 0; n < count; n++) {
    const rel = `many/f${n}.txt`
    writeFileSync(join(dir, rel), `${n}\n`)
    names.push(rel)
  }
  git(dir, 'add', '.')
  git(dir, 'commit', '-qm', 'many')
  return names
}

const dirs: string[] = []
function repo(): string {
  const dir = gitRepoWithCommit()
  dirs.push(dir)
  return dir
}

beforeEach(() => {
  clearModuleCaches()
  clearDirtyQueue()
  rmSync(reconcileRequestPathFor(_testDataDir), { force: true })
  appends.mockClear()
})

afterEach(() => {
  clearModuleCaches()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

const hosts: Array<'claude' | 'copilot'> = ['claude', 'copilot']

describe('a restore of a whole folder queues its files in one append', () => {
  it.each(hosts)('%s: git restore . over a few tracked files', async (host) => {
    const dir = repo()
    const names = trackFiles(dir, 5)
    await postBashHandler(shellCall('git restore .', dir, host))
    const queued = getDirtyPaths().map(foldPath)
    for (const rel of names) expect(queued).toContain(foldPath(resolveIndexPath(rel, dir)))
    expect(appends.mock.calls.length, 'appends to the dirty queue').toBe(1)
  })

  it.each(hosts)('%s: past the cap one append holds the cap and the reconcile is asked', async (host) => {
    const dir = repo()
    trackFiles(dir, 2005)
    await postBashHandler(shellCall('git restore .', dir, host))
    expect(appends.mock.calls.length, 'appends to the dirty queue').toBe(1)
    expect(appends.mock.calls[0]![1].length, 'paths in that append').toBeLessThanOrEqual(2000)
    expect(reconcileRequests()).toContain(foldPath(normalizePath(dir)))
  })
})

describe('a status sweep queues the changed files in one append', () => {
  it.each(hosts)('%s: prettier --write over three changed files', async (host) => {
    const dir = repo()
    const names = trackFiles(dir, 3)
    for (const rel of names) writeFileSync(join(dir, rel), 'changed\n')
    await postBashHandler(shellCall('prettier --write .', dir, host))
    const queued = getDirtyPaths().map(foldPath)
    for (const rel of names) expect(queued).toContain(foldPath(resolveIndexPath(rel, dir)))
    expect(appends.mock.calls.length, 'appends to the dirty queue').toBe(1)
  })
})

describe('a head-moving git command queues the files it changed in one append', () => {
  it.each(hosts)('%s: git checkout to the earlier commit', async (host) => {
    const dir = repo()
    const names = trackFiles(dir, 3)
    git(dir, 'checkout', '-q', 'HEAD~1')
    await postBashHandler(shellCall('git checkout -q HEAD~1', dir, host))
    const queued = getDirtyPaths().map(foldPath)
    for (const rel of names) expect(queued).toContain(foldPath(resolveIndexPath(rel, dir)))
    expect(appends.mock.calls.length, 'appends to the dirty queue').toBe(1)
  })
})

/** A folder moved or renamed by the shell asks the worker to reconcile its project, and a plain file rename does not. PROVENANCE: the Claude Code Bash envelope is FORMAT-DERIVED from https://code.claude.com/docs/en/hooks.md (tool_input.command, tool_response.exit_code, cwd); the Copilot envelope shape is copied from tests/shell_write_requests.test.ts shellCall (FORMAT-DERIVED from tests/fixtures/copilot_cli_1_0_88/C6-006-postToolUse-powershell.json); the mv, cp, Move-Item and Rename-Item command lines are HAND-DERIVED from the GNU coreutils and PowerShell argument grammars. */
import * as fs from 'node:fs'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { HookEvent } from '../src/hook_registry.js'
import { makeHookEvent } from './helpers/hook-event.js'
import { gitRepoWithCommit } from './helpers/git-repo.js'
import { tempConfigPath } from './helpers/temp-config.js'

vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<Record<string, typeof fs.statSync>>()
  return { ...original, statSync: vi.fn(original.statSync), lstatSync: vi.fn(original.lstatSync) }
})

vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, configPath: () => _testConfigPath, dataDir: () => _testDataDir }
})

const _testConfigPath = tempConfigPath('tg-shell-write-folder-move-config.toml')
const _testDataDir = mkdtempSync(join(tmpdir(), 'tg-shell-write-folder-move-'))

import { postBashHandler } from '../src/hooks_bash_post.js'
import { parseReconcileRequests, reconcileRequestPathFor } from '../src/dirty_queue.js'
import { clearDirtyQueue } from '../src/hooks_index.js'
import { normalizePath } from '../src/paths.js'
import { clearModuleCaches } from '../src/reset.js'
import { foldPath } from '../src/util.js'
import { extractPowerShellWriteTargets } from '../src/shell_writes.js'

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
  return makeHookEvent({ eventName: 'post_tool_use', toolName: 'Bash', toolInput, sessionId: 'shell-write-folder-session', raw: { tool_name: 'Bash', tool_input: toolInput, tool_response: toolResponse, cwd } })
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
})

afterEach(() => {
  vi.restoreAllMocks()
  clearModuleCaches()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

const hosts: Array<'claude' | 'copilot'> = ['claude', 'copilot']

describe('a folder moved or renamed by the shell asks for a reconcile', () => {
  // The folders are on disk as they are after the command ran: the old name is gone, the new one holds the moved files.
  it.each(hosts.flatMap((host) => [
    [host, 'mv src/Acme.Core src/Acme.Domain'],
    [host, 'Move-Item src/Acme.Core src/Acme.Domain'],
    [host, 'Rename-Item src/Acme.Core Acme.Domain'],
    [host, 'Rename-Item -Path src/Acme.Core -NewName Acme.Domain'],
    [host, 'mv -t src/Acme.Domain src/Acme.Core'],
  ] as const))('%s: %s', async (host, command) => {
    const dir = repo()
    mkdirSync(join(dir, 'src', 'Acme.Domain', 'Acme.Core'), { recursive: true })
    writeFileSync(join(dir, 'src', 'Acme.Domain', 'x.ts'), 'x')
    await postBashHandler(shellCall(command, dir, host))
    expect(reconcileRequests(), `reconcile requests after ${command}`).toContain(foldPath(normalizePath(dir)))
  })

  it.each(hosts)('%s: a quoted folder name holding a space', async (host) => {
    const dir = repo()
    mkdirSync(join(dir, 'src', 'My Dir.Domain'), { recursive: true })
    await postBashHandler(shellCall('mv "src/My Dir.Core" "src/My Dir.Domain"', dir, host))
    expect(reconcileRequests()).toContain(foldPath(normalizePath(dir)))
  })

  it.each(hosts)('%s: a plain file rename still asks for none', async (host) => {
    const dir = repo()
    writeFileSync(join(dir, 'b.ts'), 'x')
    await postBashHandler(shellCall('mv a.ts b.ts', dir, host))
    expect(reconcileRequests()).toEqual([])
  })

  it.each(hosts)('%s: a file moved into a folder that held it asks for none', async (host) => {
    const dir = repo()
    mkdirSync(join(dir, 'dest'), { recursive: true })
    writeFileSync(join(dir, 'dest', 'a.ts'), 'x')
    await postBashHandler(shellCall('mv a.ts dest', dir, host))
    expect(reconcileRequests()).toEqual([])
  })

  it('a command that names no move or copy makes no stat of the project', async () => {
    const dir = repo()
    const stat = vi.mocked(fs.statSync)
    const lstat = vi.mocked(fs.lstatSync)
    stat.mockClear()
    lstat.mockClear()
    await postBashHandler(shellCall('Set-Content -Path a.ts -Value x', dir, 'claude'))
    // The written file itself is stat-ed twice, to tell a rewrite from a new file (isRewrittenFile) and to record the edit (recordShellEdit), so only a stat of anything else in the project counts. Paths are compared in one spelling: the hook passes forward slashes and a lower-case drive on Windows, which a raw prefix test on the temp folder never matched.
    const sameSpelling = (p: string) => foldPath(normalizePath(p))
    const written = sameSpelling(join(dir, 'a.ts'))
    const touched = [...stat.mock.calls, ...lstat.mock.calls]
      .map((c) => String(c[0]))
      .filter((p) => sameSpelling(p).startsWith(sameSpelling(dir)) && !p.includes('.git') && sameSpelling(p) !== written)
    expect(touched).toEqual([])
    // Control: the same probe sees the stat a move makes, so an empty list above is not a blind spot.
    await postBashHandler(shellCall('Move-Item src/Acme.Core src/Acme.Domain', dir, 'claude'))
    const afterMove = [...stat.mock.calls, ...lstat.mock.calls].map((c) => String(c[0])).filter((p) => p.includes('Acme.Domain'))
    expect(afterMove.length).toBeGreaterThan(0)
  })
})

describe('mv and cp with -t name the right files', () => {
  it('mv -t dest a b names both sources removed and both destinations written', () => {
    const got = extractPowerShellWriteTargets('mv -t dest a.ts b.ts')
    expect(got.removed.sort()).toEqual(['a.ts', 'b.ts'])
    expect(got.written.map((p) => p.replace(/\\/g, '/')).sort()).toEqual(['dest/a.ts', 'dest/b.ts'])
  })

  it('cp --target-directory=dest a names dest/a and never a as a destination', () => {
    const got = extractPowerShellWriteTargets('cp --target-directory=dest a.ts')
    expect(got.removed).toEqual([])
    expect(got.written.map((p) => p.replace(/\\/g, '/'))).toEqual(['dest/a.ts'])
  })

  it('an option that takes a separate value leaves the call unnamed', () => {
    expect(extractPowerShellWriteTargets('mv -S .bak a.ts b.ts')).toEqual({ written: [], removed: [] })
  })
})

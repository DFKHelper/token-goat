/** A redirect to a name with an escaped space names that file in a POSIX shell, is unnamed (so a sweep is asked for) when no shell is known, and keeps its backslashes in PowerShell. PROVENANCE: the Copilot CLI envelope (tool_input keys, `_tg_harness`) is FORMAT-DERIVED from tests/shell_write_requests.test.ts, which takes it from tests/fixtures/copilot_cli_1_0_88/C6-006-postToolUse-powershell.json (CAPTURE); the Claude Code Bash and PowerShell payloads are FORMAT-DERIVED from tests/shell_write_powershell_tool.test.ts; every command is HAND-DERIVED and synthetic, and the POSIX meaning of `\ ` is read off the bash manual (Quoting: an unquoted backslash preserves the literal value of the next character). */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { HookEvent } from '../src/hook_registry.js'
import { makeHookEvent } from './helpers/hook-event.js'
import { gitRepoWithCommit } from './helpers/git-repo.js'
import { tempConfigPath } from './helpers/temp-config.js'

// dataDir() points at a per-file temp dir so the queue and the reconcile-request file the hook writes never touch a real one.
vi.mock('../src/constants.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, configPath: () => _testConfigPath, dataDir: () => _testDataDir }
})

const _testConfigPath = tempConfigPath('tg-shell-escspace-config-test.toml')
const _testDataDir = mkdtempSync(join(tmpdir(), 'tg-shell-escspace-data-'))

import { postBashHandler } from '../src/hooks_bash_post.js'
import { parseReconcileRequests, reconcileRequestPathFor } from '../src/dirty_queue.js'
import { clearDirtyQueue, getDirtyPaths } from '../src/hooks_index.js'
import { normalizePath, resolveIndexPath } from '../src/paths.js'
import { clearModuleCaches } from '../src/reset.js'
import { scanShellSyntax } from '../src/shell_writes.js'
import { foldPath } from '../src/util.js'

function reconcileRequests(): string[] {
  try {
    return parseReconcileRequests(readFileSync(reconcileRequestPathFor(_testDataDir), 'utf8')).map((d) => foldPath(normalizePath(d)))
  } catch {
    return []
  }
}

type Shape = 'claude-bash' | 'claude-powershell' | 'copilot'

/** A successful shell post hook for `command` in the payload shape of one host. */
function shellCall(command: string, cwd: string, shape: Shape): HookEvent {
  const toolInput = shape === 'copilot' ? { command, description: 'run', initial_wait: 30, mode: 'sync', shellId: 'synthetic-shell' } : { command }
  const toolName = shape === 'claude-powershell' ? 'PowerShell' : 'Bash'
  const toolResponse = shape === 'copilot' ? { resultType: 'success', textResultForLlm: 'done\n<shellId: 0 completed with exit code 0>' } : { stdout: 'done', stderr: '', exit_code: 0 }
  const raw: Record<string, unknown> = { tool_name: toolName, tool_input: toolInput, tool_response: toolResponse, cwd }
  if (shape === 'copilot') raw['_tg_harness'] = 'copilot_cli'
  return makeHookEvent({ eventName: 'post_tool_use', toolName, toolInput, sessionId: 'shell-escspace-session', raw })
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
  clearModuleCaches()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const HEREDOC = String.raw`cat <<'EOF' > my\ file.ts
export const x = 1
EOF`

describe('the redirect target scan reads an escaped space by the shell that runs the command', () => {
  it('reads the escaped space into the name in a POSIX shell', () => {
    expect(scanShellSyntax(String.raw`echo x > my\ file.ts`, 'posix').redirects).toEqual(['my file.ts'])
  })

  it('keeps the backslashes of a PowerShell path', () => {
    expect(scanShellSyntax(String.raw`Write-Output x > C:\dir\file.ts`, 'powershell').redirects).toEqual([String.raw`C:\dir\file.ts`])
  })

  it('leaves the target unnamed when the shell is not known', () => {
    expect(scanShellSyntax(String.raw`echo x > my\ file.ts`).redirects).toEqual([''])
  })

  it('reads a backslash that is not before a space as before in every case', () => {
    for (const shell of ['posix', 'powershell', undefined] as const) expect(scanShellSyntax(String.raw`echo x > sub\file.ts`, shell).redirects, String(shell)).toEqual([String.raw`sub\file.ts`])
  })
})

describe('a here-document redirected to a name with an escaped space', () => {
  it.each(['claude-bash', 'copilot'] as const)('%s: queues that file where the shell is POSIX', async (shape) => {
    const dir = repo()
    writeFileSync(join(dir, 'my file.ts'), 'export const x = 1\n')
    // Copilot CLI runs PowerShell on Windows and a POSIX shell elsewhere (shellOfEvent), so the row stands in for its non-Windows host.
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    if (shape === 'copilot') Object.defineProperty(process, 'platform', { ...platform, value: 'linux' })
    try {
      await postBashHandler(shellCall(HEREDOC, dir, shape))
    } finally {
      Object.defineProperty(process, 'platform', platform)
    }
    expect(getDirtyPaths().map(foldPath), `dirty queue for ${shape}`).toContain(foldPath(resolveIndexPath('my file.ts', dir)))
  })

  it('a one-line redirect to such a name asks for no sweep', async () => {
    const dir = repo()
    writeFileSync(join(dir, 'my file.ts'), 'x\n')
    await postBashHandler(shellCall(String.raw`echo x > my\ file.ts`, dir, 'claude-bash'))
    expect(getDirtyPaths().map(foldPath)).toContain(foldPath(resolveIndexPath('my file.ts', dir)))
    expect(reconcileRequests(), 'a named file asks for no sweep').toEqual([])
  })
})

describe('a PowerShell path keeps its backslashes', () => {
  async function redirectNamesIt(shape: Shape): Promise<void> {
    const dir = repo()
    mkdirSync(join(dir, 'sub'), { recursive: true })
    writeFileSync(join(dir, 'sub', 'file.ts'), 'export const x = 1\n')
    await postBashHandler(shellCall(String.raw`Write-Output x > sub\file.ts`, dir, shape))
    expect(getDirtyPaths().map(foldPath), `dirty queue for ${shape}`).toContain(foldPath(resolveIndexPath('sub/file.ts', dir)))
  }

  it('claude-powershell: a redirect to a path written with backslashes names it', () => redirectNamesIt('claude-powershell'))

  // Copilot CLI runs PowerShell only on Windows, so that row is skipped elsewhere.
  it.skipIf(process.platform !== 'win32')('copilot: a redirect to a path written with backslashes names it', () => redirectNamesIt('copilot'))
})

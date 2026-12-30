/** A file a shell command wrote counts as a session edit, so the Stop note (evaluateVerification) says it was edited after the last passing check. PROVENANCE: the Claude Code Bash payload (`tool_input.command`, `tool_response.stdout`/`stderr`/`exit_code`) is FORMAT-DERIVED from tests/shell_write_requests.test.ts; the Copilot CLI payload (`_tg_harness`, `textResultForLlm` with the `<shellId ... completed with exit code N>` trailer) is FORMAT-DERIVED from tests/bash_real_outcome_booking.test.ts, which takes it from Copilot's own session logs; every command and file name is HAND-DERIVED and synthetic. */
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { HookEvent } from '../src/hook_registry.js'
import { postBashHandler } from '../src/hooks_bash_post.js'
import { clearModuleCaches } from '../src/reset.js'
import { recordVerificationRun } from '../src/session.js'
import { loadSessionState, saveSessionState } from '../src/session_store.js'
import { evaluateVerification } from '../src/verification_state.js'
import { gitRepoWithCommit } from './helpers/git-repo.js'

type Host = 'claude' | 'copilot'

const dirs: string[] = []
const saved: Record<string, string | undefined> = {}

beforeEach(() => {
  clearModuleCaches()
  saved['TOKEN_GOAT_HARNESS_OVERRIDE'] = process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
})

afterEach(() => {
  if (saved['TOKEN_GOAT_HARNESS_OVERRIDE'] === undefined) delete process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
  else process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = saved['TOKEN_GOAT_HARNESS_OVERRIDE']
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** A repo with a source file and a build output folder. */
function project(): string {
  const dir = gitRepoWithCommit()
  dirs.push(dir)
  mkdirSync(join(dir, 'src'), { recursive: true })
  mkdirSync(join(dir, 'dist'), { recursive: true })
  writeFileSync(join(dir, 'src', 'a.ts'), 'export const a = 1\n')
  return dir
}

/** Tests pass, then `command` runs in `cwd` as a successful shell call of `host`; returns the files the Stop note names as edited since that pass. */
async function editedAfterPass(host: Host, command: string, cwd: string): Promise<string[]> {
  process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = host === 'copilot' ? 'copilot_cli' : 'claudecode'
  const sid = `s-shell-edit-${process.pid}-${Math.random().toString(36).slice(2)}`
  loadSessionState(sid)
  recordVerificationRun('npm test', 0, Date.now() - 60_000, cwd)
  saveSessionState(sid)
  const toolInput = host === 'copilot' ? { command, description: 'run', initial_wait: 30, mode: 'sync', shellId: 'synthetic-shell' } : { command }
  const response = host === 'copilot' ? { resultType: 'success', textResultForLlm: 'done\n<shellId: 0 completed with exit code 0>' } : { stdout: 'done', stderr: '', exit_code: 0 }
  const raw: Record<string, unknown> = { cwd, tool_name: 'Bash', tool_input: toolInput, tool_response: response, ...(host === 'copilot' ? { _tg_harness: 'copilot_cli' } : {}) }
  const event: HookEvent = { eventName: 'post_tool_use', toolName: 'Bash', toolInput, sessionId: sid, agentId: undefined, raw }
  loadSessionState(sid)
  try {
    await postBashHandler(event)
  } finally {
    saveSessionState(sid)
  }
  loadSessionState(sid)
  return [...evaluateVerification(sid).editedSinceLastPass]
}

describe('a file a shell command wrote is a session edit', () => {
  it('claude: tests pass, then sed -i on a source file, and the Stop note names it', async () => {
    const dir = project()
    expect(await editedAfterPass('claude', 'sed -i s/1/2/ src/a.ts', dir)).toEqual(['a.ts'])
  })

  it('copilot: a redirect into a source file is named the same way', async () => {
    const dir = project()
    expect(await editedAfterPass('copilot', 'echo x > src/a.ts', dir)).toEqual(['a.ts'])
  })

  it('a write outside the project, into the temp folder, is not an edit', async () => {
    const dir = project()
    const outside = mkdtempSync(join(tmpdir(), 'tg-shell-edit-out-'))
    dirs.push(outside)
    writeFileSync(join(outside, 'o.ts'), 'x\n')
    expect(await editedAfterPass('claude', `sed -i s/x/y/ ${outside.replace(/\\/g, '/')}/o.ts`, dir)).toEqual([])
  })

  it('a write under dist/ is not an edit', async () => {
    const dir = project()
    writeFileSync(join(dir, 'dist', 'out.ts'), 'x\n')
    expect(await editedAfterPass('claude', 'sed -i s/x/y/ dist/out.ts', dir)).toEqual([])
  })

  it('a project that itself sits under a folder named dist or .cache still records its own edits, and not its build output', async () => {
    for (const parent of ['dist', '.cache']) {
      const holder = project()
      const dir = join(holder, parent, 'app')
      cpSync(project(), dir, { recursive: true })
      writeFileSync(join(dir, 'dist', 'out.ts'), 'x\n')
      expect(await editedAfterPass('claude', 'sed -i s/1/2/ src/a.ts', dir), parent).toEqual(['a.ts'])
      expect(await editedAfterPass('claude', 'sed -i s/x/y/ dist/out.ts', dir), parent).toEqual([])
    }
  })

  it('a git restore of a file is not an edit', async () => {
    const dir = project()
    expect(await editedAfterPass('claude', 'git restore src/a.ts', dir)).toEqual([])
  })
})

// Provenance: HAND-DERIVED from GNU xargs, ls, grep, wc, cat, stat, head and tail option parsing. A non-recursive ls walks no further than its operands, and `xargs -a FILE` reads operands from a file. The passthrough and refusal rows are the command lines named for this defect, run through the pre_tool_use relay as a Claude Code payload.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { relayInProcess } from '../src/relay.js'
import { invalidateConfigCache } from '../src/config.js'

describe('the pre_tool_use hook entry -- xargs with a non-walking command', () => {
  let project: string
  let seq = 0

  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), 'tg-xargs-nonwalking-'))
    vi.stubEnv('TOKEN_GOAT_HARNESS_OVERRIDE', 'claudecode')
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', '')
    vi.stubEnv('CLAUDE_CODE_ENTRYPOINT', 'claude-vscode')
    invalidateConfigCache()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    invalidateConfigCache()
    rmSync(project, { recursive: true, force: true })
  })

  function payload(command: string, cwd: string = project): Record<string, unknown> {
    seq += 1
    return {
      session_id: `xargs-nonwalking-${seq}-${Math.random().toString(36).slice(2, 10)}`,
      transcript_path: join(project, 'transcript.jsonl'),
      cwd,
      permission_mode: 'default',
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command },
      tool_use_id: 'toolu_xargs_nonwalking',
    }
  }

  // A refusal is the relay's `{ decision: 'block', reason }`.
  async function denied(command: string, cwd?: string): Promise<boolean> {
    const out = await relayInProcess('pre_tool_use', payload(command, cwd))
    return (JSON.parse(out) as { decision?: string }).decision === 'block'
  }

  it.each<string>([
    'grep -lE x /c/some/dir/*.jsonl | xargs ls -lt',
    'xargs -a files.txt ls -l',
  ])('lets through %s when the shell is in the home directory', async (command) => {
    expect(await denied(command, homedir())).toBe(false)
  })

  it.each<string>([
    'grep -lE x /c/some/dir/*.jsonl | xargs ls -lt',
    'grep -lE x /c/some/dir/*.jsonl | xargs ls -l',
    'xargs -a files.txt ls -l',
    'xargs -a files.txt wc -l',
    'git ls-files | xargs wc -l',
    'git ls-files | xargs cat',
    'git ls-files | xargs stat',
    'git ls-files | xargs head -n 5',
    'git ls-files | xargs tail -n 5',
  ])('lets through %s', async (command) => {
    expect(await denied(command)).toBe(false)
  })

  it.each<string>([
    'grep -lE x /c/some/dir/*.jsonl | xargs ls -R',
    'grep -lE x /c/some/dir/*.jsonl | xargs ls -lR',
    'grep -lE x /c/some/dir/*.jsonl | xargs ls --recursive',
    'grep -lE x /c/some/dir/*.jsonl | xargs find',
    'grep -lE x /c/some/dir/*.jsonl | xargs grep -r x',
    'grep -lE x /c/some/dir/*.jsonl | xargs du -s',
    'grep -lE x /c/some/dir/*.jsonl | xargs sh -c "ls -R"',
    'grep -lE x /c/some/dir/*.jsonl | xargs env ls -R',
    'xargs -a files.txt ls -R',
    'xargs -a files.txt find',
    'xargs -a files.txt rm',
  ])('refuses %s', async (command) => {
    expect(await denied(command)).toBe(true)
  })
})

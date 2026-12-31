/** Codex sends no exit code with a shell result, so a missing status there is unknown, not success. Three booking sites read null as success: the `curl -o` download record (a cut-off file refused every retry for a day), the verification run (a failed test run counted as a pass) and the stored output copy (a last-poll fragment kept as the full output with exit 0). Also: a call whose payload says the target is remote books nothing local. Provenance: HAND-DERIVED payloads. Codex sends no status: FORMAT-DERIVED from the findings report C:/tgwt scratch report_401_P30 (captured Codex logs); Claude Code sends none on success (see extractExitCode in src/hooks_bash_post.ts, measured over its recorded results); Copilot CLI sends none on success and a `<shellId: ID completed with exit code N>` trailer on failure (src/hooks_bash_post.ts, FORMAT-DERIVED from its logs). Hosts: codex, claude, copilot_cli. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { nonTempPrefix } from './helpers/non_temp_dir.js'

vi.mock('../src/stats.js', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>()
  return { ...original, recordStat: vi.fn(() => undefined) }
})

const DATA_DIR_TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-codex-unknown-data-'))
const saved: Record<string, string | undefined> = {}
for (const key of ['LOCALAPPDATA', 'XDG_DATA_HOME', 'TOKEN_GOAT_HARNESS_OVERRIDE']) saved[key] = process.env[key]
process.env['LOCALAPPDATA'] = DATA_DIR_TMP
process.env['XDG_DATA_HOME'] = DATA_DIR_TMP

const { postBashHandler } = await import('../src/hooks_bash_post.js')
const { preBashHandler } = await import('../src/hooks_bash.js')
const { cmdBashOutput } = await import('../src/cli_cached_output.js')
const { clearModuleCaches } = await import('../src/reset.js')
const { clearDirtyQueue, getDirtyPaths } = await import('../src/hooks_index.js')
const { recordFileEdit } = await import('../src/session.js')
const { loadSessionState, saveSessionState } = await import('../src/session_store.js')
const { evaluateVerification, noteVerificationRun } = await import('../src/verification_state.js')

let root: string

beforeEach(() => {
  clearModuleCaches()
  clearDirtyQueue()
  root = fs.mkdtempSync(nonTempPrefix('tg-codex-unknown-'))
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

afterAll(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    fs.rmSync(DATA_DIR_TMP, { recursive: true, force: true })
  } catch {
    // temp dir, reclaimed by the OS
  }
})

type EventName = 'pre_tool_use' | 'post_tool_use'

function bashEvent(sid: string, eventName: EventName, command: string, extra: Record<string, unknown>, response: unknown) {
  const raw: Record<string, unknown> = { cwd: root, tool_name: 'Bash', tool_use_id: 'call-1', tool_input: { command }, ...extra }
  if (eventName === 'post_tool_use') raw['tool_response'] = response
  return { eventName, toolName: 'Bash', toolInput: { command }, sessionId: sid, agentId: undefined, raw }
}

async function asHook<T>(sid: string, handle: () => T | Promise<T>): Promise<T> {
  loadSessionState(sid)
  try {
    return await handle()
  } finally {
    saveSessionState(sid)
  }
}

/** Run `curl -fL -o out.json` once through the post hook with `extra` on the payload and `response` as the result, then again through the pre hook; true when the repeat is refused. */
async function repeatIsRefused(extra: Record<string, unknown>, response: unknown = { stdout: '', stderr: '' }, preExtra: Record<string, unknown> = extra): Promise<boolean> {
  const command = 'curl -fL -o out.json https://example.invalid/data.json'
  fs.writeFileSync(path.join(root, 'out.json'), JSON.stringify({ rows: Array.from({ length: 400 }, (_, i) => ({ id: i, name: `row ${i}` })) }))
  const sid = `s-codex-unknown-${process.pid}-${Math.random().toString(36).slice(2)}`
  await asHook(sid, () => postBashHandler(bashEvent(sid, 'post_tool_use', command, extra, response)))
  const again = await asHook(sid, () => preBashHandler(bashEvent(sid, 'pre_tool_use', command, preExtra, undefined)))
  return again.hookType === 'deny'
}

describe('the curl -o download record needs a known success', () => {
  it('Codex, no exit code: the file may be cut off, so nothing is recorded and the retry is allowed', async () => {
    expect(await repeatIsRefused({ _tg_harness: 'codex' }), 'a download of unknown outcome refused its retry').toBe(false)
  })

  it('Codex, exit code 0 in the result: recorded, the repeat is refused', async () => {
    expect(await repeatIsRefused({ _tg_harness: 'codex' }, { stdout: '', exit_code: 0 })).toBe(true)
  })

  it('Codex, exit code 22 in the result: not recorded', async () => {
    expect(await repeatIsRefused({ _tg_harness: 'codex' }, { stdout: '', exit_code: 22 })).toBe(false)
  })

  it('Claude Code, which sends no status on success: recorded, the repeat is refused', async () => {
    expect(await repeatIsRefused({ _tg_harness: 'claude' })).toBe(true)
  })

  it('Copilot CLI, no failure trailer: recorded, the repeat is refused', async () => {
    expect(await repeatIsRefused({ _tg_harness: 'copilot_cli' }, 'saved\n')).toBe(true)
  })

  it('Copilot CLI, failure trailer: not recorded', async () => {
    expect(await repeatIsRefused({ _tg_harness: 'copilot_cli' }, 'curl: (22)\n<shellId: 7 completed with exit code 22>')).toBe(false)
  })

  it('a remote target books nothing for the local file, and queues no path', async () => {
    expect(await repeatIsRefused({ _tg_harness: 'claude', tool_target_is_remote: true }, undefined, { _tg_harness: 'claude' }), 'a remote call put a local record on file').toBe(false)
    expect(getDirtyPaths()).toEqual([])
  })

  it('a remote target still has the secret in its output redacted', async () => {
    const secret = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'
    const sid = `s-codex-remote-secret-${process.pid}`
    const out = await asHook(sid, () => postBashHandler(bashEvent(sid, 'post_tool_use', 'cat creds.txt', { _tg_harness: 'claude', tool_target_is_remote: true }, `token=${secret}\n`)))
    expect(JSON.stringify(out)).not.toContain(secret)
  })
})

describe('a verification run with no status is neither a pass nor a failure', () => {
  function verdict(host: string, status: number | null) {
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = host
    const key = `s-codex-verify-${process.pid}-${Math.random().toString(36).slice(2)}`
    loadSessionState(key)
    try {
      recordFileEdit('C:/proj/src/a.ts')
      noteVerificationRun('npm test', status, false, undefined, Date.now() + 60_000)
    } finally {
      saveSessionState(key)
    }
    return evaluateVerification(key)
  }

  it('Codex, no status: the edit is still unverified and no failure is claimed', () => {
    const v = verdict('codex', null)
    expect(v.editedSinceLastPass, 'an unknown result cleared the edit').toEqual(['a.ts'])
    expect(v.failingUnresolved).toBe(false)
  })

  it('Codex, status 0: the edit is verified', () => {
    expect(verdict('codex', 0).editedSinceLastPass).toEqual([])
  })

  it('Codex, status 1: a failure is unresolved', () => {
    expect(verdict('codex', 1).failingUnresolved).toBe(true)
  })

  it('Claude Code, no status on the ordinary event: a pass, as before', () => {
    expect(verdict('claudecode', null).editedSinceLastPass).toEqual([])
  })
})

describe('the stored copy of a result with no status says so', () => {
  const noisy = 'this is a repeated noisy progress line that dedupes away\n'.repeat(3000)

  async function recalled(extra: Record<string, unknown>, response: unknown): Promise<string> {
    const command = 'grep pattern app.log | sort'
    const result = await postBashHandler(bashEvent('s-codex-store', 'post_tool_use', command, extra, response))
    expect(result.hookType).toBe('rewriteOutput')
    if (result.hookType !== 'rewriteOutput') return ''
    const id = /bash-output (\S+) --full/.exec(result.updatedOutput)?.[1]
    expect(id, 'no recall pointer').toBeDefined()
    let printed = ''
    const out = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => ((printed += String(chunk)), true))
    const err = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => ((printed += String(chunk)), true))
    try {
      cmdBashOutput(id, {})
    } finally {
      out.mockRestore()
      err.mockRestore()
    }
    return printed
  }

  it('Codex, no status: bash-output prints the unknown-status note', async () => {
    expect(await recalled({ _tg_harness: 'codex' }, noisy)).toContain('exit status unknown, may be partial')
  })

  it('Codex, status 0 in the result: no note', async () => {
    expect(await recalled({ _tg_harness: 'codex' }, { stdout: noisy, exit_code: 0 })).not.toContain('may be partial')
  })

  it('Claude Code, no status: no note, the text is unchanged', async () => {
    expect(await recalled({ _tg_harness: 'claude' }, noisy)).not.toContain('may be partial')
  })
})

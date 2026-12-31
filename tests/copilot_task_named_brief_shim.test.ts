/** A Copilot CLI `task` preToolUse whose toolArgs arrive as a JSON-encoded string, the shape github/copilot-cli#3349 reports, through the installed shim and the built bundle: a prompt that names one absolute .txt file inside the working directory gets that file's text appended. Provenance: CAPTURE for the payload envelope (tests/fixtures/copilot_cli_1_0_88/C4a-004-preToolUse-task.json, whose toolArgs is an object); the string form is FORMAT-DERIVED from the shim's parseMaybeJsonObject and the issue it cites. */
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { installCopilotHooksFile, HOOKS_SCRIPT_FILE } from '../src/bridges/copilot_cli_install.js'
import { BUNDLE } from './helpers/bundle.js'

const BEGIN = '<<<token-goat file begin>>>'
const END = '<<<token-goat file end>>>'
const roots: string[] = []

function mkTemp(prefix: string): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  roots.push(dir)
  return dir
}

let shimCalls = 0

/** Runs the installed shim the way the harness runs it: `node <shim> <event> <token-goat entry>`, payload on stdin, pointed at the built bundle. */
function runShim(hooksDir: string, payload: Record<string, unknown>, cwd: string): Record<string, unknown> {
  const stamped = { ...payload, timestamp: Date.now() * 1000 + ++shimCalls }
  const res = spawnSync(process.execPath, [path.join(hooksDir, HOOKS_SCRIPT_FILE), 'preToolUse', BUNDLE], {
    cwd,
    input: JSON.stringify(stamped),
    encoding: 'utf8',
    timeout: 60000,
    env: { ...process.env },
  })
  expect(res.status, res.stderr).toBe(0)
  return JSON.parse(res.stdout) as Record<string, unknown>
}

/** The Copilot payload for a task call whose toolArgs are the JSON string a real run sends. */
function taskPayload(proj: string, prompt: string): Record<string, unknown> {
  return {
    sessionId: `task-brief-${Math.random().toString(36).slice(2)}`,
    cwd: proj,
    toolName: 'task',
    toolArgs: JSON.stringify({ description: 'read the brief', prompt, agent_type: 'general-purpose', name: 'brief-reader' }),
  }
}

// A 3 KB text brief, the size the named-brief cap accepts with room to spare.
const BRIEF = `${'# Brief\n\nKeep the parser honest and the output short.\n'.repeat(60)}`

let hooksDir: string
let proj: string
let abs: string

beforeAll(() => {
  hooksDir = mkTemp('tg-task-brief-hooks-')
  installCopilotHooksFile(hooksDir, 'copilot')
  proj = mkTemp('tg-task-brief-ws-')
  fs.mkdirSync(path.join(proj, 'notes'), { recursive: true })
  fs.writeFileSync(path.join(proj, 'notes', 'brief.txt'), BRIEF)
  abs = path.join(proj, 'notes', 'brief.txt')
})

afterAll(() => {
  for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true })
})

describe('Copilot CLI task brief through the installed shim', () => {
  it('appends an absolute .txt brief inside the working directory when toolArgs arrive as a JSON string', () => {
    const file = path.join(proj, 'notes', 'brief.txt')
    const prompt = `Read ${file} and then do the task.`
    const out = runShim(hooksDir, taskPayload(proj, prompt), proj)
    const args = out['modifiedArgs'] as Record<string, unknown> | undefined
    expect(args, JSON.stringify(out)).toBeDefined()
    const prompt2 = String(args?.['prompt'])
    expect(prompt2).toContain(BEGIN)
    expect(prompt2).toContain(BRIEF.slice(0, 40))
    expect(prompt2).toContain(END)
    expect(args?.['agent_type']).toBe('general-purpose')
  })

  // Phrasings that tell the agent to read an absolute file get the brief; a relative path or a negated verb stays silent (spawn_named_brief.ts NAMED_PATH_RE).
  const cases: Array<[string, (p: string) => string, boolean]> = [
    ['bare read', (p) => `Read ${p} and do the task.`, true],
    ['read the brief at', (p) => `Read the brief at ${p} and do the task.`, true],
    ['read this file colon', (p) => `Read this file: ${p}`, true],
    ['backticked path', (p) => `Read \`${p}\` and do the task.`, true],
    ['relative path stays silent', () => 'Read notes/brief.txt and do the task.', false],
    ['negated verb stays silent', (p) => `Do not read the brief at ${p}; do the task.`, false],
  ]
  it.each(cases)('%s', (_label, build, expectBrief) => {
    const out = runShim(hooksDir, taskPayload(proj, build(abs)), proj)
    const prompt = String((out['modifiedArgs'] as Record<string, unknown> | undefined)?.['prompt'] ?? '')
    expect(prompt.includes(BEGIN), JSON.stringify(out).slice(0, 200)).toBe(expectBrief)
  })
})

// Provenance: the Claude Code envelope is the CAPTURE shape tests/bash_read_of_absent_file_is_not_recorded.test.ts documents; the PowerShell command is HAND-DERIVED; the Copilot CLI toolName and toolArgs are FORMAT-DERIVED from src/hook_adapters.ts.
describe('a PowerShell log look gets the wait hint on the second look, through the built bundle', () => {
  let pollProj: string
  let pollHooks: string
  let log: string

  beforeAll(() => {
    pollProj = mkTemp('tg-ps-poll-ws-')
    pollHooks = mkTemp('tg-ps-poll-hooks-')
    installCopilotHooksFile(pollHooks, 'copilot')
    log = path.join(pollProj, 'build.log')
    fs.writeFileSync(log, 'start\n')
  })

  const claudeLook = (sid: string, command: string): string => {
    const payload = {
      session_id: sid,
      cwd: pollProj,
      hook_event_name: 'PreToolUse',
      tool_name: 'PowerShell',
      tool_input: { command },
      tool_use_id: `toolu_${sid}`,
    }
    const res = spawnSync(process.execPath, [BUNDLE, 'hook', 'pre_tool_use', '--harness', 'claudecode'], {
      cwd: pollProj,
      input: JSON.stringify(payload),
      encoding: 'utf8',
      timeout: 60000,
      env: { ...process.env },
    })
    expect(res.status, res.stderr).toBe(0)
    return res.stdout
  }

  const copilotLook = (sid: string, toolName: string, command: string): string =>
    JSON.stringify(runShim(pollHooks, { sessionId: sid, cwd: pollProj, toolName, toolArgs: JSON.stringify({ command, description: 'read the log' }) }, pollProj))

  it('Claude Code: the first look is silent and the second names token-goat wait', () => {
    const sid = `ps-poll-claude-${Math.random().toString(36).slice(2)}`
    const command = `Get-Content "${log}" -Tail 5`
    expect(claudeLook(sid, command)).not.toContain('token-goat wait')
    expect(claudeLook(sid, command)).toContain('token-goat wait')
  })

  it('Claude Code: a PowerShell listing repeated twice gets no wait hint', () => {
    const sid = `ps-poll-list-${Math.random().toString(36).slice(2)}`
    expect(claudeLook(sid, 'Get-ChildItem .')).not.toContain('token-goat wait')
    expect(claudeLook(sid, 'Get-ChildItem .')).not.toContain('token-goat wait')
  })

  it('Copilot CLI: the first look is silent and the second names token-goat wait', () => {
    const sid = `ps-poll-copilot-${Math.random().toString(36).slice(2)}`
    // Copilot CLI sends its host's shell tool: powershell on Windows, bash elsewhere (read as posix).
    const [toolName, command] = process.platform === 'win32' ? ['powershell', `Get-Content "${log}" -Tail 5`] : ['bash', `tail -n 5 "${log}"`]
    expect(copilotLook(sid, toolName, command)).not.toContain('token-goat wait')
    expect(copilotLook(sid, toolName, command)).toContain('token-goat wait')
  })
})

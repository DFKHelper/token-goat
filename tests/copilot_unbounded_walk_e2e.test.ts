/** Provenance: Copilot stdin FORMAT-DERIVED (fixture F5-001, PROVENANCE.tsv); Claude stdin HAND-DERIVED. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { afterEach, describe, expect, it } from 'vitest'

import { COPILOT_CLI_HOOK_SCRIPT } from '../src/bridges/copilot_cli.js'
import { runNodeAsync } from './helpers/copilot_shim_run.js'

const BUNDLE = fileURLToPath(new URL('../dist/token-goat.mjs', import.meta.url))
// FORMAT-DERIVED (PROVENANCE.tsv), so it lives outside the CAPTURE directory copilot_cli_1_0_88.ts loads from.
const COPILOT_FIXTURE = fileURLToPath(new URL('./fixtures/copilot_cli_format_derived/F5-001-preToolUse-bash-find-root.json', import.meta.url))
const UNBOUNDED = 'find / -name modernize-uplift.md -not -path */node_modules/*'
const BOUNDED = 'find . -maxdepth 2'
// The opening of the walk refusal's message (src/unbounded_walk.ts), returned unchanged on both hosts.
const DENY_REASON = '`find` starts at a filesystem root or the home directory with no `-maxdepth`'
// Bounds the child process only; the assertions never read elapsed time.
const CHILD_LIMIT_MS = 120_000

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function mkTemp(prefix: string): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

/** The Copilot stdin for a bash call running `command`: the captured shape with only the command swapped. */
function copilotPayload(proj: string, command: string): Record<string, unknown> {
  const escape = (value: string): string => JSON.stringify(value).slice(1, -1)
  const payload = JSON.parse(fs.readFileSync(COPILOT_FIXTURE, 'utf8').split('{{PROJ}}').join(escape(proj))) as Record<string, unknown>
  return { ...payload, toolArgs: { ...(payload['toolArgs'] as Record<string, unknown>), command } }
}

/** The Claude Code PreToolUse stdin for a Bash call running `command`. */
function claudePayload(proj: string, command: string): Record<string, unknown> {
  return { session_id: 'walk-e2e-synthetic-claude', cwd: proj, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } }
}

/** The answer the Copilot shim writes for `command`, run through the shim and the built bundle. */
async function copilotAnswer(command: string): Promise<Record<string, unknown>> {
  const proj = mkTemp('tg-walk-copilot-ws-')
  const shimDir = mkTemp('tg-walk-copilot-shim-')
  const shim = path.join(shimDir, 'shim.cjs')
  fs.writeFileSync(shim, COPILOT_CLI_HOOK_SCRIPT)
  const res = await runNodeAsync({ args: [shim, 'preToolUse', BUNDLE], cwd: proj, stdin: JSON.stringify(copilotPayload(proj, command)) })
  expect(res.status, res.stderr).toBe(0)
  return JSON.parse(res.stdout.trim()) as Record<string, unknown>
}

/** The answer the Claude Code hook writes for `command`, from the built bundle's `hook pre_tool_use`. */
function claudeAnswer(command: string): Record<string, unknown> {
  const proj = mkTemp('tg-walk-claude-ws-')
  const res = spawnSync(process.execPath, [BUNDLE, 'hook', 'pre_tool_use'], {
    cwd: proj,
    input: JSON.stringify(claudePayload(proj, command)),
    encoding: 'utf8',
    timeout: CHILD_LIMIT_MS,
  })
  expect(res.status, res.stderr).toBe(0)
  return JSON.parse(res.stdout.trim()) as Record<string, unknown>
}

describe('an unbounded root walk is denied on both hosts through the built bundle', () => {
  it('the Copilot raw preToolUse payload carrying find / is denied', async () => {
    const answer = await copilotAnswer(UNBOUNDED)
    expect(answer).toMatchObject({ permissionDecision: 'deny' })
    expect(answer['permissionDecisionReason']).toEqual(expect.stringContaining(DENY_REASON))
  })

  it('the Claude Code payload carrying the same find / is denied', () => {
    const answer = claudeAnswer(UNBOUNDED)
    expect(answer).toMatchObject({ decision: 'block' })
    expect(answer['reason']).toEqual(expect.stringContaining(DENY_REASON))
  })
})

describe('a bounded walk stays allowed on both hosts', () => {
  it('the Copilot raw preToolUse payload with find . -maxdepth 2 is not denied', async () => {
    const answer = await copilotAnswer(BOUNDED)
    expect(answer['permissionDecision']).toBeUndefined()
    expect(answer['additionalContext']).toEqual(expect.stringContaining('token-goat symbol'))
  })

  it('the Claude Code payload with find . -maxdepth 2 is not denied', () => {
    const answer = claudeAnswer(BOUNDED)
    expect(answer['decision']).toBeUndefined()
    const specific = answer['hookSpecificOutput'] as Record<string, unknown>
    expect(specific['permissionDecision']).toBeUndefined()
    expect(specific['additionalContext']).toEqual(expect.stringContaining('token-goat symbol'))
  })
})

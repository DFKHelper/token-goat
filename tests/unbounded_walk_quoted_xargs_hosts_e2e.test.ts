/** Provenance: Copilot stdin FORMAT-DERIVED (fixture F5-001, PROVENANCE.tsv); Claude stdin HAND-DERIVED. Commands are test data, never run. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { afterEach, describe, expect, it } from 'vitest'

import { COPILOT_CLI_HOOK_SCRIPT } from '../src/bridges/copilot_cli.js'
import { runNodeAsync } from './helpers/copilot_shim_run.js'

const BUNDLE = fileURLToPath(new URL('../dist/token-goat.mjs', import.meta.url))
const COPILOT_FIXTURE = fileURLToPath(new URL('./fixtures/copilot_cli_format_derived/F5-001-preToolUse-bash-find-root.json', import.meta.url))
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

/** Whether the Copilot shim denies `command`, run through the shim and the built bundle. */
async function copilotDenies(command: string): Promise<boolean> {
  const proj = mkTemp('tg-walk-q-copilot-ws-')
  const shimDir = mkTemp('tg-walk-q-copilot-shim-')
  const shim = path.join(shimDir, 'shim.cjs')
  fs.writeFileSync(shim, COPILOT_CLI_HOOK_SCRIPT)
  const escape = (value: string): string => JSON.stringify(value).slice(1, -1)
  const payload = JSON.parse(fs.readFileSync(COPILOT_FIXTURE, 'utf8').split('{{PROJ}}').join(escape(proj))) as Record<string, unknown>
  const stdin = JSON.stringify({ ...payload, toolArgs: { ...(payload['toolArgs'] as Record<string, unknown>), command } })
  const res = await runNodeAsync({ args: [shim, 'preToolUse', BUNDLE], cwd: proj, stdin })
  expect(res.status, res.stderr).toBe(0)
  return (JSON.parse(res.stdout.trim()) as Record<string, unknown>)['permissionDecision'] === 'deny'
}

/** Whether the Claude Code hook blocks `command`, from the built bundle's `hook pre_tool_use`. */
function claudeBlocks(command: string): boolean {
  const proj = mkTemp('tg-walk-q-claude-ws-')
  const input = JSON.stringify({ session_id: 'walk-quoted-synthetic-claude', cwd: proj, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } })
  const res = spawnSync(process.execPath, [BUNDLE, 'hook', 'pre_tool_use'], { cwd: proj, input, encoding: 'utf8', timeout: CHILD_LIMIT_MS })
  expect(res.status, res.stderr).toBe(0)
  return (JSON.parse(res.stdout.trim()) as Record<string, unknown>)['decision'] === 'block'
}

const ROWS: readonly (readonly [string, string, boolean])[] = [
  ['a walk inside a quoted substitution', 'x="$(find "$HOME" -name y)"', true],
  ['a walk after a shift in arithmetic', 'n=$((1 << 4))\nfind / -name core', true],
  ['xargs with a replace string starting a python script', 'cat names.txt | xargs -I{} python script.py {}', false],
  ['xargs with a replace string starting find on it', 'cat names.txt | xargs -I{} find {}', true],
  ['xargs with a replace string starting a shell that runs rg on it', 'cat names.txt | xargs -I{} sh -c "rg x {}"', true],
]

describe('quoted substitutions and replace-string xargs are judged alike on both hosts through the built bundle', () => {
  it.each(ROWS)('Copilot CLI payload: %s', async (_label, command, denied) => {
    expect(await copilotDenies(command)).toBe(denied)
  })

  it.each(ROWS)('Claude Code payload: %s', (_label, command, denied) => {
    expect(claudeBlocks(command)).toBe(denied)
  })
})

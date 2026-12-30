// A command is split into segments outside quotes only: a quoted `&&`, `|`, `;` or newline is text, not a second command. HAND-DERIVED from POSIX shell quoting rules (https://pubs.opengroup.org/onlinepubs/9799919799/utilities/V3_chap02.html#tag_19_02); the Copilot CLI payload shape (`_tg_harness`, text trailer) is FORMAT-DERIVED from tests/bash_real_outcome_booking.test.ts.

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { HookEvent } from '../src/hook_registry.js'
import { postBashHandler } from '../src/hooks_bash_post.js'
import { canonicalize } from '../src/path_containment.js'
import { clearModuleCaches } from '../src/reset.js'
import { recordFileEdit, recordVerificationRun } from '../src/session.js'
import { loadSessionState, saveSessionState } from '../src/session_store.js'
import { evaluateVerification } from '../src/verification_state.js'

type Host = 'claudecode' | 'copilot_cli'
const HOSTS: Host[] = ['claudecode', 'copilot_cli']
const dirs: string[] = []
let savedHarness: string | undefined

beforeEach(() => {
  clearModuleCaches()
  savedHarness = process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
})
afterEach(() => {
  if (savedHarness === undefined) delete process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
  else process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = savedHarness
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

/** Runs `command` as a finished call that exited 0 after a failed `npm test`; true when that failure still stands. */
async function failureStands(command: string, host: Host): Promise<boolean> {
  process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = host
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-quoted-')).replace(/\\/g, '/')
  dirs.push(dir)
  const sid = `s-quoted-${process.pid}-${Math.random().toString(36).slice(2)}`
  loadSessionState(sid)
  recordFileEdit('C:/proj/src/a.ts')
  recordVerificationRun('npm test', 1, Date.UTC(2026, 9, 1, 12, 0, 0), undefined, canonicalize(fs.realpathSync.native(dir)))
  saveSessionState(sid)
  const cmd = command.replace('<dir>', dir)
  const toolInput = { command: cmd }
  const response = host === 'copilot_cli' ? 'ok\n<shellId: 7 completed with exit code 0>' : { stdout: 'ok', stderr: '', interrupted: false, isImage: false, noOutputExpected: false }
  const raw: Record<string, unknown> = { cwd: dir, tool_name: 'Bash', tool_input: toolInput, tool_response: response, ...(host === 'copilot_cli' ? { _tg_harness: 'copilot_cli' } : {}) }
  const event: HookEvent = { eventName: 'post_tool_use', toolName: 'Bash', toolInput, sessionId: sid, agentId: undefined, raw }
  loadSessionState(sid)
  try {
    await postBashHandler(event)
  } finally {
    saveSessionState(sid)
  }
  loadSessionState(sid)
  return evaluateVerification(sid).failingUnresolved
}

describe.each(HOSTS)('a quoted separator is text (%s)', (host) => {
  const NOT_BOOKED: Array<[string, string]> = [
    ['text search whose quoted pattern names a cargo test run (single quotes)', "rg -n 'x && cargo test' src"],
    ['text search whose quoted pattern names a cargo test run (double quotes)', 'rg -n "x && cargo test" src'],
    ['a double quote holding an escaped quote before the separator', 'rg -n "a \\" && cargo test" src'],
    ['a quoted `||`', "rg -n 'x || cargo test' src"],
    ['a quoted `;`', "rg -n 'x; cargo test' src"],
    ['a quoted newline', "rg -n 'x\ncargo test' src"],
    ['a quoted bar before a check', "rg -n 'x | cargo test' src"],
    ['quotes that never close', "rg -n 'x && cargo test src"],
  ]
  it.each(NOT_BOOKED)('%s is not booked as a check', async (_name, command) => {
    expect(await failureStands(command, host), `${command} cleared the failure`).toBe(true)
  })

  it('change folder, then run the cargo tests stays booked', async () => {
    expect(await failureStands('cd <dir> && cargo test', host)).toBe(false)
  })
  it('a check whose quoted argument holds a bar is booked', async () => {
    expect(await failureStands("go test -run 'TestA|TestB' ./...", host)).toBe(false)
  })
  it('an unquoted separator still splits', async () => {
    expect(await failureStands('echo hi; cargo test', host)).toBe(false)
    expect(await failureStands('cargo test; echo hi', host)).toBe(true)
    expect(await failureStands("echo 'hi' && cargo test", host)).toBe(false)
  })
  it('a real pipe into tail keeps its present behaviour', async () => {
    expect(await failureStands('cargo test 2>&1 | tail -5', host)).toBe(true)
  })
})

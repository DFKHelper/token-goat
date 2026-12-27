// A shell command is booked (check verdict, download record) only by its real outcome. FORMAT-DERIVED: the Copilot CLI trailer `<shellId: ID completed with exit code N>` is read off Copilot's PowerShell tool results in its own session logs (a plain-string tool_response); for its bash tool it is known only from the program file, not a capture. The Claude Code `backgroundTaskId` key is the CAPTURE field listed in src/hooks_common.ts; no Copilot payload for a command moved to the background was seen, so nothing changes there.

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { HookEvent } from '../src/hook_registry.js'
import { postBashHandler } from '../src/hooks_bash_post.js'
import { clearModuleCaches } from '../src/reset.js'
import { getCurlDownloadPath, recordFileEdit, recordVerificationRun } from '../src/session.js'
import { loadSessionState, saveSessionState } from '../src/session_store.js'
import { evaluateVerification } from '../src/verification_state.js'
import { recoveryBashHandler } from '../src/hooks_recovery.js'
import { failed, freshProject, INSTALL, pairState, session, succeeded } from './helpers/recovery_pairs_fixtures.js'

const URL_ = 'https://example.com/model.bin'
const dirs: string[] = []
const saved: Record<string, string | undefined> = {}

beforeEach(() => {
  clearModuleCaches()
  saved['TOKEN_GOAT_HARNESS_OVERRIDE'] = process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
})
afterEach(() => {
  if (saved['TOKEN_GOAT_HARNESS_OVERRIDE'] === undefined) delete process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
  else process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = saved['TOKEN_GOAT_HARNESS_OVERRIDE']
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

function newSession(): string {
  return `s-outcome-${process.pid}-${Math.random().toString(36).slice(2)}`
}

type Host = 'claudecode' | 'copilot_cli'

interface Call { host: Host; response: unknown; toolInput?: Record<string, unknown> }

/** Runs one post hook for `command` and returns whether a download was recorded and whether a failed `npm test` before it is still unresolved. */
async function run(command: string, call: Call, withDownload: boolean): Promise<{ downloaded: boolean; failing: boolean }> {
  process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = call.host
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-outcome-'))
  dirs.push(dir)
  const out = path.join(dir, 'model.bin')
  fs.writeFileSync(out, 'partial')
  const cmd = withDownload ? `curl -f -o ${out} ${URL_}` : command
  const sid = newSession()
  loadSessionState(sid)
  recordFileEdit('C:/proj/src/a.ts')
  recordVerificationRun('npm test', 1, Date.UTC(2026, 9, 1, 12, 0, 0))
  saveSessionState(sid)
  const toolInput = { command: cmd, ...(call.toolInput ?? {}) }
  const raw: Record<string, unknown> = { cwd: dir, tool_name: 'Bash', tool_input: toolInput, tool_response: call.response, ...(call.host === 'copilot_cli' ? { _tg_harness: 'copilot_cli' } : {}) }
  const event: HookEvent = { eventName: 'post_tool_use', toolName: 'Bash', toolInput, sessionId: sid, agentId: undefined, raw }
  loadSessionState(sid)
  try {
    await postBashHandler(event)
  } finally {
    saveSessionState(sid)
  }
  loadSessionState(sid)
  const downloaded = getCurlDownloadPath(URL_) !== null
  return { downloaded, failing: evaluateVerification(sid).failingUnresolved }
}

const trailer = (code: number): string => `some output\n<shellId: 7 completed with exit code ${code}>`

describe('Copilot CLI reports a failed command through a text trailer', () => {
  it('exit 1 books no download', async () => {
    expect((await run('', { host: 'copilot_cli', response: trailer(1) }, true)).downloaded, 'failed download was booked').toBe(false)
  })
  it('exit 1 is not a passed check', async () => {
    expect((await run('npm test', { host: 'copilot_cli', response: trailer(1) }, false)).failing, 'failed npm test cleared the failure').toBe(true)
  })
  it('exit 0 books the download and passes the check', async () => {
    expect((await run('', { host: 'copilot_cli', response: trailer(0) }, true)).downloaded).toBe(true)
    expect((await run('npm test', { host: 'copilot_cli', response: trailer(0) }, false)).failing).toBe(false)
  })
  it('a trailer line printed in the middle of the output is not read', async () => {
    const middle = `<shellId: 7 completed with exit code 1>\nmore output after it`
    expect((await run('', { host: 'copilot_cli', response: middle }, true)).downloaded).toBe(true)
  })
  it('the same text on Claude Code is not read', async () => {
    expect((await run('', { host: 'claudecode', response: trailer(1) }, true)).downloaded).toBe(true)
  })
})

describe('a Claude Code command moved to the background is not booked', () => {
  const moved = { stdout: 'partial', stderr: '', interrupted: false, isImage: false, noOutputExpected: false, backgroundTaskId: 'bg-1' }
  it('books no download', async () => {
    expect((await run('', { host: 'claudecode', response: moved }, true)).downloaded, 'unfinished download was booked').toBe(false)
  })
  it('does not replace an earlier failure of the same check', async () => {
    expect((await run('npm test', { host: 'claudecode', response: moved }, false)).failing, 'unfinished npm test cleared the failure').toBe(true)
  })
  it('teaches no recovery pair, while a finished run of the same command does', async () => {
    const send = async (cwd: string, response: Record<string, unknown>): Promise<void> => {
      const s = session()
      await failed(s, cwd, 'pytest')
      await succeeded(s, cwd, INSTALL)
      const raw = { session_id: s, cwd, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'pytest' }, tool_response: { ...moved, ...response } }
      await recoveryBashHandler({ eventName: 'post_tool_use', toolName: 'Bash', toolInput: { command: 'pytest' }, sessionId: s, agentId: undefined, raw })
    }
    const unfinished = freshProject().cwd
    await send(unfinished, {})
    expect(pairState(unfinished), 'an unfinished run closed a recovery pair').toEqual([])
    const finished = freshProject().cwd
    await send(finished, { backgroundTaskId: '' })
    expect(pairState(finished)).not.toEqual([])
  })
  it('an empty backgroundTaskId is a finished command', async () => {
    expect((await run('', { host: 'claudecode', response: { ...moved, backgroundTaskId: '' } }, true)).downloaded).toBe(true)
  })
})

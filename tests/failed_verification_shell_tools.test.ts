// HAND-DERIVED: a failed check in any shell tool leaves a failed run newer than an older pass, so the older pass no longer stands; the tool names are the ones the pass path registers for (src/hooks_bash_post.ts registerHook post_tool_use Bash and PowerShell).
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { noteFailedVerificationHandler } from '../src/hooks_verification.js'
import { clearModuleCaches } from '../src/reset.js'
import { loadSessionState, saveSessionState } from '../src/session_store.js'
import { evaluateVerification, noteVerificationRun, verificationScopeFor } from '../src/verification_state.js'
import { makeHookEvent } from './helpers/hook-event.js'

const CHECK = 'npx vitest run tests/a.test.ts'
let dir: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-failed-shell-'))
  clearModuleCaches()
})
afterEach(() => {
  clearModuleCaches()
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('a failed check in a shell tool', () => {
  it.each(['Bash', 'PowerShell', 'powershell'])('%s: replaces the older pass as the newest run', async (toolName) => {
    const sid = `s-failed-shell-${process.pid}-${Math.random().toString(36).slice(2)}`
    const cwd = dir.replaceAll(path.sep, '/')
    loadSessionState(sid)
    try {
      noteVerificationRun(CHECK, 0, false, cwd)
      const event = makeHookEvent({ eventName: 'post_tool_use_failure', toolName, sessionId: sid, toolInput: { command: CHECK }, raw: { cwd, tool_name: toolName, tool_input: { command: CHECK }, error: 'Exit code 1\nFAIL' } })
      await noteFailedVerificationHandler(event)
    } finally {
      saveSessionState(sid)
    }
    const runs = evaluateVerification(sid, verificationScopeFor(cwd)).runs
    expect(runs.map((r) => r.exitCode === 0)).toEqual([false])
  })

  it('a tool that is no shell leaves the older pass alone', async () => {
    const sid = `s-failed-shell-${process.pid}-${Math.random().toString(36).slice(2)}`
    const cwd = dir.replaceAll(path.sep, '/')
    loadSessionState(sid)
    try {
      noteVerificationRun(CHECK, 0, false, cwd)
      const event = makeHookEvent({ eventName: 'post_tool_use_failure', toolName: 'Read', sessionId: sid, toolInput: { command: CHECK }, raw: { cwd, tool_name: 'Read', tool_input: { command: CHECK }, error: 'Exit code 1\nFAIL' } })
      await noteFailedVerificationHandler(event)
    } finally {
      saveSessionState(sid)
    }
    expect(evaluateVerification(sid, verificationScopeFor(cwd)).runs.map((r) => r.exitCode)).toEqual([0])
  })
})

import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'

import { describe, expect, it } from 'vitest'

import { CLAUDECODE_HOOK_SCRIPT } from '../src/bridges/claudecode.js'
import { COPILOT_CLI_HOOK_SCRIPT } from '../src/bridges/copilot_cli.js'
import Database from '../src/sqlite_driver.js'

import { type Env, type Run, type Sandbox, bashDenyPayload, expectSameRun, expectServedTotal, registerHookServerCleanup, sandbox, statuses, waitForSlots } from './helpers/hook_server_sandbox.js'

registerHookServerCleanup()

describe('through a real shim', () => {
  function latestHookRow(sb: Sandbox): { seq: number; kind: string; harness: string; duration_ms: number | null } | undefined {
    const db = new Database(path.join(sb.dataDir, 'global.db'))
    try {
      return db.prepare("SELECT rowid AS seq, kind, harness, duration_ms FROM stats WHERE kind LIKE 'hook:%' ORDER BY rowid DESC LIMIT 1").get() as
        | { seq: number; kind: string; harness: string; duration_ms: number | null }
        | undefined
    } finally {
      db.close()
    }
  }

  function runShim(sb: Sandbox, shim: string, event: string, payload: string, env: Env = {}): Run {
    const start = performance.now()
    const res = spawnSync(process.execPath, [shim, event, sb.bundle], { cwd: sb.proj, env: { ...sb.env, ...env }, input: payload, encoding: 'utf8', timeout: 30_000 })
    return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '', ms: performance.now() - start }
  }

  it('Claude Code and Copilot CLI shims are served by an autostarted server with cold-identical output, and each call is recorded with its own harness and a duration inside its wall time', async () => {
    const sb = sandbox()
    const claude = path.join(sb.base, 'claude-shim.cjs')
    const copilot = path.join(sb.base, 'copilot-shim.cjs')
    fs.writeFileSync(claude, CLAUDECODE_HOOK_SCRIPT)
    fs.writeFileSync(copilot, COPILOT_CLI_HOOK_SCRIPT)
    // Payload shapes are each harness's own (Claude Code tool_name/tool_input; Copilot CLI toolName/toolArgs with its native `bash` tool, src/copilot_tool_names.ts), FORMAT-DERIVED from the shapes tests/bridges/inprocess.test.ts drives these shims with.
    const claudePayload = (session: string): string => bashDenyPayload(`hs-shim-claude-${session}`)
    const copilotPayload = (session: string): string =>
      JSON.stringify({ sessionId: `hs-shim-copilot-${session}`, workingDirectory: sb.proj, toolName: 'bash', toolArgs: { command: 'find . -name "*.ts" | xargs grep -l TokenGoat' } })

    const claudeCold = runShim(sb, claude, 'pre_tool_use', claudePayload('cold'), { TOKEN_GOAT_HOOK_SERVER: '0' })
    const copilotCold = runShim(sb, copilot, 'preToolUse', copilotPayload('cold'), { TOKEN_GOAT_HOOK_SERVER: '0' })
    expect(claudeCold.stdout).toContain('xargs grep -l')
    expect(copilotCold.stdout).toContain('xargs grep -l')
    expect(statuses(sb)).toEqual([])

    // The first server call comes from the Copilot shim, so the server that starts inherits TOKEN_GOAT_HARNESS_OVERRIDE=copilot_cli: a served Claude Code call can only be recorded as claudecode if the caller's environment is the one in force.
    const first = runShim(sb, copilot, 'preToolUse', copilotPayload('first'))
    expectSameRun(first, copilotCold)
    await waitForSlots(sb, [0])

    const claudeServed = runShim(sb, claude, 'pre_tool_use', claudePayload('served'))
    expectSameRun(claudeServed, claudeCold)
    await expectServedTotal(sb, 1)
    const claudeRow = latestHookRow(sb)
    expect(claudeRow?.kind).toBe('hook:pre_tool_use')
    expect(claudeRow?.harness).toBe('claudecode')
    expect(claudeRow?.duration_ms).not.toBeNull()
    expect(claudeRow?.duration_ms as number).toBeGreaterThanOrEqual(0)
    expect(claudeRow?.duration_ms as number).toBeLessThanOrEqual(Math.ceil(claudeServed.ms))

    const copilotServed = runShim(sb, copilot, 'preToolUse', copilotPayload('served'))
    expectSameRun(copilotServed, copilotCold)
    await expectServedTotal(sb, 2)
    const copilotRow = latestHookRow(sb)
    expect(copilotRow?.seq).toBeGreaterThan(claudeRow?.seq as number)
    expect(copilotRow?.kind).toBe('hook:pre_tool_use')
    expect(copilotRow?.harness).toBe('copilot_cli')
    expect(copilotRow?.duration_ms as number).toBeGreaterThanOrEqual(0)
    expect(copilotRow?.duration_ms as number).toBeLessThanOrEqual(Math.ceil(copilotServed.ms))
  })
})

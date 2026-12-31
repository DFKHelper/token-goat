// A counted Get-Content shows lines 1..N only when nothing follows the count: `Get-Content f -TotalCount 260 | Select-Object -Skip 200` shows lines 201..260, so booking 1..260 as served made a later Read of lines 1-100 refuse as already read. Commands are HAND-DERIVED from PowerShell's documented Get-Content -TotalCount and Select-Object -First/-Skip semantics; the Claude Code envelope is the CAPTURE shape tests/bash_read_of_absent_file_is_not_recorded.test.ts documents, and the Copilot CLI payload is FORMAT-DERIVED from src/hook_adapters.ts (toolName, toolArgs, toolResult.textResultForLlm, sessionId), not a captured Copilot payload.
import * as fs from 'node:fs'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { runAdapter } from '../src/hook_adapters.js'
import { registerHook } from '../src/hook_registry.js'
import type { HookEvent } from '../src/hook_registry.js'
import { postBashHandler } from '../src/hooks_bash_post.js'
import { preReadHandler } from '../src/hooks_read.js'
import { normalizePath, resolveIndexPath } from '../src/paths.js'
import { relayInProcess } from '../src/relay.js'
import { clearModuleCaches } from '../src/reset.js'
import { getFileLineRanges } from '../src/session.js'
import { loadSessionState, saveSessionState } from '../src/session_store.js'
import { nonTempPrefix } from './helpers/non_temp_dir.js'

const LINES = Array.from({ length: 300 }, (_, i) => `export const value${i} = ${i} * 2`)
const BODY = LINES.join('\n')

const dirs: string[] = []

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

function project(): string {
  const root = normalizePath(fs.mkdtempSync(nonTempPrefix('tg-counted-read-')))
  dirs.push(root)
  fs.writeFileSync(path.join(root, 'x.ts'), BODY)
  return root
}

function newSession(): string {
  return `s-counted-read-${process.pid}-${Math.random().toString(36).slice(2)}`
}

type Host = 'claude_code' | 'copilot_cli'

/** Runs the post hook for `command` on the host's payload, as relay.ts would: one load and one save around the call. */
async function post(host: Host, sid: string, cwd: string, command: string, output: string): Promise<void> {
  if (host === 'claude_code') {
    const tool_response = { stdout: output, stderr: '', interrupted: false, isImage: false, noOutputExpected: false }
    const event: HookEvent = { eventName: 'post_tool_use', toolName: 'PowerShell', toolInput: { command }, sessionId: sid, agentId: undefined, raw: { cwd, tool_name: 'PowerShell', tool_input: { command }, tool_response } }
    loadSessionState(sid)
    try {
      await postBashHandler(event)
    } finally {
      saveSessionState(sid)
    }
    return
  }
  // clearModuleCaches() empties the hook registry, so the relay needs its Bash handler registered again.
  registerHook('post_tool_use', postBashHandler, { toolName: 'Bash' })
  const input = JSON.stringify({ sessionId: sid, toolName: 'bash', toolArgs: JSON.stringify({ command }), toolResult: { resultType: 'success', textResultForLlm: output }, cwd })
  await runAdapter('copilot_cli', { event: 'postToolUse', input }, { early: () => 0, relay: (event, payload, harnessWaitMs) => relayInProcess(event, payload, harnessWaitMs) })
}

/** One load, handle and save per hook call, as relay.ts runs it. */
async function asHook<T>(sid: string, handle: () => T | Promise<T>): Promise<T> {
  loadSessionState(sid)
  try {
    return await handle()
  } finally {
    saveSessionState(sid)
  }
}

function booked(sid: string, root: string): number[][] {
  loadSessionState(sid)
  return getFileLineRanges(resolveIndexPath('x.ts', root)).map((r) => [...r])
}

describe.each(['claude_code', 'copilot_cli'] as const)('a counted Get-Content is booked only when it shows lines 1..N (%s)', (host) => {
  it.each([
    ['-TotalCount then Select-Object -Skip', 'Get-Content x.ts -TotalCount 30 | Select-Object -Skip 20'],
    ['-TotalCount then Where-Object', 'Get-Content x.ts -TotalCount 30 | Where-Object { $_ -match "value2" }'],
    ['-TotalCount then Select-String', 'Get-Content x.ts -TotalCount 30 | Select-String value2'],
    ['-TotalCount to a file', 'Get-Content x.ts -TotalCount 30 > out.txt'],
    ['Select-Object -First then -Skip', 'Get-Content x.ts | Select-Object -First 30 | Select-Object -Skip 20'],
    ['Select-Object -First then Select-String', 'Get-Content x.ts | Select-Object -First 30 | Select-String value2'],
  ])('%s books nothing, and a Read of lines 1-10 is not refused', async (_name, command) => {
    clearModuleCaches()
    const root = project()
    const sid = newSession()
    await post(host, sid, root, command, LINES.slice(20, 30).join('\n'))
    expect(booked(sid, root)).toEqual([])
    const later = await asHook(sid, () => preReadHandler({ eventName: 'pre_tool_use', toolName: 'Read', toolInput: { file_path: path.join(root, 'x.ts'), offset: 1, limit: 10 }, sessionId: sid, agentId: undefined, raw: { cwd: root } }))
    expect(later.hookType === 'deny' ? later.message : '').not.toMatch(/already read lines/i)
  })

  it.each([
    ['-TotalCount alone', 'Get-Content x.ts -TotalCount 30'],
    ['-TotalCount then Out-String', 'Get-Content x.ts -TotalCount 30 | Out-String'],
    ['Select-Object -First alone', 'Get-Content x.ts | Select-Object -First 30'],
    ['Select-Object -First then Out-String', 'Get-Content x.ts | Select-Object -First 30 | Out-String'],
  ])('%s is still booked as lines 1..30', async (_name, command) => {
    clearModuleCaches()
    const root = project()
    const sid = newSession()
    await post(host, sid, root, command, LINES.slice(0, 30).join('\n'))
    expect(booked(sid, root)).toEqual([[1, 30]])
  })

  // A pipeline's output that the compound rewrite shortens withholds lines the booking counted, as it does for `head`, so the booking is taken back.
  it.each([
    ['-TotalCount then Out-String', 'Get-Content x.ts -TotalCount 260 | Out-String'],
    ['Select-Object -First then Out-String', 'Get-Content x.ts | Select-Object -First 260 | Out-String'],
  ])('%s whose output is rewritten leaves no range booked', async (_name, command) => {
    clearModuleCaches()
    const root = project()
    const sid = newSession()
    await post(host, sid, root, command, LINES.slice(0, 260).join('\n'))
    expect(booked(sid, root)).toEqual([])
  })
})

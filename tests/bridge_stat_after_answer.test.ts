/** Each in-process bridge call writes its latency row (`stats`, `hook:<event>`) only after the shim's answer is on stdout. Provenance: the order contract is relay.ts's `afterReply` semantics (`relay()` runs its queued work after `answer()`); the payload shapes are what src/bridges/copilot_cli.ts and claudecode.ts parse. Order is asserted by a stdout write logger and a bookkeeping log, never by timing. */

import fs from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'

import { afterAll, describe, expect, it } from 'vitest'

import { CLAUDECODE_HOOK_SCRIPT } from '../src/bridges/claudecode.js'
import { COPILOT_CLI_HOOK_SCRIPT } from '../src/bridges/copilot_cli.js'

const tempDirs: string[] = []

afterAll(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
  }
})

/** A fake sibling `token-goat-hook.mjs`: its `relayInProcess` writes its bookkeeping as relay.ts does, deferred through `afterReply` when the caller passes one and immediately otherwise. */
function fakeHookModule(logPath: string): string {
  return `import fs from 'node:fs'
export function relayInProcess(event, payload, harnessWaitMs, opts) {
  const book = () => { fs.appendFileSync(${JSON.stringify(logPath)}, 'stat\\n') }
  if (opts && opts.afterReply) opts.afterReply(book)
  else book()
  return '{}'
}
`
}

/** Preloaded before the shim so every stdout write appends `answer` to the same log, in call order. */
function stdoutLogger(logPath: string): string {
  return `const fs = require('node:fs')
const write = process.stdout.write.bind(process.stdout)
process.stdout.write = (chunk, ...rest) => {
  fs.appendFileSync(${JSON.stringify(logPath)}, 'answer\\n')
  return write(chunk, ...rest)
}
`
}

/** Run one shim against a fresh directory holding a fake in-process entry; return the order the answer and the stat were logged in. */
function runShim(script: string, argv: (entryPath: string) => string[], input: string): string[] {
  const cwd = fs.mkdtempSync(path.join(tmpdir(), 'tg-stat-after-'))
  tempDirs.push(cwd)
  const logPath = path.join(cwd, 'order.log')
  const entryPath = path.join(cwd, 'fake-entry.js')
  const shimPath = path.join(cwd, 'shim.js')
  const preloadPath = path.join(cwd, 'log-stdout.cjs')
  fs.writeFileSync(entryPath, '', 'utf8')
  fs.writeFileSync(path.join(cwd, 'token-goat-hook.mjs'), fakeHookModule(logPath), 'utf8')
  fs.writeFileSync(preloadPath, stdoutLogger(logPath), 'utf8')
  fs.writeFileSync(shimPath, script, 'utf8')
  spawnSync(process.execPath, ['--require', preloadPath, shimPath, ...argv(entryPath)], { cwd, input, encoding: 'utf8', timeout: 60000 })
  if (!fs.existsSync(logPath)) return []
  return fs.readFileSync(logPath, 'utf8').split('\n').filter((line) => line !== '')
}

describe('in-process bridge stat is written after the answer', () => {
  it('Copilot CLI shim: answer is logged before the stat', () => {
    const order = runShim(
      COPILOT_CLI_HOOK_SCRIPT,
      (entryPath) => ['preToolUse', entryPath],
      JSON.stringify({ sessionId: 'stat-order-copilot', toolName: 'view', toolArgs: {} }),
    )
    expect(order).toEqual(['answer', 'stat'])
  })

  it('Claude Code shim (shared shim_common fragment): answer is logged before the stat', () => {
    const order = runShim(
      CLAUDECODE_HOOK_SCRIPT,
      (entryPath) => ['pre_tool_use', entryPath],
      JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 'stat-order-claude', tool_name: 'Read', tool_input: { file_path: 'x.txt' } }),
    )
    expect(order).toEqual(['answer', 'stat'])
  })
})

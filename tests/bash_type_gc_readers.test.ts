// `type` and `gc` read a file only in PowerShell and cmd; in a posix shell `type` is a builtin that names a command and `gc` is some other program. HAND-DERIVED from each shell's documented command set (bash builtin `type`, PowerShell alias `gc` for Get-Content, cmd `type`); the PowerShell-tool and Bash-tool names are the CAPTURE tool names tests/bash_cd_prefixed_read_session_key.test.ts already uses.

import * as fs from 'node:fs'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { HookEvent } from '../src/hook_registry.js'
import { postBashHandler } from '../src/hooks_bash_post.js'
import { normalizePath, resolveIndexPath } from '../src/paths.js'
import { clearModuleCaches } from '../src/reset.js'
import { wasFileFullyReadThisSession } from '../src/session.js'
import { loadSessionState, saveSessionState } from '../src/session_store.js'
import { nonTempPrefix } from './helpers/non_temp_dir.js'

const BODY = Array.from({ length: 80 }, (_, i) => `export const value${i} = ${i} * 2`).join('\n')
const dirs: string[] = []

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

/** Whether the post hook booked x.ts as fully read after `command` ran under `tool` (and `harness`, when given). */
async function booksRead(command: string, tool: 'Bash' | 'PowerShell', harness?: string): Promise<boolean> {
  clearModuleCaches()
  const root = normalizePath(fs.mkdtempSync(nonTempPrefix('tg-type-gc-')))
  dirs.push(root)
  fs.writeFileSync(path.join(root, 'x.ts'), BODY)
  const sid = `s-type-gc-${process.pid}-${Math.random().toString(36).slice(2)}`
  const raw: Record<string, unknown> = {
    cwd: root,
    tool_name: tool,
    tool_input: { command },
    ...(harness !== undefined ? { _tg_harness: harness } : {}),
    tool_response: { stdout: BODY, stderr: '', interrupted: false, isImage: false, noOutputExpected: false },
  }
  const event: HookEvent = { eventName: 'post_tool_use', toolName: tool, toolInput: { command }, sessionId: sid, agentId: undefined, raw }
  loadSessionState(sid)
  try {
    await postBashHandler(event)
  } finally {
    saveSessionState(sid)
  }
  loadSessionState(sid)
  return wasFileFullyReadThisSession(resolveIndexPath('x.ts', root))
}

describe('type and gc as file readers', () => {
  it('`type x.ts` in a posix call books no read', async () => {
    expect(await booksRead('type x.ts', 'Bash'), 'a posix builtin booked a read').toBe(false)
  })
  it('`gc x.ts` in a posix call books no read', async () => {
    expect(await booksRead('gc x.ts', 'Bash'), 'an unknown posix program booked a read').toBe(false)
  })
  it('control: `cat x.ts` in a posix call books the read', async () => {
    expect(await booksRead('cat x.ts', 'Bash')).toBe(true)
  })
  it('`type x.ts` in a PowerShell call on Claude Code books the read', async () => {
    expect(await booksRead('type x.ts', 'PowerShell')).toBe(true)
  })
  it('`gc x.ts` in a PowerShell call on Claude Code books the read', async () => {
    expect(await booksRead('gc x.ts', 'PowerShell')).toBe(true)
  })
  it.runIf(process.platform === 'win32')('`type x.ts` on Codex and Copilot CLI on Windows books the read', async () => {
    expect(await booksRead('type x.ts', 'Bash', 'codex')).toBe(true)
    expect(await booksRead('gc x.ts', 'Bash', 'copilot_cli')).toBe(true)
  })
  it('`cmd /c type x.ts` books the same in a posix and a PowerShell call', async () => {
    const posix = await booksRead('cmd /c type x.ts', 'Bash')
    const ps = await booksRead('cmd /c type x.ts', 'PowerShell')
    expect(posix).toBe(ps)
  })
})

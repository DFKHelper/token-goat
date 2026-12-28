// Two small hook answers that were wrong: `getReadTarget` named no file for a Read event carrying `path` (only `view` was let use it), and the note that the exact `token-goat read` query already ran stayed true after the file was edited.

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { HookEvent } from '../src/hook_registry.js'
import { getReadTarget } from '../src/hooks_common.js'
import { preBashHandler } from '../src/hooks_bash.js'
import { postBashHandler } from '../src/hooks_bash_post.js'
import { normalizePath } from '../src/paths.js'
import { clearModuleCaches } from '../src/reset.js'

const REPEAT_NOTE = 'You already ran this exact `token-goat read` query'
// HAND-DERIVED: a module whose `foo` the surgical read names.
const LINES = Array.from({ length: 80 }, (_, i) => (i === 0 ? 'export function foo(): number { return 1 }' : `export const value${i} = ${i} * 2`))

const dirs: string[] = []

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

function readEvent(toolName: string, toolInput: Record<string, unknown>): HookEvent {
  return { eventName: 'post_tool_use_failure', toolName, toolInput, sessionId: 's-read-target', agentId: undefined, raw: { cwd: os.tmpdir() } }
}

describe('getReadTarget', () => {
  it('names the file a Read event gives as `path`, as it does for a `view`', () => {
    const abs = path.join(os.tmpdir(), 'tg-read-target', 'a.ts')
    expect(getReadTarget(readEvent('view', { path: abs }))).toBe(path.resolve(abs))
    expect(getReadTarget(readEvent('Read', { path: abs }))).toBe(path.resolve(abs))
  })

  it('prefers `file_path` when both keys are given, and names nothing for a blank or non-string `path`', () => {
    const abs = path.join(os.tmpdir(), 'tg-read-target', 'a.ts')
    const other = path.join(os.tmpdir(), 'tg-read-target', 'b.ts')
    expect(getReadTarget(readEvent('Read', { file_path: abs, path: other }))).toBe(path.resolve(abs))
    expect(getReadTarget(readEvent('Read', { path: '' }))).toBeUndefined()
    expect(getReadTarget(readEvent('Read', { path: 7 }))).toBeUndefined()
  })
})

function bashEvent(cwd: string, command: string, eventName: 'pre_tool_use' | 'post_tool_use', stdout = ''): HookEvent {
  const raw: Record<string, unknown> = { cwd, tool_name: 'Bash', tool_input: { command } }
  if (eventName === 'post_tool_use') raw['tool_response'] = { stdout, stderr: '', interrupted: false, isImage: false, noOutputExpected: false }
  return { eventName, toolName: 'Bash', toolInput: { command }, sessionId: 's-cli-repeat', agentId: undefined, raw }
}

async function pre(root: string, command: string): Promise<string> {
  const out = await preBashHandler(bashEvent(root, command, 'pre_tool_use'))
  return out.hookType === 'context' ? out.context : ''
}

describe('the note that a `token-goat read` query already ran', () => {
  // The note is shown once per session, so each case starts its own.
  async function afterFirstRun(edit: boolean): Promise<string> {
    clearModuleCaches()
    const root = normalizePath(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cli-repeat-')))
    dirs.push(root)
    const file = path.join(root, 'x.ts')
    fs.writeFileSync(file, LINES.join('\n'))
    const command = 'token-goat read x.ts::foo'
    await postBashHandler(bashEvent(root, command, 'post_tool_use', LINES[0]))
    if (edit) fs.writeFileSync(file, LINES.join('\n') + '\nexport const added = 1\n')
    return pre(root, command)
  }

  it('is given for an unchanged file', async () => {
    expect(await afterFirstRun(false)).toContain(REPEAT_NOTE)
  })

  it('is withdrawn once the file was edited since the first run', async () => {
    expect(await afterFirstRun(true)).not.toContain(REPEAT_NOTE)
  })
})

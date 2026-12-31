import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { HookEvent } from '../src/hook_registry.js'
import { preBashHandler } from '../src/hooks_bash.js'
import { postBashHandler } from '../src/hooks_bash_post.js'
import { normalizePath } from '../src/paths.js'
import { getFileLineRanges } from '../src/session.js'
import { loadSessionState, saveSessionState } from '../src/session_store.js'
import { POSIX_SH } from './helpers/shell_argv.js'
import { nonTempPrefix } from './helpers/non_temp_dir.js'

const LINES = Array.from({ length: 300 }, (_, i) => `export const value${i} = ${i} * 2`)
const dirs: string[] = []

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

function project(): string {
  const root = normalizePath(fs.mkdtempSync(nonTempPrefix('tg-pipe-stage-')))
  dirs.push(root)
  fs.writeFileSync(path.join(root, 'sample.ts'), LINES.join('\n'))
  return root
}

function newSession(): string {
  return `s-pipe-stage-${process.pid}-${Math.random().toString(36).slice(2)}`
}

/** One load and save per hook call, as relay.ts runs it, so the record must survive the store's merge. */
async function asHook<T>(sid: string, handle: () => T | Promise<T>): Promise<T> {
  loadSessionState(sid)
  try {
    return await handle()
  } finally {
    saveSessionState(sid)
  }
}

function bashEvent(sid: string, cwd: string, command: string, eventName: 'pre_tool_use' | 'post_tool_use', response: Record<string, unknown> = {}): HookEvent {
  const raw: Record<string, unknown> = { cwd, tool_name: 'Bash', tool_input: { command } }
  if (eventName === 'post_tool_use') raw['tool_response'] = response
  return { eventName, toolName: 'Bash', toolInput: { command }, sessionId: sid, agentId: undefined, raw }
}

/** Claude Code's PostToolUse envelope for a call that exited 0, with the stdout the model was shown. */
function shown(stdout: string): Record<string, unknown> {
  return { stdout, stderr: '', interrupted: false, isImage: false, noOutputExpected: false }
}

async function runBash(sid: string, cwd: string, command: string, stdout: string): Promise<void> {
  await asHook(sid, () => preBashHandler(bashEvent(sid, cwd, command, 'pre_tool_use')))
  await asHook(sid, () => postBashHandler(bashEvent(sid, cwd, command, 'post_tool_use', shown(stdout))))
}

async function preHookType(sid: string, cwd: string, command: string): Promise<string> {
  const out = await asHook(sid, () => preBashHandler(bashEvent(sid, cwd, command, 'pre_tool_use')))
  return out.hookType
}

const FIRST_THREE = LINES.slice(0, 3).join('\n')
const FIRST_160 = LINES.slice(0, 160).join('\n')
const LATER_RANGE = "sed -n '118,159p' sample.ts"

describe('a pipe stage that can drop or rewrite lines books nothing from the read before it', () => {
  it.each([
    ['head -3', "sed -n '1,160p' sample.ts | head -3", FIRST_THREE],
    ['tail -3', "sed -n '1,160p' sample.ts | tail -3", LINES.slice(157, 160).join('\n')],
    ['cut -c1-20', "sed -n '1,160p' sample.ts | cut -c1-20", LINES.slice(0, 160).map((l) => l.slice(0, 20)).join('\n')],
    ['fold -w 160', "sed -n '1,160p' sample.ts | fold -w 160", FIRST_160],
  ])('then a read of lines 118-159 after `%s` is not refused', async (_label, command, stdout) => {
    const cwd = project()
    const sid = newSession()
    await runBash(sid, cwd, command, stdout)
    expect(await preHookType(sid, cwd, LATER_RANGE)).toBe('pass')
  })
})

describe('a read whose output reaches the model whole keeps its booking', () => {
  it('a plain sed read of lines 1-160 still refuses a later read of 118-159', async () => {
    const cwd = project()
    const sid = newSession()
    await runBash(sid, cwd, "sed -n '1,160p' sample.ts", FIRST_160)
    expect(await preHookType(sid, cwd, LATER_RANGE)).not.toBe('pass')
  })

  it('a bare cat after the sed read passes every line, so the booking stands', async () => {
    const cwd = project()
    const sid = newSession()
    await runBash(sid, cwd, "sed -n '1,160p' sample.ts | cat", FIRST_160)
    expect(await preHookType(sid, cwd, LATER_RANGE)).not.toBe('pass')
  })
})

describe('a read whose lines never reached the model books nothing', () => {
  // HAND-DERIVED: the 300 lines of sample.ts are the stdout of a two-sed compound; the output is what a shell would print, not an extractor's view.
  it('a redirect to a file leaves no booking, so the later read passes', async () => {
    const cwd = project()
    const sid = newSession()
    await runBash(sid, cwd, "sed -n '1,160p' sample.ts > copy.txt", '')
    expect(await preHookType(sid, cwd, LATER_RANGE)).toBe('pass')
  })

  it('a compound the compressor rewrites books only what the rewrite shows', async () => {
    const cwd = project()
    const sid = newSession()
    const big = Array.from({ length: 4000 }, (_, i) => `export const value${i} = ${i} * 2 // padding so the output is long enough to compress`)
    fs.writeFileSync(path.join(cwd, 'big.ts'), big.join('\n'))
    fs.writeFileSync(path.join(cwd, 'other.ts'), big.join('\n'))
    const command = "sed -n '1,2000p' big.ts && sed -n '1,2000p' other.ts"
    await asHook(sid, () => preBashHandler(bashEvent(sid, cwd, command, 'pre_tool_use')))
    const post = await asHook(sid, () => postBashHandler(bashEvent(sid, cwd, command, 'post_tool_use', shown(big.join('\n')))))
    expect(post.hookType).not.toBe('pass')
    expect(await preHookType(sid, cwd, "sed -n '60,90p' big.ts")).toBe('pass')
  })
})

describe('every line a shell read books is in the output a real shell printed', () => {
  // HAND-DERIVED: the printed output comes from running each command in the real POSIX shell on a ten-line file, not from an extractor.
  const readers = ["sed -n '2,6p' f.txt", "head -n 4 f.txt", "tail -n 3 f.txt", "cat f.txt"]
  const stages = ['', ' | head -n 2', ' | tail -n 2', ' | grep 3', ' | cut -c1-6', ' | wc -l', ' > out.txt', ' | cat', ' | sed -n 2,3p']
  const table = readers.flatMap((r) => stages.map((s) => [r + s] as const))

  it('has a POSIX shell to run them in', () => {
    expect(POSIX_SH).not.toBeNull()
  })

  it.each(table)('%s', async (command) => {
    const root = normalizePath(fs.mkdtempSync(nonTempPrefix('tg-pipe-prop-')))
    dirs.push(root)
    const file = path.join(root, 'f.txt')
    fs.writeFileSync(file, Array.from({ length: 10 }, (_, i) => `line-${i + 1}`).join('\n') + '\n')
    const run = spawnSync(POSIX_SH ?? 'sh', ['-c', command], { cwd: root, encoding: 'utf-8', timeout: 20_000 })
    expect(run.error).toBeUndefined()
    const sid = newSession()
    await runBash(sid, root, command, run.stdout)
    const printed = new Set(run.stdout.split('\n'))
    for (const [start, end] of getFileLineRanges(normalizePath(file))) {
      for (let n = start; n <= end; n++) expect(printed.has(`line-${n}`), `line ${n} booked by \`${command}\``).toBe(true)
    }
  })
})

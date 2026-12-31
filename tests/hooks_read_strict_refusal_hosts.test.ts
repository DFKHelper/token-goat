import * as fs from 'node:fs'
import * as path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { translateCopilotPayload } from '../src/bridges/copilot_cli.js'
import { invalidateConfigCache, saveConfig } from '../src/config.js'
import { defaultConfig } from '../src/config_defaults.js'
import type { HookEvent } from '../src/hook_registry.js'
import { postReadHandler } from '../src/hooks_read_post.js'
import { loadTreeSitterFold } from '../src/tree_sitter_fold.js'
import { normalizePath } from '../src/paths.js'
import { loadSessionState, saveSessionState } from '../src/session_store.js'
import type { HookOutput } from '../src/types.js'
import { preReadHandler } from './helpers/delivered_pre_read.js'

const DEEP_DIR = 'Wt9Mp4Qz7Xc2Lk5Vn8Rd3Ju6'
const FILE_NAME = 'GUIDE.ts'
// 5000 numbered lines: over the large-file bound, so a repeat whole Read is refused (the same shape as hooks_read.test.ts's repeat-read control).
const CONTENT = Array.from({ length: 5000 }, (_, i) => `export const value${i} = ${i}`).join('\n') + '\n'

let scratchRoot: string
let file: string
let savedOverride: string | undefined

function setStrict(strict: boolean): void {
  const cfg = defaultConfig()
  cfg.redaction.strict = strict
  // The recent-read guard would pass a repeat read before the refusal this test pins; zero turns it off here.
  cfg.hints.protect_recent_reads = 0
  saveConfig(cfg)
  invalidateConfigCache()
}

function asHost(name: string): void {
  process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = name
}

function newSession(): string {
  return `s-strict-refusal-${process.pid}-${Math.random().toString(36).slice(2)}`
}

async function asHook<T>(sid: string, handle: () => T | Promise<T>): Promise<T> {
  loadSessionState(sid)
  try {
    return await handle()
  } finally {
    saveSessionState(sid)
  }
}

function shownText(out: HookOutput): string {
  if (out.hookType === 'deny') return out.message
  return out.hookType === 'context' ? out.context : ''
}

function claudeCodePre(sid: string, target: string): HookEvent {
  const toolInput = { file_path: target }
  const raw: Record<string, unknown> = { tool_name: 'Read', tool_input: toolInput, cwd: process.cwd(), _tg_harness: 'claudecode' }
  return { eventName: 'pre_tool_use', toolName: 'Read', toolInput, sessionId: sid, agentId: undefined, raw }
}

/** A Copilot CLI `view`, translated the way the bridge does. */
function copilotPre(sid: string, target: string): HookEvent {
  const translated = translateCopilotPayload({ event: 'preToolUse', tool_name: 'view', tool_input: { path: target } })
  const toolInput = { ...translated.tool_input }
  const raw: Record<string, unknown> = { tool_name: 'Read', tool_input: toolInput, cwd: process.cwd(), _tg_harness: 'copilot_cli' }
  return { eventName: 'pre_tool_use', toolName: 'Read', toolInput, sessionId: sid, agentId: undefined, raw }
}

beforeAll(async () => {
  // The PostToolUse fold of a .ts body needs its tree-sitter grammar loaded first, as hooks_read.test.ts does.
  await loadTreeSitterFold()
  savedOverride = process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
  const scratch = path.join(process.cwd(), '.scratch')
  fs.mkdirSync(scratch, { recursive: true })
  scratchRoot = normalizePath(fs.mkdtempSync(path.join(scratch, 'tg-strict-refusal-hook-')))
  fs.mkdirSync(path.join(scratchRoot, DEEP_DIR), { recursive: true })
  file = normalizePath(path.join(scratchRoot, DEEP_DIR, FILE_NAME))
  fs.writeFileSync(file, CONTENT)
  setStrict(true)
})

afterAll(() => {
  setStrict(false)
  if (savedOverride === undefined) delete process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
  else process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = savedOverride
  fs.rmSync(scratchRoot, { recursive: true, force: true })
})

/** The PostToolUse event for the Read the host just ran: its output rides in the canonical `tool_response` field. */
function postFor(sid: string): HookEvent {
  const raw: Record<string, unknown> = { tool_name: 'Read', tool_input: { file_path: file }, tool_response: CONTENT, cwd: process.cwd() }
  return { eventName: 'post_tool_use', toolName: 'Read', toolInput: { file_path: file }, sessionId: sid, agentId: undefined, raw }
}

const HOSTS: Array<{ name: string; harness: string; preFor: (sid: string) => HookEvent }> = [
  { name: 'Claude Code', harness: 'claudecode', preFor: (sid) => claudeCodePre(sid, file) },
  { name: 'Copilot CLI', harness: 'copilot_cli', preFor: (sid) => copilotPre(sid, file) },
]

describe('a repeat whole read refused under redaction.strict names the file path whole', () => {
  for (const host of HOSTS) {
    it(`${host.name}: the refusal carries the full deep path`, async () => {
      asHost(host.harness)
      const sid = newSession()
      const first = await asHook(sid, () => preReadHandler(host.preFor(sid)))
      expect(first.hookType).not.toBe('deny')
      // The host runs the Read and reports its output to PostToolUse, which is what makes a second whole Read a repeat.
      await asHook(sid, () => postReadHandler(postFor(sid)))
      const again = await asHook(sid, () => preReadHandler(host.preFor(sid)))
      // Under strict the repeat whole Read gets a hint naming the file by a ranged command, not a deny; that path must stay whole.
      expect(shownText(again)).toContain(`${DEEP_DIR}/${FILE_NAME}`)
    })
  }
})

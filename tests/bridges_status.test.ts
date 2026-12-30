import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import type * as NodeOs from 'node:os'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// vi.mock is hoisted -- wrap homedir (delegating to the real implementation by default) so the installCodex/installGrok cross-check tests below can point `~` at an isolated temp dir instead of touching the real `~/.codex/` / `~/.grok/` (mirrors the pattern in install_codex.test.ts / install_grok.test.ts).
vi.mock('node:os', async (importOriginal) => {
  const original = await importOriginal<typeof NodeOs>()
  return {
    ...original,
    homedir: vi.fn((...args: Parameters<typeof original.homedir>) => original.homedir(...args)),
  }
})

import * as os from 'node:os'

import { transformSync } from 'esbuild'
import { parse } from 'smol-toml'

import { installCodex, codexConfigPath } from '../src/bridges/codex_install.js'
import { installGrok, grokConfigPath } from '../src/bridges/grok_install.js'
import { installHooks, settingsPath } from '../src/install.js'
import { HOOK_EVENTS, type HookEventName } from '../src/types.js'
import {
  BRIDGE_CAPABILITY_MATRIX,
  bridgesStatusToJson,
  formatBridgesStatus,
  type BridgeCapabilityRow,
} from '../src/bridges_status.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.join(HERE, '..')

function rowFor(harness: string): BridgeCapabilityRow {
  const row = BRIDGE_CAPABILITY_MATRIX.find((r) => r.harness === harness)
  if (row === undefined) throw new Error(`no matrix row for ${harness}`)
  return row
}

describe('BRIDGE_CAPABILITY_MATRIX (static data)', () => {
  it('covers exactly the real bridge modules -- includes hermes (install-writer in bridges/hermes_install.ts) and excludes generic (fallback, not a harness)', () => {
    const harnesses = BRIDGE_CAPABILITY_MATRIX.map((r) => r.harness).sort()
    expect(harnesses).toEqual(
      ['antigravity', 'claudecode', 'codex', 'copilot_cli', 'gemini', 'grok', 'hermes', 'kimi', 'openclaw', 'opencode', 'pi', 'qwen', 'visualstudio', 'vscode'].sort(),
    )
    expect(harnesses).not.toContain('generic')
  })

  it('the hermes row wires exactly the three events Hermes shell hooks map', () => {
    expect([...rowFor('hermes').implemented].sort()).toEqual(['post_tool_use', 'pre_tool_use', 'user_prompt_submit'])
  })

  it('every row is internally consistent: implemented is a subset of HOOK_EVENTS, and every reasons entry only cites events NOT in implemented', () => {
    for (const row of BRIDGE_CAPABILITY_MATRIX) {
      for (const event of row.implemented) {
        expect(HOOK_EVENTS as readonly string[]).toContain(event)
      }
      const reasonEvents = row.reasons.flatMap((r) => r.events)
      // No duplicate reason coverage for the same event within one row.
      expect(new Set(reasonEvents).size).toBe(reasonEvents.length)
      for (const event of reasonEvents) {
        expect(row.implemented.has(event)).toBe(false)
      }
    }
  })

  it('every event NOT implemented by a row has a documented reason (no silent unexplained gap)', () => {
    for (const row of BRIDGE_CAPABILITY_MATRIX) {
      const explained = new Set(row.reasons.flatMap((r) => r.events))
      for (const event of HOOK_EVENTS) {
        if (row.implemented.has(event)) continue
        expect(explained.has(event), `${row.harness} is missing ${event} with no documented reason`).toBe(true)
      }
    }
  })

  it('claudecode and codex wire the identical event set aside from post_compact and post_tool_use_failure (regression: codex used to be missing pre_compact/user_prompt_submit/subagent_stop -- feature-queue #307 Part B fix; session_start is wired for Codex since its SessionStart hook accepts additionalContext, post_compact is claudecode-only because no other harness has been shown to have a PostCompact-equivalent event, and post_tool_use_failure is wired for Claude Code because its PostToolUseFailure event was captured on 2.1.281)', () => {
    const claudecode = rowFor('claudecode')
    const codex = rowFor('codex')
    const codexPlusClaudecodeOnly = new Set([...codex.implemented, 'post_compact' as const, 'post_tool_use_failure' as const])
    expect([...codexPlusClaudecodeOnly].sort()).toEqual([...claudecode.implemented].sort())
    expect(codex.implemented.has('pre_compact')).toBe(true)
    expect(codex.implemented.has('user_prompt_submit')).toBe(true)
    expect(codex.implemented.has('subagent_stop')).toBe(true)
    expect(codex.implemented.has('session_start')).toBe(true)
    expect(codex.implemented.has('post_compact')).toBe(false)
    expect(claudecode.implemented.has('session_start')).toBe(true)
    expect(claudecode.implemented.has('post_compact')).toBe(true)
    expect(claudecode.implemented.has('post_tool_use_failure')).toBe(true)
    expect(codex.implemented.has('post_tool_use_failure')).toBe(false)
  })

  it("notification is implemented by zero rows, matching the codebase-wide absence of any registerHook('notification', ...) call site", () => {
    for (const row of BRIDGE_CAPABILITY_MATRIX) {
      expect(row.implemented.has('notification')).toBe(false)
    }
    // Exclude bridges_status.ts itself -- its own docstring describes this absence using the same `registerHook('notification'|'stop', ...)` text, which would otherwise false-positive as a real call site.
    const src = fs.readdirSync(path.join(REPO_ROOT, 'src')).filter((f) => f.endsWith('.ts') && f !== 'bridges_status.ts')
    let hits = 0
    for (const file of src) {
      const text = fs.readFileSync(path.join(REPO_ROOT, 'src', file), 'utf8')
      if (/registerHook\(\s*'notification'/.test(text)) hits++
    }
    expect(hits).toBe(0)
  })

  it('stop has exactly one registerHook call site, the lazy entry for the unverified-work advisory in hooks_verification.ts', () => {
    const src = fs.readdirSync(path.join(REPO_ROOT, 'src')).filter((f) => f.endsWith('.ts'))
    const sites = src.filter((file) => /registerHook\(\s*'stop'/.test(fs.readFileSync(path.join(REPO_ROOT, 'src', file), 'utf8')))
    expect(sites).toEqual(['hooks_verification.ts'])
  })

  it('claudecode and codex install the stop hook; copilot_cli and vscode list it as unsupported with a reason, and no other bridge claims it', () => {
    const implementers = BRIDGE_CAPABILITY_MATRIX.filter((r) => r.implemented.has('stop')).map((r) => r.harness)
    expect(implementers.sort()).toEqual(['claudecode', 'codex'])
  })
})

describe('bridgesStatusToJson', () => {
  it('produces one entry per row with a boolean per HOOK_EVENTS and reasons keyed by event name', () => {
    const json = bridgesStatusToJson(BRIDGE_CAPABILITY_MATRIX)
    expect(json).toHaveLength(BRIDGE_CAPABILITY_MATRIX.length)

    const claudecode = json.find((r) => r.harness === 'claudecode')
    expect(claudecode).toBeDefined()
    expect(claudecode?.events.pre_tool_use).toBe(true)
    expect(claudecode?.events.notification).toBe(false)
    expect(claudecode?.reasons['notification']).toMatch(/no registered server-side handler/)
    // Every HOOK_EVENTS key present, none extra.
    expect(Object.keys(claudecode?.events ?? {}).sort()).toEqual([...HOOK_EVENTS].sort())

    const gemini = json.find((r) => r.harness === 'gemini')
    expect(gemini?.events.pre_compact).toBe(true)
    expect(gemini?.events.subagent_stop).toBe(false)
    expect(gemini?.reasons['subagent_stop']).toMatch(/BeforeTool\/AfterTool\/PreCompress/)
  })

  it('round-trips through JSON.stringify/parse without losing any event or reason', () => {
    const json = JSON.parse(JSON.stringify(bridgesStatusToJson(BRIDGE_CAPABILITY_MATRIX))) as Array<{
      harness: string
      events: Record<HookEventName, boolean>
      reasons: Record<string, string>
    }>
    expect(json.length).toBe(BRIDGE_CAPABILITY_MATRIX.length)
    for (const row of json) {
      expect(Object.keys(row.events).sort()).toEqual([...HOOK_EVENTS].sort())
    }
  })
})

describe('formatBridgesStatus', () => {
  it('renders a header, one row per bridge with its harness name, and a documented-gaps legend', () => {
    const text = formatBridgesStatus(BRIDGE_CAPABILITY_MATRIX)
    expect(text).toContain('parity matrix')
    for (const event of HOOK_EVENTS) {
      expect(text).toContain(event)
    }
    for (const row of BRIDGE_CAPABILITY_MATRIX) {
      expect(text).toContain(row.harness)
    }
    expect(text).toContain('## Documented gaps')
    expect(text).toContain('opencode')
    expect(text).toMatch(/opencode:.*tool\.execute\.before/)
  })

  it('shows a 9/11 score for claudecode, 8/11 for copilot_cli, 7/11 for codex, 6/11 for kimi, vscode, 6/11 for qwen, 5/11 for grok, 4/11 for gemini, 3/11 for opencode/openclaw/pi, 2/11 for antigravity', () => {
    const text = formatBridgesStatus(BRIDGE_CAPABILITY_MATRIX)
    // copilot_cli and claudecode both wire post_tool_use_failure, their own event on both harnesses. claudecode reaches the stop handler through its settings.json Stop entry, while copilot_cli drops the advisory (STOP_CONTEXT_DROPPED) and lists stop as unsupported; claudecode's edge is post_compact, which no other harness has a confirmed equivalent event for. subagent_start is wired only on copilot_cli and vscode, the two harnesses whose subagent-start hook was shown to deliver the briefing into the subagent.
    expect(text).toMatch(/copilot_cli\s+.*\s8\/11/)
    expect(text).toMatch(/claudecode\s+.*\s9\/11/)
    expect(text).toMatch(/kimi\s+.*\s6\/11/)
    expect(text).toMatch(/vscode\s+.*\s6\/11/)
    expect(text).toMatch(/codex\s+.*\s7\/11/)
    // gemini and qwen each gained session_start, which is why qwen reads 6 and gemini 4.
    expect(text).toMatch(/grok\s+.*\s5\/11/)
    expect(text).toMatch(/qwen\s+.*\s6\/11/)
    expect(text).toMatch(/gemini\s+.*\s4\/11/)
    for (const harness of ['opencode', 'openclaw', 'pi']) {
      expect(text).toMatch(new RegExp(`${harness}\\s+.*\\s3\\/11`))
    }
    // antigravity wires only PreToolUse and PostToolUse: agy documents no session-start, compact or subagent event to map the rest onto.
    expect(text).toMatch(/antigravity\s+.*\s2\/11/)
  })
})

// A registration names an event in code, so a leftover comment (a docstring, a stale note) must not satisfy the check: esbuild drops every comment and keeps strings and template literals byte for byte. Quotes come back normalised to double quotes.
function codeOnly(file: string): string {
  return transformSync(fs.readFileSync(path.join(REPO_ROOT, 'src', 'bridges', file), 'utf8'), { loader: 'ts', legalComments: 'none' }).code
}

describe('drift guard: matrix reasons stay grounded in the real bridge source', () => {
  it('codeOnly drops a comment but keeps the same words in code', () => {
    const out = transformSync('// before_tool_call\nconst a = "before_tool_call"\n', { loader: 'ts' }).code
    expect(out.match(/before_tool_call/g)).toHaveLength(1)
  })

  it("gemini's documented gap phrase still appears in gemini_install.ts", () => {
    const text = codeOnly('gemini_install.ts')
    expect(text).toContain('["BeforeTool", "AfterTool", "PreCompress", "SessionStart"]')
  })

  it("opencode's documented gap phrase still appears in opencode.ts", () => {
    const text = codeOnly('opencode.ts')
    // The plugin body is a template literal, so a comment inside it survives codeOnly: the registration itself (a quoted key followed by a colon) is what is asserted.
    expect(text).toMatch(/"tool\.execute\.before"\s*:/)
    expect(text).toMatch(/"tool\.execute\.after"\s*:/)
    expect(text).toMatch(/"experimental\.session\.compacting"\s*:/)
  })

  it("openclaw's documented gap phrase still appears in openclaw.ts", () => {
    const text = codeOnly('openclaw.ts')
    expect(text).toMatch(/api\.on\("before_tool_call"/)
    expect(text).toMatch(/api\.on\("after_tool_call"/)
    expect(text).toMatch(/api\.on\("before_compaction"/)
  })

  it("pi's documented gap phrase still appears in pi.ts", () => {
    const text = codeOnly('pi.ts')
    expect(text).toMatch(/pi\.on\("session_start"/)
    expect(text).toMatch(/pi\.on\("tool_call"/)
    expect(text).toMatch(/pi\.on\("session_before_compact"/)
  })

  it("copilot_cli's documented unimplemented-notification note still appears in copilot_cli.ts", () => {
    const text = fs.readFileSync(path.join(REPO_ROOT, 'src', 'bridges', 'copilot_cli.ts'), 'utf8')
    expect(text).toContain('notification')
    expect(text).toContain('is left unimplemented')
    expect(text).toContain('rather than guessed at')
  })

  it("qwen's documented unimplemented-notification note still appears in qwen_install.ts", () => {
    const text = fs.readFileSync(path.join(REPO_ROOT, 'src', 'bridges', 'qwen_install.ts'), 'utf8')
    expect(text).toContain('Notification')
    expect(text).toContain('is left')
    expect(text).toContain('unimplemented rather than guessed at')
  })
})

describe('drift guard: real installer output matches the matrix (codex, grok, claudecode)', () => {
  let TMP: string

  beforeEach(() => {
    TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-bridges-status-drift-'))
    const homedirMock = os.homedir as unknown as ReturnType<typeof vi.fn>
    homedirMock.mockReturnValue(path.join(TMP, 'home'))
  })

  afterEach(() => {
    fs.rmSync(TMP, { recursive: true, force: true })
  })

  it('installCodex wires exactly the events the codex matrix row claims', () => {
    installCodex()
    const config = parse(fs.readFileSync(codexConfigPath(), 'utf8')) as { hooks?: Record<string, unknown[]> }
    const wiredEvents = new Set(Object.keys(config.hooks ?? {}).filter((k) => (config.hooks?.[k]?.length ?? 0) > 0))

    // Codex's config.toml uses PascalCase event keys; translate to the internal snake_case names the matrix keys on (mirrors CODEX_EVENT_ARG/CODEX_GLOBAL_EVENT_ARG).
    const PASCAL_TO_SNAKE: Record<string, HookEventName> = {
      PreToolUse: 'pre_tool_use',
      PostToolUse: 'post_tool_use',
      PreCompact: 'pre_compact',
      UserPromptSubmit: 'user_prompt_submit',
      Stop: 'stop',
      SubagentStop: 'subagent_stop',
      SessionStart: 'session_start',
    }
    const actual = new Set([...wiredEvents].map((k) => PASCAL_TO_SNAKE[k]).filter((v): v is HookEventName => v !== undefined))
    expect(actual).toEqual(rowFor('codex').implemented)
  })

  it('installGrok wires exactly the events the grok matrix row claims', () => {
    installGrok()
    const config = JSON.parse(fs.readFileSync(grokConfigPath(), 'utf8')) as { hooks?: Record<string, unknown[]> }
    const wiredEvents = new Set(Object.keys(config.hooks ?? {}).filter((k) => (config.hooks?.[k]?.length ?? 0) > 0))

    const PASCAL_TO_SNAKE: Record<string, HookEventName> = {
      PreToolUse: 'pre_tool_use',
      PostToolUse: 'post_tool_use',
      PreCompact: 'pre_compact',
      UserPromptSubmit: 'user_prompt_submit',
      SubagentStop: 'subagent_stop',
    }
    const actual = new Set([...wiredEvents].map((k) => PASCAL_TO_SNAKE[k]).filter((v): v is HookEventName => v !== undefined))
    expect(actual).toEqual(rowFor('grok').implemented)
  })

  it('installHooks wires exactly the events the claudecode matrix row claims', () => {
    installHooks('user')
    const settings = JSON.parse(fs.readFileSync(settingsPath('user'), 'utf8')) as { hooks?: Record<string, unknown[]> }
    const wiredEvents = new Set(Object.keys(settings.hooks ?? {}).filter((k) => (settings.hooks?.[k]?.length ?? 0) > 0))

    // PascalCase settings.json keys to the internal names, as Claude Code spells them on the hook wire.
    const PASCAL_TO_SNAKE: Record<string, HookEventName> = {
      PreToolUse: 'pre_tool_use',
      PostToolUse: 'post_tool_use',
      PostToolUseFailure: 'post_tool_use_failure',
      PreCompact: 'pre_compact',
      PostCompact: 'post_compact',
      UserPromptSubmit: 'user_prompt_submit',
      Stop: 'stop',
      SubagentStop: 'subagent_stop',
      SessionStart: 'session_start',
    }
    expect([...wiredEvents].filter((k) => PASCAL_TO_SNAKE[k] === undefined)).toEqual([])
    const actual = new Set([...wiredEvents].map((k) => PASCAL_TO_SNAKE[k]).filter((v): v is HookEventName => v !== undefined))
    expect(actual).toEqual(rowFor('claudecode').implemented)
  })
})

// Gemini CLI hook lines name their host: detectHarness() knows Gemini only through an API key variable, which a user signed in with a Google account never sets, so the line carries `--harness gemini` as the Qwen line carries `--harness qwen`. HAND-DERIVED: the expected shapes follow the Qwen precedent in src/bridges/qwen_install.ts; the answer shape is Gemini BeforeTool's `{decision, reason}` from https://github.com/google-gemini/gemini-cli/blob/main/docs/hooks/reference.md (FORMAT-DERIVED, see tests/relay.test.ts's Gemini deny suite).
import { EventEmitter } from 'node:events'
import * as fs from 'node:fs'
import * as path from 'node:path'

import type * as NodeOs from 'node:os'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:os', async (importOriginal) => {
  const original = await importOriginal<typeof NodeOs>()
  return {
    ...original,
    homedir: vi.fn((...args: Parameters<typeof original.homedir>) => original.homedir(...args)),
  }
})

import * as os from 'node:os'

import { geminiSettingsPath, installGemini, isGeminiInstalled, uninstallGemini } from '../src/bridges/gemini_install.js'
import { registerHook } from '../src/hook_registry.js'
import { relay } from '../src/relay.js'
import { HARNESS_DETECTION_ENV_KEYS } from './helpers/harness-env.js'
import { pinInstalledEntry } from './helpers/installed_entry.js'

let probeMessage = ''
registerHook('pre_tool_use', () => ({ hookType: 'deny', message: probeMessage }), { toolName: 'GeminiHostProbe' })

const FLAG = ' --harness gemini'
const HOOK_ARG = /(hook (?:pre_tool_use|post_tool_use|pre_compact|session_start))/g

let TMP: string
let restoreEntry: () => void

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-gemini-host-'))
  ;(os.homedir as unknown as ReturnType<typeof vi.fn>).mockReturnValue(TMP)
  restoreEntry = pinInstalledEntry(TMP)
})

afterEach(() => {
  restoreEntry()
  fs.rmSync(TMP, { recursive: true, force: true })
})

function settingsText(): string {
  return fs.readFileSync(geminiSettingsPath(), 'utf8')
}

function ownCommands(): string[] {
  if (!fs.existsSync(geminiSettingsPath())) return []
  const settings = JSON.parse(settingsText()) as { hooks?: Record<string, Array<{ hooks?: Array<{ command: string }> }>> }
  return Object.values(settings.hooks ?? {}).flatMap((groups) => groups.flatMap((g) => (g.hooks ?? []).map((h) => h.command)))
}

describe('Gemini hook command names its host', () => {
  it('writes --harness gemini on every hook line, one per event', () => {
    installGemini()
    const commands = ownCommands()
    expect(commands.length).toBeGreaterThanOrEqual(3)
    for (const command of commands) expect(command, command).toContain(`hook`)
    // One literal list, so a new Gemini event has to be added here by hand; the installer's own list is not exported.
    const expectedEvents = ['pre_tool_use', 'post_tool_use', 'pre_compact', 'session_start']
    const seen = new Set(commands.map((c) => /hook (\w+) --harness gemini/.exec(c)?.[1]))
    expect([...seen].sort()).toEqual(expectedEvents.slice().sort())
  })

  it('replaces the old line without the flag on a reinstall, leaving one entry each', () => {
    installGemini()
    const before = ownCommands().length
    // Drop the flag from the written lines: the shape older builds wrote.
    fs.writeFileSync(geminiSettingsPath(), settingsText().split(FLAG).join(''))
    expect(ownCommands().every((c) => !c.includes('--harness'))).toBe(true)
    const result = installGemini()
    expect(result.alreadyInstalled).toBe(false)
    const commands = ownCommands()
    expect(commands).toHaveLength(before)
    for (const command of commands) expect(command).toContain(FLAG.trim())
  })

  it('uninstall removes the line with the flag and the line without it', () => {
    installGemini()
    // Old form first, then the new form written by hand over a fresh install.
    fs.writeFileSync(geminiSettingsPath(), settingsText().split(FLAG).join(''))
    expect(ownCommands().length).toBeGreaterThan(0)
    expect(uninstallGemini()).toBe(true)
    expect(isGeminiInstalled()).toBe(false)
    expect(ownCommands()).toEqual([])
    installGemini()
    fs.writeFileSync(geminiSettingsPath(), settingsText().replace(HOOK_ARG, '$1' + FLAG).split(FLAG + FLAG).join(FLAG))
    expect(ownCommands().every((c) => c.includes(FLAG.trim()))).toBe(true)
    expect(uninstallGemini()).toBe(true)
    expect(isGeminiInstalled()).toBe(false)
    expect(ownCommands()).toEqual([])
  })

  it('does not take a same-shape line of another tool for its own', () => {
    fs.mkdirSync(path.dirname(geminiSettingsPath()), { recursive: true })
    const foreign = '"C:/some/other/node.exe" "C:/some/other/tool.js" hook pre_tool_use --harness gemini'
    fs.writeFileSync(geminiSettingsPath(), JSON.stringify({ hooks: { BeforeTool: [{ hooks: [{ type: 'command', command: foreign }] }] } }))
    expect(isGeminiInstalled()).toBe(false)
    uninstallGemini()
    expect(ownCommands()).toEqual([foreign])
  })
})

describe('a Gemini hook line reaches the handler with no key variable, or with another vendor key', () => {
  const saved: Record<string, string | undefined> = {}
  let written = ''
  let writeSpy: ReturnType<typeof vi.spyOn>
  let origStdin: PropertyDescriptor | undefined

  beforeEach(() => {
    for (const k of HARNESS_DETECTION_ENV_KEYS) {
      saved[k] = process.env[k]
      delete process.env[k]
    }
    // The flag sets this variable before the hook runs (cmdHook in src/cli.ts).
    process.env['TOKEN_GOAT_HARNESS_OVERRIDE'] = 'gemini'
    written = ''
    writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown): boolean => {
      written += typeof chunk === 'string' ? chunk : String(chunk)
      return true
    })
    origStdin = Object.getOwnPropertyDescriptor(process, 'stdin')
  })

  afterEach(() => {
    writeSpy.mockRestore()
    if (origStdin) Object.defineProperty(process, 'stdin', origStdin)
    delete process.env['TOKEN_GOAT_HARNESS_OVERRIDE']
    for (const k of HARNESS_DETECTION_ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  })

  const rows: Array<[string, Record<string, string>]> = [
    ['no key variable', {}],
    ['ANTHROPIC_API_KEY', { ANTHROPIC_API_KEY: 'synthetic-anthropic' }],
    ['OPENAI_API_KEY', { OPENAI_API_KEY: 'synthetic-openai' }],
  ]
  for (const [label, env] of rows) {
    it(`answers in the Gemini shape with ${label}`, async () => {
      for (const [k, v] of Object.entries(env)) process.env[k] = v
      probeMessage = `blocked ${label}`
      const fakeStdin = new EventEmitter() as EventEmitter & { destroy: () => void }
      fakeStdin.destroy = (): void => {}
      Object.defineProperty(process, 'stdin', { value: fakeStdin, configurable: true })
      queueMicrotask(() => {
        fakeStdin.emit('data', Buffer.from(JSON.stringify({ tool_name: 'GeminiHostProbe', tool_input: {}, session_id: 'gemini-host-row-' + label.replace(/ /g, '-') }), 'utf8'))
        fakeStdin.emit('end')
      })
      await relay('pre_tool_use')
      const parsed = JSON.parse(written) as Record<string, unknown>
      expect(['deny', 'block']).toContain(parsed['decision'])
      expect(parsed['reason']).toBe(`blocked ${label}`)
      expect(parsed['hookSpecificOutput']).toBeUndefined()
    })
  }
})

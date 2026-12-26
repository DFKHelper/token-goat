import * as fs from 'node:fs'
import * as path from 'node:path'
import { spawnSync } from 'node:child_process'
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

import { geminiSettingsPath, installGemini, isGeminiRewriteDue } from '../src/bridges/gemini_install.js'
import { installQwen, isQwenRewriteDue, qwenSettingsPath } from '../src/bridges/qwen_install.js'
import '../src/relay.js'
import { pinInstalledEntry } from './helpers/installed_entry.js'

// Windows hosts run a hook command line in a real shell: Gemini CLI in PowerShell (`-Command`), Qwen Code through its `shell: 'powershell'` hook field. The two shapes below are what those hosts parse, checked by running the line itself. Provenance: CAPTURE of the spawn shapes is the hookRunner.ts source read for this unit (QwenLM/qwen-code and google-gemini/gemini-cli, packages/core/src/hooks/hookRunner.ts); the parse error and cmd quoting failures were reproduced on this Windows host with the probe in the scratchpad.

const STUB_SOURCE = 'console.log("STUB-RAN", process.argv.slice(2).join(" "))\n'

interface HookEntry {
  type: string
  command: string
  shell?: string
}
interface Settings {
  hooks?: Record<string, Array<{ matcher?: string; hooks?: HookEntry[] }>>
}

let TMP: string
let restoreEntry: () => void
let stubPath: string
const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')

function setPlatform(value: string): void {
  Object.defineProperty(process, 'platform', { value })
}

function firstEntry(settings: Settings, event: string): HookEntry {
  const entry = settings.hooks?.[event]?.[0]?.hooks?.[0]
  if (entry === undefined) throw new Error(`no hook entry under ${event}`)
  return entry
}

function readJson(file: string): Settings {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as Settings
}

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-win-hook-shell-'))
  const homedirMock = os.homedir as unknown as ReturnType<typeof vi.fn>
  homedirMock.mockReturnValue(TMP)
  restoreEntry = pinInstalledEntry(TMP)
  stubPath = process.argv[1] ?? ''
  if (!stubPath.startsWith(TMP)) throw new Error(`entry not pinned under the temp home: ${stubPath}`)
  fs.mkdirSync(path.dirname(stubPath), { recursive: true })
  fs.writeFileSync(stubPath, STUB_SOURCE)
})

afterEach(() => {
  if (realPlatform) Object.defineProperty(process, 'platform', realPlatform)
  restoreEntry()
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('Windows hook command lines run in the host shell', () => {
  it.skipIf(process.platform !== 'win32')('a Gemini hook line installed on Windows runs in PowerShell and reaches the entry', () => {
    installGemini()
    const command = firstEntry(readJson(geminiSettingsPath()), 'BeforeTool').command
    const run = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8', timeout: 20000 })
    expect(run.stderr).not.toContain('Unexpected token')
    expect(run.status).toBe(0)
    expect(run.stdout).toContain('STUB-RAN hook pre_tool_use')
  })

  it('a Gemini hook line written for Windows is a PowerShell call, and the old quoted form is stale there', () => {
    setPlatform('win32')
    installGemini()
    const command = firstEntry(readJson(geminiSettingsPath()), 'BeforeTool').command
    expect(command.startsWith("& '")).toBe(true)
    expect(command).toContain('hook pre_tool_use')
    // The form every earlier release wrote on Windows: two adjacent quoted paths, which PowerShell parses as an error.
    const oldForm = `"${process.execPath}" "${stubPath}" hook pre_tool_use`
    fs.writeFileSync(geminiSettingsPath(), JSON.stringify({ hooks: { BeforeTool: [{ matcher: 'read_file', hooks: [{ type: 'command', command: oldForm }] }] } }))
    expect(isGeminiRewriteDue()).toBe(true)
    installGemini()
    expect(readJson(geminiSettingsPath()).hooks?.BeforeTool?.flatMap((g) => g.hooks ?? []).map((h) => h.command)).not.toContain(oldForm)
  })

  it.skipIf(process.platform !== 'win32')('a Qwen hook entry installed on Windows runs through its PowerShell shell field', () => {
    installQwen()
    const entry = firstEntry(readJson(qwenSettingsPath()), 'PreToolUse')
    expect(entry.shell).toBe('powershell')
    const run = spawnSync('powershell.exe', ['-NoProfile', '-Command', entry.command], { encoding: 'utf8', timeout: 20000 })
    expect(run.status).toBe(0)
    expect(run.stdout).toContain('STUB-RAN hook pre_tool_use --harness qwen')
  })

  it('a Qwen hook entry written for Windows names PowerShell and the old cmd-quoted form is stale there', () => {
    setPlatform('win32')
    installQwen()
    const entry = firstEntry(readJson(qwenSettingsPath()), 'PreToolUse')
    expect(entry.shell).toBe('powershell')
    expect(entry.command.startsWith("& '")).toBe(true)
    const oldForm = `"${process.execPath}" "${stubPath}" hook pre_tool_use --harness qwen`
    fs.writeFileSync(qwenSettingsPath(), JSON.stringify({ hooks: { PreToolUse: [{ matcher: '', hooks: [{ type: 'command', command: oldForm }] }] } }))
    expect(isQwenRewriteDue()).toBe(true)
  })

  it('a Gemini hook line for a path with $, %, an apostrophe and a space is one PowerShell call on Windows', () => {
    setPlatform('win32')
    const base = path.join(TMP, "it's a $HOME %TEMP% dir")
    const restore = pinInstalledEntry(base)
    try {
      installGemini()
      const command = firstEntry(readJson(geminiSettingsPath()), 'BeforeTool').command
      // Single quotes take $ and % literally and a doubled apostrophe is the only escape PowerShell needs here.
      const entry = path.join(base, 'node_modules', 'token-goat', 'dist', 'token-goat.mjs').replace(/'/g, "''")
      expect(command.startsWith("& '")).toBe(true)
      expect(command).toContain(`'${entry}' hook pre_tool_use`)
    } finally {
      restore()
    }
  })

  it.skipIf(process.platform !== 'win32')('a Gemini hook line for such a path runs in PowerShell and reaches the entry', () => {
    const base = path.join(TMP, "it's a $HOME %TEMP% dir")
    const restore = pinInstalledEntry(base)
    try {
      fs.mkdirSync(path.join(base, 'node_modules', 'token-goat', 'dist'), { recursive: true })
      fs.writeFileSync(path.join(base, 'node_modules', 'token-goat', 'dist', 'token-goat.mjs'), STUB_SOURCE)
      installGemini()
      const command = firstEntry(readJson(geminiSettingsPath()), 'BeforeTool').command
      const run = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8', timeout: 20000 })
      expect(run.stderr).not.toContain('Unexpected token')
      expect(run.status).toBe(0)
      expect(run.stdout).toContain('STUB-RAN hook pre_tool_use')
    } finally {
      restore()
    }
  })
})

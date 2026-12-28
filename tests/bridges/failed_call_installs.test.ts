/** Qwen Code and Kimi Code installs add the PostToolUseFailure row over a file the older event list wrote, and an uninstall takes only ours. Fixture provenance: HAND-DERIVED, the older file is the fresh install with its failure row taken out and a user row added; the user row command is invented. */
import * as fs from 'node:fs'
import * as path from 'node:path'

import type * as NodeOs from 'node:os'

import { parse, stringify } from 'smol-toml'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Hoisted: `~` points at a scratch folder, so no real host settings are read or written (same wrap as tests/install_qwen.test.ts).
vi.mock('node:os', async (importOriginal) => {
  const original = await importOriginal<typeof NodeOs>()
  return { ...original, homedir: vi.fn((...args: Parameters<typeof original.homedir>) => original.homedir(...args)) }
})

import * as os from 'node:os'

import { installKimi, kimiConfigPath, uninstallKimi } from '../../src/bridges/kimi_install.js'
import { installQwen, qwenSettingsPath, uninstallQwen } from '../../src/bridges/qwen_install.js'
import { pinInstalledEntry } from '../helpers/installed_entry.js'

const USER_COMMAND = 'echo my-own-failure-row'
let TMP: string
let restoreEntry: () => void
let originalKimiHome: string | undefined

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-failed-install-'))
  ;(os.homedir as unknown as ReturnType<typeof vi.fn>).mockReturnValue(TMP)
  originalKimiHome = process.env['KIMI_CODE_HOME']
  delete process.env['KIMI_CODE_HOME']
  restoreEntry = pinInstalledEntry(TMP)
})

afterEach(() => {
  restoreEntry()
  if (originalKimiHome === undefined) delete process.env['KIMI_CODE_HOME']
  else process.env['KIMI_CODE_HOME'] = originalKimiHome
  fs.rmSync(TMP, { recursive: true, force: true })
})

type QwenGroups = { matcher?: string; hooks?: { type: string; command: string }[] }[]
type QwenSettings = { hooks: Record<string, QwenGroups> }
const readQwen = (): QwenSettings => JSON.parse(fs.readFileSync(qwenSettingsPath(), 'utf8')) as QwenSettings
const qwenCommands = (s: QwenSettings, event: string): string[] => (s.hooks[event] ?? []).flatMap((g) => (g.hooks ?? []).map((h) => h.command))

describe('qwen PostToolUseFailure', () => {
  // The older file: the fresh install without the failure row, and a user row of their own under that event.
  function writeOlderQwen(): void {
    installQwen()
    const s = readQwen()
    s.hooks['PostToolUseFailure'] = [{ matcher: '', hooks: [{ type: 'command', command: USER_COMMAND }] }]
    fs.writeFileSync(qwenSettingsPath(), JSON.stringify(s, null, 2), 'utf8')
  }
  it('an install over the older file adds our row and keeps the user row', () => {
    writeOlderQwen()
    expect(installQwen().alreadyInstalled).toBe(false)
    const commands = qwenCommands(readQwen(), 'PostToolUseFailure')
    expect(commands).toContain(USER_COMMAND)
    expect(commands.filter((c) => c.includes('hook post_tool_use_failure --harness qwen'))).toHaveLength(1)
  })
  it('an install on a file with no failure event at all adds the row', () => {
    installQwen()
    const s = readQwen()
    delete s.hooks['PostToolUseFailure']
    fs.writeFileSync(qwenSettingsPath(), JSON.stringify(s, null, 2), 'utf8')
    installQwen()
    expect(qwenCommands(readQwen(), 'PostToolUseFailure').filter((c) => c.includes('hook post_tool_use_failure --harness qwen'))).toHaveLength(1)
  })
  it('an uninstall removes our row and keeps the user row', () => {
    writeOlderQwen()
    installQwen()
    expect(uninstallQwen()).toBe(true)
    expect(qwenCommands(readQwen(), 'PostToolUseFailure')).toEqual([USER_COMMAND])
  })
})

type KimiHook = { event?: string; command?: string; matcher?: string }
const readKimi = (): { hooks?: KimiHook[] } => parse(fs.readFileSync(kimiConfigPath(), 'utf8')) as { hooks?: KimiHook[] }
const kimiFailureCommands = (): string[] => (readKimi().hooks ?? []).filter((h) => h.event === 'PostToolUseFailure').map((h) => h.command ?? '')

describe('kimi PostToolUseFailure', () => {
  function writeOlderKimi(): void {
    installKimi()
    const c = readKimi()
    c.hooks = (c.hooks ?? []).filter((h) => h.event !== 'PostToolUseFailure')
    c.hooks.push({ event: 'PostToolUseFailure', command: USER_COMMAND })
    fs.writeFileSync(kimiConfigPath(), stringify(c), 'utf8')
  }
  it('an install over the older file adds our row and keeps the user row', () => {
    writeOlderKimi()
    installKimi()
    const commands = kimiFailureCommands()
    expect(commands).toContain(USER_COMMAND)
    const ours = commands.filter((c) => c !== USER_COMMAND)
    expect(ours).toHaveLength(1)
    expect(ours[0]).toContain('post_tool_use_failure')
  })
  it('an uninstall removes our row and keeps the user row', () => {
    writeOlderKimi()
    installKimi()
    expect(uninstallKimi()).toBe(true)
    expect(kimiFailureCommands()).toEqual([USER_COMMAND])
  })
})

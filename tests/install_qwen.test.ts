import * as fs from 'node:fs'
import * as path from 'node:path'

import type * as NodeOs from 'node:os'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// vi.mock is hoisted -- wrap homedir (delegating to the real implementation by default) so each test below can point `~` at an isolated temp dir instead of touching the real `~/.qwen/` (mirrors install_gemini.test.ts).
vi.mock('node:os', async (importOriginal) => {
  const original = await importOriginal<typeof NodeOs>()
  return {
    ...original,
    homedir: vi.fn((...args: Parameters<typeof original.homedir>) => original.homedir(...args)),
  }
})

import * as os from 'node:os'

import {
  QwenSettingsParseError,
  installQwen,
  isQwenInstalled,
  qwenSettingsPath,
  uninstallQwen,
} from '../src/bridges/qwen_install.js'
import { pinInstalledEntry } from './helpers/installed_entry.js'

interface QwenHookEntry {
  type: string
  command: string
}
interface QwenMatcherGroup {
  matcher?: string
  hooks?: QwenHookEntry[]
}
interface QwenSettingsShape {
  hooks?: Record<string, QwenMatcherGroup[]>
  [key: string]: unknown
}

// A hook line quotes a path for the host shell: a PowerShell call on win32, a double-quoted path elsewhere.
function quotedHookPath(hookPath: string): string {
  return process.platform === 'win32' ? `'${hookPath}'` : `"${hookPath}"`
}

function readSettings(): QwenSettingsShape {
  return JSON.parse(fs.readFileSync(qwenSettingsPath(), 'utf8')) as QwenSettingsShape
}

function commandsFor(settings: QwenSettingsShape, event: string): string[] {
  return (settings.hooks?.[event] ?? []).flatMap((g) => (g.hooks ?? []).map((h) => h.command))
}

// FORMAT-DERIVED: Qwen Code's SessionStart hook output carries hookSpecificOutput.additionalContext to the model (https://github.com/QwenLM/qwen-code/blob/main/docs/users/features/hooks.md, as cited in the 401-P57 report).
const QWEN_EVENTS = ['PreToolUse', 'PostToolUse', 'PreCompact', 'UserPromptSubmit', 'SubagentStop', 'SessionStart']
const QWEN_EVENT_ARG: Record<string, string> = {
  SessionStart: 'session_start',
  PreToolUse: 'pre_tool_use',
  PostToolUse: 'post_tool_use',
  PreCompact: 'pre_compact',
  UserPromptSubmit: 'user_prompt_submit',
  SubagentStop: 'subagent_stop',
}

let TMP: string
let restoreEntry: () => void

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-qwen-install-'))
  const homedirMock = os.homedir as unknown as ReturnType<typeof vi.fn>
  homedirMock.mockReturnValue(TMP)
  restoreEntry = pinInstalledEntry(TMP)
})

afterEach(() => {
  restoreEntry()
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('installQwen', () => {
  it('writes settings.json with token-goat hook entries under every Qwen event on a fresh install, each with a catch-all matcher', () => {
    const result = installQwen()
    expect(result.alreadyInstalled).toBe(false)
    expect(fs.existsSync(result.settingsPath)).toBe(true)

    const settings = readSettings()
    expect(process.argv[1]).toBeDefined()

    for (const event of QWEN_EVENTS) {
      const groups = settings.hooks?.[event]
      expect(groups).toHaveLength(1)
      expect(groups?.[0]?.matcher).toBe('')
      const commands = commandsFor(settings, event)
      expect(commands).toHaveLength(1)
      const command = commands[0] as string
      expect(command).toContain(quotedHookPath(process.execPath))
      expect(command.startsWith('node ')).toBe(false)
      expect(command).toContain(quotedHookPath(process.argv[1]!))
      expect(command).toContain(`hook ${QWEN_EVENT_ARG[event]} --harness qwen`)
      expect(command.includes('--harness qwen')).toBe(true)
    }

    expect(isQwenInstalled()).toBe(true)
  })

  it('writes the plain drive form of a device-prefixed entry path, which Node 22 cannot load as written', () => {
    const saved = process.argv[1]
    process.argv[1] = '//?/C:/tgwt/hooks/token-goat-shim.cjs'
    try {
      installQwen()
      const event = QWEN_EVENTS[0]!
      const command = commandsFor(readSettings(), event)[0] as string
      expect(command, 'the plain drive path is written').toContain(quotedHookPath('C:/tgwt/hooks/token-goat-shim.cjs'))
      expect(command, 'the forward-slash device prefix is gone').not.toContain('//?/')
    } finally {
      process.argv[1] = saved
    }
  })

  it('is idempotent (second call reports alreadyInstalled and does not duplicate entries)', () => {
    installQwen()
    const second = installQwen()
    expect(second.alreadyInstalled).toBe(true)

    const settings = readSettings()
    for (const event of QWEN_EVENTS) {
      expect(commandsFor(settings, event)).toHaveLength(1)
    }
  })

  it('repairs a stale baked entry path in an existing token-goat hook command instead of leaving it in place', () => {
    installQwen()
    const p = qwenSettingsPath()
    const jsonEscapedEntryPath = process.argv[1]!.replace(/\\/g, '\\\\')
    const entryPathPattern = new RegExp(jsonEscapedEntryPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')
    const staleContent = fs.readFileSync(p, 'utf8').replace(entryPathPattern, '/some/stale/old-install-path/token-goat.mjs')
    fs.writeFileSync(p, staleContent)
    expect(readSettings().hooks?.['PreToolUse']).toBeDefined()

    const result = installQwen()

    expect(result.alreadyInstalled).toBe(false)
    const settings = readSettings()
    for (const event of QWEN_EVENTS) {
      for (const command of commandsFor(settings, event)) {
        expect(command).not.toContain('old-install-path')
        expect(command).toContain(quotedHookPath(process.argv[1]!))
      }
    }
  })

  it('preserves pre-existing unrelated settings.json keys and hook entries', () => {
    const p = qwenSettingsPath()
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(
      p,
      JSON.stringify(
        {
          theme: 'dark',
          hooks: {
            PreToolUse: [{ matcher: 'my_own_tool', hooks: [{ type: 'command', command: 'my-own-hook.sh' }] }],
          },
        },
        null,
        2,
      ),
    )

    installQwen()

    const settings = readSettings()
    expect(settings['theme']).toBe('dark')
    const beforeCommands = commandsFor(settings, 'PreToolUse')
    expect(beforeCommands).toContain('my-own-hook.sh')
    expect(beforeCommands.some((c) => c.includes('hook pre_tool_use --harness qwen'))).toBe(true)
    const groups = settings.hooks?.['PreToolUse'] ?? []
    expect(groups.some((g) => g.matcher === 'my_own_tool')).toBe(true)
  })

  it('throws on an existing settings.json with invalid JSON, and leaves the file byte-for-byte untouched', () => {
    const p = qwenSettingsPath()
    fs.mkdirSync(path.dirname(p), { recursive: true })
    const corrupt = '{ "theme": "dark", }'
    fs.writeFileSync(p, corrupt)

    expect(() => installQwen()).toThrow(QwenSettingsParseError)
    expect(() => installQwen()).toThrow(/invalid JSON/)

    expect(fs.readFileSync(p, 'utf8')).toBe(corrupt)
  })

  it('throws on an existing settings.json whose top-level value is not an object, and leaves the file untouched', () => {
    const p = qwenSettingsPath()
    fs.mkdirSync(path.dirname(p), { recursive: true })
    const nonObject = '[1, 2, 3]'
    fs.writeFileSync(p, nonObject)

    expect(() => installQwen()).toThrow(QwenSettingsParseError)
    expect(() => installQwen()).toThrow(/does not contain a JSON object/)
    expect(fs.readFileSync(p, 'utf8')).toBe(nonObject)
  })

  // FORMAT-DERIVED: settings.json is user-editable JSON with no schema enforcement at parse time (readQwenSettings casts `parsed as QwenSettings` without validating hooks[event]'s shape, per src/bridges/qwen_install.ts::readQwenSettings), so a hand-edited file can hold a bare string under a key installQwen expects to be an array of matcher-group objects; the scalar reaches stripStaleGroupHooks, which iterates a string character by character and re-pushes each character back into the output array as if it were a group.
  it('does not corrupt a hooks.<Event> field that holds a scalar string instead of an array into a garbled array of characters', () => {
    const p = qwenSettingsPath()
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, JSON.stringify({ hooks: { PreToolUse: 'oops' } }))

    installQwen()

    const settings = readSettings()
    const preToolUse = settings.hooks?.['PreToolUse']
    expect(Array.isArray(preToolUse)).toBe(true)
    // Every entry must be a real matcher-group object (has a `hooks` array); none may be a stray single character spread out of the original scalar string.
    for (const entry of preToolUse ?? []) {
      expect(typeof entry).toBe('object')
      expect(Array.isArray((entry as QwenMatcherGroup).hooks)).toBe(true)
    }
  })

  it('upgrades a legacy bare "token-goat hook <event>" command to the current exec-path-hardened form on re-install, instead of treating it as already installed', () => {
    const p = qwenSettingsPath()
    fs.mkdirSync(path.dirname(p), { recursive: true })
    const legacySettings = {
      hooks: {
        PreToolUse: [{ hooks: [{ type: 'command', command: 'token-goat hook pre_tool_use' }] }],
        PostToolUse: [{ hooks: [{ type: 'command', command: 'token-goat hook post_tool_use' }] }],
        PreCompact: [{ hooks: [{ type: 'command', command: 'token-goat hook pre_compact' }] }],
        UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'token-goat hook user_prompt_submit' }] }],
        SubagentStop: [{ hooks: [{ type: 'command', command: 'token-goat hook subagent_stop' }] }],
      },
    }
    fs.writeFileSync(p, JSON.stringify(legacySettings, null, 2))

    const result = installQwen()
    expect(result.alreadyInstalled).toBe(false)

    const settings = readSettings()
    const allCommands = QWEN_EVENTS.flatMap((event) => commandsFor(settings, event))
    for (const event of QWEN_EVENTS) {
      expect(allCommands.some((c) => c === `token-goat hook ${QWEN_EVENT_ARG[event]}`)).toBe(false)
    }
    for (const event of QWEN_EVENTS) {
      for (const command of commandsFor(settings, event)) {
        expect(command).toContain(quotedHookPath(process.execPath))
        expect(command).toContain(quotedHookPath(process.argv[1]!))
      }
    }
  })

  it('upgrades a pre-"--harness qwen" exec-path-hardened command (no ambient harness self-identification) to the current form on re-install, instead of treating it as already installed', () => {
    const p = qwenSettingsPath()
    fs.mkdirSync(path.dirname(p), { recursive: true })
    // Shape produced by qwenHookCommand() before the --harness qwen fix.
    const oldFormatSettings = {
      hooks: Object.fromEntries(
        QWEN_EVENTS.map((event) => [
          event,
          [{ hooks: [{ type: 'command', command: `"${process.execPath}" "${process.argv[1]}" hook ${QWEN_EVENT_ARG[event]}` }] }],
        ]),
      ),
    }
    fs.writeFileSync(p, JSON.stringify(oldFormatSettings, null, 2))

    const result = installQwen()
    expect(result.alreadyInstalled).toBe(false)

    const settings = readSettings()
    for (const event of QWEN_EVENTS) {
      const commands = commandsFor(settings, event)
      // Exactly one hook entry per event -- the stale pre-fix command was replaced, not duplicated.
      expect(commands).toHaveLength(1)
      expect(commands[0]).toContain('--harness qwen')
      expect(commands[0]).toContain(quotedHookPath(process.argv[1]!))
    }
    expect(isQwenInstalled()).toBe(true)
  })
})

describe('isQwenInstalled / uninstallQwen', () => {
  it('isQwenInstalled is false before install, true after', () => {
    expect(isQwenInstalled()).toBe(false)
    installQwen()
    expect(isQwenInstalled()).toBe(true)
  })

  it('isQwenInstalled is false when only some of the required entries are present', () => {
    installQwen()
    const p = qwenSettingsPath()
    const settings = readSettings()
    settings.hooks = settings.hooks ?? {}
    delete settings.hooks['SubagentStop']
    fs.writeFileSync(p, JSON.stringify(settings, null, 2))

    expect(isQwenInstalled()).toBe(false)

    installQwen()
    expect(isQwenInstalled()).toBe(true)
  })

  it('an install made before SessionStart was wired reads as not installed, is repaired by a reinstall, and uninstall removes the event', () => {
    installQwen()
    const p = qwenSettingsPath()
    const old = readSettings()
    delete old.hooks?.['SessionStart']
    fs.writeFileSync(p, JSON.stringify(old, null, 2))
    expect(isQwenInstalled()).toBe(false)

    expect(installQwen().alreadyInstalled).toBe(false)
    expect(isQwenInstalled()).toBe(true)
    expect(commandsFor(readSettings(), 'SessionStart')).toHaveLength(1)

    uninstallQwen()
    expect(fs.existsSync(p) ? readSettings().hooks?.['SessionStart'] : undefined).toBeUndefined()
  })

  it('uninstallQwen removes the hook entries and returns true', () => {
    installQwen()
    expect(uninstallQwen()).toBe(true)
    expect(isQwenInstalled()).toBe(false)

    // Install created settings.json from nothing, so uninstall removes it rather than leaving `{}`.
    expect(fs.existsSync(qwenSettingsPath())).toBe(false)
  })

  it('uninstallQwen returns false when nothing is installed', () => {
    expect(uninstallQwen()).toBe(false)
  })

  it('uninstall leaves unrelated settings.json keys and hook entries intact', () => {
    const p = qwenSettingsPath()
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(
      p,
      JSON.stringify(
        {
          theme: 'dark',
          hooks: {
            PreToolUse: [{ matcher: 'my_own_tool', hooks: [{ type: 'command', command: 'my-own-hook.sh' }] }],
          },
        },
        null,
        2,
      ),
    )

    installQwen()
    uninstallQwen()

    const settings = readSettings()
    expect(settings['theme']).toBe('dark')
    const beforeCommands = commandsFor(settings, 'PreToolUse')
    expect(beforeCommands).toContain('my-own-hook.sh')
    expect(beforeCommands.some((c) => c.includes('hook pre_tool_use'))).toBe(false)
  })

  it('does not strip an unrelated hook whose command merely contains "token-goat hook" as a substring inside a longer identifier', () => {
    const p = qwenSettingsPath()
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(
      p,
      JSON.stringify(
        {
          hooks: {
            PreToolUse: [
              { matcher: 'my_own_tool', hooks: [{ type: 'command', command: 'my-wrapper-token-goat hooked-script.sh' }] },
            ],
          },
        },
        null,
        2,
      ),
    )

    installQwen()
    uninstallQwen()

    const settings = readSettings()
    const beforeCommands = commandsFor(settings, 'PreToolUse')
    expect(beforeCommands).toContain('my-wrapper-token-goat hooked-script.sh')
  })

  it('does not recognize a same-shape command from an unrelated tool as token-goat\'s own', () => {
    const p = qwenSettingsPath()
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(
      p,
      JSON.stringify(
        {
          hooks: {
            PreToolUse: [
              {
                matcher: 'my_own_tool',
                hooks: [
                  {
                    type: 'command',
                    command: '"C:/some/other/node.exe" "C:/some/other/tool.js" hook pre_tool_use',
                  },
                ],
              },
            ],
          },
        },
        null,
        2,
      ),
    )

    installQwen()
    uninstallQwen()

    const settings = readSettings()
    const beforeCommands = commandsFor(settings, 'PreToolUse')
    expect(beforeCommands).toContain('"C:/some/other/node.exe" "C:/some/other/tool.js" hook pre_tool_use')
    expect(beforeCommands.some((c) => c.includes(process.execPath))).toBe(false)
  })

  it('backs settings.json up before a rewrite, then removes only the backups it made itself', () => {
    installQwen()
    const p = qwenSettingsPath()
    // Hand-edited back to an empty object, so the second install has something to write and therefore something to back up first.
    fs.writeFileSync(p, '{}\n')
    installQwen()

    const dir = path.dirname(p)
    const backups = () => fs.readdirSync(dir).filter((f) => f.startsWith('settings.json.bak.')).sort()

    expect(backups()).toHaveLength(1)
    expect(fs.readFileSync(path.join(dir, backups()[0] as string), 'utf8')).toBe('{}\n')

    // A copy the user made by hand: same name shape, never recorded, so it has to survive.
    const decoy = `${p}.bak.keep-this`
    fs.writeFileSync(decoy, 'user copy')

    uninstallQwen()

    expect(backups()).toEqual(['settings.json.bak.keep-this'])
    expect(fs.readFileSync(decoy, 'utf8')).toBe('user copy')
  })
})

import * as fs from 'node:fs'
import * as path from 'node:path'

import type * as NodeOs from 'node:os'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// vi.mock is hoisted -- wrap homedir (delegating to the real implementation by default) so each test below can point `~` at an isolated temp dir instead of touching the real `~/.gemini/` (mirrors the pattern in install_codex.test.ts).
vi.mock('node:os', async (importOriginal) => {
  const original = await importOriginal<typeof NodeOs>()
  return {
    ...original,
    homedir: vi.fn((...args: Parameters<typeof original.homedir>) => original.homedir(...args)),
  }
})

import * as os from 'node:os'

import {
  GeminiSettingsParseError,
  geminiSettingsPath,
  installGemini,
  isGeminiInstalled,
  uninstallGemini,
} from '../src/bridges/gemini_install.js'

// Side-effect import: registers every hook handler, mirroring cli_install.ts's real cmdInstall path (which now imports relay.js before calling any install* function -- see cmdInstall in src/cli_install.ts) and tests/install_hook_matcher.test.ts's own documented pattern. gemini_install.ts derives its per-event matcher gate from the live handler registry (registeredInternalTools, backed by hook_registry.ts's toolMatcherFor) rather than a hand-maintained list; without this import the registry is empty and every matcher assertion below would be vacuously wrong.
import '../src/relay.js'
import { pinInstalledEntry } from './helpers/installed_entry.js'

interface GeminiHookEntry {
  type: string
  command: string
}
interface GeminiMatcherGroup {
  matcher?: string
  hooks?: GeminiHookEntry[]
}
interface GeminiSettingsShape {
  hooks?: Record<string, GeminiMatcherGroup[]>
  [key: string]: unknown
}

// A hook line quotes a path for the host shell: a PowerShell call on win32, a double-quoted path elsewhere.
function quotedHookPath(hookPath: string): string {
  return process.platform === 'win32' ? `'${hookPath}'` : `"${hookPath}"`
}

function readSettings(): GeminiSettingsShape {
  return JSON.parse(fs.readFileSync(geminiSettingsPath(), 'utf8')) as GeminiSettingsShape
}

function matchersFor(settings: GeminiSettingsShape, event: string): Array<string | undefined> {
  return (settings.hooks?.[event] ?? []).map((g) => g.matcher)
}

function commandsFor(settings: GeminiSettingsShape, event: string): string[] {
  return (settings.hooks?.[event] ?? []).flatMap((g) => (g.hooks ?? []).map((h) => h.command))
}

let TMP: string
let restoreEntry: () => void

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-gemini-install-'))
  const homedirMock = os.homedir as unknown as ReturnType<typeof vi.fn>
  homedirMock.mockReturnValue(TMP)
  restoreEntry = pinInstalledEntry(TMP)
})

afterEach(() => {
  restoreEntry()
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('installGemini', () => {
  it('keeps NotebookEdit out of the BeforeTool (pre_tool_use) matcher', () => {
    installGemini()
    const settings = readSettings()
    expect(matchersFor(settings, 'BeforeTool').join('|')).not.toContain('NotebookEdit')
  })

  it('writes settings.json with the token-goat hook entries under every Gemini event on a fresh install', () => {
    const result = installGemini()
    expect(result.alreadyInstalled).toBe(false)
    expect(fs.existsSync(result.settingsPath)).toBe(true)

    const settings = readSettings()

    // BeforeTool: Bash/Read/Grep/WebFetch/Glob/WebSearch/Write all have a pre_tool_use handler (hooks_write.ts's preWriteRewriteHandler registers on 'Write' too, src/hooks_write.ts:162); Edit has one too (preEditPlaceholderGuard), which Gemini names `replace`. MultiEdit has no Gemini tool name, so it adds no matcher here.
    const beforeMatchers = matchersFor(settings, 'BeforeTool')
    expect(beforeMatchers).toContain('^(run_shell_command)$')
    expect(beforeMatchers).toContain('^(replace)$')
    expect(beforeMatchers).toContain('^(read_file|read_many_files|list_directory)$')
    expect(beforeMatchers).toContain('^(grep_search|search_file_content)$')
    expect(beforeMatchers).toContain('^(web_fetch)$')
    expect(beforeMatchers).toContain('^(google_web_search)$')
    expect(beforeMatchers).toContain('^(glob)$')
    expect(beforeMatchers).toContain('^(write_file)$')
    expect(process.argv[1]).toBeDefined()
    for (const command of commandsFor(settings, 'BeforeTool')) {
      expect(command).toContain(quotedHookPath(process.execPath))
      expect(command.startsWith('node ')).toBe(false)
      expect(command).toContain(quotedHookPath(process.argv[1]!))
      expect(command.includes('hook pre_tool_use')).toBe(true)
    }

    // AfterTool: Bash/Read/Write/Edit/WebFetch/Glob/WebSearch/Grep all have a post_tool_use handler (hooks_grep.ts's postGrepHandler registers on 'Grep' too, src/hooks_grep.ts:230, and also does secret redaction on Grep output -- see redactSecrets there).
    const afterMatchers = matchersFor(settings, 'AfterTool')
    expect(afterMatchers).toContain('^(run_shell_command)$')
    expect(afterMatchers).toContain('^(read_file|read_many_files|list_directory)$')
    expect(afterMatchers).toContain('^(write_file)$')
    expect(afterMatchers).toContain('^(replace)$')
    expect(afterMatchers).toContain('^(web_fetch)$')
    expect(afterMatchers).toContain('^(google_web_search)$')
    expect(afterMatchers).toContain('^(glob)$')
    expect(afterMatchers).toContain('^(grep_search|search_file_content)$')
    for (const command of commandsFor(settings, 'AfterTool')) {
      expect(command).toContain(quotedHookPath(process.execPath))
      expect(command.startsWith('node ')).toBe(false)
      expect(command).toContain(quotedHookPath(process.argv[1]!))
      expect(command.includes('hook post_tool_use')).toBe(true)
    }

    // Lifecycle event: single no-matcher group, fires on every occurrence.
    const preCompressGroups = settings.hooks?.['PreCompress']
    expect(preCompressGroups).toHaveLength(1)
    expect(preCompressGroups?.[0]?.matcher).toBeUndefined()
    const preCompressCommands = (preCompressGroups?.[0]?.hooks ?? []).map((h) => h.command)
    expect(preCompressCommands).toHaveLength(1)
    expect(preCompressCommands[0]).toContain(quotedHookPath(process.execPath))
    expect(preCompressCommands[0]).toContain(quotedHookPath(process.argv[1]!))
    expect(preCompressCommands[0]?.includes('hook pre_compact')).toBe(true)

    // FORMAT-DERIVED: Gemini CLI's SessionStart is a lifecycle event whose hookSpecificOutput.additionalContext reaches the model (https://github.com/google-gemini/gemini-cli/blob/main/docs/hooks/reference.md, as cited in the 401-P57 report); the session_start handler is real now, so the event gets one no-matcher group like PreCompress.
    const sessionStartGroups = settings.hooks?.['SessionStart']
    expect(sessionStartGroups).toHaveLength(1)
    expect(sessionStartGroups?.[0]?.matcher).toBeUndefined()
    const sessionStartCommands = (sessionStartGroups?.[0]?.hooks ?? []).map((h) => h.command)
    expect(sessionStartCommands).toHaveLength(1)
    expect(sessionStartCommands[0]?.includes('hook session_start')).toBe(true)

    expect(isGeminiInstalled()).toBe(true)
  })

  it('an install made before SessionStart was wired reads as not installed, is repaired by a reinstall, and uninstall removes the event', () => {
    installGemini()
    const p = geminiSettingsPath()
    const old = readSettings()
    delete old.hooks?.['SessionStart']
    fs.writeFileSync(p, JSON.stringify(old, null, 2))
    expect(isGeminiInstalled()).toBe(false)

    expect(installGemini().alreadyInstalled).toBe(false)
    expect(isGeminiInstalled()).toBe(true)
    expect(commandsFor(readSettings(), 'SessionStart')).toHaveLength(1)

    uninstallGemini()
    expect(fs.existsSync(p) ? readSettings().hooks?.['SessionStart'] : undefined).toBeUndefined()
  })

  it('is idempotent (second call reports alreadyInstalled and does not duplicate entries)', () => {
    installGemini()
    const second = installGemini()
    expect(second.alreadyInstalled).toBe(true)

    const settings = readSettings()
    for (const event of ['BeforeTool', 'AfterTool', 'PreCompress']) {
      const matchers = matchersFor(settings, event)
      const unique = new Set(matchers.map((m) => m ?? '.'))
      expect(unique.size).toBe(matchers.length)
    }
  })

  // Regression: a token-goat hook command bakes in process.argv[1] (the running entry path) as a trailing arg. That path goes stale whenever the entry moves -- an npm reinstall, switching from a local checkout to a global install, etc. installGemini used to only check whether a token-goat entry was PRESENT (groupHasTokenGoat), never whether its baked path was still CURRENT, so a stale entry was treated as already installed and left pointing at a path that may no longer exist, forever.
  it('repairs a stale baked entry path in an existing token-goat hook command instead of leaving it in place', () => {
    installGemini()
    const p = geminiSettingsPath()
    // JSON.stringify doubles each backslash in a string, so a Windows entry path's on-disk representation has \\ where process.argv[1] has \.
    const jsonEscapedEntryPath = process.argv[1]!.replace(/\\/g, '\\\\')
    const entryPathPattern = new RegExp(jsonEscapedEntryPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')
    const staleContent = fs.readFileSync(p, 'utf8').replace(entryPathPattern, '/some/stale/old-install-path/token-goat.mjs')
    fs.writeFileSync(p, staleContent)
    expect(readSettings().hooks?.['BeforeTool']).toBeDefined()

    const result = installGemini()

    expect(result.alreadyInstalled).toBe(false)
    const settings = readSettings()
    for (const event of ['BeforeTool', 'AfterTool', 'PreCompress']) {
      for (const command of commandsFor(settings, event)) {
        expect(command).not.toContain('old-install-path')
        expect(command).toContain(quotedHookPath(process.argv[1]!))
      }
    }
  })

  it('preserves pre-existing unrelated settings.json keys and hook entries', () => {
    const p = geminiSettingsPath()
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(
      p,
      JSON.stringify(
        {
          theme: 'dark',
          hooks: {
            BeforeTool: [{ matcher: 'my_own_tool', hooks: [{ type: 'command', command: 'my-own-hook.sh' }] }],
          },
        },
        null,
        2,
      ),
    )

    installGemini()

    const settings = readSettings()
    expect(settings['theme']).toBe('dark')
    const beforeCommands = commandsFor(settings, 'BeforeTool')
    expect(beforeCommands).toContain('my-own-hook.sh')
    expect(beforeCommands.some((c) => c.includes('hook pre_tool_use'))).toBe(true)
    const beforeMatchers = matchersFor(settings, 'BeforeTool')
    expect(beforeMatchers).toContain('my_own_tool')
  })

  it('writes a timestamped .bak of settings.json before an in-place edit', () => {
    const p = geminiSettingsPath()
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, JSON.stringify({ theme: 'dark' }))

    installGemini()

    const dir = fs.readdirSync(path.dirname(p))
    const backups = dir.filter((f) => f.startsWith('settings.json.bak.'))
    // writeJsonSettings's backupFile call no-ops when the target doesn't exist yet, so exactly one call above actually produces a backup file.
    expect(backups.length).toBe(1)
    const backupContent = fs.readFileSync(path.join(path.dirname(p), backups[0] as string), 'utf8')
    expect(backupContent).toBe(JSON.stringify({ theme: 'dark' }))
  })

  it('throws on an existing settings.json with invalid JSON, and leaves the file byte-for-byte untouched', () => {
    const p = geminiSettingsPath()
    fs.mkdirSync(path.dirname(p), { recursive: true })
    // Deliberately unparseable: a trailing comma before the closing brace.
    const corrupt = '{ "theme": "dark", }'
    fs.writeFileSync(p, corrupt)

    expect(() => installGemini()).toThrow(GeminiSettingsParseError)
    expect(() => installGemini()).toThrow(/invalid JSON/)

    // installGemini must never reach the settings.json write when the file existed but failed to parse -- the corrupt-but-recoverable file must be left exactly as the user left it, not silently clobbered.
    expect(fs.readFileSync(p, 'utf8')).toBe(corrupt)
  })

  it('throws on an existing settings.json whose top-level value is not an object, and leaves the file untouched', () => {
    const p = geminiSettingsPath()
    fs.mkdirSync(path.dirname(p), { recursive: true })
    const nonObject = '[1, 2, 3]'
    fs.writeFileSync(p, nonObject)

    expect(() => installGemini()).toThrow(GeminiSettingsParseError)
    expect(() => installGemini()).toThrow(/does not contain a JSON object/)
    expect(fs.readFileSync(p, 'utf8')).toBe(nonObject)
  })

  // FORMAT-DERIVED: settings.json is user-editable JSON with no schema enforcement at parse time (readGeminiSettings casts `parsed as GeminiSettings` without validating hooks[event]'s shape, per src/bridges/gemini_install.ts::readGeminiSettings), so a hand-edited file can hold a bare string under a key installGemini expects to be an array of matcher-group objects.
  it('does not corrupt a hooks.<Event> field that holds a scalar string instead of an array into a garbled array of characters', () => {
    const p = geminiSettingsPath()
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, JSON.stringify({ hooks: { BeforeTool: 'oops' } }))

    installGemini()

    const settings = readSettings()
    const beforeTool = settings.hooks?.['BeforeTool']
    expect(Array.isArray(beforeTool)).toBe(true)
    // Every entry must be a real matcher-group object (has a `hooks` array); none may be a stray single character spread out of the original scalar string.
    for (const entry of beforeTool ?? []) {
      expect(typeof entry).toBe('object')
      expect(Array.isArray((entry as GeminiMatcherGroup).hooks)).toBe(true)
    }
  })

  it('upgrades a legacy bare "token-goat hook <event>" command to the current exec-path-hardened form on re-install, instead of treating it as already installed (regression: installGemini used to gate on isGeminiTokenGoatCommand, which also matches the legacy form, so a pre-hardening install never got upgraded)', () => {
    const p = geminiSettingsPath()
    fs.mkdirSync(path.dirname(p), { recursive: true })
    const legacySettings = {
      hooks: {
        BeforeTool: [
          { matcher: '^(run_shell_command)$', hooks: [{ type: 'command', command: 'token-goat hook pre_tool_use' }] },
        ],
        AfterTool: [
          { matcher: '^(run_shell_command)$', hooks: [{ type: 'command', command: 'token-goat hook post_tool_use' }] },
        ],
        PreCompress: [{ hooks: [{ type: 'command', command: 'token-goat hook pre_compact' }] }],
      },
    }
    fs.writeFileSync(p, JSON.stringify(legacySettings, null, 2))

    const result = installGemini()
    expect(result.alreadyInstalled).toBe(false)

    const settings = readSettings()
    const allCommands = [
      ...commandsFor(settings, 'BeforeTool'),
      ...commandsFor(settings, 'AfterTool'),
      ...commandsFor(settings, 'PreCompress'),
    ]
    // The legacy bare command must be gone entirely -- upgraded in place, not left as a dead duplicate.
    expect(allCommands.some((c) => c === 'token-goat hook pre_tool_use')).toBe(false)
    expect(allCommands.some((c) => c === 'token-goat hook post_tool_use')).toBe(false)
    expect(allCommands.some((c) => c === 'token-goat hook pre_compact')).toBe(false)
    // Every remaining matcher's ^(run_shell_command)$ / no-matcher group now carries the current, hardened form.
    for (const command of commandsFor(settings, 'BeforeTool')) {
      expect(command).toContain(quotedHookPath(process.execPath))
      expect(command).toContain(quotedHookPath(process.argv[1]!))
    }
    for (const command of commandsFor(settings, 'AfterTool')) {
      expect(command).toContain(quotedHookPath(process.execPath))
      expect(command).toContain(quotedHookPath(process.argv[1]!))
    }
    expect(isGeminiInstalled()).toBe(true)
  })
})

describe('isGeminiInstalled / uninstallGemini', () => {
  it('isGeminiInstalled is false before install, true after', () => {
    expect(isGeminiInstalled()).toBe(false)
    installGemini()
    expect(isGeminiInstalled()).toBe(true)
  })

  it('isGeminiInstalled is false when only some of the required entries are present', () => {
    installGemini()
    const p = geminiSettingsPath()
    const settings = readSettings()
    // Delete one required group (AfterTool's Bash matcher) to simulate a partial/tampered install.
    settings.hooks = settings.hooks ?? {}
    settings.hooks['AfterTool'] = (settings.hooks['AfterTool'] ?? []).filter(
      (g) => g.matcher !== '^(run_shell_command)$',
    )
    fs.writeFileSync(p, JSON.stringify(settings, null, 2))

    expect(isGeminiInstalled()).toBe(false)

    // installGemini tops up what's missing.
    installGemini()
    expect(isGeminiInstalled()).toBe(true)
  })

  it('uninstallGemini removes the hook entries and returns true', () => {
    installGemini()
    expect(uninstallGemini()).toBe(true)
    expect(isGeminiInstalled()).toBe(false)

    // Install created settings.json from nothing, so uninstall removes it rather than leaving `{}`.
    expect(fs.existsSync(geminiSettingsPath())).toBe(false)
  })

  it('uninstallGemini returns false when nothing is installed', () => {
    expect(uninstallGemini()).toBe(false)
  })

  it('uninstall leaves unrelated settings.json keys and hook entries intact', () => {
    const p = geminiSettingsPath()
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(
      p,
      JSON.stringify(
        {
          theme: 'dark',
          hooks: {
            BeforeTool: [{ matcher: 'my_own_tool', hooks: [{ type: 'command', command: 'my-own-hook.sh' }] }],
          },
        },
        null,
        2,
      ),
    )

    installGemini()
    uninstallGemini()

    const settings = readSettings()
    expect(settings['theme']).toBe('dark')
    const beforeCommands = commandsFor(settings, 'BeforeTool')
    expect(beforeCommands).toContain('my-own-hook.sh')
    expect(beforeCommands.some((c) => c.includes('hook pre_tool_use'))).toBe(false)
  })

  it('does not strip an unrelated hook whose command merely contains "token-goat hook" as a substring inside a longer identifier (regression: isGeminiTokenGoatCommand used an unanchored .includes() check, so a lookalike command name would be misidentified as ours and deleted on uninstall)', () => {
    const p = geminiSettingsPath()
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(
      p,
      JSON.stringify(
        {
          hooks: {
            BeforeTool: [
              { matcher: 'my_own_tool', hooks: [{ type: 'command', command: 'my-wrapper-token-goat hooked-script.sh' }] },
            ],
          },
        },
        null,
        2,
      ),
    )

    installGemini()
    uninstallGemini()

    const settings = readSettings()
    const beforeCommands = commandsFor(settings, 'BeforeTool')
    expect(beforeCommands).toContain('my-wrapper-token-goat hooked-script.sh')
  })

  it('does not recognize a same-shape command from an unrelated tool as token-goat\'s own (regression: GEMINI_COMMAND_PATTERN matched any "<quoted-path>" "<quoted-path>" hook <event> SHAPE regardless of whether the paths referenced token-goat at all)', () => {
    const p = geminiSettingsPath()
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(
      p,
      JSON.stringify(
        {
          hooks: {
            BeforeTool: [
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

    installGemini()
    uninstallGemini()

    // The unrelated lookalike command must survive both an install (which tops up token-goat's own entries alongside it) and an uninstall (which must not mistake it for token-goat's own entry and strip it).
    const settings = readSettings()
    const beforeCommands = commandsFor(settings, 'BeforeTool')
    expect(beforeCommands).toContain('"C:/some/other/node.exe" "C:/some/other/tool.js" hook pre_tool_use')
    // A real token-goat-authored command of the identical shape (this process's own actual execPath/entryPath, exactly what installGemini() itself writes) IS recognized and gets removed by the same uninstall -- only the unrelated lookalike (whose paths never reference process.execPath) remains.
    expect(beforeCommands.some((c) => c.includes(process.execPath))).toBe(false)
  })

  it('backs settings.json up before a rewrite, then removes only the backups it made itself', () => {
    installGemini()
    const p = geminiSettingsPath()
    // Hand-edited back to an empty object, so the second install has something to write and therefore something to back up first.
    fs.writeFileSync(p, '{}\n')
    installGemini()

    const dir = path.dirname(p)
    const backups = () => fs.readdirSync(dir).filter((f) => f.startsWith('settings.json.bak.')).sort()

    expect(backups()).toHaveLength(1)
    expect(fs.readFileSync(path.join(dir, backups()[0] as string), 'utf8')).toBe('{}\n')

    // A copy the user made by hand: same name shape, never recorded, so it has to survive.
    const decoy = `${p}.bak.keep-this`
    fs.writeFileSync(decoy, 'user copy')

    uninstallGemini()

    expect(backups()).toEqual(['settings.json.bak.keep-this'])
    expect(fs.readFileSync(decoy, 'utf8')).toBe('user copy')
  })
})

import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { dump as dumpYaml, load as loadYaml } from 'js-yaml'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { hermesHookCommandFor } from '../src/bridges/hermes.js'
import { createdBackupsFor } from '../src/bridges/created_configs.js'
import { HERMES_EVENT_TO_TG } from '../src/bridges/hermes_hooks.js'
import {
  HermesConfigParseError,
  HermesConfigRefusedError,
  hermesHomeDir,
  installHermes,
  uninstallHermes,
} from '../src/bridges/hermes_install.js'
import { SHIM_FALLBACK_TIMEOUT_MS, SHIM_FILE } from '../src/bridges/shim_common.js'
import { bundleTg, makeBundleProject } from './helpers/bundle.js'

// provenance: FORMAT-DERIVED from herm3 probe_report.md "Final config.yaml used" (C:/tgwt/hermes_probe), hook shape only.
const PROBE_CONFIG = `plugins:
  enabled:
    - tgprobe
hooks:
  pre_tool_call:
    - command: "python -I C:/tgwt/hermes_probe/deny_hook.py"
      matcher: "read_file"
      timeout: 20
`

function sha256(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

function readYaml(file: string): Record<string, unknown> {
  return loadYaml(fs.readFileSync(file, 'utf8')) as Record<string, unknown>
}

describe('installHermes / uninstallHermes', () => {
  let tmp: string
  let home: string
  let configPath: string
  let shimPath: string
  let pluginDir: string
  let previousHome: string | undefined

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hermes-install-'))
    home = path.join(tmp, 'hermes')
    previousHome = process.env.HERMES_HOME
    process.env.HERMES_HOME = home
    configPath = path.join(home, 'config.yaml')
    shimPath = path.join(home, 'hooks', SHIM_FILE)
    pluginDir = path.join(home, 'plugins', 'token-goat')
  })

  afterEach(() => {
    if (previousHome === undefined) delete process.env.HERMES_HOME
    else process.env.HERMES_HOME = previousHome
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('fresh install then uninstall leaves no config, shim or plugin dir', () => {
    installHermes()
    expect(fs.existsSync(configPath)).toBe(true)
    expect(fs.existsSync(shimPath)).toBe(true)
    expect(fs.existsSync(pluginDir)).toBe(true)
    uninstallHermes()
    expect(fs.existsSync(configPath)).toBe(false)
    expect(fs.existsSync(shimPath)).toBe(false)
    expect(fs.existsSync(pluginDir)).toBe(false)
  })

  it('install then uninstall over an existing config restores its sha256 exactly', () => {
    fs.mkdirSync(home, { recursive: true })
    fs.writeFileSync(configPath, PROBE_CONFIG)
    const before = sha256(configPath)
    installHermes()
    expect(sha256(configPath)).not.toBe(before)
    uninstallHermes()
    expect(sha256(configPath)).toBe(before)
    expect(createdBackupsFor(configPath)).toEqual([])
  })

  it('a second install changes no byte', () => {
    fs.mkdirSync(home, { recursive: true })
    fs.writeFileSync(configPath, PROBE_CONFIG)
    installHermes()
    const files = [configPath, shimPath, path.join(pluginDir, 'plugin.yaml'), path.join(pluginDir, '__init__.py')]
    const first = files.map((f) => fs.readFileSync(f))
    const second = installHermes()
    expect(second.alreadyInstalled).toBe(true)
    expect(files.map((f) => fs.readFileSync(f))).toEqual(first)
  })

  it('installs a commented config and keeps every original line in order, comments included', () => {
    fs.mkdirSync(home, { recursive: true })
    const original = `# my hooks, kept by hand\n${PROBE_CONFIG}# trailing note\n`
    fs.writeFileSync(configPath, original)
    installHermes()
    const outLines = fs.readFileSync(configPath, 'utf8').split('\n')
    let j = 0
    for (const line of original.split('\n')) {
      while (j < outLines.length && outLines[j] !== line) j += 1
      expect(j < outLines.length, `original line kept in order: ${line}`).toBe(true)
      j += 1
    }
    expect(readYaml(configPath).hooks as object).toHaveProperty('pre_tool_call')
    // Compare the parsed command: the writer double-quotes each one, so the raw text escapes its quotes.
    const preToolCall = (readYaml(configPath).hooks as Record<string, { command: string }[]>)['pre_tool_call']!
    expect(preToolCall.map((hook) => hook.command)).toContain(hermesHookCommandFor(shimPath, 'pre_tool_use'))
    expect(fs.existsSync(shimPath)).toBe(true)
  })

  it('a commented config installs and uninstalls back to its original bytes', () => {
    fs.mkdirSync(home, { recursive: true })
    const original = `# my hooks, kept by hand\n${PROBE_CONFIG}`
    fs.writeFileSync(configPath, original)
    installHermes()
    expect(uninstallHermes()).toBe(true)
    expect(fs.readFileSync(configPath, 'utf8')).toBe(original)
    expect(fs.existsSync(shimPath)).toBe(false)
  })

  it('a commented config with no final newline installs and uninstalls back to its original bytes', () => {
    fs.mkdirSync(home, { recursive: true })
    const original = `# my hooks, kept by hand\n${PROBE_CONFIG.replace(/\n$/, '')}`
    expect(original.endsWith('\n')).toBe(false)
    fs.writeFileSync(configPath, original)
    installHermes()
    expect(uninstallHermes()).toBe(true)
    expect(fs.readFileSync(configPath, 'utf8')).toBe(original)
  })

  it('without a backup, a commented config with no final newline still uninstalls to its original bytes', () => {
    fs.mkdirSync(home, { recursive: true })
    const original = `# my hooks, kept by hand\n${PROBE_CONFIG.replace(/\n$/, '')}`
    fs.writeFileSync(configPath, original)
    installHermes()
    for (const backup of createdBackupsFor(configPath)) fs.rmSync(backup)
    expect(uninstallHermes()).toBe(true)
    expect(fs.readFileSync(configPath, 'utf8')).toBe(original)
  })

  it('without a backup, a user line identical to a token-goat line placed before token-goat\'s block survives uninstall', () => {
    fs.mkdirSync(home, { recursive: true })
    fs.writeFileSync(configPath, `# my hooks, kept by hand\nother:\n  items:\n    - token-goat\n${PROBE_CONFIG}`)
    installHermes()
    for (const backup of createdBackupsFor(configPath)) fs.rmSync(backup)
    expect(uninstallHermes()).toBe(true)
    const after = readYaml(configPath)
    expect((after.other as { items: unknown[] }).items).toEqual(['token-goat'])
    expect((after.plugins as { enabled: unknown[] }).enabled).toEqual(['tgprobe'])
  })

  it('a refused uninstall leaves Hermes fully wired and its message names the manual step', () => {
    fs.mkdirSync(home, { recursive: true })
    fs.writeFileSync(configPath, `# my hooks, kept by hand\n${PROBE_CONFIG}`)
    installHermes()
    const lines = fs.readFileSync(configPath, 'utf8').split('\n')
    const shim = lines.findIndex((line) => line.includes('token-goat-shim'))
    const timeout = lines.findIndex((line, i) => i > shim && /timeout: \d+$/.test(line))
    expect(timeout).toBeGreaterThan(-1)
    lines[timeout] = `${lines[timeout]} # tuned`
    fs.writeFileSync(configPath, lines.join('\n'))
    const edited = fs.readFileSync(configPath, 'utf8')
    let caught: unknown
    try {
      uninstallHermes()
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(HermesConfigRefusedError)
    expect((caught as Error).message).toContain('Remove these token-goat hook entries')
    expect(fs.readFileSync(configPath, 'utf8')).toBe(edited)
    expect(fs.existsSync(shimPath)).toBe(true)
    expect(fs.existsSync(pluginDir)).toBe(true)
  })

  it('writes each hook command equal to hermesHookCommandFor for its token-goat event', () => {
    installHermes()
    const hooks = readYaml(configPath).hooks as Record<string, { command: string }[]>
    for (const [hermesEvent, tgEvent] of HERMES_EVENT_TO_TG) {
      expect(hooks[hermesEvent][0].command).toBe(hermesHookCommandFor(shimPath, tgEvent))
    }
  })

  it('lists token-goat once in plugins.enabled and keeps the other plugin', () => {
    fs.mkdirSync(home, { recursive: true })
    fs.writeFileSync(configPath, PROBE_CONFIG)
    installHermes()
    installHermes()
    expect((readYaml(configPath).plugins as { enabled: unknown[] }).enabled).toEqual(['tgprobe', 'token-goat'])
  })

  it('never writes hooks_auto_accept or HERMES_ACCEPT_HOOKS into config or shim', () => {
    installHermes()
    const pattern = /hooks_auto_accept|HERMES_ACCEPT_HOOKS/
    expect(fs.readFileSync(configPath, 'utf8')).not.toMatch(pattern)
    expect(fs.readFileSync(shimPath, 'utf8')).not.toMatch(pattern)
  })

  it('uses HERMES_HOME as the home, ahead of the platform default', () => {
    expect(hermesHomeDir()).toBe(path.resolve(home))
    installHermes()
    expect(fs.existsSync(configPath)).toBe(true)
  })

  it('refuses an unparseable config before any write', () => {
    fs.mkdirSync(home, { recursive: true })
    fs.writeFileSync(configPath, 'plugins: [\n')
    expect(() => installHermes()).toThrow(HermesConfigParseError)
    expect(fs.readFileSync(configPath, 'utf8')).toBe('plugins: [\n')
    expect(fs.existsSync(shimPath)).toBe(false)
  })

  it('names the typo in one line and never prints the lines around it, which may hold a secret', () => {
    fs.mkdirSync(home, { recursive: true })
    // HAND-DERIVED: a made-up key beside an unterminated flow sequence, which js-yaml quotes with the lines around it.
    fs.writeFileSync(configPath, 'api_key: sk-FAKE-hermes-secret-0001\nplugins: [\napi_key2: sk-FAKE-hermes-secret-0002\n')
    let message = ''
    try { installHermes() } catch (e) { message = (e as Error).message }
    expect(message).toContain('cannot be read as YAML mapping')
    expect(message).not.toContain('sk-FAKE')
    expect(message).not.toContain('\n')
  })

  it('a commented config with token-goat\'s block pasted twice is refused by uninstall and left byte-identical', () => {
    fs.mkdirSync(home, { recursive: true })
    fs.writeFileSync(configPath, `# my hooks, kept by hand\n${PROBE_CONFIG}`)
    installHermes()
    const lines = fs.readFileSync(configPath, 'utf8').split('\n')
    const shim = lines.findIndex((line) => line.includes('token-goat-shim'))
    const timeout = lines.findIndex((line, i) => i > shim && /timeout: \d+$/.test(line))
    expect(timeout).toBeGreaterThan(-1)
    lines.splice(timeout + 1, 0, '    # pasted again', ...lines.slice(shim, timeout + 1))
    const pasted = lines.join('\n')
    fs.writeFileSync(configPath, pasted)
    for (const backup of createdBackupsFor(configPath)) fs.rmSync(backup)

    expect(() => uninstallHermes()).toThrow(HermesConfigRefusedError)
    expect(fs.readFileSync(configPath, 'utf8')).toBe(pasted)
  })

  it('uninstall with no backup strips only token-goat entries and keeps the user hook', () => {
    fs.mkdirSync(home, { recursive: true })
    fs.writeFileSync(configPath, PROBE_CONFIG)
    installHermes()
    for (const backup of createdBackupsFor(configPath)) fs.rmSync(backup)
    uninstallHermes()
    const after = readYaml(configPath)
    expect(Object.keys(after.hooks as Record<string, unknown>)).toEqual(['pre_tool_call'])
    const kept = (after.hooks as Record<string, { command: string }[]>).pre_tool_call
    expect(kept).toHaveLength(1)
    expect(kept[0].command).toContain('deny_hook.py')
    expect((after.plugins as { enabled: unknown[] }).enabled).toEqual(['tgprobe'])
  })

  it('uninstall keeps a user hook whose command only mentions token-goat', () => {
    fs.mkdirSync(home, { recursive: true })
    fs.writeFileSync(configPath, PROBE_CONFIG)
    installHermes()
    const config = readYaml(configPath) as { hooks: Record<string, { command: string; timeout: number }[]> }
    config.hooks['pre_tool_call']!.push({ command: 'python -I /opt/notes/notify.py --project token-goat', timeout: 5 })
    fs.writeFileSync(configPath, dumpYaml(config, { lineWidth: -1 }))
    for (const backup of createdBackupsFor(configPath)) fs.rmSync(backup)
    uninstallHermes()
    const commands = (readYaml(configPath).hooks as Record<string, { command: string }[]>)['pre_tool_call']!.map((h) => h.command)
    expect(commands).toContain('python -I /opt/notes/notify.py --project token-goat')
  })

  it('the shim fallback cap for Hermes sits under the hook timeout Hermes is given', () => {
    installHermes()
    const timeoutSeconds = (readYaml(configPath).hooks as Record<string, { timeout: number }[]>)['pre_tool_call']![0]!.timeout
    expect(SHIM_FALLBACK_TIMEOUT_MS.hermes).toBeLessThan(timeoutSeconds * 1000)
  })

  it('uninstall refusal names the token-goat entries to remove, never the install snippet', () => {
    fs.mkdirSync(home, { recursive: true })
    const command = hermesHookCommandFor(shimPath, 'pre_tool_use')
    fs.writeFileSync(
      configPath,
      `# my hooks, kept by hand\nplugins:\n  enabled:\n    - token-goat\nhooks:\n  pre_tool_call:\n    - command: ${JSON.stringify(command)}\n      timeout: 20\n`,
    )
    let caught: unknown
    try {
      uninstallHermes()
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(HermesConfigRefusedError)
    const refusal = caught as HermesConfigRefusedError
    // Compare the parsed command: the dump quotes it, so the raw snippet text can differ from the command.
    const snippetHooks = (loadYaml(refusal.snippet) as Record<string, Record<string, { command: string }[]>>).hooks!
    expect(snippetHooks['pre_tool_call']!.map((hook) => hook.command)).toContain(command)
    expect(refusal.snippet).not.toContain('hooks: {}')
    expect(refusal.message).toContain('Remove these')
    expect(fs.readFileSync(configPath, 'utf8')).toContain('# my hooks, kept by hand')
  })

  it('a # inside a quoted scalar is not a comment, so install still writes', () => {
    fs.mkdirSync(home, { recursive: true })
    fs.writeFileSync(
      configPath,
      `plugins:\n  enabled:\n    - tgprobe\nhooks:\n  pre_tool_call:\n    - command: "python -I C:/tgwt/hermes_probe/deny_hook.py --tag 'a # b'"\n      timeout: 20\n`,
    )
    expect(() => installHermes()).not.toThrow()
    const commands = (readYaml(configPath).hooks as Record<string, { command: string }[]>)['pre_tool_call']!.map((h) => h.command)
    expect(commands).toContain("python -I C:/tgwt/hermes_probe/deny_hook.py --tag 'a # b'")
    expect(fs.readFileSync(configPath, 'utf8')).toContain('a # b')
  })

  it('a quote that follows a colon without a space is not a scalar start, so install keeps a real comment after it (herm27 item 5)', () => {
    fs.mkdirSync(home, { recursive: true })
    fs.writeFileSync(configPath, `plugins:\n  enabled:\n    - tgprobe\nhooks:\n  pre_tool_call:\n    - command: "python -I C:/tgwt/hermes_probe/deny_hook.py"\n      timeout: 20\nnotes: a :'b # c'\n`)
    expect(() => installHermes()).not.toThrow()
    expect(fs.readFileSync(configPath, 'utf8')).toContain("notes: a :'b # c'")
  })

  it('a quote after a comma in a block scalar keeps its real comment, so install writes', () => {
    fs.mkdirSync(home, { recursive: true })
    fs.writeFileSync(configPath, `plugins:\n  enabled:\n    - tgprobe\nhooks:\n  pre_tool_call:\n    - command: a, 'b # keep\n      timeout: 20\n`)
    expect(() => installHermes()).not.toThrow()
    expect(fs.readFileSync(configPath, 'utf8')).toContain("- command: a, 'b # keep\n")
  })

  it('a quote after a comma inside a flow collection is a scalar, so a # in it is not a comment', () => {
    fs.mkdirSync(home, { recursive: true })
    fs.writeFileSync(configPath, `plugins:\n  enabled:\n    - tgprobe\nhooks:\n  pre_tool_call:\n    - command: "python -I C:/tgwt/hermes_probe/deny_hook.py"\n      timeout: 20\nnotes: [a, 'b # c']\n`)
    expect(() => installHermes()).not.toThrow()
  })

  it('an apostrophe after a space in a plain scalar keeps its real comment, so install writes', () => {
    fs.mkdirSync(home, { recursive: true })
    fs.writeFileSync(configPath, `hooks:\n  pre_tool_call:\n    - command: don 't # keep\n      timeout: 20\n`)
    expect(() => installHermes()).not.toThrow()
    expect(fs.readFileSync(configPath, 'utf8')).toContain("- command: don 't # keep\n")
  })

  it('a real comment after a plain scalar is kept by install, which adds token-goat beside it', () => {
    fs.mkdirSync(home, { recursive: true })
    fs.writeFileSync(configPath, `plugins:\n  enabled:\n    - tgprobe # kept by hand\n`)
    expect(() => installHermes()).not.toThrow()
    expect(fs.readFileSync(configPath, 'utf8')).toContain('    - tgprobe # kept by hand\n    - token-goat\n')
  })

  it('a real comment after an apostrophe in a plain scalar is kept by install', () => {
    fs.mkdirSync(home, { recursive: true })
    fs.writeFileSync(configPath, `hooks:\n  pre_tool_call:\n    - command: echo it's # kept\n      timeout: 20\n`)
    expect(() => installHermes()).not.toThrow()
    expect(fs.readFileSync(configPath, 'utf8')).toContain("- command: echo it's # kept\n")
  })

  it('refuses a commented config the line edit cannot place, and leaves it byte-identical', () => {
    fs.mkdirSync(home, { recursive: true })
    const original = '# my hooks, kept by hand\nhooks: {}\n'
    fs.writeFileSync(configPath, original)
    expect(() => installHermes()).toThrow(HermesConfigRefusedError)
    expect(fs.readFileSync(configPath, 'utf8')).toBe(original)
    expect(fs.existsSync(shimPath)).toBe(false)
  })

  // provenance: HAND-DERIVED from the commented PROBE_CONFIG above; the test sets one token-goat timeout to 99.
  it('F0-1: a reinstall over a stale token-goat entry in a commented config replaces it instead of refusing', () => {
    const ourHooks = (): { command: string; timeout?: number }[] =>
      Object.values(readYaml(configPath).hooks as Record<string, { command: string; timeout?: number }[]>)
        .flat()
        .filter((hook) => hook.command.includes(shimPath))
    fs.mkdirSync(home, { recursive: true })
    fs.writeFileSync(configPath, `# my hooks, kept by hand\n${PROBE_CONFIG}`)
    installHermes()
    const oursBefore = ourHooks().length
    const lines = fs.readFileSync(configPath, 'utf8').split('\n')
    const shim = lines.findIndex((line) => line.includes('token-goat-shim'))
    const timeout = lines.findIndex((line, i) => i > shim && /timeout: \d+$/.test(line))
    expect(timeout).toBeGreaterThan(-1)
    lines[timeout] = (lines[timeout] ?? '').replace(/\d+$/, '99')
    fs.writeFileSync(configPath, lines.join('\n'))
    for (const backup of createdBackupsFor(configPath)) fs.rmSync(backup)

    installHermes()

    const config = readYaml(configPath)
    expect(ourHooks()).toHaveLength(oursBefore)
    expect(ourHooks().some((hook) => hook.timeout === 99)).toBe(false)
    const hooks = config.hooks as Record<string, { command: string }[]>
    expect(hooks['pre_tool_call']?.some((hook) => hook.command.includes('deny_hook.py'))).toBe(true)
    expect(config.plugins).toEqual({ enabled: ['tgprobe', 'token-goat'] })
  })

  // provenance: HAND-DERIVED: plugins.enabled items at the key's own indent, not PROBE_CONFIG's two-space form.
  it('S4-11: install adds a plugin at the indent the list already uses, and uninstall restores the bytes', () => {
    fs.mkdirSync(home, { recursive: true })
    const original = '# my hooks, kept by hand\nplugins:\n  enabled:\n  - tgprobe\nhooks:\n  pre_tool_call:\n    - command: "python -I C:/tgwt/hermes_probe/deny_hook.py"\n      matcher: "read_file"\n      timeout: 20\n'
    fs.writeFileSync(configPath, original)
    installHermes()
    expect(readYaml(configPath).plugins).toEqual({ enabled: ['tgprobe', 'token-goat'] })
    for (const backup of createdBackupsFor(configPath)) fs.rmSync(backup)
    expect(uninstallHermes()).toBe(true)
    expect(fs.readFileSync(configPath, 'utf8')).toBe(original)
  })

  // provenance: HAND-DERIVED: install's plugin line is also a user's own list item under skills, later.
  it('S4-12: uninstall takes token-goat\'s line from plugins.enabled, not an identical line under another key', () => {
    fs.mkdirSync(home, { recursive: true })
    const original = `# my hooks, kept by hand\nplugins:\n  enabled:\n    - tgprobe\nskills:\n    - token-goat\n${PROBE_CONFIG.slice(PROBE_CONFIG.indexOf('hooks:'))}`
    fs.writeFileSync(configPath, original)
    installHermes()
    for (const backup of createdBackupsFor(configPath)) fs.rmSync(backup)
    expect(uninstallHermes()).toBe(true)
    expect(fs.readFileSync(configPath, 'utf8')).toBe(original)
  })

  // provenance: HAND-DERIVED: quoted yes, no, on, off and numbers in a config the user edits after install, then uninstalls.
  it('U1: uninstall after a user edit keeps the quoted scalars and the backup of the original', () => {
    fs.mkdirSync(home, { recursive: true })
    const original = "plugins:\n  enabled:\n    - tgprobe\nsettings:\n  mode: 'no'\n  flag: 'on'\n  off_flag: 'off'\n  yes_flag: 'yes'\n  count: 3\n  version: '1.10'\n"
    fs.writeFileSync(configPath, original)
    installHermes()
    fs.writeFileSync(configPath, `${fs.readFileSync(configPath, 'utf8')}user_key: added later\n`)
    uninstallHermes()
    const kept = readYaml(configPath)
    expect(kept['user_key']).toBe('added later')
    expect(kept['settings']).toEqual({ mode: 'no', flag: 'on', off_flag: 'off', yes_flag: 'yes', count: 3, version: '1.10' })
    const backups = createdBackupsFor(configPath)
    expect(backups.length).toBeGreaterThan(0)
    expect(backups.some((b) => fs.existsSync(b) && fs.readFileSync(b, 'utf8') === original)).toBe(true)
  })

  // provenance: HAND-DERIVED: PROBE_CONFIG with its LF endings rewritten to CRLF, under one LF comment line.
  it('S4-13: install keeps each original line\'s own line ending', () => {
    fs.mkdirSync(home, { recursive: true })
    fs.writeFileSync(configPath, `# my hooks, kept by hand\n${PROBE_CONFIG.replace(/\n/g, '\r\n')}`)
    installHermes()
    const text = fs.readFileSync(configPath, 'utf8')
    expect(text.startsWith('# my hooks, kept by hand\n')).toBe(true)
    expect(text).toContain('plugins:\r\n')
  })
  // provenance: HAND-DERIVED: PROBE_CONFIG's hook items at the event key's own indent, not four-space.
  it('S4-11b: install adds token-goat hook items at the indent the event list already uses', () => {
    fs.mkdirSync(home, { recursive: true })
    const original = '# my hooks, kept by hand\nplugins:\n  enabled:\n    - tgprobe\nhooks:\n  pre_tool_call:\n  - command: "python -I C:/tgwt/hermes_probe/deny_hook.py"\n    matcher: "read_file"\n    timeout: 20\n'
    fs.writeFileSync(configPath, original)
    installHermes()
    const hooks = readYaml(configPath).hooks as Record<string, { command: string }[]>
    expect(hooks['pre_tool_call']?.length ?? 0).toBeGreaterThan(1)
    expect(hooks['pre_tool_call']?.some((hook) => hook.command.includes('deny_hook.py'))).toBe(true)
    for (const backup of createdBackupsFor(configPath)) fs.rmSync(backup)
    expect(uninstallHermes()).toBe(true)
    expect(fs.readFileSync(configPath, 'utf8')).toBe(original)
  })
})

describe('the Hermes fixtures carry no local account directory', () => {
  it('replaces the user name in every fixture under tests/fixtures/hermes', () => {
    const dir = fileURLToPath(new URL('./fixtures/hermes/', import.meta.url))
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'))
    expect(files.length).toBeGreaterThan(0)
    for (const file of files) {
      expect(fs.readFileSync(path.join(dir, file), 'utf8'), file).not.toMatch(/Users\\\\(?!user\\\\)/)
    }
  })
})

describe('install --hermes and uninstall --hermes through the built bundle', () => {
  // The bundle gets a throwaway HOME and HERMES_HOME under its own temp root; spawnSync kills the child on timeout and reaps it on return.
  it('uninstall --hermes returns config.yaml to the bytes it had before install --hermes', () => {
    const { root, project, env } = makeBundleProject('tg-hermes-bundle-')
    try {
      const hermes = path.join(root, 'hermes')
      const config = path.join(hermes, 'config.yaml')
      fs.mkdirSync(hermes, { recursive: true })
      fs.writeFileSync(config, PROBE_CONFIG)
      const hermesEnv = { ...env, HERMES_HOME: hermes }
      const before = sha256(config)
      const installed = bundleTg(project, hermesEnv, ['install', '--dev', '--hermes'])
      expect(installed.status, installed.stderr).toBe(0)
      expect(sha256(config)).not.toBe(before)
      const removed = bundleTg(project, hermesEnv, ['uninstall', '--hermes'])
      expect(removed.status, removed.stderr).toBe(0)
      expect(sha256(config)).toBe(before)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('install --hermes keeps every line of a commented config.yaml and exits 0', () => {
    const { root, project, env } = makeBundleProject('tg-hermes-commented-')
    try {
      const hermes = path.join(root, 'hermes')
      const config = path.join(hermes, 'config.yaml')
      fs.mkdirSync(hermes, { recursive: true })
      const original = `# my hooks, kept by hand\n${PROBE_CONFIG}`
      fs.writeFileSync(config, original)
      const res = bundleTg(project, { ...env, HERMES_HOME: hermes }, ['install', '--dev', '--hermes'])
      expect(res.status, res.stderr).toBe(0)
      expect(fs.readFileSync(config, 'utf8').startsWith('# my hooks, kept by hand\n')).toBe(true)
      expect(fs.existsSync(path.join(hermes, 'hooks'))).toBe(true)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

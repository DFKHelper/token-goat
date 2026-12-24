/** Hermes installer review fixes (2.9.38), via the public entry points. */
// PROVENANCE: HAND-DERIVED: each config text is YAML this test writes, not output of the implementation.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { dump as dumpYaml, load as loadYaml } from 'js-yaml'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { HERMES_EVENT_TO_TG } from '../src/bridges/hermes_hooks.js'
import {
  HermesConfigParseError,
  HermesConfigRefusedError,
  installHermes,
  uninstallHermes,
  wiredHermesHookWords,
} from '../src/bridges/hermes_install.js'
import { SHIM_FILE } from '../src/bridges/shim_common.js'

/** Hook commands in a config text, found by parsing it, so a substring match cannot satisfy a row. */
function hookCommandsIn(text: string): unknown[] {
  if (text.trim() === '') return []
  const config = (loadYaml(text) ?? {}) as { hooks?: Record<string, Array<{ command?: unknown }>> }
  return Object.values(config.hooks ?? {}).flat().map((entry) => entry.command)
}

describe('Hermes installer review fixes (2.9.38)', () => {
  let tmp = ''
  let configPath = ''
  let shimPath = ''
  let pluginDir = ''
  let savedHome: string | undefined

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hermes-review-'))
    const home = path.join(tmp, 'hermes')
    fs.mkdirSync(home, { recursive: true })
    savedHome = process.env.HERMES_HOME
    process.env.HERMES_HOME = home
    configPath = path.join(home, 'config.yaml')
    shimPath = path.join(home, 'hooks', SHIM_FILE)
    pluginDir = path.join(home, 'plugins', 'token-goat')
  })

  afterEach(() => {
    if (savedHome === undefined) delete process.env.HERMES_HOME
    else process.env.HERMES_HOME = savedHome
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  /** The config text on disk now, or empty when uninstall removed the file. */
  const configText = (): string => (fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : '')

  /** Adds a hook the user wrote, under the first Hermes event, to the installed config. */
  const addUserHook = (command: string): void => {
    const event = [...HERMES_EVENT_TO_TG.keys()][0] ?? ''
    const config = (loadYaml(configText()) ?? {}) as Record<string, unknown>
    const hooks = (config.hooks ?? {}) as Record<string, unknown[]>
    hooks[event] = [...(hooks[event] ?? []), { command }]
    config.hooks = hooks
    fs.writeFileSync(configPath, dumpYaml(config))
  }

  it('a hook whose command only extends the shim path is not counted as ours', () => {
    installHermes()
    const before = wiredHermesHookWords().entries.length
    expect(before).toBeGreaterThan(0)
    addUserHook(`${shimPath}.backup`)
    expect(wiredHermesHookWords().entries.length).toBe(before)
  })

  it('uninstall keeps a user hook whose command only extends the shim path', () => {
    installHermes()
    addUserHook(`${shimPath}.backup`)
    uninstallHermes()
    expect(hookCommandsIn(configText())).toContain(`${shimPath}.backup`)
  })

  it('uninstall leaves a user file in a pre-existing plugin __pycache__ alone', () => {
    const cache = path.join(pluginDir, '__pycache__')
    fs.mkdirSync(cache, { recursive: true })
    fs.writeFileSync(path.join(cache, 'user-note.txt'), 'keep me\n')
    uninstallHermes()
    expect(fs.existsSync(path.join(cache, 'user-note.txt'))).toBe(true)
  })

  it('control: uninstall still removes the plugin dir and its cache when install created them', () => {
    installHermes()
    const cache = path.join(pluginDir, '__pycache__')
    fs.mkdirSync(cache, { recursive: true })
    fs.writeFileSync(path.join(cache, 'hook.cpython-313.pyc'), 'bytecode\n')
    uninstallHermes()
    expect(fs.existsSync(pluginDir)).toBe(false)
  })

  it('install refuses a config.yaml that parses to a bare timestamp, and leaves it unchanged', () => {
    fs.writeFileSync(configPath, '2026-12-03\n')
    expect(() => installHermes()).toThrow(HermesConfigParseError)
    expect(configText()).toBe('2026-12-03\n')
  })

  it('install reports a config.yaml that is not a regular file as a parse error', () => {
    fs.mkdirSync(configPath)
    expect(() => installHermes()).toThrow(/not a regular file/)
  })

  it('uninstall reports a config.yaml that is not a regular file as a parse error', () => {
    fs.mkdirSync(configPath)
    expect(() => uninstallHermes()).toThrow(HermesConfigParseError)
  })

  it('an empty config.yaml installs and uninstalls back to its original bytes', () => {
    fs.writeFileSync(configPath, '')
    expect(() => installHermes()).not.toThrow()
    uninstallHermes()
    expect(fs.readFileSync(configPath, 'utf8')).toBe('')
  })

  it('a whitespace-only config.yaml installs and uninstalls back to its original bytes', () => {
    fs.writeFileSync(configPath, '  \n\n')
    expect(() => installHermes()).not.toThrow()
    uninstallHermes()
    expect(fs.readFileSync(configPath, 'utf8')).toBe('  \n\n')
  })

  it.each(['win32', 'linux'])('uninstall removes the hook commands install wrote for %s', (platform) => {
    const realPlatform = process.platform
    Object.defineProperty(process, 'platform', { value: platform })
    try {
      installHermes()
      expect(hookCommandsIn(configText()).some((c) => typeof c === 'string' && c.includes(shimPath))).toBe(true)
      uninstallHermes()
      expect(hookCommandsIn(configText()).some((c) => typeof c === 'string' && c.includes(shimPath))).toBe(false)
    } finally {
      Object.defineProperty(process, 'platform', { value: realPlatform })
    }
  })

  it('install accepts a quoted date string and keeps it a string', () => {
    fs.writeFileSync(configPath, 'label: "2026-12-03"\n')
    expect(() => installHermes()).not.toThrow()
    expect(configText()).toMatch(/label: ['"]2026-12-03['"]/)
    expect(loadYaml(configText())).toMatchObject({ label: '2026-12-03' })
  })

  it('control: install still refuses an unquoted date that the rewrite would re-type', () => {
    fs.writeFileSync(configPath, 'label: 2026-12-03\n')
    expect(() => installHermes()).toThrow(HermesConfigRefusedError)
  })

  it('install refuses an unquoted date in a block sequence', () => {
    fs.writeFileSync(configPath, 'tags:\n  - 2026-12-03\n')
    expect(() => installHermes()).toThrow(HermesConfigRefusedError)
  })

  it('install refuses an unquoted date in a flow sequence', () => {
    fs.writeFileSync(configPath, 'tags: [2026-12-03]\n')
    expect(() => installHermes()).toThrow(HermesConfigRefusedError)
  })

  it.each(['streaming: no', 'streaming: on', 'delay: 1:30', '2026-12-03: note', 'at: 2026-12-03T10:00:00Z'])('install refuses %s, which a rewrite would re-type, and writes nothing', (line) => {
    fs.writeFileSync(configPath, `${line}\n`)
    expect(() => installHermes()).toThrow(/a rewrite would re-type/)
    expect(configText()).toBe(`${line}\n`)
    expect(fs.existsSync(shimPath)).toBe(false)
  })

  it.each(['streaming: "no"', 'note: "seen, 2026-12-03"', 'streaming: true'])('install accepts %s', (line) => {
    fs.writeFileSync(configPath, `${line}\n`)
    expect(() => installHermes()).not.toThrow()
  })

  it('a comment-only config.yaml keeps its comment through install and returns to its original bytes', () => {
    fs.writeFileSync(configPath, '# my settings\n')
    installHermes()
    expect(configText()).toContain('# my settings')
    expect(hookCommandsIn(configText()).length).toBeGreaterThan(0)
    uninstallHermes()
    expect(configText()).toBe('# my settings\n')
  })

  it('install accepts a quoted date in a block sequence and keeps it quoted', () => {
    fs.writeFileSync(configPath, 'tags:\n  - "2026-12-03"\n')
    expect(() => installHermes()).not.toThrow()
    expect(configText()).toMatch(/- ['"]2026-12-03['"]/)
  })

  it('install accepts a quoted date in a flow sequence and keeps it quoted', () => {
    fs.writeFileSync(configPath, 'tags: ["2026-12-03"]\n')
    expect(() => installHermes()).not.toThrow()
    expect(configText()).toMatch(/['"]2026-12-03['"]/)
  })

  it('uninstall returns false when it changes nothing in a config it did not create', () => {
    const text = dumpYaml({ plugins: { enabled: [] } })
    fs.writeFileSync(configPath, text)
    expect(uninstallHermes()).toBe(false)
    expect(configText()).toBe(text)
  })

  it('control: uninstall returns true when it removes the shim, with no hook left in config', () => {
    installHermes()
    fs.writeFileSync(configPath, dumpYaml({ model: 'user-model' }))
    expect(uninstallHermes()).toBe(true)
    expect(fs.existsSync(shimPath)).toBe(false)
  })
})

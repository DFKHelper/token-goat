/** Hermes line edit: our rows are replaced or removed wherever they stand among the user's lines, via the public entry points. */
// PROVENANCE: HAND-DERIVED: each config text is YAML this test writes (js-yaml dump of plain objects plus literal lines), not output of the implementation.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { dump as dumpYaml, load as loadYaml } from 'js-yaml'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { HERMES_EVENT_TO_TG } from '../src/bridges/hermes_hooks.js'
import { installHermes, uninstallHermes } from '../src/bridges/hermes_install.js'
import { SHIM_FILE } from '../src/bridges/shim_common.js'

/** The dump width install itself uses, so a long command is one line as it is in a file install wrote. */
const dumpWide = (value: unknown): string => dumpYaml(value, { lineWidth: -1 })

type Hooks =Record<string, Array<{ command: string; timeout?: number }>>

describe('Hermes line edit keeps our rows in their place', () => {
  let tmp = ''
  let configPath = ''
  let shimPath = ''
  let savedHome: string | undefined
  const events = [...HERMES_EVENT_TO_TG.keys()]

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hermes-place-'))
    const home = path.join(tmp, 'hermes')
    fs.mkdirSync(home, { recursive: true })
    savedHome = process.env.HERMES_HOME
    process.env.HERMES_HOME = home
    configPath = path.join(home, 'config.yaml')
    shimPath = path.join(home, 'hooks', SHIM_FILE)
  })

  afterEach(() => {
    if (savedHome === undefined) delete process.env.HERMES_HOME
    else process.env.HERMES_HOME = savedHome
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  /** Our rows as an older install wrote them: the shim path then a stale argument, so a reinstall has to replace them. */
  const staleHooks = (userHook?: string): Hooks => {
    const hooks: Hooks = {}
    for (const event of events) hooks[event] = [{ command: `${shimPath} old`, timeout: 5 }]
    if (userHook !== undefined) hooks[events[0] ?? ''] = [...(hooks[events[0] ?? ''] ?? []), { command: userHook }]
    return hooks
  }
  const write = (text: string): void => fs.writeFileSync(configPath, text)
  const parsed = (): Record<string, unknown> => (loadYaml(fs.readFileSync(configPath, 'utf8')) ?? {}) as Record<string, unknown>
  const commandsOf = (event: string): string[] => ((parsed().hooks as Hooks | undefined)?.[event] ?? []).map((h) => h.command)

  it('a reinstall replaces our hooks when a key was saved after them', () => {
    write(`# my settings\n${dumpWide({ model: { default: 'm' }, hooks: staleHooks() })}hooks_auto_accept: true\n`)
    installHermes()
    expect(parsed().hooks_auto_accept).toBe(true)
    for (const event of events) {
      const commands = commandsOf(event)
      expect(commands).toHaveLength(1)
      expect(commands[0]).toContain(shimPath)
      expect(commands[0]).not.toContain(' old')
    }
    expect(fs.readFileSync(configPath, 'utf8')).toContain('# my settings\n')
  })

  it('a reinstall leaves a plugin listed after ours in its place', () => {
    write(`# my settings\n${dumpWide({ hooks: staleHooks() })}plugins:\n  enabled:\n    - token-goat\n    - user-plugin\n`)
    installHermes()
    expect((parsed().plugins as { enabled: string[] }).enabled).toEqual(['token-goat', 'user-plugin'])
    expect(commandsOf(events[0] ?? '')).toHaveLength(1)
  })

  it('a reinstall keeps a user hook added after ours under the same event', () => {
    write(`# my settings\n${dumpWide({ hooks: staleHooks('user-cmd') })}`)
    installHermes()
    const commands = commandsOf(events[0] ?? '')
    expect(commands).toHaveLength(2)
    expect(commands[0]).toBe('user-cmd')
    expect(commands[1]).toContain(shimPath)
    expect(commands[1]).not.toContain(' old')
  })

  it('an uninstall keeps a user hook added after ours under the same event', () => {
    write(`# my settings\n${dumpWide({ hooks: staleHooks('user-cmd') })}`)
    uninstallHermes()
    expect(commandsOf(events[0] ?? '')).toEqual(['user-cmd'])
    for (const event of events.slice(1)) expect(commandsOf(event)).toEqual([])
    expect(fs.readFileSync(configPath, 'utf8')).toContain('# my settings\n')
  })

  it('an uninstall keeps a plugin listed after ours', () => {
    write(`# my settings\n${dumpWide({ hooks: staleHooks() })}plugins:\n  enabled:\n    - token-goat\n    - user-plugin\n`)
    uninstallHermes()
    expect((parsed().plugins as { enabled: string[] }).enabled).toEqual(['user-plugin'])
    expect(parsed().hooks).toBeUndefined()
  })

  it('a first install reads an inline empty plugin list as empty', () => {
    write('# my settings\nplugins:\n  enabled: []\n')
    installHermes()
    expect((parsed().plugins as { enabled: string[] }).enabled).toEqual(['token-goat'])
    expect(commandsOf(events[0] ?? '')).toHaveLength(1)
    expect(fs.readFileSync(configPath, 'utf8')).toContain('# my settings\n')
  })
})

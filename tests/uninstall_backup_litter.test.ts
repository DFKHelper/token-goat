/** Uninstall restores only a backup without our rows, and takes its own backup copies and emptied folders with it, via the public entry points. */
// PROVENANCE: HAND-DERIVED: every config and instructions text is written by this test; backups are made by the installers' own backupFile calls.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { dump as dumpYaml, load as loadYaml } from 'js-yaml'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createdBackupsFor } from '../src/bridges/created_configs.js'
import { HERMES_EVENT_TO_TG } from '../src/bridges/hermes_hooks.js'
import { installHermes, uninstallHermes } from '../src/bridges/hermes_install.js'
import { JETBRAINS_GUIDANCE_BEGIN, installJetbrains, uninstallJetbrains } from '../src/bridges/jetbrains_install.js'
import { SHIM_FILE } from '../src/bridges/shim_common.js'

/** Every file under `dir` whose name holds `.bak.`, or none when the folder is gone. */
function backupsUnder(dir: string): string[] {
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((name) => name.includes('.bak.')).map((name) => path.join(dir, name))
}

describe('Hermes uninstall', () => {
  let tmp = ''
  let home = ''
  let configPath = ''
  let shimPath = ''
  let savedHome: string | undefined

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hermes-bak-'))
    home = path.join(tmp, 'hermes')
    fs.mkdirSync(home, { recursive: true })
    savedHome = process.env.HERMES_HOME
    process.env.HERMES_HOME = home
    configPath = path.join(home, 'config.yaml')
    shimPath = path.join(home, 'hooks', SHIM_FILE)
  })

  afterEach(() => {
    if (savedHome === undefined) delete process.env.HERMES_HOME
    else process.env.HERMES_HOME = savedHome
    vi.restoreAllMocks()
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  const commandsHoldingShim = (): string[] => {
    const config = (loadYaml(fs.readFileSync(configPath, 'utf8')) ?? {}) as { hooks?: Record<string, Array<{ command?: string }>> }
    return Object.values(config.hooks ?? {}).flat().map((h) => h.command ?? '').filter((c) => c.includes(shimPath))
  }

  it('does not restore a backup that holds our own old rows', () => {
    fs.writeFileSync(configPath, 'model:\n  default: m\n')
    installHermes()
    // The pre-install backup is gone, as when six changed installs pushed it out.
    for (const backup of createdBackupsFor(configPath)) fs.rmSync(backup, { force: true })
    // An older install's rows, so the next install backs them up before it replaces them.
    const stale: Record<string, unknown> = {}
    for (const event of HERMES_EVENT_TO_TG.keys()) stale[event] = [{ command: `${shimPath} old`, timeout: 5 }]
    fs.writeFileSync(configPath, dumpYaml({ model: { default: 'm' }, hooks: stale, plugins: { enabled: ['token-goat'] } }, { lineWidth: -1 }))
    installHermes()
    uninstallHermes()
    expect(commandsHoldingShim()).toEqual([])
    expect(fs.existsSync(shimPath)).toBe(false)
  })

  it('leaves no backup copy of the shim or plugin files and no emptied folder', () => {
    installHermes()
    // An upgrade that changed the shim backs up the copy it replaces.
    fs.appendFileSync(shimPath, '\n# older copy\n')
    installHermes()
    expect(backupsUnder(path.join(home, 'hooks')).length).toBeGreaterThan(0)
    uninstallHermes()
    expect(backupsUnder(home)).toEqual([])
    expect(fs.existsSync(path.join(home, 'hooks'))).toBe(false)
    expect(fs.existsSync(path.join(home, 'plugins'))).toBe(false)
  })
})

describe('JetBrains uninstall', () => {
  let tmp = ''
  let instrPath = ''

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-jb-bak-'))
    instrPath = path.join(tmp, '.idea', 'copilot-instructions.md')
  })

  afterEach(() => {
    vi.restoreAllMocks()
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  const stderrText = (spy: ReturnType<typeof vi.spyOn>): string => spy.mock.calls.map((c: unknown[]) => String(c[0])).join('')

  it('leaves no backup copy and no emptied folder after a fresh install', () => {
    installJetbrains({ project: true, projectRoot: tmp })
    uninstallJetbrains({ project: true, projectRoot: tmp })
    expect(backupsUnder(tmp)).toEqual([])
    expect(fs.existsSync(path.join(tmp, '.idea'))).toBe(false)
  })

  it('removes its backup copies and keeps the user instructions it found', () => {
    fs.mkdirSync(path.dirname(instrPath), { recursive: true })
    fs.writeFileSync(instrPath, 'user line A\nuser line B\n')
    installJetbrains({ project: true, projectRoot: tmp })
    expect(fs.readFileSync(instrPath, 'utf8')).toContain(JETBRAINS_GUIDANCE_BEGIN)
    uninstallJetbrains({ project: true, projectRoot: tmp })
    expect(fs.readFileSync(instrPath, 'utf8')).toBe('user line A\nuser line B\n')
    expect(backupsUnder(tmp)).toEqual([])
  })

  it('keeps a backup that holds a user line the file lacks, and prints its path', () => {
    fs.mkdirSync(path.dirname(instrPath), { recursive: true })
    fs.writeFileSync(instrPath, 'user line A\nuser line B\n')
    installJetbrains({ project: true, projectRoot: tmp })
    const edited = fs.readFileSync(instrPath, 'utf8').replace('user line B\n', '')
    fs.writeFileSync(instrPath, edited)
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    uninstallJetbrains({ project: true, projectRoot: tmp })
    const kept = backupsUnder(tmp).filter((b) => path.basename(b).startsWith('copilot-instructions.md.bak.'))
    expect(kept.length).toBeGreaterThan(0)
    for (const backup of kept) expect(stderrText(err)).toContain(path.basename(backup))
    expect(fs.readFileSync(instrPath, 'utf8')).toContain('user line A')
  })
})

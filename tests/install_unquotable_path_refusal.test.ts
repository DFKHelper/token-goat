// Provenance: HAND-DERIVED: the refused characters are quoteShellPath's win32 set and the expected text is the refusal this change prints.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { copilotCliConfigPath, copilotCliScriptPath } from '../src/bridges/copilot_cli_install.js'
import { cmdInstall } from '../src/cli_install.js'
import { quoteShellPath } from '../src/process_util.js'
import { pinInstalledEntry } from './helpers/installed_entry.js'

const HOME_VARS = ['USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'CODEX_HOME', 'COPILOT_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME']

describe.runIf(process.platform === 'win32')('quoteShellPath on win32', () => {
  // Quote style per quotedArg (hint_suggestion_guard.ts): % takes double quotes, the others single.
  it.each([
    ['$', "'$'"],
    ['`', "'`'"],
    ['"', `'"'`],
    ['%', '"%"'],
  ])('refuses a path holding %s, naming that character and the path', (character, named) => {
    const value = `C:/Users/fx${character}3b/token-goat.mjs`
    expect(() => quoteShellPath(value)).toThrow(`${value} contains ${named}`)
  })

  it('quotes an ordinary path with spaces and parentheses', () => {
    // Provenance: HAND-DERIVED: a plain path holding a space and parentheses and none of the refused characters.
    expect(quoteShellPath('C:/Users/Ann Lee (work)/token-goat.mjs')).toBe('"C:/Users/Ann Lee (work)/token-goat.mjs"')
  })
})

type CmdInstallOptions = Parameters<typeof cmdInstall>[0]

interface HostRow {
  host: string
  homeName: string
  options: CmdInstallOptions
}

interface RefusedRow extends HostRow {
  refusals: readonly string[]
}

const DOLLAR_REFUSAL: readonly string[] = ['cannot be quoted', "'$'"]
const PERCENT_REFUSAL: readonly string[] = ['cannot be quoted', '"%"']

// Provenance: HAND-DERIVED: PowerShell and POSIX single quotes read $ and % literally; those hosts install.
function singleQuotedPath(homeName: string): RegExp {
  return new RegExp("'[^']*" + homeName.replace(/\$/g, '\\$') + "[^']*'")
}

function readAllText(dir: string): string {
  let text = ''
  for (const name of readdirSync(dir, { recursive: true })) {
    const file = path.join(dir, String(name))
    if (statSync(file).isFile()) text += readFileSync(file, 'utf8')
  }
  return text
}

// Provenance: HAND-DERIVED: each refused home holds a character quoteShellPath refuses on win32.
describe.runIf(process.platform === 'win32')('cmdInstall for a home path that a hook command cannot carry', () => {
  let scratch: string
  let cwdDir: string
  let home: string
  let savedCwd: string
  let savedEnv: Record<string, string | undefined>
  let savedExitCode: typeof process.exitCode
  let restoreEntry: (() => void) | undefined
  let output: string

  beforeEach(() => {
    scratch = mkdtempSync(path.join(os.tmpdir(), 'fx3b-home-'))
    cwdDir = path.join(scratch, 'cwd')
    mkdirSync(cwdDir)
    savedCwd = process.cwd()
    process.chdir(cwdDir)
    savedEnv = Object.fromEntries(HOME_VARS.map((name) => [name, process.env[name]]))
    savedExitCode = process.exitCode
    output = ''
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      output += String(chunk)
      return true
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    restoreEntry?.()
    restoreEntry = undefined
    process.chdir(savedCwd)
    for (const name of HOME_VARS) {
      const value = savedEnv[name]
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    process.exitCode = savedExitCode
    rmSync(scratch, { recursive: true, force: true })
  })

  function pinHome(name: string): void {
    home = path.join(scratch, name)
    mkdirSync(home)
    for (const variable of HOME_VARS) process.env[variable] = home
    restoreEntry = pinInstalledEntry(home)
  }

  const refused: RefusedRow[] = [
    { host: 'antigravity', homeName: 'home$1', options: { antigravity: true }, refusals: DOLLAR_REFUSAL },
    { host: 'gemini', homeName: 'home$1', options: { gemini: true }, refusals: DOLLAR_REFUSAL },
    { host: 'qwen', homeName: 'home$1', options: { qwen: true }, refusals: DOLLAR_REFUSAL },
    { host: 'gemini', homeName: 'home%1', options: { gemini: true }, refusals: PERCENT_REFUSAL },
    { host: 'qwen', homeName: 'home%1', options: { qwen: true }, refusals: PERCENT_REFUSAL },
    // kimi's cmd.exe rewrite check refuses % before quoteShellPath runs, so its reason names no quoted character.
    { host: 'kimi', homeName: 'home%1', options: { kimi: true }, refusals: ['was not installed'] },
    // Provenance: HAND-DERIVED: grok_install.ts refuses a $NAME in a hook command; $TG is one.
    { host: 'grok', homeName: 'home$TG', options: { grok: true }, refusals: ['was not installed'] },
  ]

  it.each(refused)('refuses $host for $homeName before any write, printing the reason and no stack trace', async ({ homeName, options, refusals }) => {
    pinHome(homeName)
    await cmdInstall(options)
    expect(process.exitCode, 'the refusal sets a failing exit code').toBe(1)
    for (const reason of refusals) expect(output, `the refusal names ${reason}`).toContain(reason)
    expect(output, 'no stack trace is printed').not.toMatch(/\n\s+at /)
    expect(readdirSync(home), 'nothing is written under the home path').toEqual([])
  })

  // hermes takes the cmd.exe rewrite refusal: a clean refusal with no stack trace.
  it('refuses hermes for home%1 with the reason and no stack trace', async () => {
    pinHome('home%1')
    await cmdInstall({ hermes: true })
    expect(process.exitCode, 'the refusal sets a failing exit code').toBe(1)
    expect(output, 'the refusal names the reason').toContain('was not installed')
    expect(output, 'no stack trace is printed').not.toMatch(/\n\s+at /)
  })
  it('refuses hermes for home%1 and writes nothing under the home path', async () => {
    pinHome('home%1')
    await cmdInstall({ hermes: true })
    expect(process.exitCode, 'the refusal sets a failing exit code').toBe(1)
    expect(output, 'the refusal names the reason').toContain('was not installed')
    expect(readdirSync(home), 'neither .claude nor AppData is written under the home path').toEqual([])
  })

  // Provenance: HAND-DERIVED: Ruling 22 (settled): antigravity accepts a % home on win32; its shim doubles %.
  it('installs antigravity under home%1 and the shim doubles the percent sign', async () => {
    pinHome('home%1')
    await cmdInstall({ antigravity: true })
    expect(output, 'no refusal is printed').not.toContain('cannot be quoted')
    expect(process.exitCode, 'the install succeeds').not.toBe(1)
    expect(readAllText(home), 'the shim carries the home path with its % doubled').toContain('home%%1')
    expect(readAllText(home), 'the shim keeps the batch parameter %1').toContain('hook %1 --harness antigravity')
  })

  // Provenance: HAND-DERIVED: a host whose hook command is already safe keeps installing, path in single quotes.
  const safe: HostRow[] = [
    // Provenance: CAPTURE: claude's settings.json under each home holds a bash guard, path single-quoted.
    { host: 'claude', homeName: 'home$1', options: {} },
    { host: 'claude', homeName: 'home%1', options: {} },
    { host: 'copilot', homeName: 'home$1', options: { copilot: true } },
    { host: 'copilot', homeName: 'home%1', options: { copilot: true } },
    { host: 'codex', homeName: 'home$1', options: { codex: true } },
    { host: 'codex', homeName: 'home%1', options: { codex: true } },
    { host: 'grok', homeName: 'home$1', options: { grok: true } },
    { host: 'grok', homeName: 'home%1', options: { grok: true } },
    { host: 'kimi', homeName: 'home$1', options: { kimi: true } },
    { host: 'hermes', homeName: 'home$1', options: { hermes: true } },
  ]

  it.each(safe)('installs $host under $homeName with its hook command path preserved', async ({ host, homeName, options }) => {
    pinHome(homeName)
    await cmdInstall(options)
    expect(output, 'no refusal is printed').not.toContain('cannot be quoted')
    expect(process.exitCode, 'the install succeeds').not.toBe(1)
    if (host === 'copilot') {
      const config = JSON.parse(readFileSync(copilotCliConfigPath(), 'utf8')) as {
        hooks: Record<string, Array<{ type?: string; exec?: string; args?: string[]; bash?: string; powershell?: string }>>
      }
      const entries = Object.values(config.hooks).flat()
      expect(entries.length, 'Copilot writes hook entries').toBeGreaterThan(0)
      // A home path holding % cannot pass the cmd gate, so its entries take the shell pair, which quotes the path.
      const direct = !homeName.includes('%')
      const shapeOk = (entry: (typeof entries)[number]) => direct
        ? entry.type === 'command' && typeof entry.exec === 'string' && Array.isArray(entry.args) &&
          entry.args.includes(copilotCliScriptPath()) && entry.bash === undefined && entry.powershell === undefined
        : entry.exec === undefined && typeof entry.bash === 'string' && typeof entry.powershell === 'string'
      expect(entries.every(shapeOk)).toBe(true)
      expect(readAllText(home), 'the JSON carries the path without shell quoting').toContain(
        JSON.stringify(copilotCliScriptPath()).slice(1, -1),
      )
      return
    }
    expect(readAllText(home), 'the written hook command carries the path in single quotes').toMatch(singleQuotedPath(homeName))
  })

  const installed: HostRow[] = [
    { host: 'claude', homeName: 'Ann Lee (work)', options: {} },
    { host: 'hermes', homeName: 'Ann Lee (work)', options: { hermes: true } },
    { host: 'antigravity', homeName: 'Ann Lee (work)', options: { antigravity: true } },
    { host: 'gemini', homeName: 'Ann Lee (work)', options: { gemini: true } },
    { host: 'qwen', homeName: 'Ann Lee (work)', options: { qwen: true } },
    { host: 'copilot', homeName: 'Ann Lee (work)', options: { copilot: true } },
    { host: 'kimi', homeName: 'Ann Lee (work)', options: { kimi: true } },
    { host: 'grok', homeName: 'Ann Lee (work)', options: { grok: true } },
    { host: 'codex', homeName: 'Ann Lee (work)', options: { codex: true } },
  ]

  it.each(installed)('installs $host under an ordinary home path with spaces and parentheses', async ({ homeName, options }) => {
    pinHome(homeName)
    await cmdInstall(options)
    expect(output, 'no refusal is printed').not.toContain('cannot be quoted')
    expect(process.exitCode, 'the install succeeds').not.toBe(1)
    expect(readdirSync(home), 'the install writes under the home path').not.toEqual([])
  })
})

/** Plain `doctor` names a harness host whose wired Node or bundle is gone, reading what `doctor --repair` would rewrite and writing nothing. Provenance: HAND-DERIVED, each row installs through the real bridge and then removes or moves a file. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import '../src/relay.js'
import { checkHarnessRewriteDue } from '../src/cli_doctor_hooks.js'
import { geminiSettingsPath, installGemini } from '../src/bridges/gemini_install.js'
import { antigravityHooksPath, installAntigravity } from '../src/bridges/antigravity_install.js'

const ENV_KEYS = ['HOME', 'USERPROFILE', 'APPDATA', 'XDG_CONFIG_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'COPILOT_HOME', 'KIMI_CODE_HOME'] as const

let TMP: string
let origCwd: string
let origArgv1: string
const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {}

function makeEntry(name: string): string {
  const entry = path.join(TMP, name, 'token-goat', 'dist', 'token-goat.mjs')
  fs.mkdirSync(path.dirname(entry), { recursive: true })
  fs.writeFileSync(entry, `// ${name} build\n`)
  return entry
}

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-doctor-rewrite-row-'))
  origCwd = process.cwd()
  origArgv1 = process.argv[1] ?? ''
  const home = path.join(TMP, 'home')
  fs.mkdirSync(home, { recursive: true })
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k]
  Object.assign(process.env, {
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
    CODEX_HOME: path.join(home, '.codex'),
    COPILOT_HOME: path.join(home, '.copilot'),
    KIMI_CODE_HOME: path.join(home, '.kimi-code'),
  })
  delete process.env['XDG_CONFIG_HOME']
  process.chdir(TMP)
})

afterEach(() => {
  process.argv[1] = origArgv1
  process.chdir(origCwd)
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('checkHarnessRewriteDue', () => {
  it('adds no row on a machine with none of these hosts installed', () => {
    expect(checkHarnessRewriteDue()).toBeNull()
  })

  it('adds no row for a healthy Antigravity install', () => {
    process.argv[1] = makeEntry('global')
    installAntigravity()
    expect(checkHarnessRewriteDue()).toBeNull()
  })

  it('names Antigravity and the repair command when its bundle is gone, and writes nothing', () => {
    const gone = makeEntry('global')
    process.argv[1] = gone
    installAntigravity()
    const hooks = antigravityHooksPath()
    const before = fs.readFileSync(hooks)
    fs.rmSync(gone)
    process.argv[1] = makeEntry('moved')

    const row = checkHarnessRewriteDue()
    expect(row?.status).toBe('warn')
    expect(row?.message).toContain('Antigravity')
    expect(row?.message).toContain('token-goat doctor --repair')
    expect(fs.readFileSync(hooks).equals(before)).toBe(true)
  })

  it('lists every due host in one row', () => {
    const gone = makeEntry('global')
    process.argv[1] = gone
    installAntigravity()
    installGemini()
    const gemini = geminiSettingsPath()
    const before = fs.readFileSync(gemini)
    fs.rmSync(gone)
    process.argv[1] = makeEntry('moved')

    const row = checkHarnessRewriteDue()
    expect(row?.message).toContain('Antigravity')
    expect(row?.message).toContain('Gemini')
    expect(fs.readFileSync(gemini).equals(before)).toBe(true)
  })
})

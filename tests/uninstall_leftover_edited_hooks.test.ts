/** A plain `uninstall` names each host that is still wired. For Codex, Gemini, Qwen, Kimi, OpenClaw, Copilot and Grok it asked "is every hook current", so one edited or missing hook gave no line while the other hooks still ran. It now asks "is any hook, shim or block of ours there". PROVENANCE: CAPTURE for every installed file (written by the real install functions into a scratch home, then edited or cut by the test); HAND-DERIVED for the foreign entries, which are written in each host's documented config shape (Codex config.toml hooks tables, Gemini and Qwen settings.json hooks, Kimi config.toml [[hooks]], OpenClaw openclaw.json plugins, Copilot and Grok hooks JSON files). */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { codexHookScriptPath, installCodex } from '../src/bridges/codex_install.js'
import { installGemini, geminiSettingsPath } from '../src/bridges/gemini_install.js'
import { installQwen, qwenSettingsPath } from '../src/bridges/qwen_install.js'
import { installKimi, kimiHookScriptPath } from '../src/bridges/kimi_install.js'
import { installOpenclaw, openclawConfigPath } from '../src/bridges/openclaw_install.js'
import { copilotCliHooksDir, copilotCliScriptPath, installCopilotCli } from '../src/bridges/copilot_cli_install.js'
import { grokHookScriptPath, installGrok } from '../src/bridges/grok_install.js'
import { leftoverIntegrations } from '../src/cli_install.js'
import { codexConfigPath, grokHooksDir, kimiConfigPath } from '../src/purge.js'
import { useStubbedHookSelftest } from './helpers/hook_selftest_stub.js'

useStubbedHookSelftest()

const ENV_KEYS = ['HOME', 'USERPROFILE', 'CODEX_HOME', 'TOKEN_GOAT_HOME', 'XDG_DATA_HOME', 'LOCALAPPDATA', 'APPDATA', 'XDG_CONFIG_HOME'] as const
let saved: Record<string, string | undefined>
let root: string
let prevCwd: string

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-leftover-edit-'))
  prevCwd = process.cwd()
  process.chdir(root)
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
  process.env['HOME'] = root
  process.env['USERPROFILE'] = root
  process.env['CODEX_HOME'] = path.join(root, '.codex')
  process.env['TOKEN_GOAT_HOME'] = path.join(root, 'home')
  process.env['XDG_DATA_HOME'] = path.join(root, 'share')
  process.env['LOCALAPPDATA'] = path.join(root, 'share')
  process.env['APPDATA'] = path.join(root, 'appdata')
  delete process.env['XDG_CONFIG_HOME']
})

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  process.chdir(prevCwd)
  fs.rmSync(root, { recursive: true, force: true })
})

type Change = 'edit' | 'remove'

function firstMatch(value: unknown, test: (o: Record<string, unknown>) => boolean): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object') return undefined
  if (!Array.isArray(value) && test(value as Record<string, unknown>)) return value as Record<string, unknown>
  for (const child of Object.values(value)) {
    const found = firstMatch(child, test)
    if (found !== undefined) return found
  }
  return undefined
}

function firstNonEmptyArray(value: unknown): unknown[] | undefined {
  if (value === null || typeof value !== 'object') return undefined
  if (Array.isArray(value) && value.length > 0 && value.every((v) => v !== null && typeof v === 'object')) return value
  for (const child of Object.values(value)) {
    const found = firstNonEmptyArray(child)
    if (found !== undefined) return found
  }
  return undefined
}

/** Edits or drops one hook entry of a JSON hooks file, leaving every other entry as written. */
function changeJsonHook(file: string, change: Change): void {
  const doc = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>
  if (change === 'remove') {
    firstNonEmptyArray(doc['hooks'])?.shift()
  } else {
    const entry = firstMatch(doc['hooks'], (o) => typeof o['command'] === 'string' || Array.isArray(o['args']))
    if (entry === undefined) throw new Error('no hook entry to edit in ' + file)
    if (typeof entry['command'] === 'string') entry['command'] = entry['command'] + ' --edited-by-the-user'
    else (entry['args'] as string[]).push('--edited-by-the-user')
  }
  fs.writeFileSync(file, JSON.stringify(doc, null, 2) + '\n')
}

/** Edits or drops the first `command = "..."` line of a TOML hooks file. */
function changeTomlHook(file: string, change: Change): void {
  const lines = fs.readFileSync(file, 'utf8').split('\n')
  const at = lines.findIndex((l) => l.startsWith('command = "'))
  if (at < 0) throw new Error('no command line in ' + file)
  if (change === 'remove') lines.splice(at, 1)
  else lines[at] = 'command = "echo edited-by-the-user; ' + lines[at]!.slice('command = "'.length)
  fs.writeFileSync(file, lines.join('\n'))
}

interface HostRow {
  name: string
  flag: string
  install: () => unknown
  change: (change: Change) => void
  foreign: () => void
  label: string
  /** Deletes the shim script the hook entries run, leaving those entries in place; only for hosts that have one. */
  dropShim?: () => void
}

function unlinkAll(...files: string[]): void {
  for (const f of files) fs.rmSync(f, { force: true })
}

function writeFile(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

const FOREIGN_JSON_HOOK = { type: 'command', command: 'echo someone-elses-hook' }

const hosts: HostRow[] = [
  {
    name: 'codex',
    flag: '--codex',
    label: 'Codex CLI integration',
    install: installCodex,
    change: (c) => changeTomlHook(codexConfigPath(), c),
    dropShim: () => unlinkAll(codexHookScriptPath(), codexHookScriptPath().replace(/\.cjs$/, '.js')),
    foreign: () => writeFile(codexConfigPath(), '[[hooks.PreToolUse]]\nmatcher = "Bash"\n\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "echo someone-elses-hook"\n'),
  },
  {
    name: 'gemini',
    flag: '--gemini',
    label: 'Gemini CLI integration',
    install: installGemini,
    change: (c) => changeJsonHook(geminiSettingsPath(), c),
    foreign: () => writeFile(geminiSettingsPath(), JSON.stringify({ hooks: { BeforeTool: [{ matcher: '', hooks: [FOREIGN_JSON_HOOK] }] } })),
  },
  {
    name: 'qwen',
    flag: '--qwen',
    label: 'Qwen Code integration',
    install: installQwen,
    change: (c) => changeJsonHook(qwenSettingsPath(), c),
    foreign: () => writeFile(qwenSettingsPath(), JSON.stringify({ hooks: { PreToolUse: [{ matcher: '', hooks: [FOREIGN_JSON_HOOK] }] } })),
  },
  {
    name: 'kimi',
    flag: '--kimi',
    label: 'Kimi Code integration',
    install: installKimi,
    change: (c) => changeTomlHook(kimiConfigPath(), c),
    dropShim: () => unlinkAll(kimiHookScriptPath(), kimiHookScriptPath().replace(/\.cjs$/, '.js')),
    foreign: () => writeFile(kimiConfigPath(), '[[hooks]]\nevent = "PreToolUse"\ncommand = "echo someone-elses-hook"\n'),
  },
  {
    name: 'openclaw',
    flag: '--openclaw',
    label: 'OpenClaw integration',
    install: installOpenclaw,
    change: (c) => {
      const doc = JSON.parse(fs.readFileSync(openclawConfigPath(), 'utf8')) as { plugins: { entries: Record<string, unknown> } }
      if (c === 'remove') delete doc.plugins.entries['token-goat']
      else doc.plugins.entries['token-goat'] = { enabled: false }
      fs.writeFileSync(openclawConfigPath(), JSON.stringify(doc, null, 2) + '\n')
    },
    foreign: () => writeFile(openclawConfigPath(), JSON.stringify({ plugins: { entries: { 'someone-else': { enabled: true } } } })),
  },
  {
    name: 'copilot',
    flag: '--copilot',
    label: 'Copilot CLI integration',
    install: () => installCopilotCli(),
    change: (c) => changeJsonHook(path.join(copilotCliHooksDir(), 'token-goat.json'), c),
    dropShim: () => unlinkAll(copilotCliScriptPath(), copilotCliScriptPath().replace(/\.cjs$/, '.js')),
    foreign: () => writeFile(path.join(copilotCliHooksDir(), 'other.json'), JSON.stringify({ version: 1, hooks: { sessionStart: [{ type: 'command', exec: 'echo', args: ['someone-elses-hook'] }] } })),
  },
  {
    name: 'grok',
    flag: '--grok',
    label: 'Grok CLI integration',
    install: installGrok,
    change: (c) => changeJsonHook(path.join(grokHooksDir(), 'token-goat.json'), c),
    dropShim: () => unlinkAll(grokHookScriptPath(), grokHookScriptPath().replace(/\.cjs$/, '.js')),
    foreign: () => writeFile(path.join(grokHooksDir(), 'other.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: '', hooks: [FOREIGN_JSON_HOOK] }] } })),
  },
]

function named(host: HostRow): boolean {
  return leftoverIntegrations({}).some((l) => l.flag === host.flag && l.label === host.label)
}

describe.each(hosts)('leftoverIntegrations for $name', (host) => {
  it('names a full install', () => {
    host.install()
    expect(named(host)).toBe(true)
  })

  it('names an install with one hook edited', () => {
    host.install()
    host.change('edit')
    expect(named(host), 'one edited hook made the host read as not installed').toBe(true)
  })

  it('names an install with one hook removed', () => {
    host.install()
    host.change('remove')
    expect(named(host), 'one removed hook made the host read as not installed').toBe(true)
  })

  it.runIf(host.dropShim !== undefined)('names a host whose shim script is gone while its hook entries stay', () => {
    host.install()
    host.dropShim?.()
    expect(named(host), 'a missing shim made the host read as not installed while its hooks still run').toBe(true)
  })

  it('does not name a clean host', () => {
    expect(named(host)).toBe(false)
  })

  it('does not name a host that holds only hooks of someone else', () => {
    host.foreign()
    expect(named(host)).toBe(false)
  })
})

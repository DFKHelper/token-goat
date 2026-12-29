// Provenance: FORMAT-DERIVED: the command words are those src/bridges/gemini_install.ts and qwen_install.ts write (`<node> <entry> hook <event> --harness <host>`, GEMINI_COMMAND_PATTERN and QWEN_COMMAND_PATTERN), with the text a user adds around them; the hooks layout is each host's settings.json hooks map as the real install writes it into a scratch home. The foreign commands are HAND-DERIVED.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { geminiSettingsPath, installGemini, uninstallGemini } from '../src/bridges/gemini_install.js'
import { installQwen, qwenSettingsPath, uninstallQwen } from '../src/bridges/qwen_install.js'
import { leftoverIntegrations } from '../src/cli_install.js'
import { _resetDataDirCacheForTesting } from '../src/constants.js'

const ENV_KEYS = ['HOME', 'USERPROFILE', 'TOKEN_GOAT_HOME', 'XDG_DATA_HOME', 'LOCALAPPDATA', 'APPDATA', 'XDG_CONFIG_HOME'] as const
const NODE = '/opt/node/bin/node'
const ENTRY = '/opt/lib/node_modules/token-goat/dist/token-goat.mjs'

let saved: Record<string, string | undefined>
let root: string
let prevCwd: string
let stderr: string

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-surrounded-')))
  prevCwd = process.cwd()
  process.chdir(root)
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
  process.env['HOME'] = root
  process.env['USERPROFILE'] = root
  process.env['TOKEN_GOAT_HOME'] = path.join(root, 'home')
  process.env['XDG_DATA_HOME'] = path.join(root, 'share')
  process.env['LOCALAPPDATA'] = path.join(root, 'share')
  process.env['APPDATA'] = path.join(root, 'appdata')
  delete process.env['XDG_CONFIG_HOME']
  _resetDataDirCacheForTesting()
  stderr = ''
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    stderr += String(chunk)
    return true
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  _resetDataDirCacheForTesting()
  process.chdir(prevCwd)
  fs.rmSync(root, { recursive: true, force: true })
})

interface Host {
  name: string
  flag: string
  settings: () => string
  install: () => unknown
  uninstall: () => boolean
  /** The `--harness` word the host's own commands end with. */
  harness: string
}

const HOSTS: Host[] = [
  { name: 'Gemini CLI', flag: '--gemini', settings: geminiSettingsPath, install: installGemini, uninstall: uninstallGemini, harness: 'gemini' },
  { name: 'Qwen Code', flag: '--qwen', settings: qwenSettingsPath, install: installQwen, uninstall: uninstallQwen, harness: 'qwen' },
]

/** The event word after `hook` in a command install wrote. */
function eventOf(command: string): string {
  return /\bhook\s+([a-z_]+)/.exec(command)?.[1] ?? 'pre_tool_use'
}

/** Installs for real over a settings file with a user key (so a backup exists), then rewrites every hook command with `rewrite(event)`. */
function installThenRewrite(host: Host, rewrite: (event: string) => string): void {
  fs.mkdirSync(path.dirname(host.settings()), { recursive: true })
  fs.writeFileSync(host.settings(), `${JSON.stringify({ theme: 'dark' }, null, 2)}\n`)
  host.install()
  const doc = JSON.parse(fs.readFileSync(host.settings(), 'utf8')) as { hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>> }
  for (const groups of Object.values(doc.hooks)) {
    for (const group of groups) for (const h of group.hooks) h.command = rewrite(eventOf(h.command))
  }
  fs.writeFileSync(host.settings(), `${JSON.stringify(doc, null, 2)}\n`)
}

function named(host: Host): boolean {
  return leftoverIntegrations({}).some((l) => l.flag === host.flag)
}

describe.each(HOSTS)('$name uninstall finds a hook with text around it', (host) => {
  const own = (event: string): string => `"${NODE}" "${ENTRY}" hook ${event} --harness ${host.harness}`

  it.each([
    ['a variable in front of the command', (event: string) => `TG_DEBUG=1 ${own(event)}`],
    ['an argument after the command', (event: string) => `${own(event)} --verbose`],
  ])('removes %s, keeps the newest backup and names it', (_label, rewrite) => {
    installThenRewrite(host, rewrite)
    expect(named(host)).toBe(true)
    expect(host.uninstall()).toBe(true)
    const text = fs.readFileSync(host.settings(), 'utf8')
    expect(text).not.toContain('token-goat')
    expect(text).toContain('"theme": "dark"')
    expect(stderr).toContain(`token-goat: removed a hook command from ${host.settings()} that held more than the one token-goat writes`)
    const backups = fs.readdirSync(path.dirname(host.settings())).filter((f) => f.startsWith(`${path.basename(host.settings())}.bak.`))
    expect(backups.length).toBeGreaterThan(0)
    expect(stderr).toContain(backups[backups.length - 1]!)
  })

  it('removes a plain entry without naming a backup', () => {
    installThenRewrite(host, own)
    expect(host.uninstall()).toBe(true)
    expect(stderr).not.toContain('held more than the one token-goat writes')
  })

  it.each([
    ['one that only prints our path', (event: string) => `echo "${ENTRY}" hook ${event}`, true],
    ['one that greps for our path', (event: string) => `grep token-goat ${ENTRY} hook ${event}`, true],
    ['another tool whose arguments hold the word hook', (event: string) => `other-tool run hook ${event} --into /opt/lib/node_modules/token-goat`, false],
    ['node running another tool', (event: string) => `"${NODE}" "/opt/other/tool.js" hook ${event} --harness ${host.harness}`, false],
  ])('leaves %s alone', (_label, rewrite, textNamesToken) => {
    fs.mkdirSync(path.dirname(host.settings()), { recursive: true })
    const command = rewrite('pre_tool_use')
    const group = { matcher: '', hooks: [{ type: 'command', command }] }
    const written = `${JSON.stringify({ hooks: { [host.flag === '--gemini' ? 'BeforeTool' : 'PreToolUse']: [group] } }, null, 2)}\n`
    fs.writeFileSync(host.settings(), written)
    // The leftover note reads the file's text for token-goat's name before a hook word, so a line that only prints or greps the path is still named; uninstall leaves it.
    expect(named(host)).toBe(textNamesToken)
    expect(host.uninstall()).toBe(false)
    expect(fs.readFileSync(host.settings(), 'utf8')).toBe(written)
  })
})

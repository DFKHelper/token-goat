import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { installGrok } from '../src/bridges/grok_install.js'
import { installKimi } from '../src/bridges/kimi_install.js'
import { installVscode } from '../src/bridges/vscode_install.js'
import { cmdInstall } from '../src/cli_install.js'
import { checkInstructionGates } from '../src/cli_doctor_guidance.js'
import { syncHooksIfPointerStale, upgradeClosingLine } from '../src/cli_upgrade.js'
import { formatCommandError } from '../src/command_error.js'
import { hookPointerPath } from '../src/hook_pointer.js'
import { stripAnsiEscapes } from '../src/render/ansi.js'
import { renderStats } from '../src/render/stats_renderer.js'
import type { StatsData } from '../src/render/types.js'

// HAND-DERIVED: a checkout is a package root holding `.git` (src/entry_command.ts isDevCheckoutEntry); the bundle sits at <root>/dist/token-goat.mjs, and each text is built with process.argv[1] as the entry (commandForEntry).
let root: string
let savedArgv1: string | undefined
let savedExitCode: typeof process.exitCode

function bundleIn(name: string, checkout: boolean): string {
  const dir = path.join(root, name)
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true })
  if (checkout) fs.mkdirSync(path.join(dir, '.git'), { recursive: true })
  const file = path.join(dir, 'dist', 'token-goat.mjs')
  fs.writeFileSync(file, 'bundle')
  return fs.realpathSync(file)
}

/** A scratch home whose directory name carries `suffix`, with every variable the harness paths read pointed into it. */
function scratchHome(suffix: string): string {
  const home = path.join(root, `home${suffix}`)
  fs.mkdirSync(home, { recursive: true })
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  vi.stubEnv('APPDATA', path.join(home, 'AppData'))
  vi.stubEnv('XDG_CONFIG_HOME', path.join(home, '.config'))
  vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(home, '.claude'))
  vi.stubEnv('CODEX_HOME', path.join(home, '.codex'))
  vi.stubEnv('COPILOT_HOME', path.join(home, '.copilot'))
  vi.stubEnv('KIMI_CODE_HOME', path.join(home, '.kimi-code'))
  return home
}

function allText(dir: string): string {
  const parts: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) parts.push(allText(full))
    else parts.push(fs.readFileSync(full, 'utf8'))
  }
  return parts.join('\n')
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-entry-texts-'))
  savedArgv1 = process.argv[1]
  savedExitCode = process.exitCode
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  if (savedArgv1 === undefined) process.argv.length = 1
  else process.argv[1] = savedArgv1
  process.exitCode = savedExitCode
  fs.rmSync(root, { recursive: true, force: true })
})

interface Row {
  file: string
  build: () => string | Promise<string>
  plain: string
  dev: string
}

function statsText(): string {
  const data: StatsData = {
    period_start: new Date(0),
    period_end: new Date(86_400_000),
    totals: { events: 140, bytes: 1000, tokens: 250, sparklines: null },
    by_kind: [{ kind: 'session_hint', bytes: 0, tokens: 0, events: 137, bytes_mode_only: false }],
    by_day: [],
    by_project: [],
    by_command: [{ command: 'outline', events: 3, bytes: 1000, tokens: 250 }],
    hints_ignored: 137,
    gate_missing: true,
  }
  return stripAnsiEscapes(renderStats(data))
}

async function installDetectText(): Promise<string> {
  const chunks: string[] = []
  vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    chunks.push(String(chunk))
    return true
  }) as typeof process.stdout.write)
  await cmdInstall({ detect: true })
  vi.restoreAllMocks()
  return chunks.join('')
}

async function pointerStaleText(): Promise<string> {
  const pointer = hookPointerPath()
  fs.mkdirSync(path.dirname(pointer), { recursive: true })
  const had = fs.existsSync(pointer) ? fs.readFileSync(pointer) : null
  fs.writeFileSync(pointer, JSON.stringify({ version: '0.0.1' }))
  const lines: string[] = []
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(' '))
  })
  try {
    await syncHooksIfPointerStale(async () => { throw new Error('boom') }, false, '9.9.9')
  } finally {
    if (had === null) fs.rmSync(pointer, { force: true })
    else fs.writeFileSync(pointer, had)
  }
  return lines.join('\n')
}

function thrownText(run: () => unknown): string {
  try {
    run()
  } catch (e) {
    return e instanceof Error ? e.message : String(e)
  }
  return ''
}

const ROWS: Row[] = [
  { file: 'src/cli_doctor_guidance.ts', build: () => { scratchHome(''); return checkInstructionGates(path.join(root, 'project')).message }, plain: 'Run `token-goat install`, or', dev: 'Run `token-goat install --dev`, or' },
  { file: 'src/cli_install.ts', build: installDetectText, plain: 'Run `token-goat install --auto` to', dev: 'Run `token-goat install --auto --dev` to' },
  { file: 'src/render/stats_renderer.ts', build: statsText, plain: 'Run `token-goat doctor --fix` to inject', dev: 'Run `token-goat doctor --repair --dev` to inject' },
  { file: 'src/bridges/grok_install.ts', build: () => { scratchHome('$GROKROOT'); return thrownText(() => installGrok()) }, plain: 'then run `token-goat install --grok` again', dev: 'then run `token-goat install --grok --dev` again' },
  { file: 'src/bridges/kimi_install.ts', build: () => { scratchHome(''); vi.stubEnv('KIMI_CODE_HOME', path.join(root, 'kimi%KIMIROOT%')); return thrownText(() => installKimi()) }, plain: 'then run `token-goat install --kimi` again', dev: 'then run `token-goat install --kimi --dev` again' },
  { file: 'src/bridges/vscode_install.ts', build: () => { const home = scratchHome(`-vscode-${path.basename(path.dirname(path.dirname(String(process.argv[1]))))}`); const project = path.join(root, `project-${path.basename(path.dirname(path.dirname(String(process.argv[1]))))}`); fs.mkdirSync(project, { recursive: true }); installVscode({ project: true, projectRoot: project }); return (allText(project) + allText(home)).split('\n').filter((line) => line.includes('VS Code support:')).join('\n') }, plain: 'VS Code support: token-goat install --vscode configures', dev: 'VS Code support: token-goat install --vscode --dev configures' },
  { file: 'src/cli_upgrade.ts (closing line)', build: () => upgradeClosingLine({ ok: true, repairUnfinished: true }), plain: '`token-goat doctor --repair`', dev: '`token-goat doctor --repair --dev`' },
  { file: 'src/cli_upgrade.ts (stale hook pointer)', build: pointerStaleText, plain: 'Run `token-goat install` to finish', dev: 'Run `token-goat install --dev` to finish' },
  { file: 'src/command_error.ts', build: () => formatCommandError(Object.assign(new Error('database disk image is malformed'), { code: 'SQLITE_CORRUPT' })), plain: 'run: token-goat doctor --repair', dev: 'run: token-goat doctor --repair --dev' },
]

// The Kimi row runs on Windows only: installKimi refuses a %NAME% path only where cmd.exe would rewrite it.
describe('the install and repair texts of the guidance, install, stats, bridges, upgrade and error paths name the dev form only for a checkout entry', () => {
  it.each(ROWS.filter((row) => process.platform === 'win32' || row.file !== 'src/bridges/kimi_install.ts'))('$file', async ({ build, plain, dev }) => {
    fs.mkdirSync(path.join(root, 'project'), { recursive: true })
    process.argv[1] = bundleIn('checkout', true)
    const fromCheckout = await build()
    vi.unstubAllEnvs()
    process.argv[1] = bundleIn('installed', false)
    const fromInstalled = await build()
    expect(fromCheckout).toContain(dev)
    if (!dev.includes(plain)) expect(fromCheckout).not.toContain(plain)
    expect(fromInstalled).toContain(plain)
    expect(fromInstalled).not.toContain(' --dev')
  })
})

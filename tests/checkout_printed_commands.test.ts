import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { DEV_CHECKOUT_ADVICE, updateAdvice } from '../src/cli_upgrade.js'
import { checkHookEntryBuild } from '../src/cli_doctor_build.js'
import { nativeWirings } from '../src/cli_doctor_native.js'
import { checkClaudeHookEvents } from '../src/cli_doctor_platforms.js'
import { checkCopilotCli, checkHookShim, pregenRemediationLine, printDoctorResults } from '../src/cli_doctor.js'
import { cmdCacheAudit } from '../src/cache_session_commands.js'
import { checkHookBroken } from '../src/cli_doctor_native.js'
import { hookBrokenPath } from '../src/hook_pointer.js'
import { assertHookEntryAllowed } from '../src/install_entry.js'

// HAND-DERIVED: a checkout is a package root holding `.git` (src/install_entry.ts isDevCheckoutEntry); the bundle sits at <root>/dist/token-goat.mjs.
let root: string
let savedArgv1: string | undefined

function bundleIn(name: string, opts: { checkout: boolean; text?: string }): string {
  const dir = path.join(root, name)
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true })
  if (opts.checkout) fs.mkdirSync(path.join(dir, '.git'), { recursive: true })
  const file = path.join(dir, 'dist', 'token-goat.mjs')
  fs.writeFileSync(file, opts.text ?? 'bundle')
  return fs.realpathSync(file)
}

/** What the refusal check says to a printed command run from `entry`: install and doctor repair carry their dev flag through assertHookEntryAllowed, and a doctor run only repairs hooks under `--repair`/`--fix`. */
function refusal(command: string, entry: string): string | null {
  const dev = /(^| )--dev( |$)/.test(command)
  const repairs = /^token-goat (install|doctor (--repair|--fix))( |$)/.test(command)
  if (!repairs) return `not a command that registers hooks: ${command}`
  if (/doctor/.test(command) && dev && !/--repair/.test(command)) return `doctor --dev applies to a repair: ${command}`
  try {
    assertHookEntryAllowed(entry, { dev, globalEntry: () => null })
    return null
  } catch (e) {
    return e instanceof Error ? e.message : String(e)
  }
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-printed-cmd-'))
  savedArgv1 = process.argv[1]
})

afterEach(() => {
  if (savedArgv1 === undefined) process.argv.length = 1
  else process.argv[1] = savedArgv1
  fs.rmSync(root, { recursive: true, force: true })
})

describe('a command printed for a checkout is one the refusal check accepts there', () => {
  it('the refusal oracle refuses the plain commands from a checkout and accepts them from an installed package', () => {
    const checkout = bundleIn('checkout', { checkout: true })
    const installed = bundleIn('installed', { checkout: false })
    expect(refusal('token-goat install', checkout)).toContain('git checkout')
    expect(refusal('token-goat doctor --fix', checkout)).toContain('git checkout')
    expect(refusal('token-goat install --dev', checkout)).toBeNull()
    expect(refusal('token-goat doctor --repair --dev', checkout)).toBeNull()
    expect(refusal('token-goat install', installed)).toBeNull()
  })

  it('the advice for an update of a checkout ends with the dev install', () => {
    const checkout = bundleIn('checkout', { checkout: true })
    const last = DEV_CHECKOUT_ADVICE.split('&&').pop()?.trim() ?? ''
    expect(last).toBe('token-goat install --dev')
    expect(refusal(last, checkout)).toBeNull()
    expect(updateAdvice('dev-checkout')).toContain('token-goat install --dev')
  })

  it('the hook-entry recovery names the dev repair when the PATH CLI build is a checkout, and doctor --fix when it is not', () => {
    const running = bundleIn('running', { checkout: false, text: 'older' })
    const wired = [['node', path.join(root, 'shim.cjs'), 'pre_tool_use', running]]
    const checkoutCli = bundleIn('checkout', { checkout: true, text: 'newer' })
    const installedCli = bundleIn('installed', { checkout: false, text: 'newer' })
    const fromCheckout = checkHookEntryBuild(wired, () => checkoutCli)
    expect(fromCheckout?.message).toContain('token-goat doctor --repair --dev')
    expect(fromCheckout?.message).not.toContain('doctor --fix')
    expect(refusal('token-goat doctor --repair --dev', checkoutCli)).toBeNull()
    const fromInstalled = checkHookEntryBuild(wired, () => installedCli)
    expect(fromInstalled?.message).toContain('token-goat doctor --fix')
    expect(fromInstalled?.message).not.toContain('--dev')
  })

  it('the hook-event gap rows name each install with the dev flag from a checkout, and plain ones from an installed package', () => {
    const gaps = { missing: ['PreToolUse'], outdated: [], broken: [] }
    process.argv[1] = bundleIn('checkout', { checkout: true })
    const fromCheckout = checkClaudeHookEvents({ user: gaps, project: gaps })?.message ?? ''
    const runs = [...fromCheckout.matchAll(/run: (token-goat install(?: --project)?(?: --dev)?)(?![\w-])/g)].map((m) => m[1] ?? '')
    expect(runs).toEqual(['token-goat install --dev', 'token-goat install --project --dev'])
    for (const run of runs) expect(refusal(run, process.argv[1]), run).toBeNull()
    process.argv[1] = bundleIn('installed', { checkout: false })
    const fromInstalled = checkClaudeHookEvents({ user: gaps, project: gaps })?.message ?? ''
    expect(fromInstalled).not.toContain('--dev')
    expect(fromInstalled).toContain('run: token-goat install')
  })

  it('every install command the native wiring rows print is accepted from a checkout, and unchanged from an installed package', () => {
    const plain = nativeWirings().map((w) => w.install)
    process.argv[1] = bundleIn('checkout', { checkout: true })
    const fromCheckout = nativeWirings().map((w) => w.install)
    expect(fromCheckout).toEqual(plain.map((c) => `${c} --dev`))
    for (const run of fromCheckout) expect(refusal(run, process.argv[1]), run).toBeNull()
    process.argv[1] = bundleIn('installed', { checkout: false })
    expect(nativeWirings().map((w) => w.install)).toEqual(plain)
  })

  // HAND-DERIVED: the shim row names its reinstall command and the repair, and a Copilot config no token-goat created names the hooks install; each is the same text a user pastes.
  it('the doctor shim and Copilot rows name the dev flag from a checkout, and the plain commands from an installed package', () => {
    const wired = ['node /x/token-goat-shim.cjs preToolUse']
    const shim = (): string => checkHookShim('Claude Code', path.join(root, 'none', 'token-goat-shim.cjs'), 'x', 'token-goat install', wired)?.message ?? ''
    const copilot = (): string => {
      const dir = path.join(root, 'hooks')
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'token-goat.json'), '{}')
      return checkCopilotCli(path.join(dir, 'token-goat.json'), path.join(dir, 'token-goat-shim.cjs'), 'project')?.message ?? ''
    }
    process.argv[1] = bundleIn('checkout', { checkout: true })
    const fromCheckout = [shim(), copilot()]
    expect(fromCheckout[0]).toContain('`token-goat install --dev`')
    expect(fromCheckout[0]).toContain('`token-goat doctor --repair --dev`')
    expect(fromCheckout[1]).toContain('`token-goat install --copilot --local --dev`')
    for (const run of ['token-goat install --dev', 'token-goat doctor --repair --dev', 'token-goat install --copilot --local --dev']) expect(refusal(run, process.argv[1]), run).toBeNull()
    process.argv[1] = bundleIn('installed', { checkout: false })
    const fromInstalled = [shim(), copilot()]
    expect(fromInstalled.join(' | ')).not.toContain('--dev')
    expect(fromInstalled[0]).toContain('`token-goat install`')
    expect(fromInstalled[0]).toContain('`token-goat doctor --repair`')
  })

  it('the Hook fallback row and the cache-audit hooks line name the dev flag from a checkout, and the plain command from an installed package', () => {
    const home = path.join(root, 'home')
    fs.mkdirSync(home, { recursive: true })
    fs.writeFileSync(hookBrokenPath(home), JSON.stringify({ schema: 1, first: 'a', last: 'b', count: 1, events: [{ time: 't', route: 'node-argv', path: '/x', error: 'cannot start' }] }))
    const fallback = (): string => checkHookBroken(home).find((r) => r.name === 'Hook fallback')?.message ?? ''
    const audit = (): string => {
      const out: string[] = []
      const spy = vi.spyOn(process.stdout, 'write').mockImplementation((c) => { out.push(String(c)); return true })
      try { cmdCacheAudit({ json: true }) } finally { spy.mockRestore() }
      const found = (JSON.parse(out.join('')) as { findings: Array<{ check: string; detail: string }> }).findings.find((f) => f.check === 'hooks:user')
      return found?.detail ?? ''
    }
    process.argv[1] = bundleIn('checkout', { checkout: true })
    expect(fallback()).toContain('`token-goat install --dev`')
    expect(audit()).toContain('hooks not installed at user scope')
    expect(audit()).toContain('run: token-goat install --dev')
    expect(refusal('token-goat install --dev', process.argv[1])).toBeNull()
    process.argv[1] = bundleIn('installed', { checkout: false })
    expect(fallback()).toContain('`token-goat install`')
    expect(fallback()).not.toContain('--dev')
    expect(audit()).toMatch(/run: token-goat install$/)
  })
})

// HAND-DERIVED: the doctor footer and the pregen line print a repair or install a user pastes; from a checkout each must end in the dev form the refusal check accepts.
describe('the doctor footer and the pregen line follow the build that prints them', () => {
  function footer(): string {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    try {
      printDoctorResults([
        { name: 'Security mcp roots', status: 'ok', message: 'reads are confined (restrictive mode; restore permissive default with: token-goat config set mcp.confine_reads_to_project_root false)' },
        { name: 'Hooks', status: 'warn', message: 'hooks stale; run token-goat doctor --repair' },
      ])
      return spy.mock.calls.map((c) => c.map(String).join(' ')).join('\n')
    } finally {
      spy.mockRestore()
    }
  }

  it('both footer lines and the pregen line carry the dev flag from a checkout and stay plain from an installed package', () => {
    process.argv[1] = bundleIn('checkout', { checkout: true })
    const fromCheckout = footer()
    expect(fromCheckout).toContain('Or run: token-goat doctor --repair --dev')
    expect(fromCheckout).toContain('Run `token-goat doctor --repair --dev` to automatically resolve')
    expect(pregenRemediationLine()).toContain('Remediation: token-goat install --dev (')
    expect(refusal('token-goat doctor --repair --dev', process.argv[1])).toBeNull()
    process.argv[1] = bundleIn('installed', { checkout: false })
    const fromInstalled = footer()
    expect(fromInstalled).toContain('Or run: token-goat doctor --repair')
    expect(fromInstalled).toContain('Run `token-goat doctor --repair` to automatically resolve')
    expect(fromInstalled).not.toContain('--dev')
    expect(pregenRemediationLine()).toContain('Remediation: token-goat install (')
  })
})

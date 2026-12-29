import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { DEV_CHECKOUT_ADVICE, updateAdvice } from '../src/cli_upgrade.js'
import { checkHookEntryBuild } from '../src/cli_doctor_build.js'
import { nativeWirings } from '../src/cli_doctor_native.js'
import { checkClaudeHookEvents } from '../src/cli_doctor_platforms.js'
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
})

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { buildVisualStudioGuidanceBlock } from '../src/bridges/visualstudio_install.js'
import { oversizeDbMessage } from '../src/cli_doctor_index.js'
import { VSCODE_PROJECT_SCOPE_COVERAGE_NOTE, VSCODE_USER_SCOPE_MIGRATED_NOTE, VSCODE_USER_SCOPE_MULTIROOT_NOTE } from '../src/cli_doctor_platforms.js'
import { commandsForEntry } from '../src/install_entry.js'

// HAND-DERIVED: a checkout is a package root holding `.git` (src/install_entry.ts isDevCheckoutEntry); the bundle sits at <root>/dist/token-goat.mjs, and the printed text is built with process.argv[1] set to it.
let root: string
let savedArgv1: string | undefined

function bundleIn(name: string, checkout: boolean): string {
  const dir = path.join(root, name)
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true })
  if (checkout) fs.mkdirSync(path.join(dir, '.git'), { recursive: true })
  const file = path.join(dir, 'dist', 'token-goat.mjs')
  fs.writeFileSync(file, 'bundle')
  return fs.realpathSync(file)
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-remaining-cmd-'))
  savedArgv1 = process.argv[1]
})

afterEach(() => {
  if (savedArgv1 === undefined) process.argv.length = 1
  else process.argv[1] = savedArgv1
  fs.rmSync(root, { recursive: true, force: true })
})

interface Row {
  file: string
  build: () => string
  plain: string
  dev: string
}

const ROWS: Row[] = [
  { file: 'src/cli_doctor_index.ts', build: () => oversizeDbMessage('/x/global.db', 3e9, 0, 0, [], [], 1500, true), plain: '`token-goat doctor --repair` will', dev: '`token-goat doctor --repair --dev` will' },
  { file: 'src/bridges/visualstudio_install.ts', build: () => buildVisualStudioGuidanceBlock(false), plain: 'token-goat install --visualstudio registers', dev: 'token-goat install --visualstudio --dev registers' },
  { file: 'src/cli_doctor_platforms.ts (project scope)', build: () => commandsForEntry(VSCODE_PROJECT_SCOPE_COVERAGE_NOTE), plain: 'Run `token-goat install --vscode` once', dev: 'Run `token-goat install --vscode --dev` once' },
  { file: 'src/cli_doctor_platforms.ts (multi root)', build: () => commandsForEntry(VSCODE_USER_SCOPE_MULTIROOT_NOTE), plain: 'Use `token-goat install --vscode` (project', dev: 'Use `token-goat install --vscode --dev` (project' },
  { file: 'src/cli_doctor_platforms.ts (migrated)', build: () => commandsForEntry(VSCODE_USER_SCOPE_MIGRATED_NOTE), plain: '`token-goat install --copilot` still needs', dev: '`token-goat install --copilot --dev` still needs' },
]

describe('the remaining printed install and repair texts name the dev form only for a checkout entry', () => {
  it.each(ROWS)('$file', ({ build, plain, dev }) => {
    process.argv[1] = bundleIn('checkout', true)
    const fromCheckout = build()
    process.argv[1] = bundleIn('installed', false)
    const fromInstalled = build()
    expect(fromCheckout).toContain(dev)
    expect(fromCheckout).not.toContain(plain)
    expect(fromInstalled).toContain(plain)
    expect(fromInstalled).not.toContain(' --dev')
  })

  it('commandsForEntry rewrites every command in a sentence and leaves other text alone', () => {
    const checkout = bundleIn('checkout', true)
    const text = 'Run `token-goat install --vscode` or `token-goat doctor --fix`, not token-goat stats.'
    expect(commandsForEntry(text, checkout)).toBe('Run `token-goat install --vscode --dev` or `token-goat doctor --repair --dev`, not token-goat stats.')
    expect(commandsForEntry(text, bundleIn('installed', false))).toBe(text)
  })
})

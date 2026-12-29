/** performUpgrade installs into npm's own global folder, so it first checks that the running copy is that one. Provenance: HAND-DERIVED. The pnpm and bun folder shapes are FORMAT-DERIVED from pnpm's global store (`<pnpm home>/global/<n>/node_modules/.pnpm/<name>@<version>/node_modules/<name>`) and bun's global install folder (`~/.bun/install/global/node_modules/<name>`); the fake npm answers `root -g` the way npm does, with the folder on one line. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { checkUpgradeTarget, performUpgrade, reinstallCommand, samePackageFolder, type NpmInvocation } from '../src/cli_upgrade.js'

let tmp: string

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-upgrade-target-'))
})
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true })
})

/** A stand-in for npm: a node script that prints `root` as the answer to `root -g`, or exits 1 when `root` is null. */
function fakeNpm(root: string | null): NpmInvocation {
  const script = path.join(tmp, `fake-npm-${root === null ? 'fail' : 'ok'}.cjs`)
  fs.writeFileSync(script, root === null ? 'process.exit(1)\n' : `console.log(${JSON.stringify(root)})\n`)
  return { file: process.execPath, prefix: [script] }
}

function makePackage(dir: string): string {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'token-goat' }))
  return fs.realpathSync(dir)
}

describe('checkUpgradeTarget', () => {
  it('matches when the running copy is the one in npm\'s global folder', () => {
    const root = path.join(tmp, 'npm-root')
    const real = makePackage(path.join(root, 'token-goat'))
    expect(checkUpgradeTarget(fakeNpm(root), real).kind).toBe('match')
  })

  it('matches when npm\'s copy is a link to the running copy', () => {
    const real = makePackage(path.join(tmp, 'checkout', 'token-goat'))
    const root = path.join(tmp, 'npm-root')
    fs.mkdirSync(root, { recursive: true })
    fs.symlinkSync(real, path.join(root, 'token-goat'), 'junction')
    expect(checkUpgradeTarget(fakeNpm(root), real).kind).toBe('match')
  })

  it('refuses a pnpm copy, names its folder and prints pnpm\'s command', () => {
    const running = makePackage(path.join(tmp, 'pnpm', 'global', '5', 'node_modules', '.pnpm', 'token-goat@2.9.39', 'node_modules', 'token-goat'))
    const result = checkUpgradeTarget(fakeNpm(path.join(tmp, 'npm-root')), running)
    expect(result.kind).toBe('mismatch')
    if (result.kind !== 'mismatch') return
    expect(result.message).toContain(running)
    expect(result.message).toContain('pnpm add -g token-goat@latest')
  })

  it('refuses a bun copy and prints bun\'s command', () => {
    const running = makePackage(path.join(tmp, '.bun', 'install', 'global', 'node_modules', 'token-goat'))
    const result = checkUpgradeTarget(fakeNpm(path.join(tmp, 'npm-root')), running)
    expect(result.kind).toBe('mismatch')
    if (result.kind !== 'mismatch') return
    expect(result.message).toContain('bun add -g token-goat@latest')
  })

  it('refuses when npm holds no copy and the path names no tool, with no command', () => {
    const running = makePackage(path.join(tmp, 'elsewhere', 'node_modules', 'token-goat'))
    const result = checkUpgradeTarget(fakeNpm(path.join(tmp, 'npm-root')), running)
    expect(result.kind).toBe('mismatch')
    if (result.kind !== 'mismatch') return
    expect(result.message).toContain(running)
    expect(result.message).not.toContain('npm install -g')
  })

  it('refuses when npm holds a different copy', () => {
    const root = path.join(tmp, 'npm-root')
    makePackage(path.join(root, 'token-goat'))
    const running = makePackage(path.join(tmp, 'other-prefix', 'node_modules', 'token-goat'))
    expect(checkUpgradeTarget(fakeNpm(root), running).kind).toBe('mismatch')
  })

  it('keeps today\'s behaviour and says so when `npm root -g` fails', () => {
    const running = makePackage(path.join(tmp, 'any', 'token-goat'))
    const result = checkUpgradeTarget(fakeNpm(null), running)
    expect(result.kind).toBe('unknown')
    if (result.kind !== 'unknown') return
    expect(result.note).toContain('npm root -g')
  })
})

describe('samePackageFolder', () => {
  // HAND-DERIVED: a Windows path differs by letter case and separator without being another folder; a POSIX one does not.
  it('ignores letter case and separator kind on Windows', () => {
    expect(samePackageFolder('C:\\Users\\Me\\npm\\node_modules\\token-goat', 'c:/users/me/NPM/node_modules/token-goat/', 'win32')).toBe(true)
  })
  it('keeps letter case on POSIX and does not read a backslash as a separator', () => {
    expect(samePackageFolder('/usr/lib/node_modules/token-goat', '/usr/lib/Node_Modules/token-goat', 'linux')).toBe(false)
    expect(samePackageFolder('/usr/lib/node_modules/token-goat', '/usr/lib/node_modules/token-goat/', 'linux')).toBe(true)
  })
})

describe('reinstallCommand', () => {
  it('names the owning tool for pnpm and bun copies and npm for any other', () => {
    expect(reinstallCommand('/home/me/.local/share/pnpm/global/5/node_modules/.pnpm/token-goat@2.9.39/node_modules/token-goat')).toBe('pnpm add -g token-goat@latest')
    expect(reinstallCommand('/home/me/.bun/install/global/node_modules/token-goat')).toBe('bun add -g token-goat@latest')
    expect(reinstallCommand('/usr/lib/node_modules/token-goat')).toBe('npm install -g token-goat')
    expect(reinstallCommand(null)).toBe('npm install -g token-goat')
  })
})

describe('performUpgrade', () => {
  it('refuses a pnpm copy before anything is stopped or installed, with the command to run', async () => {
    const running = makePackage(path.join(tmp, 'pnpm', 'global', '5', 'node_modules', '.pnpm', 'token-goat@2.9.39', 'node_modules', 'token-goat'))
    const outcome = await performUpgrade(undefined, fakeNpm(path.join(tmp, 'npm-root')), running)
    expect(outcome.ok).toBe(false)
    if (outcome.ok) return
    expect(outcome.refused).toBe(true)
    expect(outcome.message).toContain('pnpm add -g token-goat@latest')
  })
})

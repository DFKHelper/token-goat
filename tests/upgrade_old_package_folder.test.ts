// Provenance: FORMAT-DERIVED from a real machine's report: npm renames the old package folder to `.token-goat-` plus eight letters and digits beside the package when a file in it is locked, and exits 0. The folder layouts below are planted by hand.
/** `upgrade` removes the old copy npm leaves beside the package, and says so when it cannot; it never follows or removes anything else. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as FsModule from 'node:fs'
import { performUpgrade } from '../src/cli_upgrade.js'
import { findPackageLeftovers, removePackageLeftovers } from '../src/package_leftovers.js'

// A file an open session holds cannot be removed on Windows; the lock is simulated so the row also runs where an open file can be deleted.
const lock = vi.hoisted(() => ({ on: false }))
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof FsModule>()
  const rmSync = ((target: fs.PathLike, options?: fs.RmOptions): void => {
    if (lock.on && path.basename(String(target)) === 'dist') throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
    actual.rmSync(target, options)
  }) as typeof actual.rmSync
  return { ...actual, rmSync, default: { ...actual, rmSync } }
})

let scratch = ''
let root = ''
let errors: string[] = []

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-leftover-'))
  root = path.join(scratch, 'global')
  fs.mkdirSync(path.join(root, 'token-goat'), { recursive: true })
  errors = []
  vi.spyOn(console, 'error').mockImplementation((line: unknown) => {
    errors.push(String(line))
  })
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
})

afterEach(() => {
  lock.on = false
  vi.restoreAllMocks()
  fs.rmSync(scratch, { recursive: true, force: true })
})

/** Plants a real folder holding a package.json with `name`, and one more file. */
function plantFolder(parent: string, folder: string, name: string | null): string {
  const dir = path.join(parent, folder)
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'dist', 'a.txt'), 'x')
  if (name !== null) fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name }))
  return dir
}

/** A directory link (a junction on Windows, which needs no privilege) to `target`. */
function plantLink(target: string, link: string): void {
  fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir')
}

/** A stand-in npm: `root -g` prints the planted global folder, everything else exits 0. */
function standInNpm(): { file: string; prefix: string[] } {
  const script = `if(process.argv.includes('root'))console.log(${JSON.stringify(root)});process.exit(0)`
  return { file: process.execPath, prefix: ['-e', script, '--'] }
}

/** The running copy as the upgrade sees it when the copy in npm's global folder is the one running, which is the only case npm replaces it and the upgrade goes ahead. */
function runningCopy(): string {
  return path.join(root, 'token-goat')
}

describe('removePackageLeftovers', () => {
  it('removes a real folder named .token-goat-<letters and digits> that holds the token-goat package.json', () => {
    const ours = plantFolder(root, '.token-goat-FYEwHQvB', 'token-goat')
    const report = removePackageLeftovers(root)
    expect(fs.existsSync(ours), 'the leftover folder is still on disk').toBe(false)
    expect(report).toEqual({ removed: [ours], stuck: [], partial: [] })
    expect(fs.existsSync(path.join(root, 'token-goat')), 'the installed package was touched').toBe(true)
  })

  it('leaves what is not ours: a link, a folder with another package.json, a look-alike name, a folder elsewhere', () => {
    const outside = plantFolder(scratch, 'outside', 'token-goat')
    plantLink(outside, path.join(root, '.token-goat-LINKed123'))
    const other = plantFolder(root, '.token-goat-OtherPkg1', 'something-else')
    const extra = plantFolder(root, 'token-goat-extra', 'token-goat')
    const dotted = plantFolder(root, '.token-goat-has-dash', 'token-goat')
    const elsewhere = plantFolder(path.join(root, 'token-goat', 'node_modules'), '.token-goat-Nested12', 'token-goat')
    const report = removePackageLeftovers(root)
    expect(report).toEqual({ removed: [], stuck: [], partial: [] })
    for (const kept of [outside, path.join(outside, 'package.json'), other, extra, dotted, elsewhere]) {
      expect(fs.existsSync(kept), `${kept} was removed`).toBe(true)
    }
    expect(fs.existsSync(path.join(root, '.token-goat-LINKed123')), 'the link itself was removed').toBe(true)
  })

  it('does not follow a link inside a leftover: the link goes, its target stays', () => {
    const outside = plantFolder(scratch, 'outside', 'token-goat')
    const ours = plantFolder(root, '.token-goat-FYEwHQvB', 'token-goat')
    plantLink(outside, path.join(ours, 'node_modules_link'))
    const report = removePackageLeftovers(root)
    expect(report.removed).toEqual([ours])
    expect(fs.existsSync(path.join(outside, 'dist', 'a.txt')), 'the link target lost a file').toBe(true)
    expect(fs.existsSync(path.join(outside, 'package.json'))).toBe(true)
  })

  it('names but keeps a folder whose package.json is already gone, and one whose package.json is a link', () => {
    const gone = plantFolder(root, '.token-goat-NoPkgJson', null)
    const linked = plantFolder(root, '.token-goat-PkgIsLink', null)
    fs.writeFileSync(path.join(scratch, 'real.json'), JSON.stringify({ name: 'token-goat' }))
    fs.symlinkSync(path.join(scratch, 'real.json'), path.join(linked, 'package.json'), 'file')
    const report = removePackageLeftovers(root)
    expect(report.removed).toEqual([])
    expect(report.partial).toEqual([gone])
    expect(fs.existsSync(gone)).toBe(true)
    expect(fs.existsSync(linked)).toBe(true)
  })

  it('keeps package.json in a folder it cannot finish removing, so the next run still knows the folder', () => {
    const ours = plantFolder(root, '.token-goat-FYEwHQvB', 'token-goat')
    lock.on = true
    const report = removePackageLeftovers(root)
    expect(report).toEqual({ removed: [], stuck: [ours], partial: [] })
    expect(fs.existsSync(path.join(ours, 'package.json')), 'package.json went before the locked file').toBe(true)
    lock.on = false
    expect(findPackageLeftovers(root).ours).toEqual([ours])
  })

  it('reports nothing for a global folder that does not exist', () => {
    expect(removePackageLeftovers(path.join(scratch, 'missing'))).toEqual({ removed: [], stuck: [], partial: [] })
  })
})

describe('performUpgrade and the old package folder', () => {
  it('removes the leftover after npm succeeds and prints nothing about it', async () => {
    const ours = plantFolder(root, '.token-goat-FYEwHQvB', 'token-goat')
    const result = await performUpgrade(async () => undefined, standInNpm(), runningCopy())
    expect(result).toEqual({ ok: true })
    expect(fs.existsSync(ours)).toBe(false)
    expect(errors.filter((line) => line.includes('.token-goat-'))).toEqual([])
  }, 30_000)

  it('names a leftover it cannot remove on stderr and still succeeds', async () => {
    const ours = plantFolder(root, '.token-goat-FYEwHQvB', 'token-goat')
    lock.on = true
    const result = await performUpgrade(async () => undefined, standInNpm(), runningCopy())
    expect(result, 'a leftover turned the upgrade into a failure').toEqual({ ok: true })
    const lines = errors.filter((line) => line.includes(ours))
    expect(lines).toEqual([`token-goat: an old copy of token-goat is still on disk at ${ours} because an open session still uses the old version. Close that session and run \`token-goat upgrade\` again to clear it.`])
  }, 30_000)

  it('names a folder whose package.json is gone and leaves it', async () => {
    const gone = plantFolder(root, '.token-goat-NoPkgJson', null)
    const result = await performUpgrade(async () => undefined, standInNpm(), runningCopy())
    expect(result).toEqual({ ok: true })
    expect(fs.existsSync(gone)).toBe(true)
    expect(errors.filter((line) => line.includes(gone))).toEqual([`token-goat: ${gone} looks like a leftover of an old token-goat copy but holds no package.json, so it was left in place. Delete it yourself once no session uses it.`])
  }, 30_000)

  it('leaves the folders alone when npm fails', async () => {
    const ours = plantFolder(root, '.token-goat-FYEwHQvB', 'token-goat')
    const npm = { file: process.execPath, prefix: ['-e', 'process.exit(1)', '--'] }
    const result = await performUpgrade(async () => undefined, npm)
    expect(result.ok).toBe(false)
    expect(fs.existsSync(ours)).toBe(true)
  }, 30_000)
})

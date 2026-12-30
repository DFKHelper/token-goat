// Provenance: FORMAT-DERIVED from a real machine's report: npm renames the old package folder to `.token-goat-` plus eight letters and digits beside the package. The layouts are planted by hand.
/** `doctor` warns about the old package folder an upgrade could not delete, and `doctor --fix` removes it, through the same helper as `upgrade`. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { checkOldPackageFolders, fixOldPackageFolders } from '../src/cli_doctor.js'
import { runningPackageParent } from '../src/package_leftovers.js'

let scratch = ''
let root = ''

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-doctor-leftover-'))
  root = path.join(scratch, 'global')
  fs.mkdirSync(path.join(root, 'token-goat'), { recursive: true })
})

afterEach(() => {
  fs.rmSync(scratch, { recursive: true, force: true })
})

function plantFolder(folder: string, name: string | null): string {
  const dir = path.join(root, folder)
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true })
  if (name !== null) fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name }))
  return dir
}

describe('checkOldPackageFolders', () => {
  it('warns once per leftover and names the folder', () => {
    const ours = plantFolder('.token-goat-FYEwHQvB', 'token-goat')
    expect(checkOldPackageFolders(root)).toEqual([
      { name: 'Installation old copy', status: 'warn', message: `${ours} is an old copy of token-goat that an upgrade could not delete while a session used it. Close open agent sessions, then run \`token-goat doctor --fix\` to remove it.` },
    ])
  })

  it('warns about a leftover with no package.json without offering to remove it', () => {
    const gone = plantFolder('.token-goat-NoPkgJson', null)
    expect(checkOldPackageFolders(root)).toEqual([
      { name: 'Installation old copy', status: 'warn', message: `${gone} looks like a leftover of an old token-goat copy but holds no package.json. \`doctor --fix\` leaves it; delete it yourself once no session uses it.` },
    ])
  })

  it('says nothing when there is no leftover, a look-alike name, or no parent folder', () => {
    plantFolder('token-goat-extra', 'token-goat')
    expect(checkOldPackageFolders(root)).toEqual([])
    expect(checkOldPackageFolders(null)).toEqual([])
  })
})

describe('fixOldPackageFolders', () => {
  it('removes the leftover and says so; leaves a look-alike alone', () => {
    const ours = plantFolder('.token-goat-FYEwHQvB', 'token-goat')
    const extra = plantFolder('token-goat-extra', 'token-goat')
    expect(fixOldPackageFolders(root)).toEqual([`Removed the old copy of token-goat at ${ours}.`])
    expect(fs.existsSync(ours)).toBe(false)
    expect(fs.existsSync(extra)).toBe(true)
  })

  it('keeps the folder with no package.json and names it', () => {
    const gone = plantFolder('.token-goat-NoPkgJson', null)
    expect(fixOldPackageFolders(root)).toEqual([`token-goat: ${gone} looks like a leftover of an old token-goat copy but holds no package.json, so it was left in place. Delete it yourself once no session uses it.`])
    expect(fs.existsSync(gone)).toBe(true)
  })

  it('does nothing when there is no parent folder', () => {
    expect(fixOldPackageFolders(null)).toEqual([])
  })
})

describe('runningPackageParent', () => {
  it('is the folder holding an installed token-goat package, and null for any other layout', () => {
    expect(runningPackageParent(path.join(root, 'token-goat'))).toBe(root)
    expect(runningPackageParent(path.join(root, 'checkout'))).toBeNull()
    expect(runningPackageParent(null)).toBeNull()
  })
})

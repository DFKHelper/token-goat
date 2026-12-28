/** A hook or command run from inside a nested package reads the repository's `.token-goat.toml`, the same file `configProjectRootFor` finds for a file in that package, while the project file's locked keys stay locked. Fixtures are HAND-DERIVED: a repository root with a package.json and a `.token-goat.toml` and a package folder below it with its own package.json, laid out here; which keys are locked is read off PROJECT_LOCKED_SECTIONS in src/config_project.ts. */
import * as fs from 'node:fs'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { configProjectRootFor, invalidateConfigCache, loadConfig, resolveConfigProjectRoot } from '../src/config.js'
import { clearModuleCaches } from '../src/reset.js'
import { tempDir } from './helpers/temp-config.js'

// allow-cwd: the directory these tests chdir into and restore, not a repo root
const cwdBefore = process.cwd()
/** One spelling of a path for comparison: the native real path (plain realpathSync keeps a Windows 8.3 short folder name such as runner~1 as written, while the working directory reads back long), with the drive letter case folded on Windows. */
function canon(p: string): string {
  const real = fs.realpathSync.native(p)
  return process.platform === 'win32' ? real.toLowerCase() : real
}

let repo = ''
let pkg = ''

beforeEach(() => {
  repo = tempDir()
  pkg = path.join(repo, 'packages', 'a')
  fs.mkdirSync(pkg, { recursive: true })
  fs.writeFileSync(path.join(repo, 'package.json'), '{}\n')
  fs.writeFileSync(path.join(pkg, 'package.json'), '{}\n')
  clearModuleCaches()
  invalidateConfigCache()
})

afterEach(() => {
  process.chdir(cwdBefore)
  clearModuleCaches()
  invalidateConfigCache()
})

describe('resolveConfigProjectRoot in a nested package', () => {
  it('answers the repository root that holds the .token-goat.toml, as configProjectRootFor does', () => {
    fs.writeFileSync(path.join(repo, '.token-goat.toml'), '[hints]\nedit_callers = false\n')
    process.chdir(pkg)
    clearModuleCaches()
    const resolved = resolveConfigProjectRoot()
    expect(canon(resolved)).toBe(canon(repo))
    expect(canon(resolved)).toBe(canon(configProjectRootFor(process.cwd())))
  })

  it('applies an unlocked key from the repository file and still strips a locked one', () => {
    fs.writeFileSync(path.join(repo, '.token-goat.toml'), '[hints]\nedit_callers = false\n[mcp]\nconfine_reads_to_project_root = true\n')
    process.chdir(pkg)
    clearModuleCaches()
    invalidateConfigCache()
    const config = loadConfig()
    expect(config.hints.edit_callers).toBe(false)
    expect(config.mcp.confine_reads_to_project_root).toBe(false)
  })

  it('prefers the package own file when the package has one', () => {
    fs.writeFileSync(path.join(repo, '.token-goat.toml'), '[hints]\nedit_callers = false\n')
    fs.writeFileSync(path.join(pkg, '.token-goat.toml'), '[hints]\nedit_callers = true\n')
    process.chdir(pkg)
    clearModuleCaches()
    expect(canon(resolveConfigProjectRoot())).toBe(canon(pkg))
  })

  it('answers the package itself when no ancestor project holds a .token-goat.toml', () => {
    process.chdir(pkg)
    clearModuleCaches()
    expect(canon(resolveConfigProjectRoot())).toBe(canon(pkg))
  })
})

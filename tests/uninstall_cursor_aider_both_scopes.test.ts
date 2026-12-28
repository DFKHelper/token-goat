// Provenance: HAND-DERIVED: installs through the real bridges in a scratch home and a scratch project, then runs the real cmdUninstall.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { aiderConventionsPath, installAider, isAiderInstalled } from '../src/bridges/aider_install.js'
import { installCursor, isCursorInstalled } from '../src/bridges/cursor_install.js'
import { cmdUninstall } from '../src/cli_install.js'
import { pinInstalledEntry } from './helpers/installed_entry.js'

const HOME_VARS = ['USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME']

describe('uninstall --cursor and --aider with no scope flag', () => {
  let scratch: string
  let project: string
  let savedCwd: string
  let savedEnv: Record<string, string | undefined>
  let restoreEntry: () => void
  let savedExitCode: typeof process.exitCode

  beforeEach(() => {
    scratch = mkdtempSync(path.join(os.tmpdir(), 'tg-unin-scopes-'))
    const home = path.join(scratch, 'home')
    project = path.join(scratch, 'proj')
    mkdirSync(home)
    mkdirSync(project)
    savedCwd = process.cwd()
    process.chdir(project)
    savedEnv = Object.fromEntries(HOME_VARS.map((name) => [name, process.env[name]]))
    for (const variable of HOME_VARS) process.env[variable] = home
    restoreEntry = pinInstalledEntry(home)
    savedExitCode = process.exitCode
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    installCursor()
    installCursor({ project: true, projectRoot: project })
    installAider({ user: true })
    installAider({ project: true, projectRoot: project })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    restoreEntry()
    process.chdir(savedCwd)
    for (const name of HOME_VARS) {
      const value = savedEnv[name]
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    process.exitCode = savedExitCode
    rmSync(scratch, { recursive: true, force: true })
  })

  const present = (): { cursorUser: boolean; cursorProject: boolean; aiderUser: boolean; aiderProject: boolean } => ({
    cursorUser: isCursorInstalled(),
    cursorProject: isCursorInstalled({ project: true, projectRoot: project }),
    aiderUser: isAiderInstalled({ user: true }),
    aiderProject: isAiderInstalled({ project: true, projectRoot: project }),
  })

  it('removes both scopes', async () => {
    expect(present()).toEqual({ cursorUser: true, cursorProject: true, aiderUser: true, aiderProject: true })
    expect(aiderConventionsPath({ project: true, projectRoot: project })).not.toBe(aiderConventionsPath({ user: true }))
    await cmdUninstall({ cursor: true, aider: true })
    expect(present()).toEqual({ cursorUser: false, cursorProject: false, aiderUser: false, aiderProject: false })
  })

  it('--project leaves the user scope', async () => {
    await cmdUninstall({ cursor: true, aider: true, project: true })
    expect(present()).toEqual({ cursorUser: true, cursorProject: false, aiderUser: true, aiderProject: false })
  })

  it('--user leaves the project scope', async () => {
    await cmdUninstall({ cursor: true, aider: true, user: true })
    expect(present()).toEqual({ cursorUser: false, cursorProject: true, aiderUser: false, aiderProject: true })
  })
})

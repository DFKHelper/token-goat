// Provenance: HAND-DERIVED: the places are the ones src/bridges/aider_install.ts writes to (CONVENTIONS.md, .aider.conventions.md once it exists, and ~/.aider.conventions.md); the blocks come from the real installAider, and the home is a temp folder.
import * as fs from 'node:fs'
import * as path from 'node:path'
import type * as NodeOs from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:os', async (importOriginal) => {
  const original = await importOriginal<typeof NodeOs>()
  return {
    ...original,
    homedir: vi.fn((...args: Parameters<typeof original.homedir>) => original.homedir(...args)),
  }
})

import * as os from 'node:os'
import { installAider, isAiderInstalled, uninstallAider } from '../src/bridges/aider_install.js'

describe('isAiderInstalled reads every place the installer writes and uninstall strips', () => {
  let home: string
  let proj: string

  beforeEach(() => {
    home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-aider-status-home-')))
    proj = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-aider-status-proj-')))
    ;(os.homedir as unknown as ReturnType<typeof vi.fn>).mockReturnValue(home)
  })

  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true })
    fs.rmSync(proj, { recursive: true, force: true })
  })

  const project = (): boolean => isAiderInstalled({ project: true, projectRoot: proj })

  it('is true when only CONVENTIONS.md holds the block and .aider.conventions.md has appeared since', () => {
    installAider({ project: true, projectRoot: proj })
    fs.writeFileSync(path.join(proj, '.aider.conventions.md'), '# Other rules\n')
    expect(project()).toBe(true)
  })

  it('is true when only .aider.conventions.md holds the block', () => {
    fs.writeFileSync(path.join(proj, '.aider.conventions.md'), '# Other rules\n')
    installAider({ project: true, projectRoot: proj })
    fs.writeFileSync(path.join(proj, 'CONVENTIONS.md'), '# My rules\n')
    expect(project()).toBe(true)
  })

  it('is true for the user file in the user scope and false for the project scope', () => {
    installAider({ user: true })
    expect(isAiderInstalled({ user: true })).toBe(true)
    expect(project()).toBe(false)
  })

  it('is false when neither project file holds a block, and after uninstall', () => {
    fs.writeFileSync(path.join(proj, 'CONVENTIONS.md'), '# My rules\n')
    fs.writeFileSync(path.join(proj, '.aider.conventions.md'), '# Other rules\n')
    expect(project()).toBe(false)
    installAider({ project: true, projectRoot: proj })
    expect(project()).toBe(true)
    uninstallAider({ project: true, projectRoot: proj })
    expect(project()).toBe(false)
  })

  it('still reports the install as new when the block sits only in the file not chosen now', () => {
    installAider({ project: true, projectRoot: proj })
    fs.writeFileSync(path.join(proj, '.aider.conventions.md'), '# Other rules\n')
    expect(installAider({ project: true, projectRoot: proj }).alreadyInstalled).toBe(false)
  })
})

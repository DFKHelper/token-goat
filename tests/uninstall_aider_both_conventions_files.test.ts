// Provenance: HAND-DERIVED: the two file names are the ones src/bridges/aider_install.ts picks between (CONVENTIONS.md, and .aider.conventions.md once it exists); the blocks are written by the real installAider, so their markers are the shipping ones.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { AIDER_CONVENTIONS_BEGIN, installAider, isAiderInstalled, uninstallAider } from '../src/bridges/aider_install.js'

describe('Aider uninstall strips the block from both conventions files', () => {
  let tmp: string
  let first: string
  let second: string
  const USER_FIRST = '# My rules\n\nAlways write tests.\n'
  const USER_SECOND = '# Other rules\n\nPrefer small functions.\n'

  beforeEach(() => {
    tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-aider-both-')))
    first = path.join(tmp, 'CONVENTIONS.md')
    second = path.join(tmp, '.aider.conventions.md')
  })

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  const uninstall = (): boolean => uninstallAider({ project: true, projectRoot: tmp })

  it('removes a block left in CONVENTIONS.md after .aider.conventions.md appeared', () => {
    fs.writeFileSync(first, USER_FIRST)
    installAider({ project: true, projectRoot: tmp })
    expect(fs.readFileSync(first, 'utf8')).toContain(AIDER_CONVENTIONS_BEGIN)
    fs.writeFileSync(second, USER_SECOND)
    expect(uninstall()).toBe(true)
    expect(fs.readFileSync(first, 'utf8')).toBe(USER_FIRST)
    expect(fs.readFileSync(second, 'utf8')).toBe(USER_SECOND)
  })

  it('removes a block in .aider.conventions.md and leaves CONVENTIONS.md as it was', () => {
    fs.writeFileSync(second, USER_SECOND)
    fs.writeFileSync(first, USER_FIRST)
    installAider({ project: true, projectRoot: tmp })
    expect(fs.readFileSync(second, 'utf8')).toContain(AIDER_CONVENTIONS_BEGIN)
    expect(uninstall()).toBe(true)
    expect(fs.readFileSync(second, 'utf8')).toBe(USER_SECOND)
    expect(fs.readFileSync(first, 'utf8')).toBe(USER_FIRST)
  })

  it('removes a block from each file when both hold one, keeping the user text of both', () => {
    fs.writeFileSync(first, USER_FIRST)
    installAider({ project: true, projectRoot: tmp })
    fs.writeFileSync(second, USER_SECOND)
    installAider({ project: true, projectRoot: tmp })
    expect(fs.readFileSync(first, 'utf8')).toContain(AIDER_CONVENTIONS_BEGIN)
    expect(fs.readFileSync(second, 'utf8')).toContain(AIDER_CONVENTIONS_BEGIN)
    expect(uninstall()).toBe(true)
    expect(fs.readFileSync(first, 'utf8')).toBe(USER_FIRST)
    expect(fs.readFileSync(second, 'utf8')).toBe(USER_SECOND)
    expect(isAiderInstalled({ project: true, projectRoot: tmp })).toBe(false)
  })

  it('deletes only a file install created: the first file goes, a later user file stays', () => {
    installAider({ project: true, projectRoot: tmp })
    fs.writeFileSync(second, USER_SECOND)
    expect(uninstall()).toBe(true)
    expect(fs.existsSync(first)).toBe(false)
    expect(fs.readFileSync(second, 'utf8')).toBe(USER_SECOND)
  })

  it('answers false and changes nothing when neither file holds a block', () => {
    fs.writeFileSync(first, USER_FIRST)
    fs.writeFileSync(second, USER_SECOND)
    expect(uninstall()).toBe(false)
    expect(fs.readFileSync(first, 'utf8')).toBe(USER_FIRST)
    expect(fs.readFileSync(second, 'utf8')).toBe(USER_SECOND)
  })
})

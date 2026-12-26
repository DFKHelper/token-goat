import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { aiderProjectConventionsPath, installAider, uninstallAider } from '../src/bridges/aider_install.js'

// HAND-DERIVED: an Aider conventions file the user already had (empty before install) is the user's; uninstall strips the token-goat block and must keep the file. A file the install created is removed once the block is gone.
describe('Aider uninstall deletes the conventions file only when install created it', () => {
  let tmp: string

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-aider-user-file-'))
  })

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('keeps an empty conventions file that existed before install', () => {
    const conventions = aiderProjectConventionsPath(tmp)
    fs.writeFileSync(conventions, '')
    installAider({ project: true, projectRoot: tmp })
    uninstallAider({ project: true, projectRoot: tmp })
    expect(fs.existsSync(conventions)).toBe(true)
    expect(fs.readFileSync(conventions, 'utf8').trim()).toBe('')
  })

  it('removes a conventions file that install created', () => {
    const conventions = aiderProjectConventionsPath(tmp)
    installAider({ project: true, projectRoot: tmp })
    expect(fs.existsSync(conventions)).toBe(true)
    uninstallAider({ project: true, projectRoot: tmp })
    expect(fs.existsSync(conventions)).toBe(false)
  })
})

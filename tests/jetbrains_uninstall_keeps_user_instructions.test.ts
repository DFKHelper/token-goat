import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  installJetbrains,
  jetbrainsInstructionsPath,
  uninstallJetbrains,
} from '../src/bridges/jetbrains_install.js'

// HAND-DERIVED: a JetBrains Copilot instructions file the user already had (empty before install) is the user's. Uninstall strips the token-goat block and must keep the file, empty. A file the install created is removed once the block is gone.
describe('JetBrains uninstall deletes the instructions file only when install created it', () => {
  let tmp: string

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-jb-user-instr-'))
  })

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('keeps an empty instructions file that existed before install', () => {
    const instrPath = jetbrainsInstructionsPath('project', tmp)
    fs.mkdirSync(path.dirname(instrPath), { recursive: true })
    fs.writeFileSync(instrPath, '')
    installJetbrains({ project: true, projectRoot: tmp })
    uninstallJetbrains({ project: true, projectRoot: tmp })
    expect(fs.existsSync(instrPath)).toBe(true)
    expect(fs.readFileSync(instrPath, 'utf8').trim()).toBe('')
  })

  it('removes an instructions file that install created', () => {
    const instrPath = jetbrainsInstructionsPath('project', tmp)
    installJetbrains({ project: true, projectRoot: tmp })
    expect(fs.existsSync(instrPath)).toBe(true)
    uninstallJetbrains({ project: true, projectRoot: tmp })
    expect(fs.existsSync(instrPath)).toBe(false)
  })
})

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  installJetbrains,
  jetbrainsInstructionsPath,
  jetbrainsProjectMcpPath,
  uninstallJetbrains,
} from '../src/bridges/jetbrains_install.js'

// HAND-DERIVED: a project-scope JetBrains install writes .idea/copilot-instructions.md. A directory at that path cannot be read as the instructions file, so the uninstall cannot strip its block; that failure must be reported, never passed over as "nothing to remove".
describe('JetBrains uninstall reports an instructions file it could not update', () => {
  let tmp: string

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-jb-instr-failure-'))
  })

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('throws a named error for the instructions path after the MCP entry is removed', () => {
    installJetbrains({ project: true, projectRoot: tmp })
    const instrPath = jetbrainsInstructionsPath('project', tmp)
    fs.rmSync(instrPath)
    fs.mkdirSync(instrPath)
    expect(() => uninstallJetbrains({ project: true, projectRoot: tmp })).toThrow(/copilot-instructions\.md/)
    // install created this mcp.json and token-goat was its only server, so removing the entry leaves nothing and the file goes too.
    expect(fs.existsSync(jetbrainsProjectMcpPath(tmp))).toBe(false)
  })

  it('an absent instructions file is nothing to report and does not throw', () => {
    installJetbrains({ project: true, projectRoot: tmp })
    fs.rmSync(jetbrainsInstructionsPath('project', tmp), { force: true })
    expect(() => uninstallJetbrains({ project: true, projectRoot: tmp })).not.toThrow()
  })
})

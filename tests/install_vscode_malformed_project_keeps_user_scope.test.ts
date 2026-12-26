/** A malformed project `.vscode/mcp.json` must fail the `install --vscode` run before the user -> project migration removes the user-scope install. The migration is the only step that rewrites a file the user did not name, so a run that then cannot write the project file would leave the user with neither scope. PROVENANCE: HAND-DERIVED. The malformed bytes are a truncated JSON object this test writes; the file locations come from vscodeMcpPath and installVscode themselves, and the user-scope install is the real `installVscode({})` run in the arrange step. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { _resetDataDirCacheForTesting } from '../src/constants.js'
import { installVscode, vscodeInstructionsPath, vscodeMcpPath } from '../src/bridges/vscode_install.js'

let root: string
let project: string
let home: string
let saved: Record<string, string | undefined>

const ENV_KEYS = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME']

beforeEach(() => {
  saved = {}
  for (const k of ENV_KEYS) saved[k] = process.env[k]
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-vscode-malformed-')))
  project = path.join(root, 'project')
  home = path.join(root, 'home')
  fs.mkdirSync(project, { recursive: true })
  fs.mkdirSync(path.join(home, 'AppData', 'Roaming'), { recursive: true })
  process.env['HOME'] = home
  process.env['USERPROFILE'] = home
  process.env['APPDATA'] = path.join(home, 'AppData', 'Roaming')
  process.env['LOCALAPPDATA'] = path.join(root, 'data')
  process.env['XDG_DATA_HOME'] = path.join(root, 'data')
  // An absolute XDG_CONFIG_HOME (the global test setup sets one) beats ~/.config on Linux, so pin it under the fake home.
  process.env['XDG_CONFIG_HOME'] = path.join(home, '.config')
  _resetDataDirCacheForTesting()
})

afterEach(() => {
  for (const k of ENV_KEYS) {
    const v = saved[k]
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  _resetDataDirCacheForTesting()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('a malformed project mcp.json fails the install before the user-scope install is migrated', () => {
  it('leaves the user-scope MCP entry and guidance in place when the project file cannot be read', () => {
    installVscode({})
    const userMcp = vscodeMcpPath({})
    const userGuidance = vscodeInstructionsPath({})
    const userMcpBefore = fs.readFileSync(userMcp)
    const projectMcp = vscodeMcpPath({ project: true, projectRoot: project })
    fs.mkdirSync(path.dirname(projectMcp), { recursive: true })
    fs.writeFileSync(projectMcp, '{ "servers": ')

    expect(() => installVscode({ project: true, projectRoot: project })).toThrow()

    expect(fs.existsSync(userMcp) && fs.readFileSync(userMcp).equals(userMcpBefore)).toBe(true)
    expect(fs.existsSync(userGuidance)).toBe(true)
  })
})

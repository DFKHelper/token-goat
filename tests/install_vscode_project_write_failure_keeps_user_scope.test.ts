/** A project write that fails after the user -> project migration must not leave the user-scope install removed with nothing written to the project. The migration is the only step that rewrites a file the user did not name, so the project write has to happen first, or the migration has to be undone. PROVENANCE: HAND-DERIVED. The failure is a simulated write error on the project mcp.json path, injected at the writeConfigText seam; the user-scope install is the real `installVscode({})` run in the arrange step. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as Util from '../src/util_config.js'
import { _resetDataDirCacheForTesting } from '../src/constants.js'
import { installVscode, vscodeInstructionsPath, vscodeMcpPath } from '../src/bridges/vscode_install.js'
import { useStubbedHookSelftest } from './helpers/hook_selftest_stub.js'

useStubbedHookSelftest()

const failure = vi.hoisted(() => ({ failPath: '' }))

vi.mock('../src/util_config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof Util>()
  return {
    ...actual,
    writeConfigText: (p: string, text: string) => {
      if (failure.failPath !== '' && p === failure.failPath) throw new Error('EACCES: simulated project write failure')
      return actual.writeConfigText(p, text)
    },
  }
})

let root: string
let project: string
let home: string
let saved: Record<string, string | undefined>

const ENV_KEYS = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME']

beforeEach(() => {
  saved = {}
  for (const k of ENV_KEYS) saved[k] = process.env[k]
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-vscode-writefail-')))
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
  failure.failPath = ''
  for (const k of ENV_KEYS) {
    const v = saved[k]
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  _resetDataDirCacheForTesting()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('a failed project write does not leave the user-scope install migrated away', () => {
  it('keeps the user-scope MCP entry and guidance when the project mcp.json cannot be written', () => {
    installVscode({})
    const userMcp = vscodeMcpPath({})
    const userGuidance = vscodeInstructionsPath({})
    const userMcpBefore = fs.readFileSync(userMcp)
    const projectMcp = vscodeMcpPath({ project: true, projectRoot: project })
    fs.mkdirSync(path.dirname(projectMcp), { recursive: true })
    fs.writeFileSync(projectMcp, '{ "servers": {} }\n')
    failure.failPath = projectMcp

    expect(() => installVscode({ project: true, projectRoot: project })).toThrow('simulated project write failure')

    expect(fs.existsSync(userMcp) && fs.readFileSync(userMcp).equals(userMcpBefore)).toBe(true)
    expect(fs.existsSync(userGuidance)).toBe(true)
  })
})

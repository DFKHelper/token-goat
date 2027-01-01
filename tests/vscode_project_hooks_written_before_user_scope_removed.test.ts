/** A project VS Code run must write and prove its hooks file before the user-scope install is migrated away: a malformed `.github/hooks/token-goat.json` used to fail after the migration had removed the user hooks, leaving VS Code with none. Provenance: HAND-DERIVED; the malformed bytes are a truncated JSON object, the user-scope state is what the real installVscode({}) writes. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { _resetDataDirCacheForTesting } from '../src/constants.js'
import { installVscode, vscodeHooksDir, vscodeHooksInstalled, vscodeInstructionsPath, vscodeMcpPath } from '../src/bridges/vscode_install.js'
import { useStubbedHookSelftest } from './helpers/hook_selftest_stub.js'

useStubbedHookSelftest()

let root: string
let project: string
let home: string
let saved: Record<string, string | undefined>

const ENV_KEYS = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME']

beforeEach(() => {
  saved = {}
  for (const k of ENV_KEYS) saved[k] = process.env[k]
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-vscode-hooksfirst-')))
  project = path.join(root, 'project')
  home = path.join(root, 'home')
  fs.mkdirSync(project, { recursive: true })
  fs.mkdirSync(path.join(home, 'AppData', 'Roaming'), { recursive: true })
  process.env['HOME'] = home
  process.env['USERPROFILE'] = home
  process.env['APPDATA'] = path.join(home, 'AppData', 'Roaming')
  process.env['LOCALAPPDATA'] = path.join(root, 'data')
  process.env['XDG_DATA_HOME'] = path.join(root, 'data')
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

describe('a failed project hooks write leaves the user-scope VS Code install working', () => {
  it('keeps the user-scope MCP entry, guidance and hooks when the project hooks file is malformed', () => {
    installVscode({})
    expect(vscodeHooksInstalled()).toBe(true)
    const userMcp = vscodeMcpPath({})
    const userGuidance = vscodeInstructionsPath({})
    const projectHooks = path.join(vscodeHooksDir({ project: true, projectRoot: project }), 'token-goat.json')
    fs.mkdirSync(path.dirname(projectHooks), { recursive: true })
    fs.writeFileSync(projectHooks, '{ "hooks": ')

    expect(() => installVscode({ project: true, projectRoot: project })).toThrow()

    expect(fs.existsSync(userMcp)).toBe(true)
    expect(fs.existsSync(userGuidance)).toBe(true)
    expect(vscodeHooksInstalled()).toBe(true)
  })

  it('removes the project hooks file it just wrote when a later project write fails, so hooks do not run twice', () => {
    installVscode({})
    const projectOpts = { project: true, projectRoot: project }
    const projectHooks = path.join(vscodeHooksDir(projectOpts), 'token-goat.json')
    // A directory where the guidance file belongs: the write fails after the hooks file is in place.
    fs.mkdirSync(vscodeInstructionsPath(projectOpts), { recursive: true })

    expect(() => installVscode(projectOpts)).toThrow()

    expect(fs.existsSync(projectHooks), 'the project hooks file stayed beside the user-scope hooks').toBe(false)
    expect(vscodeHooksInstalled()).toBe(true)
  })
})

// provenance: HAND-DERIVED: a home path holding a percent sign, built in this file; no real Hermes install or harness config is read.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { dump as dumpYaml } from 'js-yaml'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { hermesHomeDir } from '../src/bridges/hermes_install.js'
import { SHIM_FILE } from '../src/bridges/shim_common.js'
import { checkNativeHooks } from '../src/cli_doctor_native.js'

let tmp = ''
let realPlatform: NodeJS.Platform

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-pct-doctor-'))
  realPlatform = process.platform
  // Windows is where the hook runs through cmd.exe, the shell that refuses a percent sign.
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
  const home = path.join(tmp, 'pct%50 home')
  vi.stubEnv('USERPROFILE', home)
  vi.stubEnv('HOME', home)
  vi.stubEnv('APPDATA', path.join(home, 'AppData', 'Roaming'))
  vi.stubEnv('LOCALAPPDATA', path.join(home, 'AppData', 'Local'))
  vi.stubEnv('XDG_CONFIG_HOME', path.join(home, '.config'))
  vi.stubEnv('XDG_DATA_HOME', path.join(home, '.local', 'share'))
  vi.stubEnv('CODEX_HOME', path.join(home, '.codex'))
  vi.stubEnv('COPILOT_HOME', path.join(home, '.copilot'))
  vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(home, '.claude'))
  vi.stubEnv('KIMI_CODE_HOME', path.join(home, '.kimi-code'))
  vi.stubEnv('TOKEN_GOAT_NATIVE_HOOKS', '0')
  vi.stubEnv('HERMES_HOME', path.join(home, '.hermes'))
})

afterEach(() => {
  Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true })
  vi.unstubAllEnvs()
  fs.rmSync(tmp, { recursive: true, force: true })
})

describe('doctor on a wired Hermes setup whose home path holds a percent sign', () => {
  it('does not throw and reports the Hermes row as a warning naming the cmd.exe reason', () => {
    const shim = path.join(hermesHomeDir(), 'hooks', SHIM_FILE)
    fs.mkdirSync(hermesHomeDir(), { recursive: true })
    fs.writeFileSync(
      path.join(hermesHomeDir(), 'config.yaml'),
      dumpYaml({ hooks: { pre_tool_call: [{ command: `${process.execPath} "${shim}" pre_tool_call` }] } }),
    )

    const rows = checkNativeHooks(path.join(tmp, 'no-stats.db'))

    const hermes = rows.find((r) => r.name === 'Native hooks (Hermes Agent)')
    expect(hermes?.status).toBe('warn')
    expect(hermes?.message).toContain('cannot hold a percent sign')
  })
})

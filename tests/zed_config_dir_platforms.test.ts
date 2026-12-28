// Provenance: FORMAT-DERIVED: https://zed.dev/docs/configuring-zed names ~/.config/zed on macOS; only Linux and FreeBSD follow XDG_CONFIG_HOME.
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { zedSettingsPath } from '../src/bridges/zed_install.js'

const VARS = ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'APPDATA'] as const
const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!
let saved: Record<string, string | undefined>
let home: string
let xdg: string

function setPlatform(value: string): void {
  Object.defineProperty(process, 'platform', { ...realPlatform, value })
}

beforeEach(() => {
  saved = Object.fromEntries(VARS.map((name) => [name, process.env[name]]))
  home = path.join(os.tmpdir(), 'tg-zed-home')
  xdg = path.join(os.tmpdir(), 'tg-zed-xdg')
  process.env['HOME'] = home
  process.env['USERPROFILE'] = home
  process.env['XDG_CONFIG_HOME'] = xdg
})

afterEach(() => {
  Object.defineProperty(process, 'platform', realPlatform)
  for (const name of VARS) {
    const value = saved[name]
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
})

describe('zedConfigDir by platform', () => {
  it('macOS ignores XDG_CONFIG_HOME and uses ~/.config/zed', () => {
    setPlatform('darwin')
    expect(zedSettingsPath()).toBe(path.join(home, '.config', 'zed', 'settings.json'))
  })

  it.each(['linux', 'freebsd'])('%s follows XDG_CONFIG_HOME', (platform) => {
    setPlatform(platform)
    expect(zedSettingsPath()).toBe(path.join(xdg, 'zed', 'settings.json'))
  })

  it('linux without XDG_CONFIG_HOME uses ~/.config/zed', () => {
    setPlatform('linux')
    delete process.env['XDG_CONFIG_HOME']
    expect(zedSettingsPath()).toBe(path.join(home, '.config', 'zed', 'settings.json'))
  })
})

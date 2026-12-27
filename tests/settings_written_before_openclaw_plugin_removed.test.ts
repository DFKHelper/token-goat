// Provenance: HAND-DERIVED: the order is read from the files on disk at the moment the plugin file is unlinked.
import * as fs from 'node:fs'
import nodeFs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import * as path from 'node:path'

import type * as NodeOs from 'node:os'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:os', async (importOriginal) => {
  const original = await importOriginal<typeof NodeOs>()
  return { ...original, homedir: vi.fn((...args: Parameters<typeof original.homedir>) => original.homedir(...args)) }
})

import * as os from 'node:os'

import { installOpenclaw, openclawConfigPath, openclawPluginPath, uninstallOpenclaw } from '../src/bridges/openclaw_install.js'

let TMP: string

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-openclaw-order-'))
  ;(os.homedir as unknown as ReturnType<typeof vi.fn>).mockReturnValue(TMP)
})

afterEach(() => {
  vi.restoreAllMocks()
  syncBuiltinESMExports()
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('uninstallOpenclaw order', () => {
  it('has rewritten openclaw.json before the plugin file is removed', () => {
    installOpenclaw()
    // Keep the config alive after uninstall, so its content can be read at the moment of the unlink.
    const configPath = openclawConfigPath()
    const settings = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>
    settings.other = 'kept'
    fs.writeFileSync(configPath, JSON.stringify(settings, null, 2))

    const pluginPath = openclawPluginPath()
    let configAtPluginUnlink: string | undefined
    const real = nodeFs.unlinkSync.bind(nodeFs)
    vi.spyOn(nodeFs, 'unlinkSync').mockImplementation((p) => {
      if (String(p) === pluginPath) configAtPluginUnlink = fs.readFileSync(configPath, 'utf8')
      return real(p)
    })
    syncBuiltinESMExports()

    expect(uninstallOpenclaw()).toBe(true)
    expect(configAtPluginUnlink, 'the plugin file was removed while openclaw.json still named it').toBeDefined()
    expect(configAtPluginUnlink).not.toContain('token-goat')
  })
})

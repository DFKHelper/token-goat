// Fixture provenance: HAND-DERIVED; the settings and shim files are written here, and the hook marker is the one install.ts matches.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const fault = vi.hoisted(() => ({ target: '', on: false }))

// The fault sits at the settings writer: a fault on atomicWriteBytes behind the util.ts barrel never fired in this file.
vi.mock('../src/util_config.js', async (importOriginal) => {
  const real: Record<string, unknown> & { writeJsonSettings: (p: string, settings: unknown) => void } = await importOriginal()
  return {
    ...real,
    writeJsonSettings: (p: string, settings: unknown): void => {
      if (fault.on && p === fault.target) throw new Error('disk full')
      real.writeJsonSettings(p, settings)
    },
  }
})

import { claudeHookScriptPath, settingsPath, uninstallHooks } from '../src/install.js'

const ENV_KEYS = ['CLAUDE_CONFIG_DIR', 'HOME', 'USERPROFILE'] as const
const saved = new Map<string, string | undefined>()
let root: string

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-settings-first-'))
  for (const key of ENV_KEYS) saved.set(key, process.env[key])
  process.env['CLAUDE_CONFIG_DIR'] = path.join(root, '.claude')
  process.env['HOME'] = root
  process.env['USERPROFILE'] = root
  fs.mkdirSync(path.join(root, '.claude', 'hooks'), { recursive: true })
  fault.on = false
  fault.target = settingsPath('user')
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = saved.get(key)
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  fault.on = false
  fs.rmSync(root, { recursive: true, force: true })
})

/** The settings and shim an install leaves behind: one token-goat hook that runs the shim. */
function plantInstall(): void {
  const shim = claudeHookScriptPath()
  fs.writeFileSync(shim, '// token-goat-shim\n')
  const hook = { type: 'command', command: `node "${shim}" hook claudecode PreToolUse` }
  const settings = { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [hook] }] } }
  fs.writeFileSync(settingsPath('user'), JSON.stringify(settings, null, 2) + '\n')
}

describe('uninstall writes the settings before it removes the hook shim', () => {
  it('keeps the shim when the settings write fails, so the hook the settings still name keeps working', () => {
    plantInstall()
    const before = fs.readFileSync(settingsPath('user'), 'utf8')
    fault.on = true
    expect(() => uninstallHooks('user')).toThrow('disk full')
    expect(fs.existsSync(claudeHookScriptPath()), 'the shim was removed while the settings still named it').toBe(true)
    expect(fs.readFileSync(settingsPath('user'), 'utf8')).toBe(before)
  })

  it('removes the entries and the shim on a clean uninstall', () => {
    plantInstall()
    expect(uninstallHooks('user')).toBe(true)
    expect(fs.existsSync(claudeHookScriptPath())).toBe(false)
    expect(fs.readFileSync(settingsPath('user'), 'utf8')).not.toContain('token-goat-shim')
  })
})

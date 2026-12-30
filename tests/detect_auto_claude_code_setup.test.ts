/** `install --detect --auto` must set up Claude Code when it is detected, like every other detected host, and `--detect` alone must write nothing. PROVENANCE: HAND-DERIVED from the install command's documented flags: `--detect` lists, `--auto` installs what is detected. Every home is a scratch directory. */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as DetectEcosystems from '../src/bridges/detect_ecosystems.js'
import { cmdInstall } from '../src/cli_install.js'

const detected = vi.hoisted(() => ({ ids: [] as string[] }))

// HAND-DERIVED: the detector's item shape (id, name, flag, detected, reasons) per src/bridges/detect_ecosystems.ts.
vi.mock('../src/bridges/detect_ecosystems.js', async (importOriginal) => ({
  ...(await importOriginal<typeof DetectEcosystems>()),
  detectEcosystems: () => ({
    items: ['claudecode', 'copilot'].map((id) => ({ id, name: id, flag: `--${id}`, detected: detected.ids.includes(id), reasons: [] })),
    detectedFlags: detected.ids.map((id) => `--${id}`),
  }),
}))

function listFiles(dir: string): string[] {
  const found: string[] = []
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(path.join(d, e.name))
      else found.push(path.relative(dir, path.join(d, e.name)))
    }
  }
  walk(dir)
  return found
}

describe('install --detect --auto', () => {
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
  let home = ''
  let proj = ''
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-detauto-home-'))
    proj = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-detauto-proj-'))
    process.env.HOME = home
    process.env.USERPROFILE = home
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    vi.spyOn(process, 'cwd').mockReturnValue(proj)
  })
  afterEach(() => {
    for (const key of ['HOME', 'USERPROFILE'] as const) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
    fs.rmSync(home, { recursive: true, force: true })
    fs.rmSync(proj, { recursive: true, force: true })
    detected.ids = []
    vi.restoreAllMocks()
  })

  const claudeSettings = (): string => path.join(home, '.claude', 'settings.json')

  it('writes Claude Code settings when Claude Code is detected', async () => {
    detected.ids = ['claudecode']
    await cmdInstall({ detect: true, auto: true, index: false })
    expect(fs.existsSync(claudeSettings())).toBe(true)
  })

  it('installs Claude Code and the other detected host together', async () => {
    detected.ids = ['claudecode', 'copilot']
    await cmdInstall({ detect: true, auto: true, index: false })
    expect(fs.existsSync(claudeSettings())).toBe(true)
    expect(fs.existsSync(path.join(home, '.copilot'))).toBe(true)
  })

  it('leaves Claude Code out when only Copilot CLI is detected', async () => {
    detected.ids = ['copilot']
    await cmdInstall({ detect: true, auto: true, index: false })
    expect(fs.existsSync(path.join(home, '.copilot'))).toBe(true)
    expect(fs.existsSync(claudeSettings())).toBe(false)
  })

  it('writes nothing when nothing is detected', async () => {
    await cmdInstall({ detect: true, auto: true, index: false })
    expect(listFiles(home)).toEqual([])
  })

  it('writes nothing for any host with --detect alone', async () => {
    detected.ids = ['claudecode', 'copilot']
    await cmdInstall({ detect: true, index: false })
    expect(listFiles(home)).toEqual([])
  })
})

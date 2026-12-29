import * as fs from 'node:fs'
import * as path from 'node:path'

import type * as NodeOs from 'node:os'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:os', async (importOriginal) => {
  const original = await importOriginal<typeof NodeOs>()
  return { ...original, homedir: vi.fn((...args: Parameters<typeof original.homedir>) => original.homedir(...args)) }
})

import * as os from 'node:os'

import { installKimi, uninstallKimi } from '../src/bridges/kimi_install.js'
import { displaySafeText } from '../src/paths.js'
import { kimiConfigPath } from '../src/purge.js'
import { pinInstalledEntry } from './helpers/installed_entry.js'

let TMP: string
let restoreEntry: () => void
let originalKimiHome: string | undefined
let stderr: string[]

beforeEach(() => {
  TMP = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-kimi-chained-')))
  ;(os.homedir as unknown as ReturnType<typeof vi.fn>).mockReturnValue(TMP)
  originalKimiHome = process.env['KIMI_CODE_HOME']
  delete process.env['KIMI_CODE_HOME']
  restoreEntry = pinInstalledEntry(TMP)
  stderr = []
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    stderr.push(String(chunk))
    return true
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  restoreEntry()
  if (originalKimiHome === undefined) delete process.env['KIMI_CODE_HOME']
  else process.env['KIMI_CODE_HOME'] = originalKimiHome
  fs.rmSync(TMP, { recursive: true, force: true })
})

/** The backups of the Kimi config that are left beside it. */
function leftBackups(config: string): string[] {
  const dir = path.dirname(config)
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir).filter((f) => f.startsWith(`${path.basename(config)}.bak.`)).sort().map((f) => path.join(dir, f))
}

describe('kimi uninstall keeps the backup that holds a command the user chained into our hook entry', () => {
  // FORMAT-DERIVED: installKimi writes each hook as a `command = "..."` line of the TOML config (src/bridges/kimi_install.ts); the user edit appends text inside that string.
  const chain = (text: string): void => {
    const config = kimiConfigPath()
    const edited = fs.readFileSync(config, 'utf8').replace(/^(command = ".*)"$/m, `$1${text}"`)
    expect(edited).toContain(text)
    fs.writeFileSync(config, edited)
  }

  it('keeps the newest backup and names it when text was added after our command', () => {
    installKimi()
    chain('; echo user-added')
    expect(uninstallKimi()).toBe(true)
    const config = kimiConfigPath()
    expect(!fs.existsSync(config) || !fs.readFileSync(config, 'utf8').includes('token-goat')).toBe(true)
    const backups = leftBackups(config)
    expect(backups.length).toBeGreaterThan(0)
    const newest = backups[backups.length - 1] as string
    expect(fs.readFileSync(newest, 'utf8')).toContain('user-added')
    const notices = stderr.filter((l) => l.includes('uninstall kept'))
    expect(notices).toHaveLength(1)
    expect(notices[0]).toContain(displaySafeText(config))
    expect(notices[0]).toContain(displaySafeText(newest))
  })

  it('removes the backups silently when the command is exactly what install wrote', () => {
    installKimi()
    expect(uninstallKimi()).toBe(true)
    expect(leftBackups(kimiConfigPath())).toEqual([])
    expect(stderr.filter((l) => l.includes('uninstall kept'))).toEqual([])
  })
})

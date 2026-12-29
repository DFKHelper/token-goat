import * as fs from 'node:fs'
import * as path from 'node:path'

import type * as NodeOs from 'node:os'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:os', async (importOriginal) => {
  const original = await importOriginal<typeof NodeOs>()
  return { ...original, homedir: vi.fn((...args: Parameters<typeof original.homedir>) => original.homedir(...args)) }
})

import * as os from 'node:os'

import { parse, stringify } from 'smol-toml'

import { codexConfigPath, installCodex, uninstallCodex } from '../src/bridges/codex_install.js'
import { geminiSettingsPath, installGemini, uninstallGemini } from '../src/bridges/gemini_install.js'
import { installQwen, qwenSettingsPath, uninstallQwen } from '../src/bridges/qwen_install.js'
import { displaySafeText } from '../src/paths.js'
import { pinInstalledEntry } from './helpers/installed_entry.js'

// Provenance: HAND-DERIVED. Each host's installer writes its own file (JSON for Gemini and Qwen, TOML for Codex); the test parses what the installer wrote, appends text to the first hook command and writes the file back, as a user editing the file would.

let TMP: string
let restoreEntry: () => void
let stderr: string[]

beforeEach(() => {
  TMP = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hosts-chained-')))
  ;(os.homedir as unknown as ReturnType<typeof vi.fn>).mockReturnValue(TMP)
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
  fs.rmSync(TMP, { recursive: true, force: true })
})

interface Group { hooks?: Array<{ command: string }> }
type Shape = { hooks?: Record<string, Group[]> }

/** Appends `text` to the first hook command of the parsed file and writes the file back. */
function chainFirst(file: string, text: string, toml: boolean): void {
  const raw = fs.readFileSync(file, 'utf8')
  const data = (toml ? parse(raw) : JSON.parse(raw)) as Shape
  let done = false
  for (const groups of Object.values(data.hooks ?? {})) {
    if (!Array.isArray(groups)) continue
    for (const group of groups) {
      for (const hook of group.hooks ?? []) {
        if (done) continue
        hook.command = `${hook.command}${text}`
        done = true
      }
    }
  }
  expect(done).toBe(true)
  fs.writeFileSync(file, toml ? stringify(data as Record<string, unknown>) : JSON.stringify(data, null, 2))
}

function leftBackups(file: string): string[] {
  const dir = path.dirname(file)
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir).filter((f) => f.startsWith(`${path.basename(file)}.bak.`)).sort().map((f) => path.join(dir, f))
}

const HOSTS = [
  { name: 'gemini', file: () => geminiSettingsPath(), install: () => installGemini(), uninstall: () => uninstallGemini(), toml: false },
  { name: 'qwen', file: () => qwenSettingsPath(), install: () => installQwen(), uninstall: () => uninstallQwen(), toml: false },
  { name: 'codex', file: () => codexConfigPath(), install: () => installCodex(), uninstall: () => uninstallCodex(), toml: true },
]

describe.each(HOSTS)('$name uninstall and a command the user chained into our hook entry', (host) => {
  it('does not lose the text the user added: it stays in the file, or the backup holding it is kept and named once', () => {
    host.install()
    chainFirst(host.file(), '; echo user-added', host.toml)
    expect(host.uninstall()).toBe(true)
    const file = host.file()
    // Gemini and Qwen read a chained line as not ours and leave the entry where it is; Codex strips it.
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes('user-added')) {
      expect(stderr.filter((l) => l.includes('uninstall kept'))).toEqual([])
      return
    }
    const backups = leftBackups(file)
    const newest = backups[backups.length - 1] as string
    expect(fs.readFileSync(newest, 'utf8')).toContain('user-added')
    const notices = stderr.filter((l) => l.includes('uninstall kept'))
    expect(notices).toHaveLength(1)
    expect(notices[0]).toContain(displaySafeText(file))
    expect(notices[0]).toContain(displaySafeText(newest))
  })

  it('removes the backups silently when the command is exactly what install wrote', () => {
    host.install()
    expect(host.uninstall()).toBe(true)
    expect(leftBackups(host.file())).toEqual([])
    expect(stderr.filter((l) => l.includes('uninstall kept'))).toEqual([])
  })
})

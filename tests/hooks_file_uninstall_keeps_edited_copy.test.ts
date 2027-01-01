import * as fs from 'node:fs'
import * as path from 'node:path'

import type * as NodeOs from 'node:os'

import type * as TgBackupFiles from '../src/backup_files.js'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:os', async (importOriginal) => {
  const original = await importOriginal<typeof NodeOs>()
  return { ...original, homedir: vi.fn((...args: Parameters<typeof original.homedir>) => original.homedir(...args)) }
})

import * as os from 'node:os'

// Lets a row make the one copy of a hooks file fail the way a full disk or a refused write does, and leaves every other call to the real function.
const copyFault = vi.hoisted(() => ({ failFor: undefined as string | undefined }))
vi.mock('../src/backup_files.js', async (importOriginal) => {
  const original = await importOriginal<typeof TgBackupFiles>()
  return {
    ...original,
    backupFile: (p: string): void => {
      if (copyFault.failFor !== undefined && p === copyFault.failFor) throw Object.assign(new Error('EACCES: permission denied, copyfile'), { code: 'EACCES' })
      original.backupFile(p)
    },
  }
})

import { backupFile } from '../src/backup_files.js'
import { copilotCliHooksDir, installCopilotCli, uninstallCopilotCli } from '../src/bridges/copilot_cli_install.js'
import { HOOKS_CONFIG_FILE } from '../src/bridges/copilot_hooks_owners.js'
import { installGrok, uninstallGrok } from '../src/bridges/grok_install.js'
import { displaySafeText } from '../src/paths.js'
import { grokConfigPath } from '../src/purge.js'
import { pinInstalledEntry } from './helpers/installed_entry.js'
import { useStubbedHookSelftest } from './helpers/hook_selftest_stub.js'

useStubbedHookSelftest()

let TMP: string
let restoreEntry: () => void
let savedEnv: Record<string, string | undefined>
let stderr: string[]
let origCwd: string
const ENV_KEYS = ['COPILOT_HOME', 'GROK_HOME', 'XDG_CONFIG_HOME']

beforeEach(() => {
  TMP = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hooks-copy-')))
  ;(os.homedir as unknown as ReturnType<typeof vi.fn>).mockReturnValue(TMP)
  savedEnv = {}
  for (const k of ENV_KEYS) {
    savedEnv[k] = process.env[k]
    delete process.env[k]
  }
  restoreEntry = pinInstalledEntry(TMP)
  // The Copilot install also writes guidance into the working project, so that is a scratch folder too.
  origCwd = process.cwd()
  fs.mkdirSync(path.join(TMP, 'project'))
  process.chdir(path.join(TMP, 'project'))
  stderr = []
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    stderr.push(String(chunk))
    return true
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  process.chdir(origCwd)
  restoreEntry()
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
  copyFault.failFor = undefined
  fs.rmSync(TMP, { recursive: true, force: true })
})

function leftBackups(config: string): string[] {
  const dir = path.dirname(config)
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir).filter((f) => f.startsWith(`${path.basename(config)}.bak.`)).sort().map((f) => path.join(dir, f))
}

type Host = {
  name: string
  config: () => string
  install: () => void
  uninstall: () => boolean
  addHook: (data: { hooks: Record<string, unknown[]> }) => void
}

// FORMAT-DERIVED: Copilot entries are {bash, powershell} objects and Grok entries are {matcher, hooks:[{type, command}]} groups, as written by buildConfig in each bridge.
const HOSTS: Host[] = [
  {
    name: 'copilot',
    config: () => path.join(copilotCliHooksDir(), HOOKS_CONFIG_FILE),
    install: () => void installCopilotCli(),
    uninstall: () => uninstallCopilotCli(),
    addHook: (data) => {
      const key = Object.keys(data.hooks)[0] as string
      data.hooks[key]!.push({ type: 'command', bash: 'echo user-added', powershell: 'echo user-added' })
    },
  },
  {
    name: 'grok',
    config: () => grokConfigPath(),
    install: () => void installGrok(),
    uninstall: () => uninstallGrok(),
    addHook: (data) => {
      const key = Object.keys(data.hooks)[0] as string
      data.hooks[key]!.push({ hooks: [{ type: 'command', command: 'echo user-added' }] })
    },
  },
]

for (const host of HOSTS) {
  describe(`${host.name} uninstall keeps a copy of a hooks file that holds a hook we did not write`, () => {
    it('leaves nothing behind and prints no extra line for an untouched file', () => {
      host.install()
      expect(fs.existsSync(host.config())).toBe(true)
      expect(host.uninstall()).toBe(true)
      expect(fs.existsSync(host.config())).toBe(false)
      expect(leftBackups(host.config())).toEqual([])
      expect(stderr.filter((l) => l.includes('does not write'))).toEqual([])
    })

    it('stays silent for a reformatted file with the same entries', () => {
      host.install()
      const config = host.config()
      fs.writeFileSync(config, JSON.stringify(JSON.parse(fs.readFileSync(config, 'utf8'))))
      expect(host.uninstall()).toBe(true)
      expect(leftBackups(config)).toEqual([])
      expect(stderr.filter((l) => l.includes('does not write'))).toEqual([])
    })

    it('keeps one copy holding the added hook and names it once', () => {
      host.install()
      const config = host.config()
      const data = JSON.parse(fs.readFileSync(config, 'utf8')) as { hooks: Record<string, unknown[]> }
      host.addHook(data)
      fs.writeFileSync(config, JSON.stringify(data, null, 2) + '\n')
      expect(host.uninstall()).toBe(true)
      expect(fs.existsSync(config)).toBe(false)
      const backups = leftBackups(config)
      expect(backups).toHaveLength(1)
      expect(fs.readFileSync(backups[0] as string, 'utf8')).toContain('user-added')
      const notices = stderr.filter((l) => l.includes('does not write'))
      expect(notices).toHaveLength(1)
      expect(notices[0]).toContain(displaySafeText(config))
      expect(notices[0]).toContain(displaySafeText(backups[0] as string))
    })

    it('removes no backup and names no new copy when the copy cannot be made', () => {
      host.install()
      const config = host.config()
      const data = JSON.parse(fs.readFileSync(config, 'utf8')) as { hooks: Record<string, unknown[]> }
      host.addHook(data)
      fs.writeFileSync(config, JSON.stringify(data, null, 2) + '\n')
      backupFile(config)
      const older = leftBackups(config)
      expect(older).toHaveLength(1)
      host.addHook(data)
      fs.writeFileSync(config, JSON.stringify(data, null, 2) + '\n')
      copyFault.failFor = config
      expect(host.uninstall()).toBe(true)
      expect(leftBackups(config)).toEqual(older)
      const lines = stderr.filter((l) => l.includes('does not write'))
      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain('could not keep a copy')
      expect(lines[0]).not.toContain('is kept at')
    })
  })
}

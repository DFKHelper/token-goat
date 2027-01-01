import * as fs from 'node:fs'
import * as path from 'node:path'

import type * as NodeOs from 'node:os'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:os', async (importOriginal) => {
  const original = await importOriginal<typeof NodeOs>()
  return { ...original, homedir: vi.fn((...args: Parameters<typeof original.homedir>) => original.homedir(...args)) }
})

import * as os from 'node:os'

import { copilotCliHooksDir, installCopilotCli, releaseCopilotHooksFile, uninstallCopilotCli } from '../src/bridges/copilot_cli_install.js'
import { HOOKS_CONFIG_FILE } from '../src/bridges/copilot_hooks_owners.js'
import { installVscode, uninstallVscode } from '../src/bridges/vscode_install.js'
import { backupFile } from '../src/backup_files.js'
import { pinInstalledEntry } from './helpers/installed_entry.js'
import { useStubbedHookSelftest } from './helpers/hook_selftest_stub.js'

useStubbedHookSelftest()

let TMP: string
let restoreEntry: () => void
let savedEnv: Record<string, string | undefined>
let stderr: string[]
let origCwd: string
const ENV_KEYS = ['COPILOT_HOME', 'XDG_CONFIG_HOME']

beforeEach(() => {
  TMP = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hooks-shared-')))
  ;(os.homedir as unknown as ReturnType<typeof vi.fn>).mockReturnValue(TMP)
  savedEnv = {}
  for (const k of ENV_KEYS) {
    savedEnv[k] = process.env[k]
    delete process.env[k]
  }
  restoreEntry = pinInstalledEntry(TMP)
  // The installs also write guidance into the working project, so that is a scratch folder too.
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
  fs.rmSync(TMP, { recursive: true, force: true })
})

const config = (): string => path.join(copilotCliHooksDir(), HOOKS_CONFIG_FILE)

function leftBackups(): string[] {
  const dir = path.dirname(config())
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir).filter((f) => f.startsWith(`${HOOKS_CONFIG_FILE}.bak.`)).sort().map((f) => path.join(dir, f))
}

// FORMAT-DERIVED: a Copilot hooks entry is a {bash, powershell} object, as buildConfig in src/bridges/copilot_cli_install.ts writes it.
function addUserHook(name = 'user-added'): void {
  const data = JSON.parse(fs.readFileSync(config(), 'utf8')) as { hooks: Record<string, unknown[]> }
  const key = Object.keys(data.hooks)[0] as string
  data.hooks[key]!.push({ type: 'command', bash: `echo ${name}`, powershell: `echo ${name}` })
  fs.writeFileSync(config(), JSON.stringify(data, null, 2) + '\n')
}

const notices = (): string[] => stderr.filter((l) => l.includes('does not write'))

describe('a hooks file shared by two hosts keeps a hook the user added', () => {
  it('keeps every older backup beside the new copy when a migration step releases an edited file', () => {
    installCopilotCli()
    backupFile(config())
    const before = leftBackups()
    expect(before).toHaveLength(1)
    addUserHook()
    releaseCopilotHooksFile(copilotCliHooksDir(), 'copilot', true)
    const after = leftBackups()
    expect(after).toHaveLength(2)
    expect(after).toContain(before[0])
    expect(after.some((b) => fs.readFileSync(b, 'utf8').includes('user-added'))).toBe(true)
    expect(notices()).toHaveLength(1)
  })

  it('keeps the copy through the first owner leaving and the last owner leaving', () => {
    installCopilotCli()
    installVscode()
    addUserHook()
    expect(uninstallCopilotCli()).toBe(true)
    expect(fs.existsSync(config())).toBe(true)
    const afterFirst = leftBackups()
    expect(afterFirst).toHaveLength(1)
    expect(fs.readFileSync(afterFirst[0] as string, 'utf8')).toContain('user-added')
    const first = notices()
    expect(first).toHaveLength(1)
    expect(first[0]).toContain('rewrote')
    expect(first[0]).toContain(afterFirst[0] as string)
    expect(uninstallVscode()).toBe(true)
    expect(fs.existsSync(config())).toBe(false)
    const afterLast = leftBackups()
    expect(afterLast).toHaveLength(1)
    expect(fs.readFileSync(afterLast[0] as string, 'utf8')).toContain('user-added')
  })

  it('keeps the copy holding the first added hook when the second uninstall holds a different one', () => {
    installCopilotCli()
    installVscode()
    addUserHook('hook-x')
    expect(uninstallCopilotCli()).toBe(true)
    addUserHook('hook-y')
    expect(uninstallVscode()).toBe(true)
    expect(fs.existsSync(config())).toBe(false)
    const left = leftBackups()
    expect(left).toHaveLength(2)
    expect(left.filter((b) => fs.readFileSync(b, 'utf8').includes('hook-x'))).toHaveLength(1)
    expect(left.filter((b) => fs.readFileSync(b, 'utf8').includes('hook-y'))).toHaveLength(1)
    expect(notices()).toHaveLength(2)
  })

  it('keeps each older copy that holds its own added hook when the last file is untouched', () => {
    installCopilotCli()
    installVscode()
    addUserHook('hook-x')
    expect(uninstallCopilotCli()).toBe(true)
    const plain = fs.readFileSync(config(), 'utf8')
    addUserHook('hook-y')
    backupFile(config())
    fs.writeFileSync(config(), plain)
    expect(uninstallVscode()).toBe(true)
    const left = leftBackups()
    expect(left).toHaveLength(2)
    expect(left.filter((b) => fs.readFileSync(b, 'utf8').includes('hook-x'))).toHaveLength(1)
    expect(left.filter((b) => fs.readFileSync(b, 'utf8').includes('hook-y'))).toHaveLength(1)
  })

  it('keeps only the newest copy when both copies hold the same added hook', () => {
    installCopilotCli()
    installVscode()
    addUserHook('hook-x')
    expect(uninstallCopilotCli()).toBe(true)
    addUserHook('hook-x')
    expect(uninstallVscode()).toBe(true)
    const left = leftBackups()
    expect(left).toHaveLength(1)
    expect(fs.readFileSync(left[0] as string, 'utf8')).toContain('hook-x')
    expect(notices()).toHaveLength(2)
  })

  it('stays silent and leaves no backup for an untouched file', () => {
    installCopilotCli()
    installVscode()
    expect(uninstallCopilotCli()).toBe(true)
    expect(uninstallVscode()).toBe(true)
    expect(fs.existsSync(config())).toBe(false)
    expect(leftBackups()).toEqual([])
    expect(notices()).toEqual([])
  })
})

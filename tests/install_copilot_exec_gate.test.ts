import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  copilotCliConfigPath,
  copilotCliScriptPath,
  copilotCliUserHooksDir,
  installCopilotHooksFile,
  releaseCopilotHooksFile,
  wiredCopilotHookWords,
} from '../src/bridges/copilot_cli_install.js'
import type * as NativeHook from '../src/native_hook.js'
import { setHookSelftestRunnerForTesting } from '../src/hook_selftest.js'
import { directHookGate, plainWindowsPath } from '../src/process_util.js'

// Entries from the real installer, under a COPILOT_HOME with a space in it, run as a host runs them.

type HookEntry = {
  type?: string
  exec?: string
  args?: string[]
  bash?: string
  powershell?: string
  command?: string
  timeoutSec?: number
  allowedEnvVars?: string[]
}

let TMP: string
let origCopilotHome: string | undefined

// HAND-DERIVED: a stand-in shim that echoes stdin, exits 2 on block, 1 on fail and 3 on crash: it tests the gate only.
const FAKE_SHIM = `let input = ''
process.stdin.on('data', (chunk) => { input += chunk })
process.stdin.on('end', () => {
  if (input.includes('block')) process.exit(2)
  if (input.includes('fail')) process.exit(1)
  if (input.includes('crash')) process.exit(3)
  process.stdout.write('deny:' + input)
})
`
const PAYLOAD = '{"event":"preToolUse","tool":"view"}'
// FORMAT-DERIVED: the gate names cmd.exe under SystemRoot\System32 on Windows, and /bin/sh elsewhere.
const GATE_EXEC = process.platform === 'win32'
  ? path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'cmd.exe')
  : '/bin/sh'

function preToolUseEntry(): HookEntry {
  const config = JSON.parse(fs.readFileSync(copilotCliConfigPath(), 'utf8')) as { hooks: Record<string, HookEntry[]> }
  const entry = config.hooks['preToolUse']?.[0]
  if (entry === undefined) throw new Error('no preToolUse entry in the written config')
  return entry
}

function runAsHost(entry: HookEntry, input: string) {
  if (entry.exec === undefined || entry.args === undefined) throw new Error('entry has no direct exec form')
  return spawnSync(entry.exec, entry.args, { input, encoding: 'utf8', timeout: 60_000 })
}

beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-copilot-gate-'))
  origCopilotHome = process.env['COPILOT_HOME']
  process.env['COPILOT_HOME'] = path.join(TMP, 'copilot home')
  // Install self-tests run real host shells; these rows assert the written shape, so they stub the runner.
  setHookSelftestRunnerForTesting(() => ({ status: 0, stdout: '{}', stderr: '' }))
})

afterEach(() => {
  setHookSelftestRunnerForTesting(undefined)
  if (origCopilotHome === undefined) delete process.env['COPILOT_HOME']
  else process.env['COPILOT_HOME'] = origCopilotHome
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('Copilot CLI hook entries by owner set', () => {
  it('writes a Copilot-only entry as a gate that runs cmd.exe or sh, never the program itself', () => {
    installCopilotHooksFile(copilotCliUserHooksDir(), 'copilot')
    const entry = preToolUseEntry()
    expect(entry.bash).toBeUndefined()
    expect(entry.exec).toBe(GATE_EXEC)
  })

  it('writes the guarded shell pair when VS Code reads the file, because VS Code ignores exec', () => {
    installCopilotHooksFile(copilotCliUserHooksDir(), 'vscode')
    const entry = preToolUseEntry()
    expect(entry.exec).toBeUndefined()
    expect(typeof entry.bash).toBe('string')
    expect(typeof entry.powershell).toBe('string')
  })

  it('writes the shell pair when both Copilot CLI and VS Code own the file', () => {
    installCopilotHooksFile(copilotCliUserHooksDir(), 'copilot')
    installCopilotHooksFile(copilotCliUserHooksDir(), 'vscode')
    const entry = preToolUseEntry()
    expect(entry.exec).toBeUndefined()
    expect(typeof entry.bash).toBe('string')
  })

  it('rewrites the entries when the VS Code owner is added and when it is removed', () => {
    const dir = copilotCliUserHooksDir()
    installCopilotHooksFile(dir, 'copilot')
    expect(preToolUseEntry().exec).toBe(GATE_EXEC)
    installCopilotHooksFile(dir, 'vscode')
    expect(preToolUseEntry().exec).toBeUndefined()
    releaseCopilotHooksFile(dir, 'vscode')
    expect(preToolUseEntry().exec).toBe(GATE_EXEC)
  })

  it('writes the shell pair for a Copilot-only file whose path holds a cmd metacharacter', () => {
    process.env['COPILOT_HOME'] = path.join(TMP, 'copilot & home')
    installCopilotHooksFile(copilotCliUserHooksDir(), 'copilot')
    const entry = preToolUseEntry()
    expect(entry.exec).toBeUndefined()
    expect(typeof entry.bash).toBe('string')
  })

  it('reports a bare exec entry as outdated, and install rewrites it to the gate', () => {
    const dir = copilotCliUserHooksDir()
    installCopilotHooksFile(dir, 'copilot')
    const config = JSON.parse(fs.readFileSync(copilotCliConfigPath(), 'utf8')) as { hooks: Record<string, HookEntry[]> }
    for (const [event, entries] of Object.entries(config.hooks)) {
      const old = entries[0] ?? {}
      config.hooks[event] = [{
        type: 'command',
        exec: plainWindowsPath(process.execPath),
        args: [plainWindowsPath(copilotCliScriptPath()), event, plainWindowsPath(process.argv[1] ?? '')],
        timeoutSec: old.timeoutSec,
        allowedEnvVars: old.allowedEnvVars,
      }]
    }
    fs.writeFileSync(copilotCliConfigPath(), JSON.stringify(config, null, 2) + '\n')
    expect(wiredCopilotHookWords().some((e) => e.current)).toBe(false)
    installCopilotHooksFile(dir, 'copilot')
    expect(preToolUseEntry().exec).toBe(GATE_EXEC)
  })

  it('counts an installed direct gate as guarded on every platform', () => {
    installCopilotHooksFile(copilotCliUserHooksDir(), 'copilot')
    const entries = wiredCopilotHookWords()
    expect(entries.length).toBeGreaterThan(0)
    expect(entries.every((e) => e.guarded === true)).toBe(true)
  })

  it('does not count a bare exec entry as guarded', () => {
    installCopilotHooksFile(copilotCliUserHooksDir(), 'copilot')
    const config = JSON.parse(fs.readFileSync(copilotCliConfigPath(), 'utf8')) as { hooks: Record<string, HookEntry[]> }
    for (const event of Object.keys(config.hooks)) {
      config.hooks[event] = [{ type: 'command', exec: plainWindowsPath(process.execPath), args: [plainWindowsPath(copilotCliScriptPath()), event] }]
    }
    fs.writeFileSync(copilotCliConfigPath(), JSON.stringify(config, null, 2) + '\n')
    expect(wiredCopilotHookWords().some((e) => e.guarded === true)).toBe(false)
  })

  it('does not count a direct gate whose text was altered as guarded', () => {
    installCopilotHooksFile(copilotCliUserHooksDir(), 'copilot')
    const config = JSON.parse(fs.readFileSync(copilotCliConfigPath(), 'utf8')) as { hooks: Record<string, HookEntry[]> }
    for (const entries of Object.values(config.hooks)) {
      const entry = entries[0]
      // The guard text is the -c script on POSIX, where a trailing word is only one more hook argument, and the final `exit 0` on Windows.
      if (entry?.args !== undefined) entry.args = process.platform === 'win32' ? [...entry.args.slice(0, -1), '1'] : entry.args.map((word, i) => (i === 1 ? word + ' ' : word))
    }
    fs.writeFileSync(copilotCliConfigPath(), JSON.stringify(config, null, 2) + '\n')
    expect(wiredCopilotHookWords().some((e) => e.guarded === true)).toBe(false)
  })

  it('reads the gate back as the program and argv it runs, so the doctor can find the program', () => {
    installCopilotHooksFile(copilotCliUserHooksDir(), 'copilot')
    const [entry] = wiredCopilotHookWords()
    expect(entry?.words[0]).toBe(plainWindowsPath(process.execPath))
    expect(path.basename(entry?.words[1] ?? '')).toBe(path.basename(copilotCliScriptPath()))
  })
})

describe('the installed entry for each owner set', () => {
  // One hooks file serves every owner, so the owner set alone decides which form lands in it.
  it.each<[string, Array<'copilot' | 'vscode'>]>([
    ['copilot only', ['copilot']],
    ['vscode only', ['vscode']],
    ['copilot and vscode', ['copilot', 'vscode']],
  ])('%s: a direct gate is written only when VS Code does not read the file', (_label, owners) => {
    for (const owner of owners) installCopilotHooksFile(copilotCliUserHooksDir(), owner)
    const entry = preToolUseEntry()
    if (owners.includes('vscode')) {
      expect(entry.exec).toBeUndefined()
      expect(entry.bash ?? entry.powershell).toBeTypeOf('string')
    } else {
      expect(entry.exec).toBe(GATE_EXEC)
    }
  })
})

describe('the Copilot-only gate, run as the host runs it', () => {
  beforeEach(() => {
    installCopilotHooksFile(copilotCliUserHooksDir(), 'copilot')
    fs.writeFileSync(copilotCliScriptPath(), FAKE_SHIM)
  })

  it('passes the payload to the shim and the shim answer back when the shim is present', () => {
    const result = runAsHost(preToolUseEntry(), PAYLOAD)
    expect(result.status).toBe(0)
    expect(result.stdout).toBe('deny:' + PAYLOAD)
  })

  it('exits 0 with no output when the shim is deleted', () => {
    fs.rmSync(copilotCliScriptPath())
    const result = runAsHost(preToolUseEntry(), PAYLOAD)
    expect(result.status).toBe(0)
    expect(result.stdout).toBe('')
  })

  it('passes the shim block through as exit 2', () => {
    const result = runAsHost(preToolUseEntry(), PAYLOAD + 'block')
    expect(result.status).toBe(2)
  })

  it('exits 0 with no output when the shim fails with another exit code', () => {
    const result = runAsHost(preToolUseEntry(), PAYLOAD + 'fail')
    expect(result.status).toBe(0)
    expect(result.stdout).toBe('')
  })

  it('exits 0 with no output when the shim exits 3, above the block code', () => {
    const result = runAsHost(preToolUseEntry(), PAYLOAD + 'crash')
    expect(result.status).toBe(0)
    expect(result.stdout).toBe('')
  })
})

describe('the direct gate with a missing program, run as the host runs it', () => {
  it('exits 0 with no output when the program is missing from a path with a space', () => {
    const gate = directHookGate(path.join(TMP, 'no such dir', 'node.exe'), [path.join(TMP, 'shim.js'), 'preToolUse'], 'program')
    if (gate === undefined) throw new Error('the gate refused a plain program path')
    const result = spawnSync(gate.exec, gate.args, { input: PAYLOAD, encoding: 'utf8', timeout: 60_000 })
    expect(result.status).toBe(0)
    expect(result.stdout).toBe('')
  })
})

describe('the installed Copilot-only entry with a missing program, run as the host runs it', () => {
  it('exits 0 with no output when the program the installed entry names is missing', async () => {
    const missing = path.join(TMP, 'no such dir', 'tg-hook.exe')
    vi.resetModules()
    vi.doMock('../src/native_hook.js', async (importOriginal) => ({
      ...(await importOriginal<typeof NativeHook>()),
      nativeHookBinary: () => missing,
    }))
    try {
      const selftest = await import('../src/hook_selftest.js')
      selftest.setHookSelftestRunnerForTesting(() => ({ status: 0, stdout: '{}', stderr: '' }))
      const install = await import('../src/bridges/copilot_cli_install.js')
      install.installCopilotHooksFile(install.copilotCliUserHooksDir(), 'copilot')
      const entry = preToolUseEntry()
      expect(entry.exec).toBe(GATE_EXEC)
      expect(entry.args).toContain(missing)
      const result = runAsHost(entry, PAYLOAD)
      expect(result.status).toBe(0)
      expect(result.stdout).toBe('')
    } finally {
      vi.doUnmock('../src/native_hook.js')
      vi.resetModules()
    }
  })

  it('control: the bare program path the gate replaces fails the host call', () => {
    const result = spawnSync(path.join(TMP, 'no such dir', 'tg-hook.exe'), [], { input: PAYLOAD, encoding: 'utf8', timeout: 60_000 })
    expect(result.error !== undefined || result.status !== 0).toBe(true)
  })
})

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { copilotCliConfigPath, wiredCopilotHookWords } from '../src/bridges/copilot_cli_install.js'
import { checkNativeHookWiring, type NativeAvailability, type NativeWiring } from '../src/cli_doctor_native.js'
import { buildGuardedCommand, parseGuardedCommand } from '../src/hook_guard.js'
import { nativeHookCommandLine, parseNativeInvocation, splitHookCommand } from '../src/native_hook.js'

// Shell pairs built by nativeHookCommandLine, the function the Copilot installer calls, written to a config the doctor then reads back.
let tempDir: string
let origCopilotHome: string | undefined
let bin: string
let scriptPath: string
let entryPath: string

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-doctor-shell-pair-'))
  // A home holding every character that sends a Copilot entry to the shell pair (GATE_UNSAFE_WORD), plus quotes and a non-ASCII letter: the pair's own quoting is what this row exercises.
  const home = path.join(tempDir, "tg %x% & (a) ,;=!^@ $y 'q' é")
  fs.mkdirSync(home, { recursive: true })
  origCopilotHome = process.env['COPILOT_HOME']
  process.env['COPILOT_HOME'] = path.join(home, 'copilot home')
  bin = path.join(home, process.platform === 'win32' ? 'tg-hook.exe' : 'tg-hook')
  fs.writeFileSync(bin, '')
  scriptPath = path.join(home, 'token-goat-shim.cjs')
  entryPath = path.join(home, 'token-goat.mjs')
})

afterEach(() => {
  if (origCopilotHome === undefined) delete process.env['COPILOT_HOME']
  else process.env['COPILOT_HOME'] = origCopilotHome
  fs.rmSync(tempDir, { recursive: true, force: true })
})

function writeEntries(entries: Record<string, unknown>[]): void {
  const file = copilotCliConfigPath()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ hooks: { preToolUse: entries } }))
}

function nativeLines(): { bash: string; powershell: string } {
  const bash = nativeHookCommandLine('sh', bin, 'copilot_cli', scriptPath, 'preToolUse', entryPath)
  const powershell = nativeHookCommandLine('powershell', bin, 'copilot_cli', scriptPath, 'preToolUse', entryPath)
  if (bash === undefined || powershell === undefined) throw new Error('nativeHookCommandLine refused a plain path')
  return { bash, powershell }
}

function copilotWiring(): NativeWiring {
  return {
    label: 'Copilot CLI (user)',
    install: 'token-goat install --copilot',
    harnesses: ['copilot_cli', 'vscode'],
    entries: wiredCopilotHookWords(),
    wiringFile: copilotCliConfigPath(),
  }
}

function nativeAvailable(): NativeAvailability {
  return { enabled: true, target: `${process.platform}-${process.arch}`, packaged: bin, expected: bin, copyStale: false }
}

describe('the doctor reads a Copilot CLI shell pair that carries the native client as native', () => {
  it('splits the PowerShell line of a native shell pair into the native invocation', () => {
    const { powershell } = nativeLines()
    expect(parseNativeInvocation(splitHookCommand(powershell, 'powershell'))?.bin).toBe(bin)
  })

  it('splits the sh line of a native shell pair into the native invocation', () => {
    const { bash } = nativeLines()
    expect(parseNativeInvocation(splitHookCommand(bash, 'sh'))?.bin).toBe(bin)
  })

  it('reports native, not the Node form, for a shell pair that names the native client', () => {
    writeEntries([{ type: 'command', ...nativeLines(), timeoutSec: 60 }])

    const row = checkNativeHookWiring(copilotWiring(), nativeAvailable(), new Map(), () => ({ ok: true }))
    expect(row?.message).not.toContain('Node form')
    expect(row?.message.startsWith('native, ')).toBe(true)
  })

  it('parses a guarded shell pair whose hook-broken marker sits in a home that needs quoting', () => {
    // The marker is the path the guard writes and tests with -LiteralPath; a home with quotes puts doubled single quotes in it.
    const marker = path.join(path.dirname(bin), 'tg-home', 'hook-broken')
    const native = [bin, '--harness', 'copilot_cli', '--', process.execPath, scriptPath, 'preToolUse', entryPath]
    for (const shell of ['powershell', 'sh'] as const) {
      const line = buildGuardedCommand({ shell, native, safe: '{}', marker })
      expect(parseGuardedCommand(line)?.kind, shell).toBe('v1')
      expect(parseNativeInvocation(splitHookCommand(line, shell))?.bin, shell).toBe(bin)
    }
  })

  it('reads a bare exec entry from an older install as the native client too', () => {
    writeEntries([{ type: 'command', exec: bin, args: ['--harness', 'copilot_cli', '--', process.execPath, scriptPath, 'preToolUse', entryPath], timeoutSec: 60 }])

    const row = checkNativeHookWiring(copilotWiring(), nativeAvailable(), new Map(), () => ({ ok: true }))
    expect(row?.message.startsWith('native, ')).toBe(true)
    expect(row?.message).toContain('not the guarded form')
  })
})

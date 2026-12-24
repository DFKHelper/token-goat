import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { checkCopilotCli } from '../src/cli_doctor.js'
import { directHookGate } from '../src/process_util.js'

// Gates built by directHookGate, the function the installer calls, written to a config the doctor then reads back.
let tempDir: string
let configPath: string

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-doctor-gate-'))
  configPath = path.join(tempDir, 'token-goat.json')
})

afterEach(() => {
  fs.rmSync(tempDir, { recursive: true, force: true })
})

function writeGate(program: string, argv: string[], checks: 'program' | 'program-and-shim'): void {
  const gate = directHookGate(program, argv, checks)
  if (gate === undefined) throw new Error('the gate refused a plain path')
  const entry = { type: 'command', exec: gate.exec, args: gate.args, timeoutSec: 60 }
  fs.writeFileSync(configPath, JSON.stringify({ hooks: { preToolUse: [entry] } }))
}

describe('the doctor reads the program and script a Copilot CLI gate runs', () => {
  it('reports a gate whose program no longer exists, since the gate then runs no hook', () => {
    const scriptPath = path.join(tempDir, 'token-goat-shim.cjs')
    fs.writeFileSync(scriptPath, "process.stdout.write('{}')")
    const missing = path.join(tempDir, 'no such dir', 'node.exe')
    writeGate(missing, [scriptPath, 'preToolUse'], 'program-and-shim')

    const result = checkCopilotCli(configPath, scriptPath)
    expect(result?.status).toBe('fail')
    expect(result?.message).toContain(`no longer exists (${missing})`)
  })

  it('reports a gate whose shim is missing even when the doctor shim is present', () => {
    const scriptPath = path.join(tempDir, 'token-goat-shim.cjs')
    fs.writeFileSync(scriptPath, "process.stdout.write('{}')")
    const goneShim = path.join(tempDir, 'gone', 'token-goat-shim.cjs')
    writeGate(process.execPath, [goneShim, 'preToolUse'], 'program-and-shim')

    const result = checkCopilotCli(configPath, scriptPath)
    expect(result?.status).toBe('fail')
    expect(result?.message).toContain(goneShim)
  })

  it('reports a native hook client missing inside a Copilot gate', () => {
    const scriptPath = path.join(tempDir, 'token-goat-shim.cjs')
    fs.writeFileSync(scriptPath, "process.stdout.write('{}')")
    const nativeBin = path.join(tempDir, 'tg-hook.exe')
    writeGate(nativeBin, ['--harness', 'copilot_cli', '--', process.execPath, scriptPath, 'preToolUse'], 'program')

    const result = checkCopilotCli(configPath, scriptPath)
    expect(result?.status).toBe('fail')
    expect(result?.message).toContain(`native hook client binary that no longer exists (${nativeBin})`)
  })

  it('control: a gate whose program and script exist is not reported missing', () => {
    const scriptPath = path.join(tempDir, 'token-goat-shim.cjs')
    fs.writeFileSync(scriptPath, "process.stdout.write('{}')")
    writeGate(process.execPath, [scriptPath, 'preToolUse'], 'program-and-shim')

    const result = checkCopilotCli(configPath, scriptPath)
    expect(result?.message ?? '').not.toContain('no longer exists')
  })
})

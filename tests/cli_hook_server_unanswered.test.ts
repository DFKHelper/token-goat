import * as fs from 'node:fs'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { CliError } from '../src/command_error.js'
import { cmdHookServerStatus, cmdHookServerStop } from '../src/cli_hook_server.js'
import { dataDir } from '../src/constants.js'
import { SERVER_SLOTS, serverKeyPath } from '../src/hook_ipc.js'

// Provenance: HAND-DERIVED. A key file that exists but cannot be read as a key is the one state in which every slot is unsettled without a socket being asked (src/hook_client.ts::serverStatusSweep says so); the real default path runs, nothing is injected.
let stdout: string[]
let stderr: string[]
let savedExitCode: typeof process.exitCode

beforeEach(() => {
  stdout = []
  stderr = []
  savedExitCode = process.exitCode
  process.exitCode = undefined
  vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    stdout.push(String(chunk))
    return true
  }) as typeof process.stdout.write)
  vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    stderr.push(String(chunk))
    return true
  }) as typeof process.stderr.write)
})

afterEach(() => {
  process.exitCode = savedExitCode
  vi.restoreAllMocks()
  fs.rmSync(serverKeyPath(dataDir()), { force: true })
})

describe('hook-server status and stop when no slot could be asked', () => {
  it('status says no hook server is running when no key file exists, and exits 0', async () => {
    expect(fs.existsSync(serverKeyPath(dataDir()))).toBe(false)

    await cmdHookServerStatus({})

    expect(stdout.join('')).toContain('No hook server is running.')
    expect(process.exitCode ?? 0).toBe(0)
  })

  it('status says every slot did not answer, and exits 1, when the key file cannot be read', async () => {
    fs.mkdirSync(dataDir(), { recursive: true })
    fs.writeFileSync(serverKeyPath(dataDir()), Buffer.alloc(5), { mode: 0o600 })

    const failure = await cmdHookServerStatus({}).catch((e: unknown) => e)

    expect(failure).toBeInstanceOf(CliError)
    expect((failure as CliError).message).toContain(`${SERVER_SLOTS} of ${SERVER_SLOTS} hook server slots did not answer`)
    expect((failure as CliError).message).toContain('token-goat hook-server status')
    expect(stdout.join('')).not.toContain('No hook server is running.')
  })

  it('stop says the slots did not answer, not that nothing runs, and exits 1', async () => {
    fs.mkdirSync(dataDir(), { recursive: true })
    fs.writeFileSync(serverKeyPath(dataDir()), Buffer.alloc(5), { mode: 0o600 })

    const failure = await cmdHookServerStop().catch((e: unknown) => e)

    expect(failure).toBeInstanceOf(CliError)
    expect((failure as CliError).message).toContain(`${SERVER_SLOTS} of ${SERVER_SLOTS} hook server slots did not answer`)
    expect(stdout.join('')).not.toContain('No hook server is running.')
  })

  it('status --json carries the same fact, and keeps the plain list when every slot answered', async () => {
    await cmdHookServerStatus({ json: true })
    expect(JSON.parse(stdout.join(''))).toEqual([])
    expect(process.exitCode ?? 0).toBe(0)

    stdout = []
    fs.mkdirSync(dataDir(), { recursive: true })
    fs.writeFileSync(serverKeyPath(dataDir()), Buffer.alloc(5), { mode: 0o600 })
    const failure = await cmdHookServerStatus({ json: true }).catch((e: unknown) => e)

    expect(failure).toBeInstanceOf(CliError)
    expect(JSON.parse(stdout.join(''))).toEqual({ statuses: [], conclusive: false, unansweredSlots: SERVER_SLOTS })
  })
})

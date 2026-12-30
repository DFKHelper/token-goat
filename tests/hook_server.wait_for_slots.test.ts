import * as crypto from 'node:crypto'
import * as fs from 'node:fs'

import { describe, expect, it } from 'vitest'

import { serverKeyPath } from '../src/hook_ipc.js'

import { cli, registerHookServerCleanup, sandbox, startServer, statuses, waitForSlots } from './helpers/hook_server_sandbox.js'

registerHookServerCleanup()

// HAND-DERIVED: ensureServerKey (src/hook_ipc.ts) creates the key file exclusively before it writes the 32 bytes, so a key file of another size is what a status call finds while a server is still starting; sweepServers (src/hook_client.ts) then counts every slot unanswered and `hook-server status --json` exits 1 with `conclusive: false`.
describe('waitForSlots while a server is still starting', () => {
  it('asks again after a status that was not conclusive, and strict statuses still refuses it', async () => {
    const sb = sandbox()
    const keyFile = serverKeyPath(sb.dataDir)
    fs.mkdirSync(sb.dataDir, { recursive: true })
    fs.writeFileSync(keyFile, '', { mode: 0o600 })

    const early = cli(sb, ['hook-server', 'status', '--json'])
    expect(early.status, 'the premise: a key file that is not complete yet gives exit 1').toBe(1)
    expect((JSON.parse(early.stdout) as { conclusive?: boolean }).conclusive).toBe(false)
    expect(() => statuses(sb), 'every other caller keeps the strict check').toThrow()

    const waiting = waitForSlots(sb, [0])
    // The key lands and the server starts only after the first ask has already been answered "not yet".
    fs.rmSync(keyFile)
    fs.writeFileSync(keyFile, crypto.randomBytes(32), { mode: 0o600 })
    startServer(sb, 0)
    const list = await waiting
    expect(list.map((s) => s.slot)).toEqual([0])
  })
})

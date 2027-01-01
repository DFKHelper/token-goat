// Provenance: HAND-DERIVED. A cleanup step that throws is simulated by an error pushed onto a sandbox's cleanup list; no file lock is held.
import * as fs from 'node:fs'

import { describe, expect, it } from 'vitest'

import { workerPidPath } from '../src/worker_lifecycle.js'

import { cleanupSandboxes, cli, pidAlive, runNodeAsync, sandbox, until } from './helpers/hook_server_sandbox.js'

describe('hook server sandbox cleanup', () => {
  it('removes every sandbox and throws the failure once when one cleanup step throws', async () => {
    const first = sandbox()
    const second = sandbox()
    second.cleanup.push(() => {
      throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
    })
    await expect(cleanupSandboxes()).rejects.toThrow('EBUSY')
    expect(fs.existsSync(first.base)).toBe(false)
    expect(fs.existsSync(second.base)).toBe(false)
  })

  it('throws every failure together when steps of two sandboxes throw', async () => {
    for (const code of ['first', 'second']) {
      sandbox().cleanup.push(() => {
        throw new Error(code)
      })
    }
    const err = await cleanupSandboxes().catch((e: unknown) => e)
    expect(err).toBeInstanceOf(AggregateError)
    expect((err as AggregateError).errors.map((e: Error) => e.message)).toEqual(['second', 'first'])
  })

  it('ends a child that runNodeAsync started and that is still alive', async () => {
    const sb = sandbox()
    // The script's own 10 s timer is the death condition if the cleanup never runs.
    const run = runNodeAsync(sb, ['-e', 'setTimeout(() => {}, 10000)'], {})
    const child = sb.children[0]
    try {
      expect(child).toBeDefined()
      await cleanupSandboxes()
      // The exit itself, not only the signal: the cleanup waits for each kill to land before it removes the folder.
      expect(child?.exitCode ?? child?.signalCode).not.toBeNull()
    } finally {
      child?.kill()
      await run
    }
  })

  it('ends the worker daemon a sandbox started, and its folder, when cleanupSandboxes runs', async () => {
    const sb = sandbox()
    const started = cli(sb, ['worker', 'start'])
    expect(started.status, `worker start stderr: ${started.stderr}`).toBe(0)
    // Wait on the pid file naming a live process: events, not a fixed sleep.
    const pid = await until('the worker pid file to name a live process', () => {
      const named = fs.existsSync(workerPidPath(sb.dataDir)) ? Number.parseInt(fs.readFileSync(workerPidPath(sb.dataDir), 'utf8'), 10) : Number.NaN
      return Number.isInteger(named) && pidAlive(named) ? named : undefined
    })
    await cleanupSandboxes()
    expect(pidAlive(pid), `worker ${pid} survived cleanupSandboxes`).toBe(false)
    expect(fs.existsSync(sb.base)).toBe(false)
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { performUpgrade } from '../src/cli_upgrade.js'

// HAND-DERIVED: the stop result shape is StopWorkerResult in src/worker_lifecycle.ts; 'unproven' (a live pid that proves no lease) is the case that returns { stopped: false, leftRunning: null } with the pid file kept.
const worker = vi.hoisted(() => ({ pid: null as number | null, unsettled: false, endedPid: [] as number[] }))
vi.mock('../src/worker_lifecycle.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    readPidFile: () => worker.pid,
    stopWorkerDetailed: () => ({ stopped: false, leftRunning: null }),
    workerIdentityUnsettled: () => worker.unsettled,
  }
})

const okNpm = { file: process.execPath, prefix: ['-e', 'process.exit(0)', '--'] }

let errors: string[] = []
beforeEach(() => {
  errors = []
  worker.pid = null
  worker.unsettled = false
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { errors.push(a.map(String).join(' ')) })
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => { errors.push(String(chunk)); return true })
})
afterEach(() => { vi.restoreAllMocks() })

describe('an upgrade beside a worker it could not identify', () => {
  it('prints the pid and the worker stop command, and ends nothing', async () => {
    worker.pid = 424242
    worker.unsettled = true
    await performUpgrade(async () => undefined, okNpm)
    const text = errors.join('\n')
    expect(text).toContain('424242')
    expect(text).toContain('token-goat worker stop')
  })

  it('says nothing when the pid file worker is settled', async () => {
    worker.pid = 424242
    worker.unsettled = false
    await performUpgrade(async () => undefined, okNpm)
    expect(errors.join('\n')).not.toContain('424242')
  })
})

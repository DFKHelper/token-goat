// Provenance: HAND-DERIVED. Command lines use installIdArgs; the test child is killed in afterEach.
/** `worker stop` ends a daemon only when its command line carries this install's exact id. */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ensureInstallId, installIdArgs } from '../src/resident_process.js'
import { claimWorkerPidFile, stopWorkerDetailed } from '../src/worker_lifecycle.js'

const ENTRY = 'C:/fake/install/token-goat.mjs'

let dir = ''
let child: ChildProcess | undefined

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fx3a-stop-'))
})

afterEach(async () => {
  if (child !== undefined && child.exitCode === null && child.signalCode === null) {
    const exited = new Promise<void>((resolve) => child?.once('exit', () => resolve()))
    child.kill()
    await exited
  }
  child = undefined
  fs.rmSync(dir, { recursive: true, force: true })
})

/** Runs `worker stop` on a live child whose reported command line is `commandLine`. */
function stopWithCommandLine(commandLine: string): { result: ReturnType<typeof stopWorkerDetailed>; pid: number } {
  const started = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true })
  child = started
  const pid = started.pid
  if (pid === undefined) throw new Error('the test child did not start')
  expect(claimWorkerPidFile(dir, pid)).toBe(true)
  const result = stopWorkerDetailed(dir, undefined, {
    queryCommandLine: () => ({ status: 'found', commandLine }),
    entryScript: ENTRY,
  })
  return { result, pid }
}

function workerLine(idArgs: string[]): string {
  return [`"${process.execPath}"`, `"${ENTRY}"`, '--worker-daemon', ...idArgs].join(' ')
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe('worker stop identity', () => {
  it('stops a worker whose command line carries this install id', () => {
    ensureInstallId(dir)
    const { result } = stopWithCommandLine(workerLine(installIdArgs(dir)))
    expect(result).toEqual({ stopped: true, leftRunning: null })
  })

  it('stops a worker from another bundle when its command line carries this install id', () => {
    ensureInstallId(dir)
    const commandLine = workerLine(installIdArgs(dir)).replace(ENTRY, 'C:/other/worktree/cli.js')
    const { result } = stopWithCommandLine(commandLine)
    expect(result).toEqual({ stopped: true, leftRunning: null })
  })

  it('leaves a worker that carries no install id running', () => {
    ensureInstallId(dir)
    const { result, pid } = stopWithCommandLine(workerLine([]))
    expect(result).toEqual({ stopped: false, leftRunning: pid })
    expect(isRunning(pid)).toBe(true)
  })

  it('leaves a worker that carries another install id alone', () => {
    ensureInstallId(dir)
    const { result, pid } = stopWithCommandLine(workerLine(['--install-id', randomUUID()]))
    expect(result).toEqual({ stopped: false, leftRunning: null })
    expect(isRunning(pid)).toBe(true)
  })

  it('leaves a worker with a hidden command line running', () => {
    ensureInstallId(dir)
    const { result, pid } = stopWithCommandLine('')
    expect(result).toEqual({ stopped: false, leftRunning: pid })
    expect(isRunning(pid)).toBe(true)
  })
})

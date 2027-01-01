import { type ChildProcess, spawn } from 'node:child_process'

import { describe, expect, it } from 'vitest'

import { createDeferredSweep, type DeferredRun } from './helpers/deferred_root_sweep.js'
import { killIfCommandLine } from './helpers/kill_if_command_line.js'
import { processAlive } from './helpers/process_alive.js'

// The child ends itself, so a leftover or an unrelated child cannot outlive this file by more than two minutes.
const LONG_LIVED = 'setTimeout(() => process.exit(0), 120000)'

// The root starts a child, unrefs it so the root can exit, and prints the child's pid for the test to read. Detached: a child that is not detached ends with its root on the Windows host used to measure this.
const ROOT_SCRIPT = [
  "const { spawn } = require('node:child_process');",
  `const leftover = spawn(process.execPath, ['-e', '${LONG_LIVED}'], { stdio: 'ignore', detached: true });`,
  'leftover.unref();',
  'process.stdout.write(String(leftover.pid));',
].join(' ')

function pidOf(child: ChildProcess): number {
  if (child.pid === undefined) throw new Error('the child did not start')
  return child.pid
}

/** Runs the root to its exit; resolves with its status, what it printed, and the run's bounds on the clock the sweep reads. */
function runRoot(): Promise<{ readonly status: number | null; readonly stdout: string; readonly run: DeferredRun }> {
  const spawnedAt = Date.now()
  return new Promise((resolve, reject) => {
    const root = spawn(process.execPath, ['-e', ROOT_SCRIPT], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
    const out: Buffer[] = []
    let exitedAt: number | undefined
    root.stdout?.on('data', (chunk: Buffer) => out.push(chunk))
    root.once('exit', () => {
      exitedAt = Date.now()
    })
    root.once('error', reject)
    root.once('close', (status: number | null) => {
      if (root.pid === undefined || exitedAt === undefined) {
        reject(new Error('the root did not start or did not exit'))
        return
      }
      resolve({ status, stdout: Buffer.concat(out).toString('utf8'), run: { root: root.pid, spawnedAt, exitedAt } })
    })
  })
}

describe.runIf(process.platform === 'win32')('the deferred sweep of a run that ended by itself', () => {
  it('ends the leftover child of the run and leaves an unrelated child alive', async () => {
    const unrelated = spawn(process.execPath, ['-e', LONG_LIVED], { stdio: 'ignore', windowsHide: true })
    const unrelatedPid = pidOf(unrelated)
    let leftover = 0
    try {
      const { status, stdout, run } = await runRoot()
      leftover = Number(stdout)
      expect(status, 'the root ends by itself').toBe(0)
      expect(Number.isInteger(leftover) && leftover > 0, 'the root prints the pid of its child').toBe(true)
      expect(processAlive(leftover), 'the leftover child outlives its root').toBe(true)
      const sweep = createDeferredSweep()
      expect(sweep.defer(run), 'the run is deferred').toBe(true)
      expect(sweep.sweep(), 'the sweep reports no leftover it could not end').toEqual([])
      expect(processAlive(leftover), 'the deferred sweep ends the leftover child').toBe(false)
      expect(processAlive(unrelatedPid), 'the sweep leaves an unrelated child alive').toBe(true)
    } finally {
      // Ends the leftover only while its command line still names it: a pid that has exited can be handed to another process.
      if (leftover > 0) killIfCommandLine(leftover, (line) => line.includes(LONG_LIVED), { tree: true })
      unrelated.kill()
    }
  })
})

describe('a run deferred after the sweep', () => {
  it('is refused, so its caller ends the run at once', () => {
    const sweep = createDeferredSweep()
    expect(sweep.sweep(), 'a sweep with nothing deferred reports nothing').toEqual([])
    expect(sweep.defer({ root: 1, spawnedAt: 0, exitedAt: 0 }), 'defer refuses a run once sweep has run').toBe(false)
  })
})

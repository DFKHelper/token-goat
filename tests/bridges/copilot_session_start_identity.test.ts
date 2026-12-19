import { spawn, type ChildProcess } from 'node:child_process'
import { describe, expect, it } from 'vitest'

import { alive, claimPid, cleanupTrees, ownedPids } from '../helpers/copilot_session_start_tree.js'
import { killIfCommandLine } from '../helpers/kill_if_command_line.js'

// A stranger starts a child of its own, prints the child's pid, then waits.
const STRANGER_SCRIPT = "const { spawn } = require('node:child_process'); const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); console.log(child.pid); setInterval(() => {}, 1000)"
const SLEEP_SCRIPT = 'setInterval(() => {}, 1000)'

async function startStranger(): Promise<{ proc: ChildProcess; pid: number; childPid: number }> {
  const proc = spawn(process.execPath, ['-e', STRANGER_SCRIPT], { stdio: 'pipe' })
  const pid = proc.pid
  if (pid === undefined) throw new Error('the stranger did not start')
  const childPid = await new Promise<number>((resolve, reject) => {
    let out = ''
    proc.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString()
      if (out.includes('\n')) resolve(Number(out.trim()))
    })
    proc.once('exit', () => reject(new Error('the stranger exited before it reported its child pid')))
  })
  return { proc, pid, childPid }
}

// The child's pid came from the stranger's stdout, not from a ChildProcess this test owns, so it is ended only while its command line is the sleeper's.
function endQuietly(pid: number): void {
  try {
    killIfCommandLine(pid, (commandLine) => commandLine.includes(SLEEP_SCRIPT))
  } catch {
    // Already gone, or unreadable: the cleanup under test may have ended it first.
  }
}

describe('copilot session start tree cleanup walks only claimed pids that still run their claimed command line', () => {
  it('does not walk a pid claimed without a recorded identity, nor its children', async () => {
    const { proc, pid, childPid } = await startStranger()
    try {
      ownedPids.push(pid)
      cleanupTrees()
      expect(alive(pid), 'a pid claimed without a recorded identity was signalled').toBe(true)
      expect(alive(childPid), 'the child of a pid claimed without an identity was signalled').toBe(true)
    } finally {
      proc.kill()
      endQuietly(childPid)
    }
  })

  it('does not walk a pid whose recorded command line differs from its live one', async () => {
    const { proc, pid, childPid } = await startStranger()
    try {
      claimPid(pid, 'a command line this stranger never ran')
      cleanupTrees()
      expect(alive(pid), 'a reused pid with a different command line was signalled').toBe(true)
      expect(alive(childPid), "a reused pid's child was signalled").toBe(true)
    } finally {
      proc.kill()
      endQuietly(childPid)
    }
  })

  it('still ends a claimed pid whose recorded command line matches its live one', async () => {
    const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    const pid = sleeper.pid
    if (pid === undefined) throw new Error('the sleeper did not start')
    try {
      claimPid(pid)
      cleanupTrees()
      expect(alive(pid), 'a claimed pid with a matching command line was not ended').toBe(false)
    } finally {
      endQuietly(pid)
    }
  })
})

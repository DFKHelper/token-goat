/** Real-process proof for the Windows kill path: `queryProcessCommandLine` (src/resident_process.ts) reads the command line of a live child, and `terminateProcessTree` (the same module, `taskkill /T /F` on Windows) ends it and reports it gone. The child is a real node process that waits on its stdin, so it exits only when killed; its owner token rides in its argv, which the real CIM query must read back. Provenance: the token is HAND-DERIVED (a fresh UUID per case); the CIM query and taskkill are the real calls the module makes, not a fake (CAPTURE-equivalent, since the module runs them unmodified). Skipped off Windows, where the POSIX twin is the `ps` path covered by tests/resident_process_darwin_ps.test.ts. */
import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'

import { afterEach, describe, expect, it } from 'vitest'

import { queryProcessCommandLine } from '../src/resident_process.js'
import { killIfCommandLine } from './helpers/kill_if_command_line.js'

const owned: ChildProcess[] = []

afterEach(() => {
  // Kill-and-reap on every path: a row that failed before its own kill still ends its child and the child's tree.
  for (const child of owned.splice(0)) {
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true, timeout: 10_000 })
    }
  }
})

describe.runIf(process.platform === 'win32')('the Windows kill path against a real owned child', () => {
  it('reads the owner token from the live command line, ends the child through terminateProcessTree, and finds nothing for the pid after', async () => {
    const token = `tg-owner-${randomUUID()}`
    const child = spawn(process.execPath, ['-e', 'process.stdin.resume()', token], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true })
    owned.push(child)
    await once(child, 'spawn')
    const pid = child.pid
    expect(pid, 'the child has a pid').toBeTypeOf('number')
    const live = queryProcessCommandLine(pid!)
    expect(live.status, 'the real CIM query finds the live child').toBe('found')
    expect(live.status === 'found' ? live.commandLine : '', 'the owner token is in the real command line').toContain(token)
    const exited = once(child, 'exit')
    // The real kill path: killIfCommandLine reads the live command line, then ends the tree through terminateProcessTree (taskkill /T /F).
    const ended = killIfCommandLine(pid!, (line) => line.includes(token), { tree: true })
    expect(ended, 'the kill path signalled the process whose command line carries the token').toBe(true)
    await exited
    expect(child.exitCode !== null || child.signalCode !== null, 'the child exit event fired').toBe(true)
    expect(queryProcessCommandLine(pid!).status, 'the real query finds nothing for the killed pid').toBe('gone')
  })
})

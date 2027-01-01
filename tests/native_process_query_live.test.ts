import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { describe, expect, it } from 'vitest'

import { nativeProcessInfo, nativeProcessRows } from '../src/native_process_query.js'
import { powerShellTextQueryArgs, windowsPowerShellPath } from '../src/windows_powershell.js'

// isolate-home sets TG_NATIVE_LOOKUPS=1 for the suite, so these rows ask tg-hook and compare its answers with PowerShell.

// Provenance: CAPTURE (the oracle is PowerShell Get-CimInstance Win32_Process, queried live on this host by each run of this file)
const LISTING = 'Get-CimInstance Win32_Process | Where-Object { $_.CreationDate } | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $(([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds())" }'

function childOracle(pid: number): string {
  return `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; $p.CommandLine; $p.WorkingSetSize; $p.CreationDate.ToUniversalTime().ToString('o')`
}

function powerShell(script: string): string {
  const run = spawnSync(windowsPowerShellPath(), powerShellTextQueryArgs(script), { encoding: 'utf8', windowsHide: true, timeout: 60_000, killSignal: 'SIGKILL' })
  if (run.error !== undefined || run.status !== 0) throw new Error(`PowerShell oracle failed: ${run.error?.message ?? run.stderr}`)
  return run.stdout
}

function powerShellRows(): Map<number, { ppid: number; createdMs: number }> {
  const rows = new Map<number, { ppid: number; createdMs: number }>()
  for (const line of powerShell(LISTING).split(/\r?\n/)) {
    const fields = line.trim().split(' ')
    if (fields.length !== 3) continue
    rows.set(Number(fields[0]), { ppid: Number(fields[1]), createdMs: Number(fields[2]) })
  }
  return rows
}

describe.runIf(process.platform === 'win32')('the packaged tg-hook answers match PowerShell on this host', () => {
  it('every process both listings name has the same parent and creation time, and the test process is in both', () => {
    const native = nativeProcessRows(60_000)
    expect(native, 'the packaged tg-hook gave no listing').not.toBeNull()
    const oracle = powerShellRows()
    expect(oracle.has(process.pid), 'PowerShell lists the test process').toBe(true)
    expect(native?.some((row) => row.pid === process.pid), 'the packaged tg-hook lists the test process').toBe(true)
    let shared = 0
    for (const row of native ?? []) {
      const want = oracle.get(row.pid)
      if (want === undefined) continue
      shared += 1
      expect({ pid: row.pid, ppid: row.ppid, createdMs: row.createdMs }).toEqual({ pid: row.pid, ppid: want.ppid, createdMs: want.createdMs })
    }
    expect(shared, 'the two listings share processes').toBeGreaterThan(0)
  }, 60_000)

  it('a started child with a non-ASCII and a quoted argument has PowerShell command line and creation time', async () => {
    // The child ends on its own after two minutes; the finally below kills it first.
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)', 'tg é "quoted arg"'], { windowsHide: true, stdio: 'ignore' })
    let pid: number | undefined
    try {
      await once(child, 'spawn')
      pid = child.pid
      expect(pid, 'the child has a pid').toBeTypeOf('number')
      if (pid === undefined) throw new Error('the child started without a pid')
      const native = nativeProcessInfo(pid, 60_000)
      if (native?.status !== 'found') throw new Error(`the packaged tg-hook did not find the child: ${JSON.stringify(native)}`)
      const [commandLine = '', , createdIso = ''] = powerShell(childOracle(pid)).split(/\r?\n/)
      expect(native.commandLine.trim()).toBe(commandLine.trim())
      expect(native.commandLine).toContain('tg é')
      expect(native.commandLine).toContain('quoted arg')
      expect(native.createdIso).toBe(createdIso.trim())
      expect(Number.isSafeInteger(native.rssBytes) && native.rssBytes > 0, 'the working set is a positive integer').toBe(true)
    } finally {
      child.kill('SIGKILL')
      if (child.exitCode === null && child.signalCode === null) await once(child, 'exit')
    }
    expect(pid, 'the child had a pid to check').toBeTypeOf('number')
    if (pid !== undefined) expect(nativeProcessInfo(pid, 60_000), 'a reaped child is gone').toEqual({ status: 'gone' })
  }, 60_000)
})

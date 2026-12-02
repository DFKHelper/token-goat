/** Process listing for the pre-push tests: the pids on this host whose command line carries a needle, and a blocking pause. Shared so every leftover-process check reads one implementation. */
import { spawnSync } from 'node:child_process'

/** Every process on this host whose command line contains `needle`, as pids: the only way to find a child whose owner died before it recorded the child's pid. */
export const processesCarrying = (needle: string): number[] => {
  const r =
    process.platform === 'win32'
      ? spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.CommandLine)" }'], { encoding: 'utf8', timeout: 60_000, windowsHide: true })
      : spawnSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8', timeout: 60_000 })
  if (r.error || r.status !== 0) throw new Error(`the process listing failed: ${r.error ? r.error.message : r.stderr}`)
  return r.stdout
    .split('\n')
    .filter((line) => line.includes(needle))
    .map((line) => Number(line.trim().split(/\s+/)[0]))
    .filter((pid) => Number.isInteger(pid) && pid > 1)
}

/** Blocks the calling thread for `ms` milliseconds. */
export const pause = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

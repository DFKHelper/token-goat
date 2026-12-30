#!/usr/bin/env node
/** `post-merge` / `post-rewrite` hook: automatically synchronize token-goat after git pull/merge/rebase. Automatically: 1. Checks if package-lock.json changed; if so, runs `npm install`. 2. Rebuilds the bundle (`npm run build`) and restores a missing same-version native hook client from the global npm package when available. 3. Stops resident hook-servers so fresh code is loaded on the next hook invocation. 4. Restarts the worker daemon. 5. Refreshes shims and instructions for Claude Code, and for Copilot CLI and Codex CLI only where token-goat already installed its shim there. 6. Triggers index update for any files needing re-parsing. In a linked worktree (`git worktree add`) it stops after step 2: steps 3-6 act on the user's real home, so running them from a scratch checkout would point every installed hook at that checkout's build and start a worker from it. It also builds without syncing when configured hooks all point at another install. A checkout already named by configured hooks remains active even when a separate global package supplied its native client. When npm cannot say, or no global package exists, it syncs as before. The run says which path it took and why, and TG_POST_MERGE_SYNC=1 forces the full sync without asking npm (it does not lift the linked-worktree stop). */

import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import { writeFileAtomically } from './atomic-write.mjs'
import { isMainModule } from './is-main-module.mjs'

import { npmCommand as resolveNpmCommand } from './dependabot-body.mjs'
import { gitExecutable } from './git-executable.mjs'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const isWin = process.platform === 'win32'
const npmInvocation = isWin
  ? resolveNpmCommand({ platform: process.platform, env: process.env, execPath: process.execPath, exists: fs.existsSync })
  : { file: 'npm', prefix: [] }
const nodeCmd = process.execPath
const bundlePath = path.join(projectRoot, 'dist', 'token-goat.mjs')
const failedSteps = []
const incompleteSteps = []
const rawTimeout = Number(process.env.TG_POST_MERGE_STEP_TIMEOUT_MS)
const STEP_TIMEOUT_MS =
  Number.isFinite(rawTimeout) && rawTimeout > 0
    ? Math.min(Math.max(1, Math.floor(rawTimeout)), 2_147_483_647)
    : 180_000
const MAX_CAPTURED_BYTES = 64 * 1024
const MAX_NATIVE_HOOK_BYTES = 16 * 1024 * 1024
const NATIVE_TARGETS = new Set(['win32-x64', 'win32-arm64', 'linux-x64', 'linux-arm64'])
const liveStepStops = new Set()
const OWNER_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP']
const PROCESS_LIST_SCRIPT =
  'Get-CimInstance Win32_Process | Where-Object { $_.CreationDate } | ForEach-Object { [pscustomobject]@{ p = [int]$_.ProcessId; pp = [int]$_.ParentProcessId; c = ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } } | ConvertTo-Json -Compress'
export const PROCESS_TERMINATE_SCRIPT = [
  "Add-Type -ErrorAction Stop -TypeDefinition @'",
  'using System;',
  'using System.Runtime.InteropServices;',
  'public static class TgWinProc {',
  '  [DllImport("kernel32.dll", SetLastError = true)]',
  '  static extern IntPtr OpenProcess(uint access, bool inherit, int pid);',
  '  [DllImport("kernel32.dll", SetLastError = true)]',
  '  static extern bool GetProcessTimes(IntPtr handle, out long createFt, out long exitFt, out long kernelTime, out long userTime);',
  '  [DllImport("kernel32.dll", SetLastError = true)]',
  '  static extern bool TerminateProcess(IntPtr handle, uint exitCode);',
  '  [DllImport("kernel32.dll", SetLastError = true)]',
  '  static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);',
  '  [DllImport("kernel32.dll", SetLastError = true)]',
  '  static extern bool CloseHandle(IntPtr handle);',
  '  public static long KillIfCreatedAt(int pid, long expectedCreatedMs) {',
  '    IntPtr handle = OpenProcess(0x00101001, false, pid);',
  '    if (handle == IntPtr.Zero) return -1L;',
  '    try {',
  '      long createFt, exitFt, kernelTime, userTime;',
  '      if (!GetProcessTimes(handle, out createFt, out exitFt, out kernelTime, out userTime)) return -1L;',
  '      long createdMs = (createFt - 116444736000000000L) / 10000L;',
  '      if (createdMs != expectedCreatedMs) return -1L;',
  '      if (!TerminateProcess(handle, 1) && Marshal.GetLastWin32Error() != 5) return -1L;',
  '      if (WaitForSingleObject(handle, 2000) != 0) return -1L;',
  '      if (!GetProcessTimes(handle, out createFt, out exitFt, out kernelTime, out userTime)) return -1L;',
  '      createdMs = (createFt - 116444736000000000L) / 10000L;',
  '      if (createdMs != expectedCreatedMs || exitFt <= 116444736000000000L) return -1L;',
  '      long exitedMs = (exitFt - 116444736000000000L) / 10000L;',
  '      // Exclude the exit millisecond; process-list timestamps have millisecond precision.',
  '      return exitedMs > 0L ? exitedMs - 1L : -1L;',
  '    } finally {',
  '      CloseHandle(handle);',
  '    }',
  '  }',
  '}',
  "'@",
  '$targets = ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())',
  'foreach ($t in @($targets)) {',
  '  $targetPid = [int]$t.pid',
  '  $targetCreatedMs = [long]$t.createdMs',
  '  $cutoffMs = -1L',
  '  try {',
  '    $cutoffMs = [TgWinProc]::KillIfCreatedAt($targetPid, $targetCreatedMs)',
  '  } catch {',
  '    [Console]::Error.WriteLine("[token-goat] post-merge: could not end survivor pid $($targetPid): $($_.Exception.Message)")',
  '  }',
  '  $result = [pscustomobject]@{ pid = $targetPid; createdMs = $targetCreatedMs; verified = ($cutoffMs -ge 0); cutoffMs = $cutoffMs }',
  '  [Console]::Out.WriteLine(($result | ConvertTo-Json -Compress))',
  '}',
].join('\n')
const ownerSignalHandlers = {
  SIGINT: () => onOwnerSignal('SIGINT'),
  SIGTERM: () => onOwnerSignal('SIGTERM'),
  SIGHUP: () => onOwnerSignal('SIGHUP'),
}
let ownerListenersHooked = false

function npmLaunch(args) {
  if (npmInvocation === null) return null
  return { cmd: npmInvocation.file, args: [...npmInvocation.prefix, ...args] }
}

async function runNpmStep(label, args, options = {}) {
  const launch = npmLaunch(args)
  if (launch === null) return runStep(label, null, [], options)
  return runStep(label, launch.cmd, launch.args, options)
}

function endStepTree(child) {
  if (child.pid === undefined) {
    child.kill('SIGKILL')
    return
  }
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch (error) {
    if (error?.code !== 'ESRCH') child.kill('SIGKILL')
  }
}

function parseProcessRows(text) {
  let data
  try {
    data = JSON.parse(text)
  } catch {
    return null
  }
  const rows = []
  for (const row of Array.isArray(data) ? data : [data]) {
    if (typeof row?.p !== 'number' || typeof row.pp !== 'number' || typeof row.c !== 'number') return null
    rows.push({ pid: row.p, ppid: row.pp, createdMs: row.c })
  }
  return rows
}

// 100 ms is a chosen allowance for the gap between WMI CreationDate and Date.now exit, not a measured skew.
const CHILD_EXIT_TOLERANCE_MS = 100

export function selectSurvivors(rows, rootPid, spawnedAtMs, rootExitedAtMs, rootExited) {
  const created = new Map()
  const excludedPids = new Set([process.pid, process.ppid])
  const rootRow = rows.find((row) => row.pid === rootPid)
  const rootCreatedMs = rootRow?.createdMs
  if (rootCreatedMs !== undefined && rootCreatedMs < spawnedAtMs) return []
  const rootHasExited = rootExited ?? (rootCreatedMs === undefined || rootCreatedMs >= rootExitedAtMs)
  if (
    rootCreatedMs !== undefined &&
    rootCreatedMs >= spawnedAtMs &&
    (!rootHasExited || rootCreatedMs < rootExitedAtMs) &&
    !excludedPids.has(rootPid)
  ) {
    created.set(rootPid, rootCreatedMs)
  }
  const recycledRootCreatedMs = rootHasExited ? rootCreatedMs : undefined
  const parentCreatedMs = rootHasExited ? spawnedAtMs : Math.max(spawnedAtMs, rootCreatedMs ?? spawnedAtMs)
  const childExitBoundMs = childExitBoundFor(rootCreatedMs, rootExitedAtMs, rootExited)
  for (const row of rows) {
    if (
      row.ppid === rootPid &&
      !excludedPids.has(row.pid) &&
      row.createdMs >= spawnedAtMs &&
      row.createdMs >= parentCreatedMs &&
      row.createdMs <= childExitBoundMs &&
      (recycledRootCreatedMs === undefined || row.createdMs < recycledRootCreatedMs)
    ) {
      created.set(row.pid, row.createdMs)
    }
  }
  for (let grew = true; grew; ) {
    grew = false
    for (const row of rows) {
      const parentCreatedMs = created.get(row.ppid)
      if (
        parentCreatedMs === undefined ||
        created.has(row.pid) ||
        excludedPids.has(row.pid) ||
        row.createdMs < parentCreatedMs
      )
        continue
      created.set(row.pid, row.createdMs)
      grew = true
    }
  }
  return [...created].map(([pid, createdMs]) => ({ pid, createdMs }))
}

function isProcessIdentity(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    Number.isSafeInteger(value.pid) &&
    value.pid > 0 &&
    Number.isSafeInteger(value.createdMs) &&
    value.createdMs >= 0
  )
}

export function shouldKillSurvivor(target, current, excludedPids) {
  if (!isProcessIdentity(target) || !isProcessIdentity(current)) return false
  if (target.pid !== current.pid || target.createdMs !== current.createdMs) return false
  return !excludedPids?.has(target.pid)
}

export function killVerifiedSurvivors(
  targets,
  readCurrent,
  killFn,
  excludedPids = new Set([process.pid, process.ppid]),
) {
  const verifiedTargets = []
  for (const target of targets) {
    if (shouldKillSurvivor(target, readCurrent(target.pid), excludedPids)) verifiedTargets.push(target)
  }
  if (verifiedTargets.length > 0) killFn(verifiedTargets)
  return verifiedTargets
}

function childExitBoundFor(rootCreatedMs, rootExitedAtMs, rootExited) {
  const rootHasExited = rootExited ?? (rootCreatedMs === undefined || rootCreatedMs >= rootExitedAtMs)
  const recycledRootCreatedMs = rootHasExited ? rootCreatedMs : undefined
  // Tolerance only when no root row shows pid reuse; a recycled root keeps the exact exit bound.
  return rootExitedAtMs + (recycledRootCreatedMs === undefined ? CHILD_EXIT_TOLERANCE_MS : 0)
}

export function selectWindowsOwnedTargets(
  rows,
  rootPid,
  spawnedAtMs,
  rootExitedAtMs,
  verifiedOwned,
  rootVerificationFailed,
) {
  const rowsByPid = new Map(rows.map((row) => [row.pid, row]))
  const excludedPids = new Set([process.pid, process.ppid])
  for (const [pid, owned] of verifiedOwned) {
    const current = rowsByPid.get(pid)
    if (current === undefined) continue
    if (current.createdMs === owned.createdMs) {
      owned.maxChildCreatedMs = Infinity
    } else {
      owned.maxChildCreatedMs = Math.min(owned.maxChildCreatedMs, current.createdMs - 1)
    }
  }

  const targets = new Map()
  const pending = []
  const addTarget = (row) => {
    if (excludedPids.has(row.pid)) return
    const prior = verifiedOwned.get(row.pid)
    if (prior !== undefined && prior.createdMs !== row.createdMs) return
    if (targets.has(row.pid)) return
    const target = { pid: row.pid, createdMs: row.createdMs }
    targets.set(row.pid, target)
    pending.push(row)
  }

  const rootSurvivors = rootVerificationFailed
    ? []
    : selectSurvivors(rows, rootPid, spawnedAtMs, rootExitedAtMs)
  const ownedRoot = verifiedOwned.get(rootPid)
  const rootChildBoundMs = childExitBoundFor(rowsByPid.get(rootPid)?.createdMs, rootExitedAtMs)
  for (const target of rootSurvivors) {
    if (target.pid !== rootPid && rowsByPid.get(target.pid)?.ppid !== rootPid) continue
    const row = rowsByPid.get(target.pid)
    if (row === undefined || row.createdMs !== target.createdMs) continue
    if (row.ppid === rootPid && ownedRoot !== undefined) {
      const maxChildCreatedMs = Math.min(ownedRoot.maxChildCreatedMs, rootChildBoundMs)
      if (row.createdMs < ownedRoot.createdMs || row.createdMs > maxChildCreatedMs) continue
    }
    addTarget(row)
  }

  for (const [pid, owned] of verifiedOwned) {
    const current = rowsByPid.get(pid)
    if (current !== undefined && current.createdMs === owned.createdMs) addTarget(current)
    const maxChildCreatedMs =
      pid === rootPid ? Math.min(owned.maxChildCreatedMs, rootChildBoundMs) : owned.maxChildCreatedMs
    for (const row of rows) {
      if (
        row.ppid !== pid ||
        row.createdMs < owned.createdMs ||
        row.createdMs > maxChildCreatedMs
      ) {
        continue
      }
      addTarget(row)
    }
  }

  for (let index = 0; index < pending.length; index++) {
    const parent = pending[index]
    for (const row of rows) {
      if (row.ppid === parent.pid && row.createdMs >= parent.createdMs) addTarget(row)
    }
  }
  return [...targets.values()]
}

export function drainWindowsOwnedTree(
  rootPid,
  spawnedAtMs,
  rootExitedAtMs,
  { snapshotFn, killBatchFn, maxPasses = 4 },
) {
  if (!Number.isSafeInteger(maxPasses) || maxPasses < 1) {
    throw new RangeError('maxPasses must be a positive safe integer')
  }
  const verifiedOwned = new Map()
  let rootVerificationFailed = false
  for (let pass = 1; pass <= maxPasses; pass++) {
    const rows = snapshotFn()
    if (!Array.isArray(rows)) return { status: 'aborted', passes: pass, reason: 'snapshot' }
    // Selection may widen live-owner bounds; keep only handle-verified bounds between passes.
    const ownersForSelection = new Map(
      [...verifiedOwned].map(([pid, owned]) => [pid, { ...owned }]),
    )
    const targets = selectWindowsOwnedTargets(
      rows,
      rootPid,
      spawnedAtMs,
      rootExitedAtMs,
      ownersForSelection,
      rootVerificationFailed,
    )
    if (targets.length === 0) return { status: 'converged', passes: pass }

    const killResult = killBatchFn(targets)
    if (killResult === false) return { status: 'aborted', passes: pass, reason: 'kill' }
    if (!Array.isArray(killResult) || killResult.length !== targets.length) {
      return { status: 'aborted', passes: pass, reason: 'kill' }
    }
    const cutoffsByPid = new Map()
    for (const result of killResult) {
      if (
        !Number.isSafeInteger(result?.pid) ||
        !Number.isSafeInteger(result?.createdMs) ||
        typeof result?.verified !== 'boolean' ||
        !Number.isSafeInteger(result?.cutoffMs) ||
        (result.verified ? result.cutoffMs < 0 : result.cutoffMs !== -1) ||
        cutoffsByPid.has(result.pid)
      ) {
        return { status: 'aborted', passes: pass, reason: 'kill' }
      }
      cutoffsByPid.set(result.pid, result)
    }
    for (const target of targets) {
      const result = cutoffsByPid.get(target.pid)
      if (result === undefined || result.createdMs !== target.createdMs) {
        return { status: 'aborted', passes: pass, reason: 'kill' }
      }
      if (result.verified) {
        verifiedOwned.set(target.pid, {
          createdMs: target.createdMs,
          maxChildCreatedMs: result.cutoffMs,
        })
      } else if (target.pid === rootPid) {
        rootVerificationFailed = true
      }
    }
  }
  return { status: 'exhausted', passes: maxPasses }
}

function windowsPowerShellPath() {
  const fallback = path.win32.join('C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  for (const root of [process.env.SystemRoot, process.env.windir, 'C:\\Windows']) {
    if (root === undefined || !path.win32.isAbsolute(root)) continue
    const executable = path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    if (fs.existsSync(executable)) return executable
  }
  return fallback
}

function runWindowsPowerShell(script, input) {
  const options = {
    encoding: 'utf8',
    timeout: 15_000,
    killSignal: 'SIGKILL',
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  }
  if (input !== undefined) options.input = JSON.stringify(input)
  return spawnSync(
    windowsPowerShellPath(),
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ${script}`,
    ],
    options,
  )
}

function powerShellFailure(result) {
  return result.error?.message ?? (result.status === null ? 'no status' : `status ${result.status}`)
}

function endSurvivors(rootPid) {
  if (rootPid === undefined) return
  try {
    process.kill(-rootPid, 0)
    process.kill(-rootPid, 'SIGKILL')
  } catch (error) {
    if (error?.code !== 'ESRCH') {
      process.stderr.write(`[token-goat] post-merge: could not end process group ${rootPid}: ${error.message}\n`)
    }
  }
}

export function endWindowsOwnedTree(rootPid, spawnedAtMs, rootExitedAtMs, options) {
  if (rootPid === undefined) return
  const { runWindowsPowerShellFn = runWindowsPowerShell, ...drainOptions } = options ?? {}
  const result = drainWindowsOwnedTree(
    rootPid,
    spawnedAtMs,
    rootExitedAtMs,
    {
      snapshotFn: () => {
        const snapshotResult = runWindowsPowerShellFn(PROCESS_LIST_SCRIPT)
        const rows =
          snapshotResult.status === 0 && typeof snapshotResult.stdout === 'string'
            ? parseProcessRows(snapshotResult.stdout)
            : null
        if (rows === null) {
          process.stderr.write(
            `[token-goat] post-merge: could not list survivors of pid ${rootPid}: ${powerShellFailure(snapshotResult)}\n`,
          )
        }
        return rows
      },
      killBatchFn: (targets) => {
        const terminationResult = runWindowsPowerShellFn(PROCESS_TERMINATE_SCRIPT, targets)
        if (typeof terminationResult.stderr === 'string' && terminationResult.stderr.length > 0) {
          process.stderr.write(terminationResult.stderr)
        }
        if (terminationResult.status !== 0) {
          process.stderr.write(
            `[token-goat] post-merge: could not end survivors of pid ${rootPid}: ${powerShellFailure(terminationResult)}\n`,
          )
          return false
        }
        let terminationRows
        try {
          terminationRows = terminationResult.stdout
            .trim()
            .split(/\r?\n/)
            .filter(Boolean)
            .map((line) => JSON.parse(line))
        } catch (error) {
          process.stderr.write(
            `[token-goat] post-merge: could not parse termination results for pid ${rootPid}: ${error.message}\n`,
          )
          return false
        }
        const cutoffsByPid = new Map()
        const validCutoffs =
          terminationRows.length === targets.length &&
          terminationRows.every((row) => {
            if (
              row === null ||
              typeof row !== 'object' ||
              !Number.isSafeInteger(row.pid) ||
              !Number.isSafeInteger(row.createdMs) ||
              !Number.isSafeInteger(row.cutoffMs) ||
              typeof row.verified !== 'boolean' ||
              (row.verified ? row.cutoffMs < 0 : row.cutoffMs !== -1) ||
              cutoffsByPid.has(row.pid)
            ) {
              return false
            }
            cutoffsByPid.set(row.pid, row)
            return true
          }) &&
          targets.every((target) => {
            const row = cutoffsByPid.get(target.pid)
            return row !== undefined && row.createdMs === target.createdMs
          })
        if (!validCutoffs) {
          process.stderr.write(
            `[token-goat] post-merge: invalid termination results for survivors of pid ${rootPid}\n`,
          )
          return false
        }
        return terminationRows
      },
      ...drainOptions,
    },
  )
  if (result.status === 'exhausted') {
    process.stderr.write(
      `[token-goat] post-merge: could not confirm process tree of pid ${rootPid} ended after ${result.passes} passes\n`,
    )
  }
  return result
}

function onOwnerExit() {
  for (const stop of [...liveStepStops]) stop()
}

function onOwnerSignal(signal) {
  unhookOwnerListeners()
  for (const stop of [...liveStepStops]) stop()
  if (isWin) {
    process.exit(signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 129)
  }
  process.kill(process.pid, signal)
}

function hookOwnerListeners() {
  if (ownerListenersHooked) return
  ownerListenersHooked = true
  process.on('exit', onOwnerExit)
  for (const signal of OWNER_SIGNALS) process.on(signal, ownerSignalHandlers[signal])
}

function unhookOwnerListeners() {
  if (!ownerListenersHooked) return
  ownerListenersHooked = false
  process.removeListener('exit', onOwnerExit)
  for (const signal of OWNER_SIGNALS) process.removeListener(signal, ownerSignalHandlers[signal])
}

function registerLiveStepStop(stop) {
  liveStepStops.add(stop)
  hookOwnerListeners()
  return () => {
    liveStepStops.delete(stop)
    if (liveStepStops.size === 0) unhookOwnerListeners()
  }
}

async function runStep(label, cmd, args, { timeoutIsFailure = true, ...options } = {}) {
  process.stdout.write(`[token-goat post-merge] ${label}... `)
  const start = Date.now()
  const res =
    cmd === null
      ? { status: null, error: new Error('npm-cli.js was not found in npm_execpath or beside Node'), stderr: null }
      : await new Promise((resolve) => {
          const spawnedAtMs = Date.now()
          // Armed before spawn, so a signal that lands inside the spawn call still stops the step tree.
          hookOwnerListeners()
          const child = spawn(cmd, args, {
            cwd: projectRoot,
            ...options,
            // owner: post-merge runStep owns the step tree; dies when the step exits, times out, or its owner exits or receives SIGINT, SIGTERM, or SIGHUP
            detached: !isWin,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: { ...process.env, NODE_USE_ENV_PROXY: process.env.NODE_USE_ENV_PROXY ?? '1' },
            windowsHide: true,
          })
          const stderrChunks = []
          let stderrBytes = 0
          let truncatedStderr = false
          let spawnError
          let rootExited = false
          let rootExitedAtMs
          let exitCode = null
          let exitSignal = null
          let timedOut = false
          let timeoutError
          let settled = false
          let timeout
          let removeLiveStepStop = () => {}
          const finish = (status, error, signal = null) => {
            if (settled) return
            settled = true
            clearTimeout(timeout)
            removeLiveStepStop()
            child.stdout?.destroy()
            child.stderr?.destroy()
            const stderrBuf = Buffer.concat(stderrChunks, stderrBytes)
            let stderrStart = 0
            if (truncatedStderr) {
              while (
                stderrStart < 3 &&
                stderrStart < stderrBuf.length &&
                (stderrBuf[stderrStart] & 0xc0) === 0x80
              ) {
                stderrStart++
              }
            }
            resolve({ status, signal, error, stderr: stderrBuf.subarray(stderrStart).toString('utf8') })
          }
          const stopTree = () => {
            if (isWin) {
              endWindowsOwnedTree(
                child.pid,
                spawnedAtMs,
                rootExited ? rootExitedAtMs : Date.now() + 5000,
              )
              if (!rootExited) {
                try {
                  child.kill('SIGKILL')
                } catch (error) {
                  process.stderr.write(
                    `[token-goat] post-merge: could not signal live step pid ${child.pid}: ${error.message}\n`,
                  )
                }
              }
            } else if (!rootExited) {
              endStepTree(child)
            } else {
              endSurvivors(child.pid)
            }
          }
          removeLiveStepStop = registerLiveStepStop(() => {
            stopTree()
            finish(
              rootExited ? exitCode : child.exitCode,
              Object.assign(new Error('owner stopped'), { code: 'ABORT_ERR' }),
              rootExited ? exitSignal : child.signalCode,
            )
          })
          timeout = setTimeout(() => {
            timedOut = true
            timeoutError = Object.assign(new Error('step timed out'), { code: 'ETIMEDOUT' })
            stopTree()
            finish(rootExited ? exitCode : child.exitCode, timeoutError, rootExited ? exitSignal : child.signalCode)
          }, STEP_TIMEOUT_MS)
          child.once('exit', (code, signal) => {
            rootExited = true
            rootExitedAtMs = Date.now()
            exitCode = code
            exitSignal = signal
          })
          child.stdout.on('data', () => {})
          child.stderr.on('data', (chunk) => {
            const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
            if (bytes.length >= MAX_CAPTURED_BYTES) {
              if (stderrBytes > 0 || bytes.length > MAX_CAPTURED_BYTES) truncatedStderr = true
              stderrChunks.splice(0, stderrChunks.length, Buffer.from(bytes.subarray(bytes.length - MAX_CAPTURED_BYTES)))
              stderrBytes = MAX_CAPTURED_BYTES
              return
            }
            stderrChunks.push(Buffer.from(bytes))
            stderrBytes += bytes.length
            while (stderrBytes > MAX_CAPTURED_BYTES) {
              const excess = stderrBytes - MAX_CAPTURED_BYTES
              const first = stderrChunks[0]
              if (first.length <= excess) {
                truncatedStderr = true
                stderrChunks.shift()
                stderrBytes -= first.length
              } else {
                truncatedStderr = true
                stderrChunks[0] = Buffer.from(first.subarray(excess))
                stderrBytes -= excess
              }
            }
          })
          child.on('error', (error) => {
            spawnError = error
            if (child.pid === undefined) finish(null, error)
          })
          child.on('close', (status, signal) => {
            finish(status, timedOut ? timeoutError : spawnError, signal)
          })
        })
  const duration = Date.now() - start
  if (res.status === 0 && !res.error) {
    process.stdout.write(`done (${duration}ms)\n`)
    return true
  }
  // The timer ended the wait, not the root: a running root has not failed; a nonzero exit or a signal has.
  const rootDidNotFail = res.status === 0 || (res.status === null && res.signal === null)
  if (res.error?.code === 'ETIMEDOUT' && !timeoutIsFailure && rootDidNotFail) {
    process.stdout.write(`timed out (${duration}ms)\n`)
    incompleteSteps.push(label)
    process.stderr.write(
      `[token-goat post-merge] ${label} did not finish within ${STEP_TIMEOUT_MS}ms, so the sync is not failed. Run \`token-goat index\` to finish it.\n`,
    )
    return true
  }
  process.stdout.write(`failed (${duration}ms)\n`)
  failedSteps.push(label)
  if (res.error?.code === 'ETIMEDOUT') {
    process.stderr.write(`[token-goat] post-merge: ${label} timed out after ${STEP_TIMEOUT_MS}ms\n`)
  } else if (res.error) {
    process.stderr.write(`${res.error.message}\n`)
  }
  if (res.stderr) {
    process.stderr.write(`${res.stderr}\n`)
  }
  return false
}

/** True when a token-goat hook shim (current `.cjs` or the older `.js`) sits in `hooksDir`. Only token-goat's own install writes it, so it marks a host token-goat was already wired into; a machine without that host, or one the maintainer never opted in, gets no refresh and no new files. */
function hasShim(hooksDir) {
  return ['token-goat-shim.cjs', 'token-goat-shim.js'].some((name) => fs.existsSync(path.join(hooksDir, name)))
}

/** `$CODEX_HOME` when non-empty, else `~/.codex`: `codexHomeDir` in src/purge.ts, which Codex resolves the same way. */
function codexHomeRoot() {
  const override = process.env.CODEX_HOME
  return override ? path.resolve(override) : path.join(os.homedir(), '.codex')
}

function codexHooksDir() {
  return path.join(codexHomeRoot(), 'hooks')
}

/** `$CLAUDE_CONFIG_DIR` when non-empty, else `~/.claude`: `claudeConfigDir` in src/claude_config_dir.ts. */
function claudeConfigRoot() {
  const override = process.env.CLAUDE_CONFIG_DIR
  return override ? override : path.join(os.homedir(), '.claude')
}

/** The host files holding token-goat's hook entries, keyed by the install step that writes each one. */
function hostConfigFiles() {
  return {
    claudeUser: path.join(claudeConfigRoot(), 'settings.json'),
    claudeProject: path.join(projectRoot, '.claude', 'settings.json'),
    copilotUser: path.join(copilotUserHooksDir(), 'token-goat.json'),
    copilotProject: path.join(projectRoot, '.github', 'hooks', 'token-goat.json'),
    codex: path.join(codexHomeRoot(), 'config.toml'),
  }
}

/** Slash-folded, and case-folded on Windows, so a JSON-escaped or backslash path compares with the bundle path. */
function normalizedPath(text) {
  const folded = text.replace(/[\\/]+/g, '/')
  return isWin ? folded.toLowerCase() : folded
}

/** Hook command strings in a host file: its command, bash and powershell values, never an env value. */
const HOOK_COMMAND_KEYS = new Set(['command', 'bash', 'powershell'])
// limit: non-JSON host files (Codex config.toml) read whole; revisit-when: their hook shape is captured
function hookCommandTexts(text) {
  let tree
  try {
    tree = JSON.parse(text)
  } catch {
    return [text]
  }
  const found = []
  const walk = (node) => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item)
    } else if (node && typeof node === 'object') {
      for (const [key, value] of Object.entries(node)) {
        if (typeof value === 'string' && HOOK_COMMAND_KEYS.has(key)) found.push(value)
        else walk(value)
      }
    }
  }
  walk(tree)
  return found
}

/** Real path of `file`, or null when it does not resolve. */
function realPathOrNull(file) {
  try {
    return fs.realpathSync.native(file)
  } catch {
    return null
  }
}

/** Whether `file` resolves, through a junction, a symlink or another spelling, to this checkout's bundle. */
function isThisBundle(file) {
  const bundle = realPathOrNull(bundlePath)
  const target = bundle === null ? null : realPathOrNull(file)
  return target !== null && normalizedPath(target) === normalizedPath(bundle)
}

/** limit: a shim is a few lines of shell; revisit-when a shim script legitimately exceeds 16 KB. */
const SHIM_MAX_BYTES = 16 * 1024

/** Whether `file` is this checkout's bundle, or a small script (a shim) whose text names that bundle. */
function runsThisBundle(file) {
  if (isThisBundle(file)) return true
  try {
    if (fs.statSync(file).size > SHIM_MAX_BYTES) return false
    return normalizedPath(fs.readFileSync(file, 'utf8')).includes(normalizedPath(bundlePath))
  } catch {
    return false
  }
}

const INTERPRETER_NAME = /^(node|nodejs|bun|deno|sh|bash|dash|zsh|python3?|pwsh|powershell)(\.exe)?$/i

/** The tokens of a hook command, quote-aware, minus its first token when that is an interpreter. */
function hookCommandTokens(command) {
  const tokens = []
  let leading = true
  for (const match of command.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) {
    const token = match[1] ?? match[2] ?? match[3]
    const interpreter = leading && INTERPRETER_NAME.test(normalizedPath(token).split('/').pop())
    leading = false
    if (!interpreter) tokens.push(token)
  }
  return tokens
}

/** The absolute token-goat paths a hook command names as its script operands; a quoted path may hold spaces. */
export function hookCommandPaths(command) {
  return hookCommandTokens(command).filter((token) => path.isAbsolute(token) && normalizedPath(token).includes('token-goat'))
}

/** 'here' when a hook command runs this bundle, 'elsewhere' for another token-goat command, else 'absent'. */
function hookEntryState(file) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return 'absent'
  }
  const commands = hookCommandTexts(text)
  const texts = commands.map(normalizedPath)
  if (texts.some((command) => command.includes(normalizedPath(bundlePath)))) return 'here'
  if (commands.some((command) => hookCommandPaths(command).some((entry) => runsThisBundle(entry)))) return 'here'
  const elsewhere = commands.some((command) => hookCommandTokens(command).some((token) => normalizedPath(token).includes('token-goat')))
  return elsewhere ? 'elsewhere' : 'absent'
}

/** The token-goat entry paths a host file's hook commands name, other than this checkout's bundle or a shim of it: another install's. */
function hookElsewherePaths(file) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return []
  }
  return hookCommandTexts(text).flatMap(hookCommandPaths).filter((entry) => !runsThisBundle(entry))
}

/** `--dev` for an install step writing to `file`, only when that file's entry already names this checkout: the gap a sync repairs. */
function devFlagFor(file) {
  return hookEntryState(file) === 'here' ? ['--dev'] : []
}

/** `--dev` for doctor --repair, which repairs every host: only when some entry names this checkout and none names another path. */
function doctorDevFlag() {
  const states = Object.values(hostConfigFiles()).map(hookEntryState)
  return states.includes('here') && !states.includes('elsewhere') ? ['--dev'] : []
}

/** `$COPILOT_HOME` when not blank, else `~/.copilot`: `copilotCliUserRoot` in src/copilot_home.ts. */
function copilotUserHooksDir() {
  const override = process.env.COPILOT_HOME
  return path.join(override && override.trim() !== '' ? path.resolve(override) : path.join(os.homedir(), '.copilot'), 'hooks')
}

/** Deadline in ms per git probe: TG_POST_MERGE_GIT_PROBE_TIMEOUT_MS if a positive integer, else 15 s. */
export function gitProbeTimeoutMs(env = process.env) {
  return deadlineMs(env, 'TG_POST_MERGE_GIT_PROBE_TIMEOUT_MS', 15_000)
}

// POSIX: a watcher kills the probe group once its parent is gone; exec, so a signal end reaches the caller.
const GIT_PROBE_WRAPPER =
  'parent=$1; shift; ( while kill -0 "$parent" 2>/dev/null && kill -0 "$$" 2>/dev/null; do sleep 0.1 || sleep 1; done; ' +
  'kill -0 "$parent" 2>/dev/null || kill -KILL 0 ) </dev/null >/dev/null 2>&1 & exec "$@"'
// Bounded git probe: POSIX git leads its own group, so a timeout ends its children; win32 keeps plain spawn.
export function runGitProbe(executable, args, cwd) {
  const grouped = process.platform !== 'win32'
  const command = grouped ? '/bin/sh' : executable
  const argv = grouped ? ['-c', GIT_PROBE_WRAPPER, 'sh', String(process.pid), executable, ...args] : args
  const result = spawnSync(command, argv, {
    cwd,
    encoding: 'utf8',
    timeout: gitProbeTimeoutMs(),
    killSignal: 'SIGKILL',
    // owner: this probe; dies when git exits or the timeout below SIGKILLs its process group.
    detached: grouped,
  })
  if (grouped && result.error?.code === 'ETIMEDOUT' && Number.isInteger(result.pid) && result.pid > 1) {
    try {
      process.kill(-result.pid, 'SIGKILL')
    } catch {
      // Best-effort cleanup: every kill error is ignored so it never turns a probe failure into a throw.
    }
  }
  return result
}

function gitChangedFiles() {
  const executable = gitExecutable(projectRoot)
  if (executable === null) return unknownChangedFiles('git was not found on PATH')
  const diff = runGitProbe(executable, ['diff-tree', '-r', '--name-only', '--no-commit-id', 'ORIG_HEAD', 'HEAD'], projectRoot)
  if (diff.status === 0) return diff.stdout.split(/\r?\n/).filter(Boolean)
  return unknownChangedFiles(probeFailure(diff))
}

/** Says why the changed-file list is unknown; the caller reads null as "the lock may have changed". */
function unknownChangedFiles(why) {
  console.log(
    `[token-goat post-merge] Could not list the files this pull changed (${why}), so the dependency step runs as if package-lock.json changed.`,
  )
  return null
}

/** The first stderr line of a failed probe, or its spawn error, bounded to 200 characters. */
function probeFailure(res) {
  const firstLine = String(res.stderr ?? '').trim().split(/\r?\n/)[0]
  return (res.error?.message || firstLine || `exit ${res.status}`).slice(0, 200)
}

/** True when `cwd` is a linked worktree rather than the main checkout: a linked worktree's git dir is `.git/worktrees/<name>`, apart from the common dir every checkout of the repository shares. */
function isLinkedWorktree(cwd) {
  const executable = gitExecutable(cwd)
  // null: git cannot answer, so this is not provably the main checkout.
  if (executable === null) return null
  const res = runGitProbe(executable, ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'], cwd)
  if (res.status !== 0 || !res.stdout) return null
  const [gitDir, commonDir] = res.stdout.split(/\r?\n/).filter(Boolean)
  if (!gitDir || !commonDir) return null
  return path.resolve(gitDir) !== path.resolve(commonDir)
}

/** Deadline for `npm root -g`: `TG_POST_MERGE_NPM_ROOT_TIMEOUT_MS` when a positive integer, else 20 s. */
export function npmRootTimeoutMs(env = process.env) {
  return deadlineMs(env, 'TG_POST_MERGE_NPM_ROOT_TIMEOUT_MS', 20_000)
}

/** Positive-integer ms from `env[name]`, else `fallbackMs`; shared by every post-merge deadline. */
function deadlineMs(env, name, fallbackMs) {
  const ms = Number(env[name])
  // Above 2^31-1 ms Node sets a timer to 1 ms, so such a bound falls back to the default.
  return Number.isInteger(ms) && ms > 0 && ms <= 2147483647 ? ms : fallbackMs
}

/** Global token-goat dir from `npm root -g`: no dir is missing evidence, not a verdict; bounded in time. */
function globalInstallDir() {
  const NPM_ROOT_TIMEOUT_MS = npmRootTimeoutMs()
  const launch = npmLaunch(['root', '-g'])
  if (launch === null) return { dir: null, reason: '`npm root -g` could not run because npm-cli.js was not found' }
  const res = spawnSync(launch.cmd, launch.args, { cwd: projectRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: NPM_ROOT_TIMEOUT_MS, killSignal: 'SIGKILL' })
  if (res.error && res.error.code === 'ETIMEDOUT') {
    return { dir: null, reason: `\`npm root -g\` did not answer within ${NPM_ROOT_TIMEOUT_MS / 1000} s` }
  }
  if (res.status !== 0 || typeof res.stdout !== 'string') {
    return { dir: null, reason: `\`npm root -g\` failed (${res.error ? res.error.message : `exit ${res.status}`})` }
  }
  const root = res.stdout.trim()
  if (!root) return { dir: null, reason: '`npm root -g` printed nothing' }
  try {
    const dir = fs.realpathSync.native(path.join(root, 'token-goat'))
    return { dir, entry: path.join(root, 'token-goat', 'dist', 'token-goat.mjs') }
  } catch {
    return { dir: null, reason: `no global token-goat package under ${root}` }
  }
}

/** Whether this checkout is the install the hooks run: `{ other, reason }`, with `other` the global install directory when it is somewhere else (build only) and null when the full sync should run, `reason` saying why. TG_POST_MERGE_SYNC=1 forces the full sync without asking npm. Both sides go through realpath, and compare case-folded on Windows, where one directory has several spellings. */
export function chooseInstallDecision({ force = false, found, checkoutRoot = projectRoot, hookStates = [], otherEntry = null, windows = isWin }) {
  const fold = (value) => windows ? value.toLowerCase() : value
  const here = realPathOrNull(checkoutRoot)
  const globalDir = found.dir === null ? null : realPathOrNull(found.dir)
  const sameInstall = here !== null && globalDir !== null && fold(globalDir) === fold(here)
  if (force) return { other: null, reason: 'TG_POST_MERGE_SYNC=1 forces it', sameInstall }
  if (hookStates.includes('here') && !hookStates.includes('elsewhere')) {
    return { other: null, reason: 'configured token-goat hooks run this checkout', sameInstall }
  }
  // npm names no install, but a hook names another one whose entry exists: build only, since a sync would rewrite its hooks.
  if (found.dir === null && otherEntry !== null) {
    return { other: otherEntry, reason: `the hooks run another install at ${otherEntry}, and npm root -g names no active install`, sameInstall }
  }
  if (found.dir === null) return { other: null, reason: `${found.reason}, so nothing says another install is active`, sameInstall }
  if (here === null) {
    return { other: null, reason: 'this checkout\'s own path does not resolve, so nothing says another install is active', sameInstall }
  }
  if (sameInstall) return { other: null, reason: 'the global token-goat is this checkout', sameInstall }
  return { other: found.dir, reason: `the global token-goat is ${found.dir}`, sameInstall }
}

function installDecision(found) {
  const files = Object.values(hostConfigFiles())
  return chooseInstallDecision({
    force: process.env.TG_POST_MERGE_SYNC === '1',
    found,
    hookStates: files.map(hookEntryState),
    otherEntry: files.flatMap(hookElsewherePaths).find((entry) => fs.existsSync(entry)) ?? null,
  })
}

function readPackageIdentity(root) {
  const file = path.join(root, 'package.json')
  const stat = fs.lstatSync(file)
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 1024 * 1024) throw new Error(`package manifest is not a bounded regular file: ${file}`)
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (parsed?.name !== 'token-goat' || typeof parsed.version !== 'string' || parsed.version.length === 0) {
    throw new Error(`package manifest is not token-goat with a version: ${file}`)
  }
  return { name: parsed.name, version: parsed.version }
}

function ensureNativeDirectory(root, directory) {
  const relative = path.relative(root, directory)
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error(`native directory escapes checkout: ${directory}`)
  let current = root
  for (const part of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, part)
    try {
      const stat = fs.lstatSync(current)
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`native path is not a real directory: ${current}`)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      fs.mkdirSync(current)
    }
  }
}

function inside(root, candidate) {
  const relative = path.relative(root, candidate)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

function selftestNativeHook(file) {
  const result = spawnSync(file, ['--selftest'], {
    encoding: 'utf8',
    timeout: 5000,
    killSignal: 'SIGKILL',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return result.error === undefined && result.status === 0
    ? { ok: true }
    : {
        ok: false,
        reason: result.error
          ? `${result.error.code ?? 'spawn error'}: ${result.error.message}`
          : `exit code ${String(result.status)}${result.signal ? ` (${result.signal})` : ''}`,
      }
}

export function makeBundleExecutable(file, platform = process.platform) {
  if (platform === 'win32') return
  const stat = fs.lstatSync(file)
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`bundle is not a regular file: ${file}`)
  fs.chmodSync(file, stat.mode | 0o111)
}

/** Restore a missing release binary from the same global package version. Returns an explicit outcome; post-merge treats every unavailable/error outcome as a warning because the Node hook remains the supported fallback. */
export function hydrateNativeHookClient({
  checkoutRoot = projectRoot,
  globalRoot,
  platform = process.platform,
  arch = process.arch,
  selftest = selftestNativeHook,
} = {}) {
  const target = `${platform}-${arch}`
  if (!NATIVE_TARGETS.has(target)) return { status: 'skipped', reason: `native hooks are unsupported on ${target}` }
  if (globalRoot === undefined || globalRoot === null || globalRoot === '') return { status: 'skipped', reason: 'no global token-goat package was found' }

  const exe = platform === 'win32' ? 'tg-hook.exe' : 'tg-hook'
  const destination = path.join(checkoutRoot, 'dist', 'native', target, exe)
  try {
    const existing = fs.lstatSync(destination)
    if (existing.isFile() && !existing.isSymbolicLink()) {
      if (platform !== 'win32') fs.chmodSync(destination, existing.mode | 0o111)
      const result = selftest(destination)
      return result?.ok
        ? { status: 'present', destination }
        : { status: 'failed', reason: `native client self-test failed: ${result?.reason ?? 'unknown failure'}` }
    }
    return { status: 'failed', reason: `destination is not a regular file: ${destination}` }
  } catch (error) {
    if (error?.code !== 'ENOENT') return { status: 'failed', reason: `${error.code ?? 'error'}: ${error.message}` }
  }

  let staging
  try {
    const checkout = readPackageIdentity(checkoutRoot)
    const global = readPackageIdentity(globalRoot)
    if (checkout.version !== global.version) {
      return { status: 'skipped', reason: `global version ${global.version} differs from checkout version ${checkout.version}` }
    }

    const source = path.join(globalRoot, 'dist', 'native', target, exe)
    const sourceStat = fs.lstatSync(source)
    if (sourceStat.isSymbolicLink() || !sourceStat.isFile()) throw new Error(`global native client is not a regular file: ${source}`)
    if (sourceStat.size > MAX_NATIVE_HOOK_BYTES) throw new Error(`global native client exceeds ${MAX_NATIVE_HOOK_BYTES} bytes: ${source}`)
    const realGlobal = fs.realpathSync.native(globalRoot)
    const realSource = fs.realpathSync.native(source)
    if (!inside(realGlobal, realSource)) throw new Error(`global native client escapes its package root: ${source}`)

    const directory = path.dirname(destination)
    ensureNativeDirectory(checkoutRoot, directory)
    staging = path.join(directory, `.${exe}.${process.pid}.${randomUUID()}.new`)
    fs.writeFileSync(staging, fs.readFileSync(source), { flag: 'wx', mode: 0o755 })
    fs.chmodSync(staging, 0o755)
    const result = selftest(staging)
    if (!result?.ok) throw new Error(`native client self-test failed: ${result?.reason ?? 'unknown failure'}`)
    try {
      fs.linkSync(staging, destination)
    } catch (error) {
      if (error?.code === 'EEXIST') return { status: 'present', destination }
      throw error
    }
    return { status: 'hydrated', destination, version: checkout.version }
  } catch (error) {
    return { status: 'failed', reason: `${error?.code ?? 'error'}: ${error.message}` }
  } finally {
    if (staging !== undefined) {
      try {
        fs.rmSync(staging, { force: true })
      } catch (error) {
        process.stderr.write(`[token-goat post-merge] Could not remove native staging file ${staging}: ${error.message}\n`)
      }
    }
  }
}

function readLockPackages(file) {
  try {
    const packages = JSON.parse(fs.readFileSync(file, 'utf8'))?.packages
    return packages !== null && typeof packages === 'object' ? packages : null
  } catch {
    return null
  }
}

/** Whether node_modules holds the install package-lock.json asks for, from the two files npm keeps: the lock and node_modules/.package-lock.json, which lists only what is on disk. They are not byte-equal after a clean install (the hidden lock has no root entry and leaves out optional packages of other platforms), so only what both must share is compared: every installed package is in the lock at the same version, and every non-optional package of the lock is installed. A missing or malformed file is a mismatch. `reason` names the first difference. A wrong "equal" leaves a tree broken after a failed install; a wrong "differs" costs one needless install on every pull. */
function installedLockMatch(root) {
  // A checkout that was never installed has no install to fall behind the lock; the build that follows says what is missing.
  if (!fs.existsSync(path.join(root, 'node_modules'))) return { matches: true, reason: '' }
  const lock = readLockPackages(path.join(root, 'package-lock.json'))
  if (lock === null) return { matches: false, reason: 'package-lock.json is missing or unreadable' }
  const hidden = readLockPackages(path.join(root, 'node_modules', '.package-lock.json'))
  if (hidden === null) return { matches: false, reason: 'node_modules/.package-lock.json is missing or unreadable' }
  for (const [key, entry] of Object.entries(hidden)) {
    if (!(key in lock)) return { matches: false, reason: `${key} is installed but not in package-lock.json` }
    if (entry?.version !== lock[key]?.version) return { matches: false, reason: `${key} is installed at ${entry?.version} but package-lock.json has ${lock[key]?.version}` }
  }
  for (const [key, entry] of Object.entries(lock)) {
    if (key !== '' && entry?.optional !== true && !(key in hidden)) return { matches: false, reason: `${key} is in package-lock.json but not installed` }
  }
  return { matches: true, reason: '' }
}

/** Where `node_modules` really lives when it is a symlink or junction resolving outside this checkout (a linked worktree sharing the main checkout's install), else null. lstat sees the link itself and realpath follows it; Node reports a Windows junction as a symbolic link to lstat, which `tests/post_merge_lock_and_links.test.ts` pins. */
function externalNodeModules() {
  const modules = path.join(projectRoot, 'node_modules')
  try {
    if (!fs.lstatSync(modules).isSymbolicLink()) return null
    const target = fs.realpathSync(modules)
    const rel = path.relative(fs.realpathSync(projectRoot), target)
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)) ? null : target
  } catch {
    return null
  }
}

/** `npm install` on npm 11.6.2 rewrites package-lock.json without its `libc` arrays, so the committed bytes (or the user's own uncommitted edit) are snapshotted before it and written back after it; not `git checkout`, which would discard an uncommitted edit. */
async function installKeepingLock() {
  const lockPath = path.join(projectRoot, 'package-lock.json')
  const before = fs.readFileSync(lockPath)
  const installed = await runNpmStep('Updating dependencies (package-lock.json changed)', ['install', '--prefer-offline'])
  const after = fs.existsSync(lockPath) ? fs.readFileSync(lockPath) : null
  if (after === null || !before.equals(after)) {
    writeFileAtomically(lockPath, before)
    console.log('[token-goat post-merge] npm install rewrote package-lock.json; restored the bytes it had before the install.')
  }
  return installed
}

async function main() {
  if (process.argv[2] === 'amend') {
    console.log('token-goat post-merge: skipped after an amend; the working tree did not change')
    process.exit(0)
  }
  const changed = gitChangedFiles()
  console.log('[token-goat post-merge] Synchronizing token-goat after git pull/merge...')

  // 1. Dependency update if lockfile changed
  const lockChanged = changed === null || changed.includes('package-lock.json')
  // A pull that did not change the lock still installs when an earlier pull's install failed and left node_modules behind the lock.
  const stale = lockChanged ? { matches: true, reason: '' } : installedLockMatch(projectRoot)
  if (lockChanged || !stale.matches) {
    const shared = externalNodeModules()
    if (shared !== null) {
      console.log(`[token-goat post-merge] Skipping npm install: node_modules is a link to ${shared}, outside this checkout, and an install here would change it for every checkout sharing it.`)
    } else {
      if (!lockChanged) console.log(`[token-goat post-merge] node_modules does not match package-lock.json (${stale.reason}); installing.`)
      if (!(await installKeepingLock())) {
        console.error('[token-goat post-merge] npm install failed; aborting build and synchronization.')
        process.exitCode = 1
        return
      }
    }
  }

  // 2. Build dist/token-goat.mjs
  const built = await runNpmStep('Building token-goat bundle', ['run', 'build'])
  if (!built || !fs.existsSync(bundlePath)) {
    console.error('[token-goat post-merge] Build failed; aborting daemon and shim reload.')
    process.exit(1)
  }
  try {
    makeBundleExecutable(bundlePath)
  } catch (error) {
    console.error(`[token-goat post-merge] Built bundle is not executable (${error.message}).`)
    process.exit(1)
  }

  const global = globalInstallDir()
  const native = hydrateNativeHookClient({ globalRoot: global.dir })
  if (native.status === 'hydrated') {
    console.log(`[token-goat post-merge] Restored native hook client ${native.version} at ${native.destination}.`)
  } else if (native.status === 'failed') {
    console.warn(`[token-goat post-merge] Could not restore the native hook client (${native.reason}); continuing with the Node hook fallback.`)
  } else if (native.status === 'present') {
    console.log('[token-goat post-merge] Native hook client is already present.')
  } else {
    console.log(`[token-goat post-merge] Native hook client hydration skipped: ${native.reason}.`)
  }

  const linked = isLinkedWorktree(projectRoot)
  if (linked === null) {
    console.log(
      '[token-goat post-merge] The git worktree probe failed, so this is not provably the main checkout: built the bundle only and left the install alone. Run `npm run sync` to sync on purpose.',
    )
    return
  }
  if (linked) {
    console.log(
      '[token-goat post-merge] Linked worktree: built the bundle only. The installed hooks, shims, worker and index belong to the main checkout, so run `npm run sync` there to move them to a new build.' + (process.env.TG_POST_MERGE_SYNC === '1' ? ' TG_POST_MERGE_SYNC=1 does not lift this stop.' : ''),
    )
    return
  }

  const decision = installDecision(global)
  if (decision.other !== null) {
    console.log(
      `[token-goat post-merge] Build only, not the active install: ${decision.reason}, so left the hooks, shims, worker, index and doctor alone. To make this checkout the active install, run \`npm install -g .\` here, then \`token-goat install\`; \`npm run sync\` keeps it current after that. To run the full sync anyway, set TG_POST_MERGE_SYNC=1.`,
    )
    return
  }
  console.log(`[token-goat post-merge] Full sync: ${decision.reason}.`)

  // Same install: install and doctor run through the global entry with --dev, so hooks name that path
  const installEntry = decision.sameInstall && global.entry ? global.entry : bundlePath
  const devFor = (file) => (decision.sameInstall ? ['--dev'] : devFlagFor(file))

  // 3. Stop resident hook servers (they will respawn with the new build on next hook call)
  await runStep('Stopping resident hook servers', nodeCmd, [bundlePath, 'hook-server', 'stop'])

  // 4. Restart worker daemon
  const workerStopped = await runStep('Restarting worker daemon', nodeCmd, [bundlePath, 'worker', 'stop'])
  const workerStarted = workerStopped && (await runStep('Starting worker daemon', nodeCmd, [bundlePath, 'worker', 'start']))

  // 5. Refresh shims and instructions across harnesses
  await runStep('Refreshing Claude Code hooks & shims', nodeCmd, [installEntry, 'install', ...devFor(hostConfigFiles().claudeUser)])
  // The other hosts are refreshed only where token-goat's shim already is: `install --codex` or `--copilot` on a machine without that host would create its config directory and wire hooks into a tool the user does not have.
  if (hasShim(copilotUserHooksDir())) {
    await runStep('Refreshing Copilot CLI user hooks & shims', nodeCmd, [installEntry, 'install', '--copilot', ...devFor(hostConfigFiles().copilotUser)])
  }
  if (hasShim(path.join(projectRoot, '.github', 'hooks'))) {
    await runStep('Refreshing Copilot CLI project hooks & shims', nodeCmd, [installEntry, 'install', '--copilot', '--local', ...devFor(hostConfigFiles().copilotProject)])
  }
  if (hasShim(codexHooksDir())) {
    await runStep('Refreshing Codex CLI hooks & shims', nodeCmd, [installEntry, 'install', '--codex', ...devFor(hostConfigFiles().codex)])
  }
  // --fast: the light index check, so a multi-GB index does not use the step's whole limit; it also skips the auto-reclaim of embeddings, which a typed `token-goat doctor --repair` still runs.
  await runStep('Running doctor repairs across configured harnesses', nodeCmd, [installEntry, 'doctor', '--repair', '--fast', ...(decision.sameInstall ? ['--dev'] : doctorDevFlag())])

  // 6. Prune and index
  await runStep('Pruning stale index entries', nodeCmd, [bundlePath, 'project', 'prune'])
  // A reindex past its bound is reported, not failed; a real error still fails the sync. With the worker just started, the embedding is left to it rather than waited for here.
  const indexArgs = workerStarted ? [bundlePath, 'index', '--defer-embed'] : [bundlePath, 'index']
  await runStep('Reindexing updated files', nodeCmd, indexArgs, { timeoutIsFailure: false })

  if (failedSteps.length > 0) {
    console.error(`[token-goat post-merge] Synchronization incomplete; failed steps: ${failedSteps.join(', ')}`)
    process.exitCode = 1
    return
  }
  if (incompleteSteps.length > 0) {
    console.log(`[token-goat post-merge] Synchronization finished, but ${incompleteSteps.join(', ')} did not finish. Run \`token-goat index\` to finish it.`)
    return
  }
  console.log('[token-goat post-merge] ✔️ Synchronization complete. Token-goat is up to date.')
}

if (isMainModule(import.meta.url)) {
  await main()
}

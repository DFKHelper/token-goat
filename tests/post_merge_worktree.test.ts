// scripts/post-merge.mjs runs after every pull, merge and rebase, and past the build it acts on the user's real home: hook-server stop, worker restart, install, doctor --repair, prune and index. Run from a linked worktree it re-pointed every installed hook at that worktree's dist and started a worker there, so a linked worktree must stop after the build. CAPTURE: the repositories are real (`git init`, `git commit`, `git worktree add`) and the script is the shipped one, copied beside a stub bundle that only records the arguments it was run with. The same holds for a checkout that is not the active install: with the global token-goat a registry copy, a pull in the checkout started a worker and a hook server from the checkout's dist while the hooks still ran the registry copy.
import { spawn, spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  chooseInstallDecision,
  endWindowsOwnedTree,
  PROCESS_TERMINATE_SCRIPT,
  drainWindowsOwnedTree,
  gitProbeTimeoutMs,
  killVerifiedSurvivors,
  npmRootTimeoutMs,
  selectSurvivors,
  selectWindowsOwnedTargets,
  shouldKillSurvivor,
} from '../scripts/post-merge.mjs'
import { codexHookScriptPath } from '../src/bridges/codex_install.js'
import { copilotCliScriptPath } from '../src/bridges/copilot_cli_install.js'
import { POST_MERGE_DOCTOR_DEV_ARGV } from './helpers/post_merge_argv.js'
import { killIfCommandLine } from './helpers/kill_if_command_line.js'
import { gitRepoWithCommit } from './helpers/git-repo.js'
import { tempDir } from './helpers/temp-config.js'

afterEach(() => {
  vi.restoreAllMocks()
})

const SCRIPT = path.resolve(__dirname, '..', 'scripts', 'post-merge.mjs')
const WINDOWS_POWERSHELL = path.win32.join(
  process.env.SystemRoot ?? 'C:\\Windows',
  'System32',
  'WindowsPowerShell',
  'v1.0',
  'powershell.exe',
)

function readProcessCreatedMs(pid: number): number {
  const result = spawnSync(
    WINDOWS_POWERSHELL,
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `([DateTimeOffset](Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}').CreationDate).ToUnixTimeMilliseconds()`,
    ],
    { encoding: 'utf8', timeout: 15_000, windowsHide: true },
  )
  expect(result.status, result.stderr).toBe(0)
  const createdMs = Number(result.stdout.trim())
  expect(Number.isSafeInteger(createdMs)).toBe(true)
  return createdMs
}

function runProcessTerminateScript(target: { pid: number; createdMs: number }) {
  return spawnSync(
    WINDOWS_POWERSHELL,
    ['-NoProfile', '-NonInteractive', '-Command', PROCESS_TERMINATE_SCRIPT],
    {
      encoding: 'utf8',
      input: JSON.stringify([target]),
      timeout: 15_000,
      windowsHide: true,
    },
  )
}

const STUB_BUILD = [
  "import fs from 'node:fs'",
  "fs.mkdirSync('dist', { recursive: true })",
  "fs.writeFileSync('dist/token-goat.mjs', \"import fs from 'node:fs'; const args = process.argv.slice(2); const delay = Number(process.env.TG_POST_MERGE_TEST_DELAY_MS); const indexDelay = Number(process.env.TG_POST_MERGE_TEST_INDEX_DELAY_MS); if (args[0] === 'index' && indexDelay > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, indexDelay); if (args[0] === 'index' && process.env.TG_POST_MERGE_TEST_INDEX_FAIL === '1') { process.stderr.write('index: database is locked'); process.exitCode = 1 } if (args[0] === 'doctor' && args[1] === '--repair' && delay > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay); fs.appendFileSync(process.env.TG_POST_MERGE_LOG, args.join(' ') + '\\\\n'); fs.appendFileSync(process.env.TG_POST_MERGE_LOG + '.entry', process.argv[1] + ' ' + args.join(' ') + '\\\\n'); if (args[0] === 'install' && !args.includes('--dev') && process.env.TG_POST_MERGE_TEST_REFUSE === '1') { process.stderr.write('refusing to register'); process.exitCode = 1 }\")",
  '',
].join('\n')

describe('post-merge Windows survivor selection', () => {
  it('excludes children of a recycled root PID and the post-merge process tree', () => {
    const rootPid = Math.max(process.pid, process.ppid) + 10_000
    const spawnedAtMs = 1_000
    const rootExitedAtMs = 2_000
    const originalChild = rootPid + 1
    const originalGrandchild = rootPid + 2
    const recycledChild = rootPid + 3
    const lateChild = rootPid + 4
    const createdBeforeParent = rootPid + 5
    const rows = [
      { pid: rootPid, ppid: 1, createdMs: rootExitedAtMs + 5 },
      { pid: recycledChild, ppid: rootPid, createdMs: rootExitedAtMs + 6 },
      { pid: originalChild, ppid: rootPid, createdMs: rootExitedAtMs - 100 },
      { pid: lateChild, ppid: rootPid, createdMs: rootExitedAtMs + 1 },
      { pid: originalGrandchild, ppid: originalChild, createdMs: rootExitedAtMs + 100 },
      { pid: createdBeforeParent, ppid: originalChild, createdMs: rootExitedAtMs - 101 },
      { pid: process.pid, ppid: rootPid, createdMs: rootExitedAtMs - 100 },
      { pid: process.ppid, ppid: originalChild, createdMs: rootExitedAtMs + 100 },
    ]

    expect(selectSurvivors(rows, rootPid, spawnedAtMs, rootExitedAtMs, true)).toEqual([
      { pid: originalChild, createdMs: rootExitedAtMs - 100 },
      { pid: originalGrandchild, createdMs: rootExitedAtMs + 100 },
    ])
  })

  it('keeps a direct child stamped one millisecond after the root exit', () => {
    // HAND-DERIVED: exit 5000, child 5001 picked by hand; expected kept, not taken from selectSurvivors
    const rootPid = 100
    const spawnedAtMs = 1000
    const rootExitedAtMs = 5000
    const rows = [{ pid: 200, ppid: rootPid, createdMs: rootExitedAtMs + 1 }]

    expect(selectSurvivors(rows, rootPid, spawnedAtMs, rootExitedAtMs, true)).toEqual([{ pid: 200, createdMs: 5001 }])
  })

  it('drops a direct child stamped past the exit tolerance', () => {
    // HAND-DERIVED: exit 5000 + 100 ms tolerance + 1 = 5101 picked by hand; expected dropped
    const rootPid = 100
    const spawnedAtMs = 1000
    const rootExitedAtMs = 5000
    const rows = [{ pid: 200, ppid: rootPid, createdMs: rootExitedAtMs + 100 + 1 }]

    expect(selectSurvivors(rows, rootPid, spawnedAtMs, rootExitedAtMs, true)).toEqual([])
  })

  it('drops a root row stamped at the exit ms and its children', () => {
    // HAND-DERIVED: root 100 stamped at exit 5000 is a reused pid, child 5050 follows it; expected [] by hand
    const rows = [{ pid: 100, ppid: 1, createdMs: 5000 }, { pid: 200, ppid: 100, createdMs: 5050 }]

    expect(selectSurvivors(rows, 100, 900, 5000)).toEqual([])
  })

  it('rejects pre-spawn children while retaining same-millisecond descendants', () => {
    const rootPid = Math.max(process.pid, process.ppid) + 10_000
    const spawnedAtMs = 1_000
    const rootExitedAtMs = 2_000
    const beforeSpawn = rootPid + 1
    const sameMillisecondChild = rootPid + 2
    const sameMillisecondGrandchild = rootPid + 3
    const laterDescendant = rootPid + 4
    const rows = [
      { pid: rootPid, ppid: process.ppid, createdMs: spawnedAtMs },
      { pid: beforeSpawn, ppid: rootPid, createdMs: spawnedAtMs - 1 },
      { pid: sameMillisecondChild, ppid: rootPid, createdMs: spawnedAtMs },
      { pid: sameMillisecondGrandchild, ppid: sameMillisecondChild, createdMs: spawnedAtMs },
      { pid: laterDescendant, ppid: sameMillisecondGrandchild, createdMs: spawnedAtMs + 1 },
    ]

    expect(selectSurvivors(rows, rootPid, spawnedAtMs, rootExitedAtMs, false)).toEqual([
      { pid: rootPid, createdMs: spawnedAtMs },
      { pid: sameMillisecondChild, createdMs: spawnedAtMs },
      { pid: sameMillisecondGrandchild, createdMs: spawnedAtMs },
      { pid: laterDescendant, createdMs: spawnedAtMs + 1 },
    ])
  })

  it('only kills the same readable process identity', () => {
    const target = { pid: 12345, createdMs: 2000 }

    expect(shouldKillSurvivor(target, null)).toBe(false)
    expect(shouldKillSurvivor(target, undefined)).toBe(false)
    expect(shouldKillSurvivor(target, { pid: target.pid, createdMs: target.createdMs + 5 })).toBe(false)
    expect(shouldKillSurvivor(target, { pid: target.pid, createdMs: Number.NaN })).toBe(false)
    expect(shouldKillSurvivor({ pid: target.pid, createdMs: Number.NaN }, target)).toBe(false)
    expect(shouldKillSurvivor(target, target)).toBe(true)
    expect(shouldKillSurvivor(target, target, new Set([target.pid]))).toBe(false)
  })

  it('skips a recycled PID between survivor selection and termination', () => {
    const rootPid = Math.max(process.pid, process.ppid) + 10_000
    const spawnedAtMs = 1_000
    const recycledPid = rootPid + 1
    const absentPid = rootPid + 2
    const currentPid = rootPid + 3
    const targets = selectSurvivors(
      [
        { pid: rootPid, ppid: process.ppid, createdMs: spawnedAtMs },
        { pid: recycledPid, ppid: rootPid, createdMs: spawnedAtMs + 1 },
        { pid: absentPid, ppid: rootPid, createdMs: spawnedAtMs + 2 },
        { pid: currentPid, ppid: rootPid, createdMs: spawnedAtMs + 3 },
      ],
      rootPid,
      spawnedAtMs,
      spawnedAtMs + 100,
      false,
    )
    const [root, recycled, , currentSurvivor] = targets
    const currentByPid = new Map([
      [recycled.pid, { pid: recycled.pid, createdMs: recycled.createdMs + 5 }],
      [currentSurvivor.pid, currentSurvivor],
    ])
    const killFn = vi.fn()

    expect(
      killVerifiedSurvivors(
        targets,
        (pid) => currentByPid.get(pid),
        killFn,
        new Set([process.pid, process.ppid, root.pid]),
      ),
    ).toEqual([currentSurvivor])
    expect(killFn).toHaveBeenCalledOnce()
    expect(killFn).toHaveBeenCalledWith([currentSurvivor])
  })

  it('kills a child that appears after its owned parent vanished, then converges', () => {
    const rootPid = Math.max(process.pid, process.ppid) + 10_000
    const firstChildPid = rootPid + 1
    const lateChildPid = rootPid + 2
    const snapshots = [
      [
        { pid: rootPid, ppid: process.ppid, createdMs: 100 },
        { pid: firstChildPid, ppid: rootPid, createdMs: 110 },
      ],
      [{ pid: lateChildPid, ppid: firstChildPid, createdMs: 180 }],
      [],
    ]
    const snapshotFn = vi.fn(() => snapshots.shift() ?? [])
    const killBatches: Array<Array<{ pid: number; createdMs: number }>> = []
    const killBatchFn = vi.fn((targets: readonly { pid: number; createdMs: number }[]) => {
      killBatches.push([...targets])
      return targets.map((target) => ({ ...target, verified: true, cutoffMs: 200 }))
    })

    const result = endWindowsOwnedTree(rootPid, 100, 150, {
      snapshotFn,
      killBatchFn,
    })

    expect(result).toEqual({ status: 'converged', passes: 3 })
    expect(snapshotFn).toHaveBeenCalledTimes(3)
    expect(killBatches).toEqual([
      [
        { pid: rootPid, createdMs: 100 },
        { pid: firstChildPid, createdMs: 110 },
      ],
      [{ pid: lateChildPid, createdMs: 180 }],
    ])
  })

  it('uses the parent cutoff before a slow batch can claim a recycled child', () => {
    const rootPid = Math.max(process.pid, process.ppid) + 10_000
    const parentPid = rootPid + 1
    const laterTargetPid = rootPid + 2
    const recycledChildPid = rootPid + 3
    const parentCutoffMs = 200
    const batchEndMs = 300
    const snapshots = [
      [
        { pid: parentPid, ppid: rootPid, createdMs: 110 },
        { pid: laterTargetPid, ppid: parentPid, createdMs: 120 },
      ],
      [],
    ]
    const snapshotFn = vi.fn(() => snapshots.shift() ?? [])
    let laterTargetSawChild = false
    const killBatchFn = vi.fn((targets: readonly { pid: number; createdMs: number }[]) => {
      const cutoffs: Array<{ pid: number; createdMs: number; verified: boolean; cutoffMs: number }> = []
      for (const target of targets) {
        if (target.pid === parentPid) {
          snapshots[0] = [
            { pid: recycledChildPid, ppid: parentPid, createdMs: parentCutoffMs + 1 },
          ]
        } else if (snapshots[0]?.length === 1) {
          laterTargetSawChild = true
        }
        cutoffs.push({
          pid: target.pid,
          createdMs: target.createdMs,
          verified: true,
          cutoffMs: target.pid === parentPid ? parentCutoffMs : batchEndMs,
        })
      }
      return cutoffs
    })

    const result = drainWindowsOwnedTree(rootPid, 100, 150, {
      snapshotFn,
      killBatchFn,
    })

    expect(laterTargetSawChild).toBe(true)
    expect(killBatchFn).toHaveBeenCalledOnce()
    expect(killBatchFn).toHaveBeenCalledWith([
      { pid: parentPid, createdMs: 110 },
      { pid: laterTargetPid, createdMs: 120 },
    ])
    expect(snapshotFn).toHaveBeenCalledTimes(2)
    expect(result).toEqual({ status: 'converged', passes: 2 })
  })

  it('continues after a handle-verified target exits and kills its later child', () => {
    const rootPid = Math.max(process.pid, process.ppid) + 10_000
    const parentPid = rootPid + 1
    const firstChildPid = rootPid + 2
    const lateChildPid = rootPid + 3
    const snapshots = [
      [
        { pid: parentPid, ppid: rootPid, createdMs: 110 },
        { pid: firstChildPid, ppid: parentPid, createdMs: 120 },
      ],
      [{ pid: lateChildPid, ppid: parentPid, createdMs: 180 }],
      [],
    ]
    let exitedTargetPid: number | undefined
    let snapshotCount = 0
    const snapshotFn = vi.fn(() => {
      const snapshot = snapshots.shift() ?? []
      if (++snapshotCount === 1) exitedTargetPid = parentPid
      return snapshot
    })
    const killBatches: Array<Array<{ pid: number; createdMs: number }>> = []
    const runWindowsPowerShellFn = vi.fn(
      (script: string, targets: readonly { pid: number; createdMs: number }[] = []) => {
        expect(script).toBe(PROCESS_TERMINATE_SCRIPT)
        killBatches.push([...targets])
        return {
          status: 0,
          stdout: targets
            .map((target) =>
              JSON.stringify({
                pid: target.pid,
                createdMs: target.createdMs,
                verified: true,
                cutoffMs: target.pid === exitedTargetPid ? 200 : 300,
              }),
            )
            .join('\n'),
          stderr: '',
        }
      },
    )

    const result = endWindowsOwnedTree(rootPid, 100, 150, {
      snapshotFn,
      runWindowsPowerShellFn,
    })

    expect(exitedTargetPid).toBe(parentPid)
    expect(result).toEqual({ status: 'converged', passes: 3 })
    expect(killBatches).toEqual([
      [
        { pid: parentPid, createdMs: 110 },
        { pid: firstChildPid, createdMs: 120 },
      ],
      [{ pid: lateChildPid, createdMs: 180 }],
    ])
    expect(snapshotFn).toHaveBeenCalledTimes(3)
    expect(runWindowsPowerShellFn).toHaveBeenCalledTimes(2)
  })

  it('does not claim a child after OpenProcess fails for a recycled parent PID', () => {
    const rootPid = Math.max(process.pid, process.ppid) + 10_000
    const parentPid = rootPid + 1
    const recycledChildPid = rootPid + 2
    const snapshots = [
      [{ pid: parentPid, ppid: rootPid, createdMs: 110 }],
      [{ pid: recycledChildPid, ppid: parentPid, createdMs: 190 }],
    ]
    const snapshotFn = vi.fn(() => snapshots.shift() ?? [])
    const killBatches: Array<Array<{ pid: number; createdMs: number }>> = []
    const runWindowsPowerShellFn = vi.fn(
      (script: string, targets: readonly { pid: number; createdMs: number }[] = []) => {
        expect(script).toBe(PROCESS_TERMINATE_SCRIPT)
        killBatches.push([...targets])
        return {
          status: 0,
          stdout: targets
            .map((target) => JSON.stringify({ ...target, verified: false, cutoffMs: -1 }))
            .join('\n'),
          stderr: '',
        }
      },
    )

    const result = endWindowsOwnedTree(rootPid, 100, 150, {
      snapshotFn,
      runWindowsPowerShellFn,
    })

    expect(result).toEqual({ status: 'converged', passes: 2 })
    expect(snapshotFn).toHaveBeenCalledTimes(2)
    expect(runWindowsPowerShellFn).toHaveBeenCalledOnce()
    expect(killBatches).toEqual([[{ pid: parentPid, createdMs: 110 }]])
  })

  it('does not seed a reused live root PID after root verification fails', () => {
    const rootPid = Math.max(process.pid, process.ppid) + 10_000
    const recycledChildPid = rootPid + 1
    const snapshots = [
      [{ pid: rootPid, ppid: process.ppid, createdMs: 110 }],
      [
        { pid: rootPid, ppid: process.ppid, createdMs: 190 },
        { pid: recycledChildPid, ppid: rootPid, createdMs: 200 },
      ],
    ]
    const snapshotFn = vi.fn(() => snapshots.shift() ?? [])
    const killBatches: Array<Array<{ pid: number; createdMs: number }>> = []
    const runWindowsPowerShellFn = vi.fn(
      (script: string, targets: readonly { pid: number; createdMs: number }[] = []) => {
        expect(script).toBe(PROCESS_TERMINATE_SCRIPT)
        killBatches.push([...targets])
        return {
          status: 0,
          stdout: targets
            .map((target) => JSON.stringify({ ...target, verified: false, cutoffMs: -1 }))
            .join('\n'),
          stderr: '',
        }
      },
    )

    const result = endWindowsOwnedTree(rootPid, 100, 250, {
      snapshotFn,
      runWindowsPowerShellFn,
    })

    expect(result).toEqual({ status: 'converged', passes: 2 })
    expect(snapshotFn).toHaveBeenCalledTimes(2)
    expect(runWindowsPowerShellFn).toHaveBeenCalledOnce()
    expect(killBatches).toEqual([[{ pid: rootPid, createdMs: 110 }]])
  })
  it('does not kill a recycled owned PID or its child', () => {
    const rootPid = Math.max(process.pid, process.ppid) + 10_000
    const firstChildPid = rootPid + 1
    const recycledChildPid = rootPid + 2
    const snapshots = [
      [
        { pid: rootPid, ppid: process.ppid, createdMs: 100 },
        { pid: firstChildPid, ppid: rootPid, createdMs: 110 },
      ],
      [
        { pid: firstChildPid, ppid: 1, createdMs: 201 },
        { pid: recycledChildPid, ppid: firstChildPid, createdMs: 202 },
      ],
    ]
    const snapshotFn = vi.fn(() => snapshots.shift() ?? [])
    const killBatchFn = vi.fn((targets: readonly { pid: number; createdMs: number }[]) =>
      targets.map((target) => ({ ...target, verified: true, cutoffMs: 200 })),
    )

    const result = endWindowsOwnedTree(rootPid, 100, 150, {
      snapshotFn,
      killBatchFn,
    })

    expect(result).toEqual({ status: 'converged', passes: 2 })
    expect(snapshotFn).toHaveBeenCalledTimes(2)
    expect(killBatchFn).toHaveBeenCalledOnce()
    expect(killBatchFn).toHaveBeenCalledWith([
      { pid: rootPid, createdMs: 100 },
      { pid: firstChildPid, createdMs: 110 },
    ])
  })
})

describe('post-merge Windows process termination', () => {
  it.skipIf(process.platform !== 'win32')(
    'terminates a live process when its retained handle creation time matches',
    { timeout: 30_000 },
    async () => {
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        stdio: 'ignore',
        windowsHide: true,
      })
      if (child.pid === undefined) throw new Error('sleeper process did not start')
      const pid = child.pid

      try {
        const createdMs = readProcessCreatedMs(pid)
        const result = runProcessTerminateScript({ pid, createdMs })
        expect(result.error).toBeUndefined()
        expect(result.status, result.stderr).toBe(0)
        const row = JSON.parse(result.stdout.trim())
        expect(row).toEqual({
          pid,
          createdMs,
          verified: true,
          cutoffMs: expect.any(Number),
        })
        expect(row.cutoffMs).toBeGreaterThanOrEqual(0)
        expect(await waitForProcessGone(pid, 5_000)).toBeDefined()
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
        await waitForProcessGone(pid, 5_000)
      }
    },
  )

  it.skipIf(process.platform !== 'win32')(
    'returns an unverified result when a target is absent before OpenProcess',
    { timeout: 30_000 },
    () => {
      const pid = 99_999_999
      const createdMs = 1000
      const result = runProcessTerminateScript({ pid, createdMs })

      expect(result.error).toBeUndefined()
      expect(result.status, result.stderr).toBe(0)
      const row = JSON.parse(result.stdout.trim())
      expect(row).toEqual({ pid, createdMs, verified: false, cutoffMs: -1 })
    },
  )

  it.skipIf(process.platform !== 'win32')(
    'leaves a live process untouched when its retained handle creation time mismatches',
    { timeout: 30_000 },
    async () => {
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        stdio: 'ignore',
        windowsHide: true,
      })
      if (child.pid === undefined) throw new Error('sleeper process did not start')
      const pid = child.pid

      try {
        const createdMs = readProcessCreatedMs(pid)
        const result = runProcessTerminateScript({ pid, createdMs: createdMs - 1 })
        expect(result.error).toBeUndefined()
        expect(result.status, result.stderr).toBe(0)
        expect(JSON.parse(result.stdout.trim())).toEqual({
          pid,
          createdMs: createdMs - 1,
          verified: false,
          cutoffMs: -1,
        })
        expect(await waitForProcessGone(pid, 100)).toBeUndefined()
        expect(() => process.kill(pid, 0)).not.toThrow()
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
        await waitForProcessGone(pid, 5_000)
      }
    },
  )
})

/** A completed pull: ORIG_HEAD at the pre-merge commit, so the changed-file diff is known (here empty), not a failed probe. */
function stageCheckout(root: string): void {
  stageScript(root)
  const res = spawnSync('git', ['update-ref', 'ORIG_HEAD', 'HEAD'], { cwd: root, encoding: 'utf8' })
  expect(res.status, res.stderr).toBe(0)
}

/** Gives `root` the shipped script plus a package.json whose build writes the recording stub bundle, with no completed pull. */
function stageScript(root: string): void {
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true })
  fs.copyFileSync(SCRIPT, path.join(root, 'scripts', 'post-merge.mjs'))
  fs.copyFileSync(path.join(path.dirname(SCRIPT), 'atomic-write.mjs'), path.join(root, 'scripts', 'atomic-write.mjs'))
  fs.copyFileSync(path.join(path.dirname(SCRIPT), 'dependabot-body.mjs'), path.join(root, 'scripts', 'dependabot-body.mjs'))
  fs.copyFileSync(path.join(path.dirname(SCRIPT), 'git-executable.mjs'), path.join(root, 'scripts', 'git-executable.mjs'))
  fs.copyFileSync(path.join(path.dirname(SCRIPT), 'is-main-module.mjs'), path.join(root, 'scripts', 'is-main-module.mjs'))
  fs.writeFileSync(path.join(root, 'build.mjs'), STUB_BUILD)
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'stub', private: true, scripts: { build: 'node build.mjs' } }))
}

/** Fresh home, CODEX_HOME and COPILOT_HOME, all apart from each other and from the real ones, so the script's host check never sees a developer's own Codex or Copilot install. */
function isolatedHosts(): {
  home: string
  codexHome: string
  copilotHome: string
  npmPrefix: string
  npmCache: string
  localAppData: string
  xdgConfigHome: string
  xdgCacheHome: string
  tokenGoatHome: string
} {
  const base = tempDir()
  return {
    home: path.join(base, 'home'),
    codexHome: path.join(base, 'codex'),
    copilotHome: path.join(base, 'copilot'),
    npmPrefix: path.join(base, 'npm-prefix'),
    npmCache: path.join(base, 'npm-cache'),
    localAppData: path.join(base, 'local-app-data'),
    xdgConfigHome: path.join(base, 'xdg-config'),
    xdgCacheHome: path.join(base, 'xdg-cache'),
    tokenGoatHome: path.join(base, 'token-goat-home'),
  }
}

/** HAND-DERIVED: a user-scope hook entry naming `bundle`; the shape is not captured from install output. */
function seedClaudeEntry(hosts: ReturnType<typeof isolatedHosts>, bundle: string, interpreter: string = process.execPath): void {
  const file = path.join(hosts.home, '.claude', 'settings.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const command = `"${interpreter}" "${bundle}"`
  fs.writeFileSync(file, JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command }] }] } }))
}

/** HAND-DERIVED: a Codex or Copilot hook entry naming the checkout bundle, in each file the host step reads; not captured. */
function seedHostEntries(hosts: ReturnType<typeof isolatedHosts>, main: string): void {
  const text = `"${process.execPath}" "${path.join(main, 'dist', 'token-goat.mjs')}"\n`
  const files = [
    path.join(hosts.codexHome, 'config.toml'),
    path.join(hosts.copilotHome, 'hooks', 'token-goat.json'),
    path.join(main, '.github', 'hooks', 'token-goat.json'),
  ]
  for (const file of files) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, text)
  }
}

/** The environment every spawn in this file runs under, `extra` last. `npm test` injects lowercase npm_config_* variables (prefix, cache, userconfig) that npm reads alongside the uppercase key set here, so every npm_config_* spelling is dropped first and the one that decides the global root is NPM_CONFIG_PREFIX. The npm cache is pinned too: npm writes its debug log under it, which would otherwise create a directory under the isolated HOME. */
function isolatedEnv(hosts: ReturnType<typeof isolatedHosts>, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of Object.keys(env)) if (key.toLowerCase().startsWith('npm_config_')) delete env[key]
  // A developer's exported override would force the full sync in every test; only a test's own `extra` may set it.
  for (const key of Object.keys(env)) if (key.toLowerCase() === 'tg_post_merge_sync') delete env[key]
  return {
    ...env,
    HOME: hosts.home,
    USERPROFILE: hosts.home,
    LOCALAPPDATA: hosts.localAppData,
    XDG_DATA_HOME: hosts.localAppData,
    XDG_CONFIG_HOME: hosts.xdgConfigHome,
    XDG_CACHE_HOME: hosts.xdgCacheHome,
    TOKEN_GOAT_HOME: hosts.tokenGoatHome,
    CODEX_HOME: hosts.codexHome,
    COPILOT_HOME: hosts.copilotHome,
    CLAUDE_CONFIG_DIR: path.join(hosts.home, '.claude'),
    NPM_CONFIG_PREFIX: hosts.npmPrefix,
    NPM_CONFIG_CACHE: hosts.npmCache,
    ...extra,
  }
}

function runPostMerge(root: string, log: string, hosts = isolatedHosts(), extra: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [path.join(root, 'scripts', 'post-merge.mjs')], {
    cwd: root,
    encoding: 'utf8',
    env: isolatedEnv(hosts, { TG_POST_MERGE_LOG: log, ...extra }),
  })
}

function spawnPostMerge(
  root: string,
  log: string,
  hosts: ReturnType<typeof isolatedHosts>,
  extra: NodeJS.ProcessEnv = {},
  signalBridge = false,
) {
  const script = path.join(root, 'scripts', 'post-merge.mjs')
  const args =
    signalBridge && process.platform === 'win32'
      ? [
          '-e',
          "const { pathToFileURL } = require('node:url'); process.stdin.on('data', (chunk) => process.emit(String(chunk).trim())); import(pathToFileURL(process.argv[1]).href)",
          script,
        ]
      : [script]
  const child = spawn(process.execPath, args, {
    cwd: root,
    env: isolatedEnv(hosts, { TG_POST_MERGE_LOG: log, ...extra }),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  child.stdin?.on('error', () => {})
  let stdout = ''
  let stderr = ''
  child.stdout?.setEncoding('utf8').on('data', (chunk) => {
    stdout += chunk
  })
  child.stderr?.setEncoding('utf8').on('data', (chunk) => {
    stderr += chunk
  })
  const closed = new Promise<{
    status: number | null
    signal: NodeJS.Signals | null
    stdout: string
    stderr: string
  }>((resolve) => {
    child.once('close', (status, signal) => resolve({ status, signal, stdout, stderr }))
  })
  return { child, closed }
}

async function waitForFile(file: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!fs.existsSync(file)) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${file}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

function within<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Process did not finish within ${timeoutMs}ms`)), timeoutMs)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

// Polls until the pid is gone; the enclosing test timeout bounds it unless a caller passes timeoutMs for a fixed live-window.
async function waitForProcessGone(pid: number, timeoutMs: number): Promise<NodeJS.ErrnoException | undefined> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0)
    } catch (error) {
      const processError = error as NodeJS.ErrnoException
      if (processError.code === 'ESRCH') return processError
      throw error
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  return undefined
}

// HAND-DERIVED: a POSIX git stub that starts a sleeping child and records its pid by rename, so a reader never sees a partial file.
function writeProbeFixture(): { dir: string; stub: string; probe: string; childPidFile: string } {
  const dir = tempDir()
  fs.mkdirSync(dir, { recursive: true })
  const childPidFile = path.join(dir, 'child.pid')
  const stub = path.join(dir, 'git')
  fs.writeFileSync(stub, `#!/bin/sh\nsleep 1000 &\necho $! > "${childPidFile}.tmp" && mv "${childPidFile}.tmp" "${childPidFile}"\nwait\n`, { mode: 0o755 })
  // The probe script is a separate process that calls runGitProbe, so the test can wait on its exit or signal it.
  const probe = path.join(dir, 'probe.mjs')
  fs.writeFileSync(probe, `import { runGitProbe } from ${JSON.stringify(pathToFileURL(SCRIPT).href)}\nrunGitProbe(process.argv[2], ['rev-parse'], process.argv[3])\n`)
  return { dir, stub, probe, childPidFile }
}

function fastNpmEnvironment(root: string): NodeJS.ProcessEnv {
  const bundleDir = path.join(root, 'dist')
  fs.mkdirSync(bundleDir, { recursive: true })
  fs.writeFileSync(
    path.join(bundleDir, 'token-goat.mjs'),
    [
      "import fs from 'node:fs'",
      "import { spawn } from 'node:child_process'",
      'const args = process.argv.slice(2)',
      "const hang = process.env.TG_POST_MERGE_TEST_HANG === '1'",
      "const exitsAfterSpawn = process.env.TG_POST_MERGE_TEST_EXIT_AFTER_SPAWN === '1'",
      "if (args[0] === 'doctor' && args[1] === '--repair' && (hang || exitsAfterSpawn)) {",
      '  const stepPidFile = process.env.TG_POST_MERGE_TEST_STEP_PID',
      '  if (stepPidFile) fs.writeFileSync(stepPidFile, String(process.pid))',
      "  const marker = process.env.TG_POST_MERGE_GRANDCHILD_MARKER ?? 'token-goat-post-merge-grandchild'",
      "  const stdio = process.env.TG_POST_MERGE_TEST_INHERIT_STDIO === '1' ? 'inherit' : 'ignore'",
      "  const detached = process.platform === 'win32' && process.env.TG_POST_MERGE_TEST_INHERIT_STDIO === '1'",
      "  const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 60000)', marker], { stdio, detached })",
      '  fs.writeFileSync(process.env.TG_POST_MERGE_GRANDCHILD_PID, String(sleeper.pid))',
      '  if (exitsAfterSpawn) process.exit(0)',
      '  await new Promise(() => {})',
      '}',
      "if (args[0] === 'worker' && args[1] === 'start' && process.env.TG_POST_MERGE_TEST_RESIDENT_PID) {",
      "  const marker = process.env.TG_POST_MERGE_TEST_RESIDENT_MARKER",
      "  const resident = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 60000)', marker], { stdio: 'ignore', detached: true })",
      '  resident.unref()',
      '  fs.writeFileSync(process.env.TG_POST_MERGE_TEST_RESIDENT_PID, String(resident.pid))',
      '}',
      "const indexDelayMs = Number(process.env.TG_POST_MERGE_TEST_INDEX_DELAY_MS)",
      "if (args[0] === 'index' && indexDelayMs > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, indexDelayMs)",
      "if (args[0] === 'worker' && args[1] === 'start' && process.env.TG_POST_MERGE_TEST_WORKER_START_FAIL === '1') {",
      "  process.stderr.write('worker: cannot start')",
      '  process.exitCode = 1',
      '}',
      "if (args[0] === 'index' && process.env.TG_POST_MERGE_TEST_INDEX_FAIL === '1') {",
      "  if (process.env.TG_POST_MERGE_TEST_INDEX_HOLD === '1') spawn(process.execPath, ['-e', 'setTimeout(() => {}, 8000)'], { stdio: 'inherit', detached: process.platform === 'win32' }).unref()",
      '  process.exit(1)',
      '}',
      "fs.appendFileSync(process.env.TG_POST_MERGE_LOG, args.join(' ') + '\\n')",
    ].join('\n'),
  )
  if (process.platform === 'win32') {
    const npmExecPath = path.join(root, 'npm-cli.js')
    fs.writeFileSync(npmExecPath, 'process.exitCode = 0\n')
    const npmExecPathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'npm_execpath') ?? 'npm_execpath'
    return { [npmExecPathKey]: npmExecPath }
  }
  const binDir = path.join(root, 'fast-npm-bin')
  fs.mkdirSync(binDir, { recursive: true })
  fs.writeFileSync(path.join(binDir, 'npm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') ?? 'PATH'
  return { [pathKey]: `${binDir}${path.delimiter}${process.env[pathKey] ?? ''}` }
}

/** Where npm puts global packages for this prefix, as npm itself says it (`npm root -g`), under the same isolated environment the script runs in, so the fixture does not restate npm's per-platform layout and never reads the developer's own npm configuration. */
function globalRoot(hosts: ReturnType<typeof isolatedHosts>): string {
  const res = spawnSync('npm root -g', { shell: true, encoding: 'utf8', cwd: tempDir(), env: isolatedEnv(hosts) })
  expect(res.status, res.stderr).toBe(0)
  return res.stdout.trim()
}

function writeShim(shimPath: string): void {
  fs.mkdirSync(path.dirname(shimPath), { recursive: true })
  fs.writeFileSync(shimPath, '// shim')
}

function loggedArgs(log: string): string[] {
  return fs.readFileSync(log, 'utf8').split(/\r?\n/).filter(Boolean)
}

describe('post-merge sync in a linked worktree', () => {
  it('builds but leaves the real install alone in a linked worktree, and syncs it from the main checkout', () => {
    const main = gitRepoWithCommit()
    const linked = path.join(tempDir(), 'linked')
    const added = spawnSync('git', ['worktree', 'add', '--detach', linked], { cwd: main, encoding: 'utf8' })
    expect(added.status, added.stderr).toBe(0)
    stageCheckout(main)
    stageCheckout(linked)

    const linkedLog = path.join(tempDir(), 'linked.log')
    const fromLinked = runPostMerge(linked, linkedLog)
    expect(fromLinked.status, fromLinked.stderr).toBe(0)
    expect(fs.existsSync(path.join(linked, 'dist', 'token-goat.mjs'))).toBe(true)
    expect(fromLinked.stdout).toContain('Linked worktree: built the bundle only.')
    expect(fs.existsSync(linkedLog)).toBe(false)

    const mainLog = path.join(tempDir(), 'main.log')
    const mainHosts = isolatedHosts()
    seedClaudeEntry(mainHosts, path.join(main, 'dist', 'token-goat.mjs'))
    const fromMain = runPostMerge(main, mainLog, mainHosts)
    expect(fromMain.status, fromMain.stderr).toBe(0)
    expect(fromMain.stdout).not.toContain('Linked worktree')
    expect(loggedArgs(mainLog)).toEqual(['hook-server stop', 'worker stop', 'worker start', 'install --dev', 'doctor --repair --fast --dev', 'project prune', 'index --defer-embed'])
  })

  it('TG_POST_MERGE_SYNC=1 does not lift the linked-worktree stop, and the message says so', () => {
    const main = gitRepoWithCommit()
    const linked = path.join(tempDir(), 'linked')
    const added = spawnSync('git', ['worktree', 'add', '--detach', linked], { cwd: main, encoding: 'utf8' })
    expect(added.status, added.stderr).toBe(0)
    stageCheckout(linked)
    const log = path.join(tempDir(), 'linked.log')
    const res = runPostMerge(linked, log, isolatedHosts(), { TG_POST_MERGE_SYNC: '1' })
    expect(res.status, res.stderr).toBe(0)
    expect(res.stdout).toContain('Linked worktree: built the bundle only.')
    expect(res.stdout).toContain('TG_POST_MERGE_SYNC=1 does not lift this stop.')
    expect(fs.existsSync(log), 'no step ran the bundle').toBe(false)
    expect(res.stdout).not.toContain('Full sync')
  })
})

describe('post-merge hook entries that reach this checkout', () => {
  /** A junction (or symlink) to `main`, and the bundle path through it: the spelling a hook command takes once its checkout is linked. */
  function bundleThroughLink(main: string): string {
    const link = path.join(tempDir(), 'checkout-link')
    fs.symlinkSync(main, link, 'junction')
    return path.join(link, 'dist', 'token-goat.mjs')
  }

  it('runs install and doctor through the global entry when the global token-goat is this checkout', () => {
    const main = gitRepoWithCommit()
    stageCheckout(main)
    const hosts = isolatedHosts()
    const globalPkg = path.join(globalRoot(hosts), 'token-goat')
    fs.mkdirSync(path.dirname(globalPkg), { recursive: true })
    fs.symlinkSync(main, globalPkg, 'junction')
    seedClaudeEntry(hosts, path.join(main, 'dist', 'token-goat.mjs'))
    const log = path.join(tempDir(), 'same-install.log')
    const res = runPostMerge(main, log, hosts)
    expect(res.status, res.stderr).toBe(0)
    expect(loggedArgs(log)).toEqual(['hook-server stop', 'worker stop', 'worker start', 'install --dev', 'doctor --repair --fast --dev', 'project prune', 'index --defer-embed'])
    const bundle = path.join(main, 'dist', 'token-goat.mjs')
    const globalEntry = path.join(globalPkg, 'dist', 'token-goat.mjs')
    expect(loggedArgs(`${log}.entry`)).toEqual([
      `${bundle} hook-server stop`,
      `${bundle} worker stop`,
      `${bundle} worker start`,
      `${globalEntry} install --dev`,
      `${globalEntry} doctor --repair --fast --dev`,
      `${bundle} project prune`,
      `${bundle} index --defer-embed`,
    ])
  })

  it('registers with --dev when the Claude Code settings entry reaches this checkout through a junction', () => {
    const main = gitRepoWithCommit()
    stageCheckout(main)
    const hosts = isolatedHosts()
    seedClaudeEntry(hosts, bundleThroughLink(main))
    const log = path.join(tempDir(), 'claude-link.log')
    const res = runPostMerge(main, log, hosts, { TG_POST_MERGE_TEST_REFUSE: '1' })
    expect(res.status, res.stderr).toBe(0)
    expect(loggedArgs(log)).toEqual(['hook-server stop', 'worker stop', 'worker start', 'install --dev', 'doctor --repair --fast --dev', 'project prune', 'index --defer-embed'])
  })

  it('refreshes Copilot CLI user hooks with --dev when its hooks file reaches this checkout through a junction', () => {
    const main = gitRepoWithCommit()
    stageCheckout(main)
    const hosts = isolatedHosts()
    const savedCopilot = process.env['COPILOT_HOME']
    process.env['COPILOT_HOME'] = hosts.copilotHome
    try {
      writeShim(copilotCliScriptPath())
    } finally {
      if (savedCopilot === undefined) delete process.env['COPILOT_HOME']
      else process.env['COPILOT_HOME'] = savedCopilot
    }
    const copilotFile = path.join(hosts.copilotHome, 'hooks', 'token-goat.json')
    fs.mkdirSync(path.dirname(copilotFile), { recursive: true })
    const command = `"${process.execPath}" "${bundleThroughLink(main)}"`
    fs.writeFileSync(copilotFile, JSON.stringify({ hooks: [{ type: 'command', command }] }))
    seedClaudeEntry(hosts, bundleThroughLink(main))
    const log = path.join(tempDir(), 'copilot-link.log')
    const res = runPostMerge(main, log, hosts, { TG_POST_MERGE_TEST_REFUSE: '1' })
    expect(res.status, res.stderr).toBe(0)
    expect(loggedArgs(log)).toEqual(['hook-server stop', 'worker stop', 'worker start', 'install --dev', 'install --copilot --dev', 'doctor --repair --fast --dev', 'project prune', 'index --defer-embed'])
  })

  it('builds only when npm root -g gives no answer and the hooks name an install whose entry file exists', () => {
    const main = gitRepoWithCommit()
    stageCheckout(main)
    const hosts = isolatedHosts()
    const other = path.join(tempDir(), 'other-install', 'dist', 'token-goat.mjs')
    fs.mkdirSync(path.dirname(other), { recursive: true })
    fs.writeFileSync(other, '// another install\n')
    seedClaudeEntry(hosts, other)
    const log = path.join(tempDir(), 'other-install.log')
    const res = runPostMerge(main, log, hosts, fastNpmEnvironment(main))
    expect(res.status, res.stderr).toBe(0)
    expect(res.stdout).toContain('Build only, not the active install')
    expect(res.stdout).toContain(`the hooks run another install at ${other}, and npm root -g names no active install`)
    expect(res.stdout).toContain('run `npm install -g .` here, then `token-goat install`')
    expect(res.stdout).not.toContain('Full sync')
    expect(fs.existsSync(log), 'no step ran').toBe(false)
  })

  it('names the install a hook runs, not an interpreter under a token-goat folder, and builds only', () => {
    const main = gitRepoWithCommit()
    stageCheckout(main)
    const hosts = isolatedHosts()
    const other = path.join(tempDir(), 'other-install', 'dist', 'token-goat.mjs')
    fs.mkdirSync(path.dirname(other), { recursive: true })
    fs.writeFileSync(other, '// another install\n')
    const fakeNode = path.join(tempDir(), 'token-goat-tools', 'node')
    fs.mkdirSync(path.dirname(fakeNode), { recursive: true })
    fs.writeFileSync(fakeNode, '// fake interpreter\n')
    seedClaudeEntry(hosts, other, fakeNode)
    const log = path.join(tempDir(), 'fake-interpreter.log')
    const res = runPostMerge(main, log, hosts, fastNpmEnvironment(main))
    expect(res.status, res.stderr).toBe(0)
    expect(res.stdout).toContain('Build only, not the active install')
    expect(res.stdout).toContain(`the hooks run another install at ${other}, and npm root -g names no active install`)
    expect(res.stdout).not.toContain(fakeNode)
    expect(fs.existsSync(log), 'no step ran').toBe(false)
  })

  it('keeps the full sync when the hook names a dangling token-goat path', () => {
    const main = gitRepoWithCommit()
    stageCheckout(main)
    const hosts = isolatedHosts()
    seedClaudeEntry(hosts, path.join(tempDir(), 'gone-install', 'dist', 'token-goat.mjs'))
    const log = path.join(tempDir(), 'dangling.log')
    const res = runPostMerge(main, log, hosts)
    expect(res.status, res.stderr).toBe(0)
    expect(res.stdout).toContain('Full sync')
    expect(res.stdout).not.toContain('another install at')
    expect(res.stdout).not.toContain('Build only')
    expect(loggedArgs(log)).toContain('install')
  })
})

describe('post-merge changed files and worktree probe that fail', () => {
  it('runs the dependency step and says why when the changed-file diff fails', () => {
    const root = gitRepoWithCommit()
    stageScript(root)
    fs.writeFileSync(path.join(root, 'package-lock.json'), '{}\n')
    const log = path.join(root, 'post-merge.log')
    const res = runPostMerge(root, log, isolatedHosts(), fastNpmEnvironment(root))
    expect(res.status, res.stderr).toBe(0)
    expect(res.stdout).toContain('Could not list the files this pull changed (')
    expect(res.stdout).toContain('Updating dependencies (package-lock.json changed)')
  })

  it('builds only and says the probe failed when the worktree probe fails', () => {
    const root = tempDir()
    stageScript(root)
    fs.writeFileSync(path.join(root, 'package-lock.json'), '{}\n')
    const log = path.join(root, 'post-merge.log')
    const res = runPostMerge(root, log, isolatedHosts(), fastNpmEnvironment(root))
    expect(res.status, res.stderr).toBe(0)
    expect(res.stdout).toContain('probe failed')
    expect(fs.existsSync(log)).toBe(false)
  })

  it('treats a successful empty diff as a known empty list and skips the dependency step', () => {
    const root = gitRepoWithCommit()
    stageCheckout(root)
    const log = path.join(root, 'post-merge.log')
    const res = runPostMerge(root, log, isolatedHosts(), fastNpmEnvironment(root))
    expect(res.status, res.stderr).toBe(0)
    expect(res.stdout).not.toContain('Could not list the files this pull changed')
    expect(res.stdout).not.toContain('Updating dependencies')
  })
})

describe('post-merge refresh of the Codex and Copilot hosts', () => {
  const BASE = ['hook-server stop', 'worker stop', 'worker start', 'install --dev']
  const TAIL = ['doctor --repair --fast --dev', 'project prune', 'index --defer-embed']

  /** Runs the script in a main checkout after `seed` placed shims where the product's own path functions say they belong, with CODEX_HOME and COPILOT_HOME set to the isolated directories. */
  function run(seed: (root: string) => void): string[] {
    const main = gitRepoWithCommit()
    stageCheckout(main)
    const hosts = isolatedHosts()
    seedClaudeEntry(hosts, path.join(main, 'dist', 'token-goat.mjs'))
    seedHostEntries(hosts, main)
    const saved = { codex: process.env['CODEX_HOME'], copilot: process.env['COPILOT_HOME'] }
    process.env['CODEX_HOME'] = hosts.codexHome
    process.env['COPILOT_HOME'] = hosts.copilotHome
    try {
      seed(main)
    } finally {
      for (const [key, value] of [['CODEX_HOME', saved.codex], ['COPILOT_HOME', saved.copilot]] as const) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
    const log = path.join(tempDir(), 'run.log')
    const res = runPostMerge(main, log, hosts)
    expect(res.status, res.stderr).toBe(0)
    return loggedArgs(log)
  }

  it('skips Codex and Copilot, creating nothing, when no host has a token-goat shim', () => {
    const hosts = isolatedHosts()
    const main = gitRepoWithCommit()
    stageCheckout(main)
    const log = path.join(tempDir(), 'none.log')
    const res = runPostMerge(main, log, hosts)
    expect(res.status, res.stderr).toBe(0)
    // No entry names this checkout, so the install and doctor steps pass no --dev.
    expect(loggedArgs(log)).toEqual(['hook-server stop', 'worker stop', 'worker start', 'install', 'doctor --repair --fast', 'project prune', 'index --defer-embed'])
    expect(res.stdout).not.toContain('Codex')
    expect(res.stdout).not.toContain('Copilot')
    for (const dir of [hosts.home, hosts.codexHome, hosts.copilotHome]) expect(fs.existsSync(dir), dir).toBe(false)
  })

  it('refreshes Codex only, at CODEX_HOME rather than ~/.codex, when its shim is there', () => {
    expect(run(() => writeShim(codexHookScriptPath()))).toEqual([...BASE, 'install --codex --dev', ...TAIL])
  })

  it('refreshes Copilot user scope only, at COPILOT_HOME, when its shim is there', () => {
    expect(run(() => writeShim(copilotCliScriptPath()))).toEqual([...BASE, 'install --copilot --dev', ...TAIL])
  })

  it('refreshes Copilot project scope only when the checkout carries the shim', () => {
    expect(run((root) => writeShim(copilotCliScriptPath({ local: true, projectRoot: root })))).toEqual([...BASE, 'install --copilot --local --dev', ...TAIL])
  })

  it('refreshes every host that has a shim, in the order the install steps are listed', () => {
    const args = run((root) => {
      writeShim(codexHookScriptPath())
      writeShim(copilotCliScriptPath())
      writeShim(copilotCliScriptPath({ local: true, projectRoot: root }))
    })
    expect(args).toEqual([...BASE, 'install --copilot --dev', 'install --copilot --local --dev', 'install --codex --dev', ...TAIL])
  })
})

describe('post-merge --dev follows the hook entry that names this checkout (stub bundle)', () => {
  const NO_DEV = ['hook-server stop', 'worker stop', 'worker start', 'install', 'doctor --repair --fast', 'project prune', 'index --defer-embed']
  const HERE_DEV = ['hook-server stop', 'worker stop', 'worker start', 'install --dev', POST_MERGE_DOCTOR_DEV_ARGV.join(' '), 'project prune', 'index --defer-embed']

  it('passes no --dev when no entry names this checkout', () => {
    const main = gitRepoWithCommit()
    stageCheckout(main)
    const log = path.join(tempDir(), 'absent.log')
    const res = runPostMerge(main, log, isolatedHosts())
    expect(res.status, res.stderr).toBe(0)
    expect(loggedArgs(log)).toEqual(NO_DEV)
  })

  it('passes no --dev when the user entry names another checkout', () => {
    const main = gitRepoWithCommit()
    stageCheckout(main)
    const hosts = isolatedHosts()
    seedClaudeEntry(hosts, path.join(tempDir(), 'other', 'dist', 'token-goat.mjs'))
    const log = path.join(tempDir(), 'elsewhere.log')
    const res = runPostMerge(main, log, hosts)
    expect(res.status, res.stderr).toBe(0)
    expect(loggedArgs(log)).toEqual(NO_DEV)
  })

  it('no entry and a refused plain install: the sync is incomplete and no step gets --dev', () => {
    const main = gitRepoWithCommit()
    stageCheckout(main)
    const log = path.join(tempDir(), 'refused.log')
    const res = runPostMerge(main, log, isolatedHosts(), { TG_POST_MERGE_TEST_REFUSE: '1' })
    expect(res.status, res.stderr).toBe(1)
    expect(res.stderr).toContain('Synchronization incomplete; failed steps:')
    expect(loggedArgs(log)).toEqual(NO_DEV)
  })

  it('a project hook gap under an entry naming this checkout: the doctor repair carries --dev', () => {
    const main = gitRepoWithCommit()
    stageCheckout(main)
    const hosts = isolatedHosts()
    seedClaudeEntry(hosts, path.join(main, 'dist', 'token-goat.mjs'))
    const log = path.join(tempDir(), 'here.log')
    const res = runPostMerge(main, log, hosts)
    expect(res.status, res.stderr).toBe(0)
    expect(loggedArgs(log)).toEqual(HERE_DEV)
  })

  // HAND-DERIVED: env-only layouts of the Claude and Copilot user files; no host payload is captured.
  it('passes no --dev when a host file names this checkout bundle only in an env value', () => {
    const main = gitRepoWithCommit()
    stageCheckout(main)
    const hosts = isolatedHosts()
    const bundle = path.join(main, 'dist', 'token-goat.mjs')
    const claude = path.join(hosts.home, '.claude', 'settings.json')
    const copilot = path.join(hosts.copilotHome, 'hooks', 'token-goat.json')
    fs.mkdirSync(path.dirname(claude), { recursive: true })
    fs.mkdirSync(path.dirname(copilot), { recursive: true })
    fs.writeFileSync(claude, JSON.stringify({ env: { TG_SHARED_BUNDLE: bundle } }))
    fs.writeFileSync(copilot, JSON.stringify({ env: { TG_SHARED_BUNDLE: bundle } }))
    const log = path.join(tempDir(), 'env-only.log')
    const res = runPostMerge(main, log, hosts)
    expect(res.status, res.stderr).toBe(0)
    expect(loggedArgs(log)).toEqual(NO_DEV)
  })
})

describe('post-merge sync in a checkout that is not the active install', () => {
  // CAPTURE: the global root is what `npm root -g` prints under a throwaway NPM_CONFIG_PREFIX. FORMAT-DERIVED: a registry install is a real directory named token-goat in that root and `npm install -g .` leaves a link to the checkout there, so the two are built here the way npm's documented global folder layout describes them (https://docs.npmjs.com/cli/v10/configuring-npm/folders). The stub npm in the fallback test is HAND-DERIVED from the one thing the script keys on, a non-zero exit from `npm root -g`; it says nothing about npm's wire format.
  const FULL_SYNC = ['hook-server stop', 'worker stop', 'worker start', 'install --dev', 'doctor --repair --fast --dev', 'project prune', 'index --defer-embed']

  function stageMain(activeInstall = true): { main: string; hosts: ReturnType<typeof isolatedHosts>; log: string; globalDir: string } {
    const main = gitRepoWithCommit()
    stageCheckout(main)
    const hosts = isolatedHosts()
    // A checkout that is not the active install has a user hook naming the global install, so its hook state is 'elsewhere'.
    seedClaudeEntry(hosts, activeInstall ? path.join(main, 'dist', 'token-goat.mjs') : path.join(globalRoot(hosts), 'token-goat', 'dist', 'token-goat.mjs'))
    return { main, hosts, log: path.join(tempDir(), 'run.log'), globalDir: path.join(globalRoot(hosts), 'token-goat') }
  }

  function installRegistryCopy(globalDir: string): void {
    fs.mkdirSync(globalDir, { recursive: true })
    fs.writeFileSync(path.join(globalDir, 'package.json'), JSON.stringify({ name: 'token-goat', version: '2.9.31' }))
  }

  /** A directory holding an npm stub that refuses `root` (exit 1) and runs the stub build for `run build`; Windows names its CLI directly and POSIX finds its launcher on PATH. */
  function failingNpmPath(): NodeJS.ProcessEnv {
    const dir = tempDir()
    fs.mkdirSync(dir, { recursive: true })
    const stub = [
      "import { spawnSync } from 'node:child_process'",
      'const args = process.argv.slice(2)',
      "if (args[0] === 'root' && process.env.TG_STUB_NPM_HANG === '1') { setTimeout(() => process.exit(1), 45_000); await new Promise(() => {}) }",
      "if (args[0] === 'root') {",
      "  process.stderr.write('stub npm: root refused\\n')",
      '  process.exit(1)',
      '}',
      "if (args[0] === 'run' && args[1] === 'build') process.exit(spawnSync(process.execPath, ['build.mjs'], { stdio: 'inherit' }).status ?? 1)",
      'process.exit(2)',
      '',
    ].join('\n')
    const stubPath = path.join(dir, 'npm-stub.mjs')
    fs.writeFileSync(stubPath, stub)
    if (process.platform === 'win32') {
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module' }))
      fs.copyFileSync(stubPath, path.join(dir, 'npm-cli.js'))
      fs.writeFileSync(path.join(dir, 'npm.cmd'), `@"${process.execPath}" "%~dp0npm-stub.mjs" %*\r\n`)
    } else {
      fs.writeFileSync(path.join(dir, 'npm'), `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/npm-stub.mjs" "$@"\n`, { mode: 0o755 })
    }
    const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') ?? 'PATH'
    const env: NodeJS.ProcessEnv = { [pathKey]: `${dir}${path.delimiter}${process.env[pathKey] ?? ''}` }
    if (process.platform === 'win32') {
      const npmExecPathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'npm_execpath') ?? 'npm_execpath'
      env[npmExecPathKey] = path.join(dir, 'npm-cli.js')
    }
    return env
  }

  it('builds and touches nothing else when the global token-goat is a registry copy elsewhere', () => {
    const { main, hosts, log, globalDir } = stageMain(false)
    installRegistryCopy(globalDir)
    const res = runPostMerge(main, log, hosts)
    expect(res.status, res.stderr).toBe(0)
    expect(fs.existsSync(path.join(main, 'dist', 'token-goat.mjs'))).toBe(true)
    expect(fs.existsSync(log), 'no step ran the bundle').toBe(false)
    expect(res.stdout).toContain('Build only, not the active install')
    expect(res.stdout).toContain(fs.realpathSync.native(globalDir))
    expect(res.stdout).toContain('npm install -g .')
    expect(res.stdout).toContain('TG_POST_MERGE_SYNC=1')
    expect(res.stdout).not.toContain('Synchronization complete')
    expect(fs.readdirSync(hosts.home)).toEqual(['.claude'])
    for (const dir of [hosts.codexHome, hosts.copilotHome, hosts.tokenGoatHome]) expect(fs.existsSync(dir), dir).toBe(false)
  })

  // HAND-DERIVED: a second junction to this checkout stands for the global link; the install layout is what npm writes.
  function stageSameInstall(): { main: string; hosts: ReturnType<typeof isolatedHosts>; log: string } {
    const { main, hosts, log, globalDir } = stageMain(false)
    const alias = path.join(tempDir(), 'alias')
    fs.symlinkSync(main, alias, 'junction')
    fs.mkdirSync(path.dirname(globalDir), { recursive: true })
    fs.symlinkSync(alias, globalDir, 'junction')
    return { main, hosts, log }
  }

  // HAND-DERIVED: a placeholder shim at the path each install writes; CODEX_HOME and COPILOT_HOME are restored after.
  function withHostHomes(hosts: ReturnType<typeof isolatedHosts>, seed: () => void): void {
    const saved = { CODEX_HOME: process.env['CODEX_HOME'], COPILOT_HOME: process.env['COPILOT_HOME'] }
    process.env['CODEX_HOME'] = hosts.codexHome
    process.env['COPILOT_HOME'] = hosts.copilotHome
    try {
      seed()
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  }

  it('same install: full sync without --dev registers through the global entry with --dev, even through a second link', () => {
    const { main, hosts, log } = stageSameInstall()
    const res = runPostMerge(main, log, hosts, { TG_POST_MERGE_TEST_REFUSE: '1' })
    expect(loggedArgs(log)).toEqual(FULL_SYNC)
    expect(res.status, res.stderr).toBe(0)
    expect(res.stdout).not.toContain('not the active install')
    expect(res.stdout).toContain('Full sync: configured token-goat hooks run this checkout')
  })

  it('same install: the Copilot CLI user hook registers with --dev', () => {
    const { main, hosts, log } = stageSameInstall()
    withHostHomes(hosts, () => writeShim(copilotCliScriptPath()))
    const res = runPostMerge(main, log, hosts, { TG_POST_MERGE_TEST_REFUSE: '1' })
    expect(loggedArgs(log)).toContain('install --copilot --dev')
    expect(res.status, res.stderr).toBe(0)
  })

  it('same install: the Copilot CLI project hook registers with --dev', () => {
    const { main, hosts, log } = stageSameInstall()
    withHostHomes(hosts, () => writeShim(copilotCliScriptPath({ local: true, projectRoot: main })))
    const res = runPostMerge(main, log, hosts, { TG_POST_MERGE_TEST_REFUSE: '1' })
    expect(loggedArgs(log)).toContain('install --copilot --local --dev')
    expect(res.status, res.stderr).toBe(0)
  })

  it('same install: the Codex hook registers with --dev', () => {
    const { main, hosts, log } = stageSameInstall()
    withHostHomes(hosts, () => writeShim(codexHookScriptPath()))
    const res = runPostMerge(main, log, hosts, { TG_POST_MERGE_TEST_REFUSE: '1' })
    expect(loggedArgs(log)).toContain('install --codex --dev')
    expect(res.status, res.stderr).toBe(0)
  })

  it('unrelated checkout: a global token-goat that is another checkout stays build only', () => {
    const { main, hosts, log, globalDir } = stageMain(false)
    const other = gitRepoWithCommit()
    fs.mkdirSync(path.dirname(globalDir), { recursive: true })
    fs.symlinkSync(other, globalDir, 'junction')
    const res = runPostMerge(main, log, hosts)
    expect(res.status, res.stderr).toBe(0)
    expect(fs.existsSync(log), 'no step ran the bundle').toBe(false)
    expect(res.stdout).toContain('Build only, not the active install')
    expect(res.stdout).toContain(fs.realpathSync.native(other))
  })

  it('same install: a forced full sync passes --dev through the global entry', () => {
    const { main, hosts, log } = stageSameInstall()
    const res = runPostMerge(main, log, hosts, { TG_POST_MERGE_SYNC: '1', TG_POST_MERGE_TEST_REFUSE: '1' })
    expect(loggedArgs(log)).toContain('install --dev')
    expect(res.status, res.stderr).toBe(0)
  })

  it('same install: a run whose hooks already name this checkout passes --dev to the Copilot CLI hook', () => {
    const { main, hosts, log, globalDir } = stageMain(true)
    const alias = path.join(tempDir(), 'alias')
    fs.symlinkSync(main, alias, 'junction')
    fs.mkdirSync(path.dirname(globalDir), { recursive: true })
    fs.symlinkSync(alias, globalDir, 'junction')
    withHostHomes(hosts, () => writeShim(copilotCliScriptPath()))
    const res = runPostMerge(main, log, hosts, { TG_POST_MERGE_TEST_REFUSE: '1' })
    expect(loggedArgs(log)).toContain('install --copilot --dev')
    expect(res.status, res.stderr).toBe(0)
  })

  it('chooseInstallDecision reports sameInstall on every branch', () => {
    const main = gitRepoWithCommit()
    const found = { dir: fs.realpathSync.native(main), reason: 'the global token-goat resolves' }
    expect(chooseInstallDecision({ force: true, found, checkoutRoot: main }).sameInstall).toBe(true)
    expect(chooseInstallDecision({ found, checkoutRoot: main, hookStates: ['here'] }).sameInstall).toBe(true)
    const other = fs.realpathSync.native(gitRepoWithCommit())
    expect(chooseInstallDecision({ force: true, found: { dir: other, reason: 'x' }, checkoutRoot: main }).sameInstall).toBe(false)
    const plain = chooseInstallDecision({ found: { dir: other, reason: 'x' }, checkoutRoot: main })
    expect(plain.sameInstall).toBe(false)
    expect(plain.other).toBe(other)
  })

  it('full sync without --dev runs seven steps and says no global token-goat exists to compare with', () => {
    const { main, hosts, log } = stageMain(false)
    const res = runPostMerge(main, log, hosts)
    expect(res.status, res.stderr).toBe(0)
    expect(res.stdout).toContain('Full sync: no global token-goat package under')
    expect(loggedArgs(log)).toEqual(['hook-server stop', 'worker stop', 'worker start', 'install', 'doctor --repair --fast', 'project prune', 'index --defer-embed'])
  })

  it('does a full sync, naming the failure, when `npm root -g` fails', () => {
    const { main, hosts, log, globalDir } = stageMain(false)
    installRegistryCopy(globalDir)
    const res = runPostMerge(main, log, hosts, failingNpmPath())
    expect(res.status, res.stderr).toBe(0)
    expect(res.stdout).toContain('Full sync: `npm root -g` failed (exit 1)')
    expect(res.stdout).not.toContain('not the active install')
    expect(loggedArgs(log)).toEqual(['hook-server stop', 'worker stop', 'worker start', 'install', 'doctor --repair --fast', 'project prune', 'index --defer-embed'])
  })

  it('reports `npm root -g` as unknown when it does not answer, then does a full sync', () => {
    const { main, hosts, log, globalDir } = stageMain(false)
    installRegistryCopy(globalDir)
    const res = runPostMerge(main, log, hosts, { ...failingNpmPath(), TG_STUB_NPM_HANG: '1', TG_POST_MERGE_NPM_ROOT_TIMEOUT_MS: '300' })
    expect(res.status).toBe(0)
    expect(res.stdout).toContain('Full sync: `npm root -g` did not answer within 0.3 s')
    expect(loggedArgs(log)).toEqual(['hook-server stop', 'worker stop', 'worker start', 'install', 'doctor --repair --fast', 'project prune', 'index --defer-embed'])
  })

  it('a hook that names only a shim of this checkout is this checkout, so the sync is not reduced to a build', () => {
    // HAND-DERIVED: a shim is a script that runs this checkout's bundle; the hook names the shim, not the bundle.
    const { main, hosts, log } = stageMain(false)
    const bundle = path.join(main, 'dist', 'token-goat.mjs')
    const shim = path.join(tempDir(), 'token-goat')
    fs.mkdirSync(path.dirname(shim), { recursive: true })
    fs.writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${bundle}" "$@"\n`, { mode: 0o755 })
    seedClaudeEntry(hosts, shim)
    const res = runPostMerge(main, log, hosts, failingNpmPath())
    expect(res.stdout).not.toContain('Build only')
    expect(res.stdout).not.toContain(`another install at ${shim}`)
    expect(fs.existsSync(log), 'the shim names this checkout, so the full sync ran').toBe(true)
  })

  it.skipIf(process.platform === 'win32')('a git probe that never answers is ended at its bound: the worktree probe fails safe with its notice and writes no token-goat log', () => {
    const { main, hosts, log, globalDir } = stageMain(false)
    installRegistryCopy(globalDir)
    const dir = tempDir()
    fs.mkdirSync(dir, { recursive: true })
    // A single node process per probe, so the bound's SIGKILL ends all of it; its own exit at 20 s writes a marker only a mutant without the bound reaches.
    fs.writeFileSync(path.join(dir, 'git'), `#!${process.execPath}\nconst fs = require('node:fs')\n// diff-tree answers empty so the sync reaches the worktree probe; rev-parse, that probe, never answers\nif (!process.argv.includes('rev-parse')) process.exit(0)\nsetInterval(() => {}, 1000)\nsetTimeout(() => { fs.writeFileSync(process.env.TG_STUB_GIT_BACKSTOP, 'ran'); process.exit(3) }, 20_000)\n`, { mode: 0o755 })
    const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') ?? 'PATH'
    const backstop = path.join(dir, 'backstop')
    const env: NodeJS.ProcessEnv = { [pathKey]: `${dir}${path.delimiter}${process.env[pathKey] ?? ''}`, TG_POST_MERGE_GIT_PROBE_TIMEOUT_MS: '300', TG_STUB_GIT_BACKSTOP: backstop }
    const res = runPostMerge(main, log, hosts, env)
    expect(res.stdout).toContain('The git worktree probe failed, so this is not provably the main checkout')
    expect(fs.existsSync(backstop), 'the git stub outlived its bound').toBe(false)
    expect(fs.existsSync(log), 'no install step ran').toBe(false)
  })

  it.skipIf(process.platform === 'win32')('runGitProbe ends the git process group at its bound, so a child the probe started is gone', { timeout: 30_000 }, async () => {
    // The probe runs in its own process so the test can wait on events; the bound stays at 3 s.
    const { dir, stub, probe, childPidFile } = writeProbeFixture()
    const owner = spawn(process.execPath, [probe, stub, dir], { stdio: 'ignore', env: { ...process.env, TG_POST_MERGE_GIT_PROBE_TIMEOUT_MS: '3000' } })
    let childPid: number | undefined
    try {
      await new Promise<void>((resolve) => owner.once('exit', () => resolve()))
      expect(fs.existsSync(childPidFile), 'the git stub never started its child').toBe(true)
      childPid = Number(fs.readFileSync(childPidFile, 'utf8'))
      expect(Number.isInteger(childPid) && childPid > 1).toBe(true)
      expect(await waitForProcessGone(childPid, 5_000)).toBeDefined()
    } finally {
      if (owner.exitCode === null && owner.signalCode === null) owner.kill('SIGKILL')
      if (childPid !== undefined && childPid > 1) killIfCommandLine(childPid, (commandLine) => commandLine.includes('sleep 1000'), { signal: 'SIGKILL' })
    }
  })

  it.skipIf(process.platform === 'win32')('SIGTERM to the process that runs a git probe ends the probe group, so its child is gone', { timeout: 30_000 }, async () => {
    // The probe process gets SIGTERM while git is still running; its group must end before the 15 s bound.
    const { dir, stub, probe, childPidFile } = writeProbeFixture()
    const owner = spawn(process.execPath, [probe, stub, dir], { stdio: 'ignore', env: { ...process.env, TG_POST_MERGE_GIT_PROBE_TIMEOUT_MS: '15000' } })
    let childPid: number | undefined
    try {
      await waitForFile(childPidFile, 10_000)
      childPid = Number(fs.readFileSync(childPidFile, 'utf8'))
      owner.kill('SIGTERM')
      await new Promise<void>((resolve) => owner.once('exit', () => resolve()))
      expect(await waitForProcessGone(childPid, 5_000), 'the probe group outlived its SIGTERM-ed owner').toBeDefined()
    } finally {
      if (owner.exitCode === null && owner.signalCode === null) owner.kill('SIGKILL')
      if (childPid !== undefined && childPid > 1) killIfCommandLine(childPid, (commandLine) => commandLine.includes('sleep 1000'), { signal: 'SIGKILL' })
    }
  })

  // HAND-DERIVED: a probe script that runs runGitProbe on a stub git and writes its status, signal and output to a result file by rename.
  const writeCaptureProbe = (dir: string): string => {
    const probe = path.join(dir, 'probe.mjs')
    fs.writeFileSync(probe, `import * as fs from 'node:fs'\nimport { runGitProbe } from ${JSON.stringify(pathToFileURL(SCRIPT).href)}\nconst res = runGitProbe(process.argv[2], ['rev-parse'], process.argv[3])\nfs.writeFileSync(process.argv[4] + '.tmp', JSON.stringify({ status: res.status, signal: res.signal, stdout: res.stdout, stderr: res.stderr }))\nfs.renameSync(process.argv[4] + '.tmp', process.argv[4])\n`)
    return probe
  }

  it.skipIf(process.platform === 'win32')('the probe watcher holds no pipe: a probe whose git exits at once returns while the watcher sleep is still blocked', { timeout: 30_000 }, async () => {
    // Event-owned, no clock: the watcher's sleep blocks reading a FIFO this test holds open, and the test releases it only after the probe's result file is seen.
    const dir = tempDir()
    fs.mkdirSync(path.join(dir, 'bin'), { recursive: true })
    const fifo = path.join(dir, 'release.fifo')
    expect(spawnSync('mkfifo', [fifo]).status, 'mkfifo failed').toBe(0)
    // HAND-DERIVED: a sleep stub that blocks on the FIFO; the wrapper calls sleep only from its watcher.
    fs.writeFileSync(path.join(dir, 'bin', 'sleep'), `#!/bin/sh\nread _ < "${fifo}"\n`, { mode: 0o755 })
    // HAND-DERIVED: a git stub that answers at once with known output on both streams.
    const stub = path.join(dir, 'git')
    fs.writeFileSync(stub, '#!/bin/sh\necho known-output\necho known-error >&2\nexit 0\n', { mode: 0o755 })
    const result = path.join(dir, 'result.json')
    const probe = writeCaptureProbe(dir)
    const release = fs.openSync(fifo, 'r+')
    const owner = spawn(process.execPath, [probe, stub, dir, result], { stdio: 'ignore', env: { ...process.env, PATH: `${path.join(dir, 'bin')}${path.delimiter}${process.env['PATH'] ?? ''}`, TG_POST_MERGE_GIT_PROBE_TIMEOUT_MS: '30000' } })
    try {
      await waitForFile(result, 10_000)
      expect(JSON.parse(fs.readFileSync(result, 'utf8'))).toEqual({ status: 0, signal: null, stdout: 'known-output\n', stderr: 'known-error\n' })
    } finally {
      fs.writeSync(release, '\n')
      fs.closeSync(release)
      if (owner.exitCode === null && owner.signalCode === null) owner.kill('SIGKILL')
      if (owner.exitCode === null && owner.signalCode === null) await new Promise<void>((resolve) => owner.once('exit', () => resolve()))
    }
  })

  it.skipIf(process.platform === 'win32')('a probe git that ends by a signal reaches the caller as that signal, with its output', { timeout: 30_000 }, async () => {
    const dir = tempDir()
    fs.mkdirSync(dir, { recursive: true })
    // HAND-DERIVED: a git stub that prints, then ends itself with SIGTERM.
    const stub = path.join(dir, 'git')
    fs.writeFileSync(stub, '#!/bin/sh\necho known-output\nkill -TERM $$\n', { mode: 0o755 })
    const result = path.join(dir, 'result.json')
    const probe = writeCaptureProbe(dir)
    const owner = spawn(process.execPath, [probe, stub, dir, result], { stdio: 'ignore', env: { ...process.env, TG_POST_MERGE_GIT_PROBE_TIMEOUT_MS: '30000' } })
    try {
      await waitForFile(result, 10_000)
      expect(JSON.parse(fs.readFileSync(result, 'utf8'))).toEqual({ status: null, signal: 'SIGTERM', stdout: 'known-output\n', stderr: '' })
    } finally {
      if (owner.exitCode === null && owner.signalCode === null) owner.kill('SIGKILL')
    }
  })

  it.skipIf(process.platform !== 'win32')('a git launcher that leaves its real git holding the stdout pipe is ended at the probe bound, and post-merge does not wait for that grandchild', () => {
    const { main, hosts, log, globalDir } = stageMain(false)
    installRegistryCopy(globalDir)
    const bin = tempDir()
    fs.mkdirSync(bin, { recursive: true })
    // A node.exe copy named git.exe is the launcher; only its rev-parse probe hangs, other calls exit 0.
    fs.copyFileSync(process.execPath, path.join(bin, 'git.exe'))
    const preloadPath = path.join(bin, 'launcher-preload.cjs')
    const grandchildPath = path.join(bin, 'grandchild.cjs')
    const pidsFile = path.join(bin, 'pids.jsonl')
    const backstop = path.join(bin, 'backstop')
    fs.writeFileSync(preloadPath, `if (require('node:path').basename(process.execPath).toLowerCase() === 'git.exe') {\nif (!process.argv.some((arg) => arg === 'rev-parse' || arg.endsWith('rev-parse'))) process.exit(0)\nconst child = require('node:child_process').spawn(process.env.TG_STUB_REAL_NODE, [process.env.TG_STUB_GRANDCHILD], { stdio: 'inherit' })\nrequire('node:fs').appendFileSync(process.env.TG_STUB_PIDS, JSON.stringify({ stub: process.pid, grandchild: child.pid }) + '\\n')\nAtomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000)\nprocess.exit(1)\n}\n`)
    fs.writeFileSync(grandchildPath, `const fs = require('node:fs')\nsetTimeout(() => { fs.writeFileSync(process.env.TG_STUB_GIT_BACKSTOP, 'ran'); process.exit(0) }, 30_000)\n`)
    const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') ?? 'PATH'
    const env: NodeJS.ProcessEnv = {
      [pathKey]: `${bin}${path.delimiter}${process.env[pathKey] ?? ''}`,
      NODE_OPTIONS: [process.env['NODE_OPTIONS'], `--require "${preloadPath.split(path.sep).join('/')}"`].filter(Boolean).join(' '),
      TG_STUB_REAL_NODE: process.execPath,
      TG_STUB_GRANDCHILD: grandchildPath,
      TG_STUB_PIDS: pidsFile,
      TG_STUB_GIT_BACKSTOP: backstop,
      TG_POST_MERGE_GIT_PROBE_TIMEOUT_MS: '5000',
    }
    try {
      const res = runPostMerge(main, log, hosts, env)
      expect(res.stdout).toContain('The git worktree probe failed, so this is not provably the main checkout')
      expect(fs.existsSync(pidsFile), 'the launcher never started, so the row proves nothing').toBe(true)
      expect(fs.existsSync(backstop), 'post-merge waited for the grandchild git to finish').toBe(false)
      expect(fs.existsSync(log), 'no install step ran').toBe(false)
    } finally {
      for (const line of fs.existsSync(pidsFile) ? fs.readFileSync(pidsFile, 'utf8').split('\n') : []) {
        if (line === '') continue
        const { stub, grandchild } = JSON.parse(line) as { stub: number; grandchild: number }
        for (const pid of [stub, grandchild]) {
          try {
            killIfCommandLine(pid, (commandLine) => commandLine.includes(bin), { signal: 'SIGKILL', tree: true })
          } catch (error) {
            process.stderr.write(`could not end recorded pid ${pid}: ${String(error)}\n`)
          }
        }
      }
    }
  })

  it('selectWindowsOwnedTargets admits a child inside the exit tolerance of a root whose row is gone, as selectSurvivors does', () => {
    // HAND-DERIVED: root 100 created 1000, exits 5000; child 200 created 5050 (within the 100 ms tolerance).
    const rows = [{ pid: 200, ppid: 100, createdMs: 5050 }]
    const verifiedOwned = new Map([[100, { createdMs: 1000, maxChildCreatedMs: Infinity }]])
    expect(selectSurvivors(rows, 100, 900, 5000)).toEqual([{ pid: 200, createdMs: 5050 }])
    expect(selectWindowsOwnedTargets(rows, 100, 900, 5000, verifiedOwned, false)).toEqual([{ pid: 200, createdMs: 5050 }])
  })

  it('selectWindowsOwnedTargets drops a child inside the tolerance of a recycled root row', () => {
    // HAND-DERIVED: root 100 owned at 1000, reused at 5010; exit 5000; child 200 at 5005 is not targeted.
    const rows = [{ pid: 200, ppid: 100, createdMs: 5005 }, { pid: 100, ppid: 1, createdMs: 5010 }]
    const verifiedOwned = new Map([[100, { createdMs: 1000, maxChildCreatedMs: Infinity }]])
    const targets = selectWindowsOwnedTargets(rows, 100, 900, 5000, verifiedOwned, false)
    expect(targets.map((target) => target.pid)).not.toContain(200)
  })

  it('reads the npm root deadline from its env override only when it is a positive integer, else 20 s', () => {
    expect(npmRootTimeoutMs({})).toBe(20_000)
    expect(npmRootTimeoutMs({ TG_POST_MERGE_NPM_ROOT_TIMEOUT_MS: '' })).toBe(20_000)
    expect(npmRootTimeoutMs({ TG_POST_MERGE_NPM_ROOT_TIMEOUT_MS: 'abc' })).toBe(20_000)
    expect(npmRootTimeoutMs({ TG_POST_MERGE_NPM_ROOT_TIMEOUT_MS: '0' })).toBe(20_000)
    expect(npmRootTimeoutMs({ TG_POST_MERGE_NPM_ROOT_TIMEOUT_MS: '-300' })).toBe(20_000)
    expect(npmRootTimeoutMs({ TG_POST_MERGE_NPM_ROOT_TIMEOUT_MS: '1.5' })).toBe(20_000)
    expect(npmRootTimeoutMs({ TG_POST_MERGE_NPM_ROOT_TIMEOUT_MS: '300' })).toBe(300)
    expect(npmRootTimeoutMs({ TG_POST_MERGE_NPM_ROOT_TIMEOUT_MS: '2147483647' })).toBe(2147483647)
    expect(npmRootTimeoutMs({ TG_POST_MERGE_NPM_ROOT_TIMEOUT_MS: '2147483648' })).toBe(20_000)
  })

  it('reads the git probe deadline from its env override only when a positive integer, else 15 s', () => {
    expect(gitProbeTimeoutMs({})).toBe(15_000)
    expect(gitProbeTimeoutMs({ TG_POST_MERGE_GIT_PROBE_TIMEOUT_MS: '' })).toBe(15_000)
    expect(gitProbeTimeoutMs({ TG_POST_MERGE_GIT_PROBE_TIMEOUT_MS: '0' })).toBe(15_000)
    expect(gitProbeTimeoutMs({ TG_POST_MERGE_GIT_PROBE_TIMEOUT_MS: '-1' })).toBe(15_000)
    expect(gitProbeTimeoutMs({ TG_POST_MERGE_GIT_PROBE_TIMEOUT_MS: 'NaN' })).toBe(15_000)
    expect(gitProbeTimeoutMs({ TG_POST_MERGE_GIT_PROBE_TIMEOUT_MS: '1.5' })).toBe(15_000)
    expect(gitProbeTimeoutMs({ TG_POST_MERGE_GIT_PROBE_TIMEOUT_MS: '300' })).toBe(300)
    expect(gitProbeTimeoutMs({ TG_POST_MERGE_GIT_PROBE_TIMEOUT_MS: '2147483647' })).toBe(2147483647)
    expect(gitProbeTimeoutMs({ TG_POST_MERGE_GIT_PROBE_TIMEOUT_MS: '2147483648' })).toBe(15_000)
  })

  it('skips the sync after an amend, leaving the log untouched', () => {
    const { main, hosts, log, globalDir } = stageMain(false)
    installRegistryCopy(globalDir)
    const res = spawnSync(process.execPath, [path.join(main, 'scripts', 'post-merge.mjs'), 'amend'], { cwd: main, encoding: 'utf8', env: isolatedEnv(hosts, { TG_POST_MERGE_LOG: log, ...failingNpmPath() }) })
    expect(res.status).toBe(0)
    expect(res.stdout).toContain('token-goat post-merge: skipped after an amend; the working tree did not change')
    expect(fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '').toBe('')
  })

  it('still syncs after a rebase', () => {
    const { main, hosts, log, globalDir } = stageMain(false)
    installRegistryCopy(globalDir)
    const res = spawnSync(process.execPath, [path.join(main, 'scripts', 'post-merge.mjs'), 'rebase'], { cwd: main, encoding: 'utf8', env: isolatedEnv(hosts, { TG_POST_MERGE_LOG: log, ...failingNpmPath() }) })
    expect(res.status).toBe(0)
    expect(res.stdout).toContain('Full sync: `npm root -g` failed (exit 1)')
    expect(loggedArgs(log)).toEqual(['hook-server stop', 'worker stop', 'worker start', 'install', 'doctor --repair --fast', 'project prune', 'index --defer-embed'])
  })

  it('TG_POST_MERGE_SYNC=1 forces the full sync past a registry copy, and says why', () => {
    const { main, hosts, log, globalDir } = stageMain()
    installRegistryCopy(globalDir)
    const res = runPostMerge(main, log, hosts, { TG_POST_MERGE_SYNC: '1' })
    expect(res.status, res.stderr).toBe(0)
    expect(res.stdout).toContain('Full sync: TG_POST_MERGE_SYNC=1 forces it')
    expect(loggedArgs(log)).toEqual(FULL_SYNC)
  })

  it('a TG_POST_MERGE_SYNC value other than 1 does not force the sync', () => {
    const { main, hosts, log, globalDir } = stageMain(false)
    installRegistryCopy(globalDir)
    const res = runPostMerge(main, log, hosts, { TG_POST_MERGE_SYNC: '0' })
    expect(res.status, res.stderr).toBe(0)
    expect(res.stdout).toContain('Build only, not the active install')
    expect(fs.existsSync(log), 'no step ran the bundle').toBe(false)
  })

  it('times out a slow sync step and kills its grandchild process', { timeout: 30_000 }, () => {
    const { main, hosts, log } = stageMain()
    const npmEnv = fastNpmEnvironment(main)
    const grandchildPidFile = path.join(main, 'grandchild.pid')
    const grandchildMarker = `token-goat-post-merge-grandchild-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`
    let grandchildPid: number | undefined
    try {
      const res = runPostMerge(main, log, hosts, {
        TG_POST_MERGE_SYNC: '1',
        TG_POST_MERGE_STEP_TIMEOUT_MS: '8000',
        TG_POST_MERGE_TEST_HANG: '1',
        TG_POST_MERGE_GRANDCHILD_PID: grandchildPidFile,
        TG_POST_MERGE_GRANDCHILD_MARKER: grandchildMarker,
        ...npmEnv,
      })

      expect(res.status).toBe(1)
      expect(res.stderr).toContain(
        '[token-goat] post-merge: Running doctor repairs across configured harnesses timed out after 8000ms',
      )
      expect(res.stderr).toContain('Synchronization incomplete; failed steps:')
      expect(loggedArgs(log).filter((a) => a.startsWith('doctor --repair'))).toEqual([])
      expect(fs.existsSync(grandchildPidFile), `${res.stdout}\n${res.stderr}`).toBe(true)
      grandchildPid = Number(fs.readFileSync(grandchildPidFile, 'utf8'))
      expect(Number.isInteger(grandchildPid)).toBe(true)
      let processError: NodeJS.ErrnoException | undefined
      try {
        process.kill(grandchildPid, 0)
      } catch (error) {
        processError = error as NodeJS.ErrnoException
      }
      expect(processError?.code).toBe('ESRCH')
    } finally {
      if (grandchildPid !== undefined && Number.isInteger(grandchildPid)) {
        killIfCommandLine(grandchildPid, (commandLine) => commandLine.includes(grandchildMarker), { tree: true })
      }
    }
  })

  it('leaves a resident started by a normally completed worker step alive', { timeout: 30_000 }, async () => {
    const { main, hosts, log } = stageMain()
    const npmEnv = fastNpmEnvironment(main)
    const residentPidFile = path.join(main, 'resident.pid')
    const residentMarker = `token-goat-post-merge-resident-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`
    const run = spawnPostMerge(main, log, hosts, {
      TG_POST_MERGE_SYNC: '1',
      TG_POST_MERGE_TEST_RESIDENT_PID: residentPidFile,
      TG_POST_MERGE_TEST_RESIDENT_MARKER: residentMarker,
      ...npmEnv,
    })
    let residentPid: number | undefined
    try {
      await waitForFile(residentPidFile, 10_000)
      const pid = Number(fs.readFileSync(residentPidFile, 'utf8'))
      residentPid = pid
      expect(Number.isInteger(pid)).toBe(true)

      const result = await within(run.closed, 10_000)
      expect(result.status).toBe(0)
      expect(() => process.kill(pid, 0)).not.toThrow()
    } finally {
      if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill('SIGKILL')
      if (residentPid !== undefined && Number.isInteger(residentPid)) {
        killIfCommandLine(residentPid, (commandLine) => commandLine.includes(residentMarker), { tree: true })
      }
      await within(run.closed, 3_000).catch(() => {})
    }
  })

  it('times out an exited step parent that leaves an inherited pipe open', { timeout: 30_000 }, async () => {
    const { main, hosts, log } = stageMain()
    const npmEnv = fastNpmEnvironment(main)
    const childPidFile = path.join(main, 'inherited-pipe-child.pid')
    const childMarker = `token-goat-post-merge-inherited-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`
    const run = spawnPostMerge(main, log, hosts, {
      TG_POST_MERGE_SYNC: '1',
      TG_POST_MERGE_STEP_TIMEOUT_MS: '1500',
      TG_POST_MERGE_TEST_EXIT_AFTER_SPAWN: '1',
      TG_POST_MERGE_TEST_INHERIT_STDIO: '1',
      TG_POST_MERGE_GRANDCHILD_PID: childPidFile,
      TG_POST_MERGE_GRANDCHILD_MARKER: childMarker,
      ...npmEnv,
    })
    let childPid: number | undefined
    try {
      await waitForFile(childPidFile, 10_000)
      const childSpawnedAt = Date.now()
      const pid = Number(fs.readFileSync(childPidFile, 'utf8'))
      childPid = pid
      expect(Number.isInteger(pid)).toBe(true)

      const result = await within(run.closed, 12_000)
      expect(Date.now() - childSpawnedAt).toBeLessThan(12_000)
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1)
      expect(result.stderr).toContain(
        '[token-goat] post-merge: Running doctor repairs across configured harnesses timed out after 1500ms',
      )
      expect((await waitForProcessGone(pid, 4_000))?.code).toBe('ESRCH')
    } finally {
      if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill('SIGKILL')
      if (childPid !== undefined && Number.isInteger(childPid)) {
        killIfCommandLine(childPid, (commandLine) => commandLine.includes(childMarker), { tree: true })
      }
      await within(run.closed, 3_000).catch(() => {})
    }
  })

  it('ends an active step tree when the owner receives SIGTERM', { timeout: 30_000 }, async () => {
    const { main, hosts, log } = stageMain()
    const npmEnv = fastNpmEnvironment(main)
    const childPidFile = path.join(main, 'signal-child.pid')
    const stepPidFile = path.join(main, 'signal-step.pid')
    const childMarker = `token-goat-post-merge-signal-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`
    const bundleMarker = path.join(main, 'dist', 'token-goat.mjs')
    const run = spawnPostMerge(
      main,
      log,
      hosts,
      {
        TG_POST_MERGE_SYNC: '1',
        TG_POST_MERGE_STEP_TIMEOUT_MS: '60000',
        TG_POST_MERGE_TEST_HANG: '1',
        TG_POST_MERGE_TEST_STEP_PID: stepPidFile,
        TG_POST_MERGE_GRANDCHILD_PID: childPidFile,
        TG_POST_MERGE_GRANDCHILD_MARKER: childMarker,
        ...npmEnv,
      },
      true,
    )
    let childPid: number | undefined
    let stepPid: number | undefined
    try {
      await waitForFile(childPidFile, 10_000)
      const pid = Number(fs.readFileSync(childPidFile, 'utf8'))
      childPid = pid
      const step = Number(fs.readFileSync(stepPidFile, 'utf8'))
      stepPid = step
      expect(Number.isInteger(pid)).toBe(true)
      expect(Number.isInteger(step)).toBe(true)

      if (process.platform === 'win32') run.child.stdin?.write('SIGTERM')
      else expect(run.child.kill('SIGTERM')).toBe(true)

      const result = await within(run.closed, 10_000)
      if (process.platform === 'win32') {
        expect(result.status).toBe(143)
        expect(result.signal).toBeNull()
      } else {
        expect(result.signal).toBe('SIGTERM')
      }
      expect((await waitForProcessGone(pid, 4_000))?.code).toBe('ESRCH')
    } finally {
      if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill('SIGKILL')
      if (stepPid !== undefined && Number.isInteger(stepPid)) {
        killIfCommandLine(stepPid, (commandLine) => commandLine.includes(bundleMarker), { tree: true })
      }
      if (childPid !== undefined && Number.isInteger(childPid)) {
        killIfCommandLine(childPid, (commandLine) => commandLine.includes(childMarker), { tree: true })
      }
      await within(run.closed, 3_000).catch(() => {})
    }
  })

  it('retains only the bounded tail of a failed step stderr', () => {
    const { main, hosts, log } = stageMain()
    const head = 'HEAD_SENTINEL'
    const tail = 'TAIL_SENTINEL'
    fs.writeFileSync(
      path.join(main, 'build.mjs'),
      `process.stderr.write(${JSON.stringify(head)} + '✗'.repeat(60 * 1024) + 'x' + ${JSON.stringify(tail)})\nprocess.exitCode = 1\n`,
    )

    const res = runPostMerge(main, log, hosts, failingNpmPath())

    expect(res.status, res.stderr).toBe(1)
    expect(res.stderr).not.toContain(head)
    expect(res.stderr).toContain(tail)
    expect(res.stderr).not.toContain('\ufffd')
    expect(Buffer.byteLength(res.stderr, 'utf8')).toBeLessThan(70 * 1024)
  })

  it('does not fail the sync when the reindex runs past the step timeout', { timeout: 30_000 }, () => {
    const { main, hosts, log, globalDir } = stageMain()
    installRegistryCopy(globalDir)
    const res = runPostMerge(main, log, hosts, {
      ...fastNpmEnvironment(main),
      TG_POST_MERGE_SYNC: '1',
      TG_POST_MERGE_STEP_TIMEOUT_MS: '1500',
      TG_POST_MERGE_TEST_INDEX_DELAY_MS: '8000',
    })

    expect(res.status, res.stderr).toBe(0)
    expect(res.stderr).not.toContain('Synchronization incomplete')
    expect(res.stderr).toContain('[token-goat post-merge] Reindexing updated files did not finish within 1500ms')
    const lastLine = res.stdout.trimEnd().split('\n').at(-1) ?? ''
    expect(lastLine).toContain('Reindexing updated files did not finish')
    expect(lastLine).toContain('token-goat index')
    expect(res.stdout).not.toContain('Token-goat is up to date')
  })

  it('runs a plain reindex, not --defer-embed, when the worker does not start', () => {
    const { main, hosts, log, globalDir } = stageMain()
    installRegistryCopy(globalDir)
    const res = runPostMerge(main, log, hosts, {
      ...fastNpmEnvironment(main),
      TG_POST_MERGE_SYNC: '1',
      TG_POST_MERGE_TEST_WORKER_START_FAIL: '1',
    })

    expect(res.status, res.stderr).toBe(1)
    expect(res.stderr).toContain('failed steps: Starting worker daemon')
    expect(loggedArgs(log)).toContain('index')
    expect(loggedArgs(log)).not.toContain('index --defer-embed')
  })

  it('still fails the sync when the reindex exits with an error', () => {
    const { main, hosts, log, globalDir } = stageMain()
    installRegistryCopy(globalDir)
    const res = runPostMerge(main, log, hosts, {
      ...fastNpmEnvironment(main),
      TG_POST_MERGE_SYNC: '1',
      TG_POST_MERGE_TEST_INDEX_FAIL: '1',
    })

    expect(res.status, res.stderr).toBe(1)
    expect(res.stderr).toContain('Synchronization incomplete; failed steps: Reindexing updated files')
  })

  it('still fails the sync when the reindex exits with an error while a child keeps its output open', { timeout: 30_000 }, () => {
    const { main, hosts, log, globalDir } = stageMain()
    installRegistryCopy(globalDir)
    const res = runPostMerge(main, log, hosts, {
      ...fastNpmEnvironment(main),
      TG_POST_MERGE_SYNC: '1',
      TG_POST_MERGE_STEP_TIMEOUT_MS: '1500',
      TG_POST_MERGE_TEST_INDEX_FAIL: '1',
      TG_POST_MERGE_TEST_INDEX_HOLD: '1',
    })

    expect(res.status, res.stderr).toBe(1)
    expect(res.stderr).toContain('Synchronization incomplete; failed steps: Reindexing updated files')
  })

  it.each(['-1', '0', 'NaN', 'Infinity'])('uses a safe timeout for invalid value %s', (timeoutMs) => {
    const { main, hosts, log } = stageMain()
    const res = runPostMerge(main, log, hosts, {
      TG_POST_MERGE_SYNC: '1',
      TG_POST_MERGE_STEP_TIMEOUT_MS: timeoutMs,
      ...fastNpmEnvironment(main),
    })

    expect(res.status).toBe(0)
    expect(res.stderr).not.toContain('ERR_OUT_OF_RANGE')
  })
})

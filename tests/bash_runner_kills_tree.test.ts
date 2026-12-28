// A command that is ended must take everything it started with it: on a timeout, and when token-goat itself is interrupted or terminated. The runner killed only the shell it spawned (child.kill), so a grandchild such as a `find /` walk lived on, reparented to init, long after the timeout reported 124. Provenance: HAND-DERIVED. The tree is built by this file's own scripts (shell -> node parent -> node grandchild) and the grandchild's pid is read back from the file it writes about itself, so nothing here restates the runner's kill logic. Windows cannot deliver INT, TERM or HUP to a process, so the signal and group-kill tests are POSIX only; the timeout and listener tests run on both, and the once-only rule is in process_tree_once.test.ts.
import type * as ChildProcessModule from 'node:child_process'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { PIPE_DRAIN_GRACE_MS, run, runRaw } from '../src/bash_runner.js'
import { psBinary } from '../src/process_gone.js'
import { BUNDLE, tgIsolatedEnv } from './helpers/bundle.js'
import { killIfCommandLine, type KillOptions } from './helpers/kill_if_command_line.js'
import { spawnOwnedDecoy } from './helpers/owner_tied_decoy.js'
import { processAlive } from './helpers/process_alive.js'

// Every tree kill goes through spawnSync (ps on POSIX, taskkill on Windows), so counting those calls is a clock-free, immediate signal that the runner ended the tree itself rather than leaving it to the grandchild's own directory check.
const passes = vi.hoisted(() => [] as string[])
// Every child the runner starts, in order, so a test can watch the shell's own events.
const spawned = vi.hoisted(() => [] as ChildProcess[])
const treeWalks = (): string[] => passes.filter((file) => file === psBinary() || /taskkill/i.test(file))

vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof ChildProcessModule>()
  const counting = ((file: string, ...rest: unknown[]) => {
    passes.push(file)
    return (real.spawnSync as (...args: unknown[]) => unknown)(file, ...rest)
  }) as typeof real.spawnSync
  const recording = ((...args: unknown[]) => {
    const child = (real.spawn as (...a: unknown[]) => ChildProcess)(...args)
    spawned.push(child)
    return child
  }) as typeof real.spawn
  return { ...real, spawn: recording, spawnSync: counting }
})

// Taken before any test fakes the timers, so the polling below keeps real time while the runner's own timeout is the faked one.
const realSetTimeout = globalThis.setTimeout
const pause = (ms: number): Promise<void> => new Promise((resolve) => realSetTimeout(resolve, ms))

const RUNNER_TIMEOUT_SECONDS = 600

// Polls until the condition holds. The only bound is vitest's per-test timeout, so a slow machine is not failed by a clock of this file's own.
async function pollUntil(check: () => boolean): Promise<void> {
  while (!check()) await pause(25)
}

const alive = processAlive

function exitOf(child: ChildProcess): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })))
}

// Both scripts end on their own when their directory is deleted, so a test that dies midway cannot leave either one running past its cleanup.
const PARENT_SCRIPT = `
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const dir = process.argv[2]
spawn(process.execPath, [process.argv[3], dir], { stdio: 'ignore' })
setInterval(() => { if (!fs.existsSync(dir)) process.exit(0) }, 200)
`
const GRANDCHILD_SCRIPT = `
const fs = require('node:fs')
const path = require('node:path')
const dir = process.argv[2]
fs.writeFileSync(path.join(dir, 'gc.tmp'), String(process.pid))
fs.renameSync(path.join(dir, 'gc.tmp'), path.join(dir, 'gc.pid'))
setInterval(() => { if (!fs.existsSync(dir)) process.exit(0) }, 200)
`
// The parent hands the grandchild its own stdout and stderr and exits once the grandchild has recorded its pid, so the shell is gone while a descendant still holds the pipes the capture path reads. The grandchild is detached because libuv on Windows puts every non-detached child in a kill-on-close job object, so it would die with its parent and release the pipes (measured: a plain spawn from node, no token-goat code, saw the pipes close and the pid dead within 20 ms of the parent's exit; detached, the pid stayed alive and the pipes open).
const ORPHANING_PARENT_SCRIPT = `
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
spawn(process.execPath, [process.argv[3], process.argv[2]], { stdio: ['ignore', 'inherit', 'inherit'], detached: true, windowsHide: true }).unref()
setInterval(() => {
  if (!fs.existsSync(path.join(process.argv[2], 'gc.pid'))) return
  fs.writeFileSync(path.join(process.argv[2], 'parent.pid'), String(process.pid))
  process.exit(0)
}, 20)
`
// The root stays alive and starts the orphaning parent, which leaves once the holder has recorded its pid: the holder is then reparented away from the root while the root, and the pipes the holder inherited, are still live.
const ALIVE_ROOT_SCRIPT = `
const { spawn } = require('node:child_process')
const fs = require('node:fs')
spawn(process.execPath, [process.argv[4], process.argv[2], process.argv[3]], { stdio: ['ignore', 'inherit', 'inherit'] }).unref()
setInterval(() => { if (!fs.existsSync(process.argv[2])) process.exit(0) }, 200)
`
const quoted = (p: string): string => JSON.stringify(p.replace(/\\/g, '/'))

let dir: string | undefined
let isolatedBase: string | undefined
let pending: Promise<number> | undefined
let grandchildPid: number | undefined
const hosts: ChildProcess[] = []

/** Ends the grandchild this test recorded. A command line that reads back empty (Windows hides some) says nothing about whose process it is, so the pid the grandchild wrote to gc.pid in this test's own directory stands in for it while that directory exists (the grandchild leaves within one poll of the directory's deletion); a line that reads back and is not the grandchild's is still a stranger, and an unreadable pid that gc.pid does not name throws instead of being killed. */
function endGrandchild(opts: KillOptions = {}): void {
  if (grandchildPid === undefined) return
  const recorded = grandchildPid
  const named = (): number | undefined => {
    const file = dir === undefined ? undefined : path.join(dir, 'gc.pid')
    return file !== undefined && fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : undefined
  }
  killIfCommandLine(recorded, (cmd) => cmd.includes('grandchild.cjs'), { ...opts, tied: (pid) => pid === recorded && named() === pid })
}

afterEach(async () => {
  // A test that failed before the timeout fired still has a run waiting on its fake timer: fire it so the runner ends its own tree.
  if (vi.isFakeTimers()) vi.advanceTimersByTime(RUNNER_TIMEOUT_SECONDS * 1000)
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const c of hosts.splice(0)) {
    if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL')
  }
  // A grandchild whose command line could not be read is reported after the rest of the cleanup has run.
  let unreadable: unknown
  try {
    endGrandchild()
  } catch (err) {
    unreadable = err
  }
  grandchildPid = undefined
  // Deleting the directory ends the parent script, which releases any pipe it still holds so a run left pending can settle.
  for (const d of [dir, isolatedBase]) {
    if (d !== undefined) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
  dir = undefined
  isolatedBase = undefined
  if (pending !== undefined) {
    await pending
    pending = undefined
  }
  if (unreadable !== undefined) throw unreadable
})

function treeCommand(): string {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-runner-tree-'))
  const parent = path.join(dir, 'parent.cjs')
  const grandchild = path.join(dir, 'grandchild.cjs')
  fs.writeFileSync(parent, PARENT_SCRIPT)
  fs.writeFileSync(grandchild, GRANDCHILD_SCRIPT)
  return `${quoted(process.execPath)} ${quoted(parent)} ${quoted(dir)} ${quoted(grandchild)}`
}

async function grandchildIsRunning(): Promise<number> {
  const pidFile = path.join(dir!, 'gc.pid')
  await pollUntil(() => fs.existsSync(pidFile))
  const pid = Number(fs.readFileSync(pidFile, 'utf8'))
  grandchildPid = pid
  expect(alive(pid), 'the grandchild is not running before it is ended').toBe(true)
  return pid
}

/** The built CLI running the tree command, as a child of this test: the process whose death the grandchild must not survive. */
async function startHost(options: { detached?: boolean } = {}): Promise<{ host: ChildProcess; pid: number }> {
  const command = treeCommand()
  isolatedBase = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-runner-host-'))
  const host = spawn(process.execPath, [BUNDLE, 'compress', '-c', command], { stdio: 'ignore', windowsHide: true, env: tgIsolatedEnv(isolatedBase), ...options })
  hosts.push(host)
  const pid = await grandchildIsRunning()
  return { host, pid }
}

describe('a timed-out command leaves no process behind', () => {
  it('the capture path (run) kills the grandchild with the shell', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const started = run(treeCommand(), { filterName: 'generic', timeout: RUNNER_TIMEOUT_SECONDS, writeStdout: () => {}, writeStderr: () => {} })
    pending = started
    const pid = await grandchildIsRunning()
    passes.length = 0
    vi.advanceTimersByTime(RUNNER_TIMEOUT_SECONDS * 1000)
    // The tree kill is synchronous inside the timer callback, so this fails by assertion the moment the walk is missing.
    expect(treeWalks().length, `the timeout ended no process tree (spawnSync saw ${JSON.stringify(passes)})`).toBeGreaterThan(0)
    expect(await started).toBe(124)
    pending = undefined
    await pollUntil(() => !alive(pid))
  })

  it('the streaming path (runRaw) kills the grandchild with the shell', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const started = runRaw(treeCommand(), RUNNER_TIMEOUT_SECONDS)
    pending = started
    const pid = await grandchildIsRunning()
    passes.length = 0
    vi.advanceTimersByTime(RUNNER_TIMEOUT_SECONDS * 1000)
    expect(await started).toBe(124)
    pending = undefined
    expect(treeWalks().length, `the timeout ended no process tree (spawnSync saw ${JSON.stringify(passes)})`).toBeGreaterThan(0)
    await pollUntil(() => !alive(pid))
  })
})

describe('a timeout settles even when the shell has already exited', () => {
  it('the capture path returns the exited shell status 0 while a descendant holds its pipes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-runner-tree-'))
    const parent = path.join(dir, 'parent.cjs')
    const holder = path.join(dir, 'holder.cjs')
    fs.writeFileSync(parent, ORPHANING_PARENT_SCRIPT)
    fs.writeFileSync(holder, GRANDCHILD_SCRIPT)
    spawned.length = 0
    const started = run(`${quoted(process.execPath)} ${quoted(parent)} ${quoted(dir)} ${quoted(holder)}`, { filterName: 'generic', timeout: RUNNER_TIMEOUT_SECONDS, writeStdout: () => {}, writeStderr: () => {} })
    pending = started
    await grandchildIsRunning()
    const parentPidFile = path.join(dir, 'parent.pid')
    await pollUntil(() => fs.existsSync(parentPidFile) && !alive(Number(fs.readFileSync(parentPidFile, 'utf8'))))
    // The shell is a separate process from the node parent; wait on its own exit event, then one turn so the runner has seen it.
    const shell = spawned[0] as ChildProcess
    if (shell.exitCode === null && shell.signalCode === null) await exitOf(shell)
    await new Promise<void>((resolve) => setImmediate(resolve))
    vi.advanceTimersByTime(RUNNER_TIMEOUT_SECONDS * 1000)
    expect(await started, 'the shell exited 0 before the deadline, so that status is the result').toBe(0)
    pending = undefined
  })
})

// Keeps the shell in the foreground until the release file appears.
const WAITER_SCRIPT = `
const fs = require('fs')
const path = require('path')
const release = process.argv[2]
const watcher = fs.watch(path.dirname(release), () => {
  if (fs.existsSync(release)) { watcher.close(); process.exit(0) }
})
if (fs.existsSync(release)) { watcher.close(); process.exit(0) }
`

describe('a descendant that keeps the output pipes after the shell exits', () => {
  it('is ended after the drain grace, so the run settles before the deadline and the output says so', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-runner-tree-'))
    const holder = path.join(dir, 'grandchild.cjs')
    fs.writeFileSync(holder, GRANDCHILD_SCRIPT)
    spawned.length = 0
    const output: string[] = []
    let settled = false
    const waiter = path.join(dir, 'waiter.cjs')
    const release = path.join(dir, 'release')
    fs.writeFileSync(waiter, WAITER_SCRIPT)
    const started = run(`${quoted(process.execPath)} ${quoted(holder)} ${quoted(dir)} & echo held & ${quoted(process.execPath)} ${quoted(waiter)} ${quoted(release)}`, {
      filterName: 'generic',
      timeout: RUNNER_TIMEOUT_SECONDS,
      writeStdout: (s: string) => { output.push(s) },
      writeStderr: (s: string) => { output.push(s) },
    })
    pending = started
    started.then(() => { settled = true }, () => { settled = true })
    const pidFile = path.join(dir, 'gc.pid')
    await pollUntil(() => fs.existsSync(pidFile))
    const holderPid = Number(fs.readFileSync(pidFile, 'utf8'))
    grandchildPid = holderPid
    const shell = spawned[0] as ChildProcess
    try {
      expect(shell.exitCode === null && shell.signalCode === null, 'the waiter keeps the shell running until the release file').toBe(true)
      const beforeAlive = passes.length
      vi.advanceTimersByTime(PIPE_DRAIN_GRACE_MS)
      expect(passes.length, 'no process-tree call while the shell is alive: the grace starts on exit').toBe(beforeAlive)
    } finally {
      fs.writeFileSync(release, '')
    }
    await exitOf(shell)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(settled, 'the held pipe keeps the run pending once the shell has exited').toBe(false)
    const calls = passes.length
    vi.advanceTimersByTime(PIPE_DRAIN_GRACE_MS)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(passes.length, 'the grace makes a process call, one loop turn after it runs, that ends the held tree').toBeGreaterThan(calls)
    await pollUntil(() => settled)
    expect(await started, 'the shell exited 0, and that status is the result').toBe(0)
    expect(output.join(''), 'the output says a background process was ended').toContain('kept the output pipes open after the shell exited')
    await pollUntil(() => !alive(holderPid))
    pending = undefined
  })
})

// Waits for the go file, writes one line into the pipe it inherited, and records an ack once the line is in the pipe; with a third argument it then keeps writing for as long as it lives.
const LATE_WRITER_SCRIPT = `
const fs = require('node:fs')
const path = require('node:path')
const dir = process.argv[2]
fs.writeFileSync(path.join(dir, 'gc.tmp'), String(process.pid))
fs.renameSync(path.join(dir, 'gc.tmp'), path.join(dir, 'gc.pid'))
const poll = setInterval(() => {
  if (!fs.existsSync(path.join(dir, 'go'))) return
  clearInterval(poll)
  process.stdout.write('late output line\\n', () => {
    fs.writeFileSync(path.join(dir, 'ack'), '')
    if (process.argv[3] === 'forever') setInterval(() => process.stdout.write('more\\n'), 1)
  })
}, 10)
setInterval(() => { if (!fs.existsSync(dir)) process.exit(0) }, 200)
`

describe('output already in the pipe when the drain grace runs', () => {
  // Blocks this thread, the way a stalled event loop does, until the writer has put its line in the pipe: the line is waiting unread when the grace timer then runs.
  async function runWithStalledLoop(writerArg: string): Promise<{ output: string; settled: Promise<number> }> {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-runner-tree-'))
    const holder = path.join(dir, 'grandchild.cjs')
    fs.writeFileSync(holder, LATE_WRITER_SCRIPT)
    spawned.length = 0
    const output: string[] = []
    const started = run(`${quoted(process.execPath)} ${quoted(holder)} ${quoted(dir)} ${writerArg} & echo held`, {
      filterName: 'generic',
      timeout: RUNNER_TIMEOUT_SECONDS,
      writeStdout: (s: string) => { output.push(s) },
      writeStderr: (s: string) => { output.push(s) },
    })
    pending = started
    const pidFile = path.join(dir, 'gc.pid')
    await pollUntil(() => fs.existsSync(pidFile))
    grandchildPid = Number(fs.readFileSync(pidFile, 'utf8'))
    const shell = spawned[0] as ChildProcess
    if (shell.exitCode === null && shell.signalCode === null) await exitOf(shell)
    fs.writeFileSync(path.join(dir, 'go'), '')
    const gate = new Int32Array(new SharedArrayBuffer(4))
    while (!fs.existsSync(path.join(dir, 'ack'))) Atomics.wait(gate, 0, 0, 5)
    vi.advanceTimersByTime(PIPE_DRAIN_GRACE_MS)
    const code = await started
    pending = undefined
    return { output: output.join(''), settled: Promise.resolve(code) }
  }

  it('is kept: the grace reads what was waiting before it closes the pipes', async () => {
    const { output } = await runWithStalledLoop('once')
    expect(output).toContain('late output line')
    expect(output, 'the held pipes are still ended and said so').toContain('kept the output pipes open after the shell exited')
  })

  it('does not keep the run alive when the holder writes without end', async () => {
    const { output } = await runWithStalledLoop('forever')
    expect(output).toContain('late output line')
    expect(output).toContain('kept the output pipes open after the shell exited')
  })
})

describe('a timeout settles while the shell is still alive', () => {
  it('the capture path stops reading the pipes a reparented descendant holds, once the killed shell has exited', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-runner-tree-'))
    const root = path.join(dir, 'root.cjs')
    const orphaning = path.join(dir, 'parent.cjs')
    const holder = path.join(dir, 'holder.cjs')
    fs.writeFileSync(root, ALIVE_ROOT_SCRIPT)
    fs.writeFileSync(orphaning, ORPHANING_PARENT_SCRIPT)
    fs.writeFileSync(holder, GRANDCHILD_SCRIPT)
    spawned.length = 0
    const started = run(`${quoted(process.execPath)} ${quoted(root)} ${quoted(dir)} ${quoted(holder)} ${quoted(orphaning)}`, { filterName: 'generic', timeout: RUNNER_TIMEOUT_SECONDS, writeStdout: () => {}, writeStderr: () => {} })
    pending = started
    const shell = spawned[0] as ChildProcess
    await grandchildIsRunning()
    // The holder is only out of the shell's tree once the process that started it has gone.
    const parentPidFile = path.join(dir, 'parent.pid')
    await pollUntil(() => fs.existsSync(parentPidFile) && !alive(Number(fs.readFileSync(parentPidFile, 'utf8'))))
    vi.advanceTimersByTime(RUNNER_TIMEOUT_SECONDS * 1000)
    // Registered after the runner's own listener, so the runner has acted on the exit by the time this one runs.
    await exitOf(shell)
    expect(shell.stdout?.destroyed, 'the shell is gone but the runner still reads its stdout').toBe(true)
    expect(shell.stderr?.destroyed, 'the shell is gone but the runner still reads its stderr').toBe(true)
    expect(await started).toBe(124)
    pending = undefined
  })
})

describe.skipIf(process.platform === 'win32')('an interrupted token-goat leaves no process behind', () => {
  it.each(['SIGINT', 'SIGTERM', 'SIGHUP'] as const)('%s to the CLI ends the grandchild and the CLI dies of the signal', async (signal) => {
    const { host, pid } = await startHost()
    const exited = exitOf(host)
    host.kill(signal)
    expect(await exited, 'the CLI did not die of the signal it was sent').toEqual({ code: null, signal })
    await pollUntil(() => !alive(pid))
  })

  it('a group-wide SIGKILL, as a harness sends it, reaches the grandchild because the shell stays in the CLI\'s group', async () => {
    const { host, pid } = await startHost({ detached: true })
    // The group kill below can only reach the grandchild if it shares the CLI's group, which a detached shell would not: check that directly, before anything is killed.
    const pgid = Number(execFileSync('ps', ['-o', 'pgid=', '-p', String(pid)], { encoding: 'utf8' }).trim())
    expect(pgid, 'the grandchild is not in the CLI\'s process group').toBe(host.pid)
    const exited = exitOf(host)
    process.kill(-(host.pid as number), 'SIGKILL')
    await exited
    await pollUntil(() => !alive(pid))
  })
})

describe('the exit and signal hooks come off with the child', () => {
  it('a finished run leaves the process listener counts where they were', async () => {
    const events = ['exit', 'SIGINT', 'SIGTERM', 'SIGHUP'] as const
    const before = events.map((e) => process.listenerCount(e))
    const code = await run(`${quoted(process.execPath)} -e ""`, { filterName: 'generic', timeout: RUNNER_TIMEOUT_SECONDS, writeStdout: () => {}, writeStderr: () => {} })
    expect(code).toBe(0)
    expect(events.map((e) => process.listenerCount(e))).toEqual(before)
  })

  it('a live run holds one hook for each of exit, SIGINT, SIGTERM and SIGHUP until it finishes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const events = ['exit', 'SIGINT', 'SIGTERM', 'SIGHUP'] as const
    const before = events.map((e) => process.listenerCount(e))
    const started = run(treeCommand(), { filterName: 'generic', timeout: RUNNER_TIMEOUT_SECONDS, writeStdout: () => {}, writeStderr: () => {} })
    pending = started
    await grandchildIsRunning()
    events.forEach((e, k) => expect(process.listenerCount(e), `no ${e} hook while a child is live`).toBe(before[k]! + 1))
    vi.advanceTimersByTime(RUNNER_TIMEOUT_SECONDS * 1000)
    expect(await started).toBe(124)
    pending = undefined
    expect(events.map((e) => process.listenerCount(e))).toEqual(before)
  })
})

// The unreadable-line path of the cleanup above: a stand-in plays the grandchild, and the command line read is replaced by a failed one, as Windows gives for a process it hides. HAND-DERIVED from the rule in endGrandchild, not from the runner's output.
describe('the grandchild cleanup when its command line reads back empty', () => {
  const unreadable: KillOptions = { readCommandLine: () => null }

  it('ends the recorded grandchild that gc.pid in the test directory names', async () => {
    const stand = spawnOwnedDecoy(['--grandchild-stand-in'])
    try {
      const gone = new Promise<void>((resolve) => stand.once('exit', () => resolve()))
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-runner-tree-'))
      fs.writeFileSync(path.join(dir, 'gc.pid'), String(stand.pid))
      grandchildPid = stand.pid
      expect(() => endGrandchild(unreadable)).not.toThrow()
      await gone
    } finally {
      grandchildPid = undefined
      if (stand.exitCode === null && stand.signalCode === null) stand.kill('SIGKILL')
    }
  })

  it('leaves an unreadable pid alone, and throws, when gc.pid names another process', () => {
    const stand = spawnOwnedDecoy(['--grandchild-stand-in'])
    try {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-runner-tree-'))
      fs.writeFileSync(path.join(dir, 'gc.pid'), String(process.pid))
      grandchildPid = stand.pid
      expect(() => endGrandchild(unreadable)).toThrow()
      expect(stand.exitCode === null && stand.signalCode === null, 'a pid gc.pid does not name was signalled').toBe(true)
    } finally {
      grandchildPid = undefined
      if (stand.exitCode === null && stand.signalCode === null) stand.kill('SIGKILL')
    }
  })
})

/** The `prepare` script must satisfy two requirements that pull in opposite directions: 1. A dev checkout gets its git hooks wired up. Before lefthook was added as a devDependency with a `prepare` script, `.git/hooks` was empty and every guard in lefthook.yml was decorative -- so a `prepare` that quietly does nothing is a real regression, not a nit. 2. `npm install -g .` still succeeds. npm runs `prepare` in a context without this project's node_modules/.bin on PATH, where a bare `lefthook install` fails with "'lefthook' is not recognized" -- which broke the global install CLAUDE.md prescribes as the dogfood step for every CLI/hook change. Both are asserted against the real script, spawned as npm spawns it, with a fake lefthook shim standing in for the real binary so the assertion is about *invocation*, not about lefthook. */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import { waitGone } from './helpers/process_alive.js'
import { processesCarrying } from './helpers/process_listing.js'
import { killIfCommandLine } from './helpers/kill_if_command_line.js'
import { environCarries } from './helpers/proc_environ_carries.js'
import { removeTree } from './helpers/remove_tree.js'

const SCRIPT_SRC = path.resolve(__dirname, '..', 'scripts', 'install-git-hooks.mjs')

let root: string
let owned: OwnedRun | undefined

/** Lay out a fake project containing the real script, so `projectRoot` resolves inside the temp dir. */
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-prepare-'))
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true })
  fs.copyFileSync(SCRIPT_SRC, path.join(root, 'scripts', 'install-git-hooks.mjs'))
  gitIn(root, ['init', '-q'])
})

afterEach(() => {
  try {
    endOwned()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

/** The environment minus git's repo-pointing variables, so a spawned git finds the repo in its cwd. */
const CLEAN_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')))

/** Run git in `cwd` with the fixture-safe config: a fixed identity, no signing, no background gc or maintenance. */
function gitIn(cwd: string, args: string[]): void {
  const r = spawnSync(
    'git',
    ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args],
    { cwd, encoding: 'utf8', env: CLEAN_ENV },
  )
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`)
}

/** Write a fake lefthook shim into <projectDir>/node_modules/.bin that records its argv to a marker file. On Windows npm creates a `.cmd` shim, elsewhere an extensionless shell script. */
function writeFakeLefthook(projectDir: string, markerPath: string): void {
  const binDir = path.join(projectDir, 'node_modules', '.bin')
  fs.mkdirSync(binDir, { recursive: true })
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(binDir, 'lefthook.cmd'), `@echo %* > "${markerPath}"\r\n`)
  } else {
    const shim = path.join(binDir, 'lefthook')
    fs.writeFileSync(shim, `#!/bin/sh\necho "$@" > "${markerPath}"\n`)
    fs.chmodSync(shim, 0o755)
  }
}

function runPrepare(projectDir: string = root, args: string[] = []): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [path.join(projectDir, 'scripts', 'install-git-hooks.mjs'), ...args], {
    cwd: projectDir,
    encoding: 'utf8',
    env: CLEAN_ENV,
  })
  return { status: r.status, stdout: r.stdout, stderr: r.stderr }
}

describe('prepare / install-git-hooks.mjs', () => {
  it('runs `lefthook install` when lefthook is present (a dev checkout)', () => {
    const marker = path.join(root, 'invoked.txt')
    writeFakeLefthook(root, marker)

    const { status } = runPrepare()

    expect(status).toBe(0)
    // The point of the script: lefthook must actually be invoked, with `install`.
    expect(fs.existsSync(marker)).toBe(true)
    expect(fs.readFileSync(marker, 'utf8')).toContain('install')
  })

  it('exits 0 without error when lefthook is absent (global / published install)', () => {
    // No node_modules/.bin at all -- the shape npm presents during `npm install -g .`.
    const { status, stderr } = runPrepare()

    expect(status).toBe(0)
    expect(stderr).toBe('')
  })

  it.each(['--help', '-h'])('%s prints usage, exits 0 and installs nothing', (flag) => {
    // Lefthook is present, so an install that ignored the flag would run it and leave the marker.
    const marker = path.join(root, 'invoked.txt')
    writeFakeLefthook(root, marker)

    const { status, stdout } = runPrepare(root, [flag])

    expect(status).toBe(0)
    expect(stdout).toContain('Usage: node scripts/install-git-hooks.mjs')
    expect(fs.existsSync(marker)).toBe(false)
  })

  it('exits 2 with usage on an unknown argument and installs nothing', () => {
    const marker = path.join(root, 'invoked.txt')
    writeFakeLefthook(root, marker)

    const { status, stderr } = runPrepare(root, ['--bogus'])

    expect(status).toBe(2)
    expect(stderr).toContain("unknown argument '--bogus'")
    expect(stderr).toContain('Usage: node scripts/install-git-hooks.mjs')
    expect(fs.existsSync(marker)).toBe(false)
  })

  it('propagates a failure when lefthook is present but fails', () => {
    // Absence is the only thing that may be skipped; a broken lefthook must still fail loudly, otherwise the hooks silently go back to being decorative.
    const binDir = path.join(root, 'node_modules', '.bin')
    fs.mkdirSync(binDir, { recursive: true })
    if (process.platform === 'win32') {
      fs.writeFileSync(path.join(binDir, 'lefthook.cmd'), '@exit /b 3\r\n')
    } else {
      const shim = path.join(binDir, 'lefthook')
      fs.writeFileSync(shim, '#!/bin/sh\nexit 3\n')
      fs.chmodSync(shim, 0o755)
    }

    expect(runPrepare().status).toBe(3)
  })

  it('skips lefthook install inside a linked worktree, and still invokes it in the main checkout', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-prepare-wt-'))
    try {
      const main = path.join(base, 'main')
      const linked = path.join(base, 'linked')
      fs.mkdirSync(main)
      gitIn(main, ['init', '-q'])
      gitIn(main, ['commit', '-q', '--allow-empty', '-m', 'init'])
      gitIn(main, ['worktree', 'add', '-q', '--detach', linked])
      for (const dir of [main, linked]) {
        fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true })
        fs.copyFileSync(SCRIPT_SRC, path.join(dir, 'scripts', 'install-git-hooks.mjs'))
      }
      const markerMain = path.join(base, 'invoked-main.txt')
      const markerLinked = path.join(base, 'invoked-linked.txt')
      writeFakeLefthook(main, markerMain)
      writeFakeLefthook(linked, markerLinked)

      // Control: the main checkout still runs lefthook install, so the skip below is not a detector that always skips.
      expect(runPrepare(main).status).toBe(0)
      expect(fs.existsSync(markerMain)).toBe(true)

      // The linked worktree shares the main checkout's hooks, so installing from it must not run.
      expect(runPrepare(linked).status).toBe(0)
      expect(fs.existsSync(markerLinked)).toBe(false)
    } finally {
      removeTree(base)
    }
  })

  it('skips lefthook install and exits 0 when git cannot tell whether this is a worktree', () => {
    // Not a git repo: git rev-parse exits 128, so the script cannot tell a worktree from a main checkout.
    fs.rmSync(path.join(root, '.git'), { recursive: true, force: true })
    const marker = path.join(root, 'invoked.txt')
    writeFakeLefthook(root, marker)

    const { status, stderr } = runPrepare()

    expect(status).toBe(0)
    expect(stderr).toMatch(/skipped lefthook install: could not tell whether this is a linked worktree \(git rev-parse exited 128: .+\); run npm run prepare to retry/)
    expect(fs.existsSync(marker)).toBe(false)
  })

  it('exits 1 at the deadline and leaves no process it started running', async () => {
    const owner = randomBytes(16).toString('hex')
    const pidFile = path.join(root, 'stub-pid.txt')
    writeHungLefthook(root, pidFile, owner)
    owned = { owner, pidFile }
    try {
      // A file, not a pipe: the hung stub inherits stdio and would keep a pipe open past spawnSync.
      const errFd = fs.openSync(path.join(root, 'lefthook.err'), 'w')
      // Preloaded probe: records the signal listeners still held at exit; a clean run holds none.
      const probePath = path.join(root, 'listeners.probe.cjs')
      fs.writeFileSync(
        probePath,
        "process.on('exit', () => { const n = ['SIGINT', 'SIGTERM', 'SIGHUP'].map((s) => process.listenerCount(s)); " +
          "require('fs').writeFileSync(require('path').join(__dirname, 'listeners.txt'), n.join(' ')) })",
      )
      const script = path.join(root, 'scripts', 'install-git-hooks.mjs')
      const r = spawnSync(process.execPath, ['--require', probePath, script], {
        cwd: root,
        env: { ...CLEAN_ENV, TG_IGH_OWNER: owner, TG_INSTALL_GIT_HOOKS_LEFTHOOK_TIMEOUT_MS: '300' },
        stdio: ['ignore', 'ignore', errFd],
        timeout: 30_000,
        killSignal: 'SIGKILL',
      })
      fs.closeSync(errFd)
      expect(r.status).toBe(1)
      expect(fs.readFileSync(path.join(root, 'lefthook.err'), 'utf8')).toContain('did not finish within 300 ms')
      expect(fs.readFileSync(path.join(root, 'listeners.txt'), 'utf8')).toBe('0 0 0')
      // The pid file proves the stub started, so the scan below cannot pass over a stub that never ran.
      const stubPid = Number(fs.readFileSync(pidFile, 'utf8'))
      expect(stubPid).toBeGreaterThan(1)
      expect(await waitGone(stubPid)).toBe(true)
      for (const pid of ownedPids(owner)) expect(await waitGone(pid)).toBe(true)
    } finally {
      killOwned(owner)
    }
  })

  it('holds the ending-signal handlers when spawn is called', () => {
    writeFakeLefthook(root, path.join(root, 'lefthook.args'))
    const r = spawnSync(process.execPath, ['--require', writeSpawnProbe(root), path.join(root, 'scripts', 'install-git-hooks.mjs')], {
      cwd: root,
      env: CLEAN_ENV,
      stdio: 'ignore',
      timeout: 30_000,
    })
    expect(r.status).toBe(0)
    expect(fs.readFileSync(path.join(root, 'listeners-at-spawn.txt'), 'utf8')).toBe('1 1 1')
  })

  it('reports a spawn that throws as `did not start`, not as an uncaught exception', () => {
    writeFakeLefthook(root, path.join(root, 'lefthook.args'))
    const r = spawnSync(process.execPath, ['--require', writeSpawnProbe(root, { throwFromSpawn: true }), path.join(root, 'scripts', 'install-git-hooks.mjs')], {
      cwd: root,
      env: CLEAN_ENV,
      encoding: 'utf8',
      timeout: 30_000,
    })
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('did not start: spawn probe')
  })

  it.skipIf(process.platform === 'win32')('ends the lefthook tree when SIGTERM lands while the installer is inside spawn', async () => {
    const owner = randomBytes(16).toString('hex')
    const pidFile = path.join(root, 'stub-pid.txt')
    writeHungLefthook(root, pidFile, owner)
    owned = { owner, pidFile }
    // The probe holds the signal until the stub has recorded its pid, so the tree is certainly alive when SIGTERM lands.
    const r = spawnSync(process.execPath, ['--require', writeSpawnProbe(root, { pidFile }), path.join(root, 'scripts', 'install-git-hooks.mjs')], {
      cwd: root,
      env: { ...CLEAN_ENV, TG_IGH_OWNER: owner, TG_INSTALL_GIT_HOOKS_LEFTHOOK_TIMEOUT_MS: '600000' },
      stdio: 'ignore',
      timeout: 30_000,
      killSignal: 'SIGKILL',
    })
    expect(r.status).toBe(1)
    const stubPid = Number(fs.readFileSync(pidFile, 'utf8'))
    expect(stubPid).toBeGreaterThan(1)
    expect(await waitGone(stubPid)).toBe(true)
    for (const pid of ownedPids(owner)) expect(await waitGone(pid)).toBe(true)
  })

  // No Windows row: Node delivers SIGTERM as TerminateProcess there, so the installer's handler never runs.
  it.skipIf(process.platform === 'win32')('ends the lefthook tree when the installer gets SIGTERM', async () => {
    const owner = randomBytes(16).toString('hex')
    const pidFile = path.join(root, 'stub-pid.txt')
    writeHungLefthook(root, pidFile, owner)
    const errFd = fs.openSync(path.join(root, 'lefthook.err'), 'w')
    const installer = spawn(process.execPath, [path.join(root, 'scripts', 'install-git-hooks.mjs')], {
      cwd: root,
      env: { ...CLEAN_ENV, TG_IGH_OWNER: owner, TG_INSTALL_GIT_HOOKS_LEFTHOOK_TIMEOUT_MS: '600000' },
      stdio: ['ignore', 'ignore', errFd],
    })
    fs.closeSync(errFd) // the child keeps its own copy of the descriptor
    const run: OwnedRun = { owner, pidFile, installer }
    owned = run
    const exited = new Promise<void>((resolve) => installer.once('exit', () => resolve()))
    try {
      // SIGTERM is sent only after the stub has recorded its pid.
      run.watch = watchForRecordedPid(pidFile)
      await run.watch.done
      const stubPid = recordedPid(pidFile)
      installer.kill('SIGTERM')
      await exited
      expect(await waitGone(stubPid)).toBe(true)
      for (const pid of ownedPids(owner)) expect(await waitGone(pid)).toBe(true)
    } finally {
      endOwned()
    }
  })
})

/** Write a lefthook shim that records its own pid in `pidFile`, then never exits; the owner is in argv. */
function writeHungLefthook(projectDir: string, pidFile: string, owner: string): void {
  const binDir = path.join(projectDir, 'node_modules', '.bin')
  fs.mkdirSync(binDir, { recursive: true })
  if (process.platform === 'win32') {
    const code = "require('fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(function () {}, 1000)"
    // Owner token in argv: Node cannot read another process's environment on Windows.
    fs.writeFileSync(path.join(binDir, 'lefthook.cmd'), `@"${process.execPath}" -e "${code}" "${pidFile}" "${owner}"\r\n`)
  } else {
    const shim = path.join(binDir, 'lefthook')
    // The node stub carries the owner in argv; `wait` keeps the shell, and the stub, alive until the deadline.
    fs.writeFileSync(shim, `#!/bin/sh\n"${process.execPath}" -e "setTimeout(function () {}, 600000)" "${owner}" &\necho "$!" > "${pidFile}"\nwait\n`)
    fs.chmodSync(shim, 0o755)
  }
}

/** Preload that wraps child_process.spawn: it writes the signal listeners held at the spawn call to listeners-at-spawn.txt. `throwFromSpawn` makes that call throw. With `pidFile`, it polls (with a deadline) until the stub has recorded its pid, then sends SIGTERM to this process right after spawn returns. */
function writeSpawnProbe(dir: string, options: { pidFile?: string; throwFromSpawn?: boolean } = {}): string {
  const probePath = path.join(dir, 'spawn.probe.cjs')
  const kill =
    options.pidFile === undefined
      ? []
      : [
          `const pidFile = ${JSON.stringify(options.pidFile)}`,
          "const ready = () => { try { return Number(fs.readFileSync(pidFile, 'utf8')) > 1 } catch { return false } }",
          'const deadline = Date.now() + 20000',
          'while (!ready()) {',
          "  if (Date.now() > deadline) throw new Error('stub never recorded a pid')",
          '  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)',
          '}',
          "process.kill(process.pid, 'SIGTERM')",
        ]
  fs.writeFileSync(
    probePath,
    [
      "const fs = require('fs')",
      "const path = require('path')",
      "const cp = require('child_process')",
      'const realSpawn = cp.spawn',
      'cp.spawn = function (...args) {',
      "  const n = ['SIGINT', 'SIGTERM', 'SIGHUP'].map((s) => process.listenerCount(s))",
      "  fs.writeFileSync(path.join(__dirname, 'listeners-at-spawn.txt'), n.join(' '))",
      options.throwFromSpawn === true ? "  throw new Error('spawn probe')" : '  const child = realSpawn.apply(this, args)',
      ...kill,
      '  return child',
      '}',
    ].join('\n'),
  )
  return probePath
}

/** Pids of live processes this run started with owner: command line on Windows, environment on POSIX. */
function ownedPids(owner: string): number[] {
  if (process.platform === 'win32') return processesCarrying(owner)
  if (process.platform === 'linux') {
    return fs
      .readdirSync('/proc')
      .filter((entry) => /^\d+$/.test(entry))
      .map(Number)
      .filter((pid) => environCarries(pid, `TG_IGH_OWNER=${owner}`))
  }
  // macOS: ps -E appends each process's environment to its command line; unverified here.
  const r = spawnSync('ps', ['-E', '-ww', '-A', '-o', 'pid=,command='], { encoding: 'utf8', timeout: 20_000 })
  if (r.status !== 0) throw new Error(`ps -E failed: ${r.stderr}`)
  return r.stdout
    .split('\n')
    .filter((line) => line.includes(`TG_IGH_OWNER=${owner}`))
    .map((line) => Number(line.trim().split(/\s+/)[0]))
}

/** What a row started and must reap even when its own assertions or its timeout fail first. */
interface OwnedRun {
  owner: string
  pidFile: string
  installer?: ChildProcess
  watch?: { done: Promise<void>; close: () => void }
}

/** The pid a stub recorded in `file`, or 0 while the file does not exist yet. */
function recordedPid(file: string): number {
  return fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : 0
}

/** Resolves once `file` holds a pid; a directory watch wakes the wait, and the row's own timeout ends one that never does. */
function watchForRecordedPid(file: string): { done: Promise<void>; close: () => void } {
  let watcher: fs.FSWatcher | undefined
  const done = new Promise<void>((resolve, reject) => {
    watcher = fs.watch(path.dirname(file), () => {
      if (recordedPid(file) > 1) resolve()
    })
    watcher.on('error', reject)
    if (recordedPid(file) > 1) resolve()
  })
  return {
    done,
    close: () => {
      watcher?.close()
      watcher = undefined
    },
  }
}

/** Reaps the current row's run: its watch, the installer if still alive, the recorded stub tree, and any process carrying the owner. */
function endOwned(): void {
  const run = owned
  owned = undefined
  if (run === undefined) return
  run.watch?.close()
  if (run.installer !== undefined && run.installer.exitCode === null && run.installer.signalCode === null) {
    run.installer.kill('SIGKILL')
  }
  const stub = recordedPid(run.pidFile)
  if (stub > 1) killIfCommandLine(stub, (commandLine) => commandLine.includes(run.owner), { tree: true })
  killOwned(run.owner)
}

/** End every process this run started with owner, so a failed assertion cannot leave a stub running. */
function killOwned(owner: string): void {
  for (const pid of ownedPids(owner)) killIfCommandLine(pid, (commandLine) => commandLine.includes(owner), { tree: true })
}

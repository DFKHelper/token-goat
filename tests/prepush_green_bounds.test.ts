import { EventEmitter } from 'node:events'
import * as childProcess from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type * as nodeFs from 'node:fs'
import * as prepush from '../scripts/prepush-green.mjs'

const fsHooks = vi.hoisted(() => ({ rmSync: undefined as ((...args: unknown[]) => unknown) | undefined }))
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof nodeFs>()
  return { ...actual, rmSync: (...args: Parameters<typeof nodeFs.rmSync>) => (fsHooks.rmSync ? fsHooks.rmSync(...args) : actual.rmSync(...args)) }
})

// Fault seams for the calls the tool makes to git and taskkill. A row sets one to make a call fail or stall; an unset seam runs the real call.
const hooks = vi.hoisted(() => ({
  spawn: undefined as undefined | ((args: readonly string[]) => unknown),
  taskkill: undefined as undefined | ((args: readonly string[], opts: childProcess.SpawnSyncOptions) => { status: number | null }),
}))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof childProcess>()
  return {
    ...actual,
    spawn: (cmd: string, args: readonly string[], opts: childProcess.SpawnOptions) => hooks.spawn?.(args) ?? actual.spawn(cmd, args, opts),
    spawnSync: (cmd: string, args: readonly string[], opts: childProcess.SpawnSyncOptions) =>
      cmd === 'taskkill' && hooks.taskkill ? hooks.taskkill(args, opts) : actual.spawnSync(cmd, args, opts),
  }
})

// Beyond any OS pid range, so a kill that reached the real process table would find nothing
const FAKE_PID = 1_999_999_999
const made: EventEmitter[] = []

// A git stand-in that never finishes unless a row ends it; its stdout and destroy are recorded so the row can check the pipe was closed
function fakeChild(pid: number | undefined = FAKE_PID) {
  const child = Object.assign(new EventEmitter(), {
    pid,
    stdout: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
    kill: vi.fn(() => true),
    // as on a real ChildProcess, set before exit is emitted; win32 killTree reads both to skip an exited pid
    exitCode: null as number | null,
    signalCode: null as string | null,
  })
  made.push(child)
  return child
}

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value })
}

beforeEach(() => {
  // Stubbed before any call so a row that reaches kill sends no signal
  vi.spyOn(process, 'kill').mockImplementation(() => true)
  hooks.taskkill = () => ({ status: 0 })
})

afterEach(() => {
  for (const child of made.splice(0)) {
    child.emit('exit', null)
    // a child whose pipes stay open stays in the live set until it closes, so close it too
    child.emit('close', null)
  }
  hooks.spawn = undefined
  hooks.taskkill = undefined
  if (realPlatform) Object.defineProperty(process, 'platform', realPlatform)
  vi.restoreAllMocks()
})

const GIT_VARS = ['GIT_INDEX_FILE', 'GIT_DIR', 'GIT_WORK_TREE'] as const
const savedGit: Record<string, string | undefined> = {}
const dirs: string[] = []

beforeAll(() => {
  for (const name of GIT_VARS) {
    savedGit[name] = process.env[name]
    delete process.env[name]
  }
})

afterAll(() => {
  for (const name of GIT_VARS) {
    if (savedGit[name] === undefined) delete process.env[name]
    else process.env[name] = savedGit[name]
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function git(dir: string, ...args: string[]): string {
  return childProcess.execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: 'pipe' }).trim()
}

// A repo with one commit and one force-added ignored file, the staged entry a lost index lookup would drop
function makeRepo(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'prepush-bounds-'))
  dirs.push(dir)
  git(dir, 'init', '-q')
  git(dir, 'config', 'user.email', 'bounds@example.invalid')
  git(dir, 'config', 'user.name', 'bounds')
  writeFileSync(path.join(dir, 'tracked.txt'), 'one\n')
  writeFileSync(path.join(dir, '.gitignore'), 'secret.log\n')
  git(dir, 'add', 'tracked.txt', '.gitignore')
  git(dir, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'base')
  writeFileSync(path.join(dir, 'secret.log'), 'staged\n')
  git(dir, 'add', '-f', 'secret.log')
  return dir
}

// A git stand-in: writes its stdout, then ends with the code on the next tick, after listeners attach
function exitingChild(code: number, stdout?: Buffer) {
  const child = fakeChild()
  process.nextTick(() => {
    if (stdout) child.stdout.emit('data', stdout)
    child.emit('close', code)
  })
  return child
}

describe('prepush-green bounds', () => {
  it('bounds the Windows taskkill, and when it fails ends the owned child and closes its pipe', async () => {
    setPlatform('win32')
    const timeouts: Array<number | undefined> = []
    hooks.taskkill = (_args, opts) => {
      timeouts.push(opts.timeout)
      return { status: 1 }
    }
    const child = fakeChild()
    // the fallback kill emits exit, so the bounded wait for a killed git ends at once
    child.kill.mockImplementation(() => {
      child.emit('exit', null)
      return true
    })
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    // The first git call stalls past its 1 ms budget, so the snapshot timer runs killTree on it
    hooks.spawn = () => child
    expect(await prepush.treeId(process.cwd(), 1)).toBeNull()
    expect(timeouts).toEqual([expect.any(Number)])
    expect(child.kill).toHaveBeenCalledTimes(1)
    expect(child.stdout.destroy).toHaveBeenCalledTimes(1)
  })

  it('settles a snapshot git whose timeout kill throws, so treeId still resolves', async () => {
    setPlatform('win32')
    const child = fakeChild()
    // the kill emits exit before it throws, so the snapshot settles without waiting out the exit bound
    hooks.taskkill = () => {
      child.emit('exit', null)
      throw Object.assign(new Error('spawn EPERM'), { code: 'EPERM' })
    }
    hooks.spawn = () => child
    const warn = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    expect(await prepush.treeId(process.cwd(), 1)).toBeNull()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('snapshot git could not be ended'))
  })

  it('ends treeId with null when the index lookup fails, rather than hashing HEAD without the staged file', async () => {
    const dir = makeRepo()
    // `git rev-parse --git-path index` exits nonzero, so the real index cannot be read
    hooks.spawn = (args) => (args.includes('--git-path') ? exitingChild(1) : undefined)
    expect(await prepush.treeId(dir)).toBeNull()
  })

  it('ends treeId with null when the index lookup exits 0 with empty stdout, rather than hashing HEAD', async () => {
    const dir = makeRepo()
    // `git rev-parse --git-path index` exits 0 with no output, so the real index path is unknown
    hooks.spawn = (args) => (args.includes('--git-path') ? exitingChild(0) : undefined)
    expect(await prepush.treeId(dir)).toBeNull()
  })

  it('still hashes the staged index when the lookup succeeds', async () => {
    const dir = makeRepo()
    expect(await prepush.treeId(dir)).toMatch(/^[0-9a-f]{40,64}$/)
  })

  it('a flagged root file leaves no tree id when treeId runs from a subfolder', async () => {
    const dir = makeRepo()
    const sub = path.join(dir, 'pkg')
    mkdirSync(sub)
    // git add -A skips assume-unchanged entries, so the flag scan must cover the whole repo, not the subfolder
    git(dir, 'update-index', '--assume-unchanged', 'tracked.txt')
    expect(await prepush.treeId(sub)).toBeNull()
  })

  it('refuses a listing past the stdout cap: treeId is null, and the git child is ended, not hashed truncated', async () => {
    const dir = makeRepo()
    const listings: Array<ReturnType<typeof exitingChild>> = []
    hooks.spawn = (args) => {
      if (!args.includes('ls-files')) return undefined
      const child = exitingChild(0, Buffer.alloc(64 * 1024 * 1024 + 1))
      listings.push(child)
      return child
    }
    expect(await prepush.treeId(dir)).toBeNull()
    expect(listings).toHaveLength(1)
    expect(listings[0].stdout.destroy).toHaveBeenCalledTimes(1)
  })

  it('keeps a listing under the stdout cap', async () => {
    const dir = makeRepo()
    hooks.spawn = (args) => (args.includes('ls-files') ? exitingChild(0, Buffer.from('H tracked.txt\n')) : undefined)
    expect(await prepush.treeId(dir)).toMatch(/^[0-9a-f]{40,64}$/)
  })

  it('sends no signal for a child with no real pid, on either platform', () => {
    const taskkill = vi.fn(() => ({ status: 0 }))
    hooks.taskkill = taskkill
    for (const pid of [undefined, 0, 1]) {
      setPlatform('win32')
      prepush.killTree({ pid })
      setPlatform('linux')
      prepush.killTree({ pid })
    }
    expect(taskkill).not.toHaveBeenCalled()
    expect(process.kill).not.toHaveBeenCalled()
  })

  it('ends every owned tree on SIGINT, exits 130, and the returned function removes the handlers', async () => {
    setPlatform('linux')
    const child = fakeChild()
    hooks.spawn = () => child
    const pending = prepush.repoRoot(process.cwd(), 60_000)
    const exit = vi.fn()
    const stop = prepush.stopOnSignals(exit)
    try {
      process.emit('SIGINT')
      expect(exit).toHaveBeenCalledWith(130)
      expect(process.kill).toHaveBeenCalledWith(-FAKE_PID, 'SIGKILL')
    } finally {
      stop()
    }
    child.emit('close', null)
    expect(await pending).toBeNull()
  })

  it('ends every owned tree on SIGTERM, exits 143, and the returned function removes the handlers', async () => {
    setPlatform('linux')
    const child = fakeChild()
    hooks.spawn = () => child
    const pending = prepush.repoRoot(process.cwd(), 60_000)
    const exit = vi.fn()
    const stop = prepush.stopOnSignals(exit)
    try {
      process.emit('SIGTERM')
      expect(exit).toHaveBeenCalledWith(143)
      expect(process.kill).toHaveBeenCalledWith(-FAKE_PID, 'SIGKILL')
    } finally {
      stop()
    }
    child.emit('close', null)
    expect(await pending).toBeNull()
  })

  // SIGHUP is never delivered on win32, so the row would exercise only a synthetic emit there.
  it.skipIf(process.platform === 'win32')('ends every owned tree on SIGHUP, exits 129, and the returned function removes the handlers', async () => {
    setPlatform('linux')
    const child = fakeChild()
    hooks.spawn = () => child
    const pending = prepush.repoRoot(process.cwd(), 60_000)
    const exit = vi.fn()
    const stop = prepush.stopOnSignals(exit)
    try {
      process.emit('SIGHUP')
      expect(exit).toHaveBeenCalledWith(129)
      expect(process.kill).toHaveBeenCalledWith(-FAKE_PID, 'SIGKILL')
    } finally {
      stop()
    }
    child.emit('close', null)
    expect(await pending).toBeNull()
  })

  it('treats a root lookup that prints nothing as no root: the check runs in cwd and no store is used', async () => {
    setPlatform('linux')
    const child = fakeChild()
    hooks.spawn = () => child
    const pending = prepush.repoRoot(process.cwd(), 60_000)
    child.emit('close', 0)
    expect(await pending).toBeNull()
    hooks.spawn = undefined
    // With no root there is no store, so runChecked neither reads nor writes a green record.
    expect(await prepush.storePath(null, process.env)).toBeNull()
    const dir = mkdtempSync(path.join(tmpdir(), 'prepush-null-root-'))
    const marker = path.join(dir, 'ran')
    try {
      const cmd = [process.execPath, '-e', 'require("node:fs").writeFileSync(process.argv[1], "ran")', marker]
      const status = await prepush.runChecked(null, 'null-root', prepush.STATIC_LEG, cmd, process.env, undefined)
      expect(status).toBe(0)
      expect(existsSync(marker), 'the check did not run').toBe(true)
      rmSync(marker)
      expect(await prepush.runChecked(null, 'null-root', prepush.STATIC_LEG, cmd, process.env, undefined)).toBe(0)
      expect(existsSync(marker), 'the second run reused a green record and the check did not run').toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('bounds the repo-root lookup: a git that never answers is ended and no root is returned', async () => {
    setPlatform('linux')
    const child = fakeChild()
    hooks.spawn = () => child
    // the kill emits exit, so the bounded wait for a killed git ends at once
    vi.mocked(process.kill).mockImplementation(() => {
      child.emit('exit', null, 'SIGKILL')
      return true
    })
    expect(await prepush.repoRoot(process.cwd(), 50)).toBeNull()
    expect(process.kill).toHaveBeenCalledWith(-FAKE_PID, 'SIGKILL')
  })

  it('warns on stderr when the temp index cannot be removed, and still returns the id', async () => {
    const dir = makeRepo()
    const warn = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    fsHooks.rmSync = () => {
      throw new Error('EBUSY: resource busy or locked')
    }
    try {
      expect(await prepush.treeId(dir)).toMatch(/^[0-9a-f]{40,64}$/)
    } finally {
      fsHooks.rmSync = undefined
    }
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not remove temp index'))
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('EBUSY: resource busy or locked'))
  })

  for (const platform of ['linux', 'win32'] as const) {
    for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]] as const) {
      it(`ends a runChecked check when ${signal} arrives (${platform})`, async () => {
        setPlatform(platform)
        const check = fakeChild()
        const taskkill = vi.fn(() => ({ status: 0 }))
        hooks.taskkill = taskkill
        const started = new Promise<void>((resolve) => {
          hooks.spawn = (args) => {
            // storePath asks git for the common dir first; every other spawn is the check
            if (args[0] === 'rev-parse') return exitingChild(0)
            resolve()
            return check
          }
        })
        const exit = vi.fn()
        const stop = prepush.stopOnSignals(exit)
        try {
          // a blank store skips the tree id, so the check is the first spawn after the store lookup
          const env = { ...process.env, PREPUSH_GREEN_STORE: '' }
          const pending = prepush.runChecked(process.cwd(), 'stop-signal', prepush.STATIC_LEG, [process.execPath, '-e', '0'], env)
          await Promise.race([started, pending])
          process.emit(signal)
          expect(exit).toHaveBeenCalledWith(code)
          if (platform === 'win32') {
            expect(taskkill).toHaveBeenCalledWith(expect.arrayContaining([String(FAKE_PID)]), expect.anything())
          } else {
            expect(process.kill).toHaveBeenCalledWith(-FAKE_PID, 'SIGKILL')
          }
          check.emit('exit', null, signal)
          expect(await pending).toBe(1)
        } finally {
          stop()
        }
      })
    }
  }

  it('ends a runChecked check that outlives its deadline, and fails it naming the check', async () => {
    setPlatform('linux')
    const check = fakeChild()
    const started = new Promise<void>((resolve) => {
      hooks.spawn = (args) => {
        if (args[0] === 'rev-parse') return exitingChild(0)
        resolve()
        return check
      }
    })
    // the kill emits exit, so the check settles on the kill and not on a clock
    vi.mocked(process.kill).mockImplementation(() => {
      check.emit('exit', null, 'SIGKILL')
      return true
    })
    const warn = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const env = { ...process.env, PREPUSH_GREEN_STORE: '' }
    const deadlineMs = 50
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      let outcome: number | undefined
      const settled = prepush.runChecked(process.cwd(), 'never-exits', prepush.STATIC_LEG, [process.execPath, '-e', '0'], env, undefined, deadlineMs)
      void settled.then((code) => {
        outcome = code
      })
      // the check is spawned before the clock moves, so its deadline timer is armed when time advances
      await started
      // advancing past the deadline fires it; a timer that never fires leaves outcome unset
      await vi.advanceTimersByTimeAsync(deadlineMs + 1)
      expect(outcome).toBe(124)
      expect(process.kill).toHaveBeenCalledWith(-FAKE_PID, 'SIGKILL')
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('never-exits'))
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`${deadlineMs / 1000} s deadline`))
    } finally {
      vi.useRealTimers()
    }
  })

  for (const platform of ['linux', 'win32'] as const) {
    it(`settles an overdue check whose kill never emits exit (${platform})`, async () => {
      setPlatform(platform)
      const taskkill = vi.fn(() => ({ status: 0 }))
      hooks.taskkill = taskkill
      const check = fakeChild()
      const started = new Promise<void>((resolve) => {
        hooks.spawn = (args) => {
          if (args[0] === 'rev-parse') return exitingChild(0)
          resolve()
          return check
        }
      })
      const warn = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
      const env = { ...process.env, PREPUSH_GREEN_STORE: '' }
      const deadlineMs = 50
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        let outcome: number | undefined
        const settled = prepush.runChecked(process.cwd(), 'kill-no-exit', prepush.STATIC_LEG, [process.execPath, '-e', '0'], env, undefined, deadlineMs)
        void settled.then((code) => {
          outcome = code
        })
        await started
        await vi.advanceTimersByTimeAsync(deadlineMs)
        // the kill went out and no exit followed, so the reap bound is the only timer left to fire
        await vi.runOnlyPendingTimersAsync()
        expect(outcome).toBe(124)
        // the kill reached its seam before the row settled without an exit
        if (platform === 'win32') {
          expect(taskkill).toHaveBeenCalledWith(['/T', '/F', '/PID', String(FAKE_PID)], expect.anything())
        } else {
          expect(process.kill).toHaveBeenCalledWith(-FAKE_PID, 'SIGKILL')
        }
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('did not exit after the kill'))
        expect(warn).toHaveBeenCalledWith(expect.stringContaining(`pid ${FAKE_PID} may survive`))
      } finally {
        vi.useRealTimers()
      }
    })

    it(`settles an overdue check whose kill throws (${platform})`, async () => {
      setPlatform(platform)
      const taskkill = vi.fn(() => {
        throw new Error('taskkill could not start')
      })
      if (platform === 'win32') {
        hooks.taskkill = taskkill
      } else {
        vi.mocked(process.kill).mockImplementation(() => {
          throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' })
        })
      }
      const check = fakeChild()
      const started = new Promise<void>((resolve) => {
        hooks.spawn = (args) => {
          if (args[0] === 'rev-parse') return exitingChild(0)
          resolve()
          return check
        }
      })
      const warn = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
      const env = { ...process.env, PREPUSH_GREEN_STORE: '' }
      const deadlineMs = 50
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        let outcome: number | undefined
        const settled = prepush.runChecked(process.cwd(), 'kill-throws', prepush.STATIC_LEG, [process.execPath, '-e', '0'], env, undefined, deadlineMs)
        void settled.then((code) => {
          outcome = code
        })
        await started
        await vi.advanceTimersByTimeAsync(deadlineMs)
        await vi.runOnlyPendingTimersAsync()
        expect(outcome).toBe(124)
        // the throw came from the kill seam, so the kill was reached before the row settled
        if (platform === 'win32') {
          expect(taskkill).toHaveBeenCalledWith(['/T', '/F', '/PID', String(FAKE_PID)], expect.anything())
        } else {
          expect(process.kill).toHaveBeenCalledWith(-FAKE_PID, 'SIGKILL')
        }
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not be ended'))
      } finally {
        vi.useRealTimers()
      }
    })
  }

  for (const platform of ['linux', 'win32'] as const) {
    it(`${platform === 'win32' ? 'sends no taskkill to' : 'still signals the group of'} a child that already exited (${platform})`, () => {
      setPlatform(platform)
      const taskkill = vi.fn(() => ({ status: 0 }))
      hooks.taskkill = taskkill
      const exited = fakeChild()
      exited.exitCode = 0
      const signalled = fakeChild()
      signalled.signalCode = 'SIGTERM'
      prepush.killTree(exited)
      prepush.killTree(signalled)
      if (platform === 'win32') {
        // taskkill names a pid by number, so an exited pid may name another process by now
        expect(taskkill).not.toHaveBeenCalled()
        expect(process.kill).not.toHaveBeenCalled()
      } else {
        // a POSIX group outlives an exited leader while a member lives, so both children are signaled
        expect(process.kill).toHaveBeenCalledWith(-FAKE_PID, 'SIGKILL')
        expect(process.kill).toHaveBeenCalledTimes(2)
      }
      expect(exited.kill).not.toHaveBeenCalled()
      expect(signalled.kill).not.toHaveBeenCalled()
    })
  }

  it('clears a runChecked check deadline timer when the check exits on its own', async () => {
    setPlatform('linux')
    const check = fakeChild()
    const started = new Promise<void>((resolve) => {
      hooks.spawn = (args) => {
        if (args[0] === 'rev-parse') return exitingChild(0)
        resolve()
        return check
      }
    })
    const env = { ...process.env, PREPUSH_GREEN_STORE: '' }
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const pending = prepush.runChecked(process.cwd(), 'exits-on-its-own', prepush.STATIC_LEG, [process.execPath, '-e', '0'], env, undefined, 60_000)
      await started
      expect(vi.getTimerCount()).toBe(1)
      check.emit('exit', 0, null)
      expect(await pending).toBe(0)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  for (const platform of ['linux', 'win32'] as const) {
    it(`keeps a snapshot git in the live set until its pipes close, so a stop after its exit ${platform === 'win32' ? 'sends no kill' : 'still ends the tree'} (${platform})`, async () => {
      setPlatform(platform)
      const taskkill = vi.fn(() => ({ status: 0 }))
      hooks.taskkill = taskkill
      const child = fakeChild()
      hooks.spawn = () => child
      const pending = prepush.repoRoot(process.cwd(), 60_000)
      // the git has exited, but its group may still hold a member; win32 never signals an exited pid
      child.exitCode = 0
      child.emit('exit', 0, null)
      const exit = vi.fn()
      const stop = prepush.stopOnSignals(exit)
      try {
        process.emit('SIGTERM')
        expect(exit).toHaveBeenCalledWith(143)
        if (platform === 'win32') {
          expect(taskkill).not.toHaveBeenCalled()
        } else {
          expect(process.kill).toHaveBeenCalledWith(-FAKE_PID, 'SIGKILL')
        }
      } finally {
        stop()
      }
      child.emit('close', 0)
      expect(await pending).toBeNull()
    })
  }

  it('drops a check whose spawn failed from the live set once its close follows the error', async () => {
    setPlatform('linux')
    const check = fakeChild()
    const started = new Promise<void>((resolve) => {
      hooks.spawn = (args) => {
        if (args[0] === 'rev-parse') return exitingChild(0)
        resolve()
        return check
      }
    })
    const env = { ...process.env, PREPUSH_GREEN_STORE: '' }
    const pending = prepush.runChecked(process.cwd(), 'spawn-fails', prepush.STATIC_LEG, ['no-such-check'], env, undefined, 60_000)
    await started
    // Node emits 'error' then 'close' for a failed spawn (ENOENT) and never 'exit'
    check.emit('error', Object.assign(new Error('spawn no-such-check ENOENT'), { code: 'ENOENT' }))
    check.emit('close', -2, null)
    expect(await pending).toBe(1)
    const exit = vi.fn()
    const stop = prepush.stopOnSignals(exit)
    try {
      process.emit('SIGTERM')
      expect(exit).toHaveBeenCalledWith(143)
      expect(process.kill).not.toHaveBeenCalledWith(-FAKE_PID, 'SIGKILL')
    } finally {
      stop()
    }
  })

  it('ends the second live tree when the first kill throws, and names the error code once', async () => {
    setPlatform('linux')
    const first = fakeChild(FAKE_PID)
    const second = fakeChild(FAKE_PID - 1)
    const children = [first, second]
    hooks.spawn = () => children.shift()
    const pendingFirst = prepush.repoRoot(process.cwd(), 60_000)
    const pendingSecond = prepush.repoRoot(process.cwd(), 60_000)
    vi.mocked(process.kill).mockImplementation((pid) => {
      if (pid === -FAKE_PID) throw Object.assign(new Error('kill refused'), { code: 'EPERM' })
      return true
    })
    const warn = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const exit = vi.fn()
    const stop = prepush.stopOnSignals(exit)
    try {
      process.emit('SIGTERM')
      expect(exit).toHaveBeenCalledWith(143)
      expect(process.kill).toHaveBeenCalledWith(-(FAKE_PID - 1), 'SIGKILL')
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('EPERM'))
    } finally {
      stop()
    }
    for (const child of [first, second]) child.emit('close', 0)
    expect(await pendingFirst).toBeNull()
    expect(await pendingSecond).toBeNull()
  })

  it('names the pid on stderr when taskkill fails, and still ends the top process', () => {
    setPlatform('win32')
    hooks.taskkill = () => ({ status: 1 })
    const warn = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const child = fakeChild()
    prepush.killTree(child)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`pid ${FAKE_PID}`))
    expect(child.kill).toHaveBeenCalledTimes(1)
  })

  it('ends the process group on POSIX and writes no taskkill warning', () => {
    setPlatform('linux')
    const warn = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    prepush.killTree(fakeChild())
    expect(process.kill).toHaveBeenCalledWith(-FAKE_PID, 'SIGKILL')
    expect(warn).not.toHaveBeenCalled()
  })

  it.skipIf(process.platform === 'win32')('a real group kill ends a detached shell and the sleep it backgrounds', async () => {
    // the beforeEach stub would hide the real signal, so this row restores the real process.kill
    vi.mocked(process.kill).mockRestore()
    const alive = (pid: number): boolean => {
      try {
        process.kill(pid, 0)
        return true
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ESRCH') return false
        throw err
      }
    }
    // detached makes the shell its own group leader, so the group kill reaches the sleep it backgrounds
    const leader = childProcess.spawn('sh', ['-c', 'sleep 30 & echo $!; wait'], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
    onTestFinished(() => {
      // ends the group on every exit, including a timeout that abandons this body
      if (leader.exitCode === null && leader.signalCode === null) prepush.killTree(leader)
    })
    const exited = new Promise<void>((resolve) => leader.once('exit', () => resolve()))
    const grandchild = await new Promise<number>((resolve) => {
      leader.stdout.once('data', (chunk: Buffer) => resolve(Number(chunk.toString().trim())))
    })
    expect(alive(grandchild)).toBe(true)
    prepush.killTree(leader)
    await exited
    // a zombie not yet reaped by init still answers kill(pid, 0), so the poll is bounded
    await vi.waitFor(() => expect(alive(grandchild)).toBe(false), { timeout: 5_000, interval: 25 })
  })

  it('removes the temp index only after a killed snapshot git has exited', async () => {
    setPlatform('win32')
    const stalled = fakeChild()
    const addStarted = new Promise<void>((resolve) => {
      hooks.spawn = (args) => {
        if (!args.includes('add')) return exitingChild(0, Buffer.from('/nonexistent-token-goat-test/.git\n'))
        resolve()
        return stalled
      }
    })
    const removed = vi.fn()
    fsHooks.rmSync = removed
    try {
      const pending = prepush.treeId(process.cwd())
      await addStarted
      // snapshotGit attaches its exit listener once it has killed git: that attach is the event to wait for
      const exitWaiting = new Promise<void>((resolve) => {
        stalled.on('newListener', (event) => {
          if (event === 'exit') resolve()
        })
      })
      // a chunk past the cap makes snapshotGit end its tree at once
      stalled.stdout.emit('data', Buffer.alloc(64 * 1024 * 1024 + 1))
      await exitWaiting
      expect(removed).not.toHaveBeenCalled()
      stalled.emit('exit', null, 'SIGKILL')
      expect(await pending).toBeNull()
      const paths = removed.mock.calls.map((call) => call[0])
      expect(paths).toEqual(expect.arrayContaining([expect.stringMatching(/token-goat-green-.*\.index$/), expect.stringMatching(/\.index\.lock$/)]))
    } finally {
      fsHooks.rmSync = undefined
    }
  })
})

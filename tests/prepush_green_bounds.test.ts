import { EventEmitter } from 'node:events'
import * as childProcess from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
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
    hooks.spawn = (args) => (args[0] === 'rev-parse' ? exitingChild(0) : check)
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

  it('keeps a snapshot git in the live set until its pipes close, so a stop after its exit still ends the tree', async () => {
    setPlatform('linux')
    const child = fakeChild()
    hooks.spawn = () => child
    const pending = prepush.repoRoot(process.cwd(), 60_000)
    // the git exits while a grandchild may still hold its pipes, so its tree stays owned until close
    child.emit('exit', 0, null)
    const exit = vi.fn()
    const stop = prepush.stopOnSignals(exit)
    try {
      process.emit('SIGTERM')
      expect(exit).toHaveBeenCalledWith(143)
      expect(process.kill).toHaveBeenCalledWith(-FAKE_PID, 'SIGKILL')
    } finally {
      stop()
    }
    child.emit('close', 0)
    expect(await pending).toBeNull()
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

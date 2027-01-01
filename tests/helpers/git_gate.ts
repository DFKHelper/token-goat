// A gate a real git blocks on until the test lets it go, with an event for the moment git reached it. PROVENANCE: CAPTURE. Measured on this machine's Windows git and on WSL Ubuntu git (see tests/git_gate.test.ts): a config include served by a Windows named pipe, or by a POSIX FIFO, leaves `git rev-parse` blocked until the serving end closes, after which git exits 0 with its normal answer. Also measured, for `holding`: on WSL Ubuntu git 2.43.0 a write to the FIFO succeeds while git holds it and fails with EPIPE after that git was killed with SIGKILL, and on Windows a killed git closes its pipe connection (the row in tests/git_gate.test.ts). This is not the lock-file of tests/run_git_timeout_reaps_git.test.ts: that one blocks `git pack-refs` only, and neither `rev-parse --show-toplevel` nor `ls-files` (the worker's reconcile commands) waits on any lock file.
import { execFileSync } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import * as net from 'node:net'
import * as os from 'node:os'
import * as path from 'node:path'
import { removeTree } from './remove_tree.js'

export interface GitGate {
  /** Environment variables that make every git started with them read the gate as a config include, and so block on it until {@link release}. */
  readonly env: Readonly<Record<string, string>>
  /** Resolves, with the 1-based ordinal of that read among all the reads the gate has seen (those {@link openGitGate}'s `passFirst` let through count), once a git has opened the gate and is blocked reading it; a test that expects the Nth read to be the held one asserts the ordinal, and a gate that held an earlier read names it instead of leaving the test waiting. It resolves on the event loop of the process holding the gate, so a caller that blocked that loop on the git (a synchronous spawn) never sees it resolve. */
  readonly reached: Promise<number>
  /** Whether a git still holds the gate, read now. Windows: a connection a git made that has not closed (the pipe closes when the git process ends, however it ends; the close arrives on the event loop of the process holding the gate, so a loop that was blocked still shows a git that has ended). POSIX: whether a reader still has the FIFO open, probed by opening its write end without blocking, which fails with ENXIO once every reader has gone; nothing is written, so polling in a loop leaves git nothing to read. False once released or disposed. */
  holding(): boolean
  /** How many times a git has opened the gate so far, those it let through ({@link openGitGate}'s `passFirst`) and those it held. One git may open it more than once (it reads its configuration in more than one step), so this is the count of reads, not of processes; a test that must pass exactly one git's reads measures them with a gate of its own first. */
  connections(): number
  /** Resolves once the gate has counted at least `reads` reads, at once if it already has. A reader that opened the gate does not imply the count: the reader's open can complete, and the reader report it, before the event that books the read has run in the process holding the gate, so a test that looks at {@link connections} right after its reader said it attached waits on this first. */
  counted(reads: number): Promise<void>
  /** Lets every git blocked on the gate go, and every git that reaches it later. */
  release(): void
  /** Releases, stops serving and removes what the gate created. Safe to call twice. A git still blocked here is freed but may fail its next config read (on Windows the closed pipe reads as Invalid argument and git exits 128), so a test needing git's answer calls release() and awaits the git first. */
  dispose(): Promise<void>
}

/** Keys the gate sets. A caller restoring the environment names these. */
export const GIT_GATE_ENV_KEYS = ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0'] as const

/** The reads a gate has counted, and the callers waiting for the count to reach a number. */
function readCounter(): { readonly count: () => number; readonly book: () => number; readonly counted: (reads: number) => Promise<void> } {
  let count = 0
  let waiting: { readonly reads: number; readonly resolve: () => void }[] = []
  return {
    count: () => count,
    book: () => {
      count++
      for (const waiter of waiting) if (count >= waiter.reads) waiter.resolve()
      waiting = waiting.filter((waiter) => count < waiter.reads)
      return count
    },
    counted: (reads) => (count >= reads ? Promise.resolve() : new Promise<void>((resolve) => { waiting.push({ reads, resolve }) })),
  }
}

function environmentFor(target: string): Record<string, string> {
  return { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'include.path', GIT_CONFIG_VALUE_0: target }
}

/** Serves the gate as a Windows named pipe: each connection git makes is held open until release, then ended with no data, which git reads as an empty config file. */
async function windowsGate(passFirst: number): Promise<GitGate> {
  const target = String.raw`\\.\pipe\tg-git-gate-` + crypto.randomBytes(8).toString('hex')
  const held = new Set<net.Socket>()
  let released = false
  let passed = 0
  const reads = readCounter()
  let signal!: (read: number) => void
  const reached = new Promise<number>((resolve) => {
    signal = resolve
  })
  const server = net.createServer((socket) => {
    socket.on('error', () => {})
    const opened = reads.book()
    if (passed < passFirst) {
      passed++
      socket.end()
      return
    }
    signal(opened)
    if (released) {
      socket.end()
      return
    }
    held.add(socket)
    socket.once('close', () => held.delete(socket))
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(target, resolve)
  })
  const release = (): void => {
    released = true
    for (const socket of held) socket.end()
    held.clear()
  }
  let disposed = false
  return {
    env: environmentFor(target),
    reached,
    holding: () => held.size > 0,
    connections: reads.count,
    counted: reads.counted,
    release,
    async dispose() {
      if (disposed) return
      disposed = true
      release()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

/** Serves the gate as a FIFO: opening it for writing completes only once a reader (git) has it open, which is the `reached` event; closing the writer is the end of file git reads as an empty config file. CAPTURE: reopening the same FIFO right after the close counted the reader that had not yet read its end of file as a new read, because a FIFO writer's open completes while any reader still has it open; one `git rev-parse --show-toplevel` counted 1 read on an idle WSL Ubuntu (100 of 100 runs) and 1 to 158 reads under 24 busy shells on 8 CPUs (60 runs: 44 times 1, then 2, 3, 6, 11, 14, 15, 17, 26, 46, 101, 158). Each read is therefore served on its own FIFO: before the writer is closed the next, unopened FIFO is renamed over the gate path, so a reader that is slow to leave stays on the FIFO it opened and the next open of the path can only be a new read. */
async function fifoGate(passFirst: number): Promise<GitGate> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-git-gate-'))
  const target = path.join(root, 'gate')
  const spare = path.join(root, 'next')
  execFileSync('mkfifo', [target], { stdio: 'ignore' })
  execFileSync('mkfifo', [spare], { stdio: 'ignore' })
  let released = false
  let disposed = false
  let passed = 0
  const reads = readCounter()
  let signal!: (read: number) => void
  let open!: () => void
  const reached = new Promise<number>((resolve) => {
    signal = resolve
  })
  const releasedEvent = new Promise<void>((resolve) => {
    open = resolve
  })
  let current: FileHandle | null = null
  const serving = (async () => {
    while (!disposed) {
      let writer: FileHandle
      try {
        writer = await fs.promises.open(target, 'w')
      } catch {
        return
      }
      const opened = reads.book()
      if (passed < passFirst) {
        passed++
      } else {
        current = writer
        signal(opened)
        if (!released) await releasedEvent
        current = null
      }
      // The gate path now names a FIFO nobody has opened, so the reader this writer served cannot be counted a second time while it finishes reading its end of file.
      if (!disposed) {
        try {
          fs.renameSync(spare, target)
        } catch {
          await writer.close()
          return
        }
      }
      await writer.close()
      if (!disposed) execFileSync('mkfifo', [spare], { stdio: 'ignore' })
    }
  })()
  const holding = (): boolean => {
    if (released || current === null) return false
    // Opening the write end without blocking fails with ENXIO once no reader has the FIFO open, and writes nothing, so a poll loop adds no bytes for git to read.
    try {
      fs.closeSync(fs.openSync(target, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK))
      return true
    } catch {
      return false
    }
  }
  const release = (): void => {
    released = true
    open()
  }
  return {
    env: environmentFor(target),
    reached,
    holding,
    connections: reads.count,
    counted: reads.counted,
    release,
    async dispose() {
      if (disposed) return
      disposed = true
      release()
      // A writer still waiting in open() for a reader that never came is let through by holding the read end open until the serving loop has ended.
      let reader: number | null = null
      try {
        reader = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK)
      } catch {
        // The gate is already gone.
      }
      await serving
      if (reader !== null) fs.closeSync(reader)
      removeTree(root)
    },
  }
}

/** Opens a gate. The caller starts git with {@link GitGate.env} (or sets those variables in its own environment), waits for {@link GitGate.reached}, and calls {@link GitGate.release} when the blocked git may go on; {@link GitGate.dispose} belongs in a `finally`/`afterEach`, since a gate never released leaves its git blocked. `passFirst` lets that many gits read the gate through as an empty config without signalling `reached` or holding them, so a test can hold the Nth git a process starts (the first N-1 answer normally). */
export async function openGitGate(options: { readonly passFirst?: number } = {}): Promise<GitGate> {
  const passFirst = options.passFirst ?? 0
  return process.platform === 'win32' ? windowsGate(passFirst) : fifoGate(passFirst)
}

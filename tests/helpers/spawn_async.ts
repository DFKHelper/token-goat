import { type ChildProcess, spawn } from 'node:child_process'
import * as os from 'node:os'

import { killProcessTree } from '../../src/process_tree.js'
import { resolveMaxWorkers, WORKER_CEILING_WIN32 } from '../setup/max-workers.js'

export interface AsyncRun {
  /** Null when the child ended by a signal, so no exit code exists: a crash or a timer kill, never a clean exit. */
  readonly status: number | null
  /** The signal that ended the child, or null after an exit it made itself. */
  readonly signal: NodeJS.Signals | null
  /** True when this helper's timer ended the child, so the kill is not read as a crash. */
  readonly timedOut: boolean
  /** Milliseconds from spawn to close, so a shell that ends early reports how early. */
  readonly durationMs: number
  readonly stdout: string
  readonly stderr: string
}

export interface SpawnAsyncOptions {
  readonly cwd?: string | undefined
  readonly env?: NodeJS.ProcessEnv | undefined
  /** Written to stdin and then closed; empty when omitted, as spawnSync does. */
  readonly input?: string | undefined
  readonly timeoutMs?: number | undefined
  /** Starts the timeoutMs clock once stdout holds this text; until then startupTimeoutMs (default 20 s). */
  readonly timeoutStartsOn?: string | undefined
  /** Bounds the wait for timeoutStartsOn; a child still silent at this bound is ended with its tree. */
  readonly startupTimeoutMs?: number | undefined
  /** Starts the startupTimeoutMs clock once stdout holds this text; until then the boot bound applies. */
  readonly startupStartsOn?: string | undefined
  readonly verbatim?: boolean | undefined
}

// Ends the whole tree; an exited child is never signalled, since its pid may be reused.
function endTree(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return
  killProcessTree(child.pid)
}

// limit: boot wait before a child is ended; revisit-when: a start marker waits past 20 s
const DEFAULT_STARTUP_TIMEOUT_MS = 20_000

/** spawnSync's contract without blocking: resolves with status and both streams; a timeout ends the whole tree. */
export function spawnAsync(program: string, args: readonly string[], opts: SpawnAsyncOptions): Promise<AsyncRun> {
  // Without timeoutStartsOn the timeout clock starts at spawn, so startupStartsOn would never arm; refuse it before spawning.
  if (opts.startupStartsOn !== undefined && opts.timeoutStartsOn === undefined) {
    return Promise.reject(
      new Error('spawnAsync: startupStartsOn needs timeoutStartsOn; without it the startup bound never arms'),
    )
  }
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      cwd: opts.cwd,
      env: opts.env,
      windowsHide: true,
      windowsVerbatimArguments: opts.verbatim === true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const startedAt = Date.now()
    const out: Buffer[] = []
    const err: Buffer[] = []
    let timer: NodeJS.Timeout | undefined
    let timedOut = false
    // Replaces any pending timer; undefined leaves the child untimed.
    const arm = (ms: number | undefined): void => {
      clearTimeout(timer)
      timer = ms === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true
            endTree(child)
          }, ms)
    }
    const startsOn = opts.timeoutStartsOn
    // Until stdout holds timeoutStartsOn the child gets the startup bound, so a stalled child is still ended.
    let started = startsOn === undefined
    const armsOn = opts.startupStartsOn
    const startupMs = opts.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS
    // With armsOn the startup bound waits for its event; the boot bound ends a child that never prints it.
    let armed = armsOn === undefined
    const startupAtSpawn = armed ? startupMs : DEFAULT_STARTUP_TIMEOUT_MS
    arm(started ? opts.timeoutMs : startupAtSpawn)
    child.stdout.on('data', (chunk: Buffer) => {
      out.push(chunk)
      if (armed && started) return
      const text = Buffer.concat(out).toString('utf8')
      if (!armed && armsOn !== undefined && text.includes(armsOn)) {
        armed = true
        if (!started) arm(startupMs)
      }
      if (!started && startsOn !== undefined && text.includes(startsOn)) {
        started = true
        arm(opts.timeoutMs)
      }
    })
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk))
    // A child may exit before reading its input; its exit status is the result, not the broken pipe.
    child.stdin.on('error', () => undefined)
    child.stdin.end(opts.input ?? '')
    child.on('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })
    child.on('close', (status, signal) => {
      clearTimeout(timer)
      resolve({
        status,
        signal,
        timedOut,
        durationMs: Date.now() - startedAt,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      })
    })
  })
}

/** In-test child fan-out: the worker width, or 4 on win32 whatever it is (eight files x eight children). */
export const SPAWN_CONCURRENCY = process.platform === 'win32' ? WORKER_CEILING_WIN32 : resolveMaxWorkers(process.platform, os.cpus().length, os.totalmem() / 2 ** 30)

/** Runs `run` over `items`, `limit` at a time; a failure starts nothing new and throws after all settle. */
export async function mapBounded<T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const pending = items.map((item, index) => ({ item, index }))
  const out: R[] = []
  const state: { failure?: { readonly error: unknown } } = {}
  const lane = async (): Promise<void> => {
    for (let job = pending.shift(); job !== undefined && state.failure === undefined; job = pending.shift()) {
      try {
        out[job.index] = await run(job.item)
      } catch (error) {
        if (state.failure === undefined) state.failure = { error }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane))
  if (state.failure !== undefined) throw state.failure.error
  return out
}

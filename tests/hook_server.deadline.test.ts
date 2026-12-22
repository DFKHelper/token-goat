import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'

import { describe, expect, it } from 'vitest'

import { endpointFor, readServerKey, type ServerRequest } from '../src/hook_ipc.js'
import { FLUSH_DEADLINE_CAP_MS, FLUSH_DEADLINE_MS as SHIPPING_FLUSH_DEADLINE_MS, MIN_DRAIN_BYTES_PER_MS as SHIPPING_MIN_DRAIN_BYTES_PER_MS, flushCutMs, resolveFlushDeadlineMs, resolveMinDrainBytesPerMs } from '../src/hook_server.js'

import { ROOT } from './helpers/bundle.js'
import { type Sandbox, exitsWithin, inDataDir, rawRequest, registerHookServerCleanup, sandbox, sleep } from './helpers/hook_server_sandbox.js'

registerHookServerCleanup()

describe('request deadline', () => {
  const DEADLINE_MS = 1500
  // Slack for a loaded host on top of the deadline; the exit event, not this, is what normally ends a wait.
  const MARGIN_MS = 20_000
  const HANG_ARG = 'hang'
  // Argv whose reply is 8 MiB, large enough that a client which never reads it leaves the server's write blocked.
  const BIG_ARG = 'big'
  // Argv whose reply is 64 KiB, which the kernel can take whole for a client that never reads it.
  const MID_ARG = 'mid'
  const MID_BYTES = 64 * 1024
  const FLUSH_DEADLINE_MS = 300
  // Test floor: an 8 MiB reply drains within MARGIN_MS at this rate; the shipping floor would not.
  const DRAIN_FLOOR_BYTES_PER_MS = 4096
  // Argv whose reply is exactly 2 MiB, which a slow reader must still take in full.
  const SLOW_ARG = 'slow'
  const SLOW_PAYLOAD = '0123456789abcdef'.repeat(131072)
  // The slow reader's base and floor: each pause is shorter than the base; its rate stays far above the floor.
  const SLOW_BASE_MS = 100
  const SLOW_FLOOR_BYTES_PER_MS = 256
  const SLOW_PACE_MS = 10

  /** Runs src/hook_server.ts's runHookServer in its own process (through tsx) with short deadlines; `runCli` never settles for argv `hang`, answers `big` with an 8 MiB reply, and answers at once otherwise. Resolves once it is listening. */
  async function startDeadlineServer(sb: Sandbox, opts: { flushDeadlineMs?: number; minDrainBytesPerMs?: number; shipping?: boolean } = {}): Promise<{ child: ChildProcess; exited: Promise<number | null>; queued: Promise<number>; armed: (ready: (delays: number[]) => boolean, guardMs: number) => Promise<number[]> }> {
    const script = path.join(sb.base, 'deadline-server.mjs')
    const entry = pathToFileURL(path.join(ROOT, 'src', 'hook_server.ts')).href
    // A shipping server gets no flush or drain override, so it runs the shipping defaults.
    const flushOpts = opts.shipping === true ? '' : `flushDeadlineMs: ${opts.flushDeadlineMs ?? FLUSH_DEADLINE_MS}, minDrainBytesPerMs: ${opts.minDrainBytesPerMs ?? DRAIN_FLOOR_BYTES_PER_MS}, `
    const lines = [
      `import { runHookServer } from ${JSON.stringify(entry)}`,
      // Records each cut timer exitOnceFlushed arms as it is armed: a write deferred to setImmediate is lost when the exit that follows runs first.
      "import * as fsSync from 'node:fs'",
      'const realSetTimeout = globalThis.setTimeout',
      'globalThis.setTimeout = (fn, ms, ...rest) => {',
      "  if (new Error().stack.includes('exitOnceFlushed')) fsSync.writeSync(2, 'armed ' + Number(ms) + '\\n')",
      '  return realSetTimeout(fn, ms, ...rest)',
      '}',
      'const never = () => new Promise(() => undefined)',
      'const writeBig = async () => { process.stdout.write("x".repeat(8 * 1024 * 1024)) }',
      `await runHookServer(0, (argv) => (argv.includes(${JSON.stringify(HANG_ARG)}) ? never() : argv.includes(${JSON.stringify(BIG_ARG)}) ? writeBig() : argv.includes(${JSON.stringify(MID_ARG)}) ? (async () => { process.stdout.write("x".repeat(${MID_BYTES})) })() : argv.includes(${JSON.stringify(SLOW_ARG)}) ? (async () => { process.stdout.write("0123456789abcdef".repeat(131072)) })() : Promise.resolve()), { requestDeadlineMs: ${DEADLINE_MS}, ${flushOpts}onReplyQueued: (pending) => process.stderr.write('reply queued ' + pending + '\\n') })`,
      "process.stdout.write('ready\\n')",
    ]
    fs.writeFileSync(script, lines.join('\n'))
    const child = spawn(process.execPath, ['--import', 'tsx', script], { cwd: ROOT, env: sb.env, stdio: ['ignore', 'pipe', 'pipe'] })
    sb.children.push(child)
    if (child.pid !== undefined) sb.pids.add(child.pid)
    sb.cleanup.push(() => reapTree(child))
    let stderr = ''
    let markQueued: (pending: number) => void = () => undefined
    // The child's stderr line for a queued reply carries the bytes still unsent, so a test can act on it.
    const queued = new Promise<number>((resolve) => (markQueued = resolve))
    const listeners = new Set<() => void>()
    child.stderr?.on('data', (d: Buffer) => {
      stderr += d.toString()
      const match = /reply queued (\d+)\n/.exec(stderr)
      if (match) markQueued(Number(match[1]))
      for (const listener of listeners) listener()
    })
    // Resolves with the cut delays armed since this call once `ready` holds; rejects after guardMs.
    const armed = (ready: (delays: number[]) => boolean, guardMs: number): Promise<number[]> => {
      const from = stderr.length
      const delaysSince = (): number[] => [...stderr.slice(from).matchAll(/armed ([^\n]*)\n/g)].flatMap((m) => (m[1] ?? '').split(' ').map(Number))
      return new Promise<number[]>((resolve, reject) => {
        let guard: NodeJS.Timeout | undefined = undefined
        const check = (): void => {
          const delays = delaysSince()
          if (!ready(delays)) return
          listeners.delete(check)
          clearTimeout(guard)
          resolve(delays)
        }
        guard = setTimeout(() => {
          listeners.delete(check)
          reject(new Error(`no cut was armed within ${guardMs} ms; saw [${delaysSince().join(', ')}]`))
        }, guardMs)
        listeners.add(check)
        check()
      })
    }
    const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)))
    await new Promise<void>((resolve, reject) => {
      let out = ''
      child.stdout?.on('data', (d: Buffer) => {
        out += d.toString()
        if (out.includes('ready')) resolve()
      })
      void exited.then((code) => reject(new Error(`server exited ${String(code)} before listening: ${stderr}`)))
    })
    return { child, exited, queued, armed }
  }

  /** Ends `child` and everything it started; a bare kill() on Windows would leave forked children behind. */
  function reapTree(child: ChildProcess): void {
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return
    if (process.platform === 'win32') spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore' })
    else child.kill('SIGKILL')
  }

  const endpointOf = (sb: Sandbox): string => inDataDir(sb, () => endpointFor(0))
  const cliRequest = (sb: Sandbox, argv: string[]): ServerRequest => ({ kind: 'cli', argv, env: sb.env, cwd: sb.proj })

  it('answers a request that never settles with the fail-open error frame and exits', async () => {
    const sb = sandbox()
    const { exited } = await startDeadlineServer(sb)
    const sentAt = Date.now()
    const held = rawRequest(endpointOf(sb), readServerKey(sb.dataDir) as Buffer, cliRequest(sb, [HANG_ARG]))
    const answer = await held.reply
    expect(Date.now() - sentAt, `a reply within the deadline plus ${MARGIN_MS} ms`).toBeLessThan(DEADLINE_MS + MARGIN_MS)
    expect(answer.ok, 'the abandoned request is answered with the error reply').toBe(false)
    expect('error' in answer ? answer.error : '', 'the error names the deadline').toContain(`request exceeded ${DEADLINE_MS} ms`)
    expect(await exitsWithin(exited, MARGIN_MS), `the server exits through the flush path within ${MARGIN_MS} ms of answering`).toBe(0)
  })

  it('does not exit a server whose request finishes before the deadline', async () => {
    const sb = sandbox()
    const { child, exited } = await startDeadlineServer(sb)
    const done = await rawRequest(endpointOf(sb), readServerKey(sb.dataDir) as Buffer, cliRequest(sb, ['quick'])).reply
    expect(done.ok, 'the quick request is served').toBe(true)
    // Past the deadline the finished request's timer would have fired had it not been cleared; the exit event racing a sleep names which came first.
    const first = await Promise.race([exited.then(() => 'exited'), sleep(DEADLINE_MS + 1500).then(() => 'alive')])
    expect(first, 'the server outlives the deadline of a request that already finished').toBe('alive')
    expect(child.exitCode, 'no exit code yet').toBeNull()
    const again = await rawRequest(endpointOf(sb), readServerKey(sb.dataDir) as Buffer, cliRequest(sb, ['quick'])).reply
    expect(again.ok, 'it still serves the next request').toBe(true)
  })

  it('ends a shutdown whose reply a client never reads', async () => {
    const sb = sandbox()
    const { exited, queued } = await startDeadlineServer(sb)
    const key = readServerKey(sb.dataDir) as Buffer
    // The reply is 8 MiB and this client never reads it, so the server's flush of that reply never completes.
    const stalled = rawRequest(endpointOf(sb), key, cliRequest(sb, [BIG_ARG]), { stall: true })
    void stalled.reply.catch(() => undefined)
    await stalled.dispatched
    // The stop goes out only once the reply is queued, so the exit has a flush in progress to wait on.
    const pending = await Promise.race([queued, exited.then(() => Promise.reject(new Error('the server exited before the reply was queued')))])
    expect(pending, 'the 8 MiB reply is still unsent when the stop goes out, so its write is blocked').toBeGreaterThan(0)
    // A stop on a control connection is accepted while the server is busy, and it asks the server to exit through that flush.
    await rawRequest(endpointOf(sb), key, { kind: 'stop' } as ServerRequest, { control: true }).reply
    expect(await exitsWithin(exited, MARGIN_MS), 'the server exits once the flush deadline passes, though the reply never drains').toBe(0)
  })

  it('arms the cut of a reply by its whole frame, not only the bytes still unsent', async () => {
    const sb = sandbox()
    const { exited, armed } = await startDeadlineServer(sb, { flushDeadlineMs: FLUSH_DEADLINE_MS, minDrainBytesPerMs: 1 })
    const key = readServerKey(sb.dataDir) as Buffer
    // The client reads 16 KiB of the 64 KiB reply, then stops. The kernel holds most of the rest, so the server's writable buffer is nearly empty: the cut must still count the whole frame.
    let readStalled: () => void = () => undefined
    const clientStalled = new Promise<void>((resolve) => (readStalled = resolve))
    const stalled = rawRequest(endpointOf(sb), key, cliRequest(sb, [MID_ARG]), { stallAfterBytes: 16 * 1024, onStalled: () => readStalled() })
    void stalled.reply.catch(() => undefined)
    await stalled.dispatched
    await Promise.race([clientStalled, exited.then(() => Promise.reject(new Error('the server exited before the client stalled')))])
    // One cut per open socket (the stalled reply and the stop control), each recorded as armed: wait for both so the maximum does not depend on which the Set visits first.
    const cuts = armed((delays) => delays.length >= 2, MARGIN_MS)
    void cuts.catch(() => undefined)
    await rawRequest(endpointOf(sb), key, { kind: 'stop' } as ServerRequest, { control: true }).reply
    expect(Math.max(...(await cuts)), 'the cut counts the whole frame: the flush deadline plus 64 KiB of drain at one byte per ms').toBeGreaterThanOrEqual(FLUSH_DEADLINE_MS + MID_BYTES)
  })

  it('clamps the cut of a socket whose queued bytes pass the cap to FLUSH_DEADLINE_CAP_MS on the real exit path', async () => {
    const sb = sandbox()
    const { exited, queued, armed } = await startDeadlineServer(sb, { flushDeadlineMs: FLUSH_DEADLINE_MS, minDrainBytesPerMs: 1 })
    const key = readServerKey(sb.dataDir) as Buffer
    const stalled = rawRequest(endpointOf(sb), key, cliRequest(sb, [BIG_ARG]), { stall: true })
    void stalled.reply.catch(() => undefined)
    await stalled.dispatched
    await Promise.race([queued, exited.then(() => Promise.reject(new Error('the server exited before the reply was queued')))])
    const cuts = armed((delays) => delays.length > 0, MARGIN_MS)
    void cuts.catch(() => undefined)
    await rawRequest(endpointOf(sb), key, { kind: 'stop' } as ServerRequest, { control: true }).reply
    expect(Math.max(...(await cuts)), 'an 8 MiB reply at one byte per ms would be cut after 8 MiB of drain; the cap clamps it').toBe(FLUSH_DEADLINE_CAP_MS)
  })

  it('caps the cut of a client that never reads at FLUSH_DEADLINE_CAP_MS under the shipping deadline and drain floor', async () => {
    const sb = sandbox()
    const { exited, queued, armed } = await startDeadlineServer(sb, { shipping: true })
    const key = readServerKey(sb.dataDir) as Buffer
    const stalled = rawRequest(endpointOf(sb), key, cliRequest(sb, [BIG_ARG]), { stall: true })
    void stalled.reply.catch(() => undefined)
    await stalled.dispatched
    await Promise.race([queued, exited.then(() => Promise.reject(new Error('the server exited before the reply was queued')))])
    const cuts = armed((delays) => delays.length > 0, MARGIN_MS)
    void cuts.catch(() => undefined)
    await rawRequest(endpointOf(sb), key, { kind: 'stop' } as ServerRequest, { control: true }).reply
    expect(Math.max(...(await cuts)), 'the stalled 8 MiB reply is capped at FLUSH_DEADLINE_CAP_MS at the shipping deadline and drain floor').toBe(FLUSH_DEADLINE_CAP_MS)
  })

  it.each([
    ['within the base and the floor', { flushDeadlineMs: SLOW_BASE_MS, minDrainBytesPerMs: SLOW_FLOOR_BYTES_PER_MS }],
    ['unusable flush options, which resolve to the shipping defaults', { flushDeadlineMs: Number.NaN, minDrainBytesPerMs: 0 }],
  ])('streams a slow reader its whole reply (%s), then exits once the reply is read', async (_label, flush) => {
    const sb = sandbox()
    const { exited } = await startDeadlineServer(sb, flush)
    const key = readServerKey(sb.dataDir) as Buffer
    const slow = rawRequest(endpointOf(sb), key, cliRequest(sb, [SLOW_ARG]), { paceMs: SLOW_PACE_MS })
    // The stop goes out once the reply is in flight, so the exit waits on a reader that still has bytes to take.
    await Promise.race([slow.firstByte, slow.reply])
    await rawRequest(endpointOf(sb), key, { kind: 'stop' } as ServerRequest, { control: true }).reply
    const outcome = await slow.reply.then((r) => r, (e: unknown) => String(e))
    const received = typeof outcome === 'string' || !('stdout' in outcome) ? undefined : outcome.stdout
    const note = typeof outcome === 'string' ? outcome : 'the reply resolved'
    expect(received?.length ?? 0, `the slow reader receives all ${SLOW_PAYLOAD.length} bytes of the reply (${note})`).toBe(SLOW_PAYLOAD.length)
    expect(received === SLOW_PAYLOAD, 'the slow reader receives the reply byte for byte').toBe(true)
    expect(await exitsWithin(exited, MARGIN_MS), 'the server exits once the slow reader has taken the reply').toBe(0)
  })
})

describe('flush deadline default', () => {
  it('resolves an unset or unusable flush deadline to the shipping default', () => {
    // cli_hook_server.ts passes no flushDeadlineMs, so this default is what the shipped server runs with.
    for (const unusable of [undefined, Number.NaN, 0, -1]) {
      expect(resolveFlushDeadlineMs({ flushDeadlineMs: unusable }), `flushDeadlineMs ${String(unusable)} resolves to the shipping default`).toBe(SHIPPING_FLUSH_DEADLINE_MS)
    }
    expect(resolveFlushDeadlineMs({ flushDeadlineMs: 250 }), 'a valid override is used unchanged').toBe(250)
  })

  it('resolves an unset or unusable drain rate to the shipping default', () => {
    for (const unusable of [undefined, Number.NaN, 0, -1]) {
      expect(resolveMinDrainBytesPerMs({ minDrainBytesPerMs: unusable }), `minDrainBytesPerMs ${String(unusable)} resolves to the shipping default`).toBe(SHIPPING_MIN_DRAIN_BYTES_PER_MS)
    }
    expect(resolveMinDrainBytesPerMs({ minDrainBytesPerMs: 250 }), 'a valid override is used unchanged').toBe(250)
  })

  it('caps the cut delay at FLUSH_DEADLINE_CAP_MS however many bytes are pending', () => {
    expect(flushCutMs(0, SHIPPING_FLUSH_DEADLINE_MS, SHIPPING_MIN_DRAIN_BYTES_PER_MS), 'nothing pending gets the flush deadline').toBe(SHIPPING_FLUSH_DEADLINE_MS)
    expect(flushCutMs(1024 * 1024, SHIPPING_FLUSH_DEADLINE_MS, SHIPPING_MIN_DRAIN_BYTES_PER_MS), 'a MiB pending adds its drain time').toBe(SHIPPING_FLUSH_DEADLINE_MS + (1024 * 1024) / SHIPPING_MIN_DRAIN_BYTES_PER_MS)
    expect(flushCutMs(1024 ** 4, SHIPPING_FLUSH_DEADLINE_MS, SHIPPING_MIN_DRAIN_BYTES_PER_MS), 'a TiB pending is cut at the cap').toBe(FLUSH_DEADLINE_CAP_MS)
  })
})

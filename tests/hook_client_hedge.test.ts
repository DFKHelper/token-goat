// Medium test (real timers, localhost pipes): fake slots per case; the real HEDGE_MS is awaited as an event. Date is frozen, so the FIND_BUDGET cut never fires.
import { AsyncLocalStorage } from 'node:async_hooks'
import * as fs from 'node:fs'
import * as net from 'node:net'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { PROTOCOL_VERSION, mac, nonce, readFrames, writeFrame } from '../src/hook_ipc.js'
import type { ServerReply, ServerRequest } from '../src/hook_ipc.js'

// Lets a case see every connect the client makes, the only event that names the slot it asked.
const seam = vi.hoisted(() => ({
  onAsk: undefined as ((endpoint: string) => void) | undefined,
}))

vi.mock('node:net', async (importOriginal) => {
  const actual = await importOriginal<typeof net>()
  return {
    ...actual,
    connect: (...args: Parameters<typeof actual.connect>): net.Socket => {
      const socket = actual.connect(...args)
      seam.onAsk?.(String(args[0]))
      return socket
    },
  }
})

type Behavior = 'answer' | 'hold' | 'silent' | 'hang-up' | 'absent'
type Ask = { kind: 'ask'; slot: number; firing: number | undefined }
type CallEvent = Ask | { kind: 'req'; slot: number }
interface TimerEntry { id: number; delay: number; owner: Watch | undefined; handle: unknown; fired: boolean; ran: Promise<void>; run: () => void }
interface Watch { timers: TimerEntry[]; cleared: Set<unknown>; firing: number | undefined; done: boolean; firedAfterDone: number[]; install: () => void; restore: () => void }
interface Run { log: CallEvent[]; watch: Watch; firstRequest: Promise<void>; asked: (slot: number) => Promise<'asked'>; call: (hedgeMs?: number, elapsedClock?: () => number) => Promise<ServerReply | 'lost' | undefined>; bodies: string[]; release: () => void; close: () => Promise<void> }

// Shipping HEDGE_MS (not exported); hedgeOf fails loudly on a drift.
const REAL_HEDGE_MS = 40
const NEVER_HEDGE_MS = 90_000
const HELD_HANDSHAKE_MS = 91_000
const REPLY_0: ServerReply = { ok: true, stdout: 'from slot 0\n', status: 0 }
const REPLY_1: ServerReply = { ok: true, stdout: 'from slot 1\n', status: 0 }
const HOOK_REQUEST: ServerRequest = { kind: 'hook', event: 'pre_tool_use', input: '{}', elapsedMs: 0, env: {}, cwd: os.tmpdir() }
const REQUEST: ServerRequest = { kind: 'cli', argv: ['symbol', 'hedge'], env: {}, cwd: os.tmpdir() }
const realSetTimeout = globalThis.setTimeout
const realClearTimeout = globalThis.clearTimeout
const homes: string[] = []
const runs: Run[] = []
// A timer armed under a call's scope belongs to that call; the store follows the call's awaits and sockets.
const scope = new AsyncLocalStorage<Watch | undefined>()

const CASES: Array<{ name: string; behaviors: Behavior[]; hedgeMs?: number; byHedge?: number; lateFire?: boolean; settlesAtOnce?: boolean; expected: ServerReply | 'lost' | undefined }> = [
  { name: 'answer first: a hedge run after the answer asks nothing', behaviors: ['answer', 'silent', 'silent'], hedgeMs: NEVER_HEDGE_MS, lateFire: true, expected: REPLY_0 },
  { name: 'silent first slot: the hedge timer asks slot 1, which answers', behaviors: ['silent', 'answer', 'silent'], byHedge: 1, expected: REPLY_1 },
  { name: 'absent first slot: settles undefined and leaves no timer armed', behaviors: ['absent', 'silent', 'silent'], settlesAtOnce: true, expected: undefined },
  { name: 'hedged slot takes the request then hangs up: lost, and never re-sent', behaviors: ['silent', 'hang-up', 'silent'], byHedge: 1, expected: 'lost' },
]

// Records each timer armed under a call's scope, so a case can find its hedge, run it itself, and read what is still armed.
function watchTimers(): Watch {
  const timers: TimerEntry[] = []
  const cleared = new Set<unknown>()
  const watch: Watch = {
    timers,
    cleared,
    firing: undefined,
    done: false, firedAfterDone: [],
    install: () => {
      globalThis.setTimeout = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
        let markRan: () => void = () => undefined
        const entry: TimerEntry = {
          id: timers.length + 1,
          delay: Number(delay ?? 0),
          owner: scope.getStore(),
          handle: undefined,
          fired: false,
          ran: new Promise<void>((resolve) => { markRan = resolve }),
          run: () => {
            const outer = watch.firing
            watch.firing = entry.id
            try { scope.run(entry.owner, () => callback(...args)) } finally { watch.firing = outer }
          },
        }
        entry.handle = realSetTimeout(() => {
          entry.fired = true
          if (entry.owner === watch && watch.done) watch.firedAfterDone.push(entry.delay)
          try { entry.run() } finally { markRan() }
        }, delay)
        timers.push(entry)
        return entry.handle
      }) as unknown as typeof setTimeout
      globalThis.clearTimeout = ((handle: unknown) => { cleared.add(handle); realClearTimeout(handle as NodeJS.Timeout) }) as unknown as typeof clearTimeout
    },
    restore: () => {
      for (const entry of timers) if (entry.owner === watch && !entry.fired && !cleared.has(entry.handle)) realClearTimeout(entry.handle as NodeJS.Timeout)
      globalThis.setTimeout = realSetTimeout
      globalThis.clearTimeout = realClearTimeout
    },
  }
  return watch
}

function pendingDelays(watch: Watch): number[] {
  return watch.timers.filter((entry) => entry.owner === watch && !entry.fired && !watch.cleared.has(entry.handle)).map((entry) => entry.delay)
}

// The hedge is the first timer the call arms that is not the held slot's handshake timer.
function hedgeOf(watch: Watch): TimerEntry {
  const hedge = watch.timers.find((entry) => entry.owner === watch && entry.delay !== HELD_HANDSHAKE_MS)
  expect(hedge, 'no hedge timer was armed for the call').toBeDefined()
  return hedge as TimerEntry
}

function asksOf(log: CallEvent[]): Ask[] {
  return log.filter((event): event is Ask => event.kind === 'ask')
}

function asksAfterFirstRequest(log: CallEvent[]): Ask[] {
  const first = log.findIndex((event) => event.kind === 'req')
  return first < 0 ? [] : asksOf(log.slice(first + 1))
}

function maxAsksPerTick(log: CallEvent[]): number {
  const perTick = new Map<number, number>()
  for (const ask of asksOf(log)) {
    if (ask.firing !== undefined) perTick.set(ask.firing, (perTick.get(ask.firing) ?? 0) + 1)
  }
  return Math.max(0, ...Array.from(perTick.values()))
}

// A 40 ms record the call did not arm (owner undefined) must not count as the call's own. It is a fabricated entry, not a real timer, so no fixed wait is armed; the non-empty check stops an empty list passing vacuously.
function strayTimerIgnored(watch: Watch): void {
  const own = pendingDelays(watch)
  expect(own.length, 'the call had no pending timer to compare the stray against').toBeGreaterThan(0)
  const stray: TimerEntry = { id: -1, delay: REAL_HEDGE_MS, owner: undefined, handle: {}, fired: false, ran: Promise.resolve(), run: () => undefined }
  watch.timers.push(stray)
  try {
    expect(pendingDelays(watch), 'an unrelated 40 ms timer was counted as the call own').toEqual(own)
  } finally {
    const at = watch.timers.indexOf(stray)
    if (at >= 0) watch.timers.splice(at, 1)
  }
}

// A fresh module graph and home per case: the client and its fake slots then share one data directory and pipe names.
async function startRun(behaviors: Behavior[]): Promise<Run> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hedge-'))
  homes.push(home)
  vi.stubEnv('TOKEN_GOAT_HOME', home)
  // Pins the server on: an ambient TOKEN_GOAT_HOOK_SERVER=0 makes callServer return before any claim.
  vi.stubEnv('TOKEN_GOAT_HOOK_SERVER', '1')
  vi.resetModules()
  const [{ callServer }, ipc, { dataDir }] = await Promise.all([
    import('../src/hook_client.js'),
    import('../src/hook_ipc.js'),
    import('../src/constants.js'),
  ])
  const key = ipc.ensureServerKey(dataDir())
  const endpoints = [0, 1, 2].map((slot) => ipc.endpointFor(slot))
  const log: CallEvent[] = []
  const bodies: string[] = []
  const watch = watchTimers()
  const askedWaiters = new Map<number, () => void>()
  seam.onAsk = (endpoint) => {
    log.push({ kind: 'ask', slot: endpoints.indexOf(endpoint), firing: watch.firing })
    askedWaiters.get(endpoints.indexOf(endpoint))?.()
  }
  const servers: net.Server[] = []
  const sockets = new Set<net.Socket>()
  const releases: Array<() => void> = []
  let markFirst: () => void = () => undefined
  const firstRequest = new Promise<void>((resolve) => {
    markFirst = resolve
  })
  for (const [slot, behavior] of behaviors.entries()) {
    if (behavior === 'absent') continue
    const server = net.createServer((socket) => {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
      // A hang-up is part of the case, so the reset the client sees is not a failure here.
      socket.on('error', () => undefined)
      let nc = ''
      let ns = ''
      readFrames(
        socket,
        (msg) => {
          if (msg['t'] === 'hello') {
            if (behavior === 'silent') return
            nc = String(msg['nc'])
            ns = nonce()
            writeFrame(socket, { t: 'challenge', v: PROTOCOL_VERSION, ns, mac: mac(key, 'S', nc, ns) })
            return
          }
          if (msg['t'] !== 'req') return
          log.push({ kind: 'req', slot })
          bodies.push(String(msg['body']))
          markFirst()
          if (behavior === 'hang-up') {
            socket.destroy()
            return
          }
          const answer = (): void => {
            const body = JSON.stringify([REPLY_0, REPLY_1][slot])
            writeFrame(socket, { t: 'res', mac: mac(key, 'R', nc, ns, body), body })
          }
          if (behavior === 'hold') releases.push(answer)
          else answer()
        },
        () => socket.destroy(),
      )
    })
    servers.push(server)
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(ipc.endpointFor(slot), () => resolve())
    })
  }
  let settled: Promise<void> | undefined
  const run: Run = {
    log,
    watch,
    firstRequest,
    // Resolves on the slot's connect, so a case can race a settle against a hand-on without a timer.
    asked: (slot) => new Promise<'asked'>((resolve) => { askedWaiters.set(slot, () => resolve('asked')) }),
    bodies,
    call: (hedgeMs, elapsedClock) => {
      watch.install()
      const request: ServerRequest = elapsedClock === undefined ? REQUEST : HOOK_REQUEST
      const result = scope.run(watch, () => callServer(request, { autostart: false, handshakeMs: HELD_HANDSHAKE_MS, ...(hedgeMs === undefined ? {} : { hedgeMs }), ...(elapsedClock === undefined ? {} : { elapsedClock }) }))
      settled = result.then(() => { watch.done = true }, () => { watch.done = true })
      return result
    },
    release: () => {
      for (const answer of releases.splice(0)) answer()
    },
    close: async () => {
      seam.onAsk = undefined
      for (const socket of sockets) socket.destroy()
      await Promise.all(servers.map((server) => new Promise<void>((done) => server.close(() => done()))))
      // The call must settle before its timers are restored, or its hedge stays armed behind the next case.
      await settled
      watch.restore()
    },
  }
  runs.push(run)
  return run
}

describe('callServer hedge on real timers', () => {
  beforeEach(() => {
    // Date alone is frozen, so the FIND_BUDGET cut cannot fire mid-case while the hedge's own delay stays real.
    vi.useFakeTimers({ toFake: ['Date'] })
  })

  afterEach(async () => {
    for (const run of runs.splice(0)) await run.close()
    vi.useRealTimers()
    vi.unstubAllEnvs()
    for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 })
  })

  it.each(CASES)('$name', async (row) => {
    const run = await startRun(row.behaviors)
    const result = run.call(row.hedgeMs)
    strayTimerIgnored(run.watch)
    if (row.settlesAtOnce) {
      // Event race, not a timer: the hand-on to slot 1 is caught the moment its connect happens.
      const first = await Promise.race([result.then(() => 'settled' as const), run.asked(1)])
      expect(first, 'an absent first slot handed the call on to slot 1 instead of settling it').toBe('settled')
    }
    if (row.byHedge !== undefined) {
      const hedge = hedgeOf(run.watch)
      await hedge.ran
      expect(asksOf(run.log).some((ask) => ask.slot === row.byHedge && ask.firing === hedge.id), `the hedge timer did not ask slot ${row.byHedge}`).toBe(true)
    }
    const outcome = await result
    expect(hedgeOf(run.watch).delay, 'the hedge was armed with the wrong delay').toBe(row.hedgeMs ?? REAL_HEDGE_MS)
    expect(pendingDelays(run.watch), 'a timer armed for this call is still pending after it settled').toEqual([])
    expect(run.watch.firedAfterDone, 'a timer armed for this call fired after it settled').toEqual([])
    if (row.lateFire) hedgeOf(run.watch).run()
    expect(outcome, 'the call returned the wrong result').toEqual(row.expected)
    expect(asksAfterFirstRequest(run.log), 'a slot was asked after the request had reached a server').toEqual([])
    expect(maxAsksPerTick(run.log), 'one hedge tick asked more than one slot').toBeLessThanOrEqual(1)
  })

  it('a claimed request whose reply is held: the claim disarms the hedge, and a late hedge asks nothing', async () => {
    const run = await startRun(['hold', 'silent', 'silent'])
    const result = run.call(NEVER_HEDGE_MS)
    strayTimerIgnored(run.watch)
    await run.firstRequest
    expect(pendingDelays(run.watch), 'the claim left its hedge timer armed').toEqual([])
    hedgeOf(run.watch).run()
    expect(asksAfterFirstRequest(run.log), 'a hedge run after the claim asked another slot').toEqual([])
    run.release()
    expect(await result, 'the held reply did not settle the call').toEqual(REPLY_0)
    expect(pendingDelays(run.watch), 'a timer is still pending after the held reply settled the call').toEqual([])
    expect(asksOf(run.log).map((ask) => ask.slot), 'the call asked a slot beyond the claimed one').toEqual([0])
  })
})

describe('callServer stamps the elapsed time of the caller when the request is sent', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
  })

  afterEach(async () => {
    for (const run of runs.splice(0)) await run.close()
    vi.useRealTimers()
    vi.unstubAllEnvs()
    for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 })
  })

  // HAND-DERIVED: the clock counts the connects made so far, so a stamp taken at the send sees both asked slots and one taken before the search sees none.
  it('a call that waited on a held slot reports that wait', async () => {
    const run = await startRun(['silent', 'answer', 'silent'])
    const clock = (): number => asksOf(run.log).length
    await run.call(undefined, clock)
    const sent = run.bodies.map((b) => JSON.parse(b) as { elapsedMs: number })
    expect(sent.map((b) => b.elapsedMs), 'the stamp was taken before the held slot was waited on').toEqual([2])
  })

  // HAND-DERIVED: a free first slot is the only one asked, so the stamp counts one connect.
  it('a call served at once reports what it did before', async () => {
    const run = await startRun(['answer', 'silent', 'silent'])
    const clock = (): number => asksOf(run.log).length
    await run.call(undefined, clock)
    expect(run.bodies.map((b) => (JSON.parse(b) as { elapsedMs: number }).elapsedMs)).toEqual([1])
  })
})

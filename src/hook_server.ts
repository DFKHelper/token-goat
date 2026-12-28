/** Resident hook server: one long-lived process that answers hook calls and read-only CLI calls from an already-loaded module graph. Every hook call used to start Node and load token-goat's hook graph before a handler ran, about 60ms of a ~120ms call measured end to end; a warm process answers in the handler's own time. Up to {@link SERVER_SLOTS} of these run per data directory, each on its own pipe or socket and each serving one request at a time: a request is run with the caller's environment and working directory swapped in, which a process can only hold for one caller at once, so concurrency comes from more processes, never from interleaving inside one. The endpoint name doubles as the single-instance lock, so no pid file is needed. A server stops itself when it goes idle, when the bundle it was loaded from is replaced (the next call is then served by a fresh one), when the config turns it off, or when told to over the authenticated channel. */
import * as fs from 'node:fs'
import * as net from 'node:net'
import * as os from 'node:os'

import { serveOne, swapEnv } from './batch_serve.js'
import { hookServerEnabled } from './config.js'
import { configPath, ensureDataDirPrivate } from './constants.js'
import { clearInheritedHookDeadline, restoreCallerNodeOptions } from './resident_process.js'
import { limitDbWaitsForHook } from './db.js'
import { isAdapterHarness, noopFor, noopOutputs, runAdapter, type AdapterHarness } from './hook_adapters.js'
import {
  bundleEntryFiles,
  challengeMacV2,
  configStamp,
  doneFrameMac,
  encodeFrame,
  endpointFor,
  ensureServerKey,
  HARNESS_PROTOCOL_VERSION,
  mac,
  macMatches,
  nonce,
  outFrameMac,
  PROTOCOL_VERSION,
  readFrames,
  removeMarker,
  requestMacV2,
  SERVER_SLOTS,
  serverKeyPath,
  touchMarker,
  type HarnessHookRequest,
  type ServerReply,
  type ServerRequest,
  type ServerStatus,
} from './hook_ipc.js'
import { relayInProcess } from './relay.js'
import { primeHiddenRulesAhead, primeManagedPolicyAhead } from './rewrite_permission.js'
import { clearPerRequestCaches } from './reset.js'
import { beginStatBatch, flushStatBatch, statBatchDroppedRows } from './stats.js'
import { VERSION } from './version.js'

/** The first slot stays up through a normal pause between turns; the overflow slots exist only for bursts of parallel tool calls and go away soon after one. */
const IDLE_EXIT_MS = { primary: 30 * 60_000, overflow: 3 * 60_000 }
/** The longest one request may hold the server before it is abandoned and the server exits. Longest client wait read: 120 s (hook_client RESPONSE_TIMEOUT_MS; Copilot at most 45 s; relay queue wait 65 s), so 600 s leaves 5x margin; a cli request waits unbounded client-side but its work is synchronous, so only a hung one reaches this. */
const REQUEST_DEADLINE_MS = 10 * 60_000
/** Thrown by the per-request race when {@link REQUEST_DEADLINE_MS} (or the test override) passes first. */
class RequestDeadlineError extends Error {}
/** Shutdown waits this long for sent answers; a caller that never reads its answer is cut off. */
export const FLUSH_DEADLINE_MS = 5_000
/** Slowest drain (bytes per ms) a pending reply is given: each byte left adds 1 / this ms to its deadline. */
export const MIN_DRAIN_BYTES_PER_MS = (64 * 1024) / 1_000
/** Longest a socket's flush deadline may grow: 2 minutes, so a huge pending reply cannot hold exit longer. */
// limit: a floor-rate reader loses replies over ~7.2 MiB at this cap; revisit-when: a cut reply is reported
export const FLUSH_DEADLINE_CAP_MS = 120_000
/** v when it is a finite number above 0, else fallback: NaN, 0 or a negative would reach setTimeout as 1 ms. */
function positiveOr(v: number | undefined, fallback: number): number {
  return v !== undefined && Number.isFinite(v) && v > 0 ? v : fallback
}
/** The flush deadline a server runs with: the caller's override, or the shipping default. */
export function resolveFlushDeadlineMs(opts: { flushDeadlineMs?: number }): number {
  return positiveOr(opts.flushDeadlineMs, FLUSH_DEADLINE_MS)
}
/** The slowest drain rate a server runs with: the caller's override, or the shipping default. */
export function resolveMinDrainBytesPerMs(opts: { minDrainBytesPerMs?: number }): number {
  return positiveOr(opts.minDrainBytesPerMs, MIN_DRAIN_BYTES_PER_MS)
}
/** Delay before a socket with `pendingBytes` unsent is cut: its flush deadline plus its drain, capped. */
export function flushCutMs(pendingBytes: number, flushDeadlineMs: number, minDrainBytesPerMs: number): number {
  return Math.min(flushDeadlineMs + pendingBytes / minDrainBytesPerMs, FLUSH_DEADLINE_CAP_MS)
}
/** Idle exit for `slot`: its default, or a smaller TG_HOOK_SERVER_IDLE_EXIT_MS (positive whole ms). */
export function resolveIdleExitMs(slot: number, env: NodeJS.ProcessEnv = process.env): number {
  const fallback = slot === 0 ? IDLE_EXIT_MS.primary : IDLE_EXIT_MS.overflow
  const given = env['TG_HOOK_SERVER_IDLE_EXIT_MS']?.trim() ?? ''
  if (!/^\d+$/.test(given)) return fallback
  const ms = Number(given)
  return Number.isSafeInteger(ms) && ms > 0 ? Math.min(ms, fallback) : fallback
}
/** How often a server checks that its key file is still there. Deleting it (`uninstall --purge`, or a test run cleaning up its data directory) retires every server keyed on it within this interval; one stat every two seconds costs an idle process nothing measurable. */
const KEY_CHECK_MS = 2_000
/** Retire a server at 1 GiB RSS so the next hook can start a fresh copy. */
const RSS_RETIRE_BYTES = 1_073_741_824
/** An unauthenticated connection that has not finished the handshake by now is dropped. */
const HANDSHAKE_IDLE_MS = 10_000

type RunCli = (argv: string[]) => Promise<void>
/** A request that does work, one at a time; status and stop are answered as they arrive. */
type WorkRequest = Extract<ServerRequest, { kind: 'hook' | 'cli' }>

// A missing file is a verdict on the build; any other read error is none, so the server neither retires nor starts.
function bundleStamp(): string | undefined {
  const parts: string[] = []
  for (const f of bundleEntryFiles()) {
    try {
      const st = fs.statSync(f)
      parts.push(`${st.size}:${st.mtimeMs}`)
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return undefined
      parts.push('-')
    }
  }
  return parts.join('|')
}

// Taken at module load, so it names the build running now: a replacement after this retires the server.
const stampAtLoad = bundleStamp()

/** {@link hookServerEnabled} as of the inputs it reads: the environment variable and config.toml, keyed on the file's path and modification time (configStamp, which the client's own autostart check keys on too). Every contact asks, and parsing config.toml each time cost about 1.5ms of a call the server answers. */
let enabledMemo: { key: string; enabled: boolean } | undefined
function stillEnabled(): boolean {
  const key = `${process.env['TOKEN_GOAT_HOOK_SERVER'] ?? ''}|${configPath()}|${configStamp()}`
  if (enabledMemo?.key !== key) enabledMemo = { key, enabled: hookServerEnabled() }
  return enabledMemo.enabled
}

/** Why this server should stop taking requests, or `undefined` while it should keep serving. `judgeEnabled` is false while a request is in flight: that request runs under its caller's environment (swapEnv), and a TOKEN_GOAT_HOOK_SERVER there is the caller's, not this server's, so the switch is read again at the next contact between requests. */
function retirementReason(loadedStamp: string, judgeEnabled: boolean): string | undefined {
  const stamp = bundleStamp()
  if (stamp !== undefined && stamp !== loadedStamp) return 'bundle replaced'
  if (judgeEnabled && !stillEnabled()) return 'disabled'
  return undefined
}

/** Serve one request. `send` hands the answer to the caller's socket and returns at once: the server is free for the next call as soon as this returns, however long the caller takes to read what it was sent. */
async function handle(request: WorkRequest, runCli: RunCli, send: (res: ServerReply) => void): Promise<void> {
  clearPerRequestCaches()
  if (request.kind === 'cli') {
    // Try writing rows held for earlier calls before the CLI reads the stats table.
    flushStatBatch({ final: false })
    const res = await serveOne({ id: 0, argv: request.argv, cwd: request.cwd, env: request.env }, runCli, clearPerRequestCaches)
    return send({ ok: true, stdout: res.stdout, stderr: res.stderr, status: res.status })
  }
  // A hook request is the agent's tool call, so its connections wait as a one-shot hook's do; the per-request reset in the finally below hands the patient waits back to the CLI requests this process serves next.
  limitDbWaitsForHook()
  const startedAt = performance.now()
  const cwdBefore = process.cwd()
  const restoreEnv = swapEnv(request.env)
  const afterReply: (() => void)[] = []
  try {
    process.chdir(request.cwd)
    const payload: unknown = JSON.parse(request.input)
    // What the caller waited on is its own time up to sending this request plus the time spent here, not this process's age.
    const stdout = await relayInProcess(request.event, payload, request.harnessWaitMs, { elapsedMs: () => request.elapsedMs + (performance.now() - startedAt), afterReply: (work) => afterReply.push(work) })
    // The caller has its answer before the stats row is written and the connections are closed, and both still run under this request's environment and directory. The session state the next call reads was saved before the answer, so nothing a follow-up call depends on is left behind it.
    send({ ok: true, stdout })
    for (const work of afterReply) work()
  } finally {
    restoreEnv()
    try {
      process.chdir(cwdBefore)
    } catch {
      // the directory it sat in between requests is the temp directory, which outlives it
    }
    clearPerRequestCaches()
  }
}

/** A v2 request body as sent, or `undefined` when it is not a well-formed hook request naming `harness`. */
function parseHarnessRequest(body: string, harness: AdapterHarness): HarnessHookRequest | undefined {
  let r: unknown
  try {
    r = JSON.parse(body)
  } catch {
    return undefined
  }
  if (r === null || typeof r !== 'object') return undefined
  const q = r as Record<string, unknown>
  const env = q['env']
  const wellFormed =
    q['kind'] === 'hook' &&
    q['harness'] === harness &&
    typeof q['event'] === 'string' &&
    typeof q['input'] === 'string' &&
    typeof q['cwd'] === 'string' &&
    typeof q['elapsedMs'] === 'number' &&
    (q['harnessWaitMs'] === undefined || typeof q['harnessWaitMs'] === 'number') &&
    (q['scriptDir'] === undefined || typeof q['scriptDir'] === 'string') &&
    env !== null &&
    typeof env === 'object' &&
    !Array.isArray(env) &&
    Object.values(env).every((v) => typeof v === 'string')
  return wellFormed ? (q as unknown as HarnessHookRequest) : undefined
}

/** Serve one v2 request through its harness's adapter (hook_adapters.ts). `early` sends an `out` frame at once; `finish` sends the `done` frame, after which the stats row is written, as {@link handle} does for v1. */
async function handleHarness(request: HarnessHookRequest, harness: AdapterHarness, early: (data: string) => void, finish: (stdout: string, exit: number) => void): Promise<void> {
  clearPerRequestCaches()
  // Same short database waits as a hook request over the v1 protocol; see handle.
  limitDbWaitsForHook()
  const startedAt = performance.now()
  const cwdBefore = process.cwd()
  const restoreEnv = swapEnv(request.env)
  const afterReply: (() => void)[] = []
  const elapsedMs = (): number => request.elapsedMs + (performance.now() - startedAt)
  try {
    process.chdir(request.cwd)
    const req = { event: request.event, input: request.input, ...(request.harnessWaitMs === undefined ? {} : { harnessWaitMs: request.harnessWaitMs }), ...(request.scriptDir === undefined ? {} : { scriptDir: request.scriptDir }) }
    const result = await runAdapter(harness, req, {
      // An early frame is where the harness stops waiting, so the wait it records is its own clock up to here.
      early: (data) => {
        early(data)
        return elapsedMs()
      },
      // Only native/tg-hook speaks this protocol, so every call served here is one the native client had served.
      relay: (event, payload, harnessWaitMs) => relayInProcess(event, payload, harnessWaitMs, { elapsedMs, afterReply: (work) => afterReply.push(work), detail: 'native' }),
    })
    finish(result.stdout, result.exit)
    for (const work of afterReply) work()
  } finally {
    restoreEnv()
    try {
      process.chdir(cwdBefore)
    } catch {
      // the directory it sat in between requests is the temp directory, which outlives it
    }
    clearPerRequestCaches()
  }
}

/** Listen on `endpoint`, replacing a Unix socket file left behind by a server that died. Resolves `false` when a live server already holds the endpoint. */
function listen(server: net.Server, endpoint: string): Promise<boolean> {
  const tryListen = (): Promise<NodeJS.ErrnoException | undefined> =>
    new Promise((resolve) => {
      server.once('error', resolve)
      server.listen({ path: endpoint, readableAll: false, writableAll: false }, () => {
        server.removeListener('error', resolve)
        resolve(undefined)
      })
    })
  return tryListen().then(async (err) => {
    if (err === undefined) return true
    if (err.code !== 'EADDRINUSE' || process.platform === 'win32') return false
    // A socket file with nobody behind it refuses the connection; one with a live server accepts it.
    const alive = await new Promise<boolean>((resolve) => {
      const probe = net.connect(endpoint)
      probe.once('connect', () => {
        probe.destroy()
        resolve(true)
      })
      probe.once('error', () => resolve(false))
    })
    if (alive) return false
    fs.rmSync(endpoint, { force: true })
    return (await tryListen()) === undefined
  })
}

/** Options for {@link runHookServer}. Fields marked as test seams are for tests only. */
interface RunHookServerOptions {
  /** Test seam: overrides REQUEST_DEADLINE_MS. */
  requestDeadlineMs?: number
  /** Test seam: overrides FLUSH_DEADLINE_MS. */
  flushDeadlineMs?: number
  /** Test seam: overrides MIN_DRAIN_BYTES_PER_MS. */
  minDrainBytesPerMs?: number
  /** Test seam: receives socket.writableLength after each reply is queued. */
  onReplyQueued?: (pendingBytes: number) => void
}

/** Run a server on `slot` until it retires. `runCli` is the CLI entry point, passed in rather than imported because the CLI is what imports this module. */
export async function runHookServer(slot: number, runCli: RunCli, opts: RunHookServerOptions = {}): Promise<void> {
  restoreCallerNodeOptions()
  clearInheritedHookDeadline()
  if (!Number.isInteger(slot) || slot < 0 || slot >= SERVER_SLOTS) throw new Error(`--slot must be an integer from 0 to ${SERVER_SLOTS - 1}`)
  if (!hookServerEnabled()) {
    touchMarker('disabled', configStamp())
    return
  }
  ensureDataDirPrivate()
  // Stats rows are held and written off the answer path; they are written on a quiet period, a status or CLI request, the row threshold, the age cap, or exit.
  beginStatBatch()
  primeHiddenRulesAhead()
  primeManagedPolicyAhead()
  const key = ensureServerKey()
  const keyPath = serverKeyPath()
  // A build that cannot be named is not served: this returns before the server listens.
  if (stampAtLoad === undefined) return
  // Typed as a string, so the hoisted request handlers below need no narrowing.
  const loadedStamp: string = stampAtLoad
  // Read here, before any request swaps in its caller's environment: the idle period is the server's own, not a caller's.
  const idleExitMs = resolveIdleExitMs(slot)
  const endpoint = endpointFor(slot)
  // Relative paths anywhere below resolve against the caller's directory, which each request sets. Between requests the server sits in the temp directory: a working directory cannot be deleted on Windows, and the temp directory is the one place nothing ever tries to.
  process.chdir(os.tmpdir())
  const status: ServerStatus = { pid: process.pid, slot, version: VERSION, startedAt: Date.now(), lastUsedAt: Date.now(), served: 0, errors: 0 }
  let busy = false
  let retiring = false
  let idleTimer: NodeJS.Timeout | undefined
  // Answers still draining to callers. Serving never waits on them; an exit waits up to the flush deadline.
  const flushing = new Set<Promise<void>>()
  // Callers holding a challenge whose request has not arrived. Such a caller counts its request as handed over once sent, and one never answered fails open to `{}`, so a server that stops tells each of them it is retiring, which they read as "run it yourself", rather than exiting under them.
  const awaitingRequest = new Set<net.Socket>()
  // Every connection still open, so an exit past the flush deadline can end each one.
  const openSockets = new Set<net.Socket>()
  // Cumulative per socket over its life: bytes the kernel took stay counted after writableLength drops.
  const queuedFrameBytes = new WeakMap<net.Socket, number>()
  const sendFrame = (socket: net.Socket, frame: unknown): void => {
    const bytes = encodeFrame(frame)
    queuedFrameBytes.set(socket, (queuedFrameBytes.get(socket) ?? 0) + bytes.length)
    socket.write(bytes)
  }
  /** Send `frame` as the last word on `socket`, held in `flushing` until it has left this process. */
  const endWith = (socket: net.Socket, frame: Record<string, unknown>): void => {
    const flushed = new Promise<void>((resolve) => {
      socket.once('close', () => resolve())
      sendFrame(socket, frame)
      socket.end(() => resolve())
    })
    flushing.add(flushed)
    void flushed.then(() => flushing.delete(flushed))
  }

  // The inode of the socket file this server created. Two servers started past the same dead socket file each remove it and listen, leaving one on a file the other replaced: reachable by nobody, so it exits, and without the close that would unlink the other's socket. Named pipes on Windows have no file to lose.
  let socketIno: bigint | undefined
  const ownsEndpoint = (): boolean => {
    if (socketIno === undefined) return true
    try {
      return fs.statSync(endpoint, { bigint: true, throwIfNoEntry: false })?.ino === socketIno
    } catch {
      // A path this server cannot even look at is not one to decide it has lost.
      return true
    }
  }
  const server = net.createServer((socket) => serveConnection(socket))
  const flushDeadlineMs = resolveFlushDeadlineMs(opts)
  const minDrainBytesPerMs = resolveMinDrainBytesPerMs(opts)
  // Held stats rows are written before the process exits, so a clean stop or idle exit loses none. A reply nobody reads is cut off at a deadline that grows with the bytes still pending on its socket.
  const exitOnceFlushed = (): void => {
    const cuts = [...openSockets].map((socket) => {
      // limit: total counts every frame sent, over-stating long streams; revisit-when: a cut reply is reported
      const pending = queuedFrameBytes.get(socket) ?? 0
      const cutMs = flushCutMs(pending, flushDeadlineMs, minDrainBytesPerMs)
      return setTimeout(() => socket.destroy(), cutMs)
    })
    void Promise.all(flushing).then(() => {
      for (const cut of cuts) clearTimeout(cut)
      try {
        flushStatBatch()
      } finally {
        process.exit(0)
      }
    })
  }
  // Stop accepting at once, and exit as soon as no request is in flight; one that is finishes and exits on its way out.
  const retire = (): void => {
    retiring = true
    if (idleTimer !== undefined) clearTimeout(idleTimer)
    // Closing a Unix socket server unlinks its path, which by now may belong to another server; exiting without the close leaves that file alone.
    if (ownsEndpoint()) server.close()
    for (const socket of awaitingRequest) endWith(socket, { t: 'stale' })
    awaitingRequest.clear()
  }
  const stop = (): void => {
    retire()
    if (!busy) exitOnceFlushed()
  }
  const retireForMemory = (): boolean => {
    if (process.memoryUsage().rss < RSS_RETIRE_BYTES) return false
    // Let the next hook start a clean process instead of inheriting this slot's spawn throttle.
    removeMarker(`spawn-${slot}`)
    stop()
    return true
  }
  // Leaves the marker the next call reads. A replaced build clears this slot's start throttle at once.
  const markRetirement = (reason: string): void => {
    if (reason === 'disabled') touchMarker('disabled', configStamp())
    // An upgrade soon after start would otherwise leave every call cold until the throttle lapsed.
    if (reason === 'bundle replaced') removeMarker(`spawn-${slot}`)
  }
  const requestDeadlineMs = opts.requestDeadlineMs ?? REQUEST_DEADLINE_MS
  // Rejects with RequestDeadlineError once the deadline passes. The hung work is never cancelled and `busy` stays set: env and cwd are process state it may still touch, so the caller answers fail-open and exits.
  const withDeadline = async (work: Promise<void>): Promise<void> => {
    let timer: NodeJS.Timeout | undefined
    const expired = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new RequestDeadlineError(`request exceeded ${requestDeadlineMs} ms`)), requestDeadlineMs)
    })
    try {
      await Promise.race([work, expired])
    } finally {
      clearTimeout(timer)
    }
  }
  // The request in flight will not finish: refuse new contact and leave through the flush every answer already sent waits on.
  const abandonAndExit = (): void => {
    retire()
    exitOnceFlushed()
  }
  const armIdle = (): void => {
    if (retireForMemory()) return
    if (idleTimer !== undefined) clearTimeout(idleTimer)
    idleTimer = setTimeout(stop, idleExitMs)
  }

  function serveConnection(socket: net.Socket): void {
    let nc = ''
    let ns = ''
    // Set by a v2 hello: the harness whose adapter answers this connection.
    let harness: AdapterHarness | undefined
    socket.setTimeout(HANDSHAKE_IDLE_MS, () => socket.destroy())
    socket.on('error', () => socket.destroy())
    openSockets.add(socket)
    socket.once('close', () => {
      awaitingRequest.delete(socket)
      openSockets.delete(socket)
    })
    const onMessage = (msg: Record<string, unknown>): void => {
      if (msg['t'] === 'hello' && nc === '') {
        const v2 = msg['v'] === HARNESS_PROTOCOL_VERSION
        if ((msg['v'] !== PROTOCOL_VERSION && !v2) || typeof msg['nc'] !== 'string' || msg['nc'] === '') return void socket.destroy()
        if (v2) {
          if (typeof msg['h'] !== 'string') return void socket.destroy()
          // A harness this build has no adapter for is one it cannot answer for: the client runs its own fallback, which is the command wired today.
          if (!isAdapterHarness(msg['h'])) return void endWith(socket, { t: 'refused', reason: 'unknown harness' })
          harness = msg['h']
        }
        const reason = retiring ? 'retiring' : retirementReason(loadedStamp, !busy)
        if (reason !== undefined) {
          markRetirement(reason)
          sendFrame(socket, { t: 'stale' })
          socket.end(() => {
            if (!retiring) stop()
          })
          return
        }
        // A status or stop request is answered without waiting for the one in flight, so `hook-server stop` reaches a server mid-request.
        if (busy && (harness !== undefined || msg['ctl'] !== true)) {
          sendFrame(socket, { t: 'busy' })
          return void socket.end()
        }
        nc = msg['nc']
        ns = nonce()
        if (harness === undefined) {
          sendFrame(socket, { t: 'challenge', v: PROTOCOL_VERSION, ns, mac: mac(key, 'S', nc, ns) })
        } else {
          const { noop, noops } = noopOutputs(harness)
          sendFrame(socket, { t: 'challenge', v: HARNESS_PROTOCOL_VERSION, ns, noop, noops, mac: challengeMacV2(key, nc, ns, harness, noop, noops) })
        }
        awaitingRequest.add(socket)
        return
      }
      if (msg['t'] === 'req' && ns !== '' && harness !== undefined) {
        const h = harness
        const body = msg['body']
        if (typeof body !== 'string' || !macMatches(requestMacV2(key, nc, ns, h, body), msg['mac'])) return void socket.destroy()
        if (!awaitingRequest.delete(socket)) return
        const request = parseHarnessRequest(body, h)
        if (request === undefined) return void socket.destroy()
        if (busy || retiring) {
          sendFrame(socket, { t: retiring ? 'stale' : 'busy' })
          return void socket.end()
        }
        busy = true
        socket.setTimeout(0)
        // `out` frames are numbered from 0 and `done` says how many there were, so a client verifying the MACs sees any frame dropped, reordered or replayed. Only the first `done` is sent: a failure after it has nothing left to answer.
        let seq = 0
        let finished = false
        const early = (data: string): void => {
          if (finished) return
          sendFrame(socket, { t: 'out', seq, data, mac: outFrameMac(key, nc, ns, seq, data) })
          seq++
        }
        const finish = (stdout: string, exit: number): void => {
          if (finished) return
          finished = true
          endWith(socket, { t: 'done', stdout, exit, n: seq, mac: doneFrameMac(key, nc, ns, stdout, exit, seq) })
        }
        void (async () => {
          try {
            await withDeadline(handleHarness(request, h, early, finish))
            status.served++
          } catch (e) {
            status.errors++
            // What this harness prints when a request is lost, which is what the v1 path fails open to once the shim has translated it.
            finish(noopFor(h, request.event), 0)
            if (e instanceof RequestDeadlineError) return abandonAndExit()
          }
          busy = false
          status.lastUsedAt = Date.now()
          if (retiring) stop()
          else armIdle()
        })()
        return
      }
      if (msg['t'] === 'req' && ns !== '') {
        const body = msg['body']
        if (typeof body !== 'string' || !macMatches(mac(key, 'C', nc, ns, body), msg['mac'])) return void socket.destroy()
        // Already told it is retiring: the request crossed that answer on the wire, and the caller is running it itself.
        if (!awaitingRequest.delete(socket)) return
        let request: ServerRequest | undefined
        let parseError: unknown
        try {
          request = JSON.parse(body) as ServerRequest
        } catch (e) {
          parseError = e
        }
        const kind = (request as { kind?: unknown } | null | undefined)?.kind
        if (kind === 'status' || kind === 'stop') {
          // The status reply includes the dropped-row count after a best-effort flush.
          if (kind === 'status') flushStatBatch({ final: false })
          const resBody = JSON.stringify({ ok: true, info: { ...status, statRowsDropped: statBatchDroppedRows() } } satisfies ServerReply)
          endWith(socket, { t: 'res', mac: mac(key, 'R', nc, ns, resBody), body: resBody })
          // Exits once the answer has left, or once a request in flight has been answered.
          if (kind === 'stop' && !retiring) stop()
          return
        }
        // Another caller may have been dispatched between this one's challenge and its request, or asked this server to stop.
        if (busy || retiring) {
          sendFrame(socket, { t: retiring ? 'stale' : 'busy' })
          return void socket.end()
        }
        busy = true
        socket.setTimeout(0)
        // Only the first reply is sent: a failure after it has nothing left to answer. The reply drains on this socket alone, so a caller slow to read it holds up nobody but itself; until it has left this process (or the caller hung up) it sits in `flushing`, which an exit waits on.
        let replied = false
        const reply = (res: ServerReply): void => {
          if (replied) return
          replied = true
          const resBody = JSON.stringify(res)
          endWith(socket, { t: 'res', mac: mac(key, 'R', nc, ns, resBody), body: resBody })
          opts.onReplyQueued?.(socket.writableLength)
        }
        void (async () => {
          try {
            if (request === undefined) throw parseError
            await withDeadline(handle(request as WorkRequest, runCli, reply))
            status.served++
          } catch (e) {
            status.errors++
            reply({ ok: false, error: e instanceof Error ? e.message : String(e) })
            if (e instanceof RequestDeadlineError) return abandonAndExit()
          }
          busy = false
          status.lastUsedAt = Date.now()
          if (retiring) stop()
          else armIdle()
        })()
        return
      }
      socket.destroy()
    }
    readFrames(socket, onMessage, () => undefined)
  }

  if (!(await listen(server, endpoint))) return
  if (process.platform !== 'win32') socketIno = fs.statSync(endpoint, { bigint: true }).ino
  removeMarker('failed')
  setInterval(() => {
    if (retireForMemory()) return
    if (!fs.existsSync(keyPath) || !ownsEndpoint()) stop()
    if (retiring) return
    // The tick checks the build only; the disabled switch is read at contact, not mid-request.
    const reason = retirementReason(loadedStamp, false)
    if (reason === undefined) return
    markRetirement(reason)
    stop()
  }, KEY_CHECK_MS).unref()
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(endpoint, 0o600)
    } catch {
      // the handshake, not the socket mode, is what keeps other users out
    }
  }
  armIdle()
}

/** Sandbox, process and request helpers shared by the tests/hook_server.*.test.ts files. */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import * as crypto from 'node:crypto'
import { once } from 'node:events'
import * as fs from 'node:fs'
import * as net from 'node:net'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterEach, expect } from 'vitest'

import { _resetDataDirCacheForTesting, dataDirForHome } from '../../src/constants.js'
import { mac, macMatches, nonce, PROTOCOL_VERSION, readFrames, serverKeyPath, touchMarker, writeFrame, type ServerReply, type ServerRequest, type ServerStatus } from '../../src/hook_ipc.js'
import { readPidFile, workerPidPath } from '../../src/worker_lifecycle.js'

import { BUNDLE, ROOT } from './bundle.js'
import { isHookServerCommandLine, killAllIfCommandLine, tiedToHandles } from './kill_if_command_line.js'
import { removeTree } from './remove_tree.js'

export type Env = Record<string, string>

export interface Sandbox {
  base: string
  dataDir: string
  home: string
  proj: string
  env: Env
  bundle: string
  pids: Set<number>
  children: ChildProcess[]
  cleanup: Array<() => void>
  /** Lets go of every request {@link occupy} is holding open; run before the servers are stopped so none waits on its own hold. */
  releases: Array<() => void>
}

const sandboxes: Sandbox[] = []
export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function processEnv(): Env {
  const env: Env = {}
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v
  return env
}

/** The data folder a test names with TOKEN_GOAT_DATA_DIR under `base`, and the variables that put the default folder somewhere else there. A folder equal to a default one counts as default, where a worktree build starts no server, so the named one is never the default. */
export function scratchDataEnv(base: string): { dataDir: string; vars: Env } {
  const dataDir = path.join(base, 'tg-data')
  const defaultDir = dataDirForHome(base)
  const envRoot = process.platform === 'win32' ? path.dirname(path.dirname(defaultDir)) : path.dirname(defaultDir)
  return { dataDir, vars: { LOCALAPPDATA: envRoot, XDG_DATA_HOME: envRoot, TOKEN_GOAT_DATA_DIR: dataDir } }
}

/** A private data directory, token-goat home and project directory, and the environment that points a spawned token-goat at them with the server turned on. `bundle` is the launcher to run: the real dist/token-goat.mjs unless a test needs a copy it may modify. `serverEnv: 'unset'` leaves TOKEN_GOAT_HOOK_SERVER out entirely, for tests of the config switch: src/config.ts lets that variable override `hooks.server` either way, so setting it to 1 would hide the config. */
export function sandbox(opts: { bundle?: string; serverEnv?: 'on' | 'unset' } = {}): Sandbox {
  const bundle = opts.bundle ?? BUNDLE
  // realpath expands a Windows 8.3 short temp path, so the data directory the server derives from LOCALAPPDATA is spelled exactly as this test spells it.
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hs-')))
  const { dataDir, vars } = scratchDataEnv(base)
  const home = path.join(base, 'tg-home')
  const proj = path.join(base, 'proj')
  fs.mkdirSync(proj, { recursive: true })
  // HAND-DERIVED fixture: a markdown file needs no index for `section`/`outline`, so the warm and cold runs below answer from the file itself.
  fs.writeFileSync(path.join(proj, 'notes.md'), '# Title\n\nintro\n\n## Alpha\n\nalpha body\n\n## Beta\n\nbeta body\n')
  const env: Env = {
    ...processEnv(),
    HOME: base,
    USERPROFILE: base,
    ...vars,
    APPDATA: base,
    XDG_CONFIG_HOME: base,
    TOKEN_GOAT_HOME: home,
    TOKEN_GOAT_HOOK_SERVER: '1',
  }
  if (opts.serverEnv === 'unset') delete env['TOKEN_GOAT_HOOK_SERVER']
  const sb: Sandbox = { base, dataDir, home, proj, env, bundle, pids: new Set(), children: [], cleanup: [], releases: [] }
  sandboxes.push(sb)
  return sb
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export interface Run {
  status: number | null
  stdout: string
  stderr: string
  ms: number
}

interface NodeOpts {
  env?: Env
  cwd?: string
  input?: string
}

export function runNode(sb: Sandbox, argv: string[], opts: NodeOpts): Run {
  const start = performance.now()
  const res = spawnSync(process.execPath, argv, { cwd: opts.cwd ?? sb.proj, env: { ...sb.env, ...opts.env }, input: opts.input, encoding: 'utf8', timeout: 30_000 })
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '', ms: performance.now() - start }
}

/** The same as {@link runNode} without blocking this process's event loop, for a test whose own listener has to answer the child while it runs. */
export function runNodeAsync(sb: Sandbox, argv: string[], opts: NodeOpts): Promise<Run> {
  const start = performance.now()
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, argv, { cwd: opts.cwd ?? sb.proj, env: { ...sb.env, ...opts.env }, stdio: ['pipe', 'pipe', 'pipe'] })
    // Tracked so the sandbox cleanup ends it if it is still alive when the test ends.
    sb.children.push(child)
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString('utf8')))
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString('utf8')))
    child.on('error', reject)
    child.on('close', (status) => resolve({ status, stdout, stderr, ms: performance.now() - start }))
    // A server that stopped reading stdin early would fail this write with EPIPE; that is not what these cases test.
    child.stdin.on('error', () => undefined)
    child.stdin.end(opts.input ?? '')
  })
}

export function cli(sb: Sandbox, args: string[], opts: NodeOpts = {}): Run {
  return runNode(sb, [sb.bundle, ...args], opts)
}

export function cliAsync(sb: Sandbox, args: string[], opts: NodeOpts = {}): Promise<Run> {
  return runNodeAsync(sb, [sb.bundle, ...args], opts)
}

/** The same call with the server turned off: the path every call took before the server existed, and the output a served call must reproduce byte for byte. */
export function cold(sb: Sandbox, args: string[], opts: NodeOpts = {}): Run {
  return cli(sb, args, { ...opts, env: { ...opts.env, TOKEN_GOAT_HOOK_SERVER: '0' } })
}

export function statuses(sb: Sandbox): ServerStatus[] {
  const res = cli(sb, ['hook-server', 'status', '--json'])
  expect(res.status, res.stderr).toBe(0)
  const list = JSON.parse(res.stdout) as ServerStatus[]
  for (const s of list) sb.pids.add(s.pid)
  return list
}

// Holds slot 0 inside a real request until `release()`: `compress` runs a child that writes a marker once it is running and then waits for a release file, and a server serves one request at a time. Waiting on the marker, not a fixed sleep, is what says the server is mid-request, and holding until released rather than for a fixed time keeps a slow machine from letting the request finish before the concurrent call arrives. The child gives up on its own after `holdMs`, which a test sets short when the server is blocked in the request and the test needs it to finish by itself: the server runs the child synchronously, so it answers nothing, not even `status`, until the child is gone.
export function occupy(sb: Sandbox, key: Buffer, holdMs = 60_000, env: Env = sb.env): { dispatched: Promise<void>; reply: Promise<ServerReply>; running: () => Promise<void>; release: () => void } {
  const fwd = (p: string): string => p.split(path.sep).join('/')
  const hold = fwd(path.join(sb.base, 'hold.cjs'))
  const started = fwd(path.join(sb.base, 'hold-started'))
  const released = fwd(path.join(sb.base, 'hold-release'))
  fs.writeFileSync(hold, `const fs = require('fs')\nconst [started, released] = process.argv.slice(2)\nfs.writeFileSync(started, '1')\nconst end = Date.now() + ${holdMs}\nconst timer = setInterval(() => { if (fs.existsSync(released) || Date.now() > end) clearInterval(timer) }, 50)\n`)
  const release = (): void => fs.writeFileSync(released, '1')
  sb.releases.push(release)
  const req = rawRequest(distEndpoint(sb, 0), key, { kind: 'cli', argv: ['compress', '--shell', 'native', '-c', `node "${hold}" "${started}" "${released}"`], env, cwd: sb.proj })
  return { dispatched: req.dispatched, reply: req.reply, running: () => until('the held request to be running', () => (fs.existsSync(started) ? true : undefined), 30_000).then(() => undefined), release }
}

export function servedBySlot(sb: Sandbox): Record<number, number> {
  return Object.fromEntries(statuses(sb).map((s) => [s.slot, s.served]))
}

/** Calls served across every slot. Which slot answers is timing, not behavior: a slot 0 held past HEDGE_MS (src/hook_client.ts) has the client ask slot 1 beside it and start it when absent, and a loaded machine's pre-push once failed on `{ 0: 5, 1: 0 }` for exactly that. That each call was served is what these tests are about. */
export function servedTotal(sb: Sandbox): number {
  return statuses(sb).reduce((sum, s) => sum + s.served, 0)
}

/** Waits for the served count to reach `n`, then asserts it exactly. The stats row is written after the caller has its answer (src/hook_server.ts handle), so a status read straight after a call can precede the row; polling for the real count, and asserting it once it arrives, keeps a slow machine from reading the moment before while still failing on a count that is wrong. */
export async function expectServedTotal(sb: Sandbox, n: number, label?: string): Promise<void> {
  await until(`${n} served calls`, () => (servedTotal(sb) === n ? true : undefined))
  expect(servedTotal(sb), label).toBe(n)
}

/** {@link expectServedTotal} per slot. */
export async function expectServedBySlot(sb: Sandbox, expected: Record<number, number>): Promise<void> {
  await until('the expected per-slot served counts', () => (JSON.stringify(servedBySlot(sb)) === JSON.stringify(expected) ? true : undefined))
  expect(servedBySlot(sb)).toEqual(expected)
}

export async function until<T>(label: string, probe: () => T | undefined, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = probe()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}`)
    await sleep(100)
  }
}

/** One status ask for a caller that waits on a server that is still starting: an answer that says it is not conclusive (exit 1 with `conclusive: false`, which is what a key file not yet complete gives) is "not yet" and returns undefined, and every other failure is as strict as {@link statuses}. */
export function statusesOrNotYet(sb: Sandbox): ServerStatus[] | undefined {
  const res = cli(sb, ['hook-server', 'status', '--json'])
  if (res.status === 1) {
    let parsed: unknown
    try {
      parsed = JSON.parse(res.stdout)
    } catch {
      parsed = undefined
    }
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) && (parsed as { conclusive?: unknown }).conclusive === false) {
      const partial = (parsed as { statuses?: ServerStatus[] }).statuses ?? []
      for (const s of partial) sb.pids.add(s.pid)
      return undefined
    }
  }
  return statuses(sb)
}

/** Waits until exactly `slots` answer status, and returns their reports in slot order; a status that is not conclusive yet is asked again. */
export async function waitForSlots(sb: Sandbox, slots: number[]): Promise<ServerStatus[]> {
  return until(`servers on slots ${slots.join(',')}`, () => {
    const answered = statusesOrNotYet(sb)
    if (answered === undefined) return undefined
    const list = answered.sort((a, b) => a.slot - b.slot)
    return list.map((s) => s.slot).join(',') === slots.join(',') ? list : undefined
  })
}

/** Start a server in the foreground of this test, so its exit code and stderr are observable. */
export function startServer(sb: Sandbox, slot: number, env: Env = {}): { child: ChildProcess; exit: Promise<number | null>; stderr: () => string } {
  const child = spawn(process.execPath, [sb.bundle, 'hook-server', 'run', '--slot', String(slot)], { cwd: sb.base, env: { ...sb.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
  sb.children.push(child)
  if (child.pid !== undefined) sb.pids.add(child.pid)
  let err = ''
  child.stderr?.on('data', (d: Buffer) => (err += d.toString('utf8')))
  child.stdout?.resume()
  const exit = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)))
  return { child, exit, stderr: () => err }
}

export async function exitsWithin(exit: Promise<number | null>, ms: number): Promise<number | null | 'still running'> {
  return Promise.race([exit, sleep(ms).then(() => 'still running' as const)])
}

/** Marks slots as recently spawned, which the client's 30s autostart rate limit (hook_client.ts startServer) honours: a test that must observe a fallback without a background server appearing under it pre-empts the spawn this way. */
export function blockAutostart(sb: Sandbox, slots: number[]): void {
  for (const slot of slots) touchMarker(`spawn-${slot}`, 'blocked by test', sb.dataDir)
}

/** Driver for the real client module: relays one hook call through `relayViaServer` and prints what came back, `null` meaning nothing was dispatched and a shim would run the hook itself. */
function writeDriver(sb: Sandbox): string {
  const p = path.join(sb.base, 'relay-driver.mjs')
  fs.writeFileSync(
    p,
    [
      "import { readFileSync } from 'node:fs'",
      "import { pathToFileURL } from 'node:url'",
      'const [clientPath, event] = process.argv.slice(2)',
      'const { relayViaServer } = await import(pathToFileURL(clientPath).href)',
      "const out = await relayViaServer(event, readFileSync(0, 'utf8'))",
      'process.stdout.write(JSON.stringify({ out: out ?? null }))',
      '',
    ].join('\n'),
  )
  return p
}

function relayArgv(sb: Sandbox, event: string): string[] {
  const driver = path.join(sb.base, 'relay-driver.mjs')
  if (!fs.existsSync(driver)) writeDriver(sb)
  return [driver, path.join(path.dirname(sb.bundle), 'token-goat-hook-client.mjs'), event]
}

export function relayResult(res: Run): string | null {
  expect(res.status, res.stderr).toBe(0)
  return (JSON.parse(res.stdout) as { out: string | null }).out
}

export function relay(sb: Sandbox, event: string, input: string, opts: Omit<NodeOpts, 'input'> = {}): string | null {
  return relayResult(runNode(sb, relayArgv(sb, event), { ...opts, input }))
}

export async function relayAsync(sb: Sandbox, event: string, input: string): Promise<string | null> {
  return relayResult(await runNodeAsync(sb, relayArgv(sb, event), { input }))
}

// HAND-DERIVED payload: preBashHandler (src/hooks_bash.ts) denies `find | xargs grep -l` outright with no index or config behind the decision. The same call repeated in one session gets a shorter repeat-refusal instead, so every run compared below uses its own session id.
export function bashDenyPayload(sessionId: string): string {
  return JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'find . -name "*.ts" | xargs grep -l TokenGoat' }, session_id: sessionId })
}

/** The endpoint the built client and server use for `slot`. FORMAT-DERIVED from src/hook_ipc.ts endpointFor/endpointId: the id hashes the data directory and the realpath of the bundle's own directory, which this process (running from src/) cannot ask the bundle for. Every use below is self-checking: the real client must connect to a listener bound here, or the real server must pass the key challenge on it. */
export function distEndpoint(sb: Sandbox, slot: number): string {
  const fold = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p)
  const bundleDir = fs.realpathSync.native(path.dirname(sb.bundle))
  const id = `${crypto.createHash('sha256').update(`${fold(sb.dataDir)}\0${fold(bundleDir)}`).digest('hex').slice(0, 16)}-${slot}`
  if (process.platform === 'win32') return String.raw`\\.\pipe\token-goat-hooks-` + id
  const inData = path.join(sb.dataDir, `hooks-${id}.sock`)
  if (Buffer.byteLength(inData) < 100) return inData
  return path.join(os.tmpdir(), `token-goat-${process.getuid?.() ?? 'u'}`, `${id}.sock`)
}

/** Each client socket rawRequest opens; every test destroys them all, even one that failed part-way. */
const clientSockets = new Set<net.Socket>()

/** Speaks the client side of the handshake by hand (FORMAT-DERIVED from src/hook_client.ts attempt) to hold a server busy with a request of the test's choosing. With `stall`, it stops reading once the request is sent, as a caller slow to take its answer would, until `resume` is called. */
export function rawRequest(endpoint: string, key: Buffer, request: ServerRequest, opts: { stall?: boolean; control?: boolean; paceMs?: number; stallAfterBytes?: number; onStalled?: () => void } = {}): { dispatched: Promise<void>; reply: Promise<ServerReply>; firstByte: Promise<void>; resume: () => void } {
  // With stallAfterBytes, the reader pauses once it has read that many reply bytes, then calls onStalled.
  let readBytes = 0
  let hasStalled = false
  let markDispatched: () => void = () => undefined
  const dispatched = new Promise<void>((resolve) => (markDispatched = resolve))
  let markFirstByte: () => void = () => undefined
  const firstByte = new Promise<void>((resolve) => (markFirstByte = resolve))
  // With paceMs, the reader pauses after every PACE_BYTES of the reply.
  const PACE_BYTES = 64 * 1024
  let sent = false
  let paced = 0
  const socket = net.connect(endpoint)
  clientSockets.add(socket)
  const reply = new Promise<ServerReply>((resolve, reject) => {
    socket.once('close', () => reject(new Error('the server closed the connection before the reply')))
    // Counted only once the request is sent, so the first chunk seen is the reply, not the challenge.
    socket.on('data', (chunk: Buffer) => {
      if (!sent) return
      markFirstByte()
      readBytes += chunk.length
      if (opts.stallAfterBytes !== undefined && !hasStalled && readBytes >= opts.stallAfterBytes) {
        hasStalled = true
        socket.pause()
        opts.onStalled?.()
      }
      if (opts.paceMs === undefined) return
      paced += chunk.length
      if (paced < PACE_BYTES) return
      paced = 0
      socket.pause()
      setTimeout(() => socket.resume(), opts.paceMs)
    })
    const nc = nonce()
    let ns = ''
    socket.on('error', reject)
    socket.on('connect', () => writeFrame(socket, { t: 'hello', v: PROTOCOL_VERSION, nc, ...(opts.control === true ? { ctl: true } : {}) }))
    readFrames(
      socket,
      (msg) => {
        if (msg['t'] === 'challenge') {
          ns = String(msg['ns'])
          if (!macMatches(mac(key, 'S', nc, ns), msg['mac'])) return reject(new Error('server failed the key challenge'))
          const body = JSON.stringify(request)
          writeFrame(socket, { t: 'req', mac: mac(key, 'C', nc, ns, body), body })
          sent = true
          if (opts.stall) socket.pause()
          markDispatched()
          return
        }
        if (msg['t'] === 'res') {
          const body = String(msg['body'])
          if (!macMatches(mac(key, 'R', nc, ns, body), msg['mac'])) return reject(new Error('reply MAC mismatch'))
          socket.destroy()
          return resolve(JSON.parse(body) as ServerReply)
        }
        reject(new Error(`unexpected frame ${JSON.stringify(msg)}`))
      },
      reject,
    )
  })
  void reply.catch(() => undefined)
  return { dispatched, reply, firstByte, resume: () => void socket.resume() }
}

/** Evaluates `fn` with this process's data directory pointed at the sandbox's, so real exports that read it (configStamp) answer for the sandbox. */
export function inDataDir<T>(sb: Sandbox, fn: () => T): T {
  const saved = { LOCALAPPDATA: process.env['LOCALAPPDATA'], XDG_DATA_HOME: process.env['XDG_DATA_HOME'], TOKEN_GOAT_DATA_DIR: process.env['TOKEN_GOAT_DATA_DIR'] }
  process.env['LOCALAPPDATA'] = sb.env['LOCALAPPDATA']
  process.env['XDG_DATA_HOME'] = sb.env['XDG_DATA_HOME']
  process.env['TOKEN_GOAT_DATA_DIR'] = sb.env['TOKEN_GOAT_DATA_DIR']
  _resetDataDirCacheForTesting()
  try {
    return fn()
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    _resetDataDirCacheForTesting()
  }
}

export function writeConfig(sb: Sandbox, text: string, mtime: Date): void {
  const p = path.join(sb.dataDir, 'config.toml')
  fs.mkdirSync(sb.dataDir, { recursive: true })
  fs.writeFileSync(p, text)
  fs.utimesSync(p, mtime, mtime)
}

export function expectSameRun(actual: Run, expected: Run): void {
  expect({ status: actual.status, stdout: actual.stdout, stderr: actual.stderr }).toEqual({ status: expected.status, stdout: expected.stdout, stderr: expected.stderr })
}

/** A sandbox running a private copy of dist/, for a test that rewrites one of its files. The copy resolves its native dependencies through a junction to this repo's node_modules, as tests/bridges/inprocess.test.ts's hook fixture does. */
export function sandboxOnDistCopy(): { sb: Sandbox; copy: string } {
  const copy = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-hs-dist-')))
  const dist = path.join(ROOT, 'dist')
  for (const f of fs.readdirSync(dist)) if (fs.statSync(path.join(dist, f)).isFile()) fs.copyFileSync(path.join(dist, f), path.join(copy, f))
  const link = path.join(copy, 'node_modules')
  fs.symlinkSync(path.join(ROOT, 'node_modules'), link, 'junction')
  const sb = sandbox({ bundle: path.join(copy, 'token-goat.mjs') })
  // Registered after the sandbox's own cleanup would run, so the junction is unlinked on its own before anything recursive touches the copy.
  sb.cleanup.push(() => {
    fs.unlinkSync(link)
    removeTree(copy)
  })
  return { sb, copy }
}

/** Per-test cleanup for each tests/hook_server.*.test.ts file: call it once at the top level. */
export function registerHookServerCleanup(): void {
  afterEach(async () => {
    await cleanupSandboxes()
  })
  afterEach(() => {
    for (const socket of clientSockets) socket.destroy()
    clientSockets.clear()
  })
}

/** Polls each pid until it exits or the limit passes; a survivor is left for the caller to report. */
async function waitForPids(pids: Iterable<number>, limitMs: number): Promise<void> {
  const deadline = Date.now() + limitMs
  for (const pid of pids) {
    while (pidAlive(pid) && Date.now() < deadline) await sleep(50)
  }
}

/** Tears down every sandbox this file created; registerHookServerCleanup runs it after each test. */
export async function cleanupSandboxes(): Promise<void> {
  // Every step of every sandbox runs even when an earlier one throws (an EBUSY on rmSync must not skip the later sandboxes); the failures are thrown together at the end.
  const failures: unknown[] = []
  const attempt = (step: () => void): void => {
    try {
      step()
    } catch (err) {
      failures.push(err)
    }
  }
  while (sandboxes.length > 0) {
    const sb = sandboxes.pop() as Sandbox
    for (const release of sb.releases) attempt(release)
    // Servers that answer this sandbox's own status, asked before the stop: a pid reported over its authenticated endpoint is the sandbox's, which stays true when the OS command-line query fails.
    const answering = new Set<number>()
    try {
      for (const s of statuses(sb)) answering.add(s.pid)
    } catch {
      // nothing answers: the stop and the handles below still run
    }
    try {
      cli(sb, ['hook-server', 'stop'])
    } catch {
      // the stop below by pid still runs
    }
    // A server writes the key before it listens, and the stop keeps it: no key means none has listened here.
    if (fs.existsSync(serverKeyPath(sb.dataDir))) {
      // A server that survived the stop, or started after the first poll, is named here for the kill.
      try {
        for (const s of statuses(sb)) answering.add(s.pid)
      } catch {
        // nothing answers: the kill below still runs
      }
    }
    // A worker a served request started holds global.db too, and no hook-server stop reaches it.
    const worker = readPidFile(sb.dataDir)
    if (worker !== null) {
      attempt(() => cli(sb, ['worker', 'stop']))
      // The stop returns once the worker is signalled, before it has exited; a pid file it left in place names a process that is not ours to wait for.
      if (worker !== process.pid && !fs.existsSync(workerPidPath(sb.dataDir))) await waitForPids([worker], 10_000)
    }
    await waitForPids(sb.pids, 5000)
    try {
      killAllIfCommandLine(sb.pids, isHookServerCommandLine, { signal: 'SIGTERM', tied: (pid) => answering.has(pid) || tiedToHandles(sb.children)(pid) })
    } catch (err) {
      failures.push(err)
    }
    // A killed server still holds its files until it exits; a survivor is left for removeTree to report.
    await waitForPids(sb.pids, 5000)
    for (const child of sb.children) if (child.exitCode === null && child.signalCode === null) attempt(() => child.kill())
    // A process still holding the sandbox as its working directory makes rmSync fail with EPERM on Windows, so wait for each kill to land.
    for (const child of sb.children) {
      if (child.exitCode !== null || child.signalCode !== null) continue
      // The limit is a failure deadline: a kill that never lands is reported, and the other sandboxes are still cleaned.
      await once(child, 'exit', { signal: AbortSignal.timeout(5000) }).catch((err: unknown) => failures.push(err))
    }
    for (const fn of sb.cleanup) attempt(fn)
    attempt(() => removeTree(sb.base))
  }
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1) throw new AggregateError(failures, 'hook server sandbox cleanup failed')
}

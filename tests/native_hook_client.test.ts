/** The native hook client (native/tg-hook) end to end: what it relays, when it falls back to the command after `--`, and what it prints when a request it handed over is never answered. The rule it keeps is src/hook_client.ts's: a call is run by the server or by the wrapped command, never both and never neither, and only a failure after the request was handed over prints the harness's no-op instead. Most cases talk to fake servers listening on the endpoints the client computes for a fake bundle directory, so each can misbehave on purpose; the rest use a real `hook-server run` from the built bundle, started by the wrapped Node command's own autostart. Every fake frame is built with the MAC functions of src/hook_ipc.ts, the server's own definitions. */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as net from 'node:net'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished } from 'vitest'

import { queryProcessCommandLine } from '../src/resident_process.js'
import {
  challengeMacV2,
  doneFrameMac,
  endpointFor,
  HARNESS_PROTOCOL_VERSION,
  macMatches,
  markerPath,
  MAX_FRAME_BYTES,
  nonce,
  outFrameMac,
  readFrames,
  requestMacV2,
  serverKeyPath,
  writeFrame,
} from '../src/hook_ipc.js'
import { BUNDLE } from './helpers/bundle.js'
import { HARNESS_DETECTION_ENV_KEYS } from './helpers/harness-env.js'
import { slotStatus, waitIdle } from './helpers/hook_server_probe.js'
import { scratchDataEnv } from './helpers/hook_server_sandbox.js'
import { killIfCommandLine } from './helpers/kill_if_command_line.js'
import { buildNative } from './helpers/native_bin.js'
import { waitGone } from './helpers/process_alive.js'

type Env = Record<string, string>
type Frame = Record<string, unknown>

const WIN = process.platform === 'win32'
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const sha256 = (b: Buffer): string => crypto.createHash('sha256').update(b).digest('hex')

/** The sandbox every call runs in: data, config and harness homes under one scratch directory, so nothing reaches the real ledger or any real harness setting. */
interface Sandbox {
  base: string
  proj: string
  dataDir: string
  tmp: string
  env: Env
  key: Buffer
  fakeEntry: string
  fakeBundle: string
  fb: string
  counter: string
}

let sb: Sandbox
let bin = ''

function sandboxEnv(base: string, dataDir: string, tmp: string): Env {
  const env: Env = {}
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v
  for (const k of HARNESS_DETECTION_ENV_KEYS) delete env[k]
  return {
    ...env,
    HOME: base,
    USERPROFILE: base,
    CLAUDE_CONFIG_DIR: path.join(base, '.claude'),
    CODEX_HOME: path.join(base, '.codex'),
    KIMI_CODE_HOME: path.join(base, '.kimi-code'),
    COPILOT_HOME: path.join(base, '.copilot'),
    ...scratchDataEnv(base).vars,
    APPDATA: path.join(base, 'AppData', 'Roaming'),
    XDG_CONFIG_HOME: path.join(base, '.config'),
    TOKEN_GOAT_HOME: path.join(base, 'tg-home'),
    // The project lives beside this temp directory, not under it: the edit handler keeps anything under the system temp directory out of the index queue, which the async-detach case below checks for.
    TEMP: tmp,
    TMP: tmp,
    TMPDIR: tmp,
    TOKEN_GOAT_HOOK_SERVER: '1',
  }
}

/** The wrapped command the fallback cases run: it counts its runs in a file, then prints the length and hash of the stdin it got (`echo`), dies of SIGTERM after that (`signal`), or records its pid and never exits (`hang`). */
const FALLBACK_SCRIPT = [
  "const fs = require('node:fs')",
  "const crypto = require('node:crypto')",
  'const [counter, code, mode, pidFile] = process.argv.slice(2)',
  "fs.appendFileSync(counter, 'x')",
  "if (mode === 'hang') {",
  '  fs.writeFileSync(pidFile, String(process.pid))',
  '  setInterval(() => {}, 1000)',
  '} else {',
  '  const chunks = []',
  "  process.stdin.on('data', (c) => chunks.push(c))",
  "  process.stdin.on('end', () => {",
  '    const b = Buffer.concat(chunks)',
  "    process.stdout.write(JSON.stringify({ fallback: b.length + ' ' + crypto.createHash('sha256').update(b).digest('hex') }))",
  "    if (mode === 'signal') process.kill(process.pid, 'SIGTERM')",
  '    else process.exitCode = Number(code)',
  '  })',
  '}',
  '',
].join('\n')

// Whether `pid` still names the process whose command line carried `token`: ESRCH is dead. A readable line without the token is a stranger on a reused number, so the original is gone. EPERM, an unreadable line (a zombie has one) and a failed query stay alive.
function isAlive(pid: number, token: string): boolean {
  try {
    process.kill(pid, 0)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === 'ESRCH') return false
    if (code !== 'EPERM') throw e
  }
  const query = queryProcessCommandLine(pid)
  if (query.status === 'gone') return false
  return !(query.status === 'found' && query.commandLine !== '' && !query.commandLine.includes(token))
}

function fbTail(code = 0, mode = 'echo', pidFile = ''): string[] {
  return [process.execPath, sb.fb, sb.counter, String(code), mode, pidFile]
}

function fallbackRuns(): number {
  try {
    return fs.readFileSync(sb.counter).length
  } catch {
    return 0
  }
}

const fallbackOutput = (input: Buffer): string => JSON.stringify({ fallback: `${String(input.length)} ${sha256(input)}` })

function cli(args: string[], env: Env = {}): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, [BUNDLE, ...args], { cwd: sb.base, env: { ...sb.env, ...env }, encoding: 'utf8', timeout: 120_000 })
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' }
}

interface Run {
  stdout: Buffer
  stderr: string
  exit: number | null
  signal: NodeJS.Signals | null
  /** Milliseconds from spawn to the first stdout chunk, and to exit. */
  firstChunkMs?: number
  firstChunk?: Buffer
  exitMs: number
  /** Whether stdout or stderr was still open 3 s after the client exited: some process it left behind holds the harness's pipe, and a harness reading to end of output would wait for that process rather than the hook. */
  heldOpen: boolean
}

/** `powershell` runs the client the way Copilot CLI runs a hook command on Windows: as `& '<client>' <args>` in `powershell -Command` (FORMAT-DERIVED from the `powershell` key `install --copilot` writes to its hooks file). */
function runNative(
  args: readonly string[],
  input: Buffer | string,
  env: Env = {},
  opts: {
    cwd?: string
    onSpawn?: (child: ChildProcess) => void
    powershell?: boolean
    killAfterMs?: number
    holdStdin?: boolean
  } = {},
): Promise<Run> {
  return new Promise((resolve, reject) => {
    const started = performance.now()
    const quote = (s: string): string => `'${s.split("'").join("''")}'`
    const [file, argv] = opts.powershell === true ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `& ${[bin, ...args].map(quote).join(' ')}; exit $LASTEXITCODE`]] : [bin, args]
    const child = spawn(file, argv, { cwd: opts.cwd ?? sb.proj, env: { ...sb.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] })
    const out: Buffer[] = []
    let stderr = ''
    let firstChunkMs: number | undefined
    let exitMs = NaN
    let heldOpen = false
    let settled = false
    child.stdout.on('data', (d: Buffer) => {
      if (firstChunkMs === undefined) firstChunkMs = performance.now() - started
      out.push(d)
    })
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString('utf8')))
    child.on('error', reject)
    child.on('exit', () => {
      exitMs = performance.now() - started
      setTimeout(() => {
        if (settled) return
        heldOpen = true
        child.stdout.destroy()
        child.stderr.destroy()
      }, 3000).unref()
    })
    // A client that has not ended on its own by then is killed, so the caller sees a signal, not a hang.
    const bound = opts.killAfterMs === undefined ? undefined : setTimeout(() => child.kill(), opts.killAfterMs)
    child.on('close', (exit, signal) => {
      clearTimeout(bound)
      settled = true
      const stdout = Buffer.concat(out)
      const firstChunk = out[0]
      resolve({ stdout, stderr, exit, signal, firstChunkMs, firstChunk, exitMs, heldOpen })
    })
    // A client that stopped reading stdin early would fail this write with EPIPE; that is not what these cases test.
    child.stdin.on('error', () => undefined)
    // `holdStdin` sends what `input` holds, if anything, and leaves the pipe open.
    if (opts.holdStdin !== true) child.stdin.end(input)
    else if (input.length > 0) child.stdin.write(input)
    opts.onSpawn?.(child)
  })
}

/** The flags an installer writes for a claudecode `pre_tool_use` call, against the fake bundle unless `entry` says otherwise. */
function hookArgs(tail: readonly string[], opts: { event?: string; entry?: string; extra?: string[] } = {}): string[] {
  return ['--harness', 'claudecode', '--event', opts.event ?? 'pre_tool_use', '--entry', opts.entry ?? sb.fakeEntry, '--script-dir', sb.base, ...(opts.extra ?? []), '--', ...tail]
}

// ---------- fake servers ----------

/** One accepted connection, its frames queued for a script to take in order. */
class FakeConn {
  private readonly queue: Frame[] = []
  private readonly waiters: Array<(f: Frame | undefined) => void> = []
  private ended = false

  constructor(readonly socket: net.Socket) {
    readFrames(
      socket,
      (m) => this.push(m),
      () => this.end(),
    )
    socket.on('close', () => this.end())
    socket.on('error', () => this.end())
  }

  private push(m: Frame): void {
    const waiter = this.waiters.shift()
    if (waiter !== undefined) waiter(m)
    else this.queue.push(m)
  }

  private end(): void {
    this.ended = true
    for (const waiter of this.waiters.splice(0)) waiter(undefined)
  }

  next(): Promise<Frame | undefined> {
    const f = this.queue.shift()
    if (f !== undefined) return Promise.resolve(f)
    if (this.ended) return Promise.resolve(undefined)
    return new Promise((resolve) => this.waiters.push(resolve))
  }

  send(m: unknown): void {
    writeFrame(this.socket, m)
  }
}

interface Fake {
  slot: number
  hellos: number
  /** Each request frame received, with whether its MAC verified. */
  requests: Array<{ frame: Frame; verified: boolean; body: Record<string, unknown> }>
  server: net.Server
  sockets: Set<net.Socket>
}

interface Session {
  nc: string
  ns: string
  h: string
}

type Script = (c: FakeConn, f: Fake) => Promise<void>

/** The endpoint a client in the sandbox computes for `slot` of `bundle`. A long Unix socket path moves under the temp directory, which is the sandbox's, so it is computed with the sandbox's TMPDIR. CAPTURE: on CI's test-macos job for 0f673c42 the real-server cases computed it with this process's TMPDIR, polled `/var/folders/.../T/tg-run-WZTo44/token-goat-501/11df605e7cdbd677-0.sock`, and never saw the server the wrapped command started under the sandbox's; Linux's shorter data directory keeps the socket there, so TMPDIR never entered it. */
function sandboxEndpoint(slot: number, bundle: string): string {
  const saved = process.env['TMPDIR']
  process.env['TMPDIR'] = sb.tmp
  try {
    return endpointFor(slot, sb.dataDir, bundle)
  } finally {
    if (saved === undefined) delete process.env['TMPDIR']
    else process.env['TMPDIR'] = saved
  }
}

async function startFake(slot: number, script: Script): Promise<Fake> {
  const fake: Fake = { slot, hellos: 0, requests: [], server: net.createServer(), sockets: new Set() }
  fake.server.on('connection', (socket) => {
    fake.sockets.add(socket)
    socket.on('close', () => fake.sockets.delete(socket))
    socket.on('error', () => undefined)
    script(new FakeConn(socket), fake).catch(() => socket.destroy())
  })
  const endpoint = sandboxEndpoint(slot, sb.fakeBundle)
  if (!WIN) fs.rmSync(endpoint, { force: true })
  await new Promise<void>((resolve, reject) => {
    fake.server.once('error', reject)
    fake.server.listen(endpoint, resolve)
  })
  return fake
}

async function withFakes(scripts: ReadonlyArray<Script | undefined>, fn: (fakes: Fake[]) => Promise<void>): Promise<void> {
  const fakes: Fake[] = []
  try {
    for (let slot = 0; slot < scripts.length; slot++) {
      const script = scripts[slot]
      if (script !== undefined) fakes[slot] = await startFake(slot, script)
    }
    await fn(fakes)
  } finally {
    for (const fake of fakes) {
      if (fake === undefined) continue
      for (const s of fake.sockets) s.destroy()
      await new Promise<void>((resolve) => fake.server.close(() => resolve()))
    }
  }
}

const NOOP = 'NOOP\n'
const NOOPS: Array<[string, string]> = [['post_tool_use', 'POST-NOOP\n']]

async function hello(c: FakeConn, f: Fake): Promise<{ nc: string; h: string } | undefined> {
  const m = await c.next()
  if (m?.['t'] !== 'hello') return undefined
  f.hellos++
  return { nc: String(m['nc']), h: String(m['h']) }
}

/** Takes the hello and answers a v2 challenge signed with `signKey`. */
async function handshake(c: FakeConn, f: Fake, signKey: Buffer = sb.key): Promise<Session | undefined> {
  const h = await hello(c, f)
  if (h === undefined) return undefined
  const ns = nonce()
  c.send({ t: 'challenge', v: HARNESS_PROTOCOL_VERSION, ns, noop: NOOP, noops: NOOPS, mac: challengeMacV2(signKey, h.nc, ns, h.h, NOOP, NOOPS) })
  return { ...h, ns }
}

/** Takes the request frame; `true` when it came and its MAC verified. */
async function request(c: FakeConn, f: Fake, s: Session): Promise<boolean> {
  const m = await c.next()
  if (m?.['t'] !== 'req') return false
  const body = String(m['body'])
  const verified = macMatches(requestMacV2(sb.key, s.nc, s.ns, s.h, body), m['mac'])
  f.requests.push({ frame: m, verified, body: JSON.parse(body) as Record<string, unknown> })
  return verified
}

const outFrame = (s: Session, seq: number, data: string, signKey: Buffer = sb.key): Frame => ({ t: 'out', seq, data, mac: outFrameMac(signKey, s.nc, s.ns, seq, data) })
const doneFrame = (s: Session, stdout: string, exit: number, n: number, signKey: Buffer = sb.key): Frame => ({ t: 'done', stdout, exit, n, mac: doneFrameMac(signKey, s.nc, s.ns, stdout, exit, n) })

/** A fake that serves every request with `frames`, sent in order with `gapMs` between them. */
function serving(frames: (s: Session) => Frame[], gapMs = 0): Script {
  return async (c, f) => {
    const s = await handshake(c, f)
    if (s === undefined || !(await request(c, f, s))) return
    for (const [i, frame] of frames(s).entries()) {
      if (i > 0 && gapMs > 0) await sleep(gapMs)
      c.send(frame)
    }
  }
}

const SERVED = serving((s) => [doneFrame(s, 'SERVED\n', 0, 0)])

/** A fake that only counts hellos and answers nothing, for cases where the client must not have connected at all. */
const SILENT: Script = async (c, f) => {
  await hello(c, f)
}

// ---------- setup ----------

beforeAll(() => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-native-client-')))
  const { dataDir } = scratchDataEnv(base)
  // The data directory's socket path is too long here, so every endpoint moves to `token-goat-<uid>` under this temp directory, which has to be short for that path to fit the ~104-byte Unix socket limit. Under the run's own temp root it is not on macOS: CAPTURE, CI's test-macos job on 57c9fbb3 bound `/private/var/folders/36/.../T/tg-run-wJAHtZ/tg-native-client-d7NKZn/tmp/token-goat-501/c78dd622d3d3e0ab-0.sock`, 137 bytes, and 31 cases failed with EADDRINUSE. A real macOS temp directory leaves about 87.
  const tmp = WIN ? path.join(base, 'tmp') : fs.realpathSync.native(fs.mkdtempSync('/tmp/tgn-'))
  const proj = path.join(base, 'proj')
  const fakeBundle = path.join(base, 'fake-dist')
  for (const d of [dataDir, tmp, path.join(proj, 'src'), fakeBundle]) fs.mkdirSync(d, { recursive: true })
  // HAND-DERIVED project file the async-detach payload names.
  fs.writeFileSync(path.join(proj, 'src', 'app.ts'), 'export function app(): number {\n  return 1\n}\n')
  const key = crypto.randomBytes(32)
  fs.writeFileSync(serverKeyPath(dataDir), key, { mode: 0o600 })
  const fb = path.join(base, 'fallback.cjs')
  fs.writeFileSync(fb, FALLBACK_SCRIPT)
  sb = { base, proj, dataDir, tmp, env: sandboxEnv(base, dataDir, tmp), key, fakeEntry: path.join(fakeBundle, 'token-goat.mjs'), fakeBundle: fs.realpathSync.native(fakeBundle), fb, counter: path.join(base, 'fallback-runs') }
  bin = buildNative()
}, 900_000)

afterAll(async () => {
  // The real server was started by a wrapped Node command's autostart, so only the stop query reaches it.
  cli(['hook-server', 'stop'])
  const endpoint = sandboxEndpoint(0, fs.realpathSync.native(path.dirname(BUNDLE)))
  const deadline = Date.now() + 10_000
  while ((await slotStatus(endpoint, sb.key)) !== undefined && Date.now() < deadline) await sleep(100)
  // A stopped server closes its endpoint before its process is gone, and Windows refuses to remove a directory the process still holds. The retries are bounded, so a server that never exits still fails here.
  fs.rmSync(sb.base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  fs.rmSync(sb.tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
}, 30_000)

// ---------- the real server ----------

/** HAND-DERIVED: the Bash redirect tests/helpers/hook_server_sandbox.ts uses (bashDenyPayload), blocked by the claudecode pre_tool_use handler; each call has its own session, since a repeat in one session gets a shorter refusal. */
const redirectPayload = (sid: string): string => JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'find . -name "*.ts" | xargs grep -l TokenGoat' }, session_id: sid })

/** A command after `--` that must never run: reaching it means the client fell back. */
const TRIPWIRE = [process.execPath, '-e', 'process.stdout.write("TRIPWIRE");process.exit(99)']

describe('against a real hook server', () => {
  let shim = ''
  let entry = ''
  let endpoint = ''

  beforeAll(() => {
    // The installer's self-test runs the registered command, whose native client autostarts a server.
    const res = cli(['install', '--dev'], { TOKEN_GOAT_HOOK_SERVER: '0' })
    expect(res.status, res.stderr).toBe(0)
    // FORMAT-DERIVED from the settings.json the built installer writes here: an `args` array of shim, event, entry, or on a platform that writes one command string, the same three quoted.
    const settings = fs.readFileSync(path.join(sb.base, '.claude', 'settings.json'), 'utf8')
    const walk = (value: unknown): void => {
      if (Array.isArray(value)) {
        if (value.length === 3 && value[1] === 'pre_tool_use' && typeof value[0] === 'string' && value[0].endsWith('token-goat-shim.cjs')) [shim, , entry] = value as string[]
        else value.forEach(walk)
      } else if (typeof value === 'string') {
        const m = /["']([^"']*token-goat-shim\.cjs)["']\s+["']?pre_tool_use["']?\s+["']([^"']+)["']/.exec(value)
        if (m !== null) [shim, entry] = [m[1] as string, m[2] as string]
      } else if (value !== null && typeof value === 'object') Object.values(value).forEach(walk)
    }
    walk(JSON.parse(settings))
    expect(fs.existsSync(shim), `no pre_tool_use shim in ${settings}`).toBe(true)
    endpoint = sandboxEndpoint(0, fs.realpathSync.native(path.dirname(BUNDLE)))
  }, 120_000)

  it('with no server, the wrapped command runs and starts one, and the next call is served by it', async () => {
    expect(await slotStatus(endpoint, sb.key)).toBeUndefined()
    const wired = [process.execPath, shim, 'pre_tool_use', entry]
    const first = await runNative(hookArgs(wired, { entry }), redirectPayload('absent-1'))
    expect(first.exit, first.stderr).toBe(0)
    expect(first.stdout.toString('utf8')).toMatch(/^\{"decision":"block","reason":"\[tg\] /)
    // The server the wrapped command started must not hold this client's stdout: a Windows child inherits every inheritable handle, not only the three it is given.
    expect(first.heldOpen).toBe(false)
    const deadline = Date.now() + 30_000
    while ((await slotStatus(endpoint, sb.key)) === undefined) {
      if (Date.now() > deadline) throw new Error('the wrapped command did not start a server')
      await sleep(100)
    }
    await waitIdle(endpoint)
    const before = (await slotStatus(endpoint, sb.key))?.served ?? NaN
    const second = await runNative(hookArgs(TRIPWIRE, { entry }), redirectPayload('absent-2'))
    await waitIdle(endpoint)
    const after = (await slotStatus(endpoint, sb.key))?.served
    expect(second.exit, second.stderr).toBe(0)
    expect(second.stdout.toString('utf8')).toMatch(/^\{"decision":"block","reason":"\[tg\] /)
    expect(after).toBe(before + 1)
  }, 120_000)

  // FORMAT-DERIVED: the PreCompact payload shape is tests/fixtures/harness_hook_payloads.ts line 57; the answer is the plain manifest text src/hooks_compact.ts::preCompactHandler prints for Claude Code, which src/hook_selftest.ts::validAnswer accepts.
  it('Claude Code compaction: the manifest text the wrapped command prints reaches the host, not the no-op', async () => {
    const payload = JSON.stringify({ session_id: 'compaction-manifest', transcript_path: path.join(sb.proj, 'transcript.jsonl'), cwd: sb.proj, permission_mode: 'default', hook_event_name: 'PreCompact', trigger: 'manual', custom_instructions: null })
    // The wrapper counts each run of the route, so a judged-bad first answer that sends the call to a second run shows as two.
    const wrapper = path.join(sb.base, 'compaction-route.cjs')
    const ran = path.join(sb.base, 'compaction-route.ran')
    fs.rmSync(ran, { force: true })
    fs.writeFileSync(wrapper, `const fs = require('node:fs')\nconst cp = require('node:child_process')\nfs.appendFileSync(${JSON.stringify(ran)}, 'x')\nconst r = cp.spawnSync(process.execPath, process.argv.slice(2), { stdio: 'inherit' })\nprocess.exit(r.status ?? 1)\n`)
    const res = await runNative(hookArgs([process.execPath, wrapper, shim, 'pre_compact', entry], { event: 'pre_compact', entry }), payload, { TOKEN_GOAT_HOOK_SERVER: '0', CLAUDE_CODE_VERSION: '2.1.240' })
    expect(res.exit, res.stderr).toBe(0)
    expect(res.stdout.toString('utf8')).toContain('When summarizing this session, keep the file paths and symbol names below exactly as written')
    expect(fs.readFileSync(ran, 'utf8'), 'the compaction route must be answered by its first run, not judged bad and run again').toBe('x')
    expect(res.stderr).toBe('')
  }, 120_000)

  it('a harness the server does not know is refused and run by the wrapped command, not the server', async () => {
    await waitIdle(endpoint)
    const before = (await slotStatus(endpoint, sb.key))?.served
    const runs = fallbackRuns()
    const input = Buffer.from(redirectPayload('refused'))
    const res = await runNative(['--harness', 'nosuch', '--event', 'pre_tool_use', '--entry', entry, '--', ...fbTail()], input)
    await waitIdle(endpoint)
    expect(res.stdout.toString('utf8')).toBe(fallbackOutput(input))
    expect(fallbackRuns()).toBe(runs + 1)
    expect((await slotStatus(endpoint, sb.key))?.served).toBe(before)
  })

  it('an async-detached call prints its early line and its after-reply work still lands', async () => {
    await waitIdle(endpoint)
    const before = (await slotStatus(endpoint, sb.key))?.served ?? NaN
    const target = path.join(sb.proj, 'src', 'app.ts')
    // FORMAT-DERIVED from tests/fixtures/harness_hook_payloads.ts, 'Write of a .ts file (async detach)' (Claude Code hooks reference).
    const payload = JSON.stringify({ session_id: 'detach-real', transcript_path: path.join(sb.proj, 't.jsonl'), cwd: sb.proj, permission_mode: 'default', hook_event_name: 'PostToolUse', tool_name: 'Write', tool_input: { file_path: target, content: 'file content' }, tool_response: { filePath: target, type: 'create' }, tool_use_id: 'toolu_01ABC128', duration_ms: 12 })
    const queue = path.join(sb.dataDir, 'queue', 'dirty.txt')
    const queued = (): boolean => {
      try {
        return fs.readFileSync(queue, 'utf8').split(/\r?\n/).some((line) => line.toLowerCase().endsWith(path.join('src', 'app.ts').toLowerCase()) || line.toLowerCase().endsWith('src/app.ts'))
      } catch {
        return false
      }
    }
    expect(queued()).toBe(false)
    const res = await runNative(hookArgs(TRIPWIRE, { entry, event: 'post_tool_use' }), payload)
    expect(res.exit, res.stderr).toBe(0)
    expect(res.stdout.toString('utf8')).toMatch(/^\{"async":true\}\n/)
    const deadline = Date.now() + 15_000
    while (!queued() && Date.now() < deadline) await sleep(50)
    expect(queued(), `nothing queued in ${queue}`).toBe(true)
    await waitIdle(endpoint)
    expect((await slotStatus(endpoint, sb.key))?.served).toBe(before + 1)
  }, 60_000)

  it.runIf(WIN)('run through PowerShell, the server the wrapped command starts does not hold the harness pipe PowerShell handed on', async () => {
    cli(['hook-server', 'stop'])
    const stopBy = Date.now() + 10_000
    while ((await slotStatus(endpoint, sb.key)) !== undefined) {
      if (Date.now() > stopBy) throw new Error('the server did not stop')
      await sleep(100)
    }
    // The first case's autostart left this marker, which holds off another start for 30 s.
    fs.rmSync(markerPath('spawn-0', sb.dataDir), { force: true })
    const wired = [process.execPath, shim, 'pre_tool_use', entry]
    const res = await runNative(hookArgs(wired, { entry }), redirectPayload('absent-ps'), {}, { powershell: true })
    expect(res.exit, res.stderr).toBe(0)
    expect(res.stdout.toString('utf8')).toMatch(/^\{"decision":"block","reason":"\[tg\] /)
    const startBy = Date.now() + 30_000
    while ((await slotStatus(endpoint, sb.key)) === undefined) {
      if (Date.now() > startBy) throw new Error('the wrapped command did not start a server')
      await sleep(100)
    }
    // PowerShell gives its child its own stdout as an extra inheritable handle besides the three standard ones, so the client must stop every handle it holds, not only those three, from reaching the Node command and the server it starts.
    expect(res.heldOpen).toBe(false)
  }, 120_000)
})

// ---------- fake servers: served ----------

describe('served by a fake server', () => {
  it('prints the out frames then the done stdout, exits with the done code, and sends a request the server can verify', async () => {
    await withFakes([serving((s) => [outFrame(s, 0, 'EARLY\n'), doneFrame(s, 'LATE\n', 2, 1)])], async ([f]) => {
      const runs = fallbackRuns()
      const input = '{"tool_name":"Bash","ok":"\u00e9\u65e5"}'
      const spawnedAt = performance.now()
      const res = await runNative(hookArgs(fbTail()), input, { TG_PROBE: 'probe \u00e9\u65e5' })
      const sinceSpawn = performance.now() - spawnedAt
      expect(res.stdout.toString('utf8')).toBe('EARLY\nLATE\n')
      expect(res.exit).toBe(2)
      expect(fallbackRuns()).toBe(runs)
      expect(f?.requests.map((r) => r.verified)).toEqual([true])
      const body = f?.requests[0]?.body ?? {}
      expect(body).toMatchObject({ kind: 'hook', harness: 'claudecode', event: 'pre_tool_use', input, cwd: sb.proj, scriptDir: sb.base })
      expect((body['env'] as Env)['TG_PROBE']).toBe('probe \u00e9\u65e5')
      expect(typeof body['elapsedMs']).toBe('number')
      expect(body['elapsedMs'] as number).toBeGreaterThanOrEqual(0)
      // No threshold: the client's elapsed time cannot exceed the time since this test spawned it.
      expect(body['elapsedMs'] as number).toBeLessThanOrEqual(sinceSpawn)
    })
  })

  it('streams the early frame before the server has finished (async detach)', async () => {
    // The server holds its done frame until the test sees the early frame on stdout: order decides, no clock.
    const order: string[] = []
    let release: () => void = () => undefined
    const released = new Promise<void>((resolve) => (release = resolve))
    const gated: Script = async (c, f) => {
      const s = await handshake(c, f)
      if (s === undefined || !(await request(c, f, s))) return
      c.send(outFrame(s, 0, 'EARLY\n'))
      await released
      order.push('done frame sent')
      c.send(doneFrame(s, '', 0, 1))
    }
    await withFakes([gated], async () => {
      const onSpawn = (child: ChildProcess): void => {
        child.stdout?.once('data', () => {
          order.push('early frame on stdout')
          release()
        })
      }
      try {
        const res = await runNative(hookArgs(fbTail()), '{}', {}, { killAfterMs: 15_000, onSpawn })
        expect(res.signal, 'the client held the early frame until the server finished').toBeNull()
        expect(res.stdout.toString('utf8')).toBe('EARLY\n')
        expect(res.firstChunk?.toString('utf8')).toBe('EARLY\n')
        expect(order).toEqual(['early frame on stdout', 'done frame sent'])
      } finally {
        release()
      }
    })
  })

  it('tries the next slot when one is busy, before or after the request', async () => {
    const busyAtHello: Script = async (c, f) => {
      if ((await hello(c, f)) !== undefined) c.send({ t: 'busy' })
    }
    const busyAfterRequest: Script = async (c, f) => {
      const s = await handshake(c, f)
      if (s !== undefined && (await request(c, f, s))) c.send({ t: 'busy' })
    }
    await withFakes([busyAtHello, busyAfterRequest, SERVED], async ([a, b, c]) => {
      const runs = fallbackRuns()
      const res = await runNative(hookArgs(fbTail()), '{}')
      expect(res.stdout.toString('utf8')).toBe('SERVED\n')
      expect([a?.hellos, b?.hellos, c?.hellos]).toEqual([1, 1, 1])
      expect(fallbackRuns()).toBe(runs)
    })
  })

  it('a server that does not answer the hello in time counts as busy', async () => {
    await withFakes([SILENT, SERVED], async ([a, b]) => {
      const res = await runNative(hookArgs(fbTail()), '{}')
      expect(res.stdout.toString('utf8')).toBe('SERVED\n')
      expect([a?.hellos, b?.hellos]).toEqual([1, 1])
    })
  })
})

// ---------- fake servers: fallback before dispatch ----------

describe('falls back when nothing was dispatched', () => {
  const expectFallback = async (fakes: ReadonlyArray<Script | undefined>, opts: { input?: Buffer; env?: Env; args?: string[]; hellos?: number[] } = {}): Promise<void> => {
    await withFakes(fakes, async (started) => {
      const runs = fallbackRuns()
      const input = opts.input ?? Buffer.from('{"tool_name":"Bash"}')
      const res = await runNative(opts.args ?? hookArgs(fbTail(2)), input, opts.env)
      expect(res.stdout.toString('utf8')).toBe(fallbackOutput(input))
      expect(res.exit, res.stderr).toBe(2)
      expect(fallbackRuns()).toBe(runs + 1)
      if (opts.hellos !== undefined) expect(started.map((f) => f?.hellos ?? 0)).toEqual(opts.hellos)
      for (const f of started) expect(f?.requests ?? []).toEqual([])
    })
  }

  it('no server listening', async () => {
    await expectFallback([])
  })

  it('every slot busy', async () => {
    const busy: Script = async (c, f) => {
      if ((await hello(c, f)) !== undefined) c.send({ t: 'busy' })
    }
    // Each slot is asked in the short pass and again in the full pass; no request reaches any of them.
    await expectFallback([busy, busy, busy], { hellos: [2, 2, 2] })
  })

  it('a stale server, without trying the other slots', async () => {
    const stale: Script = async (c, f) => {
      if ((await hello(c, f)) !== undefined) c.send({ t: 'stale' })
    }
    await expectFallback([stale, SERVED], { hellos: [1, 0] })
  })

  it('a refused hello, without trying the other slots', async () => {
    const refused: Script = async (c, f) => {
      if ((await hello(c, f)) !== undefined) c.send({ t: 'refused', reason: 'unknown harness' })
    }
    await expectFallback([refused, SERVED], { hellos: [1, 0] })
  })

  it('a stale answer to the request itself', async () => {
    const staleAfterRequest: Script = async (c, f) => {
      const s = await handshake(c, f)
      if (s !== undefined && (await request(c, f, s))) c.send({ t: 'stale' })
    }
    await withFakes([staleAfterRequest], async ([f]) => {
      const runs = fallbackRuns()
      const input = Buffer.from('{}')
      const res = await runNative(hookArgs(fbTail()), input)
      expect(res.stdout.toString('utf8')).toBe(fallbackOutput(input))
      expect(fallbackRuns()).toBe(runs + 1)
      expect(f?.requests.length).toBe(1)
    })
  })

  it('a challenge signed with another key: nothing about the request is sent', async () => {
    const forged: Script = async (c, f) => {
      const s = await handshake(c, f, crypto.randomBytes(32))
      if (s !== undefined) await request(c, f, s)
    }
    await expectFallback([forged, SERVED], { hellos: [1, 0] })
  })

  it('garbage instead of a challenge', async () => {
    const garbage: Script = async (c, f) => {
      if ((await hello(c, f)) !== undefined) c.socket.write(Buffer.concat([Buffer.from([0, 0, 0, 5]), Buffer.from('nope!')]))
    }
    await expectFallback([garbage], { hellos: [1] })
  })

  it('a connection dropped before the request', async () => {
    const drop: Script = async (c, f) => {
      if ((await hello(c, f)) !== undefined) c.socket.destroy()
    }
    await expectFallback([drop], { hellos: [1] })
  })

  it('a disabled marker younger than ten minutes, and not an older one', async () => {
    const marker = markerPath('disabled', sb.dataDir)
    fs.writeFileSync(marker, 'absent')
    try {
      await expectFallback([SILENT], { hellos: [0] })
      const old = new Date(Date.now() - 11 * 60_000)
      fs.utimesSync(marker, old, old)
      await withFakes([SERVED], async () => {
        const res = await runNative(hookArgs(fbTail()), '{}')
        expect(res.stdout.toString('utf8')).toBe('SERVED\n')
      })
    } finally {
      fs.rmSync(marker, { force: true })
    }
  })

  it('no key', async () => {
    const keyPath = serverKeyPath(sb.dataDir)
    fs.renameSync(keyPath, `${keyPath}.away`)
    try {
      await expectFallback([SILENT], { hellos: [0] })
    } finally {
      fs.renameSync(`${keyPath}.away`, keyPath)
    }
  })

  // POSIX mode bits only: Windows keeps the key private by the data directory ACL, not by mode bits.
  it.skipIf(WIN)('a key other users can read (POSIX mode bits; Windows keeps the key private by the data directory ACL, which the Node client does not check either)', async () => {
    const keyPath = serverKeyPath(sb.dataDir)
    fs.chmodSync(keyPath, 0o644)
    try {
      await expectFallback([SILENT], { hellos: [0] })
    } finally {
      fs.chmodSync(keyPath, 0o600)
    }
  })

  it('TOKEN_GOAT_HOOK_SERVER turned off, in any spelling envBool reads as false', async () => {
    for (const value of ['0', ' Off ', 'FALSE', 'no']) await expectFallback([SILENT], { env: { TOKEN_GOAT_HOOK_SERVER: value }, hellos: [0] })
  })

  it('stdin over the frame limit reaches the wrapped command whole', async () => {
    const input = Buffer.alloc(MAX_FRAME_BYTES + 1, 0x61)
    await expectFallback([SILENT], { input, hellos: [0] })
  }, 120_000)

  it('stdin under the limit whose request frame would be over it', async () => {
    // Every quote doubles in JSON, so 40 MB of them is an 80 MB request: the server would hang up on it before reading it.
    const input = Buffer.alloc(40 * 1024 * 1024, 0x22)
    await expectFallback([serving((s) => [doneFrame(s, 'SERVED\n', 0, 0)])], { input, hellos: [1] })
  }, 120_000)

  it('stdin that is not UTF-8 reaches the wrapped command byte for byte', async () => {
    const input = Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0xfe, 0x80, 0x22, 0x7d])
    await expectFallback([SILENT], { input, hellos: [0] })
  })

  it('incomplete or malformed flags run the wrapped command with stdin untouched', async () => {
    const tail = fbTail(2)
    for (const args of [
      ['--harness', 'claudecode', '--event', 'pre_tool_use', '--', ...tail],
      ['--harness', 'claudecode', '--event', 'pre_tool_use', '--entry', sb.fakeEntry, '--response-timeout-ms', 'soon', '--', ...tail],
      ['--harness', 'claudecode', '--event', 'pre_tool_use', '--entry', sb.fakeEntry, '--bogus', 'x', '--', ...tail],
      ['--harness', 'claudecode', '--event', 'pre_tool_use', '--entry', '--', ...tail],
    ]) {
      await expectFallback([SERVED], { args, hellos: [0] })
    }
  })
})

// ---------- fake servers: lost after dispatch ----------

describe('prints the no-op, and never runs the call again, once the request was handed over', () => {
  type NoopOpts = { event?: string; noop?: string; extra?: string[]; prefix?: string; killAfterMs?: number }
  const expectNoop = async (script: Script, opts: NoopOpts = {}): Promise<Run> => {
    let run: Run | undefined
    await withFakes([script, SERVED], async ([f, next]) => {
      const runs = fallbackRuns()
      const args = hookArgs(fbTail(2), { event: opts.event, extra: opts.extra })
      run = await runNative(args, '{}', {}, { killAfterMs: opts.killAfterMs })
      expect(run.stdout.toString('utf8'), `exit ${String(run.exit)}, signal ${String(run.signal)}, ${run.exitMs} ms to exit, stderr: ${JSON.stringify(run.stderr)}`).toBe((opts.prefix ?? '') + (opts.noop ?? NOOP))
      expect(run.exit, run.stderr).toBe(0)
      expect(fallbackRuns()).toBe(runs)
      expect(f?.requests.length).toBe(1)
      expect(next?.hellos).toBe(0)
    })
    return run as Run
  }

  // The connection ends after the scripted frames unless `hold` says otherwise, so a client that wrongly accepted a bad frame fails on what it printed rather than waiting out its response timeout.
  const afterRequest =
    (then: (c: FakeConn, s: Session) => Promise<void> | void, hold = false): Script =>
    async (c, f) => {
      const s = await handshake(c, f)
      if (s === undefined || !(await request(c, f, s))) return
      await then(c, s)
      if (!hold) c.socket.end()
    }

  it('connection dropped', async () => {
    await expectNoop(afterRequest((c) => void c.socket.destroy()))
  })

  it("the event's own no-op when the challenge names one", async () => {
    await expectNoop(
      afterRequest((c) => void c.socket.destroy()),
      { event: 'post_tool_use', noop: 'POST-NOOP\n' },
    )
  })

  it('garbage instead of a response', async () => {
    await expectNoop(afterRequest((c) => void c.socket.write(Buffer.concat([Buffer.from([0, 0, 0, 5]), Buffer.from('nope!')]))))
  })

  it('no response within the response timeout', async () => {
    // The server holds the connection open and silent; the client ending alone with the no-op is the verdict. Waiting the full timeout first: Rust row an_installed_command_line_waits_the_shipping_response_timeout.
    const extra = ['--response-timeout-ms', '500']
    await expectNoop(afterRequest(() => undefined, true), { extra, killAfterMs: 15_000 })
  })

  // The response wait is inside the one deadline: the default 120 s response timeout cannot outlast it.
  it('a daemon that never answers is cut off by the hook limit, not the response timeout', async () => {
    const run = await expectNoop(
      afterRequest(() => undefined, true),
      { extra: ['--hook-limit-ms', '8000'], killAfterMs: 30_000 },
    )
    expect(run.signal, 'the client had to be killed: it waited past its limit').toBeNull()
    expect(run.exit).toBe(0)
  })

  it('an out frame with a bad MAC, after a good one already printed', async () => {
    await expectNoop(
      afterRequest((c, s) => {
        c.send(outFrame(s, 0, 'EARLY\n'))
        c.send(outFrame(s, 1, 'FORGED\n', crypto.randomBytes(32)))
      }),
      { prefix: 'EARLY\n' },
    )
  })

  it('an out frame out of sequence', async () => {
    await expectNoop(afterRequest((c, s) => void c.send(outFrame(s, 1, 'SKIPPED\n'))))
  })

  it('a done frame with a bad MAC', async () => {
    await expectNoop(
      afterRequest((c, s) => {
        c.send(outFrame(s, 0, 'EARLY\n'))
        c.send(doneFrame(s, '{"decision":"block"}', 0, 1, crypto.randomBytes(32)))
      }),
      { prefix: 'EARLY\n' },
    )
  })

  it('a done frame that miscounts the out frames', async () => {
    await expectNoop(afterRequest((c, s) => void c.send(doneFrame(s, 'LATE\n', 0, 1))))
  })

  it('a busy answer after an out frame was already sent', async () => {
    await expectNoop(
      afterRequest((c, s) => {
        c.send(outFrame(s, 0, 'EARLY\n'))
        c.send({ t: 'busy' })
      }),
      { prefix: 'EARLY\n' },
    )
  })
})

// A daemon that is slow but inside the limit is waited for: its answer is the one printed.
describe('a slow daemon inside a generous limit', () => {
  const SLOW_MS = 2000
  // Answers SLOW_MS after the request came, and records that it did.
  const slowServing =
    (answer: string, state: { sent: boolean }): Script =>
    async (c, f) => {
      const s = await handshake(c, f)
      if (s === undefined || !(await request(c, f, s))) return
      await sleep(SLOW_MS)
      state.sent = true
      c.send(doneFrame(s, answer, 0, 0))
    }

  it('prints the served answer and adds no fallback answer', async () => {
    // The claudecode table limit is 20 s, ten times the delay: only a stall of 18 s could flip this row.
    const runs = fallbackRuns()
    // Control: a response timeout under the delay cuts the same daemon off, so the delay is real.
    const early = { sent: false }
    await withFakes([slowServing('LATE\n', early)], async ([f]) => {
      const args = hookArgs(fbTail(2), { extra: ['--response-timeout-ms', '300'] })
      const run = await runNative(args, '{}', {}, { killAfterMs: 60_000 })
      expect(run.signal, 'the client was still running at the kill bound').toBeNull()
      expect(run.stdout.toString('utf8'), 'the cut-off call prints the no-op only').toBe(NOOP)
      expect(f?.requests.length).toBe(1)
    })
    const state = { sent: false }
    await withFakes([slowServing('SLOW-SERVED\n', state)], async ([f]) => {
      const run = await runNative(hookArgs(fbTail(2)), '{}', {}, { killAfterMs: 60_000 })
      expect(run.signal, 'the client was still running at the kill bound').toBeNull()
      expect(run.exit, run.stderr).toBe(0)
      expect(state.sent, 'the daemon never sent its answer').toBe(true)
      expect(run.stdout.toString('utf8'), 'exactly the served answer').toBe('SLOW-SERVED\n')
      expect(f?.requests.length).toBe(1)
    })
    expect(fallbackRuns(), 'the fallback command ran').toBe(runs)
  })
})

// ---------- one deadline across the routes ----------

describe('one deadline serves every route', () => {
  const LIMIT_ARGS = ['--hook-limit-ms', '1500']
  // The second route gets a third of this (4 s), so a busy machine starting Node does not decide the verdict.
  const SPLIT_ARGS = ['--hook-limit-ms', '12000']
  const NO_SERVER: Env = { TOKEN_GOAT_HOOK_SERVER: '0' }
  const route2Env = (counter: string, mode: string): Env => ({
    ...NO_SERVER,
    TG_ROUTE2_COUNTER: counter,
    TG_ROUTE2_MODE: mode,
  })
  const hangPid = (label: string): string => path.join(sb.base, `hang-${label}-${String(Date.now())}.pid`)

  /** Writes the pointer the second route is rebuilt from: a script that counts runs, then hangs or answers. */
  function writePointer(opts: { withShim?: boolean } = {}): void {
    const dir = path.join(sb.base, `ptr-${String(Date.now())}`)
    fs.mkdirSync(dir, { recursive: true })
    const entry = path.join(dir, 'token-goat.mjs')
    const lines = [
      "import fs from 'node:fs'",
      "fs.appendFileSync(process.env.TG_ROUTE2_COUNTER, 'x')",
      "if (process.env.TG_ROUTE2_MARKER) process.stdout.write('{\"async\":true}\\n')",
      "if (process.env.TG_ROUTE2_MODE === 'hang') { setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 60000) }",
      'else process.stdout.write(\'{"second":true}\')',
      '',
    ]
    fs.writeFileSync(entry, lines.join('\n'))
    // With no direct entry a harness runs `node <shim> <event> <entry>`; this shim acts as the entry.
    const shim = path.join(dir, 'token-goat-shim.cjs')
    const shimLines = [
      "require('node:fs').appendFileSync(process.env.TG_ROUTE2_COUNTER, 'x')",
      "if (process.env.TG_ROUTE2_MODE === 'hang') { setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 60000) }",
      'else process.stdout.write(\'{"second":true}\')',
      '',
    ]
    fs.writeFileSync(shim, shimLines.join('\n'))
    const slashed = (p: string): string => p.split(path.sep).join('/')
    const nativeBin = `${slashed(dir)}/tg-hook${WIN ? '.exe' : ''}`
    const base = {
      schema: 1,
      version: '1',
      writtenAt: 't',
      shim: opts.withShim === true ? slashed(shim) : null,
      nativeBin,
    }
    const pointer = { ...base, entry: slashed(entry), bundleDir: slashed(dir), node: slashed(process.execPath) }
    fs.writeFileSync(path.join(sb.dataDir, 'hook-entry.json'), JSON.stringify(pointer))
  }

  afterEach(() => {
    fs.rmSync(path.join(sb.dataDir, 'hook-entry.json'), { force: true })
  })

  it('a first route that hangs leaves the second route time to answer inside the one limit', async () => {
    writePointer()
    const counter = path.join(sb.base, 'route2-answer')
    const args = hookArgs(fbTail(0, 'hang', hangPid('first')), { extra: SPLIT_ARGS })
    const res = await runNative(args, '{}', route2Env(counter, 'answer'), { killAfterMs: 30_000 })
    expect(res.exit, res.stderr).toBe(0)
    expect(res.stdout.toString('utf8')).toBe('{"second":true}')
    expect(fs.readFileSync(counter).length).toBe(1)
  })

  it('a vscode call that no route can serve is answered as copilot_cli is, for every event', async () => {
    // FORMAT-DERIVED from native/tg-hook/safe_answers.json, the table the client embeds.
    const tableFile = fileURLToPath(new URL('../native/tg-hook/safe_answers.json', import.meta.url))
    type Table = Record<string, { events: Record<string, string> }>
    const table = JSON.parse(fs.readFileSync(tableFile, 'utf8')) as Table
    const events = [...Object.keys(table['copilot_cli']?.events ?? {}), 'preToolUse']
    expect(events.length, 'the copilot_cli table names no event').toBeGreaterThan(1)
    const answerFor = async (harness: string, event: string): Promise<string> => {
      const flags = ['--harness', harness, '--event', event, '--entry', sb.fakeEntry, '--script-dir', sb.base]
      const args = [...flags, '--', ...fbTail(1)]
      const res = await runNative(args, '{}', NO_SERVER, BOUND)
      expect(res.exit, res.stderr).toBe(0)
      return res.stdout.toString('utf8')
    }
    for (const event of events) {
      expect(await answerFor('vscode', event), `vscode ${event}`).toBe(await answerFor('copilot_cli', event))
    }
    expect(await answerFor('vscode', 'agentStop'), 'vscode agentStop').toBe('{"decision":"allow"}')
  })

  describe('the hook-broken notice', () => {
    const notice = (): string => path.join(sb.dataDir, 'hook-broken.json')
    afterEach(() => fs.rmSync(notice(), { force: true }))
    const failing = (env: Env): Promise<Run> =>
      runNative(hookArgs(fbTail(1)), '{}', { ...NO_SERVER, ...env }, BOUND)

    it('a failing route writes it', async () => {
      fs.rmSync(notice(), { force: true })
      endedOnItsOwn(await failing({}))
      expect(fs.existsSync(notice()), `no notice at ${notice()}`).toBe(true)
    })

    it('a probe run neither writes it nor disturbs one that was there', async () => {
      const probe = { TOKEN_GOAT_HOOK_PROBE: '1' }
      fs.rmSync(notice(), { force: true })
      endedOnItsOwn(await failing(probe))
      expect(fs.existsSync(notice()), 'a probe run wrote a notice').toBe(false)
      const before = '{"schema":1,"first":"t","last":"t","count":1,"events":[]}'
      fs.writeFileSync(notice(), before)
      endedOnItsOwn(await failing(probe))
      expect(fs.readFileSync(notice(), 'utf8'), 'a probe run changed the notice').toBe(before)
    })
  })

  // FORMAT-DERIVED from capture.rs ASYNC_MARKER, the line the Claude shim prints to detach the host.
  it('the async marker of a failed first route and of the pointer route reaches the host once', async () => {
    writePointer()
    const counter = path.join(sb.base, 'route2-marker')
    const marker = "process.stdout.write('{\"async\":true}\\n'); process.exitCode = 1"
    const args = hookArgs([process.execPath, '-e', marker], { extra: SPLIT_ARGS })
    const env = { ...route2Env(counter, 'answer'), TG_ROUTE2_MARKER: '1' }
    const res = await runNative(args, '{}', env, { killAfterMs: 30_000 })
    expect(res.exit, res.stderr).toBe(0)
    expect(fs.readFileSync(counter).length, 'the pointer route did not run').toBe(1)
    const held = res.stdout.toString('utf8')
    expect(held, 'stdout must hold exactly one marker and one answer').toBe('{"async":true}\n{"second":true}')
  })

  // HAND-DERIVED: Node's own failure exits are 1, 9 and 13, never 2; a deliberate block is token-goat's exit 2.
  it('a route that fails keeps its stderr from the host, and a deliberate exit 2 passes its own', async () => {
    const noisy = (code: number): string[] =>
      hookArgs([
        process.execPath,
        '-e',
        `process.stderr.write('LOADER-NOISE'); process.exitCode = ${String(code)}`,
      ])
    const failed = await runNative(noisy(1), '{}', NO_SERVER, BOUND)
    expect(failed.stderr, 'a failed route wrote to the host stderr').toBe('')
    expect(failed.exit).toBe(0)
    const blockScript = "process.stderr.write('BLOCK-MESSAGE'); process.exitCode = 2"
    const blocked = await runNative(hookArgs([process.execPath, '-e', blockScript]), '{}', NO_SERVER, BOUND)
    expect(blocked.exit, 'a deliberate block must exit 2').toBe(2)
    expect(blocked.stderr).toBe('BLOCK-MESSAGE')
    const diagnostic = "process.stderr.write('NOTE-LINE'); process.stdout.write('{}')"
    const served = await runNative(hookArgs([process.execPath, '-e', diagnostic]), '{}', NO_SERVER, BOUND)
    expect(served.stderr, 'a served route keeps its own diagnostic').toBe('NOTE-LINE')
    expect(served.exit).toBe(0)
  })

  it('both routes hanging end in the safe answer and exit 0 at the limit, each route run once', async () => {
    writePointer()
    const counter = path.join(sb.base, 'route2-hang')
    const args = hookArgs(fbTail(0, 'hang', hangPid('both')), { extra: SPLIT_ARGS })
    const res = await runNative(args, '{}', route2Env(counter, 'hang'), { killAfterMs: 30_000 })
    expect(res.exit, res.stderr).toBe(0)
    expect(res.stdout.toString('utf8')).toBe('{}')
    expect(fs.readFileSync(counter).length).toBe(1)
    expect(res.heldOpen).toBe(false)
  })

  // The client must end on its own inside this bound: past every limit used here, far under a hang.
  const BOUND: { killAfterMs: number } = { killAfterMs: 15_000 }
  const endedOnItsOwn = (res: Run, safe = '{}'): void => {
    expect(res.signal, 'the client was still running at the kill bound').toBeNull()
    expect(res.exit, res.stderr).toBe(0)
    expect(res.stdout.toString('utf8')).toBe(safe)
  }

  it('a limit already spent answers the safe no-op and exits 0', async () => {
    const args = hookArgs(fbTail(0, 'hang', hangPid('spent')), { extra: ['--hook-limit-ms', '1'] })
    endedOnItsOwn(await runNative(args, '{}', NO_SERVER, BOUND))
  })

  it('a limit above the harness limit does not raise it', async () => {
    // grok's table limit is 3 s: a flag of 10 min must end the call by that, not by the flag.
    const flags = ['--harness', 'grok', '--event', 'pre_tool_use', '--entry', sb.fakeEntry]
    const args = [...flags, '--hook-limit-ms', '600000']
    const res = await runNative([...args, '--', ...fbTail(0, 'hang', hangPid('raise'))], '{}', NO_SERVER, BOUND)
    endedOnItsOwn(res, '{"decision":"allow"}')
  })

  it('a call with no --harness still ends by the smallest table limit with the safe no-op', async () => {
    const args = ['--event', 'pre_tool_use', '--', ...fbTail(0, 'hang', hangPid('bare'))]
    endedOnItsOwn(await runNative(args, '{}', NO_SERVER, BOUND))
  })

  it('an unknown harness takes the smallest limit, not the largest', async () => {
    const flags = ['--harness', 'no-such-host', '--event', 'pre_tool_use', '--entry', sb.fakeEntry]
    const argv = [...flags, '--', ...fbTail(0, 'hang', hangPid('unknown'))]
    endedOnItsOwn(await runNative(argv, '{}', NO_SERVER, BOUND))
  })

  it('a host that never closes stdin ends the call at the limit with the safe no-op', async () => {
    const args = hookArgs(fbTail(0, 'hang', hangPid('stdin')), { extra: LIMIT_ARGS })
    endedOnItsOwn(await runNative(args, '', NO_SERVER, { ...BOUND, holdStdin: true }))
  })

  it('a host that sends more than a frame and keeps stdin open still ends the call at the limit', async () => {
    // The rest of the payload never arrives: reading it must be bounded by the call's deadline, not by EOF.
    const args = hookArgs(fbTail(0, 'hang', hangPid('rest')), { extra: LIMIT_ARGS })
    const input = Buffer.alloc(MAX_FRAME_BYTES + 100, 0x61)
    endedOnItsOwn(await runNative(args, input, NO_SERVER, { ...BOUND, holdStdin: true }))
  })

  it("at the smallest limit a hung first route yields the second route's answer or the safe one", async () => {
    writePointer({ withShim: true })
    const counter = path.join(sb.base, 'route2-small')
    const flags = ['--harness', 'grok', '--event', 'pre_tool_use', '--entry', sb.fakeEntry, '--script-dir', sb.base]
    const argv = [...flags, '--', ...fbTail(0, 'hang', hangPid('small'))]
    const res = await runNative(argv, '{}', route2Env(counter, 'answer'), BOUND)
    expect(res.signal, 'the client was still running at the kill bound').toBeNull()
    expect(res.exit, res.stderr).toBe(0)
    expect(['{"second":true}', '{"decision":"allow"}']).toContain(res.stdout.toString('utf8'))
    expect(res.heldOpen).toBe(false)
  })

  it('a first route that hangs is killed by the time the client has ended', async () => {
    const pidFile = hangPid('reaped')
    const args = hookArgs(fbTail(0, 'hang', pidFile), { extra: ['--hook-limit-ms', '8000'] })
    endedOnItsOwn(await runNative(args, '{}', NO_SERVER, BOUND))
    const text = fs.existsSync(pidFile) ? fs.readFileSync(pidFile, 'utf8') : ''
    // No pid written means the route never started: that is unknown, not dead, so it fails here.
    expect(text, 'the hanging route never wrote its pid').not.toBe('')
    // The 100 ms reap bound is proved in capture.rs; here the wait is on the process ending, not the clock.
    const gone = await waitGone(Number(text), (p) => isAlive(p, pidFile))
    expect(gone, `pid ${text} of the hanging route outlived the client`).toBe(true)
  })

  it('at the 3000 ms limit the client ends on its own with exactly one complete answer', async () => {
    // HAND-DERIVED: 3000 - 150 = 2850 left; route one takes 1900, route two starts near 2000, ends by 2850.
    writePointer({ withShim: true })
    const counter = path.join(sb.base, 'route2-margin')
    const flags = ['--harness', 'grok', '--event', 'pre_tool_use', '--entry', sb.fakeEntry]
    const argv = [...flags, '--script-dir', sb.base, '--', ...fbTail(0, 'hang', hangPid('margin'))]
    const res = await runNative(argv, '{}', route2Env(counter, 'answer'), BOUND)
    expect(res.signal, 'the client was still running at the kill bound').toBeNull()
    expect(res.exit, res.stderr).toBe(0)
    expect(['{"second":true}', '{"decision":"allow"}']).toContain(res.stdout.toString('utf8'))
    expect(res.firstChunk, 'no answer reached stdout').toBeDefined()
    // The verdict is read on `close`; the in-limit exit is proved by the Rust rows in fallback.rs.
  })

  // A route that shrugs off SIGTERM and leaves a grandchild holding the stdout pipe the client reads.
  const STUBBORN_SCRIPT = [
    "const fs = require('node:fs')",
    "const cp = require('node:child_process')",
    'const [pidFile, gpidFile, mode] = process.argv.slice(2)',
    "if (mode === 'answer') {",
    '  process.stdout.write(\'{"routed":true}\')',
    '  process.exit(0)',
    '}',
    "process.on('SIGTERM', () => {})",
    "const idle = 'setInterval(() => {}, 1000)'",
    "const g = cp.spawn(process.execPath, ['-e', idle, gpidFile], { stdio: ['ignore', 'inherit', 'ignore'] })",
    'fs.writeFileSync(gpidFile, String(g.pid))',
    'fs.writeFileSync(pidFile, String(process.pid))',
    'setInterval(() => {}, 1000)',
    '',
  ]
  const readPid = (file: string): number => (fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : 0)
  // Ends each recorded process tree on any outcome, only while its command line still names its own file.
  const reapLater = (files: string[]): void => {
    onTestFinished(() => {
      for (const file of files) {
        const pid = readPid(file)
        if (pid > 0) killIfCommandLine(pid, (cmd) => cmd.includes(file), { tree: true })
      }
    })
  }

  it('a route that ignores the kill while a grandchild holds its stdout still ends by the limit', async () => {
    const script = path.join(sb.base, 'stubborn.cjs')
    fs.writeFileSync(script, STUBBORN_SCRIPT.join('\n'))
    const files = [hangPid('stubborn'), hangPid('stubborn-grand')]
    reapLater(files)
    const args = (mode: string): string[] =>
      hookArgs([process.execPath, script, ...files, mode], { extra: ['--hook-limit-ms', '8000'] })
    // Control: the same script answering at once is served, so the safe '{}' below is the limit's doing.
    const control = await runNative(args('answer'), '{}', NO_SERVER, BOUND)
    expect(control.stdout.toString('utf8')).toBe('{"routed":true}')
    expect(control.exit, control.stderr).toBe(0)
    endedOnItsOwn(await runNative(args('stubborn'), '{}', NO_SERVER, BOUND))
    expect(readPid(files[0] as string), 'the stubborn route never started').toBeGreaterThan(0)
    expect(readPid(files[1] as string), 'the grandchild holding the pipe never started').toBeGreaterThan(0)
    const stubborn = readPid(files[0] as string)
    const gone = await waitGone(stubborn, (p) => isAlive(p, files[0] as string))
    expect(gone, `stubborn route ${String(stubborn)} outlived the client`).toBe(true)
  })

  // POSIX only (unrun on Windows): a killed shell route is reaped, not left a zombie.
  it.skipIf(WIN)('a killed shell route is reaped, not left a zombie, stdout held by a child', async () => {
    const files = [hangPid('sh'), hangPid('sh-grand')]
    reapLater(files)
    const body = '"$1" -e "setInterval(() => {}, 1000)" "$3" & echo $$ > "$2"; echo $! > "$3"; wait'
    const route = ['/bin/sh', '-c', body, 'sh', process.execPath, ...files]
    const args = hookArgs(route, { extra: ['--hook-limit-ms', '8000'] })
    endedOnItsOwn(await runNative(args, '{}', NO_SERVER, BOUND))
    const pid = readPid(files[0] as string)
    expect(pid, 'the shell route never wrote its pid').toBeGreaterThan(0)
    expect(readPid(files[1] as string), 'the descendant never started').toBeGreaterThan(0)
    expect(await waitGone(pid, (p) => isAlive(p, files[0] as string)), `shell route ${String(pid)} outlived the client`).toBe(true)
  })
})

// A stdout pipe that is full or closed during the answer's write must not hold the client past its limit.
describe('a stdout that stops being read', () => {
  const ANSWER_BYTES = 4 << 20
  const ENDS_BY = 15_000

  interface Stalled {
    exit: number | null
    signal: NodeJS.Signals | null
    /** Every byte that reached the pipe: read only after the client exited, or before the pipe was closed. */
    bytes: Buffer
    stderr: string
  }

  /** Runs the client against a fake that serves a large answer; `mode` says what the host does with stdout. */
  type Mode = 'never-read' | 'stall-after-first-chunk' | 'close-after-first-chunk'
  async function runStalled(mode: Mode): Promise<Stalled> {
    const big = 'x'.repeat(ANSWER_BYTES)
    let result: Stalled | undefined
    await withFakes([serving((s) => [doneFrame(s, big, 0, 0)])], async () => {
      const args = hookArgs(fbTail(2), { extra: ['--hook-limit-ms', '3000'] })
      const child = spawn(bin, args, { cwd: sb.proj, env: sb.env, stdio: ['pipe', 'pipe', 'pipe'] })
      const chunks: Buffer[] = []
      let stderr = ''
      child.stderr.on('data', (d: Buffer) => (stderr += d.toString('utf8')))
      child.stdin.on('error', () => undefined)
      child.stdin.end('{}')
      // A client that outlives this bound is killed, so a failing case reports a signal and not a hang.
      const bound = setTimeout(() => child.kill(), ENDS_BY)
      try {
        const closed = new Promise<void>((resolve) => child.stdout.once('close', () => resolve()))
        const ended = new Promise<[number | null, NodeJS.Signals | null]>((resolve, reject) => {
          child.once('error', reject)
          child.once('exit', (code, signal) => resolve([code, signal]))
        })
        if (mode === 'never-read') {
          child.stdout.pause()
        } else {
          await new Promise<void>((resolve) =>
            child.stdout.once('data', (d: Buffer) => {
              chunks.push(d)
              if (mode === 'close-after-first-chunk') child.stdout.destroy()
              else child.stdout.pause()
              resolve()
            }),
          )
        }
        const [exit, signal] = await ended
        if (mode !== 'close-after-first-chunk') {
          child.stdout.on('data', (d: Buffer) => chunks.push(d))
          child.stdout.resume()
          await closed
        }
        result = { exit, signal, bytes: Buffer.concat(chunks), stderr }
      } finally {
        clearTimeout(bound)
        if (child.exitCode === null && child.signalCode === null) child.kill()
      }
    })
    return result as Stalled
  }

  /** Whatever reached the pipe is the served answer only: a second answer would put `{` or `}` in it. */
  const onlyTheServedAnswer = (bytes: Buffer): void => {
    expect(bytes.length).toBeLessThanOrEqual(ANSWER_BYTES)
    expect(bytes.every((b) => b === 0x78), 'a byte other than the served answer was written').toBe(true)
  }

  it('a 4 MiB answer into a pipe nobody reads ends the client itself, exit 0, no second answer', async () => {
    const run = await runStalled('never-read')
    expect(run.signal, 'the client was still running at the kill bound').toBeNull()
    expect(run.exit, run.stderr).toBe(0)
    expect(run.bytes.length, 'the whole answer fit the pipe, so no write blocked').toBeLessThan(ANSWER_BYTES)
    onlyTheServedAnswer(run.bytes)
  })

  it('a pipe read once and then left alone ends the client itself, exit 0, no second answer', async () => {
    const run = await runStalled('stall-after-first-chunk')
    expect(run.signal, 'the client was still running at the kill bound').toBeNull()
    expect(run.exit, run.stderr).toBe(0)
    expect(run.bytes.length, 'no byte of the answer was observed').toBeGreaterThan(0)
    expect(run.bytes.length, 'the whole answer fit the pipe, so no write blocked').toBeLessThan(ANSWER_BYTES)
    onlyTheServedAnswer(run.bytes)
  })

  it('a pipe the reader closes during a large write ends the client with exit 0', async () => {
    const run = await runStalled('close-after-first-chunk')
    expect(run.signal, 'the client was still running at the kill bound').toBeNull()
    expect(run.exit, run.stderr).toBe(0)
    expect(run.bytes.length, 'no byte of the answer was observed').toBeGreaterThan(0)
    onlyTheServedAnswer(run.bytes)
  })
})

// ---------- process behaviour ----------

describe('process behaviour', () => {
  it('isAlive is true with its token, false with a stranger token, false once gone', async () => {
    const token = `tg-alive-${crypto.randomBytes(8).toString('hex')}`
    const stranger = `tg-other-${crypto.randomBytes(8).toString('hex')}`
    const argv = ['-e', 'setInterval(() => {}, 1000)', token]
    const child = spawn(process.execPath, argv, { stdio: 'ignore', windowsHide: true })
    const pid = child.pid as number
    try {
      expect(pid, 'the sleeper never started').toBeGreaterThan(0)
      expect(isAlive(pid, token), 'the live process carrying the token').toBe(true)
      expect(isAlive(pid, stranger), 'a live process whose command line lacks the token').toBe(false)
    } finally {
      killIfCommandLine(pid, (cmd) => cmd.includes(token), { tree: true })
    }
    expect(await waitGone(pid, (p) => isAlive(p, token)), 'the sleeper outlived its tree kill').toBe(true)
  })

  it('the environment and working directory it sends are what Node would read', () => {
    const extra: Env = { TG_UNICODE: 'caf\u00e9 \u65e5\u672c \u{1f600}', TG_EMPTY: '' }
    if (WIN) extra['=Z:'] = 'Z:\\'
    const env = { ...sb.env, ...extra }
    const dirs = [sb.proj]
    if (WIN) dirs.push(path.parse(sb.proj).root)
    for (const cwd of dirs) {
      const native = spawnSync(bin, ['--selftest-env'], { cwd, env, encoding: 'utf8' })
      expect(native.status, native.stderr).toBe(0)
      const node = spawnSync(process.execPath, ['-e', 'process.stdout.write(JSON.stringify({ env: process.env, cwd: process.cwd() }))'], { cwd, env, encoding: 'utf8' })
      expect(node.status, node.stderr).toBe(0)
      const n = JSON.parse(node.stdout) as { env: Env; cwd: string }
      const r = JSON.parse(native.stdout) as { env: Env; cwd: string }
      expect(r.cwd).toBe(n.cwd)
      expect(r.env).toEqual(n.env)
      expect(r.env['TG_UNICODE']).toBe(extra['TG_UNICODE'])
      expect(r.env['TG_EMPTY']).toBe('')
    }
  })

  // Changed by the fail-open runtime: a wrapped command that exits non-zero is a failed route, so the host gets the safe answer and exit 0.
  it("a wrapped command's crash exit is answered with the safe no-op and exit 0", async () => {
    const res = await runNative(hookArgs(fbTail(7)), '{}', { TOKEN_GOAT_HOOK_SERVER: '0' })
    expect(res.exit).toBe(0)
    expect(res.stdout.toString('utf8')).toBe('{}')
  })

  // Signal kill is POSIX only: Windows has no signal that ends a wrapped command.
  it.skipIf(WIN)('a wrapped command killed by a signal is answered with the safe no-op and exit 0 (POSIX only)', async () => {
    const res = await runNative(hookArgs(fbTail(0, 'signal')), '{}', { TOKEN_GOAT_HOOK_SERVER: '0' })
    expect(res.signal).toBeNull()
    expect(res.exit).toBe(0)
    expect(res.stdout.toString('utf8')).toBe('{}')
  })

  it('a wrapped command that cannot be started is answered with the safe no-op and exit 0, never 127', async () => {
    const res = await runNative(hookArgs([path.join(sb.base, 'no-such-program')]), '{}', { TOKEN_GOAT_HOOK_SERVER: '0' })
    expect(res.exit).toBe(0)
    expect(res.stdout.toString('utf8')).toBe('{}')
  })

  it('usage errors answer the safe no-op and exit 0 without running anything', () => {
    const runs = fallbackRuns()
    for (const args of [['--harness', 'claudecode'], ['--']]) {
      const res = spawnSync(bin, args, { cwd: sb.proj, env: sb.env, input: '{}', encoding: 'utf8' })
      expect(res.status, JSON.stringify(args)).toBe(0)
      expect(res.stdout, JSON.stringify(args)).toBe('{}')
    }
    expect(fallbackRuns()).toBe(runs)
  })

  it('an empty argv passes through as the no-op response without running anything', () => {
    const runs = fallbackRuns()
    const res = spawnSync(bin, [], { cwd: sb.proj, env: sb.env, input: '{}', encoding: 'utf8' })
    expect(res.status).toBe(0)
    expect(res.stdout.trim()).toBe('{}')
    expect(fallbackRuns()).toBe(runs)
  })

  // HAND-DERIVED: main() in native/tg-hook/src/main.rs (f590b0646): a host that drops the hook's args array runs the bare command, and the client answers the valid no-op `{}` with exit 0, not a block.
  it('no arguments at all fail open with the no-op response, running nothing', () => {
    const runs = fallbackRuns()
    const res = spawnSync(bin, [], { cwd: sb.proj, env: sb.env, input: '{}', encoding: 'utf8' })
    expect(res.status).toBe(0)
    expect(res.stdout).toBe('{}')
    expect(res.stderr).toBe('')
    expect(fallbackRuns()).toBe(runs)
  })

  // macOS has neither a Windows job object nor a Linux parent-death signal to end the wrapped command.
  it.skipIf(process.platform === 'darwin')('killing the client kills the wrapped command it started (Windows job object, Linux parent-death signal; macOS has neither)', async () => {
    const pidFile = path.join(sb.base, `hang-${Date.now()}.pid`)
    let grandchild = 0
    const alive = (pid: number): boolean => {
      try {
        process.kill(pid, 0)
        return true
      } catch (e) {
        return (e as NodeJS.ErrnoException).code === 'EPERM'
      }
    }
    // A failed kill is reported beside the test's own failure, never in its place.
    onTestFinished(() => {
      if (grandchild > 0) killIfCommandLine(grandchild, (cmd) => cmd.includes(pidFile), { signal: 'SIGTERM' })
    })
    await runNative(hookArgs(fbTail(0, 'hang', pidFile)), '{}', { TOKEN_GOAT_HOOK_SERVER: '0' }, {
      onSpawn: (child) => {
        const poll = setInterval(() => {
          if (!fs.existsSync(pidFile)) return
          const text = fs.readFileSync(pidFile, 'utf8')
          if (text === '') return
          grandchild = Number(text)
          clearInterval(poll)
          child.kill()
        }, 20)
        setTimeout(() => clearInterval(poll), 20_000)
      },
    })
    expect(grandchild).toBeGreaterThan(0)
    const deadline = Date.now() + 5000
    while (alive(grandchild) && Date.now() < deadline) await sleep(50)
    expect(alive(grandchild)).toBe(false)
  }, 30_000)
})

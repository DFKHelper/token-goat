/** Wire protocol shared by the resident hook server and its thin client. Frames are a 4-byte big-endian length followed by that many bytes of UTF-8 JSON. Every connection opens with a mutual challenge keyed by a per-user secret in the data directory: the client sends a nonce, the server proves it holds the key before the client sends anything else, and the client's request and the server's reply each carry a MAC over their exact body. The endpoint name is predictable, so on a shared machine another user can bind it first or connect to it; neither gets a payload or a response, because neither can produce a MAC without reading a file only this user can read. Imports nothing heavier than node builtins, env.ts and constants.ts: the client loads this on every hook call, so its whole graph is paid on every hook call. */
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import type * as net from 'node:net'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { configPath, dataDir } from './constants.js'

/** Bumped on any incompatible change to the frames below. A mismatched peer is treated as absent. */
export const PROTOCOL_VERSION = 1
/** How many independent servers may run per data directory. Each serves one request at a time; a client that finds one busy tries the next. */
export const SERVER_SLOTS = 3
/** Hook payloads are bounded well below this; a frame claiming more is a broken or hostile peer. */
export const MAX_FRAME_BYTES = 64 * 1024 * 1024
const KEY_BYTES = 32

/** The harness-aware protocol, for a client that carries no harness logic of its own (the native hook client). Its hello names the harness, the challenge tells the client what that harness prints when an answer never comes, and the server answers in `out` frames (bytes the harness must see before the handler runs, such as Claude Code's async-detach line) followed by one `done` frame carrying the rest of stdout and the exit code. A {@link PROTOCOL_VERSION} hello is served exactly as before. */
export const HARNESS_PROTOCOL_VERSION = 2

/** A v2 request. `event` is the event argument the harness command was run with (Copilot CLI's own spelling for Copilot CLI); `scriptDir` is the directory of the hook script that command names, which the Copilot adapter hands VS Code's duplicate-hook guard. */
export interface HarnessHookRequest {
  kind: 'hook'
  harness: string
  event: string
  input: string
  env: Record<string, string>
  cwd: string
  elapsedMs: number
  harnessWaitMs?: number
  scriptDir?: string
}

/** The v2 challenge MAC. Binds the harness named in the hello and the no-op outputs the client will print for a request that is never answered, so neither can be swapped on the wire. `noops` lists `[event, stdout]` pairs, sorted by event, for the events whose no-op differs from `noop`. */
export function challengeMacV2(key: Buffer, nc: string, ns: string, harness: string, noop: string, noops: ReadonlyArray<readonly [string, string]>): string {
  return mac(key, 'S', nc, ns, harness, noop, ...noops.flat())
}

/** The v2 request MAC: the harness from the hello is bound alongside the body, and the server also requires the body to name the same harness. */
export function requestMacV2(key: Buffer, nc: string, ns: string, harness: string, body: string): string {
  return mac(key, 'C', nc, ns, harness, body)
}

/** MAC of the `out` frame numbered `seq`. Frames are numbered from 0 on each connection, so a client that requires them in order rejects a reordered or replayed one. */
export function outFrameMac(key: Buffer, nc: string, ns: string, seq: number, data: string): string {
  return mac(key, 'O', nc, ns, String(seq), data)
}

/** MAC of the `done` frame. `n` is how many `out` frames preceded it, so a dropped trailing `out` frame fails the MAC rather than going unnoticed. */
export function doneFrameMac(key: Buffer, nc: string, ns: string, stdout: string, exit: number, n: number): string {
  return mac(key, 'D', nc, ns, stdout, String(exit), String(n))
}

/** A request the server can serve. `env` and `cwd` are the caller's, applied for the duration of the request. */
export type ServerRequest =
  | { kind: 'hook'; event: string; input: string; harnessWaitMs?: number; elapsedMs: number; env: Record<string, string>; cwd: string }
  | { kind: 'cli'; argv: string[]; env: Record<string, string>; cwd: string }
  | { kind: 'status' }
  | { kind: 'stop' }

export type ServerReply =
  | { ok: true; stdout: string; stderr?: string; status?: number }
  | { ok: true; info: ServerStatus }
  | { ok: false; error: string }

export interface ServerStatus {
  pid: number
  slot: number
  version: string
  startedAt: number
  lastUsedAt: number
  served: number
  errors: number
  /** Stats rows this server dropped because a flush of its held rows failed. */
  statRowsDropped?: number
}

/** The real path of a bundle directory, or `dir` as given when it cannot be resolved. Exported for the native client's conformance test (tests/native_hook_conformance.test.ts), which holds tg-hook's port of this rule to it. */
export function resolveBundleDir(dir: string): string {
  try {
    return fs.realpathSync.native(dir)
  } catch {
    return dir
  }
}

/** The directory holding the running bundle. Both ends compute it from this module's own location, which esbuild places in the same dist/ directory for every entry, so a client only ever reaches a server built from the same install. */
function bundleDir(): string {
  return resolveBundleDir(path.dirname(fileURLToPath(import.meta.url)))
}

/** Identity of one install under one data directory: two installs, or one install under two data directories, never share a server. `TOKEN_GOAT_HOME` is not part of it: everything derived from it is read from the environment each request carries. */
function endpointId(dir: string, bundle: string): string {
  const fold = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p)
  return crypto.createHash('sha256').update(`${fold(dir)}\0${fold(bundle)}`).digest('hex').slice(0, 16)
}

/** The named pipe (Windows) or Unix socket path for server `slot`. Unix socket paths are capped near 104 bytes, so a long data directory falls back to a directory of this user's own under the temp directory. `bundle` defaults to this install's own directory; the native client's conformance test passes others. */
export function endpointFor(slot: number, dir: string = dataDir(), bundle: string = bundleDir()): string {
  const id = `${endpointId(dir, bundle)}-${slot}`
  if (process.platform === 'win32') return String.raw`\\.\pipe\token-goat-hooks-` + id
  const inData = path.join(dir, `hooks-${id}.sock`)
  if (Buffer.byteLength(inData) < 100) return inData
  const own = privateTempDir()
  // With no such directory the too-long path stands: nothing can listen on it, and every call runs the way it did before the server existed.
  return own === undefined ? inData : path.join(own, `${id}.sock`)
}

/** `token-goat-<uid>` under the temp directory, created if absent, or `undefined` when what is there is not a directory only this user can enter. Any user can make a name in the shared temp directory first, and one who owned the socket's directory could replace the socket under a running server. */
function privateTempDir(): string | undefined {
  const uid = process.getuid?.()
  if (uid === undefined) return undefined
  const own = path.join(os.tmpdir(), `token-goat-${uid}`)
  try {
    fs.mkdirSync(own, { mode: 0o700 })
  } catch {
    // already there, or the check below says why it cannot be used
  }
  try {
    const st = fs.lstatSync(own)
    return st.isDirectory() && st.uid === uid && (st.mode & 0o077) === 0 ? own : undefined
  } catch {
    return undefined
  }
}

export function serverKeyPath(dir: string = dataDir()): string {
  return path.join(dir, 'hook-server.key')
}

/** True when a key file's permissions keep it private to this user. Windows ACLs are inherited from the per-user data directory, so only POSIX mode bits are checked. */
function keyIsPrivate(st: fs.Stats): boolean {
  if (process.platform === 'win32') return true
  return (st.mode & 0o077) === 0 && (process.getuid === undefined || st.uid === process.getuid())
}

/** The shared secret, or `undefined` when it is absent, malformed or readable by anyone else. Never creates it: that is the server's job. */
export function readServerKey(dir: string = dataDir(), io: KeyIo = fs): Buffer | undefined {
  try {
    const p = serverKeyPath(dir)
    // O_NONBLOCK: a FIFO at the key path must not hold the hook for a writer that never comes. Windows has neither the flag nor the hazard.
    const fd = io.openSync(p, process.platform === 'win32' ? fs.constants.O_RDONLY : fs.constants.O_RDONLY | fs.constants.O_NONBLOCK)
    try {
      const st = io.fstatSync(fd)
      if (!st.isFile() || st.size !== KEY_BYTES || !keyIsPrivate(st)) return undefined
      const key = Buffer.alloc(KEY_BYTES)
      let total = 0
      while (total < KEY_BYTES) {
        const n = io.readSync(fd, key, total, KEY_BYTES - total, total)
        if (n === 0) return undefined
        total += n
      }
      return key
    } finally {
      io.closeSync(fd)
    }
  } catch {
    return undefined
  }
}

/** The file calls `readServerKey` makes, so a test can count what it asks of the disk. */
export type KeyIo = Pick<typeof fs, 'openSync' | 'fstatSync' | 'readSync' | 'closeSync'>

/** Server side: the existing key, or a fresh one. The create is exclusive, so two servers starting together agree on one key; the loser re-reads until the winner's write lands. An insecure or malformed key is replaced. */
export function ensureServerKey(dir: string = dataDir()): Buffer {
  const p = serverKeyPath(dir)
  for (let attempt = 0; attempt < 50; attempt++) {
    const existing = readServerKey(dir)
    if (existing !== undefined) return existing
    const fresh = crypto.randomBytes(KEY_BYTES)
    try {
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(p, fresh, { flag: 'wx', mode: 0o600 })
      return fresh
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      // Either another server is mid-write, or the file on disk is unusable. Only the second case is ours to repair.
      try {
        const st = fs.statSync(p)
        if (!keyIsPrivate(st) || (st.size !== 0 && st.size !== KEY_BYTES) || Date.now() - st.mtimeMs > 1000) fs.rmSync(p, { force: true })
      } catch {
        // vanished between the two calls: the next attempt creates it
      }
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
  }
  throw new Error(`could not establish ${p}`)
}

export function nonce(): string {
  return crypto.randomBytes(16).toString('hex')
}

/** HMAC-SHA256 over the parts, each length-prefixed so no two different part lists can collide. */
export function mac(key: Buffer, ...parts: string[]): string {
  const h = crypto.createHmac('sha256', key)
  for (const part of parts) h.update(`${Buffer.byteLength(part)}:`).update(part)
  return h.digest('hex')
}

/** Whether a peer's MAC equals the expected one, answering false for anything else and never throwing: every caller runs inside a socket's data handler, where a throw is an uncaught exception that ends the process instead of refusing the peer. */
export function macMatches(expected: string, actual: unknown): boolean {
  if (typeof actual !== 'string' || actual.length !== expected.length) return false
  const want = Buffer.from(expected)
  const got = Buffer.from(actual)
  // A string as long as the MAC in characters can still be longer in bytes (one non-ASCII character), and timingSafeEqual throws on buffers of unequal length.
  return want.length === got.length && crypto.timingSafeEqual(want, got)
}

export function writeFrame(socket: net.Socket, message: unknown): void {
  socket.write(encodeFrame(message))
}

/** `message` as it goes on the wire: its JSON behind a 4-byte big-endian length. {@link readFrames} refuses one longer than {@link MAX_FRAME_BYTES}, so a sender checks {@link frameFits} before committing to it. */
export function encodeFrame(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message), 'utf8')
  const header = Buffer.alloc(4)
  header.writeUInt32BE(body.length, 0)
  return Buffer.concat([header, body])
}

/** Whether the other end will read `frame` rather than hang up on it. */
export function frameFits(frame: Buffer): boolean {
  return frame.length - 4 <= MAX_FRAME_BYTES
}

/** Calls `onFrame` with each complete JSON frame read from `socket`, and `onError` once on a malformed or oversized frame (after which the socket is destroyed). */
export function readFrames(socket: net.Socket, onFrame: (message: Record<string, unknown>) => void, onError: (err: Error) => void): void {
  // Chunks wait in `pending` until they total `needed` bytes: a frame is joined once, not per chunk.
  let pending: Buffer[] = []
  let pendingBytes = 0
  let needed = 4
  socket.on('data', (chunk: Buffer) => {
    pending.push(chunk)
    pendingBytes += chunk.length
    if (pendingBytes < needed) return
    let buffered: Buffer = pending.length === 1 ? chunk : Buffer.concat(pending, pendingBytes)
    pending = []
    while (buffered.length >= 4) {
      const len = buffered.readUInt32BE(0)
      if (len > MAX_FRAME_BYTES) {
        onError(new Error(`frame of ${len} bytes exceeds ${MAX_FRAME_BYTES}`))
        socket.destroy()
        return
      }
      if (buffered.length < 4 + len) {
        needed = 4 + len
        pending = [buffered]
        pendingBytes = buffered.length
        return
      }
      const body = buffered.subarray(4, 4 + len)
      buffered = buffered.subarray(4 + len)
      let message: unknown
      try {
        message = JSON.parse(body.toString('utf8'))
      } catch (e) {
        onError(e as Error)
        socket.destroy()
        return
      }
      if (message === null || typeof message !== 'object' || Array.isArray(message)) {
        onError(new Error('frame is not a JSON object'))
        socket.destroy()
        return
      }
      onFrame(message as Record<string, unknown>)
    }
    needed = 4
    pending = [buffered]
    pendingBytes = buffered.length
  })
}

/** The process environment as a plain string map, the shape a request carries. */
export function envSnapshot(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v
  return env
}

/** Marker files next to the key. `spawn-<slot>` rate-limits autostart; `disabled` records that the config turned the server off, so clients stop starting one; `failed` holds why the last start failed, since a server started in the background has nowhere else to say. */
export function markerPath(name: string, dir: string = dataDir()): string {
  return path.join(dir, `hook-server.${name}`)
}

/** Age of a marker in milliseconds, or `Infinity` when it does not exist. */
export function markerAgeMs(name: string, dir: string = dataDir()): number {
  try {
    const age = Date.now() - fs.statSync(markerPath(name, dir)).mtimeMs
    // A marker dated more than a second ahead of the clock (a clock set back, a restored backup) is expired, like a missing one; a smaller lead is filesystem timestamp rounding and reads as just touched.
    return age < -1000 ? Infinity : Math.max(0, age)
  } catch {
    return Infinity
  }
}

export function touchMarker(name: string, content: string = String(process.pid), dir: string = dataDir()): void {
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(markerPath(name, dir), content)
  } catch {
    // best effort: a missing marker only means a spawn is not rate-limited, or a failure goes unexplained
  }
}

/** Identifies the current state of the global config file, so a `disabled` marker written under one state stops counting once the file changes. */
export function configStamp(): string {
  try {
    return String(fs.statSync(configPath()).mtimeMs)
  } catch {
    return 'absent'
  }
}

/** A marker's content, or `undefined` when it does not exist. */
export function readMarker(name: string, dir: string = dataDir()): string | undefined {
  try {
    return fs.readFileSync(markerPath(name, dir), 'utf8')
  } catch {
    return undefined
  }
}

export function removeMarker(name: string, dir: string = dataDir()): void {
  fs.rmSync(markerPath(name, dir), { force: true })
}

/** The files whose replacement means this server is running superseded code, or would be answering a client from a newer build: both builds of the client are here, since a shim loads the `.cjs` and the launcher the `.mjs`. */
export function bundleEntryFiles(): string[] {
  const dir = bundleDir()
  return ['token-goat.core.mjs', 'token-goat-hook.mjs', 'token-goat-hook-client.mjs', 'token-goat-hook-client.cjs'].map((f) => path.join(dir, f))
}

// A missing file is a verdict on the build; any other read error is none, so the server neither retires nor starts.
export function bundleStamp(): string | undefined {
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

/** The CLI launcher beside this bundle, which the client spawns a server through. Absent when running from source. */
export function launcherPath(): string {
  return path.join(bundleDir(), 'token-goat.mjs')
}

import * as fs from 'node:fs'
import { resolve } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { err, out } from './cli.js'
import { CliError } from './command_error.js'
import { requireNonNegativeInt, requirePositiveInt } from './cli_dispatch.js'
import { redactIfDotenv } from './dotenv_redact.js'
import { guardAndFenceFileText } from './fence_cap.js'
import { echoedValue } from './hint_suggestion_guard.js'
import { sleepSync } from './process_gone.js'
import { assertReadAllowed } from './read_deny.js'

/** Seconds `wait` runs without --max: under the Bash tool timeout, so one call never hangs the shell. */
export const DEFAULT_MAX_SECONDS = 110
// limit: 570 s keeps one call under the 600 s Bash tool timeout revisit-when: the Bash tool timeout changes
const MAX_SECONDS_TOP = 570
const DEFAULT_IDLE_SECONDS = 5
const DEFAULT_TAIL_LINES = 10
// limit: at most 200 tail lines per call revisit-when: a caller needs more than 200 lines from one wait
const TAIL_LINES_TOP = 200
/** Bytes read per read call: memory stays this size whatever the file's size. */
const READ_CHUNK_BYTES = 64 * 1024
// limit: the tail comes from the last 64 KiB of the file revisit-when: a wanted line is longer than that window
const TAIL_WINDOW_BYTES = 64 * 1024
// limit: a rewrite keeping the head and the bytes before the offset is unseen revisit-when: in-place target rewrites
/** The first bytes and the bytes before the offset, compared between looks to spot a file regrown in place. */
const HEAD_BYTES = 64
const POLL_MS = 1000
/** Exit status when --max passes without the text appearing: the coreutils timeout(1) convention. */
export const WAIT_TIMEOUT_EXIT_CODE = 124

/** The flags as commander hands them over: strings, or undefined when not given. */
export interface WaitOptions {
  readonly for?: string
  readonly max?: string
  readonly idle?: string
  readonly tail?: string
}

export interface WaitRequest {
  readonly file: string
  /** The text to wait for, or null to wait until the file settles. */
  readonly needle: string | null
  readonly maxSeconds: number
  readonly idleSeconds: number
  readonly tailLines: number
}

/** The clock and sleep the loop runs on: the CLI passes the real pair, tests pass a virtual one. */
export interface WaitDeps {
  readonly now: () => number
  readonly sleep: (ms: number) => void
  readonly chunkBytes: number
}

export type WaitOutcome = 'met' | 'settled' | 'timed_out'

export interface WaitResult {
  readonly outcome: WaitOutcome
  readonly elapsedMs: number
  /** The last lines of the file, redacted and fenced; empty when none were asked for or none exist. */
  readonly tail: string
  /** True when the file holds lines before the tail, so the cap is named on stderr. */
  readonly earlier: boolean
}

/** What one wait has read of the file so far, and the state that carries from one look to the next. */
interface Watch {
  id: string
  offset: number
  /** The last needle-length minus one characters already scanned, so a match split across looks is found. */
  carry: string
  /** A chunk ended in CR: held until the next byte says whether it is CRLF. */
  heldCr: boolean
  // limit: the file is decoded as UTF-8 only revisit-when: a wait target is written as UTF-16
  decoder: StringDecoder
  quietSig: string
  quietSince: number
  /** The first bytes the last look read, so a file rewritten under the same identity is seen as new. */
  head: Buffer
  /** The HEAD_BYTES bytes just before the offset as the last look left them. */
  tail: Buffer
}

export function waitRequest(file: string, opts: WaitOptions): WaitRequest {
  if (opts.for === '') throw new CliError('--for needs the text to wait for')
  if (opts.for !== undefined && opts.idle !== undefined) {
    throw new CliError('--idle applies only without --for: --for waits for text, --idle waits for the file to settle')
  }
  const maxSeconds = opts.max === undefined ? DEFAULT_MAX_SECONDS : requirePositiveInt('--max', opts.max)
  if (maxSeconds > MAX_SECONDS_TOP) {
    throw new CliError(`--max ${maxSeconds} is above the top of ${MAX_SECONDS_TOP} seconds; use ${MAX_SECONDS_TOP} or less`)
  }
  const idleSeconds = opts.idle === undefined ? DEFAULT_IDLE_SECONDS : requirePositiveInt('--idle', opts.idle)
  const tailLines = opts.tail === undefined ? DEFAULT_TAIL_LINES : requireNonNegativeInt('--tail', opts.tail)
  if (tailLines > TAIL_LINES_TOP) {
    throw new CliError(`--tail ${tailLines} is above the cap of ${TAIL_LINES_TOP} lines; use ${TAIL_LINES_TOP} or less`)
  }
  const needle = opts.for === undefined ? null : opts.for.replace(/\r\n/g, '\n')
  return { file, needle, maxSeconds, idleSeconds, tailLines }
}

/** Waits for the needle to show in the file, or for the file to settle. Spawns nothing, opens no database. */
export function runWait(req: WaitRequest, deps: WaitDeps): WaitResult {
  const started = deps.now()
  const deadline = started + req.maxSeconds * 1000
  const file = resolve(req.file)
  assertReadAllowed(file)
  const watch = freshWatch()
  const buf = Buffer.allocUnsafe(deps.chunkBytes)
  for (;;) {
    const seen = req.needle === null
      ? lookQuiet(file, watch, deps.now(), req.idleSeconds * 1000)
      : lookForText(file, req.needle, watch, buf)
    const elapsedMs = deps.now() - started
    if (seen) return { outcome: req.needle === null ? 'settled' : 'met', elapsedMs, ...tailFields(file, req.tailLines) }
    const remaining = deadline - deps.now()
    if (remaining <= 0) return { outcome: 'timed_out', elapsedMs, ...tailFields(file, req.tailLines) }
    deps.sleep(Math.min(POLL_MS, remaining))
  }
}

function freshWatch(): Watch {
  return { id: '', offset: 0, carry: '', heldCr: false, decoder: new StringDecoder('utf8'), quietSig: '', quietSince: 0, head: Buffer.alloc(0), tail: Buffer.alloc(0) }
}

/** The file's stat, or undefined while it does not exist; a path that is not a regular file is refused. */
function statLook(file: string): fs.Stats | undefined {
  const st = fs.statSync(file, { throwIfNoEntry: false })
  if (st !== undefined && !st.isFile()) throw new CliError(`wait reads regular files only: ${echoedValue(file)} is not one`)
  return st
}

function restart(watch: Watch, id: string): void {
  watch.id = id
  watch.offset = 0
  watch.carry = ''
  watch.heldCr = false
  watch.decoder = new StringDecoder('utf8')
  watch.head = Buffer.alloc(0)
  watch.tail = Buffer.alloc(0)
}

/** One look for the needle: reads only bytes added since the last look; a new or shrunken file starts over. */
function lookForText(file: string, needle: string, watch: Watch, buf: Buffer): boolean {
  const st = statLook(file)
  if (st === undefined) return false
  const id = `${st.dev}:${st.ino}`
  if (id !== watch.id) assertReadAllowed(file)
  const fd = fs.openSync(file, 'r')
  try {
    const head = readHead(fd, Math.min(HEAD_BYTES, st.size))
    const tailLen = Math.min(HEAD_BYTES, watch.offset)
    if (id !== watch.id || st.size < watch.offset || !head.subarray(0, watch.head.length).equals(watch.head)
      || !readRange(fd, watch.offset - tailLen, tailLen).equals(watch.tail)) {
      restart(watch, id)
    }
    watch.head = head
    let remaining = st.size - watch.offset
    while (remaining > 0) {
      const n = readAt(fd, buf, Math.min(buf.length, remaining), watch.offset)
      if (n === 0) break
      watch.offset += n
      remaining -= n
      if (scanChunk(watch, buf.subarray(0, n), needle)) return true
    }
    const keep = Math.min(HEAD_BYTES, watch.offset)
    watch.tail = readRange(fd, watch.offset - keep, keep)
    return false
  } finally {
    fs.closeSync(fd)
  }
}

/** The file's first `len` bytes, read from its start whatever offset the watch holds. */
function readHead(fd: number, len: number): Buffer {
  return readRange(fd, 0, len)
}

/** The `len` bytes at file position `pos`, shorter when the file ends first: the head and the bytes before the offset. */
function readRange(fd: number, pos: number, len: number): Buffer {
  const dst = Buffer.alloc(len)
  return dst.subarray(0, readAt(fd, dst, len, pos))
}

/** Reads up to `len` bytes into `dst` at file position `pos`: the head and the poll share this read. */
function readAt(fd: number, dst: Buffer, len: number, pos: number): number {
  return fs.readSync(fd, dst, 0, len, pos)
}

/** Decodes one chunk, folds CRLF to LF, and reports whether the needle now ends within the text seen so far. */
function scanChunk(watch: Watch, bytes: Buffer, needle: string): boolean {
  let text = (watch.heldCr ? '\r' : '') + watch.decoder.write(bytes)
  watch.heldCr = text.endsWith('\r')
  if (watch.heldCr) text = text.slice(0, -1)
  const span = watch.carry + text.replace(/\r\n/g, '\n')
  if (span.includes(needle)) return true
  watch.carry = needle.length > 1 ? span.slice(-(needle.length - 1)) : ''
  return false
}

/** One idle look: true once the file exists and its identity, size and mtime held for idleMs by this clock. */
function lookQuiet(file: string, watch: Watch, now: number, idleMs: number): boolean {
  const st = statLook(file)
  const sig = st === undefined ? 'absent' : `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}`
  if (sig !== watch.quietSig) {
    watch.quietSig = sig
    watch.quietSince = now
  }
  return st !== undefined && now - watch.quietSince >= idleMs
}

function tailFields(file: string, lines: number): Pick<WaitResult, 'tail' | 'earlier'> {
  const view = tailOf(file, lines)
  return { tail: view.text, earlier: view.earlier }
}

/** The last `lines` lines, read from the file's final window, then redacted and fenced like file text. */
function tailOf(file: string, lines: number): { text: string; earlier: boolean } {
  const st = statLook(file)
  if (lines === 0 || st === undefined) return { text: '', earlier: false }
  assertReadAllowed(file)
  const len = Math.min(st.size, TAIL_WINDOW_BYTES)
  const bytes = Buffer.alloc(len)
  const fd = fs.openSync(file, 'r')
  let got: number
  try {
    got = fs.readSync(fd, bytes, 0, len, st.size - len)
  } finally {
    fs.closeSync(fd)
  }
  let text = bytes.subarray(0, got).toString('utf8')
  if (st.size > len) {
    const cut = text.indexOf('\n')
    if (cut !== -1) text = text.slice(cut + 1)
  }
  const body = text.replace(/\r/g, '').split('\n')
  if (body[body.length - 1] === '') body.pop()
  const kept = body.slice(-lines).join('\n')
  const earlier = st.size > len || body.length > lines
  return { text: kept === '' ? '' : guardAndFenceFileText(redactIfDotenv(file, kept), 'wait'), earlier }
}

function statusLine(req: WaitRequest, result: WaitResult): string {
  const secs = (result.elapsedMs / 1000).toFixed(1)
  const file = echoedValue(req.file)
  if (result.outcome === 'met') return `[token-goat] wait: ${echoedValue(req.needle ?? '')} appeared in ${file} after ${secs} s.`
  if (result.outcome === 'settled') {
    return `[token-goat] wait: ${file} stopped changing for ${req.idleSeconds} s (done after ${secs} s).`
  }
  const missed = req.needle === null ? `${file} did not settle` : `${echoedValue(req.needle)} did not appear in ${file}`
  return `[token-goat] wait: timed out after ${secs} s; ${missed}.`
}

/** `token-goat wait <file>`: one status line, then the tail; exit 124 when --max passes first. */
export function cmdWait(file: string, opts: WaitOptions): void {
  const req = waitRequest(file, opts)
  const result = runWait(req, { now: Date.now, sleep: sleepSync, chunkBytes: READ_CHUNK_BYTES })
  out(statusLine(req, result))
  if (result.tail !== '') out(result.tail)
  if (result.earlier) err(`[token-goat] wait: more lines come before these ${req.tailLines}; raise --tail (up to ${TAIL_LINES_TOP}) to see more.`)
  if (result.outcome === 'timed_out') process.exitCode = WAIT_TIMEOUT_EXIT_CODE
}

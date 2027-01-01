/** Process facts from the packaged tg-hook on Windows; null gives no exact answer, so PowerShell answers. */
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { registerReset } from './reset.js'

/** One process from the native listing: pid, parent pid and creation time in Unix ms. */
export type NativeProcessRow = { readonly pid: number; readonly ppid: number; readonly createdMs: number }

/** One process from the native single-pid query: gone, or found with its command line, start time and working set. */
export type NativeProcessInfo =
  | { readonly status: 'gone' }
  | { readonly status: 'found'; readonly commandLine: string; readonly createdIso: string; readonly rssBytes: number }

const ROWS_HEADER = 'tg-process-rows-v1'
const ROWS_END = /^end (\d+)$/
const ROW = /^(\d+) (\d+) (\d+)$/
const CREATED_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{7}Z$/
// The native answer waits at most this long, and never longer than the PowerShell query it replaces.
const NATIVE_TIMEOUT_MS = 5_000

// A program-level failure (missing binary, spawn error, timeout, or an answer that does not parse) sets this.
let unusableUntilMs = 0
// A failure is kept for UNUSABLE_WINDOW_MS only: it can be transient, and latching it would never ask again.
const UNUSABLE_WINDOW_MS = 60_000

function markUnusable(): void {
  unusableUntilMs = performance.now() + UNUSABLE_WINDOW_MS
}

function isUnusable(): boolean {
  return performance.now() < unusableUntilMs
}

registerReset(() => {
  unusableUntilMs = 0
})

// The settings answer registered by src/config.ts; undefined until that module loads, so no lookup is allowed before it.
let lookupPolicy: (() => boolean) | undefined

/** Registers the settings answer (`hooks.native`, TOKEN_GOAT_NATIVE_HOOKS) that decides whether tg-hook answers a lookup. */
export function setNativeLookupPolicy(policy: () => boolean): void {
  lookupPolicy = policy
}

/** TG_NATIVE_LOOKUPS=1 allows and =0 refuses; otherwise the registered policy decides. No policy, or a policy that throws, refuses so PowerShell answers. */
function nativeLookupAllowed(): boolean {
  const forced = process.env['TG_NATIVE_LOOKUPS']
  if (forced === '1') return true
  if (forced === '0' || lookupPolicy === undefined) return false
  try {
    return lookupPolicy()
  } catch {
    return false
  }
}

/** The bundle this module ships beside, resolved from this file so it holds under vitest (src/) and in dist/. */
function bundleEntry(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'token-goat.mjs')
}

/** `<platform>-<arch>` pairs whose installs wire the native client. macOS keeps the Node command: its binary must be signed and notarized before a harness may run it on every tool call. */
const NATIVE_TARGETS: ReadonlySet<string> = new Set(['win32-x64', 'win32-arm64', 'linux-x64', 'linux-arm64'])

export function exeName(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'tg-hook.exe' : 'tg-hook'
}

/** The packaged binary path for this platform beside `entryPath`, or undefined off a native target. */
export function packagedNativePath(entryPath: string): string | undefined {
  const target = `${process.platform}-${process.arch}`
  if (!NATIVE_TARGETS.has(target)) return undefined
  return path.join(path.dirname(entryPath), 'native', target, exeName())
}

/** The binary shipped beside `entryPath` (dist/token-goat.mjs) for this platform, or undefined when this platform is not a native target or the package carries no binary for it. */
export function packagedNativeBinary(entryPath: string): string | undefined {
  if (entryPath === '') return undefined
  const bin = packagedNativePath(entryPath)
  return bin !== undefined && fs.existsSync(bin) ? bin : undefined
}

/** A query's limit, split: `nativeMs` for the native ask, `remainingMs()` for PowerShell. */
export type QueryBudget = { readonly nativeMs: number; readonly remainingMs: () => number }

/** Splits one limit between the native ask (at most half, and at most NATIVE_TIMEOUT_MS) and PowerShell. */
export function splitQueryBudget(totalMs: number): QueryBudget {
  const startedAt = performance.now()
  return {
    nativeMs: Math.min(NATIVE_TIMEOUT_MS, Math.floor(totalMs / 2)),
    remainingMs: () => Math.max(1, Math.floor(totalMs - (performance.now() - startedAt))),
  }
}

/** Runs the packaged tg-hook; undefined when it gave no answer at all (the caller then asks PowerShell). */
function runNative(args: readonly string[], timeoutMs: number): { readonly status: number; readonly stdout: string } | undefined {
  const bin = packagedNativeBinary(bundleEntry())
  if (bin === undefined) {
    markUnusable()
    return undefined
  }
  // spawnSync reads a zero timeout as no limit, so a share under 1 ms is never asked (fractions are floored).
  const timeout = Math.floor(Math.min(NATIVE_TIMEOUT_MS, timeoutMs))
  if (!(timeout >= 1)) return undefined
  const run = spawnSync(bin, [...args], {
    encoding: 'utf8', windowsHide: true, timeout, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024,
  })
  if (run.error !== undefined || run.status === null) {
    markUnusable()
    return undefined
  }
  return { status: run.status, stdout: run.stdout }
}

/** The process table from the packaged tg-hook, or null when it gives no exact listing (PowerShell lists it then). */
export function nativeProcessRows(timeoutMs: number): NativeProcessRow[] | null {
  if (process.platform !== 'win32' || isUnusable() || !nativeLookupAllowed()) return null
  const run = runNative(['--process-rows-v1'], timeoutMs)
  if (run === undefined) return null
  const rows = run.status === 0 ? parseRows(run.stdout) : undefined
  if (rows === undefined) markUnusable()
  return rows ?? null
}

/** Reads a whole listing: the header, one `pid ppid createdMs` row per process, then `end <count>` matching the rows. */
function parseRows(stdout: string): NativeProcessRow[] | undefined {
  if (!stdout.endsWith('\n')) return undefined
  const lines = stdout.slice(0, -1).split('\n')
  const end = ROWS_END.exec(lines[lines.length - 1] ?? '')
  if (lines[0] !== ROWS_HEADER || end === null) return undefined
  const rows: NativeProcessRow[] = []
  for (const line of lines.slice(1, -1)) {
    const match = ROW.exec(line)
    if (match === null) return undefined
    rows.push({ pid: Number(match[1]), ppid: Number(match[2]), createdMs: Number(match[3]) })
  }
  return rows.length > 0 && Number(end[1]) === rows.length && rows.every(isSafeRow) ? rows : undefined
}

function isSafeRow(row: NativeProcessRow): boolean {
  return Number.isSafeInteger(row.pid) && Number.isSafeInteger(row.ppid) && Number.isSafeInteger(row.createdMs)
}

/** The native answer for one pid, or null when the binary gives no exact answer for it (PowerShell then answers). */
export function nativeProcessInfo(pid: number, timeoutMs: number): NativeProcessInfo | null {
  if (process.platform !== 'win32' || isUnusable() || !nativeLookupAllowed() || !Number.isSafeInteger(pid) || pid <= 0) return null
  const run = runNative(['--process-info-v1', String(pid)], timeoutMs)
  // A non-zero exit answers only this pid (reused, unreadable): the binary stays usable for the others.
  if (run === undefined || run.status !== 0) return null
  const info = parseInfo(run.stdout, pid)
  if (info === undefined) markUnusable()
  return info ?? null
}

/** One JSON line answering for `pid`: version 1, the same pid, then gone, or found with well-typed fields. */
function parseInfo(stdout: string, pid: number): NativeProcessInfo | undefined {
  if (!stdout.endsWith('\n') || stdout.indexOf('\n') !== stdout.length - 1) return undefined
  const answer = parseObject(stdout.slice(0, -1))
  if (answer === undefined) return undefined
  const { v, pid: answerPid, status, commandLine, createdIso, rssBytes } = answer
  if (v !== 1 || answerPid !== pid) return undefined
  if (status === 'gone') return { status: 'gone' }
  if (status !== 'found' || typeof createdIso !== 'string' || !CREATED_ISO.test(createdIso)) return undefined
  if (typeof rssBytes !== 'number' || !Number.isSafeInteger(rssBytes) || rssBytes < 0) return undefined
  if (commandLine !== null && typeof commandLine !== 'string') return undefined
  return { status: 'found', commandLine: commandLine ?? '', createdIso, rssBytes }
}

/** Parses JSON text as an object; a text that is not JSON is no answer at all. */
function parseObject(text: string): Record<string, unknown> | undefined {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (err) {
    if (err instanceof SyntaxError) return undefined
    throw err
  }
  return isRecord(value) ? value : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

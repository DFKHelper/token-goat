/** Shared CLI execution and dispatch helpers. */

import * as fs from 'node:fs'
import { extractErrorMessage } from './util.js'
import { configFaultNotice, loadConfig } from './config.js'
import { displaySafeText } from './paths.js'
import { extraFileArgsNote } from './read_spec.js'
import { out, outWithPayload, err, CliError } from './cli.js'
import { commandFailureJson, formatCommandError, formatFailedResultText } from './command_error.js'
import { echoedValue } from './hint_suggestion_guard.js'
import { unquoteGitPath } from './read_git.js'

export function readStdinPaths(): string[] {
  if (process.stdin.isTTY) {
    throw new CliError('--stdin requires piped input, e.g. `git diff --name-only | token-goat affected --stdin`')
  }
  let raw: string
  try {
    raw = fs.readFileSync(0, 'utf8')
  } catch (e) {
    throw new CliError(`could not read the file list from stdin: ${extractErrorMessage(e)}`)
  }
  return raw
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => (line.length > 1 && line.startsWith('"') && line.endsWith('"') ? unquoteGitPath(line.slice(1, -1)) : line))
}

let configFaultWarned = false

/** Says on stderr, once per process, that config.toml did not parse. Every command route calls it, so a settings file with a typo is never silent on `read`, `symbol` or `semantic`; a failing load is left to the command itself. */
export function warnConfigFaultOnce(): void {
  if (configFaultWarned) return
  try {
    loadConfig()
  } catch {
    return
  }
  const notice = configFaultNotice()
  if (notice === null) return
  configFaultWarned = true
  // The parser quotes the offending line of the file back, so this banner carries file bytes in a line prefixed with token-goat's own name.
  err(`token-goat: ${displaySafeText(notice)}`)
}

export function runExit(fn: () => number): void {
  warnConfigFaultOnce()
  try {
    process.exitCode = fn()
  } catch (e) {
    exitWithFailure(e)
  }
}

/** Same adapter as `runExit` for a handler that awaits, such as `answer` running `search` inline. The returned promise settles after `process.exitCode` is set, so `parseAsync` waits for it. */
export async function runExitAsync(fn: () => Promise<number>): Promise<void> {
  warnConfigFaultOnce()
  try {
    process.exitCode = await fn()
  } catch (e) {
    exitWithFailure(e)
  }
}

function exitWithFailure(e: unknown): void {
  const body = commandFailureJson(e)
  if (body !== null) out(body)
  err(formatCommandError(e))
  process.exitCode = 1
}

/** Same adapter as `runExit`, but for the `run*` handlers that return `{ text, code }` instead of printing directly. Writes `text` to stdout on success (code 0), or to stderr as a command error otherwise, then maps `code` onto `process.exitCode` — preserving which stream each handler's message goes to (these handlers only ever write to one stream per call). */
export function runExitText(fn: () => { text: string; code: number }, onStdoutPayload?: (payload: string) => void): void {
  warnConfigFaultOnce()
  try {
    const { text, code } = fn()
    if (code === 0) {
      if (onStdoutPayload === undefined) out(text)
      else outWithPayload(text, onStdoutPayload)
    }
    else err(formatFailedResultText(text))
    process.exitCode = code
  } catch (e) {
    const body = commandFailureJson(e)
    if (body !== null) out(body)
    err(formatCommandError(e))
    process.exitCode = 1
  }
}

export type ExtraArgsNoteOpts = { noun?: 'file' | 'spec'; mergeable?: boolean; json?: boolean }

export function noteExtraFileArgs(
  command: string,
  first: string,
  extras: string[] | undefined,
  fn: () => { text: string; code: number },
  opts: ExtraArgsNoteOpts = {},
): { text: string; code: number } {
  const result = fn()
  if (extras === undefined || extras.length === 0) return result
  // Under --json stdout is parsed, so the note goes to stderr and the result is left as the command made it.
  if (opts.json === true) {
    err(extraFileArgsNote(command, first, extras, opts))
    return result
  }
  // On a failure the error leads and the note follows, so the `token-goat:` prefix runExitText gives a failure's first line lands on the error, not on the note.
  if (result.code !== 0) return { text: `${result.text}\n${extraFileArgsNote(command, first, extras, opts)}`, code: result.code }
  return { text: `${extraFileArgsNote(command, first, extras, opts)}\n${result.text}`, code: result.code }
}

export function emitExtraFileArgsNote(command: string, first: string, extras: string[] | undefined, opts: ExtraArgsNoteOpts = {}): void {
  if (extras === undefined || extras.length === 0) return
  out(extraFileArgsNote(command, first, extras, opts))
}

// Parses a --limit/--top style numeric CLI flag, rejecting a non-numeric value with a clean CliError instead of letting NaN flow into a downstream SQL LIMIT bind (which SQLite rejects with an opaque "datatype mismatch" error). These three live here rather than in cli.ts because cli.ts already imports from this module: callers reach them either directly or through cli.ts's re-export, and a single definition means a fix to the parse cannot land on one import path and miss the other.
export function requireInt(flag: string, raw: string): number {
  // Only accept exact integer literals (optional leading minus, followed by digits)
  if (!/^-?\d+$/.test(raw)) {
    throw new CliError(`${flag} must be a number, got: ${echoedValue(raw)}`)
  }
  const n = Number.parseInt(raw, 10)
  if (!Number.isFinite(n)) {
    throw new CliError(`${flag} must be a number, got: ${echoedValue(raw)}`)
  }
  return n
}

// Same numeric parse as requireInt, plus a sign check. Every current --limit/--top flag feeds either a SQL `LIMIT ?` bind or a `.slice(0, n)` row cap, and a negative value breaks both in the opposite direction from what the flag promises: SQLite treats a negative LIMIT as "no limit" (LIMIT -1 returns every row instead of none), and `.slice(0, -1)` silently reinterprets as "everything except the last element" per JS's slice-from-the-end semantics. Zero is fine (both SQL and slice() correctly return nothing for 0), so only strictly-negative is rejected. A flag whose command has no useful empty page to print uses requirePositiveInt below instead, so 0 and a negative value share one message.
export function requireNonNegativeInt(flag: string, raw: string): number {
  const n = requireInt(flag, raw)
  if (n < 0) {
    throw new CliError(`${flag} must be a non-negative number, got: ${echoedValue(raw)}`)
  }
  return n
}

export function requirePositiveInt(flag: string, raw: string): number {
  const n = requireInt(flag, raw)
  if (n <= 0) {
    throw new CliError(`${flag} must be a positive number, got: ${echoedValue(raw)}`)
  }
  return n
}


/** The one stderr rendering of a command failure (`token-goat: <message>`) and the error class command handlers throw to reach it. A leaf importing only paths.ts and util.ts, so a command module the CLI entry imports (or a hook path reaches) can print an error in the same shape without importing cli.ts back. */

import { displaySafeJson, displaySafeText } from './paths.js'
import { extractErrorMessage } from './util.js'
import { commandForEntry } from './entry_command.js'

/** Thrown by command handlers for a clean exit-1 with a stderr message. Pass an array for a message of several lines: the stderr printer escapes each line on its own, so the breaks token-goat put between them survive while a newline inside a file-derived part stays escaped. */
export class CliError extends Error {
  readonly lines: readonly string[] | undefined
  /** The stderr label; a subclass whose line is a token-goat protocol line (`[tg] ...`) overrides it. */
  readonly prefix: string = 'token-goat: '
  /** True when a `--json` caller also gets `{ error }` on stdout, so its output still parses. */
  readonly jsonEnvelope: boolean = false
  constructor(message: string | readonly string[]) {
    super(typeof message === 'string' ? message : message.join('\n'))
    this.lines = typeof message === 'string' ? undefined : message
  }
}

// Module state is safe because no process runs two commands at once: hook_server.ts sets `busy` before it dispatches and answers a second request with a `busy` frame (the gates at lines 312 and 368), and batch_serve.ts runs requests one after another through `chain = chain.then(...)`; a CLI process runs one command.
let invocation: readonly string[] | null = null

/** Records the arguments `run` was handed, after the entry script. A command answered inside the hook server runs with that server's `process.argv`, so the arguments the reader typed are only here. */
export function setCliInvocation(argv: readonly string[]): void {
  invocation = argv.slice(2)
}

/** Forgets the recorded arguments when `run` ends, so a later reader in a process that outlives the command (the hook server, a batch server) falls back to its own arguments, not the last command's. */
export function clearCliInvocation(): void {
  invocation = null
}

/** The arguments of the command being run, after the entry script: what `run` recorded while it runs, else this process's own. */
export function cliInvocation(): readonly string[] {
  return invocation ?? process.argv.slice(2)
}

/** The stdout document a `--json` caller gets for a failure that asks for one (`jsonEnvelope`), else null. */
export function commandFailureJson(e: unknown): string | null {
  if (!(e instanceof CliError) || !e.jsonEnvelope) return null
  if (!cliInvocation().some((a) => a === '--json' || a === '-j')) return null
  return displaySafeJson({ error: e.message }, 0)
}

/** The stderr rendering of a command failure: one `token-goat:` line, then any further lines a CliError was built from. */
export function formatCommandError(e: unknown): string {
  const prefix = e instanceof CliError ? e.prefix : 'token-goat: '
  const text =
    e instanceof CliError && e.lines !== undefined ? e.lines.map(displaySafeText).join('\n') : displaySafeText(extractErrorMessage(e))
  return prefix + text + corruptionAdvice(e, text)
}

const SQLITE_CORRUPTION_DETAIL =
  /(?:database disk image is malformed|malformed database schema|file is not a database|file is encrypted or is not a database|invalid rootpage|btreeInitPage)/i

export function isSqliteCorruptionDetail(detail: string): boolean {
  return SQLITE_CORRUPTION_DETAIL.test(detail)
}

export function isSqliteCorruptionError(error: unknown): boolean {
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code ?? '').toUpperCase()
      : ''
  return (
    code === 'SQLITE_CORRUPT' ||
    code.startsWith('SQLITE_CORRUPT_') ||
    code === 'SQLITE_NOTADB' ||
    code.startsWith('SQLITE_NOTADB_') ||
    (code === 'ERR_SQLITE_ERROR' && isSqliteCorruptionDetail(extractErrorMessage(error)))
  )
}

/** The way out printed under a damaged-database error, unless the message already names it. */
function corruptionAdvice(e: unknown, text: string): string {
  if (text.includes('doctor --repair')) return ''
  if (!isSqliteCorruptionError(e) && !isSqliteCorruptionDetail(text)) return ''
  return `\nrun: ${commandForEntry('token-goat doctor --repair')}`
}

/** The one-line stderr error for a symbol-index search that failed on a database error, so a command prints a line and exits non-zero rather than a stack trace. */
export function formatIndexSearchFailure(err: unknown): string {
  return formatCommandError(new CliError(`The symbol index could not be searched: ${extractErrorMessage(err).split(/\r?\n/)[0]!.slice(0, 200)}`))
}

/** A failed git call's stderr as one `token-goat:` error opening `git <command> failed: `. git ends its message in a line break and follows a refused argument with its whole usage text, so the stderr is trimmed and cut at the `usage:` line; a missing repository, which git words differently per subcommand and wraps in that usage text, is said in one line. */
export function formatGitFailure(command: string, stderr: string): string {
  if (/not a git repository/i.test(stderr)) return formatCommandError(new CliError(`git ${command} failed: not a git repository`))
  const lines: string[] = []
  for (const line of stderr.trim().split(/\r?\n/)) {
    if (/^usage:/i.test(line.trimStart())) break
    lines.push(line.trimEnd())
  }
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  const [first, ...rest] = lines
  return formatCommandError(new CliError([`git ${command} failed: ${first ?? 'git printed no error message'}`, ...rest]))
}

/** commander's own parse failures ("error: unknown option '--x'", "error: missing required argument 'spec'", then any "(Did you mean ...?)" line) in the same rendering: its `error:` label gives way to the `token-goat:` one. Takes and returns commander's newline-terminated string. */
export function formatParseError(str: string): string {
  const lines = (str.endsWith('\n') ? str.slice(0, -1) : str).split('\n')
  if (lines[0]!.startsWith('error: ')) lines[0] = lines[0]!.slice('error: '.length)
  return formatCommandError(new CliError(lines)) + '\n'
}

/** The stderr rendering of a `{ text, code }` handler's non-zero result: the same `token-goat:` first line a thrown error gets, each line escaped on its own. A JSON body is a `--json` caller's machine-readable answer and passes through untouched, so it still parses. */
export function formatFailedResultText(text: string): string {
  return isJsonBody(text) ? text : formatCommandError(new CliError(text.split('\n')))
}

/** The same failure text with each line escaped on its own and no `token-goat:` label, for a surface that is not stderr: the MCP server hands it back as a tool result. A JSON body passes through untouched. */
export function displaySafeFailureText(text: string): string {
  return isJsonBody(text) ? text : text.split('\n').map(displaySafeText).join('\n')
}

function isJsonBody(text: string): boolean {
  const head = text.trimStart()[0]
  if (head !== '{' && head !== '[') return false
  try {
    JSON.parse(text)
    return true
  } catch {
    // Not JSON after all: an error message that happens to open with a bracket.
    return false
  }
}

/** A report command's failure, written where its caller looks: with `--json` the `body` goes to stdout, so the caller still gets a document that parses, and otherwise `message` is the one `token-goat:` error on stderr, never a report header on stdout. Sets exit code 1 either way. */
export function writeCommandFailure(json: boolean, body: Record<string, unknown>, message: string | readonly string[]): void {
  if (json) process.stdout.write(`${displaySafeJson(body, 0)}\n`)
  else process.stderr.write(formatCommandError(new CliError(message)) + '\n')
  process.exitCode = 1
}

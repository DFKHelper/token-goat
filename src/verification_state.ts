/** What the session has verified. The test, lint, typecheck and build commands a session ran are recorded as they finish (post-Bash and post-failure hooks), and {@link evaluateVerification} sets them against the session's own source edits to answer one question: were files edited after the last command that did not fail? The Stop advisory and the subagent report receipt both read this verdict, so neither keeps bookkeeping of its own. State is read for one session-state key (hook_registry.ts sessionStateKey), so a subagent is judged on its own commands and edits. */

import { isLintCommand } from './bash_output_cache.js'
import { detectHarness } from './bridges/registry.js'
import { isTestRunnerCommand } from './hints/lang_patterns.js'
import { languageHasFlag } from './language_specs.js'
import { detectLanguage } from './parser_types.js'
import { recordVerificationRun, type VerificationRun } from './session.js'
import { readSessionStateFile } from './session_store.js'
import { displaySafePath } from './paths.js'
import { redactSecrets } from './secret_redact.js'
import {
  isDocumentOnlyScriptCheckSegment,
  isScriptCheckSegment,
  launcherCarriedCheck,
} from './verification_commands.js'
import { readHeadCommit, repositoryRoot } from './git_hint.js'
import { createHash } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { canonicalize, foldPath, isInsideRoot } from './path_containment.js'
import { findProject, isUnderSystemTemp } from './project.js'

/** Build, typecheck and script wrappers that are not covered by the test-runner or lint predicates. Install and dependency commands are deliberately absent: they prove nothing about the edits. */
const OTHER_VERIFICATION_PATTERNS: ReadonlyArray<RegExp> = [
  /^(?:npx\s+)?tsc(?:\s|$)/i,
  /^(?:npm|pnpm|yarn)\s+(?:run(?:-script)?\s+)?(?:test|build|lint|typecheck|type-check|check|compile|verify)(?::[\w:-]+)?(?:\s|$)/i,
  /^cargo\s+(?:build|check|clippy|test)\b/i,
  /^go\s+(?:build|vet|test)\b/i,
  /^dotnet\s+(?:build|test)\b/i,
  /^(?:mypy|pyright)(?:\s|$)/i,
  /^python3?\s+-m\s+(?:mypy|pyright|ruff|pytest)\b/i,
]

const ENV_ASSIGNMENT_PREFIX = /^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/
// A lone `&` backgrounds what precedes it; `2>&1`, `&>log`, `>&2`, `|&` and `&&` are not that.
const COMMAND_SEPARATOR = /(&&|\|\||[;|\n]|(?<![>&|])&(?![>&]))/

/** A string that follows `-c` or `eval` is a script the shell runs, so its separators stay. */
const RUNS_ITS_ARGUMENT = /(?:\s-[A-Za-z]*c|\beval)\s+$/

/** The command with every character of a quoted string, a backslash-escaped character and a comment replaced by a space, same length; null when a quote never closes. A string the shell runs (after `-c` or `eval`, or holding a `$(` or backtick substitution) is left as typed. */
function maskQuotedText(command: string): string | null {
  const out = command.split('')
  let quote = ''
  let start = 0
  let runs = false
  for (let i = 0; i < command.length; i++) {
    const ch = command[i] as string
    if (quote !== '') {
      if (quote === '"' && ch === '\\' && i + 1 < command.length) {
        out[i] = out[i + 1] = ' '
        i++
        continue
      }
      out[i] = ' '
      if (ch === quote) {
        quote = ''
        const body = command.slice(start, i + 1)
        if (runs || (body.startsWith('"') && /\$\(|`/.test(body))) for (let j = start; j <= i; j++) out[j] = command[j] as string
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch
      start = i
      runs = RUNS_ITS_ARGUMENT.test(command.slice(0, i))
      out[i] = ' '
    } else if (ch === '\\' && i + 1 < command.length && command[i + 1] !== '\n') {
      out[i] = out[i + 1] = ' '
      i++
    } else if (ch === '#' && (i === 0 || /[\s;&|(]/.test(command[i - 1] as string))) {
      while (i < command.length && command[i] !== '\n') out[i++] = ' '
      i--
    }
  }
  if (quote === '') return out.join('')
  // An open string the shell runs keeps its separators (the closing quote may have been stripped as framing); any other open string is unclear, so nothing in it is split.
  if (!runs && !(quote === '"' && /\$\(|`/.test(command.slice(start)))) return null
  for (let j = start; j < command.length; j++) out[j] = command[j] as string
  return out.join('')
}

/** `command.split(COMMAND_SEPARATOR)` for separators outside quotes only: segments at even indexes, the separators between them at odd ones. A quote that never closes leaves the whole command as one segment, so nothing in it is read as a check. */
function splitCommand(command: string): string[] {
  const masked = maskQuotedText(command)
  if (masked === null) return [command]
  const parts: string[] = []
  let from = 0
  for (const match of masked.matchAll(new RegExp(COMMAND_SEPARATOR.source, 'g'))) {
    parts.push(command.slice(from, match.index), command.slice(match.index, match.index + match[0].length))
    from = match.index + match[0].length
  }
  parts.push(command.slice(from))
  return parts
}

function isRunnerCheck(trimmed: string): boolean {
  if (isTestRunnerCommand(trimmed) || isLintCommand(trimmed)) return true
  return OTHER_VERIFICATION_PATTERNS.some((re) => re.test(trimmed))
}

/** A segment that is a check itself: a runner or a checking script, not a launcher carrying one. */
function isDirectVerificationSegment(segment: string): boolean {
  const trimmed = segment.trim().replace(ENV_ASSIGNMENT_PREFIX, '')
  return trimmed !== '' && (isRunnerCheck(trimmed) || isScriptCheckSegment(trimmed))
}

function isVerificationSegment(segment: string): boolean {
  if (isDirectVerificationSegment(segment)) return true
  const trimmed = segment.trim().replace(ENV_ASSIGNMENT_PREFIX, '')
  return trimmed !== '' && launcherCarriedCheck(trimmed, isRunnerCheck) !== null
}

// An interpreter's inline code string (`python -c "..."`, `node -e '...'`) is program text, not a command line.
const INLINE_SWITCH = '(?:python3?|node|perl|ruby)(?:\\s+-[\\w-]+)*?\\s+(?:-c|-e|-E|-p|--eval|--print)'
const INLINE_SCRIPT_BODY = new RegExp(`\\b(${INLINE_SWITCH})(\\s+)("(?:[^"\\\\]|\\\\[\\s\\S])*"|'[^']*')`, 'g')

/** The command with each inline interpreter body emptied, so a check word inside one is not read as a run. */
function withoutInlineScriptBodies(command: string): string {
  return command.replace(INLINE_SCRIPT_BODY, "$1$2''")
}

/** The command as the verdict code reads it: no file-writing heredoc body, no inline interpreter body. */
function checkableText(typed: string): string {
  return withoutInlineScriptBodies(withoutSubshell(withoutFileHeredocBodies(typed)))
}

/** The command with one pair of parentheses around the whole of it removed: `(npm test)` runs the check and exits with its status. */
function withoutSubshell(command: string): string {
  const text = command.trim()
  const inner = text.slice(1, -1)
  return text.startsWith('(') && text.endsWith(')') && !/[()\n]/.test(inner) ? inner.trim() : command
}

/** True when any segment is a check itself rather than a launcher carrying one. */
function hasDirectCheck(command: string): boolean {
  return splitCommand(withoutInlineScriptBodies(command)).some(isDirectVerificationSegment)
}

/** True when any segment of `command` is a test, lint, typecheck or build invocation. */
export function isVerificationCommand(command: string): boolean {
  return splitCommand(withoutInlineScriptBodies(command)).some(isVerificationSegment)
}

/** The shell options a `set` statement turns on (true) or off (false); null when the statement is not made only of option switches. Handles `set -e`, `set -eu`, `set -o pipefail`, `set -eo pipefail`, `set -e -o pipefail` and `set +o errexit`. */
function parseSetStatement(statement: string): { pipefail?: boolean; errexit?: boolean } | null {
  const words = statement.trim().split(/\s+/)
  if (words[0] !== 'set' || words.length < 2) return null
  const options: { pipefail?: boolean; errexit?: boolean } = {}
  for (let i = 1; i < words.length; i++) {
    const word = words[i] as string
    if (!/^[-+][A-Za-z]+$/.test(word)) return null
    const on = word[0] === '-'
    if (word.includes('e')) options.errexit = on
    if (!word.includes('o')) continue
    const name = words[++i]
    if (name === undefined || !/^\w+$/.test(name)) return null
    if (name === 'pipefail') options.pipefail = on
    if (name === 'errexit') options.errexit = on
  }
  return options
}

/** The options in force at the first check: the last `set` statement before it wins, so `set -o pipefail; set +o pipefail; npm test | tail` runs with pipefail off. */
function shellOptionsBefore(parts: string[], first: number): { pipefail: boolean; errexit: boolean } {
  const state = { pipefail: false, errexit: false }
  parts.slice(0, Math.max(first, 0)).forEach((part, i) => {
    const statement = i % 2 === 0 ? parseSetStatement(part) : null
    if (statement !== null) Object.assign(state, statement)
  })
  return state
}

/** Later pipe stages that read their input to the end and exit 0 whatever it holds, so a pipefail status is still the check's own. Everything else is out: `grep` exits 1 on no match, `head` closes the pipe early (the check gets SIGPIPE), `sort -c` and `diff` compare, and a `tee` with a file can fail to write. */
const PIPE_STAGE_CANNOT_FAIL = /^(?:tail|cat|wc|tee)(?:\s+(?:-[A-Za-z]+|-\d+|\d+))*$/

/** A statement that exits 0 whatever happens: it only prints to the shell's own output, with no redirection or substitution. */
const INFALLIBLE_STATEMENT = /^(?:true|:|(?:echo|printf)(?:\s[^<>$`()]*)?)$/

/** Why a status is being read: a pass is judged on exit 0, a failure on a non-zero exit, and what makes a non-zero exit the check's own is wider than what makes a zero exit a pass. */
export type StatusPurpose = 'pass' | 'failure'

/** True when the exit status of `command` is the verdict of its checks: from the first check onward only `&&` joins what follows, no `||`, `;` or newline lets a later segment replace the status, a lone `&` backgrounds the check so nothing finished, and a pipe follows only under a `set -o pipefail` statement that comes before the check (not one in a comment, an `echo` or after it). `npm test 2>&1 | tail`, `npm test || true` and `npm test; echo done` all exit 0 whatever the check did, and a `||` just before the first check means it may not have run at all. For a `failure` the rule is: a non-zero exit is the check's when no statement that can fail runs after it on any path that reaches the end, and the check is certain to have run. So `a || npm test` qualifies (a non-zero exit means `a` failed and the check ran), a later `;` statement qualifies under `set -e` when it cannot fail ({@link INFALLIBLE_STATEMENT}) or is a check, and a later pipe stage qualifies only when it is in {@link PIPE_STAGE_CANNOT_FAIL}. */
export function exitStatusIsCheckVerdict(
  command: string,
  isCheck: (segment: string) => boolean = isVerificationSegment,
  purpose: StatusPurpose = 'pass',
): boolean {
  // A trailing separator ends the command with no segment after it.
  const parts = splitCommand(command.replace(/[;\s]+$/, ''))
  const first = parts.findIndex(isCheck)
  const failure = purpose === 'failure'
  const { pipefail, errexit } = shellOptionsBefore(parts, first)
  const allowed = ['&&', ...(pipefail ? ['|'] : []), ...(failure && errexit ? [';', '\n'] : [])]
  const laterOperandOk = (operand: string, separator: string): boolean => {
    if (!failure) return true
    const text = operand.trim().replace(/^&\s*/, '')
    if (separator === '|') return PIPE_STAGE_CANNOT_FAIL.test(text)
    if (separator === '&&') return true
    return isCheck(text) || INFALLIBLE_STATEMENT.test(text)
  }
  const afterFirst = parts.slice(first + 1)
  const orBefore = parts[first - 1] === '||'
  const laterOk = afterFirst.every((part, i) =>
    i % 2 === 1 ? laterOperandOk(part, afterFirst[i - 1] as string) : allowed.includes(part),
  )
  return first >= 0 && (failure || !orBefore) && laterOk
}

/** Claude Code delivers a failed call to a separate failure event, so a call that reaches the ordinary post-tool event without a status finished cleanly. Every other host reports failures through the same event, with a status only some of them carry; Copilot CLI is one: its failed shell command arrives as an ordinary event with the exit code in a text trailer (see extractExitCode). */
function successImpliedWithoutStatus(): boolean {
  return detectHarness() === 'claudecode'
}

const STORED_COMMAND_MAX_CHARS = 200

/** The check a launcher segment carries, else the segment: a launched check is stored and keyed as itself. */
function carriedOrSelf(segment: string): string {
  if (isScriptCheckSegment(segment)) return segment
  return launcherCarriedCheck(segment, isRunnerCheck) ?? segment
}

/** The command as the session blob keeps it: only the check segments, without their leading `NAME=value` assignments, whitespace collapsed, each cut down to what {@link allowListed} lets through, then capped. The rest of the line (`export GH_PAT=...`, `mysqldump -p...`, `sshpass -p ...`, a curl header) and every argument the allow-list does not know never reach disk or the model, whatever their spelling, which a list of secret shapes cannot promise. redactSecrets still runs last over what was kept, for a path-like word shaped like a known token. Two runs of one command must collapse to one entry, so this is also the identity. */
function storedCommand(command: string, isCheck: (segment: string) => boolean = isVerificationSegment): string {
  const checks = splitCommand(command)
    .filter((_part, i) => i % 2 === 0)
    .map((segment) => segment.trim())
    .filter(isCheck)
    .map((segment) => segment.replace(ENV_ASSIGNMENT_PREFIX, ''))
    .map(carriedOrSelf)

    .map((segment) => segment.replace(/\s+/g, ' '))
    .map((segment) => redactSecrets(allowListed(segment)).text)
  return checks.join('; ').slice(0, STORED_COMMAND_MAX_CHARS)
}

/** The runner and subcommand of a check, as {@link isVerificationSegment} recognises it (OTHER_VERIFICATION_PATTERNS above, lang_patterns.ts TEST_RUNNER_COMMAND_PATTERNS, bash_output_cache.ts lintCommand). Nothing after it is trusted by default. */
const CHECK_HEAD = /^(?:(?:npx\s+)?(?:jest|vitest(?:\s+(?:run|watch))?|eslint|tsc|mypy|pyright)|pytest|(?:uv\s+run\s+)?ruff(?:\s+(?:check|format))?|go\s+(?:test|build|vet)|cargo\s+(?:test|build|check|clippy)|dotnet\s+(?:build|test)|(?:npm|pnpm|yarn)\s+(?:run(?:-script)?\s+)?(?:test|build|lint|typecheck|type-check|check|compile|verify)(?::[\w:-]+)?|python3?\s+-m\s+(?:mypy|pyright|ruff|pytest)|python3?(?=\s+\S*\.py(?:\s|$)))(?=\s|$)/i
/** Switches that take no value: each is documented by a test, lint, typecheck or build runner (vitest, jest, pytest, tsc, cargo). A flag that takes a value is absent on purpose, since its name does not say whether the value is a secret. */
const SAFE_FLAGS: ReadonlySet<string> = new Set(['--', '--ci', '--run', '--watch', '--watch=false', '--watchAll=false', '--coverage', '--bail', '--verbose', '--silent', '--no-color', '--noEmit', '--passWithNoTests', '--release', '--locked', '--all-targets', '--self-test', '-x', '-q', '-v', '-vv'])
/** The values of `--reporter=` that name a built-in reporter; any other value could be anything. */
const SAFE_REPORTER = /^--reporter=(?:default|verbose|dot|basic|json|junit|tap|spec|min|list|agent)$/
const PATH_SHAPE = /^[\w./@~][\w./@:\\-]*$/
const PATH_EVIDENCE = /[/\\]|::|\.[A-Za-z]\w*$/
/** A drive letter at the start of a Windows path (`C:/x`, `C:\x`), the one place a single `:` belongs in a path word. */
const DRIVE_PREFIX = /^[A-Za-z]:[/\\]/
/** Three base64url segments, the first an encoded JSON header (`eyJ`): a bearer token spelled as a dotted name, which would otherwise pass for a file with an extension. */
const JWT_SHAPE = /^eyJ[\w-]*\.[\w-]+\.[\w-]*$/
/** Stands in the stored check for every word the allow-list dropped. */
const DROPPED_MARK = '…'

/** A bare path or test selector (`tests/a.test.ts`, `tests/test_x.py::test_y`): a word with a separator or an extension. `hunter2` alone is not one, and neither is a word with a single `:` outside a drive prefix or `::` (`user:hunter2@host/x`) or one shaped like a JWT. A positional file name is kept because it is what identifies the check; a secret spelled as a path with a separator or an extension is not something a runner is handed as a bare argument, and one that follows a flag is dropped by {@link allowListed}. */
function looksLikePathOrSelector(word: string): boolean {
  if (!PATH_SHAPE.test(word) || !PATH_EVIDENCE.test(word)) return false
  return !JWT_SHAPE.test(word) && !word.replace(DRIVE_PREFIX, '').replace(/::/g, '').includes(':')
}

/** Fail-closed allow-list over one check segment: the runner and subcommand, the switches in {@link SAFE_FLAGS}, a built-in `--reporter=` and path-like words survive; every other word is dropped and the loss is marked, so `npm test --foo hunter2` stores `npm test …`. A word that follows a dropped flag with no `=` may be that flag's value, so it is dropped even when it looks like a path (`-p a/b.c`). A deny-list of secret spellings cannot promise this: a value is not recognisable by its flag name, its position or its shape, which is why the mask that used to sit here is gone. */
function allowListed(segment: string): string {
  const headMatch = CHECK_HEAD.exec(segment)
  const head = headMatch?.[0] ?? /^[A-Za-z]+/.exec(segment)?.[0] ?? ''
  const kept = [head]
  let dropped = headMatch === null
  let afterDroppedFlag: boolean = false
  for (const word of segment.slice(head.length).split(' ')) {
    if (word === '') continue
    const safe: boolean = SAFE_FLAGS.has(word) || SAFE_REPORTER.test(word) || (!afterDroppedFlag && looksLikePathOrSelector(word))
    if (safe) kept.push(word)
    else dropped = true
    afterDroppedFlag = !safe && word.startsWith('-') && !word.includes('=')
  }
  if (dropped) kept.push(DROPPED_MARK)
  return kept.filter((w) => w !== '').join(' ')
}

/** A segment that counts as a check for a failing run: a verification segment, or a checking script run whose only arguments beyond the check are `.md` documents. */
function isFailureCheckSegment(segment: string): boolean {
  return isVerificationSegment(segment) || isDocumentOnlyScriptCheckSegment(segment.trim().replace(ENV_ASSIGNMENT_PREFIX, ''))
}

/** True when a call's only check is a checking script given `.md` documents as positionals (`python scripts/run_self_tests.py README.md`), with its exit status as the verdict. Such a call is recorded only as a failure: its documents are never check inputs, so a pass on them clears nothing. */
function isDocumentOnlyFailure(command: string): boolean {
  const bare = (part: string): string => part.trim().replace(ENV_ASSIGNMENT_PREFIX, '')
  const documentOnly = splitCommand(command)
    .some((part, i) => i % 2 === 0 && isDocumentOnlyScriptCheckSegment(bare(part)))
  return exitStatusIsCheckVerdict(command, isFailureCheckSegment, 'failure') && documentOnly
}

const HEREDOC_WORD = '(?:"[^"`()|;&<>]*"|\'[^\'`]*\'|[^\\s"\'`()|;&<>]+)'
// Allow-list: one `cat` or `tee` statement whose output goes only to a plain file, ending in its one heredoc.
const FILE_HEREDOC_OPENER = new RegExp(
  `(?:^|[;&]\\s*)(?:cat|tee(?:\\s+-a)?)(?:\\s+(?:>>?\\s*)?${HEREDOC_WORD})?` +
    `\\s+<<-?\\s*(['"]?)(\\w+)\\1(?:\\s*>>?\\s*${HEREDOC_WORD})?\\s*$`,
)
// Anything that could run or feed the body: substitution, pipe, a shell word, a `-c` string, `. file`.
const SHELL_FED_LINE =
  /[`()|]|<<<|\b(?:eval|source|exec|xargs|ba?sh|zsh|dash|ksh|python3?|node)\b|\s-c\b|(?:^|[;&]\s*)\.\s/

/** The text up to here is still inside a substitution or a quoted string, or its last line pipes on. */
function isOpenContext(before: string[]): boolean {
  const text = before.join('\n')
  const count = (ch: string): number => text.split(ch).length - 1
  const oddQuote = count('"') % 2 === 1 || count("'") % 2 === 1
  return count('(') > count(')') || oddQuote || /[|\\]\s*$/.test(before[before.length - 1] ?? '')
}

/** True when an unquoted `#` that starts a word begins a shell comment before the text at `end`. */
function hasCommentBefore(line: string, end: number): boolean {
  let quote = ''
  for (let i = 0; i < end; i++) {
    const ch = line[i] ?? ''
    if (quote !== '') {
      if (ch === quote) quote = ''
    } else if (ch === '"' || ch === "'") quote = ch
    else if (ch === '#' && (i === 0 || /[\s;&|(]/.test(line[i - 1] ?? ''))) return true
  }
  return false
}

/** The terminator of a file-only heredoc this line opens, else null; an opener in a comment opens none. */
function fileHeredocTerminator(line: string, before: string[]): string | null {
  if (SHELL_FED_LINE.test(line) || line.split('<<').length !== 2 || isOpenContext(before)) return null
  if (hasCommentBefore(line, line.indexOf('<<'))) return null
  return FILE_HEREDOC_OPENER.exec(line)?.[2] ?? null
}

/** The command minus file-writing heredoc bodies: quoting `vitest run` runs no check. Unsure keeps the body. */
function withoutFileHeredocBodies(command: string): string {
  return splitFileHeredocBodies(command).kept
}

/** The command with its file-writing heredoc bodies dropped, and those bodies' lines (terminator included) in order. */
function splitFileHeredocBodies(command: string): { kept: string; dropped: string[] } {
  const lines = command.split('\n')
  const kept: string[] = []
  const dropped: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    kept.push(line)
    const terminator = fileHeredocTerminator(line, kept.slice(0, -1))
    if (terminator === null) continue
    const end = lines.findIndex((later, j) => j > i && later.trim() === terminator)
    if (end < 0) continue
    dropped.push(...lines.slice(i + 1, end + 1))
    i = end
  }
  return { kept: kept.join('\n'), dropped }
}

/** The stored command with a short hash of the heredoc bodies dropped from it, so two runs fed different bodies are two records. Never the body text: bodies can hold secrets and the stored string must not grow with them. A command with no dropped body is returned unchanged, which is how a record from an older build compares. */
function withBodyFingerprint(stored: string, typed: string): string {
  const { dropped } = splitFileHeredocBodies(typed)
  if (dropped.length === 0 || stored === '') return stored
  return `${stored} [body ${createHash('sha256').update(dropped.join('\n')).digest('hex').slice(0, 8)}]`
}

/** Record a finished Bash call if it was a verification command. A background launch has not finished, so it is not a verdict, and neither is a call whose exit status something around the check decided ({@link exitStatusIsCheckVerdict}): that call is left unrecorded, so it neither clears the edits made since the last pass nor counts as a failure. An unknown status is not recorded as null here because evaluateVerification reads null as a pass. A failing document-only check is recorded too ({@link isDocumentOnlyFailure}). */
export function noteVerificationRun(
  typed: string,
  exitCode: number | null,
  runInBackground: boolean,
  cwd?: string,
  at: number = Date.now(),
): void {
  if (runInBackground) return
  const command = checkableText(typed)
  if (isVerificationCommand(command) && exitStatusIsCheckVerdict(withoutHeredocFraming(command))) {
    const status = exitCode ?? (successImpliedWithoutStatus() ? 0 : null)
    // A launcher-carried check may clear a failure by passing but never records one.
    if (status !== null && status !== 0 && !hasDirectCheck(command)) return
    recordVerificationRun(withBodyFingerprint(storedCommand(command), typed), status, at, headAt(cwd), rootAt(cwd))
    return
  }
  if (exitCode !== null && exitCode !== 0 && isDocumentOnlyFailure(command)) {
    const stored = withBodyFingerprint(storedCommand(command, isFailureCheckSegment), typed)
    recordVerificationRun(stored, exitCode, at, headAt(cwd), rootAt(cwd))
  }
}

/** The unit a command's result belongs to: the folder holding the nearest `.git` above where it ran (a repository is one unit, so a pass in one package covers the whole repository; a nested clone or submodule has its own `.git` and stays apart), else with no repository the nearest project marker above it, else the folder itself; undefined when no folder is known. A run keeps it so a pass in one project is never read as a pass in another. */
function rootAt(cwd: string | undefined): string | undefined {
  if (cwd === undefined) return undefined
  const found = repositoryRoot(cwd) ?? findProject(cwd)?.root ?? cwd
  // The key is the real path, so one project reached through a link, another letter case, a short Windows name or a system alias (/var for /private/var) is one project; a folder that cannot be resolved keeps the spelling it was found under.
  try {
    return canonicalize(realpathSync.native(found))
  } catch {
    return found
  }
}

/** The commit HEAD names in `cwd` now, or undefined when there is no cwd or it cannot be read. */
function headAt(cwd: string | undefined): string | undefined {
  return cwd === undefined ? undefined : (readHeadCommit(cwd) ?? undefined)
}

const HEREDOC_OPENER = /(?<!<)<<(?!<)-?\s*(['"]?)(\w+)\1/g
const TRAILING_CLOSERS = /(?:\n[ \t]*[)"']+)+$/
const EXIT_CODE_IN_ERROR =/^Exit code (\d+)/

/** Command minus each heredoc's terminator, and its body if the opener is a check (a shell's body stays). */
function withoutHeredocFraming(command: string): string {
  const lines = command.split('\n')
  const dropped = new Set<number>()
  let cursor = 0
  for (let i = 0; i < lines.length; i++) {
    if (dropped.has(i)) continue
    const line = lines[i] as string
    for (const opener of line.matchAll(HEREDOC_OPENER)) {
      const own = (splitCommand(line.slice(0, opener.index)).pop() ?? '')
        .trim()
        .replace(ENV_ASSIGNMENT_PREFIX, '')
      const end = lines.findIndex((text, j) => j > Math.max(i, cursor - 1) && text.trim() === opener[2])
      if (end < 0) continue
      dropped.add(end)
      cursor = end + 1
      if (isVerificationSegment(own)) for (let j = i + 1; j < end; j++) dropped.add(j)
    }
  }
  // Closing lines of a substitution or quote (`)`, `)"`, `"`) add no statement after a check ending the script.
  return lines.filter((_text, j) => !dropped.has(j)).join('\n').trimEnd().replace(TRAILING_CLOSERS, '')
}

const PLAIN_CD = /^cd\s+(?:--\s+)?[^\s;&|<>$`()]+$/

/** The directory a plain `cd` enters, resolved from `from`, or null when it cannot be shown to exist: a target `cd` expands (`-`, `~`, a glob, quotes, braces), a relative one with no known starting directory, or one that is not a directory. */
function enteredDirectory(from: string | undefined, operand: string): string | null {
  const target = operand.replace(/^cd\s+(?:--\s+)?/, '')
  if (target === '-' || target.startsWith('~') || /['"*?[\]{}]/.test(target)) return null
  const resolved = path.isAbsolute(target) ? target : from === undefined ? null : path.resolve(from, target)
  if (resolved === null) return null
  try {
    return statSync(resolved).isDirectory() ? resolved : null
  } catch {
    return null
  }
}

/** A `&&` chain (or a `set -e` list) blames its check only if the check is what ends it and the earlier operands are checks, a `cd` shown to have succeeded, a `set` or, under `set -e`, a statement that cannot fail. */
function andChainEndsInCheck(command: string, isCheck: (segment: string) => boolean, cwd?: string): boolean {
  const parts = splitCommand(command.replace(/[;\s]+$/, ''))
  const first = parts.findIndex(isCheck)
  const errexit = shellOptionsBefore(parts, first).errexit
  if (!parts.includes('&&') && !errexit) return true
  const operand = (i: number): string => (parts[i] as string).trim().replace(ENV_ASSIGNMENT_PREFIX, '')
  // Each plain cd is resolved in order, from the directory the earlier ones entered.
  const entered = new Map<number, boolean>()
  let here = cwd
  parts.forEach((_part, i) => {
    if (i % 2 === 1 || !PLAIN_CD.test(operand(i))) return
    const dir = enteredDirectory(here, operand(i))
    entered.set(i, dir !== null)
    if (dir !== null) here = dir
  })
  const lenient = (i: number): boolean => {
    const next = parts[i + 1]
    if (entered.has(i)) return entered.get(i) === true || (!errexit && (next === ';' || next === '\n'))
    return parseSetStatement(operand(i)) !== null
  }
  if (errexit) {
    return parts.every((part, i) => {
      if (i % 2 === 1) return true
      if (i === first) return true
      if (i > first) return parts[i - 1] === '|' || isCheck(part) || INFALLIBLE_STATEMENT.test(operand(i))
      return parts[i + 1] === '||' || lenient(i) || INFALLIBLE_STATEMENT.test(operand(i))
    })
  }
  if (!isCheck(parts[parts.length - 1] as string)) return false
  return parts.every((part, i) => {
    if (i === parts.length - 1) return true
    if (i % 2 === 0) return isCheck(part) || lenient(i)
    return part === '&&' || (lenient(i - 1) && (part === ';' || part === '\n'))
  })
}

/** Record a Bash call that failed, from the failure event's error text (Claude Code opens it with `Exit code N`; the status is 1 when the text carries none). An interrupt has no verdict. */
export function noteFailedVerificationRun(
  typed: string,
  errorText: string,
  isInterrupt: boolean,
  cwd?: string,
  at: number = Date.now(),
  runDir?: string,
): void {
  const command = checkableText(typed)
  // Same rule as the pass path; when the status cannot be told to belong to a check, nothing is recorded.
  const isVerdict =
    hasDirectCheck(command) &&
    exitStatusIsCheckVerdict(withoutHeredocFraming(command), isDirectVerificationSegment, 'failure') &&
    andChainEndsInCheck(withoutHeredocFraming(command), isDirectVerificationSegment, cwd)
  if (isInterrupt || !(isVerdict || isDocumentOnlyFailure(command))) return
  const status = EXIT_CODE_IN_ERROR.exec(errorText)
  const exitCode = status !== null && Number(status[1]) !== 0 ? Number(status[1]) : 1
  const stored = withBodyFingerprint(storedCommand(command, isFailureCheckSegment), typed)
  recordVerificationRun(stored, exitCode, at, headAt(runDir ?? cwd), rootAt(runDir ?? cwd))
}

export interface VerificationState {
  /** Latest verdict per verification command, oldest first. */
  readonly runs: readonly VerificationRun[]
  /** The most recent run of any verification command. */
  readonly latestRun?: VerificationRun
  /** True when that most recent run failed. */
  readonly failingUnresolved: boolean
  /** Source files this session edited, by display name. */
  readonly editedFiles: readonly string[]
  /** True when the session recorded an edit to any file at all, source or not. */
  readonly editedAnyFile: boolean
  /** Source files edited after the last run that did not fail (all of them when no such run exists). */
  readonly editedSinceLastPass: readonly string[]
}

/** Which edits a verdict is about. */
export interface VerificationScope {
  /** The session's project root. An edit inside it always needs a check; one outside it is dismissed only when it sits under the OS temp dir (throwaway probes, the harness scratchpad), and a sibling package, another repo or a sibling worktree still counts. Absent, only an edit under the OS temp dir is dismissed. */
  readonly projectRoot?: string
  /** The session's cwd (null: none known). When set, a failed run counts only while HEAD there is unchanged. */
  readonly cwd?: string | null
}

/** The project root a session working in `cwd` is judged against: the nearest project marker above it, else `cwd` itself. */
export function verificationScopeFor(cwd: string | undefined): VerificationScope {
  if (cwd === undefined) return { cwd: null }
  return { projectRoot: findProject(cwd)?.root ?? cwd, cwd }
}

/** Whether an edit needs a project check. One inside the session's project root always does, even a project that itself lives under the OS temp dir. Outside the root it is dismissed only when it is under the OS temp dir: a sibling package, another repo or a sibling worktree is still work nothing verified. With no root known, the same temp-dir test alone decides. A path that cannot be judged stays in scope. Both tests also follow links, so a link or junction under the temp dir that leads into the project is a project edit, and a path whose links cannot be resolved is not dismissed. */
function inScope(filePath: string, scope: VerificationScope): boolean {
  try {
    if (scope.projectRoot !== undefined) {
      const root = foldPath(canonicalize(scope.projectRoot))
      const target = foldPath(canonicalize(filePath))
      if (target === root || target.startsWith(root.endsWith('/') ? root : `${root}/`)) return true
      if (isInsideRoot(filePath, scope.projectRoot)) return true
    }
    return !(isUnderSystemTemp(filePath) && isInsideRoot(filePath, os.tmpdir()))
  } catch {
    return true
  }
}

/** With a session cwd, a failed run stands only while HEAD there is the stored one; no evidence expires it. */
function failureIsCurrent(run: VerificationRun, scope: VerificationScope | undefined): boolean {
  if (scope?.cwd === undefined) return true
  // A run that kept its project root is judged against HEAD there, so a session back in another project does not expire it. A session cwd whose HEAD cannot be read is no evidence either way, so the failure stands only where the cwd names a repository.
  const where = typeof run.root === 'string' && scope.cwd !== null && readHeadCommit(scope.cwd) !== null ? run.root : scope.cwd
  const now = where === null ? null : readHeadCommit(where)
  return run.head !== undefined && now !== null && run.head === now
}

/** Whether a run's pass covers an edited file: a run from an older build has no root and covers every file, as before; one with a root covers the files inside it. A path that cannot be judged is covered, which is the old behaviour. */
function runCoversFile(run: VerificationRun, filePath: string): boolean {
  if (typeof run.root !== 'string') return true
  try {
    const root = foldPath(canonicalize(run.root))
    const target = foldPath(canonicalize(filePath))
    const inside = target === root || target.startsWith(root.endsWith('/') ? root : `${root}/`) || isInsideRoot(filePath, run.root)
    if (!inside) return false
    // A nested clone or submodule under the run's repository is another unit: a pass of the outer one does not cover a file whose own repository sits deeper.
    const own = repositoryRoot(path.dirname(filePath))
    if (own === null) return true
    const ownFolded = foldPath(canonicalize(own))
    return ownFolded === root || !ownFolded.startsWith(root.endsWith('/') ? root : `${root}/`)
  } catch {
    return true
  }
}

const BODY_MARK = / \[body [0-9a-f]{8}\]$/

/** The failed run a pass of the same check with another heredoc body must not clear: both records carry a body mark and the marks differ. A record without a mark compares as before. */
function failureOfOtherBody(
  runs: readonly VerificationRun[],
  latest: VerificationRun,
): VerificationRun | undefined {
  if (!BODY_MARK.test(latest.command) || (latest.exitCode !== null && latest.exitCode !== 0)) return undefined
  const base = latest.command.replace(BODY_MARK, '')
  return runs.find(
    (run) =>
      run.exitCode !== null &&
      run.exitCode !== 0 &&
      run.command !== latest.command &&
      BODY_MARK.test(run.command) &&
      run.command.replace(BODY_MARK, '') === base,
  )
}

/** The verification verdict for one session-state key. An unreadable or absent state is an empty verdict, which never claims an edit. Without a `scope` every source edit counts, which is how the subagent report receipt reads it; the Stop advisory passes the session scope ({@link verificationScopeFor}). */
export function evaluateVerification(stateKey: string, scope?: VerificationScope): VerificationState {
  const state = readSessionStateFile(stateKey)
  const runs = state?.verificationRuns ?? []
  const newest = (list: readonly VerificationRun[]): VerificationRun | undefined => list.reduce<VerificationRun | undefined>((latest, run) => (latest === undefined || run.at >= latest.at ? run : latest), undefined)
  // Each project root is judged by its own latest run, so a pass in one project never hides a failure in another; runs from an older build, which carry no root, form one group of their own.
  const groups = new Map<string, VerificationRun[]>()
  for (const run of runs) groups.set(run.root ?? '', [...(groups.get(run.root ?? '') ?? []), run])
  const judgedByGroup = [...groups.values()].flatMap((group) => {
    const latest = newest(group)
    const judgedRun = latest === undefined ? undefined : (failureOfOtherBody(group, latest) ?? latest)
    return judgedRun === undefined ? [] : [judgedRun]
  })
  const failedRuns = judgedByGroup.filter((run) => run.exitCode !== null && run.exitCode !== 0 && failureIsCurrent(run, scope))
  const judged = newest(failedRuns) ?? newest(judgedByGroup)
  const latestFailed = failedRuns.length > 0
  // Codex sends no status, so there a run without one is unknown: it is no pass and no failure.
  const unknownIsPass = detectHarness() !== 'codex'
  const passes = runs.filter((run) => run.exitCode === 0 || (run.exitCode === null && unknownIsPass))
  const lastPassAtFor = (filePath: string): number => passes.reduce((at, run) => (runCoversFile(run, filePath) ? Math.max(at, run.at) : at), -1)
  const edited = (state?.files ?? []).filter((f) => f.wasEdited && f.lastEditedAt !== undefined && languageHasFlag(detectLanguage(f.path), 'sourceHints') && (scope === undefined || inScope(f.path, scope)))
  const names = (files: typeof edited): string[] => [...new Set(files.map((f) => displaySafePath(f.path.split(/[/\\]/).pop() ?? f.path)))].sort()
  return {
    runs,
    ...(judged !== undefined ? { latestRun: judged } : {}),
    failingUnresolved: latestFailed,
    editedFiles: names(edited),
    editedAnyFile: (state?.files ?? []).some((f) => f.wasEdited),
    editedSinceLastPass: names(edited.filter((f) => (f.lastEditedAt ?? 0) > lastPassAtFor(f.path))),
  }
}

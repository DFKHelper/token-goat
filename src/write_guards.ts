/** Content checks behind the Write/Edit pre-hook (hooks_write.ts): syntax, safety, and partial-view guards. No file or session state is read here; Python source is parsed with the standard-library AST over stdin. */

import { spawnSync } from 'node:child_process'
import * as os from 'node:os'
import * as path from 'node:path'

import type * as tsType from 'typescript'
import { loadTs } from './ts_compiler.js'
import { splitLines } from './line_diff.js'
import { displaySafePath } from './paths.js'
import { echoedValue, fencedCommand, fileSubject, quotedArg } from './hint_suggestion_guard.js'
import { runGit, safeSlice } from './util.js'
import { jsonc } from './jsonc_text.js'
import { spanEnd } from './hooks_bash_commands.js'
import { isRoot } from './unbounded_walk_root.js'
import type { ParseError } from 'jsonc-parser'

const ELLIPSIS = String.raw`(?:\.{3}|…)`
const COMMENT_LEAD = String.raw`(?:/{2,}|#+|/\*+|\*+|<!--|--|;+|%+|"""|''')`
const COMMENT_CLOSE = String.raw`(?:\*+/|-->|"""|''')`
const KEYWORD = String.raw`(?:rest|remainder|remaining|existing|unchanged|omitted|truncated|previous|same as|other)`
const SUBJECT = String.raw`(?:rest of (?:the )?(?:file|code|content|function|class|module|implementation|method)|existing (?:code|content|implementation)|remaining (?:code|content|lines|implementation)|previous (?:code|content))`
// The subjects that name what is still to be filled in. They read as a stub with a location word after them (`// rest of file here`), where `existing code` or `previous content` stays prose.
const REST_SUBJECT = String.raw`(?:rest of (?:the )?(?:file|code|content|function|class|module|implementation|method)|remaining (?:code|content|lines|implementation))`
const TRAILER = String.raw`(?:(?:is |remains |stays |goes )?(?:unchanged|here|omitted|as[- ]is|the same|same as before|as before|above|below))`

const MAX_ELISION_LINE_CHARS = 120

const LEADING_COMMENT = new RegExp(`^${COMMENT_LEAD}`)
const TRAILING_COMMENT = new RegExp(`${COMMENT_CLOSE}$`)
const ANY_ELLIPSIS = new RegExp(ELLIPSIS, 'g')
const HAS_ELLIPSIS = new RegExp(ELLIPSIS)
const STARTS_WITH_ELLIPSIS = new RegExp(`^${ELLIPSIS}`)
const ENDS_WITH_ELLIPSIS = new RegExp(`${ELLIPSIS}$`)
const LEAD_THEN_TRAILER = new RegExp(`^(?:keep )?(?:the )?${KEYWORD}(?: \\S+){0,4}? (?:unchanged|here|omitted|truncated|as[- ]is|the same|as before|above|below)$`, 'i')
const WRAPPED_MARKER = new RegExp(`^(?:the )?${KEYWORD}(?: \\S+){0,3}$`, 'i')
const SUBJECT_ONLY = new RegExp(`^${SUBJECT}(?: ${TRAILER})?$`, 'i')
// Without an ellipsis a subject alone (`// existing code`, `/* remaining content */`) is an ordinary comment, so a qualifier that says the text was left out has to follow it.
const SUBJECT_QUALIFIED = new RegExp(`^${SUBJECT} (?:(?:is |are |remains? |stays? )?(?:unchanged|omitted|truncated|not shown|as[- ]is|as before|same as before)|(?:remains?|stays?|is|are) (?:the )?same)$`, 'i')
// A rest-of or remaining subject followed by a place word (`// rest of the code goes here`, `// remaining code below`), or the bare `rest of implementation` stub, which has no prose reading.
const REST_PLACED = new RegExp(`^(?:${REST_SUBJECT} (?:(?:goes |is |comes )?(?:here|above|below)|follows)|rest of (?:the )?implementation)$`, 'i')
// With an ellipsis the qualifier alone is enough: `// ... same as before`, `// ... 40 more lines omitted`.
const ELLIPSIS_QUALIFIER = new RegExp(`^(?:(?:the )?(?:same as before|as before|unchanged|omitted|truncated|not shown)|\\d+ (?:more )?\\S+ (?:omitted|truncated|not shown|unchanged|hidden|elided))$`, 'i')
const BRACKET_NOTE = new RegExp(`^(?:truncated|omitted|content (?:truncated|omitted)|(?:remaining|rest of)[^\\]]{0,60}(?:omitted|truncated|unchanged)|\\d+ (?:more )?lines? (?:omitted|truncated|folded))$`, 'i')
const FOLD_MARKER = new RegExp(`^${ELLIPSIS}\\s*\\d+\\s+(?:more\\s+)?lines?\\b.*\\bfolded\\b`, 'i')
const TOKEN_GOAT_NOTICE = /^\[token-goat[: ].{0,200}\]$/

/** The text with every ellipsis taken out and runs of whitespace folded to one space, so a pattern can name its words with a single space between them. */
function spaced(text: string): string {
  return text.replace(ANY_ELLIPSIS, ' ').replace(/\s+/g, ' ').trim()
}

/** Lines that say "something was left out here" instead of being the thing: a comment led by an ellipsis and an elision word, a comment that is only "rest of file" / "existing code" (with an optional "unchanged"-style tail), a bracketed `[truncated]` note, a bare `... rest of` line, and token-goat's own fold and notice markers, which a model copying a folded Read into a Write would carry along. Each form is anchored to the whole line and the line length is capped, so a comment that merely uses the words ("existing code path handles X") is not one. */
function isElisionLine(trimmed: string): boolean {
  if (trimmed === '' || trimmed.length > MAX_ELISION_LINE_CHARS) return false
  if (TOKEN_GOAT_NOTICE.test(trimmed) || FOLD_MARKER.test(trimmed)) return true
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) return BRACKET_NOTE.test(spaced(trimmed.slice(1, -1)))
  const led = LEADING_COMMENT.test(trimmed)
  if (!led && !STARTS_WITH_ELLIPSIS.test(trimmed)) return false
  const body = led ? trimmed.replace(LEADING_COMMENT, '').replace(TRAILING_COMMENT, '').trim() : trimmed
  const payload = spaced(body).replace(/^[([](.*)[)\]]$/, '$1').trim()
  const hasEllipsis = HAS_ELLIPSIS.test(body)
  if (!hasEllipsis) return SUBJECT_QUALIFIED.test(payload) || REST_PLACED.test(payload)
  if (SUBJECT_ONLY.test(payload) || ELLIPSIS_QUALIFIER.test(payload)) return true
  return LEAD_THEN_TRAILER.test(payload) || (STARTS_WITH_ELLIPSIS.test(body) && ENDS_WITH_ELLIPSIS.test(body) && WRAPPED_MARKER.test(payload))
}

/** The first placeholder line of `newText` whose trimmed text occurs nowhere in `knownText` (the file as it is now, plus an Edit's old_string), or null. A marker the file already carries is the file's own content, not something the model substituted. */
export function findNewElisionLine(newText: string, knownText: string | (() => string)): string | null {
  let known: Set<string> | undefined
  for (const raw of splitLines(newText)) {
    const trimmed = raw.trim()
    if (!isElisionLine(trimmed)) continue
    known ??= new Set(splitLines(typeof knownText === 'function' ? knownText() : knownText).map((l) => l.trim()))
    if (!known.has(trimmed)) return trimmed
  }
  return null
}

/** The lines an `apply_patch` patch adds, per file, in order. V4A marks an added line with a leading `+`, a file with a `*** Add File:` / `*** Update File:` header; a moved file is attributed to its new path. */
export function patchAddedLines(patch: string): Array<{ path: string; added: string[] }> {
  const files: Array<{ path: string; added: string[] }> = []
  let current: { path: string; added: string[] } | undefined
  for (const line of patch.split(/\r\n|\r|\n/)) {
    const header = /^\*\*\* (?:Add|Update) File: (.+)$/.exec(line)
    const moved = /^\*\*\* Move to: (.+)$/.exec(line)
    if (header !== null) {
      current = { path: header[1]!.trim(), added: [] }
      files.push(current)
    } else if (moved !== null && current !== undefined) {
      current.path = moved[1]!.trim()
    } else if (line.startsWith('*** ')) {
      current = undefined
    } else if (current !== undefined && line.startsWith('+')) {
      current.added.push(line.slice(1))
    }
  }
  return files
}

/** Longest stretch of old or new lines, after the shared head and tail, that {@link removedLineIndexes} will compare line by line. */
export const MAX_DIFF_SPAN = 2000

/** The 0-based indexes of `oldLines` that a rewrite into `newLines` removes: every old line outside one longest common subsequence. Walks back through one bit per table cell, so the table stays small; a stretch longer than MAX_DIFF_SPAN on either side is not compared and counts every old line in it as removed, which only makes the blind-drop guard speak where it might have passed; a shared head and tail are matched off first, which is nearly all of a small edit. */
export function removedLineIndexes(oldLines: string[], newLines: string[]): number[] {
  let head = 0
  while (head < oldLines.length && head < newLines.length && oldLines[head] === newLines[head]) head++
  let tail = 0
  while (tail < oldLines.length - head && tail < newLines.length - head && oldLines[oldLines.length - 1 - tail] === newLines[newLines.length - 1 - tail]) tail++
  const n = oldLines.length - head - tail
  const m = newLines.length - head - tail
  const removed: number[] = []
  if (m === 0 || n > MAX_DIFF_SPAN || m > MAX_DIFF_SPAN) {
    for (let i = 0; i < n; i++) removed.push(head + i)
    return removed
  }
  const width = m + 1
  // Two rolling rows carry the lengths; the walk back needs only, per mismatching cell, whether the cell to its left held at least as much as the one above, so that is kept as one bit per cell (0.5 MB at the 2000 x 2000 bound, where the full Uint16 table was 8 MB).
  const goesLeft = new Uint8Array(Math.ceil(((n + 1) * width) / 8))
  let above = new Uint16Array(width)
  let row = new Uint16Array(width)
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      if (oldLines[head + i - 1] === newLines[head + j - 1]) {
        row[j] = (above[j - 1] ?? 0) + 1
      } else {
        const left = row[j - 1] ?? 0
        const up = above[j] ?? 0
        row[j] = Math.max(left, up)
        if (left >= up) goesLeft[(i * width + j) >> 3]! |= 1 << ((i * width + j) & 7)
      }
    }
    ;[above, row] = [row, above]
  }
  let i = n
  let j = m
  while (i > 0) {
    if (j > 0 && oldLines[head + i - 1] === newLines[head + j - 1]) {
      i--
      j--
    } else if (j > 0 && ((goesLeft[(i * width + j) >> 3] ?? 0) & (1 << ((i * width + j) & 7))) !== 0) {
      j--
    } else {
      removed.push(head + i - 1)
      i--
    }
  }
  return removed.reverse()
}

/** Inclusive 1-based line runs of `oldLines` that a rewrite into `newLines` removes and that fall outside every served range. Empty when nothing unseen is removed. */
export function unseenRemovedRuns(oldLines: string[], newLines: string[], served: ReadonlyArray<readonly [number, number]>): Array<[number, number]> {
  const unseen = removedLineIndexes(oldLines, newLines)
    .map((i) => i + 1)
    .filter((line) => !served.some(([s, e]) => line >= s && line <= e))
  const runs: Array<[number, number]> = []
  for (const line of unseen) {
    const last = runs[runs.length - 1]
    if (last !== undefined && last[1] === line - 1) last[1] = line
    else runs.push([line, line])
  }
  return runs
}

/** Lines of unseen content a Write must drop before the guard speaks; below it the rewrite is a normal edit of a partly read file. */
export const BLIND_DROP_MIN_LINES = 5

export function countRunLines(runs: ReadonlyArray<readonly [number, number]>): number {
  return runs.reduce((sum, [s, e]) => sum + (e - s + 1), 0)
}

const ELISION_ADVICE = 'Write the real content, or change only the part you mean to with `Edit` or `token-goat replace`. If this exact text is intended, repeat the identical call and it goes through.'

export function placeholderMessage(line: string): string {
  const shown = echoedValue(line.length > 100 ? safeSlice(line, 100) + '...' : line)
  return `This call writes a placeholder line (${shown}) that is not in the file now. Written as it stands, that line replaces whatever it stands for. ${ELISION_ADVICE}`
}

/** How many flagged lines {@link placeholdersMessage} quotes before it counts the rest. */
const MAX_QUOTED_PLACEHOLDERS = 3

/** The message for one call that carries a placeholder in several edits: the first few lines quoted, each display-safe, and a count of the rest. One line is worded as {@link placeholderMessage} words it. */
export function placeholdersMessage(found: readonly string[]): string {
  if (found.length === 1) return placeholderMessage(found[0]!)
  const quoted = found.slice(0, MAX_QUOTED_PLACEHOLDERS).map((line) => echoedValue(line.length > 100 ? safeSlice(line, 100) + '...' : line))
  const more = found.length > quoted.length ? ` and ${found.length - quoted.length} more` : ''
  return `This call writes ${found.length} placeholder lines (${quoted.join(', ')}${more}) that are not in the files now. Written as they stand, each replaces whatever it stands for. ${ELISION_ADVICE}`
}

export function blindDropMessage(filePath: string, runs: ReadonlyArray<readonly [number, number]>): string {
  const total = countRunLines(runs)
  const named = [...runs].sort((a, b) => (b[1] - b[0]) - (a[1] - a[0])).slice(0, 3).sort((a, b) => a[0] - b[0])
  const shownPath = displaySafePath(filePath)
  const commands = named.map(([s, e]) => fencedCommand('token-goat read ' + quotedArg(`${shownPath}@${s}-${e}`)))
  return `This Write would delete ${total} lines of ${fileSubject(commands.join(' '), shownPath, filePath)} that this session never read in full (lines ${named.map(([s, e]) => (s === e ? String(s) : `${s}-${e}`)).join(', ')}). ` +
    `Read them first with ${commands.join(' or ')}, or change only what you mean to with \`Edit\` or \`token-goat replace\`. If dropping them is intended, repeat the identical call and it goes through.`
}

export interface SyntaxIssue {
  line: number
  column: number
  token: string
  message: string
}

function positionAtOffset(content: string, offset: number): { line: number; column: number } {
  const before = content.slice(0, Math.max(0, Math.min(offset, content.length)))
  const lines = before.split(/\r\n|\r|\n/)
  return { line: lines.length, column: lines[lines.length - 1]!.length + 1 }
}

function tokenAtOffset(content: string, offset: number, length = 1): string {
  let start = Math.max(0, Math.min(offset, content.length))
  while (start < content.length && /\s/u.test(content[start]!)) start++
  if (start >= content.length) return '<eof>'
  return content.slice(start, start + Math.max(1, length)).trim() || content[start]!
}

function syntaxIssueAt(content: string, offset: number, message: string, length?: number): SyntaxIssue {
  const position = positionAtOffset(content, offset)
  return {
    ...position,
    token: tokenAtOffset(content, offset, length),
    message,
  }
}

/** Config files tooling reads as JSONC, where comments and trailing commas are valid (jsonc_text.ts header). */
function allowsJsonComments(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/')
  const base = normalized.slice(normalized.lastIndexOf('/') + 1)
  return /^(?:tsconfig|jsconfig)(?:\.[^/]+)?\.json$/i.test(base) ||
    /^devcontainer\.json$/i.test(base) ||
    /(?:^|\/)\.vscode\/[^/]+\.json$/i.test(normalized)
}

function parsesAsJsonc(content: string): boolean {
  const errors: ParseError[] = []
  jsonc().parse(content, errors, { allowTrailingComma: true, disallowComments: false, allowEmptyContent: true })
  return errors.length === 0
}

function jsonSyntaxIssue(filePath: string, content: string): SyntaxIssue | null {
  if (content.trim() === '') return null
  if (allowsJsonComments(filePath) && parsesAsJsonc(content)) return null
  try {
    JSON.parse(content)
    return null
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Invalid JSON'
    const ts = loadTs()
    if (ts !== null) {
      const sourceFile = ts.parseJsonText('input.json', content)
      const diagnostic = (sourceFile as tsType.JsonSourceFile & {
        parseDiagnostics?: readonly tsType.Diagnostic[]
      }).parseDiagnostics?.[0]
      if (diagnostic !== undefined) {
        return syntaxIssueAt(
          content,
          diagnostic.start ?? content.length,
          ts.flattenDiagnosticMessageText(diagnostic.messageText, ' '),
          diagnostic.length,
        )
      }
    }
    const position = /\bposition\s+(\d+)\b/i.exec(message)
    const lineColumn = /\bline\s+(\d+)\s+column\s+(\d+)\b/i.exec(message)
    let offset = content.length
    if (position !== null) {
      offset = Number(position[1])
    } else if (lineColumn !== null) {
      const targetLine = Number(lineColumn[1])
      const targetColumn = Number(lineColumn[2])
      const lines = content.split(/\r\n|\r|\n/)
      offset = 0
      for (let i = 0; i < targetLine - 1 && i < lines.length; i++) offset += lines[i]!.length + 1
      offset += targetColumn - 1
    }
    return syntaxIssueAt(content, offset, message)
  }
}

const PYTHON_AST_SCRIPT = [
  'import ast, json, sys',
  'try:',
  '    ast.parse(sys.stdin.buffer.read().decode("utf-8-sig"))',
  'except SyntaxError as error:',
  '    text = error.text or ""',
  '    column = error.offset or 1',
  '    token = text[column - 1] if column <= len(text) else "<eof>"',
  '    print(json.dumps({"line": error.lineno or 1, "column": column, "token": token, "message": error.msg, "version": ".".join(map(str, sys.version_info[:3]))}))',
  '    raise SystemExit(1)',
].join('\n')

/** The time the whole Python check may take, however many interpreters it asks. */
const PYTHON_CHECK_TIMEOUT_MS = 5000

/** How many interpreters that report an error are asked before the write is refused. */
const PYTHON_REPORTS_READ = 2

function pythonSyntaxIssue(content: string): SyntaxIssue | null {
  const commands = process.platform === 'win32' ? ['python', 'python3', 'py'] : ['python3', 'python']
  const deadline = Date.now() + PYTHON_CHECK_TIMEOUT_MS
  const reported: Array<{ issue: SyntaxIssue; version: string }> = []
  for (const command of commands) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) return null
    // win32 resolves a bare python name in the cwd first: run the check from a neutral directory
    const result = spawnSync(command, ['-I', '-c', PYTHON_AST_SCRIPT], {
      cwd: os.tmpdir(),
      encoding: 'utf8',
      input: content,
      maxBuffer: 1024 * 1024,
      timeout: remaining,
      killSignal: 'SIGKILL',
      windowsHide: true,
    })
    if (result.error !== undefined) {
      if ((result.error as NodeJS.ErrnoException).code === 'ENOENT') continue
      return null
    }
    if (result.status === 0) return null
    try {
      const issue = JSON.parse(result.stdout.trim()) as Partial<SyntaxIssue> & { version?: unknown }
      if (
        typeof issue.line === 'number' &&
        typeof issue.column === 'number' &&
        typeof issue.token === 'string' &&
        typeof issue.message === 'string'
      ) {
        reported.push({ issue: issue as SyntaxIssue, version: typeof issue.version === 'string' ? issue.version : 'of unknown version' })
        if (reported.length >= PYTHON_REPORTS_READ) break
      }
    } catch {
      // Try the next interpreter when the executable is a launcher with incompatible arguments.
    }
  }
  const first = reported[0]
  if (first === undefined) return null
  // Syntax newer than the interpreter is an error to that interpreter alone: the refusal names each Python that reported it.
  const named = reported.map((entry) => `Python ${entry.version}`).join(' and ')
  const verb = reported.length > 1 ? 'both report' : 'reports'
  return { ...first.issue, message: `${first.issue.message} (${named} on PATH ${verb} it; syntax newer than that Python lands here too, so check the file with the Python it targets before changing the line)` }
}

/** Return the first immediate syntax error for a supported source extension. */
export function findSyntaxError(filePath: string, content: string): SyntaxIssue | null {
  const extension = path.extname(filePath).toLowerCase()
  if (extension === '.json') return jsonSyntaxIssue(filePath, content)
  if (extension === '.py') return pythonSyntaxIssue(content)
  const javascript = ['.js', '.jsx', '.mjs', '.cjs'].includes(extension)
  const typescript = ['.ts', '.tsx', '.mts', '.cts'].includes(extension)
  if (!javascript && !typescript) return null

  const ts = loadTs()
  if (ts === null) return null
  const scriptKind = extension === '.tsx'
    ? ts.ScriptKind.TSX
    : extension === '.jsx'
      ? ts.ScriptKind.JSX
      : javascript
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS
  const sourceFile = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, scriptKind)
  const diagnostics = (sourceFile as tsType.SourceFile & {
    parseDiagnostics?: readonly tsType.Diagnostic[]
  }).parseDiagnostics
  const diagnostic = diagnostics?.find((entry) => entry.category === ts.DiagnosticCategory.Error)
  if (diagnostic === undefined) return null
  const offset = diagnostic.start ?? content.length
  return syntaxIssueAt(
    content,
    offset,
    ts.flattenDiagnosticMessageText(diagnostic.messageText, ' '),
    diagnostic.length,
  )
}

export interface SafetyViolation {
  rule: string
  line: number
  column: number
  token: string
  message: string
  /** Set when an identical retry may pass: a model name in prose, never an attribution trailer. */
  retryPasses?: boolean
}

const MOCK_CREDENTIAL_ASSIGNMENT = /\b(?:api[_-]?key|access[_-]?token|auth(?:orization)?[_-]?token|client[_-]?secret|secret|password)\b\s*(?:=|:)\s*(['"`])\s*([a-z0-9_.-]*)\1/gi
const MOCK_SECRET_VALUE = /^(?:[Mm]ock|MOCK|[Ff]ake|FAKE|[Dd]ummy|DUMMY|[Ss]ample|SAMPLE|[Pp]laceholder|PLACEHOLDER|[Tt]est|TEST)(?:$|[^A-Za-z]|[A-Z])/
// eslint-disable-next-line regexp/no-super-linear-backtracking
const MOCK_DATA_DECLARATION = /^\s*(?:export\s+)?(?:const|let|var)\s+((?:[Mm]ock|MOCK|[Ff]ake|FAKE|[Dd]ummy|DUMMY)(?:[A-Z_\d][A-Za-z\d_]*)?)(?![A-Za-z\d_])(?:\s*:[^=\r\n]+)?\s*=/
const MODEL_IDENTIFIER = /\b(?:gpt-(?:\d+(?:\.\d+)?|[a-z0-9]+)(?:-[a-z0-9.]+)*|claude-(?:\d+(?:\.\d+)?|[a-z][a-z0-9]*)(?:-[a-z0-9.]+)*|gemini-\d+(?:\.\d+)?(?:-[a-z0-9.]+)*|grok-\d+(?:\.\d+)?(?:-[a-z0-9.]+)*|kimi-[a-z0-9]+(?:-[a-z0-9.]+)*|llama-\d+(?:\.\d+)?(?:-[a-z0-9.]+)*|mistral-[a-z0-9]+(?:-[a-z0-9.]+)*|qwen-\d+(?:\.\d+)?(?:-[a-z0-9.]+)*|deepseek-(?:r|v)?\d+(?:\.\d+)?(?:-[a-z0-9.]+)*|hydrafusion(?:-[a-z0-9.]+)*|mai-code-[a-z0-9.]+)\b/i
const GIT_COMMIT_INVOCATION = /\bgit(?:\.exe)?(?:(?:\s+-[cC]\s+\S+)|(?:\s+--[a-z-]+(?:=\S+)?))*\s+commit\b/i
const GIT_MESSAGE_ARGUMENT = /(?:^|\s)(-[a-z]*m|--message|--trailer)(?:=|\s*)(?:"((?:\\.|[^"])*)"|'((?:\\.|[^'])*)'|([^\s;&|]+))/gi
const GIT_MESSAGE_FROM_STDIN = /(?:^|\s)(?:-F\s*|--file(?:=|\s+))-(?=\s|$|<)/
const HEREDOC_OPENER = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/
const ATTRIBUTION_TRAILER = /^\s*(?:co-authored-by|claude-session)\s*:/i
const DANGEROUS_SHELL_PATTERNS: ReadonlyArray<{
  rule: string
  token: string
  message: string
} & ({ pattern: RegExp; confirm?: (match: RegExpExecArray) => boolean } | { find: (text: string) => number | null })> = [
  {
    rule: 'remote-shell-pipeline',
    find: remoteShellPipelineIndex,
    token: 'downloaded content | shell',
    message: 'Piping downloaded content directly into a shell, or reading it into one through a process substitution, is blocked. Download it to a file, read the file, then run it.',
  },
  {
    rule: 'root-recursive-delete',
    pattern: /\b(?:sudo\s+)?rm\s+(?<options>(?:-\S*\s+)+)(?:["']?(?:\/+\*?|\$\{?HOME\}?(?:\/+\*?)?)(?:["']\/*\*?)?|~(?:\/+\*?)?)(?=["']*(?:[\s`;&|)]|$))/gi,
    confirm: (match) => recursiveForceOptions(match.groups?.['options'] ?? '') && !isPrintedOnly(match.input, match.index),
    token: 'rm -rf /',
    message: 'Recursive deletion of a filesystem root is blocked.',
  },
  {
    rule: 'root-recursive-delete',
    find: rootDeleteOperandIndex,
    token: 'rm -rf <folder> /',
    message: 'Recursive deletion of a filesystem root or the home folder is blocked, whichever place it stands among the folders the delete names.',
  },
  {
    rule: 'destructive-git-reset',
    find: destructiveGitResetIndex,
    token: 'git reset --hard',
    message: 'git reset --hard can discard uncommitted changes and is blocked.',
  },
  {
    rule: 'destructive-git-clean',
    find: destructiveGitCleanIndex,
    token: 'git clean -fdx',
    message: 'git clean -fdx can permanently remove untracked files and is blocked.',
  },
]

/** Downloaders: their quoted arguments are addresses, headers and bodies, never a script the line runs. */
const DOWNLOAD_COMMANDS = new Set(['curl', 'wget', 'iwr', 'invoke-webrequest', 'irm', 'invoke-restmethod'])

/** Shells a download must not reach. */
const DOWNLOAD_SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'pwsh', 'powershell', 'iex', 'invoke-expression'])

const DOWNLOADER_WORD = /\b(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)\b/i

/** Words and wrapper steps the download scanners resolve in one call; {@link shellScanWork} reads it so a test can show the work grows with the line and no faster. */
let scanWork = 0

/** A command word as a name: its last path part, lower-cased, without `.exe`. */
function commandName(text: string): string {
  return (text.split(/[\\/]/).pop() ?? text).toLowerCase().replace(/\.exe$/, '')
}

/** A word without the quote marks, closing brackets and backticks that cling to its ends, as in `sh -c 'curl x | sh'` or `"$(curl x | sh)"`. */
function bareWord(word: string): string {
  const clings = (c: string): boolean => c === '"' || c === "'" || c === '`' || c === ')' || c === '}'
  let start = 0
  let end = word.length
  while (start < end && clings(word[start]!)) start++
  while (end > start && clings(word[end - 1]!)) end--
  return word.slice(start, end)
}

function plainWords(text: string): ShellWord[] {
  const words = text.split(/\s+/).map(bareWord).filter((word) => word !== '').map((word) => ({ text: word, quoted: false }))
  scanWork += words.length
  return words
}

/** The command word of plain words, past leading assignments and wrapper options (`sudo -u root`, `env`, `timeout 5`): its name and where the words after it start. A null name means a wrapper option is unknown, so the caller must fail closed. */
function resolveCommandWord(words: ShellWord[]): { name: string | null; restFrom: number } {
  let from = 0
  for (;;) {
    scanWork++
    let i = from
    while (i < words.length && ASSIGNMENT.test(words[i]!.text)) i++
    const word = words[i]
    if (word === undefined) return { name: '', restFrom: words.length }
    const name = commandName(word.text)
    const grammar = WRAPPER_GRAMMARS.get(name)
    if (grammar === undefined) return { name, restFrom: i + 1 }
    const next = skipWrapperArguments(words, i + 1, grammar)
    if (next === null) return { name: null, restFrom: i + 1 }
    from = next
  }
}

/** True when the command a pipe feeds is a shell, directly or behind wrappers; an unknown wrapper option fails closed on any shell word after it. */
function pipeFeedsShell(tail: string): boolean {
  const words = plainWords(tail)
  const { name, restFrom } = resolveCommandWord(words)
  if (name !== null) return DOWNLOAD_SHELLS.has(name)
  return words.slice(restFrom).some((word) => DOWNLOAD_SHELLS.has(commandName(word.text)))
}

/** A single bar after a downloader, within one `;` or newline segment, whose next command is a shell. `||` is the or operator, and `|&` is a pipe. Returns the downloader's offset. */
function pipeIntoShellIn(text: string, from: number, to: number): number | null {
  const found = DOWNLOADER_WORD.exec(text.slice(from, to))
  if (found === null) return null
  let i = from + found.index
  while (i < to) {
    if (text[i] === '|' && text[i - 1] !== '|' && text[i + 1] !== '|') {
      const start = text[i + 1] === '&' ? i + 2 : i + 1
      let end = start
      while (end < to && text[end] !== '|' && text[end] !== '&') end++
      if (pipeFeedsShell(text.slice(start, end))) return from + found.index
      i = end
    } else {
      i++
    }
  }
  return null
}

/** True when the words before a `<(` are a shell, or `source` / `.`, that reads its script from it: only options come between. */
function shellTakesScript(prefix: string): boolean {
  const words = plainWords(prefix)
  while (words.length > 0 && words[words.length - 1]!.text === '<') words.pop()
  const { name, restFrom } = resolveCommandWord(words)
  const rest = words.slice(restFrom)
  if (name === null) return rest.some((word) => DOWNLOAD_SHELLS.has(commandName(word.text)))
  return (DOWNLOAD_SHELLS.has(name) || name === 'source' || name === '.') && rest.every((word) => word.text.startsWith('-'))
}

/** True when the process substitution that opens at `start` begins with a downloader. */
function downloadStartsAt(text: string, start: number): boolean {
  let end = start
  while (end < text.length && ')(|;&\n\r'.indexOf(text[end]!) === -1) end++
  const { name } = resolveCommandWord(plainWords(text.slice(start, end)))
  return name !== null && DOWNLOAD_COMMANDS.has(name)
}

/** A shell that reads a download through a process substitution (`bash <(curl …)`, `source <(curl …)`, `bash < <(curl …)`): the words before each `<(` start at the last separator or the previous `<(`, so no character is scanned twice. Returns its offset. */
function shellReadsDownloadIndex(text: string): number | null {
  let segment = 0
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    if (c === '<' && text[i + 1] === '(') {
      if (downloadStartsAt(text, i + 2) && shellTakesScript(text.slice(segment, i))) return i
      segment = i + 2
      i++
    } else if (c === '(' || c === ')' || c === ';' || c === '|' || c === '\n' || c === '\r' || (c === '&' && text[i - 1] !== '>' && text[i - 1] !== '<')) {
      segment = i + 1
    }
  }
  return null
}

/** The offset of a download piped into a shell, or read by one through a process substitution; null when neither is there. */
function remoteShellPipelineIndex(text: string): number | null {
  let from = 0
  while (from <= text.length) {
    let to = from
    while (to < text.length && text[to] !== ';' && text[to] !== '\r' && text[to] !== '\n') to++
    const hit = pipeIntoShellIn(text, from, to)
    if (hit !== null) return hit
    from = to + 1
  }
  return shellReadsDownloadIndex(text)
}

/** How many words and wrapper steps the download scanners resolved for a line; test use only. */
export function shellScanWork(command: string): number {
  scanWork = 0
  findShellSafetyViolation(command)
  return scanWork
}

function safetyViolation(
  rule: string,
  message: string,
  content: string,
  offset: number,
  token: string,
): SafetyViolation {
  return { rule, ...positionAtOffset(content, offset), token, message }
}

function isTestOrFixturePath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/')
  return /(?:^|\/)(?:__tests__|__mocks__|mocks?|tests?|fixtures?|e2e)(?:\/|$)|\.(?:test|spec|stories)\.[^/]+$|_(?:test\.go|spec\.rb)$|(?:^|\/)conftest\.py$/i.test(normalized)
}

// Refs that name the default branch, in order; the first one that resolves wins.
const DEFAULT_BRANCH_REFS = ['origin/HEAD', 'origin/main', 'main'] as const
const COMMITTED_LOOKUP_TIMEOUT_MS = 2_000
const COMMITTED_LOOKUP_MAX_BYTES = 16 * 1024 * 1024

// Runs git in cwd and returns stdout, or null on any failure (not a repo, missing ref, timeout).
function gitStdout(cwd: string, args: string[]): string | null {
  const result = runGit(args, { cwd, timeoutMs: COMMITTED_LOOKUP_TIMEOUT_MS })
  if (result.exitCode !== 0 || result.stdout.length > COMMITTED_LOOKUP_MAX_BYTES) return null
  return result.stdout
}

function defaultBranchRef(cwd: string): string | null {
  const resolves = (ref: string): boolean =>
    gitStdout(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]) !== null
  return DEFAULT_BRANCH_REFS.find(resolves) ?? null
}

// Lines HEAD or the default branch commits for this file; null when git cannot read it (not committed).
function committedLinesOf(filePath: string): Set<string> | null {
  const absolute = path.resolve(filePath)
  const dir = path.dirname(absolute)
  const prefix = gitStdout(dir, ['rev-parse', '--show-prefix'])
  if (prefix === null) return null
  const repoPath = `${prefix.trim()}${path.basename(absolute)}`
  const defaultRef = defaultBranchRef(dir)
  const refs = defaultRef === null ? ['HEAD'] : ['HEAD', defaultRef]
  const lines = new Set<string>()
  for (const ref of refs) {
    const blob = gitStdout(dir, ['show', `${ref}:${repoPath}`])
    if (blob === null) continue
    for (const committed of blob.split(/\r\n|\r|\n/)) lines.add(committed.trim())
  }
  return lines
}

const TRAILER_KEY = /^[ \t]*(?:co-authored-by|claude-session)[ \t]*:/gim

// Only a trailer's value can name a model: its key (`Claude-Session`) is blanked to spaces of the same length, so offsets still point into the message.
function firstModelIdentifier(message: string): RegExpExecArray | null {
  return MODEL_IDENTIFIER.exec(message.replace(TRAILER_KEY, (key) => ' '.repeat(key.length)))
}

/** A model name on an attribution trailer line of text, as an offset into text; null when no trailer names one. */
function trailerModelIn(text: string): { index: number; token: string } | null {
  for (const line of text.matchAll(/[^\r\n]+/g)) {
    if (!ATTRIBUTION_TRAILER.test(line[0])) continue
    const model = firstModelIdentifier(line[0])
    if (model !== null) return { index: (line.index ?? 0) + (model.index ?? 0), token: model[0] }
  }
  return null
}

/** The model mention a commit message reports: a model on any attribution trailer line wins over the first prose mention. */
function commitMentionIn(text: string, isTrailerArgument: boolean): { index: number; token: string; trailer: boolean } | null {
  if (isTrailerArgument) {
    const model = firstModelIdentifier(text)
    return model === null ? null : { index: model.index ?? 0, token: model[0], trailer: true }
  }
  const trailer = trailerModelIn(text)
  if (trailer !== null) return { ...trailer, trailer: true }
  const prose = firstModelIdentifier(text)
  return prose === null ? null : { index: prose.index ?? 0, token: prose[0], trailer: false }
}

/** A model name on an attribution trailer is refused on every retry; in prose it is refused once, then an identical retry passes. */
function commitModelViolation(text: string, offset: number, token: string, trailer: boolean): SafetyViolation {
  if (trailer) {
    return safetyViolation('model-name-in-commit', 'Git commit messages must not name a model on an attribution trailer; this refusal stands on every retry.', text, offset, token)
  }
  return {
    ...safetyViolation('model-name-in-commit', 'Git commit messages must not mention model identifiers; an identical retry of this text passes.', text, offset, token),
    retryPasses: true,
  }
}

/** Find new mock data markers in a production file, excluding test and fixture paths. */
export function findWriteSafetyViolation(filePath: string, content: string, known?: () => string): SafetyViolation | null {
  if (isTestOrFixturePath(filePath) || /[\\/]write_guards(?:_hooks)?\.ts$/i.test(filePath)) return null

  if (/\.git[\\/](?:COMMIT_EDITMSG|MERGE_MSG)$/i.test(filePath)) {
    const mention = commitMentionIn(content, false)
    if (mention !== null) return commitModelViolation(content, mention.index, mention.token, mention.trailer)
  }

  const lines = content.split(/\r\n|\r|\n/)
  // Read on the first declaration match, once: undefined until then, null when git cannot read the file.
  let committed: Set<string> | null | undefined
  // The credential lines the file already holds, counted per trimmed line: read on the first credential line, once.
  let held: Map<string, number> | undefined
  const usedFromCommit = new Set<string>()
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!
    let cleared = false
    for (const credential of line.matchAll(MOCK_CREDENTIAL_ASSIGNMENT)) {
      if (!MOCK_SECRET_VALUE.test(credential[2] ?? '')) continue
      if (cleared) continue
      if (held === undefined) {
        held = new Map()
        for (const text of splitLines(known?.() ?? '')) held.set(text.trim(), (held.get(text.trim()) ?? 0) + 1)
      }
      const left = held.get(line.trim()) ?? 0
      if (left > 0) {
        held.set(line.trim(), left - 1)
        cleared = true
        continue
      }
      if (!usedFromCommit.has(line.trim())) {
        committed = committed === undefined ? committedLinesOf(filePath) : committed
        if (committed?.has(line.trim()) === true) {
          usedFromCommit.add(line.trim())
          cleared = true
          continue
        }
      }
      const token = line.slice(0, credential.index ?? 0).trim().split(/\s+/).pop() || 'credential'
      return {
        rule: 'mock-data-leak',
        line: index + 1,
        column: (credential.index ?? 0) + 1,
        token,
        message: 'Mock or placeholder credential values must not be written into production files.',
      }
    }
    const declaration = MOCK_DATA_DECLARATION.exec(line)
    if (declaration !== null) {
      if (committed === undefined) committed = committedLinesOf(filePath)
      if (committed?.has(line.trim())) continue
      const token = declaration[1] ?? 'mock-data'
      return {
        rule: 'mock-data-leak',
        line: index + 1,
        column: (declaration.index ?? 0) + 1,
        token,
        message: 'Mock data declarations must not be written into production files.',
      }
    }
  }
  return null
}

/** The text `-F -` reads from stdin: its heredoc body up to the delimiter, or all of args when no heredoc is named (fail closed). */
function stdinMessageIn(args: string): { text: string; start: number } {
  const opener = HEREDOC_OPENER.exec(args)
  if (opener === null) return { text: args, start: 0 }
  const newline = args.indexOf('\n', (opener.index ?? 0) + opener[0].length)
  if (newline < 0) return { text: '', start: args.length }
  const delimiter = opener[2] ?? ''
  for (let lineStart = newline + 1; lineStart <= args.length;) {
    const next = args.indexOf('\n', lineStart)
    const lineEnd = next < 0 ? args.length : next
    if (args.slice(lineStart, lineEnd).trim() === delimiter) return { text: args.slice(newline + 1, lineStart), start: newline + 1 }
    if (next < 0) break
    lineStart = next + 1
  }
  return { text: args.slice(newline + 1), start: newline + 1 }
}

/** Every git commit invocation in a line, each judged on its own arguments. */
const GIT_COMMIT_INVOCATIONS = new RegExp(GIT_COMMIT_INVOCATION.source, 'gi')

/** Find a model identifier in an explicit `git commit` message: -m/--message/--trailer arguments, or the stdin message of -F -. */
export function findCommitMessageViolation(command: string): SafetyViolation | null {
  let prose: SafetyViolation | null = null
  for (const invocation of command.matchAll(GIT_COMMIT_INVOCATIONS)) {
    const found = commitMessageViolationAt(command, (invocation.index ?? 0) + invocation[0].length)
    if (found === null) continue
    if (found.trailer) return found.violation
    prose ??= found.violation
  }
  return prose
}

/** One git command's own arguments: up to the first unquoted separator, or the whole tail after a heredoc. */
function ownSimpleCommandArgs(rest: string): string {
  if (HEREDOC_OPENER.test(rest)) return rest
  for (let i = 0; i < rest.length; i++) {
    const c = rest.charAt(i)
    if (c === '"' || c === "'" || c === '`' || (c === '$' && rest.charAt(i + 1) === '(')) i = spanEnd(rest, i) - 1
    else if (';&|()\n'.includes(c)) return rest.slice(0, i)
  }
  return rest
}

/** The first model identifier in one git commit's message arguments, and whether it is a trailer. */
function commitMessageViolationAt(command: string, argsStart: number): { violation: SafetyViolation; trailer: boolean } | null {
  const args = ownSimpleCommandArgs(command.slice(argsStart))
  const messages: Array<{ text: string; start: number; trailerOption: boolean }> = []
  for (const match of args.matchAll(GIT_MESSAGE_ARGUMENT)) {
    const message = match[2] ?? match[3] ?? match[4]
    if (message === undefined) continue
    const messageStart = match[0].indexOf(message)
    messages.push({ text: message, start: (match.index ?? 0) + Math.max(0, messageStart), trailerOption: (match[1] ?? '').toLowerCase() === '--trailer' })
  }
  if (GIT_MESSAGE_FROM_STDIN.test(args)) messages.push({ ...stdinMessageIn(args), trailerOption: false })
  let prose: { violation: SafetyViolation; trailer: boolean } | null = null
  for (const message of messages) {
    const mention = commitMentionIn(message.text, message.trailerOption)
    if (mention === null) continue
    const offset = argsStart + message.start + mention.index
    if (mention.trailer) return { violation: commitModelViolation(command, offset, mention.token, true), trailer: true }
    if (prose === null) prose = { violation: commitModelViolation(command, offset, mention.token, false), trailer: false }
  }
  return prose
}

/** Commands that print or search their quoted arguments and never run them. */
const DATA_ARGUMENT_COMMANDS = new Set(['rg', 'grep', 'egrep', 'fgrep', 'echo', 'printf', 'cat'])

/** PowerShell searches; a script block or a PowerShell runner can follow in a pipeline without a command word this scanner reads, so their quoted pattern counts as data only when nothing follows on the line. */
const POWERSHELL_SEARCH_COMMANDS = new Set(['select-string', 'sls'])

/** Shells, eval-like words and interpreters that run the text a quoted argument carries. */
const RUNNING_WORDS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'pwsh', 'powershell', 'cmd', 'xargs', 'eval', 'source', 'python', 'python3', 'node', 'perl', 'ruby', 'php', 'ssh', 'ash', 'mksh', 'busybox', 'csh', 'tcsh', 'nu', 'deno', 'bun', 'tclsh', 'osascript', 'wsl', 'su', 'sudo', 'doas', 'env', 'nohup', 'timeout', 'nice', 'docker', 'podman', 'kubectl'])

/** Words that may precede a command word without being one (`while read …; do $c; done`). */
const SHELL_KEYWORDS = new Set(['do', 'then', 'else', 'elif', 'if', 'while', 'until', 'time', '!', 'exec', 'builtin', 'command'])

/** Builtins that change the shell itself, so a quoted argument on the same line may be run by a function they define. */
const SHELL_STATE_WORDS = new Set(['.', 'source', 'eval', 'exec'])

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/

/** How a simple command's effective command word runs: `shell` changes the shell or runs a variable or quoted word, `running` starts a child that runs its quoted arguments, `data` only prints or searches them. */
type CommandKind = 'running' | 'shell' | 'data' | 'last-data' | 'download' | 'other'

/** One word of a simple command: its unquoted text, and whether any part of it is quoted. */
interface ShellWord {
  text: string
  quoted: boolean
}

/** A quoted span of a line: its offsets, and whether it holds a substitution that runs. */
interface QuotedSpan {
  start: number
  end: number
  substitutes: boolean
}

/** A simple command of a line: its words and its quoted spans. */
interface SimpleCommand {
  words: ShellWord[]
  spans: QuotedSpan[]
}

/** A wrapper's option grammar: a `flag` takes no value and a `value` takes one; any other option fails closed. */
interface WrapperGrammar {
  short: Record<string, 'flag' | 'value'>
  long: Record<string, 'flag' | 'value'>
  /** Positional words before the command, such as timeout's DURATION. */
  leading: number
  /** True for `nice -N`, where a digit-only option is a niceness. */
  legacyNumber: boolean
  /** True when NAME=VALUE words may precede the command, as with env. */
  assignments: boolean
}

function wrapper(grammar: Partial<WrapperGrammar>): WrapperGrammar {
  return { short: {}, long: {}, leading: 0, legacyNumber: false, assignments: false, ...grammar }
}

/** Wrappers that run their command word; each option grammar lets the command word be found. */
const WRAPPER_GRAMMARS = new Map<string, WrapperGrammar>([
  ['sudo', wrapper({ short: { n: 'flag', E: 'flag', H: 'flag', b: 'flag', k: 'flag', K: 'flag', S: 'flag', A: 'flag', P: 'flag', u: 'value', g: 'value', p: 'value', C: 'value', D: 'value', r: 'value', t: 'value', U: 'value', T: 'value' }, long: { 'non-interactive': 'flag', stdin: 'flag', 'set-home': 'flag', 'preserve-groups': 'flag', askpass: 'flag', background: 'flag', user: 'value', group: 'value', chdir: 'value', prompt: 'value', role: 'value', type: 'value', 'other-user': 'value', 'close-from': 'value', 'command-timeout': 'value' } })],
  ['doas', wrapper({ short: { n: 'flag', u: 'value', C: 'value' } })],
  ['env', wrapper({ short: { i: 'flag', '0': 'flag', v: 'flag', u: 'value', C: 'value' }, long: { 'ignore-environment': 'flag', null: 'flag', debug: 'flag', unset: 'value', chdir: 'value', 'block-signal': 'flag', 'default-signal': 'flag', 'ignore-signal': 'flag', 'list-signal-handling': 'flag' }, assignments: true })],
  ['timeout', wrapper({ short: { v: 'flag', k: 'value', s: 'value' }, long: { 'preserve-status': 'flag', foreground: 'flag', verbose: 'flag', 'kill-after': 'value', signal: 'value' }, leading: 1 })],
  ['nice', wrapper({ short: { n: 'value' }, long: { adjustment: 'value' }, legacyNumber: true })],
  ['nohup', wrapper({})],
])

/** Index of the command word after a wrapper's options, or null when an option is unknown or a value is missing. */
function skipWrapperArguments(words: ShellWord[], start: number, grammar: WrapperGrammar): number | null {
  let i = start
  while (i < words.length) {
    const word = words[i]!
    if (word.quoted) return null
    const text = word.text
    if (text === '--') {
      i++
      break
    }
    if (text.startsWith('--')) {
      const kind = grammar.long[text.slice(2).split('=')[0]!]
      if (kind === undefined) return null
      i += kind === 'value' && !text.includes('=') ? 2 : 1
    } else if (grammar.legacyNumber && /^-\d+$/.test(text)) {
      i++
    } else if (text === '-') {
      return null
    } else if (text.startsWith('-')) {
      let step = 1
      for (let j = 1; j < text.length; j++) {
        const kind = grammar.short[text[j]!]
        if (kind === undefined) return null
        if (kind === 'value') {
          if (j === text.length - 1) step = 2
          break
        }
      }
      i += step
    } else if (grammar.assignments && ASSIGNMENT.test(text)) {
      i++
    } else {
      break
    }
  }
  const command = i + grammar.leading
  return command <= words.length ? command : null
}

/** Drop redirections (`>`, `2>`, `<file`) and the target word of a bare operator, so they never read as the command. */
function dropRedirections(words: ShellWord[]): ShellWord[] {
  const kept: ShellWord[] = []
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!
    const match = word.quoted ? null : /^\d*[<>]+/.exec(word.text)
    if (match === null) {
      kept.push(word)
    } else if (match[0].length === word.text.length) {
      i++
    }
  }
  return kept
}

/** Classify a simple command by the word that runs it, skipping keywords, assignments, redirections and wrapper options. */
function classifyCommand(words: ShellWord[]): CommandKind {
  const args = dropRedirections(words)
  let i = 0
  while (i < args.length && !args[i]!.quoted && (SHELL_KEYWORDS.has(args[i]!.text) || ASSIGNMENT.test(args[i]!.text))) i++
  const word = args[i]
  if (word === undefined) return 'other'
  if (word.quoted || word.text.startsWith('$')) return 'shell'
  if (/[\\/]/.test(word.text)) return 'running'
  const name = word.text.toLowerCase().replace(/\.exe$/, '')
  const grammar = WRAPPER_GRAMMARS.get(name)
  if (grammar !== undefined) {
    const next = skipWrapperArguments(args, i + 1, grammar)
    return next === null ? 'running' : classifyCommand(args.slice(next))
  }
  if (SHELL_STATE_WORDS.has(name)) return 'shell'
  if (RUNNING_WORDS.has(name)) return 'running'
  const rest = args.slice(i + 1)
  if (name === 'token-goat') return rest[0]?.quoted === true ? 'other' : rest[0]?.text === 'grep' ? 'data' : rest[0]?.text === 'compress' ? 'running' : 'other'
  if (name === 'git') return gitSearchKind(rest)
  if (POWERSHELL_SEARCH_COMMANDS.has(name)) return 'last-data'
  if (DOWNLOAD_COMMANDS.has(name)) return 'download'
  return DATA_ARGUMENT_COMMANDS.has(name) ? 'data' : 'other'
}

/** `git grep` and `git log` search their pattern and never run it, unless an option names a program (`-O<pager>`, `--open-files-in-pager`) or an option before the subcommand (`-c alias.grep=!cmd`) changes what the subcommand is. */
function gitSearchKind(rest: ShellWord[]): CommandKind {
  const sub = rest[0]
  if (sub === undefined || sub.quoted || (sub.text !== 'grep' && sub.text !== 'log')) return 'other'
  return rest.some((word) => word.text.startsWith('-O') || word.text.startsWith('--open')) ? 'other' : 'data'
}

function extendWord(word: ShellWord | null, text: string, quoted: boolean): ShellWord {
  return { text: (word?.text ?? '') + text, quoted: (word?.quoted ?? false) || quoted }
}

/** Split a line into simple commands at `;`, `&`, `|`, parentheses and newlines, keeping each quoted span whole. */
function simpleCommands(command: string): SimpleCommand[] {
  const commands: SimpleCommand[] = []
  let words: ShellWord[] = []
  let spans: QuotedSpan[] = []
  let word: ShellWord | null = null
  let i = 0
  while (i < command.length) {
    const c = command[i]!
    if (c === ';' || c === '&' || c === '|' || c === '(' || c === ')' || c === '\n') {
      if (word !== null) words.push(word)
      word = null
      commands.push({ words, spans })
      words = []
      spans = []
      i++
    } else if (/\s/.test(c)) {
      if (word !== null) words.push(word)
      word = null
      i++
    } else if (c === '\\') {
      word = extendWord(word, command.slice(i, i + 2), false)
      i += 2
    } else if (c === "'" || c === '"' || c === '`') {
      const end = spanEnd(command, i)
      const span = command.slice(i, end)
      spans.push({ start: i, end, substitutes: span.includes('$(') || span.includes('`') })
      word = extendWord(word, '', true)
      i = end
    } else {
      word = extendWord(word, c, false)
      i++
    }
  }
  if (word !== null) words.push(word)
  commands.push({ words, spans })
  return commands
}

/** True when a later simple command runs a child or a substitution that could carry this command's quoted text. */
function runsLater(commands: SimpleCommand[], kinds: CommandKind[], k: number): boolean {
  return commands.some((simple, j) => j > k && (kinds[j] === 'running' || simple.spans.some((span) => span.substitutes)))
}

/** Blanks quoted arguments of data-only commands to spaces (same length) so rules scan what the shell runs. */
function commandWithDataQuotesBlanked(command: string): string {
  // --pre and --pager name a program to run, and a process substitution runs its inner text, so the command stays whole.
  if (command.includes('--pre') || command.includes('--pager') || /[<>]\(/.test(command)) return command
  const commands = simpleCommands(command)
  const kinds = commands.map((simple) => classifyCommand(simple.words))
  // A shell-state builtin or a variable command can define a function that runs a data command's quoted argument.
  if (kinds.includes('shell')) return command
  const view = command.split('')
  for (const [k, simple] of commands.entries()) {
    if (kinds[k] !== 'data' && kinds[k] !== 'last-data' && kinds[k] !== 'download') continue
    // A downloader's quoted arguments are never run by anything later: what a later shell reads is the download itself.
    if (kinds[k] !== 'download' && (runsLater(commands, kinds, k) || (kinds[k] === 'last-data' && commands.some((later, j) => j > k && later.words.length > 0)))) continue
    for (const span of simple.spans) {
      if (span.substitutes) continue
      for (let p = span.start; p < span.end; p++) view[p] = ' '
    }
  }
  return view.join('')
}

/** True when the option words before an rm target ask for both recursion and force, in one word (-rf) or split (-r -f, --recursive --force). */
function recursiveForceOptions(options: string): boolean {
  const words = options.trim().split(/\s+/)
  const letters = words.filter((word) => /^-[^-]/.test(word)).join('').toLowerCase()
  const recursive = letters.includes('r') || words.includes('--recursive')
  const force = letters.includes('f') || words.includes('--force')
  return recursive && force
}

/** Commands that only print their arguments. */
const PRINTING_COMMANDS = new Set(['echo', 'printf'])

/** An output redirect that writes nowhere a later command could run it from: to /dev/null or to another descriptor. */
const HARMLESS_REDIRECT = /\d*>>?\s*(?:&\d+|\/dev\/null(?![\w./-]))/g

/** A line that pipes, substitutes or redirects into a file nothing: what a printing command prints is not run by anything on it. */
function lineIsInert(text: string): boolean {
  if (/[|`]/.test(text) || text.includes('$(') || text.includes('<(') || text.includes('>(')) return false
  return !text.replace(HARMLESS_REDIRECT, '').includes('>')
}

/** True when the word at `at` is an argument of echo or printf on a line that pipes, substitutes and redirects into a file nothing. */
function isPrintedOnly(text: string, at: number): boolean {
  if (!lineIsInert(text)) return false
  let from = 0
  for (let i = at - 1; i >= 0; i--) {
    const c = text[i]!
    if (c === ';' || c === '&' || c === '|' || c === '(' || c === ')' || c === '`' || c === '\n' || c === '\r') {
      from = i + 1
      break
    }
  }
  const first = text.slice(from, at).trim().split(/\s+/)[0] ?? ''
  return first !== '' && PRINTING_COMMANDS.has(commandName(first))
}

/** True for a character after which an unquoted `#` starts a comment: a blank, a line end or a command separator, never `,`, `{` or `}`, which end a word in the scan but not in the shell. */
function startsComment(before: string | undefined): boolean {
  return before === undefined || before === ' ' || before === '\t' || before === '\n' || before === '\r' || before === ';' || before === '&' || before === '|' || before === '(' || before === ')'
}

/** A word of a delete line with its quote marks removed; `quoted` is set when any part of it was quoted, and `at` is where it starts in the line. */
interface DeleteWord {
  text: string
  quoted: boolean
  at: number
}

/** True for `-r`, `-rec`, `-Recurse` and `-Recurse:$true`: a PowerShell option name may be cut to any prefix that is still unique. */
function isPowerShellRecurse(option: string): boolean {
  const colon = option.indexOf(':')
  const name = (colon === -1 ? option : option.slice(0, colon)).toLowerCase()
  return name.length >= 2 && '-recurse'.startsWith(name)
}

/** True when a word is a redirect (`>out`, `2>&1`); `target` is set when the redirect target is the next word (`>`, `2>>`). */
function redirectOf(word: DeleteWord): { redirect: boolean; target: boolean } {
  if (word.quoted) return { redirect: false, target: false }
  let i = 0
  while (i < word.text.length && word.text[i]! >= '0' && word.text[i]! <= '9') i++
  if (word.text[i] !== '<' && word.text[i] !== '>') return { redirect: false, target: false }
  while (i < word.text.length && (word.text[i] === '<' || word.text[i] === '>' || word.text[i] === '&' || word.text[i] === '|')) i++
  return { redirect: true, target: i >= word.text.length }
}

/** True when a delete operand names a filesystem root or the home folder, bare or with a trailing `/*`. An unquoted `~` is the only quote-sensitive spelling: `"~"` is a folder of that name. */
function deleteOperandIsRoot(word: DeleteWord): boolean {
  if (word.quoted && word.text.startsWith('~')) return false
  const last = word.text.length - 1
  const star = last > 0 && word.text[last] === '*' && (word.text[last - 1] === '/' || word.text[last - 1] === '\\')
  const body = star ? word.text.slice(0, last) : word.text
  // A pattern such as `~/*.log` or `/*.log` names the files that match it, the same line the single-operand rule above draws.
  return !/[*?[]/.test(body) && isRoot(body)
}

/** Offset of the delete word when the command's words are an `rm` or `Remove-Item` that recurses and names a root or the home folder anywhere among its operands: after `--`, before or after the options, in a comma list. */
function rootDeleteIn(words: readonly DeleteWord[], lineIsInert: boolean): number | null {
  const printing = lineIsInert && words.length > 0 && PRINTING_COMMANDS.has(commandName(words[0]!.text))
  for (let k = 0; k < words.length; k++) {
    const name = commandName(words[k]!.text)
    const powerShell = name === 'remove-item' || name === 'ri'
    if (name !== 'rm' && !powerShell) continue
    // `rm` as an argument of echo or printf is printed, not run, when nothing on the line pipes it onward or substitutes it.
    if (printing && k > 0) continue
    const options: string[] = []
    const operands: DeleteWord[] = []
    let endOfOptions = false
    let skipTarget = false
    for (let j = k + 1; j < words.length; j++) {
      const word = words[j]!
      if (skipTarget) {
        skipTarget = false
        continue
      }
      const redirect = redirectOf(word)
      if (redirect.redirect) {
        skipTarget = redirect.target
        continue
      }
      if (!endOfOptions && word.text.length > 1 && word.text.startsWith('-')) {
        if (word.text === '--') endOfOptions = true
        else options.push(word.text)
      } else {
        operands.push(word)
      }
    }
    const recursive = powerShell ? options.some(isPowerShellRecurse) : recursiveForceOptions(options.join(' '))
    return recursive && operands.some(deleteOperandIsRoot) ? words[k]!.at : null
  }
  return null
}

/** Reads the line once into commands and words the way the shell splits them (quotes group and are dropped; `;`, `&`, `|`, parentheses, backticks and newlines end a command; blanks, commas and braces end a word, except inside `${...}`), and returns the offset of the first delete that names a root or the home folder among any of its operands. */
function rootDeleteOperandIndex(text: string): number | null {
  let words: DeleteWord[] = []
  const inert = lineIsInert(text)
  let word = ''
  let start = -1
  let quoted = false
  let quote = ''
  const endWord = (): void => {
    if (start >= 0) {
      words.push({ text: word, quoted, at: start })
      scanWork++
    }
    word = ''
    start = -1
    quoted = false
  }
  for (let i = 0; i <= text.length; i++) {
    const c = i < text.length ? text[i]! : '\n'
    if (quote !== '' && i < text.length) {
      if (c === quote) quote = ''
      else word += c
      continue
    }
    quote = ''
    if (c === '"' || c === "'") {
      if (start < 0) start = i
      quote = c
      quoted = true
    } else if (c === '$' && text[i + 1] === '{') {
      if (start < 0) start = i
      const close = text.indexOf('}', i)
      const end = close === -1 ? text.length : close + 1
      word += text.slice(i, end)
      i = end - 1
    } else if (c === '\\' && (text[i + 1] === '\n' || (text[i + 1] === '\r' && text[i + 2] === '\n'))) {
      // A backslash before a line end joins the next line; one that ends a word stays in it, so `C:\` and a line end is still a root.
      if (start >= 0) {
        word += c
        endWord()
      }
      i += text[i + 1] === '\r' ? 2 : 1
    } else if (c === '`' && (text[i + 1] === '\n' || (text[i + 1] === '\r' && text[i + 2] === '\n'))) {
      // PowerShell continues a line with a backtick before the line end; the lines stay one command.
      endWord()
      i += text[i + 1] === '\r' ? 2 : 1
    } else if (c === '#' && start < 0 && startsComment(text[i - 1])) {
      // Text after an unquoted # that starts a word is a comment up to the line end.
      while (i + 1 < text.length && text[i + 1] !== '\n' && text[i + 1] !== '\r') i++
    } else if (c === ';' || c === '|' || c === '(' || c === ')' || c === '`' || c === '\n' || c === '\r' || (c === '&' && text[i - 1] !== '>' && text[i - 1] !== '<' && text[i + 1] !== '>')) {
      endWord()
      const hit = rootDeleteIn(words, inert)
      if (hit !== null) return hit
      words = []
    } else if (c === ' ' || c === '\t' || c === ',' || c === '{' || c === '}') {
      endWord()
    } else {
      if (start < 0) start = i
      word += c
    }
  }
  return null
}

/** Git options that take the next word as their value when written without `=`. */
const GIT_GLOBAL_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix', '--attr-source'])

/** The next word of a git command from an offset, read as the shell splits it (quotes group, no quote marks kept); null at a command separator or the end. */
function nextGitWord(text: string, from: number): { word: string; end: number } | null {
  let i = from
  while (i < text.length && (text[i] === ' ' || text[i] === '\t' || text[i] === '\r')) i++
  let word = ''
  const start = i
  while (i < text.length) {
    const c = text[i]!
    if (c === '"' || c === "'") {
      // A quote groups its text only when it closes before the command ends; a stray one (the line sits inside a quoted script) is dropped.
      const close = quoteCloses(text, i + 1, c)
      if (close >= 0) {
        word += text.slice(i + 1, close)
        i = close
      }
    } else if (c === ' ' || c === '\t' || c === '\r') break
    else if (isGitSeparator(c)) break
    else word += c
    i++
  }
  scanWork++
  if (i === start) return null
  return { word, end: i }
}

function isGitSeparator(c: string): boolean {
  return c === ';' || c === '&' || c === '|' || c === ')' || c === '\n' || c === '`'
}

/** Offset of the quote that closes the one opened just before `from`, or -1 when the command ends (a separator or redirect) first. */
function quoteCloses(text: string, from: number, quote: string): number {
  for (let i = from; i < text.length; i++) {
    const c = text[i]!
    if (c === quote) return i
    if (isGitSeparator(c) || c === '<' || c === '>') return -1
  }
  return -1
}

/** Reads one git command from just after its `git` word: true when it is `subcommand` and its options, read anywhere before a lone `--`, make it destructive. `end` is where the scan stopped. */
function gitCommandDestroys(text: string, from: number, subcommand: 'reset' | 'clean'): { hit: boolean; end: number } {
  let pos = from
  let next = nextGitWord(text, pos)
  // Global options come before the subcommand; `-C <dir>` and `-c <k=v>` take the next word.
  while (next !== null && next.word.startsWith('-')) {
    pos = next.end
    if (GIT_GLOBAL_VALUE_OPTIONS.has(next.word)) {
      const value = nextGitWord(text, pos)
      if (value === null) return { hit: false, end: pos }
      pos = value.end
    }
    next = nextGitWord(text, pos)
  }
  if (next === null) return { hit: false, end: pos }
  pos = next.end
  if (next.word.toLowerCase() !== subcommand) return { hit: false, end: pos }
  const valueLetter = subcommand === 'reset' ? 'U' : 'e'
  const valueLong = subcommand === 'reset' ? ['--unified', '--inter-hunk-context', '--pathspec-from-file'] : ['--exclude']
  let letters = ''
  let hard = false
  let dryRun = false
  let paths = false
  for (let option = nextGitWord(text, pos); option !== null; option = nextGitWord(text, pos)) {
    pos = option.end
    const word = option.word
    if (paths) continue
    if (word === '--') {
      paths = true
    } else if (word.startsWith('--')) {
      const name = word.split('=')[0]!.toLowerCase()
      if (subcommand === 'reset' && /^--ha(?:r(?:d)?)?$/.test(name)) hard = true
      if (subcommand === 'clean' && /^--f(?:o(?:r(?:c(?:e)?)?)?)?$/.test(name)) letters += 'f'
      if (subcommand === 'clean' && name === '--dry-run') dryRun = true
      if (valueLong.includes(name) && !word.includes('=')) {
        const value = nextGitWord(text, pos)
        if (value !== null) pos = value.end
      }
    } else if (word.length > 1 && word.startsWith('-')) {
      for (let k = 1; k < word.length; k++) {
        if (word[k] === valueLetter) {
          if (k === word.length - 1) {
            const value = nextGitWord(text, pos)
            if (value !== null) pos = value.end
          }
          break
        }
        letters += word[k]!.toLowerCase()
      }
    }
  }
  if (subcommand === 'reset') return { hit: hard, end: pos }
  dryRun = dryRun || letters.includes('n')
  return { hit: !dryRun && letters.includes('f') && letters.includes('d') && letters.includes('x'), end: pos }
}

/** Offset of the first git command on the line that is `subcommand` with destructive options, wherever the options stand among the revision and other options. */
function destructiveGitIndex(text: string, subcommand: 'reset' | 'clean'): number | null {
  const gitWord = /\bgit(?:\.exe)?(?=\s)/gi
  for (let found = gitWord.exec(text); found !== null; found = gitWord.exec(text)) {
    const scanned = gitCommandDestroys(text, found.index + found[0].length, subcommand)
    if (scanned.hit) return found.index
    // The next candidate starts after the words this scan read, so the work stays linear in the line.
    if (scanned.end > gitWord.lastIndex) gitWord.lastIndex = scanned.end
  }
  return null
}

function destructiveGitResetIndex(text: string): number | null {
  return destructiveGitIndex(text, 'reset')
}

function destructiveGitCleanIndex(text: string): number | null {
  return destructiveGitIndex(text, 'clean')
}

/** Return the first high-confidence shell or commit-message safety violation. */
export function findShellSafetyViolation(command: string): SafetyViolation | null {
  // Quoted text of a search, a print or a download is data for every rule; a script handed to a shell stays whole.
  const text = commandWithDataQuotesBlanked(command)
  for (const rule of DANGEROUS_SHELL_PATTERNS) {
    if ('find' in rule) {
      const at = rule.find(text)
      if (at !== null) return safetyViolation(rule.rule, rule.message, command, at, rule.token)
      continue
    }
    rule.pattern.lastIndex = 0
    let match = rule.pattern.exec(text)
    // A rule with a confirm check is global, so a later match is tried when the first one fails it.
    while (match !== null && rule.confirm !== undefined && !rule.confirm(match)) match = rule.pattern.exec(text)
    if (match !== null) {
      return safetyViolation(rule.rule, rule.message, command, match.index ?? 0, rule.token)
    }
  }
  return findCommitMessageViolation(command)
}

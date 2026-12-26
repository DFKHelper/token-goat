/** Content checks behind the Write/Edit pre-hook (hooks_write.ts): syntax, safety, and partial-view guards. No file or session state is read here; Python source is parsed with the standard-library AST over stdin. */

import { spawnSync } from 'node:child_process'
import * as os from 'node:os'
import * as path from 'node:path'

import type * as tsType from 'typescript'
import { loadTs } from './ts_compiler.js'
import { splitLines } from './line_diff.js'
import { displaySafePath } from './paths.js'
import { echoedValue, fencedCommand, fileSubject, quotedArg } from './hint_suggestion_guard.js'
import { runGit } from './util.js'
import { jsonc } from './jsonc_text.js'
import { spanEnd } from './hooks_bash_commands.js'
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
  const shown = echoedValue(line.length > 100 ? line.slice(0, 100) + '...' : line)
  return `This call writes a placeholder line (${shown}) that is not in the file now. Written as it stands, that line replaces whatever it stands for. ${ELISION_ADVICE}`
}

/** How many flagged lines {@link placeholdersMessage} quotes before it counts the rest. */
const MAX_QUOTED_PLACEHOLDERS = 3

/** The message for one call that carries a placeholder in several edits: the first few lines quoted, each display-safe, and a count of the rest. One line is worded as {@link placeholderMessage} words it. */
export function placeholdersMessage(found: readonly string[]): string {
  if (found.length === 1) return placeholderMessage(found[0]!)
  const quoted = found.slice(0, MAX_QUOTED_PLACEHOLDERS).map((line) => echoedValue(line.length > 100 ? line.slice(0, 100) + '...' : line))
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
  '    print(json.dumps({"line": error.lineno or 1, "column": column, "token": token, "message": error.msg}))',
  '    raise SystemExit(1)',
].join('\n')

function pythonSyntaxIssue(content: string): SyntaxIssue | null {
  const commands = process.platform === 'win32' ? ['python', 'python3', 'py'] : ['python3', 'python']
  for (const command of commands) {
    // win32 resolves a bare python name in the cwd first: run the check from a neutral directory
    const result = spawnSync(command, ['-I', '-c', PYTHON_AST_SCRIPT], {
      cwd: os.tmpdir(),
      encoding: 'utf8',
      input: content,
      maxBuffer: 1024 * 1024,
      timeout: 5000,
      killSignal: 'SIGKILL',
      windowsHide: true,
    })
    if (result.error !== undefined) {
      if ((result.error as NodeJS.ErrnoException).code === 'ENOENT') continue
      return null
    }
    if (result.status === 0) return null
    try {
      const issue = JSON.parse(result.stdout.trim()) as Partial<SyntaxIssue>
      if (
        typeof issue.line === 'number' &&
        typeof issue.column === 'number' &&
        typeof issue.token === 'string' &&
        typeof issue.message === 'string'
      ) {
        return issue as SyntaxIssue
      }
    } catch {
      // Try the next interpreter when the executable is a launcher with incompatible arguments.
    }
  }
  return null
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
  pattern: RegExp
  token: string
  message: string
}> = [
  {
    rule: 'remote-shell-pipeline',
    pattern: /\b(?:curl|wget|iwr|invoke-webrequest)\b[^\r\n;]*?\|\s*(?:sudo\s+)?(?:sh|bash|zsh|dash|pwsh|powershell|iex|invoke-expression)\b/i,
    token: 'downloaded content | shell',
    message: 'Piping downloaded content directly into a shell is blocked.',
  },
  {
    rule: 'root-recursive-delete',
    pattern: /\b(?:sudo\s+)?rm\s+(?=[^\s]*r)(?=[^\s]*f)-[^\s]+\s+(?:--no-preserve-root\s+)?(?:\/(?=\s|$)|~\/?(?=\s|$)|\$\{?HOME\}?(?:\/)?(?=\s|$))/i,
    token: 'rm -rf /',
    message: 'Recursive deletion of a filesystem root is blocked.',
  },
  {
    rule: 'destructive-git-reset',
    pattern: /\bgit(?:\.exe)?(?:\s+-[cC]\s+\S+)*\s+reset\s+--hard(?=[\s"'`;&|)]|$)/i,
    token: 'git reset --hard',
    message: 'git reset --hard can discard uncommitted changes and is blocked.',
  },
  {
    rule: 'destructive-git-clean',
    pattern: /\bgit(?:\.exe)?(?:\s+-[cC]\s+\S+)*\s+clean\s+(?=[^\s]*f)(?=[^\s]*d)(?=[^\s]*x)-[^\s]+(?:\s|$)/i,
    token: 'git clean -fdx',
    message: 'git clean -fdx can permanently remove untracked files and is blocked.',
  },
]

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
  return /(?:^|\/)(?:__tests__|__mocks__|mocks?|tests?|fixtures?|e2e)(?:\/|$)|\.(?:test|spec|stories)\.[^/]+$/i.test(normalized)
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

function firstModelIdentifier(message: string): RegExpExecArray | null {
  return MODEL_IDENTIFIER.exec(message)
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
export function findWriteSafetyViolation(filePath: string, content: string): SafetyViolation | null {
  if (isTestOrFixturePath(filePath) || /[\\/]write_guards(?:_hooks)?\.ts$/i.test(filePath)) return null

  if (/\.git[\\/](?:COMMIT_EDITMSG|MERGE_MSG)$/i.test(filePath)) {
    const mention = commitMentionIn(content, false)
    if (mention !== null) return commitModelViolation(content, mention.index, mention.token, mention.trailer)
  }

  const lines = content.split(/\r\n|\r|\n/)
  // Read on the first declaration match, once: undefined until then, null when git cannot read the file.
  let committed: Set<string> | null | undefined
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!
    for (const credential of line.matchAll(MOCK_CREDENTIAL_ASSIGNMENT)) {
      if (!MOCK_SECRET_VALUE.test(credential[2] ?? '')) continue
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

/** Find a model identifier in an explicit `git commit` message: -m/--message/--trailer arguments, or the stdin message of -F -. */
export function findCommitMessageViolation(command: string): SafetyViolation | null {
  const invocation = GIT_COMMIT_INVOCATION.exec(command)
  if (invocation === null) return null
  const argsStart = (invocation.index ?? 0) + invocation[0].length
  const args = command.slice(argsStart)
  const messages: Array<{ text: string; start: number; trailerOption: boolean }> = []
  for (const match of args.matchAll(GIT_MESSAGE_ARGUMENT)) {
    const message = match[2] ?? match[3] ?? match[4]
    if (message === undefined) continue
    const messageStart = match[0].indexOf(message)
    messages.push({ text: message, start: (match.index ?? 0) + Math.max(0, messageStart), trailerOption: (match[1] ?? '').toLowerCase() === '--trailer' })
  }
  if (GIT_MESSAGE_FROM_STDIN.test(args)) messages.push({ ...stdinMessageIn(args), trailerOption: false })
  let prose: SafetyViolation | null = null
  for (const message of messages) {
    const mention = commitMentionIn(message.text, message.trailerOption)
    if (mention === null) continue
    const offset = argsStart + message.start + mention.index
    if (mention.trailer) return commitModelViolation(command, offset, mention.token, true)
    if (prose === null) prose = commitModelViolation(command, offset, mention.token, false)
  }
  return prose
}

/** Commands that print or search their quoted arguments and never run them. */
const DATA_ARGUMENT_COMMANDS = new Set(['rg', 'grep', 'egrep', 'fgrep', 'echo', 'printf', 'cat'])

/** Shells, eval-like words and interpreters that run the text a quoted argument carries. */
const RUNNING_WORDS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'pwsh', 'powershell', 'cmd', 'xargs', 'eval', 'source', 'python', 'python3', 'node', 'perl', 'ruby', 'php', 'ssh', 'ash', 'mksh', 'busybox', 'csh', 'tcsh', 'nu', 'deno', 'bun', 'tclsh', 'osascript', 'wsl', 'su', 'sudo', 'doas', 'env', 'nohup', 'timeout', 'nice', 'docker', 'podman', 'kubectl'])

/** Words that may precede a command word without being one (`while read …; do $c; done`). */
const SHELL_KEYWORDS = new Set(['do', 'then', 'else', 'elif', 'if', 'while', 'until', 'time', '!', 'exec', 'builtin', 'command'])

/** True when the line can run a quoted argument: a process substitution, a running word, or a path or `.` command word. */
function canRunQuotedText(command: string): boolean {
  if (/[<>]\(/.test(command)) return true
  let bare = ''
  let i = 0
  while (i < command.length) {
    const c = command[i]!
    if (c === '\\') {
      bare += command.slice(i, i + 2)
      i += 2
    } else if (c === "'" || c === '"' || c === '`') {
      const end = spanEnd(command, i)
      const span = command.slice(i, end)
      bare += span.includes('$(') || span.includes('`') ? span : ' '.repeat(end - i)
      i = end
    } else {
      bare += c
      i++
    }
  }
  for (const segment of bare.split(/[;&|()\n]/)) {
    const words = segment.trim().split(/\s+/)
    if (words[0] === '.' || /[\\/]/.test(words[0] ?? '')) return true
    // A variable in command position runs whatever it holds.
    if ((words.find((word) => !SHELL_KEYWORDS.has(word)) ?? '').startsWith('$')) return true
    // Only the command word runs: a running word later in the segment is an argument (`grep node`, `cat bash`).
    const command = words.find((word) => !SHELL_KEYWORDS.has(word) && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word))
    if (command !== undefined && RUNNING_WORDS.has(command.split(/[\\/]/).pop()!.replace(/["'`]/g, '').replace(/\.exe$/i, '').toLowerCase())) return true
  }
  return false
}

/** Blanks quoted arguments of data-only commands to spaces (same length) so rules scan what the shell runs. */
function commandWithDataQuotesBlanked(command: string): string {
  // --pre and --pager name a program to run, so the command stays whole.
  if (command.includes('--pre') || command.includes('--pager') || canRunQuotedText(command)) return command
  let view = ''
  let head: string | null = null
  let i = 0
  while (i < command.length) {
    const c = command[i]!
    if (c === '\\') {
      view += command.slice(i, i + 2)
      i += 2
    } else if (c === ';' || c === '&' || c === '|' || c === '(' || c === '\n') {
      head = null
      view += c
      i++
    } else if (c === "'" || c === '"' || c === '`') {
      const end = spanEnd(command, i)
      const span = command.slice(i, end)
      // A span holding a substitution is kept as written, so its inner command is still scanned.
      const data = head !== null && DATA_ARGUMENT_COMMANDS.has(head) && !span.includes('$(') && !span.includes('`')
      view += data ? ' '.repeat(end - i) : span
      i = end
    } else if (/\s/.test(c)) {
      view += c
      i++
    } else {
      if (head === null) {
        let j = i
        while (j < command.length && !/[\s;&|()'"`\\]/.test(command[j]!)) j++
        head = command.slice(i, j).split(/[\\/]/).pop()!.toLowerCase()
      }
      view += c
      i++
    }
  }
  return view
}

/** Return the first high-confidence shell or commit-message safety violation. */
export function findShellSafetyViolation(command: string): SafetyViolation | null {
  for (const rule of DANGEROUS_SHELL_PATTERNS) {
    const text = rule.rule === 'destructive-git-reset' ? commandWithDataQuotesBlanked(command) : command
    const match = rule.pattern.exec(text)
    if (match !== null) {
      return safetyViolation(rule.rule, rule.message, command, match.index ?? 0, rule.token)
    }
  }
  return findCommitMessageViolation(command)
}

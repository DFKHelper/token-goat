// Bundle project files into a single LLM-ready output with token estimates.

import * as fs from 'node:fs'
import * as path from 'node:path'
// minimatch's default entry is one minified file with its dependencies copied in, which would ship them without their notices and hide their versions.
import * as minimatch from 'minimatch/raw'
import { redactIfDotenv } from './dotenv_redact.js'
import { noteOmitted, readDenial } from './read_deny.js'
import { statThroughHandle } from './handle_stat.js'
import { decodeSource, detectSourceEncoding, countContentLines, countNoun } from './util.js'
import { estimateTokens } from './overflow_guard.js'
import { isImagePath, NON_TEXT_ASSET_EXTENSIONS } from './asset_extensions.js'
import { probeBufferMeta } from './image_engine.js'
import { visionTokens } from './image_shrink.js'
import { detectLanguage } from './parser_types.js'
import { fenceFor } from './language_specs.js'
import { matchGroovySlashy } from './languages/common.js'
import { sourceLines } from './source_lines.js'
import { loadConfig, loadConfigOrDefaults, type Config } from './config.js'
import { redactSecrets } from './secret_redact.js'
import { resolveProjectRoot } from './project.js'
import { isInsideRoot } from './path_containment.js'


export interface PackFile {
  path: string
  rel_path: string
  content: string
  lines: number
  tokens: number
}

export interface PackResult {
  files: PackFile[]
  skipped: string[]
  total_lines: number
  total_tokens: number
  /** Set when collection stopped early because the running token count passed `budget_tokens`; `total_tokens` is then a lower bound. */
  over_budget?: boolean
}

export interface SecretHit {
  rel_path: string
  line: number
  kind: string
  snippet: string
}

export interface BudgetEntry {
  rel_path: string
  lines: number
  tokens: number
  size_bytes: number
}

export interface BudgetResult {
  entries: BudgetEntry[]
  skipped: string[]
  total_lines: number
  total_tokens: number
}

// The code-fence name: the `fence` column of src/language_specs.ts.
function getLang(filePath: string): string {
  return fenceFor(detectLanguage(filePath), path.extname(filePath).toLowerCase())
}

function matches(rel: string, patterns: string[]): boolean {
  const norm = rel.replace(/\\/g, '/')
  const base = norm.split('/').pop() ?? norm
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mm = minimatch as any
  return patterns.some((pat) => mm.minimatch(norm, pat) || mm.minimatch(base, pat))
}

/** True when `resolvedPath` (an already symlink-resolved absolute path) lives inside `rootReal` (itself already symlink-resolved). Uses `path.relative` plus a `..`/absolute-path guard so a sibling that merely shares a string prefix (e.g. `root-evil`) is never mistaken for a path inside `root`. */
function isPathWithinRoot(rootReal: string, resolvedPath: string): boolean {
  const rel = path.relative(rootReal, resolvedPath)
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)
}

/** Opens `p` exactly once and returns a descriptor already bound to a file that has been validated as living inside `rootReal`. This closes the TOCTOU gap between "check" and "use": `collectFiles`/`estimateBudget` used to resolve `p` via `fs.realpathSync` to check containment, then separately `fs.statSync(p)` and `fs.readFileSync(p)` the same path again to get the size and content — three independent path lookups, each free to land on a different filesystem entry if whatever `p` points to (a symlink at `p` itself, or at any ancestor directory) is swapped out by a concurrent process between calls. Opening the fd first binds it to one specific inode; everything the caller does afterward via that same fd (`fstatSync`, `readFileSync`) is guaranteed to operate on that exact inode no matter what happens to the path afterward. Node has no cross-platform fd -> realpath call, so the containment check still has to resolve `p` by path — racy relative to the open by itself — but the result is cross-checked against the already-open fd's own `fstatSync` device/inode via an fstat of a second handle opened on the resolved path. A mismatch means the path resolved to something other than what the fd is bound to (i.e. it was repointed between the open and the check), so the candidate is rejected rather than trusted. Returns `null` when `p` can't be opened or isn't a regular file (silent skip, matching the previous pre-check), `'outside-root'` when the validated target doesn't resolve inside `rootReal` (or the identity cross-check fails), or `{ fd, stat }` on success — `stat` is the fd's own `fstatSync`, safe to use for the size check. The caller owns the returned fd and must close it. */
function openWithinRoot(rootReal: string, p: string): { fd: number; stat: fs.Stats } | 'outside-root' | 'not-a-file' | null {
  let fd: number
  try {
    fd = fs.openSync(p, 'r')
  } catch {
    // A folder cannot be opened as a file on some hosts: it exists but is not a regular file, which is told apart from a path that is simply absent.
    try {
      return fs.statSync(p).isFile() ? null : 'not-a-file'
    } catch {
      return null
    }
  }

  let ownershipTransferred = false
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile()) return 'not-a-file'

    let realPath: string
    try {
      realPath = fs.realpathSync(p)
    } catch {
      return 'outside-root'
    }

    if (!isPathWithinRoot(rootReal, realPath)) return 'outside-root'

    // Both sides through a handle: on Windows a path stat can report dev 0 for a file whose fstat reports the volume serial, which failed this comparison for every file. See statThroughHandle.
    let realStat: fs.BigIntStats
    try {
      realStat = statThroughHandle(realPath)
    } catch {
      return 'outside-root'
    }
    const fdStat = fs.fstatSync(fd, { bigint: true })
    if (realStat.dev !== fdStat.dev || realStat.ino !== fdStat.ino) return 'outside-root'

    ownershipTransferred = true
    return { fd, stat }
  } finally {
    if (!ownershipTransferred) {
      try {
        fs.closeSync(fd)
      } catch {
        // already closed or invalid; nothing more to do
      }
    }
  }
}

/** The reason a named path that exists but is a folder, device or other non-regular entry is left out of a pack; cmdPack names these on stderr whatever the output style. */
export const NOT_A_FILE_REASON = 'not a regular file'

interface OpenCandidate {
  readonly p: string
  readonly rel: string
  readonly fd: number
  readonly stat: fs.Stats
}

/** Shared by {@link collectFiles} and {@link estimateBudget}: resolve each pattern to its candidate path under `projectRoot`, skip already-`seen` or ignore-matched paths, and validate the survivor doesn't escape the project root via a symlink ({@link openWithinRoot}). Yields an open fd + stat for each valid candidate -- the caller owns the size-limit check (thresholds and skip-message wording differ between the two callers), reading the body, and closing the fd (including via the ignore-match path here, which closes before continuing). `seen` is read-only here; callers add to it themselves once a candidate is fully processed, matching each caller's own "only mark seen on success" contract. */
function* resolveOpenCandidates(
  projectRoot: string,
  patterns: string[],
  rootReal: string,
  ignorePatterns: string[] | undefined,
  seen: ReadonlySet<string>,
  skipped: string[],
): Generator<OpenCandidate> {
  for (const pattern of patterns) {
    const p = path.isAbsolute(pattern) ? pattern : path.join(projectRoot, pattern)
    if (seen.has(p)) continue

    let rel: string
    try {
      rel = path.relative(projectRoot, p).replace(/\\/g, '/')
    } catch {
      skipped.push(`${p} (outside project root)`)
      continue
    }

    const opened = openWithinRoot(rootReal, p)
    if (opened === null) continue
    if (opened === 'not-a-file') {
      skipped.push(`${rel} (${NOT_A_FILE_REASON})`)
      continue
    }
    if (opened === 'outside-root') {
      // The typed path decides the words: a path that already lies outside is not a symlink, and only a link inside the root that resolves outside is one.
      const typedOutside = rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)
      skipped.push(`${rel} (${typedOutside ? 'outside project root' : 'symlink points outside project root'})`)
      continue
    }

    if (ignorePatterns && matches(rel, ignorePatterns)) {
      fs.closeSync(opened.fd)
      continue
    }

    yield { p, rel, fd: opened.fd, stat: opened.stat }
  }
}

// Comment stripping patterns
const PY_LINE_COMMENT_RE = /[ \t]*#(?!!)[^\r\n]*/gm
const CSTYLE_BLOCK_RE = /\/\*.*?\*\//gs
const CSTYLE_LINE_RE = /[ \t]*\/\/[^\r\n]*/gm
const SQL_LINE_RE = /[ \t]*--[^\r\n]*/gm
// A shell `#` opens a comment only at line start or after whitespace, so `$#` and `a#b` are code.
const HASH_LINE_RE = /^[ \t]*#(?!!)[^\r\n]*|[ \t]+#(?!!)[^\r\n]*/gm

// `.m` (MATLAB or Objective-C), `.pl` (Perl or Prolog) and `.t` are left out: this is path-only, and the other language's comments differ.
const CSTYLE_EXTS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.rs', '.go', '.java', '.c', '.cpp', '.h', '.hpp', '.cs', '.kt', '.swift', '.dart', '.mm', '.groovy', '.gvy',
  '.gradle', '.sol', '.glsl', '.vert', '.frag', '.comp', '.geom', '.tesc', '.tese', '.hlsl', '.hlsli', '.wgsl', '.metal',
])
const HASH_COMMENT_EXTS = new Set(['.rb', '.sh', '.bash', '.zsh', '.fish', '.r', '.pl', '.pm', '.nix'])

/** Which quote character (if any) is currently open, tracked as a single mutually-exclusive state rather than independent per-quote-kind toggles -- a line of code is inside at most one kind of string at a time, since a `'`/`` ` `` can't open while a `"`-delimited string is already open (and vice versa). Independent toggles misread e.g. an apostrophe inside a double-quoted string (`"don't panic"`) as opening a single-quoted string that the double-quote's own closer never closes, permanently corrupting every subsequent line's quote state (see languages/common.ts's isInsideStringLiteral, which uses this same single-state approach for the same reason). */
interface QuoteState {
  open: '"' | "'" | '`' | null
  /** True while `open` is a triple-quoted string (a Python triple string, a Java text block), which only its own triple closes. */
  triple?: boolean
}

/** One quote character at `i` in a scan that has already ruled out an escape: opens, closes or leaves `state`, and returns the index of the last character it used (`i + 2` for a triple quote). The three scans below share it so a triple-quoted string is read the same way in each. */
function stepQuote(text: string, i: number, state: QuoteState): number {
  const ch = text[i] as '"' | "'" | '`'
  const tripleCapable = ch === '"' || ch === "'"
  if (state.triple === true) {
    if (ch === state.open && text.startsWith(ch.repeat(3), i)) {
      state.open = null
      state.triple = false
      return i + 2
    }
    return i
  }
  if (state.open === null) {
    state.open = ch
    if (tripleCapable && text.startsWith(ch.repeat(3), i)) {
      state.triple = true
      return i + 2
    }
  } else if (state.open === ch) state.open = null
  return i
}

/** Advances `state` across `text[from, to)`, opening/closing `state.open` on each unescaped quote character. A backslash is only treated as an escape while immediately followed by another character (mirroring `countUnescapedQuotes`'s consecutive-backslash-parity rule), and is otherwise passed through untouched. */
function advanceQuoteState(text: string, from: number, to: number, state: QuoteState): QuoteState {
  let backslashes = 0
  for (let i = from; i < to; i++) {
    const ch = text[i]
    if (ch === '\\') {
      backslashes++
      continue
    }
    if (backslashes % 2 === 0 && (ch === '"' || ch === "'" || ch === '`')) i = stepQuote(text, i, state)
    backslashes = 0
  }
  return state
}

/** Precomputes which quote kind(s) are open at the START of every line in `content`, by running `advanceQuoteState` once over the whole file. Needed so `isInsideStringLiteral` below can tell a comment-like sequence sitting inside a multi-line string (one whose opening quote is on an earlier line) from a real comment - without this, per-line quote counting from a fixed "start of line" always looks "not inside a string" for every line after the one the string actually opened on, since none of that line's own characters include the opening quote. */
/** A language's comment openers as the quote-state scan needs them. `line` is `hash` (a `#` only at line start or after whitespace), `hash-any` (a `#` anywhere outside a string, as in Python), `slash` (`//`), `dash` (`--`), or null for none; `block` says whether slash-star block comments exist. */
interface CommentSyntax {
  line: 'hash' | 'hash-any' | 'slash' | 'dash' | null
  block: boolean
}

function commentSyntax(ext: string): CommentSyntax {
  if (ext === '.py') return { line: 'hash-any', block: false }
  if (ext === '.sql' || ext === '.lua') return { line: 'dash', block: false }
  if (CSTYLE_EXTS.has(ext)) return { line: 'slash', block: true }
  if (HASH_COMMENT_EXTS.has(ext)) return { line: 'hash', block: false }
  return { line: null, block: ext === '.css' || ext === '.scss' }
}

/** True for the languages whose single-quoted string cannot run past its line (a triple-single-quoted one is told apart by the caller): the C family, Python and CSS. Shell, Ruby, Perl, Nix and SQL let one span lines, and an unknown language is left as it was. */
function singleQuoteEndsAtNewline(syntax: CommentSyntax): boolean {
  return syntax.line === 'slash' || syntax.line === 'hash-any' || (syntax.line === null && syntax.block)
}

/** True when a line comment opens at `i`. A `#!` line is not a comment, and `$#` is code, since its `#` follows `$` rather than whitespace. */
function startsLineComment(content: string, i: number, line: CommentSyntax['line']): boolean {
  if (line === null) return false
  if (line === 'slash') return content[i] === '/' && content[i + 1] === '/'
  if (line === 'dash') return content[i] === '-' && content[i + 1] === '-'
  if (content[i] !== '#' || content[i + 1] === '!') return false
  if (line === 'hash-any') return true
  const prev = content[i - 1]
  return prev === undefined || prev === ' ' || prev === '\t' || prev === '\n'
}

/** Precomputes which quote kind(s) are open at the START of every line in `content`, in one pass over the whole file. Comment text is skipped, so an apostrophe in `# don't` or `// don't` cannot open a string that the rest of the file then sits inside. Needed so `isInsideStringLiteral` below can tell a comment-like sequence sitting inside a multi-line string (one whose opening quote is on an earlier line) from a real comment - without this, per-line quote counting from a fixed "start of line" always looks "not inside a string" for every line after the one the string actually opened on, since none of that line's own characters include the opening quote. */
function computeLineStartQuoteStates(content: string, syntax: CommentSyntax): QuoteState[] {
  const states: QuoteState[] = [{ open: null }]
  const state: QuoteState = { open: null }
  let backslashes = 0
  let inLine = false
  let inBlock = false
  for (let i = 0; i < content.length; i++) {
    const ch = content[i]!
    if (ch === '\n') {
      inLine = false
      // An apostrophe in JSX text or a Rust lifetime opens no string: where a single-quoted string ends at its line, it closes here unless a backslash continues it.
      if (state.open === "'" && state.triple !== true && backslashes % 2 === 0 && singleQuoteEndsAtNewline(syntax)) state.open = null
      backslashes = 0
      states.push({ ...state })
      continue
    }
    if (inLine) continue
    if (ch === '\r' && content[i + 1] === '\n') continue
    if (inBlock) {
      if (ch === '*' && content[i + 1] === '/') {
        inBlock = false
        i++
      }
      continue
    }
    if (state.open === null) {
      if (syntax.block && ch === '/' && content[i + 1] === '*') {
        inBlock = true
        i++
        continue
      }
      if (startsLineComment(content, i, syntax.line)) {
        inLine = true
        continue
      }
    }
    if (ch === '\\') {
      backslashes++
      continue
    }
    if (backslashes % 2 === 0 && (ch === '"' || ch === "'" || ch === '`')) {
      // Dart, Groovy, Python and Java let a triple-quoted string run over lines, so one is told apart from a lone quote and closed only by its own triple.
      i = stepQuote(content, i, state)
    }
    backslashes = 0
  }
  return states
}

/** True when `index` (an offset into `text`) falls inside an opening quoted string, tracking state across line boundaries via `lineStates` (see `computeLineStartQuoteStates`) rather than always assuming "not inside a string" at the start of each line - a multi-line string (e.g. a JS template literal or a Python triple-quoted string) that opened on an earlier line is still open on this one. A comment-like sequence (`//`, `#`, `--`) that only appears inside a string's actual content — a URL such as `https://example.com` or a CSS hex color like `#fff` — is left untouched instead of being misread as a real comment opener. */
function isInsideStringLiteral(text: string, index: number, lineStates: QuoteState[]): boolean {
  const lineStart = text.lastIndexOf('\n', index - 1) + 1
  const lineNum = lineNumberOf(text, lineStart)
  const startState = lineStates[lineNum] ?? { open: null }
  const state = advanceQuoteState(text, lineStart, index, { ...startState })
  return state.open !== null
}

/** Newline offsets of the last text asked about, so a scan of many matches costs a binary search each rather than a re-split of the file. */
let newlineIndex: { text: string; offsets: number[] } | null = null

/** Zero-based line number of `index`: the count of newlines before it. */
function lineNumberOf(text: string, index: number): number {
  let cache = newlineIndex
  if (cache === null || cache.text !== text) {
    const offsets: number[] = []
    for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) offsets.push(i)
    cache = { text, offsets }
    newlineIndex = cache
  }
  const at = firstAtOrAfter(cache.offsets, index)
  return at === -1 ? cache.offsets.length : at
}

/** Index of the first element of the sorted `values` that is at least `pos`, or -1 when none is. */
function firstAtOrAfter(values: readonly number[], pos: number): number {
  let lo = 0
  let hi = values.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (values[mid]! < pos) lo = mid + 1
    else hi = mid
  }
  return lo < values.length ? lo : -1
}

/** Applies a line-comment regex, skipping any match that starts inside a string literal. A null `lineStates` means the literal scanner already marked every string span in `skip`. */
function stripLineComments(content: string, pattern: RegExp, lineStates: QuoteState[] | null, skip: Spans = []): string {
  // A match that starts inside a string resumes one character on, so a real comment later on its line still matches. Only the module's global constants reach here: a non-global pattern would never advance and loop forever.
  if (!pattern.global) throw new Error('stripLineComments needs a global pattern')
  pattern.lastIndex = 0
  let out = ''
  let last = 0
  for (let m = pattern.exec(content); m !== null; m = pattern.exec(content)) {
    if ((lineStates !== null && isInsideStringLiteral(content, m.index, lineStates)) || inSpans(skip, m.index)) {
      pattern.lastIndex = m.index + 1
      continue
    }
    out += content.slice(last, m.index)
    last = m.index + m[0].length
  }
  return out + content.slice(last)
}

/** Lua: `--[[ ]]` comments go (newlines kept), `[[ ]]` long strings stay, `--` comments go. An unclosed `--[[` is a line comment and an unclosed `[[` is text. */
const LUA_LONG_OR_COMMENT_RE = /[ \t]*--\[(=*)\[|\[(=*)\[|[ \t]*--[^\r\n]*/g
const LUA_LINE_COMMENT_RE = /[ \t]*--[^\r\n]*/y

/** Offset just past the `]eq]` closing a long bracket opened before `from`, or -1. `misses` keeps the first `from` that found no closer per level, so a later search that starts at or after it is answered without rescanning. */
function luaLongCloseEnd(content: string, eq: string, from: number, misses: Map<string, number>): number {
  const missFrom = misses.get(eq)
  if (missFrom !== undefined && from >= missFrom) return -1
  const at = content.indexOf(`]${eq}]`, from)
  if (at === -1) {
    misses.set(eq, from)
    return -1
  }
  return at + eq.length + 2
}

function stripLuaComments(content: string, lineStates: QuoteState[]): string {
  const re = new RegExp(LUA_LONG_OR_COMMENT_RE)
  const misses = new Map<string, number>()
  let out = ''
  let last = 0
  for (let m = re.exec(content); m !== null; m = re.exec(content)) {
    if (isInsideStringLiteral(content, m.index, lineStates)) {
      re.lastIndex = m.index + 1
      continue
    }
    if (m[2] !== undefined) {
      // A long string keeps its text, so only the scan moves past it.
      const end = luaLongCloseEnd(content, m[2], re.lastIndex, misses)
      re.lastIndex = end === -1 ? m.index + 1 : end
      continue
    }
    const blockEnd = m[1] === undefined ? -1 : luaLongCloseEnd(content, m[1], re.lastIndex, misses)
    out += content.slice(last, m.index)
    if (blockEnd !== -1) {
      out += '\n'.repeat(content.slice(m.index, blockEnd).split('\n').length - 1)
      last = blockEnd
    } else {
      LUA_LINE_COMMENT_RE.lastIndex = m.index
      LUA_LINE_COMMENT_RE.exec(content)
      last = LUA_LINE_COMMENT_RE.lastIndex
    }
    re.lastIndex = last
  }
  return out + content.slice(last)
}

/** Literal text where `#` is not a comment: Nix `''` and `"` strings, Ruby heredocs and quoted strings, Perl regex and quoted literals. Each scanner consumes comments and quoted text in order, so an opener inside them is never seen. */
const NIX_SCAN_RE = /#[^\n]*|"(?:\\[\s\S]|[^"\\])*"|''/g
const RUBY_SCAN_RE = /#[^\n]*|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|<<[~-]?(['"`]?)([A-Za-z_]\w*)\1/g
const PERL_SCAN_RE = /(?<![\w$])#[^\n]*|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|(?:\bm|\bqr|=~\s*)\/(?:\\.|[^/\\\n])*\//g

/** End offset of the Nix indented string opened at `open`; `''$`, `'''` and `''\` are escapes inside it. Returns -1 when it never closes. */
function nixStringEnd(content: string, open: number): number {
  let i = open + 2
  for (;;) {
    const q = content.indexOf("''", i)
    if (q === -1) return -1
    const next = content[q + 2]
    if (next === "'" || next === '$' || next === '\\') {
      i = q + 3
      continue
    }
    return q + 2
  }
}

function nixLiteralSpans(content: string): Spans {
  const spans: Array<[number, number]> = []
  const re = new RegExp(NIX_SCAN_RE)
  for (let m = re.exec(content); m !== null; m = re.exec(content)) {
    if (m[0] === "''") {
      const end = nixStringEnd(content, m.index)
      if (end === -1) break
      spans.push([m.index, end])
      re.lastIndex = end
    } else if (!m[0].startsWith('#')) {
      spans.push([m.index, m.index + m[0].length])
    }
  }
  return spans
}

/** Start offset of each line's first word, keyed by that word, so a heredoc terminator is found in one pass over the lines rather than a rescan per opener. */
function lineWordStarts(content: string): Map<string, number[]> {
  const words = new Map<string, number[]>()
  const re = /^[ \t]*([A-Za-z_]\w*)/gm
  for (let m = re.exec(content); m !== null; m = re.exec(content)) {
    const word = m[1]!
    const start = m.index + m[0].length - word.length
    const starts = words.get(word)
    if (starts === undefined) words.set(word, [start])
    else starts.push(start)
  }
  return words
}

const HEREDOC_TERMINATOR_REST_RE = /[ \t]*\r?(?:\n|$)/y

/** A heredoc body runs from the line after its opener (code after the tag is allowed) to the end of its terminator word, which may be indented and may end in CRLF. */
function rubyLiteralSpans(content: string): Spans {
  const spans: Array<[number, number]> = []
  const words = lineWordStarts(content)
  const re = new RegExp(RUBY_SCAN_RE)
  for (let m = re.exec(content); m !== null; m = re.exec(content)) {
    const tag = m[2]
    if (tag === undefined) {
      if (!m[0].startsWith('#')) spans.push([m.index, m.index + m[0].length])
      continue
    }
    const eol = content.indexOf('\n', m.index + m[0].length)
    if (eol === -1) break
    const starts = words.get(tag) ?? []
    let at = firstAtOrAfter(starts, eol + 1)
    // Only a line holding nothing but the tag ends the body.
    while (at !== -1) {
      const rest = new RegExp(HEREDOC_TERMINATOR_REST_RE)
      rest.lastIndex = starts[at]! + tag.length
      if (rest.test(content)) break
      at = at + 1 < starts.length ? at + 1 : -1
    }
    if (at === -1) continue
    const end = starts[at]! + tag.length
    spans.push([eol + 1, end])
    re.lastIndex = end
  }
  return spans
}

function perlLiteralSpans(content: string): Spans {
  const spans: Array<[number, number]> = []
  const re = new RegExp(PERL_SCAN_RE)
  for (let m = re.exec(content); m !== null; m = re.exec(content)) {
    if (!m[0].startsWith('#')) spans.push([m.index, m.index + m[0].length])
  }
  return spans
}

/** Literal spans for the `#`-comment languages that have literal forms, or null for the rest. */
function hashLiteralSpans(content: string, ext: string): Spans | null {
  if (ext === '.nix') return nixLiteralSpans(content)
  if (ext === '.rb') return rubyLiteralSpans(content)
  if (ext === '.pl' || ext === '.pm') return perlLiteralSpans(content)
  return null
}

/** Sorted, non-overlapping character ranges that a comment match may not start inside. */
type Spans = ReadonlyArray<readonly [number, number]>

const GROOVY_EXTS: ReadonlySet<string> = new Set(['.groovy', '.gvy', '.gradle'])

/** Ranges covered by Groovy slashy (`/.../`) and dollar-slashy (`$/.../$`) strings. The quote-state guard above knows only `"`, `'` and `` ` ``, so a `//` or `/*` inside one of these read as a comment opener and `--strip-comments` truncated the line or ate the middle of the pair -- destroying code rather than comments. Shares {@link matchGroovySlashy} with the indexer's masker so the two layers cannot drift on what counts as a slashy string. */
function groovySlashySpans(content: string, lineStates: QuoteState[]): Array<[number, number]> {
  const spans: Array<[number, number]> = []
  for (let i = 0; i < content.length; i++) {
    const ch = content[i]
    if (ch !== '/' && ch !== '$') continue
    if (isInsideStringLiteral(content, i, lineStates)) continue
    const m = matchGroovySlashy(content, i)
    if (m === null) continue
    spans.push([i, m.end])
    i = m.end - 1
  }
  return spans
}

/** True when `offset` falls inside one of `spans`. */
function inSpans(spans: Spans, offset: number): boolean {
  let lo = 0
  let hi = spans.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const [start, end] = spans[mid]!
    if (offset < start) hi = mid - 1
    else if (offset >= end) lo = mid + 1
    else return true
  }
  return false
}

/** Applies a block-comment regex, skipping any match whose opener starts inside a string literal. A block comment can span multiple lines, but isInsideStringLiteral only needs to check the match's start offset: none of the CSTYLE_EXTS/CSS languages allow an unescaped string literal to span multiple lines, so if the block-comment opener is inside a string, the whole match is part of that string's content. */
function stripBlockComments(content: string, pattern: RegExp, lineStates: QuoteState[], skip: Spans = [], lineComment: CommentSyntax['line'] = null): string {
  const re = pattern // a module-level global pattern; the loop below is synchronous, and lastIndex is reset on both ends
  re.lastIndex = 0
  let out = ''
  let last = 0
  for (let m = re.exec(content); m !== null; m = re.exec(content)) {
    if (isInsideStringLiteral(content, m.index, lineStates) || inSpans(skip, m.index)) continue
    // A slash-star after a line-comment marker is comment text; the scan resumes just past it, since the real block comment may start before the match's own closer.
    if (opensAfterLineComment(content, m.index, lineStates, lineComment)) {
      re.lastIndex = m.index + 2
      continue
    }
    out += content.slice(last, m.index) + '\n'.repeat(m[0].split('\n').length - 1)
    last = m.index + m[0].length
  }
  re.lastIndex = 0
  return out + content.slice(last)
}

/** True when a line comment opens earlier on the line of `offset`, outside any string and any block comment that opened on that line: a block opener after it is comment text, and a match from it would eat the code below. */
function opensAfterLineComment(text: string, offset: number, lineStates: QuoteState[], line: CommentSyntax['line']): boolean {
  if (line === null) return false
  const lineStart = text.lastIndexOf('\n', offset - 1) + 1
  const state: QuoteState = { ...(lineStates[lineNumberOf(text, lineStart)] ?? { open: null }) }
  let backslashes = 0
  let inBlock = false
  for (let i = lineStart; i < offset; i++) {
    const ch = text[i]!
    if (inBlock) {
      if (ch === '*' && text[i + 1] === '/') {
        inBlock = false
        i++
      }
      continue
    }
    if (state.open === null) {
      if (ch === '/' && text[i + 1] === '*') {
        inBlock = true
        i++
        continue
      }
      if (startsLineComment(text, i, line)) return true
    }
    if (ch === '\\') {
      backslashes++
      continue
    }
    if (backslashes % 2 === 0 && (ch === '"' || ch === "'" || ch === '`')) i = stepQuote(text, i, state)
    backslashes = 0
  }
  return false
}

const JS_REGEX_EXTS: ReadonlySet<string> = new Set(['.ts', '.tsx', '.js', '.jsx'])
const REGEX_MARK = '\uE000'
const REGEX_PRECEDERS = new Set(['(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '~', '^'])
const REGEX_KEYWORDS = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await'])

/** End offset (past the closing slash) of a regex literal opening at `start`, or -1 when the line holds no closing slash. */
function regexLiteralEnd(content: string, start: number): number {
  let inClass = false
  for (let i = start + 1; i < content.length; i++) {
    const ch = content[i]
    if (ch === '\n' || ch === '\r') return -1
    if (ch === '\\') i++
    else if (ch === '[') inClass = true
    else if (ch === ']') inClass = false
    else if (ch === '/' && !inClass) return i + 1
  }
  return -1
}

/** True when a `/` at `at` can open a regex: the last code token before it is an operator, an opening bracket, a keyword, or nothing. A `)`, `]`, `}`, name or number before it makes it a division; `}` is unclear and counts as a division so the text is kept as before. */
function slashOpensRegex(content: string, at: number, prevCodeEnd: number): boolean {
  if (prevCodeEnd < 0) return true
  const prev = content[prevCodeEnd]!
  if (prev === '}' || prev === ')' || prev === ']') return false
  // `</div>`: a slash directly after `<` closes a JSX tag; `a < /re/` with a space still opens a regex
  if (prev === '<' && prevCodeEnd === at - 1) return false
  if ((prev === '+' || prev === '-') && content[prevCodeEnd - 1] === prev) return false
  if (REGEX_PRECEDERS.has(prev)) return true
  let from = prevCodeEnd
  while (from > 0 && /[A-Za-z0-9_$]/.test(content[from - 1]!)) from--
  return at > prevCodeEnd && REGEX_KEYWORDS.has(content.slice(from, prevCodeEnd + 1))
}

/** Swaps each JS regex literal for a mark that holds no quote, slash or newline, so the quote-state scan and the comment passes cannot misread its body; `restore` puts them back. A null result means the text already holds the mark, and the caller leaves it alone. */
function maskRegexLiterals(content: string): { masked: string; regexes: string[] } | null {
  if (content.includes(REGEX_MARK)) return null
  const regexes: string[] = []
  let out = ''
  let last = 0
  let prevCodeEnd = -1
  const templateDepths: number[] = []
  let braces = 0
  for (let i = 0; i < content.length; i++) {
    const ch = content[i]!
    const next = content[i + 1]
    if (ch === '/' && next === '/') {
      const nl = content.indexOf('\n', i)
      if (nl === -1) break
      i = nl - 1
      continue
    }
    if (ch === '/' && next === '*') {
      const close = content.indexOf('*/', i + 2)
      if (close === -1) break
      i = close + 1
      continue
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1
      while (j < content.length && content[j] !== ch && content[j] !== '\n') j += content[j] === '\\' ? 2 : 1
      i = j
      prevCodeEnd = i
      continue
    }
    if (ch === '`' || (ch === '}' && templateDepths.length > 0 && templateDepths[templateDepths.length - 1] === braces)) {
      if (ch === '}') templateDepths.pop()
      let j = i + 1
      while (j < content.length && content[j] !== '`' && !(content[j] === '$' && content[j + 1] === '{')) j += content[j] === '\\' ? 2 : 1
      if (content[j] === '$') {
        templateDepths.push(braces)
        i = j + 1
        prevCodeEnd = i
        continue
      }
      i = j
      prevCodeEnd = i
      continue
    }
    if (ch === '/' && slashOpensRegex(content, i, prevCodeEnd)) {
      const end = regexLiteralEnd(content, i)
      if (end !== -1) {
        out += content.slice(last, i) + REGEX_MARK + regexes.length + REGEX_MARK
        regexes.push(content.slice(i, end))
        last = end
        i = end - 1
        prevCodeEnd = i
        continue
      }
    }
    if (ch === '{') braces++
    else if (ch === '}') braces--
    if (ch !== ' ' && ch !== '\t' && ch !== '\n' && ch !== '\r') prevCodeEnd = i
  }
  return { masked: out + content.slice(last), regexes }
}

function restoreRegexLiterals(text: string, regexes: string[]): string {
  return text.replace(new RegExp(`${REGEX_MARK}(\\d+)${REGEX_MARK}`, 'g'), (_m, n: string) => regexes[Number(n)]!)
}

export function stripComments(content: string, filePath: string): string {
  const ext = path.extname(filePath).toLowerCase()
  if (JS_REGEX_EXTS.has(ext)) {
    const masking = maskRegexLiterals(content)
    if (masking !== null && masking.regexes.length > 0) {
      return restoreRegexLiterals(stripCommentsOf(masking.masked, ext), masking.regexes)
    }
  }
  return stripCommentsOf(content, ext)
}

function stripCommentsOf(content: string, ext: string): string {
  const syntax = commentSyntax(ext)
  const lineStates = computeLineStartQuoteStates(content, syntax)

  if (ext === '.py') {
    return stripLineComments(content, PY_LINE_COMMENT_RE, lineStates)
  }

  if (ext === '.lua') {
    return stripLuaComments(content, lineStates)
  }

  if (ext === '.sql') {
    return stripLineComments(content, SQL_LINE_RE, lineStates)
  }

  if (CSTYLE_EXTS.has(ext)) {
    const groovy = GROOVY_EXTS.has(ext)
    content = stripBlockComments(content, CSTYLE_BLOCK_RE, lineStates, groovy ? groovySlashySpans(content, lineStates) : [], syntax.line)
    // Block stripping shifts every offset after the first comment it removes, so the line pass re-reads both the quote states and the slashy spans from the content it will actually walk.
    const afterStates = computeLineStartQuoteStates(content, syntax)
    return stripLineComments(content, CSTYLE_LINE_RE, afterStates, groovy ? groovySlashySpans(content, afterStates) : [])
  }

  if (HASH_COMMENT_EXTS.has(ext)) {
    const scanned = hashLiteralSpans(content, ext)
    return stripLineComments(content, HASH_LINE_RE, scanned === null ? lineStates : null, scanned ?? [])
  }

  if (ext === '.css' || ext === '.scss') {
    return stripBlockComments(content, CSTYLE_BLOCK_RE, lineStates)
  }

  return content
}

// Secret patterns
const SECRET_PATTERNS: Array<[string, RegExp]> = [
  ['AWS access key', /AKIA[0-9A-Z]{16}/],
  ['AWS secret key', /(?:aws|AWS).{0,20}secret.{0,20}["']([A-Za-z0-9/+]{40})["']/],
  ['GitHub token', /(?:gh[pousr]_|github_pat_)[A-Za-z0-9]{36,255}/],
  ['Generic API key', /(?:api[_-]?key|apikey|api_secret)[\s"']*[:=][\s"']*([A-Za-z0-9_\\-]{20,})/i],
  ['Bearer token', /(?:authorization):\s*bearer\s+([A-Za-z0-9\-._~+/]+=*)/i],
  ['Private key block', /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/],
  ['Stripe key', /sk_(?:live|test)_[A-Za-z0-9]{24,}/],
  ['OpenAI key', /sk-[A-Za-z0-9]{32,}/],
  ['Slack webhook', /https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]+\/B[A-Z0-9]+\/[A-Za-z0-9]+/],
  ['Google API key', /AIza[0-9A-Za-z\-_]{35}/],
  ['Database URL', /(?:postgres|mysql|mongodb(?:\+srv)?):\/\/[^:]+:[^@\s]+@[^\s]+/i],
  ['Password literal', /(?:password|passwd|pwd)\s*[:=]\s*["']([^"']{6,})["']/i],
]

const REDACTABLE_KIND = 'Secret assignment'

/** The redaction pass's own built-in patterns only: strict mode and custom patterns would turn a report into noise. */
function builtinRedactionConfig(): Config {
  const config = loadConfigOrDefaults(loadConfig)
  return { ...config, redaction: { ...config.redaction, strict: false, custom_patterns: [] } }
}

const VALUE_WORD = /[^\s"'`=:;,(){}[\]<>]{6,}/g

/** Whether the redaction pass masks a word of six or more characters with a digit in it. limit: a masked value of letters only is not reported, since the pass also masks plain names (`let hasToken = false`) revisit-when: a report of a missed letters-only password. */
function masksKeyLikeWord(line: string, config: Config): boolean {
  const { text, count } = redactSecrets(line, config)
  if (count === 0) return false
  return (line.match(VALUE_WORD) ?? []).some((word) => /\d/.test(word) && !text.includes(word))
}

const SAFE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.pdf', '.lock'])

export function scanSecrets(files: PackFile[]): SecretHit[] {
  const hits: SecretHit[] = []
  const redactConfig = builtinRedactionConfig()
  for (const pf of files) {
    if (SAFE_EXTS.has(path.extname(pf.path).toLowerCase())) {
      continue
    }
    for (const [lineno, line] of sourceLines(pf.content).entries()) {
      // A line the table above names keeps its kind; any other line the redaction pass would mask is reported under one more kind.
      const named = SECRET_PATTERNS.find(([, pattern]) => pattern.test(line))
      const kind = named?.[0] ?? (masksKeyLikeWord(line, redactConfig) ? REDACTABLE_KIND : undefined)
      if (kind !== undefined) {
        hits.push({ rel_path: pf.rel_path, line: lineno + 1, kind, snippet: line.trim().slice(0, 80) })
      }
    }
  }
  return hits
}

const MAX_PACK_TOTAL_BYTES = 256 * 1024 * 1024

/** What an image costs the model: the same visual-token count `image-meta` prints, from the header alone. Null when the header cannot be read. */
function imageVisualTokens(data: Buffer): number | null {
  const meta = probeBufferMeta(data)
  if (meta === null || meta.width <= 0 || meta.height <= 0) return null
  return visionTokens(meta.width, meta.height, loadConfig().image_shrink.vision_tier)
}

/** A UTF-16 or UTF-32 file that starts with its byte order mark: it holds NUL bytes but decodeSource reads it as text. */
function hasWideTextMark(data: Buffer): boolean {
  const encoding = detectSourceEncoding(data)
  return encoding !== 'utf8' && encoding !== 'utf8-bom'
}

/** A file whose bytes are not text: a known binary extension, or a NUL byte in the first 8 KB of a file with no UTF-16 or UTF-32 byte order mark. */
function looksBinary(p: string, data: Buffer): boolean {
  if (NON_TEXT_ASSET_EXTENSIONS.has(path.extname(p).toLowerCase())) return true
  return !hasWideTextMark(data) && data.subarray(0, 8000).includes(0)
}

export function collectFiles(
  projectRoot: string,
  patterns: string[],
  opts: {
    ignore_patterns?: string[]
    max_file_bytes?: number
    do_strip_comments?: boolean
    /** Stop reading as soon as the running token count passes this; the result is then marked `over_budget`. */
    budget_tokens?: number
    /** Total bytes read when no budget is given; later files go to `skipped`. Defaults to 256 MiB. */
    max_total_bytes?: number
  } = {},
): PackResult {
  const result: PackResult = { files: [], skipped: [], total_lines: 0, total_tokens: 0 }
  const maxTotalBytes = opts.max_total_bytes ?? MAX_PACK_TOTAL_BYTES
  let totalBytes = 0
  const seen = new Set<string>()
  const rootResolved = path.resolve(projectRoot)
  let rootReal: string
  try {
    rootReal = fs.realpathSync(rootResolved)
  } catch {
    rootReal = rootResolved
  }
  const maxFileBytes = opts.max_file_bytes ?? 2 * 1024 * 1024

  for (const { p, rel, fd, stat } of resolveOpenCandidates(projectRoot, patterns, rootReal, opts.ignore_patterns, seen, result.skipped)) {
    try {
      // A denied file is skipped before its bytes are read; one omitted line names path and rule, never text.
      const denial = readDenial(p)
      if (denial !== null) {
        noteOmitted(denial)
        result.skipped.push(`${rel} (denied by the host Read rules)`)
        continue
      }
      const size = stat.size
      if (size > maxFileBytes) {
        result.skipped.push(`${rel} (too large: ${Math.floor(size / 1024)}KB)`)
        continue
      }
      if (opts.budget_tokens === undefined && totalBytes + size > maxTotalBytes) {
        result.skipped.push(`${rel} (past the total byte ceiling of ${Math.floor(maxTotalBytes / (1024 * 1024))}MB)`)
        continue
      }

      let content: string
      try {
        const raw = fs.readFileSync(fd)
        // An image or other binary file is never decoded as text into the bundle; an image is named with what it would cost the model.
        if (isImagePath(p)) {
          const visual = imageVisualTokens(raw)
          result.skipped.push(visual === null ? `${rel} (image, not packed as text)` : `${rel} (image, ~${visual} tokens as an image; not packed as text)`)
          continue
        }
        if (looksBinary(p, raw)) {
          result.skipped.push(`${rel} (binary file, not packed)`)
          continue
        }
        // A pack glob sweeps whole directories, so a tracked .env lands in the bundle without anyone naming it. Redact its values, keeping the keys. See dotenv_redact.ts.
        content = redactIfDotenv(p, decodeSource(raw))
      } catch {
        result.skipped.push(`${rel} (unreadable)`)
        continue
      }

      if (opts.do_strip_comments) {
        content = stripComments(content, p)
      }

      seen.add(p)
      const lines = content === '' ? 0 : sourceLines(content).length - (content.endsWith('\n') || content.endsWith('\r') ? 1 : 0)
      const tokens = estimateTokens(content)
      const pf: PackFile = {
        path: p,
        rel_path: rel,
        content,
        lines,
        tokens,
      }
      result.files.push(pf)
      result.total_lines += lines
      result.total_tokens += tokens
      totalBytes += size
      if (opts.budget_tokens !== undefined && result.total_tokens > opts.budget_tokens) {
        result.over_budget = true
        break
      }
    } finally {
      fs.closeSync(fd)
    }
  }

  return result
}

export function collectFromStdin(
  projectRoot: string,
  opts: {
    ignore_patterns?: string[]
    max_file_bytes?: number
    do_strip_comments?: boolean
  } = {},
): PackResult {
  const input = fs.readFileSync(0, 'utf8')
  const names = input
    .split('\n')
    .map((ln) => ln.trim())
    .filter((ln) => ln.length > 0)
    .map((ln) => (ln.length > 1 && ln.startsWith('"') && ln.endsWith('"') ? unquoteGitPath(ln.slice(1, -1)) : ln))
  // `git diff --name-only` names files from the repository root, which is not the current folder when run from a subfolder; the folder wins when it has the file.
  let gitRoot: string | undefined
  const resolved: string[] = []
  const dropped: string[] = []
  for (const name of names) {
    if (path.isAbsolute(name) || fs.existsSync(path.join(projectRoot, name))) {
      resolved.push(name)
      continue
    }
    gitRoot ??= resolveProjectRoot({ project: projectRoot })
    const atRoot = path.join(gitRoot, name)
    if (fs.existsSync(atRoot)) resolved.push(atRoot)
    else dropped.push(name)
  }
  // A file found only at the repository root lies outside the current folder, which collectFiles refuses, so the root is the base then.
  const base = gitRoot !== undefined && resolved.some((p) => path.isAbsolute(p) && !isInsideRoot(p, projectRoot)) ? gitRoot : projectRoot
  const result = collectFiles(base, resolved.map((p) => (path.isAbsolute(p) ? p : path.join(projectRoot, p))), opts)
  for (const name of dropped) result.skipped.push(`${name} (not found under the current folder or the repository root)`)
  return result
}

function addLineNumbers(content: string): string {
  const lines = sourceLines(content)
  const width = String(lines.length).length
  return lines.map((line, i) => `${String(i + 1).padStart(width, ' ')}  ${line}`).join('\n')
}

/** Length of the longest run of consecutive backticks in `text`, in one linear pass. */
function longestBacktickRun(text: string): number {
  let longest = 0
  let run = 0
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 96) {
      run++
      if (run > longest) longest = run
    } else {
      run = 0
    }
  }
  return longest
}

export function formatMarkdown(
  result: PackResult,
  opts: { line_numbers?: boolean; instruction?: string } = {},
): string {
  const parts: string[] = []
  const n = result.files.length
  const noun = n === 1 ? 'file' : 'files'

  parts.push('# Packed context\n')
  parts.push(`> **${n} ${noun} · ~${result.total_tokens.toLocaleString()} tokens**\n`)

  if (result.files.length > 0) {
    parts.push('>')
    parts.push('> | # | File | Lines | ~Tokens |')
    parts.push('> |---|------|-------|---------|')
    let rowNum = 1
    for (let i = 0; i < result.files.length; i++) {
      const pf = result.files[i]
      if (!pf) continue
      parts.push(
        `> | ${rowNum} | \`${pf.rel_path}\` | ${pf.lines.toLocaleString()} | ${pf.tokens.toLocaleString()} |`,
      )
      rowNum++
    }
    parts.push('')
  }

  if (result.skipped.length > 0) {
    const skipped = result.skipped.slice(0, 3).join(', ')
    const ellipsis = result.skipped.length > 3 ? '...' : ''
    parts.push(`> *Skipped ${countNoun(result.skipped.length, 'file')}: ${skipped}${ellipsis}*\n`)
  }

  parts.push('---\n')

  for (let i = 0; i < result.files.length; i++) {
    const pf = result.files[i]
    if (!pf) continue
    const body = opts.line_numbers ? addLineNumbers(pf.content) : pf.content
    const lang = getLang(pf.path)
    parts.push(`## \`${pf.rel_path}\`\n`)
    // A fence longer than any backtick run in the body, so a file holding its own triple-backtick block cannot close the fence early.
    const fence = '`'.repeat(Math.max(3, longestBacktickRun(body) + 1))
    parts.push(`${fence}${lang}`)
    parts.push(body.trimEnd())
    parts.push(`${fence}\n`)
  }

  if (opts.instruction) {
    parts.push('---\n')
    parts.push('## Instructions\n')
    parts.push(opts.instruction.trimEnd())
    parts.push('')
  }

  return parts.join('\n')
}

function escapeXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

export function formatXml(result: PackResult, opts: { line_numbers?: boolean; instruction?: string } = {}): string {
  const parts: string[] = ['<documents>']

  let docNum = 1
  for (let i = 0; i < result.files.length; i++) {
    const pf = result.files[i]
    if (!pf) continue
    const body = opts.line_numbers ? addLineNumbers(pf.content) : pf.content
    const escaped = escapeXml(body)
    parts.push(`<document index="${docNum}">`)
    const escSrc = escapeXml(pf.rel_path)
    parts.push(`<source>${escSrc}</source>`)
    parts.push(`<document_content>\n${escaped}\n</document_content>`)
    parts.push('</document>')
    docNum++
  }

  if (opts.instruction) {
    parts.push(`<document index="${docNum}">`)
    parts.push('<source>instructions</source>')
    const escInst = escapeXml(opts.instruction)
    parts.push(`<document_content>\n${escInst}\n</document_content>`)
    parts.push('</document>')
  }

  parts.push('</documents>')
  return parts.join('\n')
}

export function formatPlain(
  result: PackResult,
  opts: { line_numbers?: boolean; instruction?: string } = {},
): string {
  const sep = '='.repeat(60)
  const parts: string[] = []
  const n = result.files.length
  const noun = n === 1 ? 'file' : 'files'
  parts.push(`${n} ${noun} · ~${result.total_tokens.toLocaleString()} tokens total\n`)

  for (let i = 0; i < result.files.length; i++) {
    const pf = result.files[i]
    if (!pf) continue
    const body = opts.line_numbers ? addLineNumbers(pf.content) : pf.content
    parts.push(sep)
    parts.push(`File: ${pf.rel_path}  (${pf.lines.toLocaleString()} lines, ~${pf.tokens.toLocaleString()} tokens)`)
    parts.push(sep)
    parts.push(body.trimEnd())
    parts.push('')
  }

  if (opts.instruction) {
    parts.push(sep)
    parts.push('Instructions')
    parts.push(sep)
    parts.push(opts.instruction.trimEnd())
    parts.push('')
  }

  return parts.join('\n')
}

export function formatPack(
  result: PackResult,
  style: string,
  opts: { line_numbers?: boolean; instruction?: string } = {},
): string {
  if (style === 'xml') {
    return formatXml(result, opts)
  }
  if (style === 'plain') {
    return formatPlain(result, opts)
  }
  if (style !== 'markdown') {
    throw new Error(`Unknown style ${JSON.stringify(style)}; expected one of: markdown, xml, plain`)
  }
  return formatMarkdown(result, opts)
}

export function estimateBudget(
  projectRoot: string,
  patterns: string[],
  opts: { ignore_patterns?: string[]; max_file_bytes?: number } = {},
): BudgetResult {
  const result: BudgetResult = { entries: [], skipped: [], total_lines: 0, total_tokens: 0 }
  const seen = new Set<string>()
  const rootResolved = path.resolve(projectRoot)
  let rootReal: string
  try {
    rootReal = fs.realpathSync(rootResolved)
  } catch {
    rootReal = rootResolved
  }
  const maxFileBytes = opts.max_file_bytes ?? 10 * 1024 * 1024

  for (const { p, rel, fd, stat } of resolveOpenCandidates(projectRoot, patterns, rootReal, opts.ignore_patterns, seen, result.skipped)) {
    try {
      const denial = readDenial(p)
      if (denial !== null) {
        noteOmitted(denial)
        result.skipped.push(`${rel} (denied by the host Read rules)`)
        continue
      }
      const size = stat.size
      if (size > maxFileBytes) {
        result.skipped.push(`${rel} (>${Math.floor(maxFileBytes / 1024 / 1024)}MB)`)
        continue
      }

      let lines: number
      let tokens: number
      try {
        const data = fs.readFileSync(fd)
        if (isImagePath(p)) {
          const visual = imageVisualTokens(data)
          if (visual === null) {
            result.skipped.push(`${rel} (image, size not readable)`)
            continue
          }
          seen.add(p)
          result.entries.push({ rel_path: rel, lines: 0, tokens: visual, size_bytes: size })
          result.total_tokens += visual
          continue
        }
        if (looksBinary(p, data)) {
          result.skipped.push(`${rel} (binary file, not counted)`)
          continue
        }
        const wide = hasWideTextMark(data)
        lines = wide ? countContentLines(decodeSource(data)) : countContentLines(data)
        const tokenSampleSize = Math.min(100000, data.length)
        const text = wide ? decodeSource(data.subarray(0, tokenSampleSize)) : data.toString('utf8', 0, tokenSampleSize)
        const sampleTokens = estimateTokens(text)
        // Extrapolate the same way `lines` does above -- estimateTokens only saw the first tokenSampleSize bytes, so for a file bigger than that sample this must be scaled up by the truncation ratio or large files silently report a tiny fraction of their real token count (e.g. a 1MB file capped at ~25000 tokens instead of ~255000).
        tokens = data.length > tokenSampleSize ? Math.ceil(sampleTokens * (data.length / tokenSampleSize)) : sampleTokens
      } catch {
        result.skipped.push(`${rel} (unreadable)`)
        continue
      }

      seen.add(p)
      const entry: BudgetEntry = { rel_path: rel, lines, tokens, size_bytes: size }
      result.entries.push(entry)
      result.total_lines += lines
      result.total_tokens += tokens
    } finally {
      fs.closeSync(fd)
    }
  }

  result.entries.sort((a, b) => b.tokens - a.tokens)
  return result
}

export function formatBudgetText(result: BudgetResult, contextK?: number): string {
  if (result.entries.length === 0 && result.skipped.length === 0) {
    return 'No files matched.'
  }

  // Reduce instead of Math.max(...array): spreading a large project's file list as call arguments blows the engine's call-stack limit (RangeError: Maximum call stack size exceeded) well within realistic file counts -- see transcript_extract.ts's durationSeconds for the same fix applied to a different large-array Math.max spread.
  const colW = result.entries.reduce((max, e) => Math.max(max, e.rel_path.length), 4)
  const lines: string[] = [
    `  ${'File'.padEnd(colW, ' ')}  ${'Lines'.padStart(6, ' ')}  ${'~Tokens'.padStart(8, ' ')}`,
    `  ${'-'.repeat(colW)}  ${'-'.repeat(6)}  ${'-'.repeat(8)}`,
  ]

  for (const e of result.entries) {
    lines.push(`  ${e.rel_path.padEnd(colW, ' ')}  ${String(e.lines).padStart(6, ' ')}  ${String(e.tokens).padStart(8, ' ')}`)
  }

  lines.push(`  ${'-'.repeat(colW)}  ${'-'.repeat(6)}  ${'-'.repeat(8)}`)

  let pct = ''
  if (contextK) {
    pct = `  (${Math.round((result.total_tokens / (contextK * 1000)) * 100)}% of ${contextK}K)`
  }
  lines.push(
    `  ${'Total'.padEnd(colW, ' ')}  ${String(result.total_lines).padStart(6, ' ')}  ${String(result.total_tokens).padStart(8, ' ')}${pct}`,
  )

  if (result.skipped.length > 0) {
    const skipped = result.skipped.slice(0, 5).join(', ')
    const ellipsis = result.skipped.length > 5 ? '...' : ''
    lines.push(`\n  Skipped: ${skipped}${ellipsis}`)
  }

  return lines.join('\n')
}

const C_ESCAPES: Readonly<Record<string, number>> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 }

// Decodes the C-style quoting git puts around a path with a quote, backslash, control character or (under core.quotePath) non-ASCII byte: `\"`, `\\`, `\t`, `\n` and so on, plus `\ooo` octal bytes that together form UTF-8. Lives in pack.ts, which `read_git.ts` imports, so the cli import cycle stays closed and the hook-loaded paths.ts stays small.
export function unquoteGitPath(quoted: string): string {
  const bytes: number[] = []
  for (let i = 0; i < quoted.length; i++) {
    const cp = quoted.codePointAt(i) as number
    if (cp !== 92) {
      bytes.push(...Buffer.from(String.fromCodePoint(cp), 'utf8'))
      if (cp > 0xffff) i += 1
      continue
    }
    const next = quoted.charAt(i + 1)
    const octal = /^[0-7]{3}/.exec(quoted.slice(i + 1, i + 4))
    if (octal !== null) {
      bytes.push(parseInt(octal[0], 8))
      i += 3
    } else if (C_ESCAPES[next] !== undefined) {
      bytes.push(C_ESCAPES[next])
      i += 1
    } else {
      bytes.push(92)
    }
  }
  return Buffer.from(bytes).toString('utf8')
}

/** Shared helpers for regex-based language adapters. Mirrors the subset of `src/token_goat/languages/common.py` that the TS adapters actually need: line-index building, offset→line conversion, comment stripping, and a simple symbol emitter used by the index adapters. */

import type { SymbolEntry } from '../parser_types.js'
import { escapeRegExp } from '../util.js'
import { MAX_SYMBOLS_PER_FILE } from '../constants.js'
import { precedingDocComment, type DocCommentStyle } from '../doc_comment.js'

// --------------------------------------------------------------------------- Line-index helpers ---------------------------------------------------------------------------

/** Build an array of character offsets for the start of each line (0-indexed). Element 0 is always 0 (start of file). Used for O(log n) offset→line lookups. */
export function buildLineIndex(text: string): number[] {
  const idx: number[] = [0]
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') idx.push(i + 1)
  }
  return idx
}

/** Convert a character offset to a 1-based line number using binary search. */
export function offsetToLine(lineIndex: readonly number[], offset: number): number {
  let lo = 0
  let hi = lineIndex.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    const lineStart = lineIndex[mid]
    if (lineStart === undefined || lineStart > offset) {
      hi = mid - 1
    } else {
      lo = mid
    }
  }
  return lo + 1
}

/** The text of one 1-based line, trimmed, read through a {@link buildLineIndex} rather than by splitting the document. Splitting to reach one line costs the whole file every time it is called, which is invisible on a file a human wrote and quadratic on a generated one: an adapter that called it once per regex match took 1.3 s on a 1.2 MB single-line template and 84 ms on a 290 KB one, four times the work for twice the input. Shared so that no adapter has to remember not to write `content.split('\n')[line - 1]` again. */
export function lineTextAt(content: string, lineIndex: readonly number[], line: number): string {
  const start = lineIndex[line - 1]
  if (start === undefined) return ''
  const next = lineIndex[line]
  return content.slice(start, next === undefined ? content.length : next - 1).trim()
}

// --------------------------------------------------------------------------- Comment stripping ---------------------------------------------------------------------------

/** Strip C-style block comments (/* ... *\/) and optional line comments. */
export function stripCstyleComments(
  text: string,
  lineCommentRe?: RegExp,
  opts: StripStringOpts = {},
): string {
  // Strip block comments first, quote-aware (like isInsideStringLiteral) so a stray "/*" inside a string literal is not mistaken for a real comment opener. Comment content is blanked with spaces (not removed) so line/column offsets are preserved. Delegates the actual per-line scan to `stripBlockCommentSpan` (below), threading `inComment` across lines the same way that function's own doc comment describes -- this used to duplicate that scan inline; the two drifting out of sync was a real risk since both are on the tree-sitter-adapter critical path.
  const lines = text.split('\n')
  let inComment = false
  const outLines: string[] = []
  for (const line of lines) {
    const { code, inComment: nextInComment } = stripBlockCommentSpan(line, inComment, opts)
    outLines.push(code)
    inComment = nextInComment
  }
  let out = outLines.join('\n')
  if (lineCommentRe !== undefined) {
    out = out.replace(lineCommentRe, (m) => ' '.repeat(m.length))
  }
  return out
}

/** Strip XML/HTML ``<!-- ... -->`` block comments. Comment content is blanked with spaces (not removed), and newlines inside a multi-line comment are preserved as-is, so line/column offsets are unaffected downstream — mirrors `stripCstyleComments`'s span-blanking approach for `/* ... *\/` comments, just with the `<!--`/`-->` delimiters instead of `/*`/`*\/`. */
export function stripXmlComments(text: string): string {
  const lines = text.split('\n')
  let inComment = false
  const outLines: string[] = []
  for (const line of lines) {
    let result = ''
    let j = 0
    while (j < line.length) {
      if (!inComment) {
        const open = line.indexOf('<!--', j)
        if (open === -1) {
          result += line.slice(j)
          break
        }
        result += line.slice(j, open)
        const close = line.indexOf('-->', open + 4)
        if (close === -1) {
          result += ' '.repeat(line.length - open)
          inComment = true
          break
        }
        result += ' '.repeat(close + 3 - open)
        j = close + 3
        inComment = false
      } else {
        const close = line.indexOf('-->', j)
        if (close === -1) {
          result += ' '.repeat(line.length - j)
          break
        }
        result += ' '.repeat(close + 3 - j)
        j = close + 3
        inComment = false
      }
    }
    outLines.push(result)
  }
  return outLines.join('\n')
}

/** End of a JS template literal opening at `content[start]`, with `${ ... }` holes read as code: a backtick, brace or quote inside a hole belongs to the hole, and a nested template or string is scanned in place. The frames live in an array, so input nested ten thousand deep costs heap and never stack. Every caller of {@link scanQuotedStringEnd} reads JS/TS (stripJsComments, the SFC blanker, the baseline doubt check) or HCL, which only passes `"`; `${` means nothing to Go raw strings or shell backticks, and none of them reaches this scan. */
function scanTemplateEnd(content: string, start: number): number {
  const n = content.length
  // Each frame is the open brace count of a hole, or -1 for template text.
  const frames: number[] = [-1]
  // The last non-blank character of the current hole, which decides whether a `/` opens a regex; -1 at a hole's start.
  let lastSig = -1
  let regexGiveUpUntil = -1
  let j = start + 1
  while (j < n) {
    const top = frames.length - 1
    const c = content[j]
    if (frames[top] === -1) {
      if (c === '\\' && j + 1 < n) j += 2
      else if (c === '`') {
        frames.pop()
        j++
        if (frames.length === 0) return j
        lastSig = j - 1
        continue
      } else if (c === '$' && content[j + 1] === '{') {
        frames.push(1)
        lastSig = -1
        j += 2
      } else j++
      continue
    }
    if (c === '/' && content[j + 1] === '/') {
      const eol = content.indexOf('\n', j)
      j = eol < 0 ? n : eol
      continue
    }
    if (c === '/' && content[j + 1] === '*') {
      const close = content.indexOf('*/', j + 2)
      j = close < 0 ? n : close + 2
      continue
    }
    // The same rule baseline.ts applies to a `/`: a regex literal after an operator or keyword, a division after an operand. A start with no close on its line gives up for the rest of that line, so a run of unclosed starts is scanned once and the scan stays linear.
    if (c === '/' && j >= regexGiveUpUntil && startsRegexLiteral(content, lastSig)) {
      const end = regexLiteralEnd(content, j)
      if (end > 0) {
        lastSig = end - 1
        j = end
        continue
      }
      const eol = content.indexOf('\n', j)
      regexGiveUpUntil = eol < 0 ? n : eol
    }
    if (c === '{') frames[top] = (frames[top] ?? 0) + 1
    else if (c === '}') {
      frames[top] = (frames[top] ?? 0) - 1
      if (frames[top] === 0) frames.pop()
    } else if (c === '`') {
      frames.push(-1)
    } else if (c === '"' || c === "'") {
      j = scanQuotedStringEnd(content, j)
      lastSig = j - 1
      continue
    }
    if (!/\s/.test(c ?? '')) lastSig = j
    j++
  }
  return n
}

/** Blanks `//` and `/* *\/` JS/TS comments in a single linear scan that copies every quoted-string and backtick template-literal span through untouched, leaving their content intact for callers that still need to read it afterward (e.g. matching an import path inside its quotes). A `"`/`'` string is treated as implicitly closed by a raw newline (a `"`/`'` string can never legally contain one), while a backtick template literal is allowed to span real newlines since it can legitimately do so in JS. */
/** Scan a `"`/`'`/`` ` ``-quoted string literal starting at `content[start]` (the opening quote) and return the index just past its closing quote. Handles `\`-escapes; a `"`/`'` string (not a backtick template literal) is also implicitly closed by an unescaped newline, since neither can legitimately span one. Returns `content.length` if the string is unterminated. Shared by stripJsComments below (which preserves the matched span verbatim) and sfc_idx.ts's blankJsStringLiterals (which blanks it) -- only the scan itself, not what each caller does with the matched span, was ever identical between the two. */
/** Keywords after which a `/` opens a regex literal rather than dividing. */
const REGEX_LEAD_KEYWORDS = new Set(['await', 'case', 'delete', 'do', 'else', 'in', 'instanceof', 'new', 'of', 'return', 'throw', 'typeof', 'void', 'yield'])
/** Punctuation after which a `/` opens a regex literal rather than dividing. */
const REGEX_LEAD_PUNCT = '(,=:[!&|?{};+-*%<>~^'

/** True when a `/` after the significant character at `lastSig` (-1 at file start) opens a regex literal. */
export function startsRegexLiteral(text: string, lastSig: number): boolean {
  if (lastSig < 0) return true
  const c = text.charAt(lastSig)
  if (REGEX_LEAD_PUNCT.includes(c)) return true
  if (!/[A-Za-z0-9_$]/.test(c)) return false
  let start = lastSig
  while (start > 0 && /[A-Za-z0-9_$]/.test(text.charAt(start - 1))) start--
  return REGEX_LEAD_KEYWORDS.has(text.slice(start, lastSig + 1))
}

/** Index just past a regex literal that starts at `start` (its `/`), or -1 when no closing `/` precedes the line end. A slash inside a `[...]` class does not close it. */
export function regexLiteralEnd(text: string, start: number): number {
  let inClass = false
  for (let j = start + 1; j < text.length; j++) {
    const c = text.charAt(j)
    if (c === '\n') return -1
    if (c === '\\') {
      if (text[j + 1] === '\n') return -1
      j++
      continue
    }
    if (inClass) {
      if (c === ']') inClass = false
      continue
    }
    if (c === '[') inClass = true
    else if (c === '/') {
      let k = j + 1
      while (k < text.length && /[A-Za-z]/.test(text.charAt(k))) k++
      return k
    }
  }
  return -1
}

export function scanQuotedStringEnd(content: string, start: number): number {
  const quote = content[start]
  const n = content.length
  if (quote === '`') return scanTemplateEnd(content, start)
  let j = start + 1
  while (j < n) {
    if (content[j] === '\\' && j + 1 < n) {
      j += 2
      continue
    }
    if (content[j] === quote) {
      j++
      break
    }
    if (quote !== '`' && content[j] === '\n') {
      j++
      break
    }
    j++
  }
  return j
}

export function stripJsComments(content: string): string {
  let out = ''
  let i = 0
  const n = content.length
  let lastSig = -1
  let regexGiveUpUntil = -1
  while (i < n) {
    const ch = content[i]
    if (ch === '/' && content[i + 1] === '/') {
      let j = i
      while (j < n && content[j] !== '\n') j++
      out += ' '.repeat(j - i)
      i = j
      continue
    }
    if (ch === '/' && content[i + 1] === '*') {
      let j = i + 2
      while (j < n && !(content[j] === '*' && content[j + 1] === '/')) j++
      const end = j < n ? j + 2 : n
      out += content.slice(i, end).replace(/[^\n]/g, ' ')
      i = end
      continue
    }
    // A regex literal is copied whole, so a quote, backtick or comment opener inside it starts nothing; a start with no close on its line gives up for that line, which keeps the scan linear.
    if (ch === '/' && i >= regexGiveUpUntil && startsRegexLiteral(content, lastSig)) {
      const end = regexLiteralEnd(content, i)
      if (end > 0) {
        out += content.slice(i, end)
        lastSig = end - 1
        i = end
        continue
      }
      const eol = content.indexOf('\n', i)
      regexGiveUpUntil = eol < 0 ? n : eol
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const j = scanQuotedStringEnd(content, i)
      out += content.slice(i, j)
      lastSig = j - 1
      i = j
      continue
    }
    if (!/\s/.test(ch ?? '')) lastSig = i
    out += ch
    i++
  }
  return out
}

/** Strip GraphQL / shell / Python style ``# …`` line comments. Quote-aware: a `#` inside an open single- or double-quoted string literal on the same line is not treated as a comment starter, so e.g. a GraphQL description string containing a literal `#` is preserved. Blank-fills (rather than deletes) the comment span so line/column offsets are preserved for downstream line-based symbol extraction, matching `stripSqlLineComments` below. */
export function stripHashComments(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      // One pass tracks the open quote the way isInsideStringLiteral does, so the cost is linear in the line length.
      let openQuote: '"' | "'" | null = null
      for (let i = 0; i < line.length; i++) {
        const ch = line[i]
        if (openQuote === null && ch === '#') return line.slice(0, i) + ' '.repeat(line.length - i)
        if (openQuote !== null && ch === '\\' && i + 1 < line.length) {
          i++
          continue
        }
        if (ch === '"' || ch === "'") {
          if (openQuote === null) openQuote = ch
          else if (openQuote === ch) openQuote = null
        }
      }
      return line
    })
    .join('\n')
}

const HTML_COMMENT_OPEN_RE = /<!--/g
const HTML_COMMENT_CLOSE_RE = /-->/g
// A bare `<script` with no `>` after it matches too, so the scan stops at the first unclosed opener rather than rescanning to the end for each one.
const HTML_SCRIPT_OPEN_RE = /<script\b(?:[^>]*>|)/gi
const HTML_SCRIPT_CLOSE_RE = /<\/script\s*>/gi
const HTML_CDATA_OPEN_RE = /<!\[CDATA\[/g
const HTML_CDATA_CLOSE_RE = /\]\]>/g
// Liquid's own comment tag, e.g. `{% comment %}...{% endcomment %}` or the whitespace-control variant `{%- comment -%}...{%- endcomment -%}`. Blanked the same way as HTML `<!-- -->` comments below; applying this mask universally (not just for .liquid files) is harmless since `{% comment %}` syntax never occurs in plain HTML/other file kinds this function is used for.
const LIQUID_COMMENT_OPEN_RE = /{%-?\s*comment\s*-?%}/gi
const LIQUID_COMMENT_CLOSE_RE = /{%-?\s*endcomment\s*-?%}/gi

// Blanks HTML comments, Liquid {% comment %} blocks, <script> element bodies (tags kept intact so callers that still need to read the opening tag, e.g. a script `src=` extractor, are unaffected), and CDATA sections - all with spaces, never newlines, so line/offset math against the original text stays valid. Style bodies are handled separately for HTML-only extraction so Liquid code inside them remains visible to the Liquid adapter.
export function maskHtmlNoise(text: string): string {
  // One pass in which the earliest opener wins: a <!-- inside a script body is script text, and a <script> inside a comment is comment text.
  const kinds = [
    { open: HTML_SCRIPT_OPEN_RE, close: HTML_SCRIPT_CLOSE_RE, keepEdges: true },
    { open: HTML_COMMENT_OPEN_RE, close: HTML_COMMENT_CLOSE_RE, keepEdges: false },
    { open: LIQUID_COMMENT_OPEN_RE, close: LIQUID_COMMENT_CLOSE_RE, keepEdges: false },
    { open: HTML_CDATA_OPEN_RE, close: HTML_CDATA_CLOSE_RE, keepEdges: false },
  ].map((k) => ({ ...k, next: undefined as RegExpExecArray | null | undefined }))
  let out = ''
  let pos = 0
  for (;;) {
    // Each kind keeps its next opener at or after pos, searched again only once pos has passed it; a kind with no opener or no closer left is finished for good.
    let best: (typeof kinds)[number] | undefined
    for (const k of kinds) {
      if (k.next === null) continue
      if (k.next === undefined || k.next.index < pos) {
        k.open.lastIndex = pos
        k.next = k.open.exec(text)
      }
      if (k.next !== null && (best === undefined || k.next.index < (best.next as RegExpExecArray).index)) best = k
    }
    if (best === undefined) break
    const opened = best.next as RegExpExecArray
    const bodyStart = opened.index + opened[0].length
    best.close.lastIndex = bodyStart
    const closed = best.close.exec(text)
    if (closed === null) {
      best.next = null
      continue
    }
    const from = best.keepEdges ? bodyStart : opened.index
    const to = best.keepEdges ? closed.index : closed.index + closed[0].length
    out += text.slice(pos, from) + text.slice(from, to).replace(/[^\n]/g, ' ')
    pos = to
  }
  return out + text.slice(pos)
}

// ATX-style HTML/Liquid `<h1>`-`<h6>` headings. `s` (dotall) lets `.*?` cross newlines so a heading formatted across multiple lines (e.g. `<h1>\n  Title\n</h1>`, common HTML-formatter/pretty-printer output) still matches -- the non-greedy `.*?` still stops at the first matching `</hN>`, so this doesn't introduce over-greedy matches.
const HTML_HEADING_OPEN_RE = /<h([1-6])/gi
const HTML_HEADING_CLOSE_RE = /<\/h([1-6])>/gi
const HTML_HEADING_TAG_STRIP_RE = /<[^>]+>/g

/** Replaces each `<...>` run with `replacement`. Text after the last `>` holds no tag end, so it is left out of the scan: a `<` with no `>` after it would otherwise walk to the end of the text once per `<`. */
export function replaceTags(text: string, replacement: string): string {
  const end = text.lastIndexOf('>')
  return end === -1 ? text : text.slice(0, end + 1).replace(HTML_HEADING_TAG_STRIP_RE, replacement) + text.slice(end + 1)
}

/** One `<hN>...</hN>` match found by {@link findHtmlHeadingMatches}. */
export interface HtmlHeadingMatch {
  /** Heading level, 1-6. */
  readonly level: number
  /** Inner text with nested tags stripped and whitespace trimmed. May be empty. */
  readonly heading: string
  /** Character offset of the match start in the (unmasked) source text. */
  readonly offset: number
  /** The full matched `<hN ...>...</hN>` text, e.g. for callers that need to inspect attributes on the opening tag (such as an `id=` anchor) without re-scanning the source. */
  readonly tag: string
}

/** Find every `<h1>`-`<h6>` heading in HTML/Liquid `content`, masking comments, script bodies, and CDATA sections first via {@link maskHtmlNoise}. Shared by the indexer (`html.ts`, `liquid.ts`) and the live section-reading fallback (`section_reader.ts`) so a heading indexed as a symbol is always reachable via the live `section` command, and vice versa -- one regex/masking implementation instead of two that can drift out of sync. */
export function findHtmlHeadingMatches(content: string): HtmlHeadingMatch[] {
  const masked = maskHtmlNoise(content)
  const matches: HtmlHeadingMatch[] = []
  // Every closer is collected once per level, so an opener with no closer costs one failed lookup and not a scan to the end of the text.
  const closers: number[][] = [[], [], [], [], [], [], []]
  for (const c of masked.matchAll(HTML_HEADING_CLOSE_RE)) closers[Number(c[1])]?.push(c.index ?? 0)
  const next: number[] = [0, 0, 0, 0, 0, 0, 0]
  const open = new RegExp(HTML_HEADING_OPEN_RE.source, 'gi')
  // The opener's `>` is looked up once per rising position, and a level with no closer left is skipped, so hostile text with many `<h1` and no `>` costs one scan.
  let gtAt = -2
  const exhausted = [false, false, false, false, false, false, false]
  for (let m = open.exec(masked); m !== null; m = open.exec(masked)) {
    const level = Number(m[1])
    if (exhausted[level]) continue
    if (gtAt !== -1 && gtAt < m.index) gtAt = masked.indexOf('>', m.index)
    if (gtAt === -1) break
    const list = closers[level] ?? []
    const bodyStart = gtAt + 1
    let k = next[level] ?? 0
    while (k < list.length && (list[k] ?? 0) < bodyStart) k++
    next[level] = k
    const closeAt = list[k]
    if (closeAt === undefined) {
      exhausted[level] = true
      continue
    }
    const end = closeAt + 5
    const heading = replaceTags(masked.slice(bodyStart, closeAt), '').trim()
    matches.push({ level, heading, offset: m.index, tag: masked.slice(m.index, end) })
    open.lastIndex = end
  }
  return matches
}

/** True when `index` falls inside an opening single- or double-quoted string literal earlier on `line`. Tracked as a single state machine (which quote character, if any, is currently open) rather than independent odd/even counts per quote type - a line of code is inside at most one kind of string at a time, since a `'` can't open while a `"`-delimited string is already open (and vice versa). Using independent parity counters instead misreads an apostrophe inside a double-quoted string, e.g. `"don't panic"`, as opening a single-quoted string that never closes. */
export function isInsideStringLiteral(line: string, index: number, from = 0, opts: StripStringOpts = {}): boolean {
  return createStringProbe(line, from, opts)(index)
}

/** Answers {@link isInsideStringLiteral} for many indexes on one line, each in order, from one left-to-right pass: the scan resumes where the last answer stopped, so asking about every candidate on a long line costs one walk of the line and not one walk per candidate. A question for an earlier index than the last restarts the walk, so any order gives the same answers as separate calls. */
function createStringProbe(line: string, from: number, opts: StripStringOpts): (index: number) => boolean {
  let openQuote: '"' | "'" | null = null
  let i = from
  let last = from
  return (index) => {
    if (index < last) {
      openQuote = null
      i = from
    }
    last = index
    return advanceStringProbe(index)
  }

  function advanceStringProbe(index: number): boolean {
  while (i < index) {
    const ch = line[i]
    // A Scala `'` either opens a character literal, which is skipped whole, or opens nothing at all. Either way it must not leave a quote hanging open over the rest of the line.
    if (opts.symbolLiterals === true && openQuote === null && ch === "'") {
      const len = scalaCharLiteralLength(line, i)
      i += len === 0 ? 1 : len
      continue
    }
    // Only treat backslash as an escape while already inside a string (mirrors stripStringLiterals below); a bare backslash outside a string can't escape anything, and this avoids miscounting consecutive backslashes preceding a real closing quote as escaping it (e.g. an escaped trailing backslash immediately followed by the actual closing quote, as in a Windows path literal like "C:\\Users\\").
    if (openQuote !== null && ch === '\\' && i + 1 < line.length) {
      i += 2
      continue
    }
    if (ch === '"' || ch === "'") {
      if (openQuote === null) {
        openQuote = ch
      } else if (openQuote === ch) {
        openQuote = null
      }
    }
    i++
  }
  return openQuote !== null
  }
}

/** Builds the finder of the next real `/*` opener on `line` at or after a start index, or -1 -- skipping any that sits inside a string literal or after a `//`, for the reasons the two span strippers below spell out. Shared by both so they can never disagree about what counts as an opener. The finder keeps the next position of each marker between calls (a position once past is looked up again, one never found is not), so a line of thousands of comments costs one pass and not one pass per comment. The string state restarts at each start index, as before. */
function createBlockCommentOpenFinder(line: string, opts: StripStringOpts): (from: number) => number {
  const markers = [...(opts.lineComments ?? DEFAULT_LINE_COMMENTS)]
  const markerAt: number[] = markers.map(() => -2)
  let openAt = -2
  return (from) => {
    const inside = createStringProbe(line, from, opts)
    if (openAt !== -1 && openAt < from) openAt = line.indexOf('/*', from)
    markers.forEach((marker, k) => {
      if (markerAt[k] !== -1 && markerAt[k]! < from) markerAt[k] = line.indexOf(marker, from)
    })
    for (;;) {
      // Take the earliest candidate; on a tie the line comment wins, as `open >= lineCommentIdx` did.
      let markerK = -1
      for (let k = 0; k < markers.length; k++) {
        const at = markerAt[k]!
        if (at !== -1 && (markerK === -1 || at < markerAt[markerK]!)) markerK = k
      }
      if (openAt === -1 && markerK === -1) return -1
      if (markerK !== -1 && (openAt === -1 || markerAt[markerK]! <= openAt)) {
        if (!inside(markerAt[markerK]!)) return -1
        markerAt[markerK] = line.indexOf(markers[markerK]!, markerAt[markerK]! + 1)
      } else {
        if (!inside(openAt)) return openAt
        openAt = line.indexOf('/*', openAt + 1)
      }
    }
  }
}

const DEFAULT_LINE_COMMENTS: readonly string[] = ['//']

/** Strip a ``/* ... *\/`` block-comment span from one line, carrying `inComment` state across calls (one per line, in order) so a comment spanning multiple lines is tracked correctly. A `/*` occurrence that falls inside an open single- or double-quoted string literal on the same line (e.g. `glob('src/*.php')`) is not treated as a comment opener, so a string that merely contains that two-character sequence doesn't swallow the rest of the file as a never-closed comment. */
export function stripBlockCommentSpan(line: string, inComment: boolean, opts: StripStringOpts = {}): { code: string; inComment: boolean } {
  let code = ''
  let j = 0
  let comment = inComment
  const nextOpen = createBlockCommentOpenFinder(line, opts)
  while (j < line.length) {
    if (!comment) {
      const open = nextOpen(j)
      if (open === -1) {
        code += line.slice(j)
        break
      }
      code += line.slice(j, open)
      const close = line.indexOf('*/', open + 2)
      if (close === -1) {
        code += ' '.repeat(line.length - open)
        comment = true
        break
      }
      code += ' '.repeat(close + 2 - open)
      j = close + 2
      comment = false
    } else {
      const close = line.indexOf('*/', j)
      if (close === -1) {
        code += ' '.repeat(line.length - j)
        break
      }
      code += ' '.repeat(close + 2 - j)
      j = close + 2
      comment = false
    }
  }
  return { code, inComment: comment }
}

/** Depth-aware sibling of `stripBlockCommentSpan`, for languages whose block comments nest. Swift, Kotlin, Scala and Dart all specify nesting `/* ... /* ... *\/ ... *\/`; C# and PHP do not. The boolean-state version above closes the outer comment at the first inner `*\/`, which exposes whatever follows as code -- a `}` in that exposed tail decrements the caller's brace depth and pops a type frame that is still open, misattributing every later declaration in the file. This takes and returns a nesting depth instead of a boolean, so only the matching close ends the span. Callers in non-nesting languages must keep using `stripBlockCommentSpan`: there, a `/*` inside a comment is ordinary comment text and counting it would leave the span open forever. */
export function stripNestedBlockCommentSpan(line: string, depth: number, opts: StripStringOpts = {}): { code: string; depth: number } {
  let code = ''
  let j = 0
  let d = depth
  let open = -2
  let close = -2
  const nextOpen = createBlockCommentOpenFinder(line, opts)
  while (j < line.length) {
    if (d === 0) {
      const opener = nextOpen(j)
      if (opener === -1) {
        code += line.slice(j)
        break
      }
      code += line.slice(j, opener)
      code += '  '
      j = opener + 2
      d = 1
    } else {
      // Whichever delimiter comes first decides: a nested opener deepens the span, a closer unwinds one level. Scanning for only one of the two is how the boolean version ends early. Each delimiter is looked up again only once the scan has passed its last known position (or never, once none is left), so a line of thousands of openers stays linear instead of rescanning its tail for every one.
      if (open !== -1 && open < j) open = line.indexOf('/*', j)
      if (close !== -1 && close < j) close = line.indexOf('*/', j)
      if (close === -1 && open === -1) {
        code += ' '.repeat(line.length - j)
        break
      }
      const next = close === -1 ? open : open === -1 ? close : Math.min(open, close)
      code += ' '.repeat(next + 2 - j)
      d = Math.max(0, d + (next === open ? 1 : -1))
      j = next + 2
    }
  }
  return { code, depth: d }
}

/** Strip a `//` line comment from `line`, returning only the code portion before it. A `//` occurrence that falls inside an open single- or double-quoted string literal (e.g. `"http://example.com"`) is not treated as a comment opener, mirroring the quote-awareness `stripBlockCommentSpan` applies to `/*`. Returns `line` unchanged when no real `//` is found. */
export function stripLineComment(line: string, markers: string[] = ['//'], opts: StripStringOpts = {}): string {
  const cutIdx = lineCommentStartIndex(line, markers, 0, opts)
  return cutIdx === -1 ? line : line.slice(0, cutIdx)
}

/** Index of the first real (not-inside-a-string-literal) occurrence of any marker in `markers`, or -1 if none is found. Shared scan logic behind {@link stripLineComment} and `findMultilineOpener`'s comment-awareness guard below. */
function lineCommentStartIndex(line: string, markers: string[], from = 0, opts: StripStringOpts = {}): number {
  let cutIdx = -1
  for (const marker of markers) {
    const inside = createStringProbe(line, from, opts)
    let idx = line.indexOf(marker, from)
    while (idx !== -1 && inside(idx)) {
      idx = line.indexOf(marker, idx + 1)
    }
    if (idx !== -1 && (cutIdx === -1 || idx < cutIdx)) cutIdx = idx
  }
  return cutIdx
}

/** Blanks out the contents of single-line string literals (single- or double-quoted, with backslash-escape awareness) so that brace/paren characters inside string content - e.g. the literal `"{"` in `private string bracket = "{";` - are never miscounted as real code structure by a brace-depth tracker. Quote delimiters themselves are left in place so column positions and any surrounding-context checks are unaffected; only the interior is replaced with spaces. String-interpolation holes are tracked so a nested quote inside one can't prematurely close the outer string: C# `$"...{expr}..."` (a bare `{` opens a hole once the string is `$`-prefixed), Kotlin `"...${expr}..."`, and PHP `"...{$expr}..."` all get a brace-depth-aware hole scan - the hole's own `{`/`}` are left unblanked (they're real code, and balanced, so they don't disturb a caller's net brace count), nested code braces inside the hole (e.g. a lambda body) are tracked via a depth counter so they don't close the hole early, and any string literal nested inside the hole (e.g. `raw.Replace("}", "")`) is recursively scanned with the same quote/escape/hole rules so its content is blanked like any other string and can't leak an unmatched brace. This targets the reported bug: `$"{raw.Replace("}", "")}"` used to read the nested `"` as closing the outer interpolated string early, exposing the hole's own `"}"` as bare unstripped code and leaking an unmatched `}` into the caller's brace-depth counter. C# `{{` (the escape for a literal brace inside an interpolated string) is special-cased so it blanks as a literal `{` rather than opening an interpolation hole. It is intentionally not a full string lexer for every language's syntax, and callers should be aware of these remaining gaps: - C# verbatim (`@"..."`) strings are still blanked correctly in the common case: an escaped `""` inside a verbatim string is read as "close quote, immediately reopen", which blanks the same characters either way. The one edge case this misreads is a literal backslash directly before the closing quote of a verbatim string (e.g. `@"path\"`), which this function treats as an escaped quote and so does not close the string where the verbatim-string rules actually would. Rare in practice. - PHP heredoc/nowdoc, Kotlin triple-quoted raw strings (`"""..."""`), and PowerShell here-strings (`@"..."@` / `@'...'@`) can all span multiple lines and are NOT tracked across lines here - a brace inside one of those can still desync a caller's brace-depth counter. Handling that would need dedicated multi-line state tracking, similar in spirit to `stripBlockCommentSpan` above. */
/** Per-language options for {@link stripStringLiterals}. Each defaults to the pre-existing behaviour, so every caller that passes none is byte-for-byte unaffected. */
export interface StripStringOpts {
  /** Treat `'''`/`"""` as a single three-character string delimiter (Dart, which spells both). Without it a triple-quoted string holding an odd number of interior quotes desyncs the frame stack, and any brace after that quote leaks out as real code. */
  tripleQuotes?: boolean
  /** Scala, where a `'` that opens no character literal is a symbol literal or a quoted block and never closes. See {@link scalaCharLiteralLength}. */
  symbolLiterals?: boolean
  /** Swift, where `\( ... )` inside a string is an interpolation hole whose content is code, so a nested string literal in it must not close the outer string. */
  swiftInterpolation?: boolean
  /** Dart, where a single-quoted string interpolates `${ ... }` just as a double-quoted one does, and a raw `r'...'` string does not. */
  singleQuoteHoles?: boolean
  /** Scala, where only a string written with an interpolator prefix (`s"`, `f"`, `raw"`) has holes: a plain `"${"` is text. */
  interpolatorPrefix?: boolean
  /** A double-quoted string holds `${expr}` holes whose content is code: Kotlin, Dart, Scala (with an interpolator) and PHP. Without it a `${` is plain text, as in C# and Swift, where a brace after it must not open code. */
  dollarBraceHoles?: boolean
  /** A double-quoted string holds `{$expr}` holes whose content is code: PHP's complex syntax, which no other language here has. */
  braceDollarHoles?: boolean
  /** The line comment forms of the language being read, for the block comment opener scan: a `/*` after one of them opens nothing. Defaults to `//`; CSS passes none, since a `//` there is part of a url and starts no comment. */
  lineComments?: readonly string[]
}

/** Length of the Scala character literal starting at `index` (`'a'`, `'\n'`, `'A'`), or 0 when that `'` opens none. A `'` that opens no character literal is a Scala 2 symbol literal (`'ident`) or a Scala 3 quoted block (`'{`/`'[`), and neither is closed by a second quote -- so reading one as a string blanks the rest of the line, taking any brace on it. Scala Language Specification sections 1.3.4 "Character Literals" and 1.3.6 "Symbol Literals". Exported so the string blanker and the comment finder read one copy of the rule: fixing only the blanker leaves the comment finder believing the line is still inside a string, so a trailing `// note {` is never stripped and its brace is counted instead. The two failures cancel today; they stop cancelling the moment either one is corrected alone. */
export function scalaCharLiteralLength(line: string, index: number): number {
  if (line[index] !== "'") return 0
  if (line[index + 1] === '\\') {
    if (line[index + 2] === 'u') {
      let i = index + 3
      while (line[i] === 'u') i++
      return /^[0-9a-fA-F]{4}$/.test(line.slice(i, i + 4)) && line[i + 4] === "'" ? i + 5 - index : 0
    }
    return line[index + 2] !== undefined && line[index + 3] === "'" ? 4 : 0
  }
  return line[index + 1] !== undefined && line[index + 1] !== "'" && line[index + 2] === "'" ? 3 : 0
}
export function stripStringLiterals(line: string, opts: StripStringOpts = {}): string {
  // A string frame blanks its content until the matching quote (unless a hole is open on top of it). A hole frame passes its content through unblanked - it's real code - tracking nested `{`/`}` depth so a nested code brace doesn't close the hole early, and pushing a new string frame for any quote it encounters (e.g. the nested string in `Replace("}", "")`).
  type Frame = { kind: 'string'; quote: string; bareBraceHole: boolean; plain: boolean; raw: boolean } | { kind: 'hole'; depth: number; paren?: boolean }

  // The frame for the string whose opening quote is at `idx`. A `$` before the quote (or `$@`/`@$`) marks a C# interpolated string, where a bare `{` (not `${`) opens an interpolation hole. A `plain` string has no holes: a Scala string with no interpolator prefix, or a Dart raw string.
  const stringFrame = (idx: number, delim: string): Frame => {
    const quote = line[idx] as string
    const prev = line[idx - 1] ?? ''
    const bareBraceHole =
      quote === '"' &&
      ((idx > 0 && prev === '$') ||
        (idx > 1 && prev === '@' && line[idx - 2] === '$') ||
        (idx > 1 && prev === '$' && line[idx - 2] === '@'))
    const plain =
      (opts.interpolatorPrefix === true && !/[A-Za-z0-9_]/.test(prev)) ||
      (opts.singleQuoteHoles === true && prev === 'r' && !/[A-Za-z0-9_$]/.test(line[idx - 2] ?? ''))
    const raw = opts.singleQuoteHoles === true && prev === 'r' && !/[A-Za-z0-9_$]/.test(line[idx - 2] ?? '')
    return { kind: 'string', quote: delim, bareBraceHole, plain, raw }
  }

  // With `tripleQuotes`, a run of three identical quotes opens a frame whose delimiter is all three, so a lone interior quote stays blanked string content instead of closing the string and letting the rest of the line (braces included) through as code.
  const openDelim = (idx: number): string => {
    const q = line[idx] as string
    if (opts.tripleQuotes && line[idx + 1] === q && line[idx + 2] === q) return q + q + q
    return q
  }

  let out = ''
  let i = 0
  const stack: Frame[] = []

  while (i < line.length) {
    const ch = line[i]

    // A real single-line string/hole never contains a raw, unescaped newline. Some callers (e.g. Apex, which runs this over an entire file's content rather than one line at a time - see extractApex - so it can see a `//` comment's text before comment-stripping runs) can otherwise hand this a false "open string" state, e.g. an apostrophe inside a `// Don't ...` comment. Without this, an unmatched quote like that would blank every character - including newlines - until the next stray matching quote anywhere later in the file, collapsing lines together and desyncing any line-offset bookkeeping built from the original content. Treating `\n` as an implicit terminator that closes everything still open on the stack matches what every other caller of this function already does implicitly by only ever passing it one line (with no embedded `\n`) at a time.
    if (ch === '\n') {
      out += ch
      i++
      stack.length = 0
      continue
    }

    const top = stack[stack.length - 1]

    if (top === undefined) {
      if (opts.symbolLiterals === true && ch === "'" && scalaCharLiteralLength(line, i) === 0) {
        out += ch
        i++
        continue
      }
      if (ch === '"' || ch === "'") {
        const delim = openDelim(i)
        stack.push(stringFrame(i, delim))
        out += delim
        i += delim.length
        continue
      }
      out += ch
      i++
      continue
    }

    if (top.kind === 'hole') {
      // A Swift hole ends at its balancing `)`; a brace inside it is ordinary code.
      if (top.paren === true && (ch === '(' || ch === ')')) {
        if (ch === '(') {
          top.depth++
          out += ch
        } else {
          if (top.depth > 0) {
            top.depth--
            out += ch
          } else {
            stack.pop()
            out += ' '
          }
        }
        i++
        continue
      }
      if (top.paren === true && (ch === '{' || ch === '}')) {
        out += ch
        i++
        continue
      }
      if (opts.symbolLiterals === true && ch === "'" && scalaCharLiteralLength(line, i) === 0) {
        out += ch
        i++
        continue
      }
      if (ch === '"' || ch === "'") {
        const delim = openDelim(i)
        stack.push(stringFrame(i, delim))
        out += delim
        i += delim.length
        continue
      }
      if (ch === '{') {
        top.depth++
        out += ch
        i++
        continue
      }
      if (ch === '}') {
        if (top.depth > 0) {
          top.depth--
        } else {
          stack.pop()
        }
        out += ch
        i++
        continue
      }
      out += ch
      i++
      continue
    }

    // top.kind === 'string'
    if (opts.swiftInterpolation === true && top.quote === '"' && ch === '\\' && line[i + 1] === '(') {
      stack.push({ kind: 'hole', depth: 0, paren: true })
      out += '  '
      i += 2
      continue
    }
    // `line[i + 1] !== '\n'` because a backslash is never an escape for the line break that follows it in any language this runs over, and consuming the pair here would skip past the `\n` handler above -- the one that closes a frame a stray apostrophe in a comment opened. An Apex comment ending in a path like `C:\` did exactly that: the newline was replaced by a space, the stack never reset, and the open frame blanked every following method until the next stray quote. Leaving the backslash to fall through costs nothing, since it is blanked as ordinary string content on the next pass and the newline then terminates the frame.
    if (ch === '\\' && !top.raw && i + 1 < line.length && line[i + 1] !== '\n') {
      out += '  '
      i += 2
      continue
    }
    if (ch === top.quote[0] && (top.quote.length === 1 || line.startsWith(top.quote, i))) {
      stack.pop()
      out += top.quote
      i += top.quote.length
      continue
    }
    if (!top.plain && (top.quote === '"' || (opts.singleQuoteHoles === true && top.quote[0] === "'"))) {
      if (top.bareBraceHole && ch === '{') {
        if (line[i + 1] === '{') {
          // C# `{{` is the escape for a literal `{` inside an interpolated string, not a hole opener - without this check the first `{` opened a hole unconditionally, passing the rest of the "escaped brace" text (and everything after it on the line) through as real code instead of blanked string content, desyncing brace depth for callers that brace-count this function's output (e.g. csharp.ts).
          out += '  '
          i += 2
          continue
        }
        // C# interpolated-string hole: a bare `{expr}` inside a `$"..."` string.
        stack.push({ kind: 'hole', depth: 0 })
        out += ch
        i++
        continue
      }
      if (opts.dollarBraceHoles === true && !top.bareBraceHole && ch === '$' && line[i + 1] === '{') {
        // Kotlin interpolation hole: `${expr}`.
        stack.push({ kind: 'hole', depth: 0 })
        out += line.slice(i, i + 2)
        i += 2
        continue
      }
      if (opts.braceDollarHoles === true && !top.bareBraceHole && ch === '{' && line[i + 1] === '$') {
        // PHP complex-variable interpolation: `{$expr}`.
        stack.push({ kind: 'hole', depth: 0 })
        out += ch
        i++
        continue
      }
    }
    out += ' '
    i++
  }
  return out
}

// --------------------------------------------------------------------------- Multi-line string masking (heredoc/nowdoc, triple-quoted raw strings, verbatim strings, PowerShell here-strings) ---------------------------------------------------------------------------

/** Which multi-line string family is currently open, carried across `stripMultilineStringSpan` calls. */
export type MultilineStringKind = 'heredoc' | 'nowdoc' | 'tripleQuote' | 'tripleSingleQuote' | 'verbatim' | 'psHereDouble' | 'psHereSingle' | 'rString' | 'rRaw' | 'swiftExtended' | 'sigil'

/** Which quotes of a run longer than the delimiter itself close a quote-delimited literal. Languages disagree, so the rule is always named rather than assumed. `'last'`: the run's LAST `len` quotes are the delimiter, so `"""a""""` is the string `a"` -- Kotlin (Kotlin language specification, "Expressions", section "String literals", multiline string literals) and Scala (Scala language specification, section 1.3.5 "Character Literals and String Literals", which states that a multi-line literal is terminated by the last three of a run of three or more) both read it that way, and C# 11 raw string literals likewise consume the whole closing run, with `len` taken from the opening run rather than fixed at three (C# language reference, "Raw string literals"). `'first'`: the run's FIRST `len` quotes are the delimiter and the rest of the run is ordinary code, which is what Dart's grammar gives -- its multi-line string production is a delimiter, then a repetition of a content production that excludes the delimiter, then the delimiter (Dart Programming Language Specification, section "Strings"), so the literal ends at the first complete run, and the same section's rule that adjacent string literals concatenate makes `'''a''''''b'''` two literals in a row, which only the first-run reading parses correctly. */
export type QuoteRunClose = 'first' | 'last'

/** Exclusive end offset of the closing delimiter for a literal opened with `len` copies of `quote`, searching `text` from `from`, or -1 when no run that long follows. The one place the run-length rule lives: both halves of the brace walk and the line-by-line masker call this instead of an `indexOf` of the delimiter, which finds the first `len` quotes of a longer run and leaves the remainder behind to desync everything after it. */
export function closingQuoteRunEnd(text: string, from: number, quote: string, len: number, runClose: QuoteRunClose): number {
  for (let i = from; i < text.length; i++) {
    if (text[i] !== quote) continue
    // Only 'last' needs the whole run; counting past `len` for 'first' made a long run of quotes cost its length at every opener.
    const cap = runClose === 'last' ? Infinity : len
    let run = 0
    while (run < cap && text[i + run] === quote) run++
    if (run >= len) return runClose === 'last' ? i + run : i + len
    i += run - 1
  }
  return -1
}

/** Carried-state token for `stripMultilineStringSpan`, mirroring the `inComment: boolean` state `stripBlockCommentSpan` threads across line-by-line calls. `null` means "not currently inside a multi-line string"; a non-null value means the previous line ended mid-span and the next call should look for that span's closer instead of scanning for a new opener. */
export interface MultilineStringState {
  kind: MultilineStringKind
  /** Heredoc/nowdoc closing identifier (e.g. `EOT`) for those two kinds. For `tripleQuote`, carries the opening quote-run length as a string (e.g. `'3'`, `'4'`) instead -- C# 11+ raw string literals may open with a run of 3 or more `"` characters, and the closer must match that same run length (or greater), so the fixed 3-quote assumption can't be baked into the `findMultilineCloser` switch. Kotlin's triple-quoted strings are always exactly 3 and use `'3'` here too. For `swiftExtended`, carries the exact closing delimiter (`"""` followed by the opener's own hash run, e.g. `"""##`), so an N-hash opener can only be closed by an N-hash closer. Unused for `verbatim`/`psHereDouble`/`psHereSingle`. */
  identifier: string
  /** True only for a C# verbatim *interpolated* string (`$@"..."` / `@$"..."`). A bare `{` inside one opens an interpolation hole (real code, not string content) rather than literal text, so `findMultilineCloser`'s `verbatim` case must scan hole-aware - a `"` opening a nested string literal inside the hole (e.g. `$@"{Map("}")}"`) must not be misread as this verbatim string's own closing quote. Unused (implicitly false) for every other kind, including a plain non-interpolated `@"..."` verbatim string. */
  interpolated?: boolean
  /** Nesting depth inside a bracket-delimited Elixir sigil, whose delimiters nest. Carried across lines; unused for every other kind. */
  depth?: number
  /** Whether this literal takes `\` escapes. Set for `sigil`, where a lowercase sigil does and an uppercase one does not; unused for every other kind. */
  escapes?: boolean
  /** Which quotes of an over-long closing run form this literal's delimiter, carried from the opener because `findMultilineCloser` sees only the state and not the language. Set for `tripleQuote`/`tripleSingleQuote`; unused for every other kind. */
  runClose?: QuoteRunClose
  /** Where on its line this literal's closing delimiter is allowed to sit, carried from the opener for the same reason `runClose` is: `findMultilineCloser` sees only the state, never the language. See {@link CloserAnchor} and {@link MULTILINE_CLOSER_ANCHOR}. Absent means `'anywhere'`. */
  closerAnchor?: CloserAnchor
}

/** Where a multi-line literal's closing delimiter may sit on the line that holds it. `'anywhere'`: the first delimiter on the line closes the literal, wherever it falls. `'lineStart'`: only whitespace may precede it, so a delimiter appearing mid-line is ordinary content; the leading whitespace is also what the language strips from the body, which is why it is allowed rather than requiring column zero. `'column0'`: the delimiter must be the very first character of the line, with no indent at all. The rule is always named rather than assumed: reading an unanchored closer for an anchored language ends the literal early and parses its remaining body as code, which invents declarations the file never makes, while anchoring one that should not be anchored leaves the literal open to end of file and loses every declaration below it. Only the cross-line closer search consults this. A literal that opens and closes on one line is matched by the opener's own same-line scan, where an anchored rule could never be satisfied and applying it would leave a malformed one-line literal open to end of file. */
export type CloserAnchor = 'anywhere' | 'lineStart' | 'column0'

/** Per-language closer-position rule, read by every branch of `findMultilineCloser` that searches for a delimiter. A `Record` rather than a lookup with a fallback, so adding a language to {@link MultilineStringLang} is a compile error until its rule is decided. Each entry states the rule for that language's cross-line literals, with the reference it comes from. None of these were executed against a compiler here; they are read from the cited specification text. */
const MULTILINE_CLOSER_ANCHOR: Record<MultilineStringLang, CloserAnchor> = {
  // An Elixir heredoc is terminated only by a delimiter run that begins its own line, preceded by nothing but the whitespace that also sets the indentation stripped from the body (Elixir syntax reference, section "Strings", heredocs). A run appearing mid-line inside the body is content.
  elixir: 'lineStart',
  // The closing delimiter of a Swift multi-line string literal has to appear on a line of its own, and its indentation sets what is stripped from each body line (The Swift Programming Language, "Strings and Characters", section "Multiline String Literals"). The same section's rules apply to the extended-delimiter multi-line form (`#"""`), whose only reachable state here is the cross-line one.
  swift: 'lineStart',
  // A PHP heredoc or nowdoc closes on its identifier at the start of a line; PHP 7.3 allowed that identifier to be indented and to be followed by other characters (PHP language reference, "Strings", section "Heredoc text"). Read by the heredoc/nowdoc branch, which builds its anchor regex from this value.
  php: 'lineStart',
  // A PowerShell here-string terminator (`"@` / `'@`) must be the first characters on its line, with no leading whitespace at all, which is the one language here that is stricter than `'lineStart'` (about_Quoting_Rules, "Here-Strings").
  powershell: 'column0',
  // Kotlin's raw string is terminated by the next `"""` wherever it falls, so `val s = """a"""` on one line is a complete literal (Kotlin language specification, "Expressions", section "String literals").
  kotlin: 'anywhere',
  // Scala's multi-line string literal is likewise terminated by the next run of three quotes on any line (Scala language specification, section 1.3.5 "Character Literals and String Literals").
  scala: 'anywhere',
  // Dart's multi-line string production is a delimiter, content, then the delimiter, with no rule about where on a line the closing delimiter falls (Dart Programming Language Specification, section "Strings").
  dart: 'anywhere',
  // A GraphQL block string closes at the next `"""` wherever it sits: the spec's BlockString production places no positional rule on the closing delimiter, and a one-line description such as `"""A user."""` is the ordinary form (GraphQL specification, section 2.9.4 "String Value").
  graphql: 'anywhere',
  // C# has two cross-line forms and they disagree, so the language-level value is the permissive one. A verbatim string (`@"..."`) closes on the next non-doubled quote wherever it sits and has no positional rule (C# language reference, "String literals"). A multi-line raw string literal does require its closing run to begin its own line (C# language reference, "Raw string literals"), but that rule is unreachable as a mis-pairing here: the same section forbids the content from holding a quote run as long as the delimiter, so no run inside the body can be mistaken for the closer in the first place, and the run-length rule already in `closingQuoteRunEnd` is what enforces it.
  csharp: 'anywhere',
  // R has no fixed-delimiter multi-line form and no positional rule: an ordinary character constant runs to its next unescaped quote (R Language Definition, section 10.3.1 "Literal constants") and a raw constant to its mirrored closing punctuation (R base help page `?Quotes`, "Raw character constants"), on whatever line either lands.
  r: 'anywhere',
}

/** Index on `line` where a closer search may begin under `anchor`, or -1 when this line cannot hold a closer at all. For the two anchored values the delimiter must start exactly at the returned index, which callers check. */
function closerSearchStart(line: string, from: number, anchor: CloserAnchor): number {
  if (anchor === 'anywhere') return from
  const indent = anchor === 'column0' ? 0 : (/^[ \t]*/.exec(line)?.[0].length ?? 0)
  return from <= indent ? indent : -1
}

/** Language tag selecting which multi-line string openers `stripMultilineStringSpan` looks for. */
export type MultilineStringLang = 'csharp' | 'php' | 'kotlin' | 'powershell' | 'swift' | 'elixir' | 'scala' | 'dart' | 'r' | 'graphql'

/** Per-language run-close rule for the triple-quoted families. A `Record` rather than a lookup with a fallback, so adding a language to {@link MultilineStringLang} is a compile error until its rule is decided. */
const TRIPLE_QUOTE_RUN_CLOSE: Record<MultilineStringLang, QuoteRunClose> = {
  kotlin: 'last',
  scala: 'last',
  // A GraphQL block string ends at the first `"""` run, because its grammar excludes that sequence from the body outright rather than letting the longest run win (GraphQL specification, section 2.9.4 "String Value", the BlockString production).
  graphql: 'first',
  // Swift's closing delimiter has to stand alone on its own line (The Swift Programming Language, "Strings and Characters", section "Multiline String Literals"), so no run longer than three ever terminates a valid Swift literal; it is grouped with Kotlin and Scala so that the same-line and cross-line paths agree, not to assert a rule Swift itself defines.
  swift: 'last',
  csharp: 'last',
  // An Elixir heredoc cannot open and close on one line, because its opening `"""` must be followed by a newline, so only the cross-line closer is reachable for valid Elixir and that path has always consumed the whole run.
  elixir: 'last',
  dart: 'first',
  // No triple-quoted literal at all: PHP uses heredoc/nowdoc, PowerShell `@"`/`@'` here-strings, R ordinary and raw character constants. Present only because the Record is exhaustive; the value is never read for these three.
  php: 'last',
  powershell: 'last',
  r: 'last',
}

/** Closer match for a quote-run-delimited literal, applying both of the rules a language decides: {@link QuoteRunClose} for which quotes of an over-long run form the delimiter, and {@link CloserAnchor} for where on the line that run is allowed to begin. Under an anchored rule the run must start at the line's first non-whitespace character and be at least `len` long, so a shorter or later run on the same line is body content rather than the closer. */
function quoteRunCloser(line: string, from: number, quote: string, len: number, state: MultilineStringState): CloserMatch | null {
  const anchor = state.closerAnchor ?? 'anywhere'
  const start = closerSearchStart(line, from, anchor)
  if (start === -1) return null
  if (anchor !== 'anywhere') {
    let run = 0
    while (line[start + run] === quote) run++
    if (run < len) return null
  }
  const end = closingQuoteRunEnd(line, start, quote, len, state.runClose ?? 'last')
  return end === -1 ? null : { maskEnd: end }
}

/** Result of a closer search: how far into the line the closer (and any preceding string content) extends. */
interface CloserMatch {
  maskEnd: number
}

function findMultilineCloser(line: string, from: number, state: MultilineStringState): CloserMatch | null {
  switch (state.kind) {
    case 'heredoc':
    case 'nowdoc': {
      // The closing marker begins its own line, indented or not per this language's MULTILINE_CLOSER_ANCHOR entry (PHP 7.3+ allows an indent); the identifier must be a whole word (not immediately followed by another identifier character).
      const indent = (state.closerAnchor ?? 'anywhere') === 'column0' ? '' : '[ \\t]*'
      const re = new RegExp(`^${indent}${escapeRegExp(state.identifier)}\\b`)
      const m = re.exec(line)
      return m ? { maskEnd: m[0].length } : null
    }
    case 'sigil': {
      const end = elixirSigilEnd(line, from, state)
      return end === -1 ? null : { maskEnd: end }
    }
    case 'tripleSingleQuote': {
      // Elixir's charlist heredoc and Dart's `'''` string, closed by their own delimiter rather than `"""`. The `runClose` rule is the opener's: Dart ends at the first three of a longer run, Elixir takes the whole run.
      return quoteRunCloser(line, from, "'", 3, state)
    }
    case 'tripleQuote': {
      // Closer length comes from the opener's quote-run length -- see the `identifier` field doc on `MultilineStringState` for why a fixed `"""` can't be used -- and `runClose` decides which quotes of a longer run form it.
      const n = state.identifier !== '' ? parseInt(state.identifier, 10) : 3
      return quoteRunCloser(line, from, '"', n, state)
    }
    case 'rRaw':
    case 'swiftExtended': {
      // `closerAnchor` splits these two: R's raw constant closes wherever its punctuation lands, while a Swift multi-line literal's delimiter has to begin its line.
      const anchor = state.closerAnchor ?? 'anywhere'
      if (anchor !== 'anywhere') {
        const start = closerSearchStart(line, from, anchor)
        if (start === -1 || !line.startsWith(state.identifier, start)) return null
        return { maskEnd: start + state.identifier.length }
      }
      // An R raw character constant has no escape sequences at all, so its closing run is a plain search (R base help page `?Quotes`, "Raw character constants"). A Swift extended-delimiter string closes the same way: inside one, `\` and `"` lose their special meaning and an escape needs the matching hash count (The Swift Programming Language, "Strings and Characters", section "Extended String Delimiters"), so a backslash cannot hide the closer either.
      const idx = line.indexOf(state.identifier, from)
      return idx === -1 ? null : { maskEnd: idx + state.identifier.length }
    }
    case 'rString': {
      const idx = findRQuoteEnd(line, from, state.identifier)
      return idx === -1 ? null : { maskEnd: idx + 1 }
    }
    case 'verbatim': {
      // No anchor is consulted here on purpose: a C# verbatim string closes on its next non-doubled quote wherever that falls, and it is the reason MULTILINE_CLOSER_ANCHOR.csharp is `'anywhere'` -- see that entry.
      if (!state.interpolated) {
        // A `"` closes the verbatim string unless doubled (`""`), which is an escaped literal quote and does not close it.
        let j = from
        while (j < line.length) {
          if (line[j] === '"') {
            if (line[j + 1] === '"') {
              j += 2
              continue
            }
            return { maskEnd: j + 1 }
          }
          j++
        }
        return null
      }
      // Interpolated verbatim string (`$@"..."` / `@$"..."`): a bare `{` opens an interpolation hole whose content is real code, not string content, so a `"` inside a nested string literal within the hole (e.g. `Map("}")` in `$@"{Map("}")}"`) must not be misread as this verbatim string's own closing quote - mirrors `stripStringLiterals`'s own bareBraceHole handling for the single-line `$"..."` case (see that function's doc comment), scoped to one line only. A hole (or its nested string) that itself spans multiple lines is a known, documented gap - same class of imprecision `stripStringLiterals` and this function's own non-interpolated branch above already accept.
      let j = from
      let holeDepth = 0
      let nestedQuote: string | null = null
      while (j < line.length) {
        const c = line[j]
        if (nestedQuote !== null) {
          if (c === '\\' && j + 1 < line.length) {
            j += 2
            continue
          }
          if (c === nestedQuote) {
            nestedQuote = null
          }
          j++
          continue
        }
        if (holeDepth > 0) {
          if (c === '"' || c === "'") {
            nestedQuote = c
            j++
            continue
          }
          if (c === '{') holeDepth++
          else if (c === '}') holeDepth--
          j++
          continue
        }
        // A doubled brace outside a hole is an escaped literal brace (`{{` in `$@"class {{"`), not a hole opener.
        if ((c === '{' || c === '}') && line[j + 1] === c) {
          j += 2
          continue
        }
        if (c === '{') {
          holeDepth = 1
          j++
          continue
        }
        if (c === '"') {
          if (line[j + 1] === '"') {
            j += 2
            continue
          }
          return { maskEnd: j + 1 }
        }
        j++
      }
      return null
    }
    case 'psHereDouble':
    case 'psHereSingle': {
      // `column0` per this language's MULTILINE_CLOSER_ANCHOR entry: a here-string terminator takes no indent.
      const start = closerSearchStart(line, from, state.closerAnchor ?? 'anywhere')
      const terminator = state.kind === 'psHereDouble' ? '"@' : "'@"
      if (start === -1 || !line.startsWith(terminator, start)) return null
      return { maskEnd: start + terminator.length }
    }
    default:
      return null
  }
}

/** Result of an opener search: where the opener starts, and either where it closes on the same line, or the carried state to use if it doesn't. */
interface OpenerMatch {
  openStart: number
  closesSameLine: number | null
  state: MultilineStringState
}

// Line-comment marker(s) recognized for each language's findMultilineOpener guard below -- an opener-shaped sequence sitting inside one of these is prose, not real syntax.
const MULTILINE_OPENER_COMMENT_MARKERS: Record<MultilineStringLang, string[]> = {
  php: ['//', '#'],
  kotlin: ['//'],
  graphql: ['#'],
  csharp: ['//'],
  powershell: ['#'],
  swift: ['//'],
  elixir: ['#'],
  scala: ['//'],
  dart: ['//'],
  r: ['#'],
}

// Languages whose findMultilineOpener guard also needs the `/* ... */` block-comment check below. PowerShell is deliberately excluded: its block-comment opener `<#` always contains the literal `#` character that MULTILINE_OPENER_COMMENT_MARKERS.powershell already scans for, so the line-comment guard above incidentally already treats everything from `<#` onward as commented -- an equivalent check here would be redundant.
const MULTILINE_OPENER_BLOCK_COMMENT_LANGS: ReadonlySet<MultilineStringLang> = new Set(['php', 'kotlin', 'csharp', 'swift', 'scala', 'dart'])

// Opening punctuation of an R raw character constant, anchored at the `r`/`R` prefix: quote, an optional dash run, then one of the three bracket openers (R base help page `?Quotes`, "Raw character constants"). Sticky rather than `^`-anchored so a content-wide scan can test one offset without slicing the rest of the file on every character.
const R_RAW_OPENER_RE = /[rR](["'])(-*)([([{])/y
// The bracket the closing sequence mirrors, per the same reference.
const R_RAW_CLOSE_BRACKET: Record<string, string> = { '(': ')', '[': ']', '{': '}' }
// Characters R allows inside a name (R Language Definition, section 10.3.2 "Identifiers"), used only to tell a standalone `r` prefix from the last letter of a longer name.
const R_IDENT_CHAR_RE = /[A-Za-z0-9._]/

/** An R raw character constant opening at some offset: where its opening punctuation ends, and the exact sequence that closes it. */
export interface RRawOpener {
  /** Offset just past the opening `r"(` / `R'-['` punctuation, where the constant's verbatim content begins. */
  openerEnd: number
  /** Mirrored bracket, the same dash run, then the same quote -- the literal text that ends this constant. */
  closer: string
}

/** Match an R raw character constant opening at `index` in `text`, or null when none does. The `r`/`R` prefix only opens one when it is a token of its own, so a preceding identifier character means this is the tail of a longer name rather than a prefix. Exported so the line-scoped mask in {@link findMultilineOpener} and the content-scoped delimiter walks (R's parameter-list scan and {@link findMatchingBraceEndLine}) all read one copy of the rule: a raw constant's content is verbatim, so a walk that instead reads it as an ordinary quoted string re-pairs the quotes inside it and then counts a bracket in its text as a real delimiter. */
export function matchRRawOpener(text: string, index: number): RRawOpener | null {
  const ch = text[index]
  if (ch !== 'r' && ch !== 'R') return null
  if (R_IDENT_CHAR_RE.test(text[index - 1] ?? '')) return null
  R_RAW_OPENER_RE.lastIndex = index
  const m = R_RAW_OPENER_RE.exec(text)
  if (m === null) return null
  const close = R_RAW_CLOSE_BRACKET[m[3] ?? '']
  if (close === undefined) return null
  return { openerEnd: index + m[0].length, closer: `${close}${m[2] ?? ''}${m[1] ?? ''}` }
}

/** A Groovy slashy or dollar-slashy string found at an offset: where its content begins, where the closing delimiter starts, and where the whole literal ends. */
export interface GroovySlashy {
  bodyStart: number
  bodyEnd: number
  end: number
}

/** Characters after which Groovy expects an operand, so a `/` following one opens a slashy string rather than dividing. `==~`, `=~`, `!` and the arithmetic operators all end in one of these. */
const GROOVY_OPERAND_BEFORE: ReadonlySet<string> = new Set([...'([{,;=+-*/%<>!&|^~?:'])

/** Longest body either Groovy slashy form may have; see the scan loop in {@link matchGroovySlashy} for why a bound is required rather than merely tidy. */
const MAX_GROOVY_SLASHY_BODY = 1024

/** Keywords that end in identifier characters yet are still followed by an operand, so `return /x/` is a slashy string and not a division. */
const GROOVY_OPERAND_KEYWORDS: ReadonlySet<string> = new Set(['return', 'case', 'in', 'new', 'assert', 'instanceof'])

/** True when a `/` at `index` sits where Groovy expects a value rather than an operator. */
function groovyOperandPosition(text: string, index: number): boolean {
  let i = index - 1
  while (i >= 0 && (text[i] === ' ' || text[i] === '\t')) i--
  if (i < 0) return true
  const ch = text[i]!
  if (ch === '\n' || ch === '\r') return true
  if (GROOVY_OPERAND_BEFORE.has(ch)) return true
  // An identifier, `)`, `]`, `}`, digit or closing quote means a value just ended, so the `/` divides it.
  if (!/[\w$]/.test(ch)) return false
  let j = i
  while (j >= 0 && /[\w$]/.test(text[j]!)) j--
  return GROOVY_OPERAND_KEYWORDS.has(text.slice(j + 1, i + 1))
}

/** Match a Groovy slashy (`/.../`) or dollar-slashy (`$/.../$`) string opening at `index`, or null when none does (https://groovy-lang.org/syntax.html, sections "Slashy string" and "Dollar slashy string"). Exported so the brace-language masker and `pack`'s comment stripper read one copy of the rule: neither `"` nor `'` delimits these, so a walk that does not know them reads an apostrophe in one as opening a string and a `//` or `/*` in one as opening a comment. A `/` is ambiguous with division and is resolved by position: it opens a string only where an operand is expected. Two deliberate limitations follow, both erring towards leaving code alone. A slashy string is confined to the line it opens on, even though Groovy lets one span lines -- an unterminated `/` would otherwise swallow the rest of the file on a mere division misread. And `//` and an empty slashy string are spelled the same, so `//` is always the comment Groovy reads it as. The unambiguous `$/` form has neither restriction and may span lines. */
export function matchGroovySlashy(text: string, index: number): GroovySlashy | null {
  const dollar = text[index] === '$' && text[index + 1] === '/'
  if (!dollar) {
    if (text[index] !== '/') return null
    const next = text[index + 1]
    if (next === '/' || next === '*') return null
    if (!groovyOperandPosition(text, index)) return null
  }
  const bodyStart = index + (dollar ? 2 : 1)
  // A failed scan runs to this bound, so the cap is what keeps a file full of unterminated `$/` from costing O(n^2): every `$` would otherwise scan to end of file. No real regex or text block comes near 1 KB, and a literal that does is simply left unmasked, which is where this started rather than anywhere worse.
  const limit = Math.min(text.length, bodyStart + MAX_GROOVY_SLASHY_BODY)
  for (let i = bodyStart; i < limit; i++) {
    const ch = text[i]
    if (dollar) {
      // Inside a dollar-slashy string only `$$` and `$/` are escapes; a lone `/` is content.
      if (ch === '$' && (text[i + 1] === '$' || text[i + 1] === '/')) {
        i++
        continue
      }
      if (ch === '/' && text[i + 1] === '$') return { bodyStart, bodyEnd: i, end: i + 2 }
      continue
    }
    if (ch === '\\' && text[i + 1] === '/') {
      i++
      continue
    }
    if (ch === '\n') return null
    if (ch === '/') return { bodyStart, bodyEnd: i, end: i + 1 }
  }
  return null
}

/** Closing delimiter for each Elixir sigil opener. The four bracket forms close on their mirror and nest; the rest close on a repeat of themselves (Elixir "Sigils" guide). */
const ELIXIR_SIGIL_CLOSER: Readonly<Record<string, string>> = { '(': ')', '[': ']', '{': '}', '<': '>', '/': '/', '|': '|', '"': '"', "'": "'" }

/** Opening delimiter for each nesting Elixir sigil closer; absent for the non-nesting ones, which is what tells {@link elixirSigilEnd} not to count depth. */
const ELIXIR_SIGIL_OPENER: Readonly<Record<string, string>> = { ')': '(', ']': '[', '}': '{', '>': '<' }

/** A non-heredoc Elixir sigil opening at an offset: where its content begins, what closes it, and whether it takes backslash escapes. */
export interface ElixirSigilOpener {
  openerEnd: number
  closer: string
  escapes: boolean
}

/** Match a non-heredoc Elixir sigil opening at `index`: `~`, then one lowercase letter or a run of uppercase letters, then a delimiter from `/ | " ' ( [ { <` (Elixir "Sigils" guide and the `Kernel.SpecialForms` docs). A lowercase sigil takes `\` escapes; an uppercase one takes none. A heredoc sigil (`~S"""`) returns null on purpose: its `"""` run is what the triple-quote opener already finds, and that path handles the indentation-anchored closer heredocs require. */
export function matchElixirSigilOpener(line: string, index: number): ElixirSigilOpener | null {
  if (line[index] !== '~') return null
  let i = index + 1
  const first = line[i] ?? ''
  let escapes: boolean
  if (first >= 'a' && first <= 'z') {
    escapes = true
    i++
  } else if (first >= 'A' && first <= 'Z') {
    escapes = false
    while (i < line.length && (line[i] ?? '') >= 'A' && (line[i] ?? '') <= 'Z') i++
  } else {
    return null
  }
  const delim = line[i] ?? ''
  const closer = ELIXIR_SIGIL_CLOSER[delim]
  if (closer === undefined) return null
  if ((delim === '"' || delim === "'") && line[i + 1] === delim && line[i + 2] === delim) return null
  return { openerEnd: i + 1, closer, escapes }
}

/** Offset just past the delimiter closing an open Elixir sigil, or -1 when it stays open past this line. Updates `state.depth` for the bracket forms, whose delimiters nest, so a `(` in the body does not let the matching `)` close the sigil early. */
function elixirSigilEnd(line: string, from: number, state: MultilineStringState): number {
  const closer = state.identifier
  const opener = ELIXIR_SIGIL_OPENER[closer]
  for (let i = from; i < line.length; i++) {
    const ch = line[i]
    if (state.escapes === true && ch === '\\') {
      i++
      continue
    }
    if (opener !== undefined && ch === opener) {
      state.depth = (state.depth ?? 0) + 1
      continue
    }
    if (ch === closer) {
      if ((state.depth ?? 0) > 0) {
        state.depth = (state.depth ?? 0) - 1
        continue
      }
      return i + 1
    }
  }
  return -1
}

// Opening punctuation of a Swift extended-delimiter string, anchored at its first `#`: a run of one or more `#`, then either `"""` (the multi-line form) or a single `"` (the single-line form). Sticky for the same reason R_RAW_OPENER_RE is: a scan tests one offset without slicing the rest of the line.
const SWIFT_EXTENDED_OPENER_RE = /(#+)("""|")/y

/** A Swift extended-delimiter string opening at some offset: where its opening punctuation ends, whether it is the multi-line form, and the exact sequence that closes it. */
export interface SwiftExtendedOpener {
  /** Offset just past the opening `#"` / `##"""` punctuation, where the string's verbatim content begins. */
  openerEnd: number
  /** True for the `#"""` ... `"""#` multi-line form, which is the only extended form that may carry across lines. */
  multiline: boolean
  /** Closing quote run then the opener's own hash run, e.g. `"##` or `"""#`. */
  closer: string
}

/** Match a Swift extended-delimiter string opening at `index` in `text`, or null when none does. Any number of `#` may pad the delimiter and the count must match to close, so the hash run is carried on the result rather than assumed to be one (The Swift Programming Language, "Strings and Characters", section "Extended String Delimiters"). The `#` must be immediately followed by the quote run, which is what keeps Swift's other `#` spellings -- `#available(iOS 15, *)`, `#selector(foo)`, `#file`, `#if`, and macro attachment -- from being read as string openers. */
export function matchSwiftExtendedOpener(text: string, index: number): SwiftExtendedOpener | null {
  if (text[index] !== '#') return null
  SWIFT_EXTENDED_OPENER_RE.lastIndex = index
  const m = SWIFT_EXTENDED_OPENER_RE.exec(text)
  if (m === null) return null
  const hashes = m[1] ?? ''
  const multiline = m[2] === '"""'
  return { openerEnd: index + m[0].length, multiline, closer: `${multiline ? '"""' : '"'}${hashes}` }
}

// Characters that end an unquoted here-document delimiter word: shell metacharacters and whitespace (GNU Bash Reference Manual, section 2 "Definitions", "metacharacter").
const BASH_WORD_TERMINATORS = new Set([' ', '\t', '\n', '|', '&', ';', '(', ')', '<', '>'])

/** A bash here-document redirection opening at some offset: where its opening punctuation and delimiter word end, and the terminator line that closes it. */
export interface BashHeredocOpener {
  /** Offset just past the delimiter word, where the rest of the command line continues. */
  openerEnd: number
  /** The delimiter after quote removal, which is the exact text the closing line must equal. */
  terminator: string
}

/** Match a bash here-document redirection opening at `index` in `text`, or null when none does. The delimiter is an ordinary shell word, so it may be quoted in whole or in part and the terminator is that word after quote removal: `<<\EOF`, `<<'END-OF-FILE'` and `<<"E"OF` close on `EOF`, `END-OF-FILE` and `EOF` respectively (GNU Bash Reference Manual, section 3.6.6 "Here Documents"). Quoting only decides whether the body is expanded, which no index cares about, so every form returns the same shape. A preceding `<` or a following `<` rules the match out, which is what keeps the `<<<` here-string (section 3.6.7 "Here Strings") and the `<<` left-shift operator (section 6.5 "Shell Arithmetic") from being read as here-document openers. */
export function matchBashHeredocOpener(text: string, index: number): BashHeredocOpener | null {
  if (text[index] !== '<' || text[index + 1] !== '<') return null
  if (text[index - 1] === '<' || text[index + 2] === '<') return null
  let i = index + 2
  if (text[i] === '-') i++
  while (text[i] === ' ' || text[i] === '\t') i++
  let terminator = ''
  while (i < text.length) {
    const ch = text[i]
    if (ch === "'") {
      const close = text.indexOf("'", i + 1)
      if (close === -1) return null
      terminator += text.slice(i + 1, close)
      i = close + 1
      continue
    }
    if (ch === '"') {
      let j = i + 1
      for (; j < text.length; j++) {
        if (text[j] === '\\') {
          terminator += text[j + 1] ?? ''
          j++
          continue
        }
        if (text[j] === '"') break
        terminator += text[j]
      }
      if (j >= text.length) return null
      i = j + 1
      continue
    }
    if (ch === '\\') {
      if (i + 1 >= text.length) break
      terminator += text[i + 1]
      i += 2
      continue
    }
    if (ch === undefined || BASH_WORD_TERMINATORS.has(ch)) break
    terminator += ch
    i++
  }
  if (terminator === '') return null
  return { openerEnd: i, terminator }
}

/** Index of the `quote` that ends an ordinary R character constant started before `start`, or -1 when the line ends with it still open. Backslash escapes a quote inside one (R Language Definition, section 10.3.1 "Literal constants"). */
function findRQuoteEnd(line: string, start: number, quote: string): number {
  for (let j = start; j < line.length; j++) {
    const c = line[j]
    if (c === '\\') {
      j++
      continue
    }
    if (c === quote) return j
  }
  return -1
}

/** True if `idx` falls inside a `/* ... *\/` block-comment span that opens on this same line at or before `idx` and has not yet closed by `idx`. Mirrors the open/close scan `stripBlockCommentSpan` performs, but only answers the "is idx inside a same-line block comment" question for `findMultilineOpener`'s guard below -- a block comment that started on a PRIOR line is already handled by each caller's existing `inComment` gate, which skips calling `stripMultilineStringSpan` (and therefore this function) entirely on lines that start already inside one. */
function createSameLineBlockCommentProbe(line: string, from: number, opts: StripStringOpts = {}): (idx: number) => boolean {
  let comment = false
  let j = from
  let last = from
  let inside = createStringProbe(line, from, opts)
  // The next delimiter at or after `j`, kept until `j` moves so repeated questions do not search the same stretch again.
  let nextAt = -2
  let nextFor = -1
  const next = (token: string): number => {
    if (nextFor !== j) {
      nextAt = line.indexOf(token, j)
      nextFor = j
    }
    return nextAt
  }
  return (idx) => {
    if (idx < last) {
      comment = false
      j = from
      nextFor = -1
      inside = createStringProbe(line, from, opts)
    }
    last = idx
    while (j < idx) {
      if (!comment) {
        const open = next('/*')
        if (open === -1 || open >= idx) return false
        if (inside(open)) {
          j = open + 2
          continue
        }
        comment = true
        j = open + 2
      } else {
        const close = next('*/')
        if (close === -1 || close >= idx) return true
        comment = false
        j = close + 2
      }
    }
    return comment
  }
}

function findMultilineOpener(line: string, from: number, lang: MultilineStringLang): OpenerMatch | null {
  // Where this line's real (not-inside-a-string) `//`/`#` comment begins, if any. An opener match at or after this index is opener-shaped text inside a comment (e.g. `// see """docs` or `# example: @"`), not a genuine multi-line string opener -- without this, such a line desyncs every following line's parse state (brace counting, symbol extraction) until an unrelated later closer happens to be found. `from` marks where a previously-closed multi-line string (that closed mid-line) ends -- everything in `line` before it is masked string content, not real code. Scanning these guards from index 0 instead would let a `//`/`#`, unbalanced `/*`, or odd quote count that merely happens to sit inside that ALREADY-CLOSED string's own content wrongly veto a genuine second opener later on the same line, so every guard below is bounded to start at `from`. Scala's `'sym` and `'{` open no string, so its string questions carry the same symbol rule the string blanker uses; every other language reads quotes plainly.
  const stringOpts: StripStringOpts = lang === 'scala' ? { symbolLiterals: true } : {}
  const commentIdx = lineCommentStartIndex(line, MULTILINE_OPENER_COMMENT_MARKERS[lang], from, stringOpts)
  const inString = createStringProbe(line, from, stringOpts)
  const inBlockComment = MULTILINE_OPENER_BLOCK_COMMENT_LANGS.has(lang) ? createSameLineBlockCommentProbe(line, from, stringOpts) : null
  const isCommented = (idx: number): boolean => (commentIdx !== -1 && idx >= commentIdx) || (inBlockComment !== null && inBlockComment(idx))

  if (lang === 'php') {
    // <<<IDENTIFIER (heredoc) or <<<'IDENTIFIER'/<<<"IDENTIFIER" (nowdoc uses single quotes). A marker inside a string or comment is skipped and the next one on the line is tried.
    const re = /<<<\s*(['"]?)([A-Za-z_]\w*)\1/g
    re.lastIndex = from
    for (let m = re.exec(line); m !== null; m = re.exec(line)) {
      if (inString(m.index) || isCommented(m.index)) continue
      const identifier = m[2] ?? ''
      const kind: MultilineStringKind = m[1] === "'" ? 'nowdoc' : 'heredoc'
      // Heredoc/nowdoc syntax never has real code after the opening marker on the same line.
      return { openStart: m.index, closesSameLine: null, state: { kind, identifier, closerAnchor: MULTILINE_CLOSER_ANCHOR[lang] } }
    }
    return null
  }

  if (lang === 'kotlin' || lang === 'swift' || lang === 'scala' || lang === 'graphql') {
    // Kotlin raw strings, Swift multi-line string literals and Scala multi-line string literals all use a fixed `"""` delimiter (unlike C#'s variable-length `"{3,}` run), so one branch serves all three. Swift alone also has the extended-delimiter family (`#"..."#`, `##"""..."""##`, any hash count, which must match to close). Unlike R's raw constant, one that closes on the same line is masked rather than skipped: no Swift matcher reads a symbol name out of string content -- FUNC_RE, INIT_RE, SUBSCRIPT_RE, PROPERTY_RE and TYPE_HEADER_RE each read a bare identifier after a keyword -- so blanking one cannot cost a name, while leaving it unmasked lets a `}` inside it close the enclosing declaration early.
    let swiftExt: OpenerMatch | null = null
    if (lang === 'swift') {
      for (let h = line.indexOf('#', from); h !== -1; h = line.indexOf('#', h + 1)) {
        const ext = matchSwiftExtendedOpener(line, h)
        if (ext === null || inString(h) || isCommented(h)) continue
        const extClose = line.indexOf(ext.closer, ext.openerEnd)
        const extState: MultilineStringState = { kind: 'swiftExtended', identifier: ext.closer, closerAnchor: MULTILINE_CLOSER_ANCHOR[lang] }
        if (extClose !== -1) {
          swiftExt = { openStart: h, closesSameLine: extClose + ext.closer.length, state: extState }
          break
        }
        // Only the `#"""` form may carry across lines. A single-line `#"..."#` cannot contain a newline, so one with no closer on its own line is malformed source rather than an open span: it is skipped so it cannot blank every following line of the file.
        if (ext.multiline) {
          swiftExt = { openStart: h, closesSameLine: null, state: extState }
          break
        }
      }
    }
    // Mirrors PHP's heredoc-opener guard above: a `"""` that textually appears inside an already-open single-line string literal (or a comment) is not a real raw-string opener, so the next run on the line is tried; a rejected run is skipped whole.
    let idx = line.indexOf('"""', from)
    while (idx !== -1 && (inString(idx) || isCommented(idx))) idx = line.indexOf('"""', idx + 3)
    // An extended opener starting before the first bare `"""` wins, which is also what makes `#"""` read as one extended opener rather than a `#` followed by a plain multi-line string.
    if (swiftExt !== null && (idx === -1 || swiftExt.openStart < idx)) return swiftExt
    if (idx === -1) return null
    const runClose = TRIPLE_QUOTE_RUN_CLOSE[lang]
    const tripleState: MultilineStringState = { kind: 'tripleQuote', identifier: '3', runClose, closerAnchor: MULTILINE_CLOSER_ANCHOR[lang] }
    const closeEnd = closingQuoteRunEnd(line, idx + 3, '"', 3, runClose)
    if (closeEnd !== -1) {
      return { openStart: idx, closesSameLine: closeEnd, state: tripleState }
    }
    return { openStart: idx, closesSameLine: null, state: tripleState }
  }

  if (lang === 'elixir' || lang === 'dart') {
    // Elixir heredocs open with `"""` or `'''`, and `@doc`/`@moduledoc` bodies -- which are heredocs -- routinely contain example code. Whichever delimiter appears first on the line wins, so a `'''` inside a `"""` body (or vice versa) is content, not a second opener. A sigil heredoc (`~S"""`, `~s'''`) needs no special case: its delimiter run is what this finds, and the sigil prefix is left as ordinary code before the opener. Dart's multi-line strings spell the same two delimiters and share the same "first one on the line wins" rule, so they route through this branch too; a raw multi-line string (`r'''`/`r"""`) needs no special case either, since the `r` prefix is left as ordinary code before the delimiter run this finds. The earliest `"""` or `'''` that sits in neither a string nor a comment: a rejected run is skipped whole and the search goes on, so a quoted triple does not hide a real one later on the line.
    let first: [number, MultilineStringKind, string] | undefined
    let dq = line.indexOf('"""', from)
    let sq = line.indexOf("'''", from)
    for (let at = from; ; ) {
      // Only a run that fell behind `at` is searched for again, so an absent delimiter costs one search and not one per candidate.
      if (dq !== -1 && dq < at) dq = line.indexOf('"""', at)
      if (sq !== -1 && sq < at) sq = line.indexOf("'''", at)
      if (dq === -1 && sq === -1) break
      const useDq = sq === -1 || (dq !== -1 && dq < sq)
      const pos = useDq ? dq : sq
      if (!inString(pos) && !isCommented(pos)) {
        first = useDq ? [pos, 'tripleQuote', '"""'] : [pos, 'tripleSingleQuote', "'''"]
        break
      }
      at = pos + 3
    }
    // A sigil that is not a heredoc (`~s{...}`, `~r/.../`, `~w(...)`) may span lines too, and only the heredoc forms were masked before -- so a `def` inside one was indexed as a real function and a bare `end` inside one popped the enclosing module's frame, orphaning everything after it. Whichever opener comes first on the line wins, so a `~s` inside a heredoc body stays content and a `"""` inside a sigil body does too. Dart shares this branch but has no sigils.
    if (lang === 'elixir') {
      for (let t = line.indexOf('~', from); t !== -1; t = line.indexOf('~', t + 1)) {
        if (first !== undefined && first[0] < t) break
        const open = matchElixirSigilOpener(line, t)
        if (open === null || inString(t) || isCommented(t)) continue
        const state: MultilineStringState = { kind: 'sigil', identifier: open.closer, depth: 0, escapes: open.escapes }
        const end = elixirSigilEnd(line, open.openerEnd, state)
        return { openStart: t, closesSameLine: end === -1 ? null : end, state }
      }
    }
    if (first === undefined) return null
    const [idx, kind, delim] = first
    const runClose = TRIPLE_QUOTE_RUN_CLOSE[lang]
    const state: MultilineStringState = { kind, identifier: '3', runClose, closerAnchor: MULTILINE_CLOSER_ANCHOR[lang] }
    const closeEnd = closingQuoteRunEnd(line, idx + 3, delim[0] ?? '"', 3, runClose)
    if (closeEnd !== -1) return { openStart: idx, closesSameLine: closeEnd, state }
    return { openStart: idx, closesSameLine: null, state }
  }

  if (lang === 'r') {
    // R has no fixed-delimiter multi-line form. An ordinary `"..."`/`'...'` character constant may itself run across lines (R Language Definition, section 10.3.1 "Literal constants"), and a raw constant opens with `r"(`, `R'['`, `r"{` and so on, with optional dash padding (`r"---(`), closing on the mirrored bracket, the same dash run, and the same quote (R base help page `?Quotes`, "Raw character constants", added in R 4.0.0). Only a constant left OPEN at end of line is reported as an opener: one that closes on the same line is skipped over rather than masked, because masking it would blank the class name out of `setClass("Point", ...)`, which is exactly where the R extractor reads that symbol's name from.
    const limit = commentIdx === -1 ? line.length : commentIdx
    let i = from
    while (i < limit) {
      const ch = line[i] ?? ''
      if (ch === '`') {
        // A backtick-quoted non-syntactic name (R Language Definition, section 10.3.2 "Identifiers") is an identifier, not a character constant, and may legally contain a quote character, so it is skipped whole rather than scanned for quotes.
        const end = line.indexOf('`', i + 1)
        if (end === -1 || end >= limit) return null
        i = end + 1
        continue
      }
      const raw = matchRRawOpener(line, i)
      if (raw !== null) {
        const closeIdx = line.indexOf(raw.closer, raw.openerEnd)
        if (closeIdx === -1) return { openStart: i, closesSameLine: null, state: { kind: 'rRaw', identifier: raw.closer, closerAnchor: MULTILINE_CLOSER_ANCHOR[lang] } }
        i = closeIdx + raw.closer.length
        continue
      }
      if (ch === '"' || ch === "'") {
        const closeIdx = findRQuoteEnd(line, i + 1, ch)
        if (closeIdx === -1) return { openStart: i, closesSameLine: null, state: { kind: 'rString', identifier: ch, closerAnchor: MULTILINE_CLOSER_ANCHOR[lang] } }
        i = closeIdx + 1
        continue
      }
      i++
    }
    return null
  }

  if (lang === 'csharp') {
    // C# 11+ raw string literals open with a run of 3 or MORE `"` characters (not just a fixed `"""`); the closer must match that same run length or a longer one. Match the longest available run so a 4- or 5-quote opener is recognized instead of only ever matching 3.
    const tripleRe = /"{3,}/g
    tripleRe.lastIndex = from
    // Same guard as PHP's heredoc opener and Kotlin above: the first run that is in neither a string nor a comment.
    let tripleM = tripleRe.exec(line)
    while (tripleM !== null && (inString(tripleM.index) || isCommented(tripleM.index))) tripleM = tripleRe.exec(line)
    const tripleIdx = tripleM ? tripleM.index : -1
    const tripleLen = tripleM ? tripleM[0].length : 0

    const verbRe = /\$?@\$?"/g
    verbRe.lastIndex = from
    // Same guard as the triple-quote branch above: an `@"` (or `$@"`) that textually appears inside an already-open single-line string literal - e.g. the ordinary string `"@"` in `private const string At = "@";` - is not a real verbatim-string opener.
    let verbM = verbRe.exec(line)
    while (verbM !== null && (isCommented(verbM.index) || inString(verbM.index))) verbM = verbRe.exec(line)
    const verbIdx = verbM ? verbM.index : -1

    if (tripleIdx === -1 && verbIdx === -1) return null
    const useTriple = tripleIdx !== -1 && (verbIdx === -1 || tripleIdx < verbIdx)

    if (useTriple) {
      const rawState: MultilineStringState = { kind: 'tripleQuote', identifier: String(tripleLen), runClose: TRIPLE_QUOTE_RUN_CLOSE.csharp, closerAnchor: MULTILINE_CLOSER_ANCHOR[lang] }
      const closeEnd = closingQuoteRunEnd(line, tripleIdx + tripleLen, '"', tripleLen, rawState.runClose ?? 'last')
      if (closeEnd !== -1) {
        return { openStart: tripleIdx, closesSameLine: closeEnd, state: rawState }
      }
      return { openStart: tripleIdx, closesSameLine: null, state: rawState }
    }

    // Verbatim: content starts right after the opening `"`. `$@"..."` / `@$"..."` marks an interpolated verbatim string - findMultilineCloser needs to know so it scans hole-aware.
    const quoteIdx = verbIdx + (verbM?.[0].length ?? 1) - 1
    const interpolated = (verbM?.[0] ?? '').includes('$')
    const closer = findMultilineCloser(line, quoteIdx + 1, { kind: 'verbatim', identifier: '', interpolated })
    if (closer !== null) {
      return { openStart: verbIdx, closesSameLine: closer.maskEnd, state: { kind: 'verbatim', identifier: '', interpolated } }
    }
    return { openStart: verbIdx, closesSameLine: null, state: { kind: 'verbatim', identifier: '', interpolated } }
  }

  if (lang === 'powershell') {
    // PowerShell here-strings require `@"` / `@'` to be the last non-whitespace token on the opening line; nothing (not even a trailing comment) may follow it. That end-of-line requirement alone doesn't rule out the opener-shaped text itself living inside a `#` comment (e.g. a line that is entirely `# example: @"`), so isCommented is still checked.
    const re = /@("|')\s*$/
    const tail = line.slice(from)
    const m = re.exec(tail)
    if (!m) return null
    const openStart = from + m.index
    if (isCommented(openStart)) return null
    // Same guard as the other branches above: an ordinary string ending in `@"` (e.g. `$email = "admin@"`) is not a real here-string opener - the `@` there falls inside an already-open single-line string literal, not immediately after one.
    if (inString(openStart)) return null
    const kind: MultilineStringKind = m[1] === '"' ? 'psHereDouble' : 'psHereSingle'
    // Here-strings never close on the opening line by construction.
    return { openStart, closesSameLine: null, state: { kind, identifier: '', closerAnchor: MULTILINE_CLOSER_ANCHOR[lang] } }
  }

  return null
}

/** Multi-line counterpart to `stripStringLiterals`, for the string forms that function's own doc comment calls out as gaps: PHP heredoc/nowdoc, Kotlin/C# triple-quoted raw strings, C# verbatim strings, and PowerShell here-strings. All of these can span multiple lines, so - like `stripBlockCommentSpan` - this takes and returns a carried state token instead of being usable standalone on a single line. Everything from the opener through the closer (inclusive) is replaced with spaces, preserving line length/column positions, so brace/paren characters anywhere in the span - including in the opener or closer syntax itself - are invisible to a caller's brace-depth counter. Content before the opener and after the closer is left untouched. `lang` restricts which opener syntaxes are recognized (each language only has some of these forms), and callers are expected to run this once per line, threading `state` through line-by-line the same way `inComment` is threaded through `stripBlockCommentSpan`. Known limitation: opener detection does not fully cross-check against `stripBlockCommentSpan`'s comment state or single-line string context (beyond the `isInsideStringLiteral` guard PHP's heredoc opener already applies), so a multi-line-string-opener-shaped sequence of characters appearing inside an unrelated comment is a rare false positive this function does not defend against - the same class of imprecision `stripStringLiterals` itself already accepts. */
export function stripMultilineStringSpan(
  line: string,
  state: MultilineStringState | null,
  lang: MultilineStringLang,
): { code: string; state: MultilineStringState | null } {
  let code = ''
  let i = 0
  let cur = state

  while (i < line.length) {
    if (cur !== null) {
      const closed = findMultilineCloser(line, i, cur)
      if (closed === null) {
        code += ' '.repeat(line.length - i)
        i = line.length
        continue
      }
      code += ' '.repeat(closed.maskEnd - i)
      i = closed.maskEnd
      cur = null
      continue
    }

    const opened = findMultilineOpener(line, i, lang)
    if (opened === null) {
      code += line.slice(i)
      break
    }
    code += line.slice(i, opened.openStart)
    if (opened.closesSameLine !== null) {
      code += ' '.repeat(opened.closesSameLine - opened.openStart)
      i = opened.closesSameLine
      cur = null
    } else {
      code += ' '.repeat(line.length - opened.openStart)
      i = line.length
      cur = opened.state
    }
  }

  return { code, state: cur }
}

// --------------------------------------------------------------------------- Symbol emitter factory ---------------------------------------------------------------------------

export interface MiniSection {
  heading: string
  level: number
  line: number
  endLine: number
}

/** An import/include/using directive found by a regex-based language adapter. */
export interface AdapterImport {
  readonly kind: string
  readonly target: string
  readonly line: number
}

/** A symbol's line span plus its extracted body text, used by adapters that resolve a multi-line block's extent via a forward search (e.g. brace-matching) rather than treating every symbol as single-line. */
export interface AdapterSpan {
  readonly startLine: number
  readonly endLine: number
  readonly body: string
}

/** Build a SymbolEntry from a resolved multi-line span. `parent` (formerly named `docstring` and stored in that field -- several callers pass a container/object name here, e.g. apex.ts's trigger `objectName`) now lives in its own `parent` column, separate from `docstring`. `lines`/`style`, when both given, recover a real doc comment immediately above the span's start line via {@link precedingDocComment}; omitted (or a language whose comment syntax doesn't fit `'c'`/`'hash'`/`'vb'`), `docstring` stays `''`. */
export function makeSpanSymbol(
  filePath: string,
  name: string,
  kind: string,
  span: AdapterSpan,
  parent = '',
  lines?: readonly string[],
  style?: DocCommentStyle,
): SymbolEntry {
  return {
    filePath,
    name,
    kind,
    lineStart: span.startLine,
    lineEnd: span.endLine,
    body: span.body,
    docstring: lines !== undefined && style !== undefined ? precedingDocComment(lines, span.startLine, style) : '',
    parent,
  }
}

/** Build a single-line SymbolEntry (lineStart === lineEnd === line). `sig` becomes `body`. `parent` now lives in its own `parent` field rather than being stored in `docstring` (the "parent lives in the docstring field" convention this adapter family used to share, before the `parent` column existed -- see db.ts's SCHEMA_SQL comment for the full history). `lines`/`style`, when both given, recover a real doc comment immediately above `line` via {@link precedingDocComment}; omitted, `docstring` stays `''`. */
export function makeLineSymbol(
  filePath: string,
  name: string,
  kind: string,
  line: number,
  sig?: string,
  parent?: string,
  lines?: readonly string[],
  style?: DocCommentStyle,
): SymbolEntry {
  return {
    filePath,
    name,
    kind,
    lineStart: line,
    lineEnd: line,
    body: sig ?? '',
    docstring: lines !== undefined && style !== undefined ? precedingDocComment(lines, line, style) : '',
    parent: parent ?? '',
  }
}

/** Factory that returns a closure for emitting one (symbol + section) pair. Deduplicates by (name, kind, line). Caps at maxSymbols (default 10,000: raised from 500 after measuring the actual cost of a much higher cap -- indexing a synthetic 35,000-statement, 1.7 MB SQL file (the densest a single file can get before indexing.large_file_skip_kb's 2 MB default excludes it outright) took 2.4s and grew global.db by 11.7 MB, a one-time per-file-change cost, while this repo's own largest real file sits at 439 symbols (88% of the old 500 cap). The old cap was silently discarding symbols in files not much larger than this project's own biggest one, for negligible protection against a cost the byte-size skip already bounds). */
export function makeSymbolEmitter(
  symbols: SymbolEntry[],
  sections: MiniSection[],
  seen: Set<string>,
  filePath: string,
  maxSymbols = MAX_SYMBOLS_PER_FILE,
  maxHeadingLen = 120,
): (name: string, kind: string, line: number) => void {
  return function emit(name: string, kind: string, line: number): void {
    if (!name || name.length > maxHeadingLen) return
    if (symbols.length >= maxSymbols) return
    // kind must be part of the key: several adapters (sql_idx, graphql_idx, proto_idx, makefile_idx) funnel multiple distinct symbol kinds through this one shared emitter, and a name can legitimately repeat across kinds on the same line (e.g. a same-line `CREATE TABLE foo (...); CREATE FUNCTION foo() ...`). Keying on (name, line) alone let the first kind's emission silently suppress a later kind's emission of the same name.
    const key = `${name}\0${kind}\0${line}`
    if (seen.has(key)) return
    seen.add(key)
    symbols.push({
      filePath,
      name,
      kind,
      lineStart: line,
      lineEnd: line,
      body: '',
      docstring: '',
      parent: '',
    })
    sections.push({ heading: name, level: 1, line, endLine: line })
  }
}

// --------------------------------------------------------------------------- Flat end-line assignment ---------------------------------------------------------------------------

/** Assign `endLine` to each section in a sorted flat list. Each section ends at the line before the next section starts, or at `totalLines` for the last one. When two sections share a start line (e.g. an HTML heading and its inline id anchor, or two `CREATE TABLE`s on one line), `next.line - 1` would fall below the section's own start, so the end is floored at `s.line` to keep the range non-inverted (a point section). */
export function assignFlatEndLines(sections: MiniSection[], totalLines: number): void {
  for (let i = 0; i < sections.length; i++) {
    const s = sections[i]
    if (s === undefined) continue
    // Skip past any siblings that start on the same line as this one and end at the next section that actually starts later. Two sections sharing a start line are co-extensive (an HTML heading and its inline id anchor, both targets of a multi-target Makefile rule): ending the earlier one at `next.line - 1` collapsed it to a single line and handed its whole body to whichever sibling happened to sort last.
    let j = i + 1
    while (j < sections.length && (sections[j]?.line ?? 0) <= s.line) j++
    const next = sections[j]
    const end = next !== undefined ? next.line - 1 : totalLines
    s.endLine = end < s.line ? s.line : end
  }
}

/** Propagate computed `endLine` from sections back onto symbols. Matches by (name, lineStart). */
export function propagateEndLinesToSymbols(
  symbols: SymbolEntry[],
  sections: MiniSection[],
): SymbolEntry[] {
  // MiniSection carries no `kind`, so two DIFFERENT-kind symbols sharing a name and start line (e.g. a same-line `CREATE TABLE foo (...); CREATE FUNCTION foo() ...`, legal in sql_idx, graphql_idx, proto_idx, and makefile_idx, all of which funnel through makeSymbolEmitter) cannot be told apart by `${heading}\0${line}` alone. A plain Map keyed on that pair let the second kind's section silently overwrite the first's, so both symbols were handed the same (and for one of them, wrong) endLine. Queuing endLines per key instead of overwriting fixes this without needing a `kind` field on MiniSection: makeSymbolEmitter always pushes one symbol and one section per emit() call in lockstep, so for any group of entries sharing a key, the Nth section pushed for that key always corresponds to the Nth symbol pushed for it - callers may stable-sort `sections` and/or `symbols` by line afterward (sql_idx sorts both, proto_idx/graphql_idx/makefile_idx sort only sections), but a stable sort never reorders entries that share the same key, so consuming each key's queue in encounter order still pairs the right symbol with the right section even after sorting.
  const sectionMap = new Map<string, number[]>()
  for (const sec of sections) {
    const key = `${sec.heading}\0${sec.line}`
    const queue = sectionMap.get(key)
    if (queue !== undefined) queue.push(sec.endLine)
    else sectionMap.set(key, [sec.endLine])
  }
  return symbols.map((sym) => {
    const key = `${sym.name}\0${sym.lineStart}`
    const endLine = sectionMap.get(key)?.shift()
    if (endLine !== undefined && endLine !== sym.lineEnd) {
      return { ...sym, lineEnd: endLine }
    }
    return sym
  })
}

/** The last line of `rawLines` that has content: the end line for a block that runs to the end of the file. */
export function lastContentLine(rawLines: readonly string[]): number {
  let n = rawLines.length
  while (n > 0 && rawLines[n - 1]!.trim() === '') n--
  return Math.max(1, n)
}

/** Source text of a generic/type-parameter clause (`<...>`), nesting-aware and NOT wrapped in a `?` -- callers decide whether the clause is optional. A flat `<[^>]*>` closes at the first `>` it meets, so the moment a type parameter carries a generic bound (`<T extends Comparable<T>>`, `<T : Comparable<T>>`, `<C: Collection<Int>>`) the group ends at the inner `>` and whatever anchor follows -- `=`, `(`, `on` -- no longer lines up. The declaration then matches nothing and is dropped from the index outright, or worse, falls through to a looser matcher. A regex cannot balance brackets to arbitrary depth, so this is a ceiling rather than a parser, and the honest questions are where to put it and what a miss costs. `<T extends Comparable<Map<String, List<int>>>>` is four levels and reachable Dart; the previous three-level form dropped it, taking a Kotlin `typealias`, a Swift `func` and a Dart `extension` with it and fabricating a phantom `Function` symbol out of a Dart `typedef`. Five levels is past anything observed in real declarations, and a miss beyond it now costs the one declaration rather than the rest of the file (see dart.ts's brace-less class guard). Generated by a loop rather than written out, so the depth is one number to change instead of a hand-balanced bracket nest. Backtracking cost was measured, not assumed: against both a run of balanced `a<b>` groups and an unterminated clause, this form and the hand-written one it replaced both stay flat to 1600 repetitions, on a probe calibrated against `/^(a+)+$/`, which blows up to 4s at 30 characters. The alternatives here are disjoint on their first character, so there is no ambiguity for a backtracker to explore and depth costs pattern length rather than time. */
function nestedAngleClause(depth: number): string {
  let inner = '[^<>]*'
  for (let i = 0; i < depth; i++) inner = '[^<>]*(?:<' + inner + '>[^<>]*)*'
  return '<' + inner + '>'
}

/** Source text of an annotation's argument list, `(...)`, nesting-aware and NOT wrapped in a `?`: a double-quoted or triple-quoted string is one unit, so a parenthesis inside it opens and closes nothing, and three levels of parentheses beneath the annotation's own are read. Generated by a loop like nestedAngleClause. An unclosed argument list is timed in tests/guards/generic_clause_stays_linear.test.ts. */
function nestedAnnotationArgs(depth: number): string {
  const str = String.raw`"""(?:[^"]|"(?!""))*"""|""(?!")|"(?:[^"\\\n]|\\.)+"`
  // A character literal holding a quote, a parenthesis or an escaped quote is one unit; a lone apostrophe stays ordinary text.
  const chr = String.raw`'(?:["()]|\\")'`
  const ord = String.raw`[^()"']|'(?!(?:["()]|\\")')`
  let inner = String.raw`(?:${chr}|${str}|${ord})*`
  for (let i = 0; i < depth; i++) inner = String.raw`(?:${chr}|${str}|${ord}|\(${inner}\))*`
  return String.raw`\(${inner}\)`
}

/** The annotation argument list shared by the Scala, Kotlin and Swift adapters, wrapped so a caller can put `?` after it. */
export const ANNOTATION_ARGS = String.raw`(?:${nestedAnnotationArgs(3)})`
export const GENERIC_CLAUSE = nestedAngleClause(4)

const OPEN_END_RE = /(?:=>|&&|\|\||\?\?|[=,(?:.+\-*/%&|^<])$/
const BARE_LABEL_RE = /^(?:default|[A-Za-z_]\w*)\s*:$/
const CASE_LABEL_RE = /^case\b/
const TYPE_HEADER_WORD_RE = /\b(?:class|struct|interface|record|enum)\b/

/** Whether the previous code line (comments and blank lines already skipped, whitespace trimmed) leaves its expression or parameter list open, so the line after it is a wrapped part of the same statement and not a new member. True only when it ends in an arrow, an equals sign, an opening parenthesis, a comma, a question mark, a colon, a dot or a binary operator; an attribute or annotation line, a closing brace, a semicolon, a `++` or `--` and a label or type header ending in a colon (`default:`, `class A :`) do not continue, so the member after them is kept. Linear in the line length: one anchored suffix test. */
export function previousLineContinues(prev: string | undefined): boolean {
  if (prev === undefined || prev === '') return false
  if (prev.endsWith('++') || prev.endsWith('--')) return false
  if (!OPEN_END_RE.test(prev)) return false
  if (prev.endsWith(':')) {
    if (BARE_LABEL_RE.test(prev) || (CASE_LABEL_RE.test(prev) && !prev.includes('?')) || TYPE_HEADER_WORD_RE.test(prev)) return false
  }
  return true
}

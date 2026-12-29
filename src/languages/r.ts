/** R symbol extractor — regex-based (no tree-sitter grammar needed). Extracts: function definitions assigned to variables (`foo <- function(...)`, `bar = function(...)`, `qux <<- function(...)`, and R 4.1's `baz <- \(...)` lambda shorthand), S4 and Reference classes via `setClass`/`setRefClass`, R6 classes bound by assignment, and S4 generics and methods via `setGeneric`/`setMethod`. R's symbol surface is thin compared to other languages — most "definitions" are just variable assignments, so we focus on the most salient patterns: function assignments and S4 classes. */

import { MAX_SYMBOLS_PER_FILE } from '../constants.js'
import type { SymbolEntry } from '../parser_types.js'
import {
  buildLineIndex,
  matchRRawOpener,
  offsetToLine,
  stripLineComment,
  stripMultilineStringSpan,
  type AdapterImport,
  type MultilineStringState,
  makeSpanSymbol,
} from './common.js'
import { findMatchingBraceEndLine } from './brace_spans.js'
import { countContentLines } from '../util.js'

// `foo <- function(...)`, `bar = function(...)` (R uses both <- and = for assignment), and R 4.1's (2021) native backslash-lambda shorthand `baz <- \(...)`. The `\` form is now idiomatic; requiring the literal `function` keyword dropped every named lambda defined with it. A bare `\` is only ever the lambda shorthand in R, so `<name> <- \(` is unambiguous. Captures the variable name before the assignment operator, in either of R's two spellings. A backtick-quoted name is how R defines an infix operator (`` `%+%` <- function(a, b) ``, the form magrittr's `%>%` itself uses) and every S3 method on an operator or extractor generic (`` `[.myclass` <- ``, `` `+.difftime` <- ``, `` `myattr<-` <- ``); a plain-name-only pattern dropped all of them from the index. A leading dot is likewise a legal R name start, and it is what every package's own load hooks are called (`.onLoad`, `.onAttach`, `.onUnload`), so those went unindexed too. `<<-` is the third leftward spelling (R Language Definition, "Assignment": `<-`, `=` and the superassignment `<<-`), used at top level to define into the global environment; it was not accepted, so such a definition was absent from the index.
const FUNC_ASSIGN_RE = /^(?:`([^`]+)`|([A-Za-z._][A-Za-z0-9_.]*))\s*(?:<<?-|=)\s*(?:function|\\)\s*\(/

// `Account <- R6Class(...)` / `Account <- R6::R6Class("Account", ...)` (R6 package docs, R6Class): the class is the object bound by the assignment, since R6Class's own `classname` argument is optional and code calls `Account$new()`, so the bound name is the one indexed.
const R6CLASS_RE = /^(?:`([^`]+)`|([A-Za-z._][A-Za-z0-9_.]*))\s*(?:<<?-|=)\s*(?:R6::)?R6Class\s*\(/

// A definition is the whole statement, so both patterns are anchored to the start of the line, optionally through an assignment (`Point <- setClass("Point", ...)` is idiomatic). Unanchored, any line that merely mentioned the call inside a string -- `msg <- 'see setClass("Bogus")'` -- produced a symbol for a class that does not exist.

// `setClass("MyClass", ...)` — S4 class definition (first arg is the class name as a string) `setRefClass("Name", ...)` (methods package, ReferenceClasses) takes the class name in the same first-argument slot and is matched by the same pattern.
const SETCLASS_RE = /^(?:[A-Za-z_][A-Za-z0-9_.]*\s*(?:<-|=)\s*)?set(?:Ref)?Class\s*\(\s*["']([A-Za-z_][A-Za-z0-9_.]*)/

// `setMethod("methodName", ...)` — S4 method definition; `setGeneric("name", ...)` (methods package, setGeneric) declares the generic those methods attach to, and had no pattern, so a file defining only generics indexed nothing.
const SETMETHOD_RE = /^(?:[A-Za-z_][A-Za-z0-9_.]*\s*(?:<-|=)\s*)?set(?:Method|Generic)\s*\(\s*["']([A-Za-z_][A-Za-z0-9_.]*|\[\[?)/

// R reads `%any%` as one operator token, where `any` is every character but `%` and a newline, so a quote inside one opens no string. The walk tracks strings, comments and backtick names the way parenMatches does, and blanks only an operator's interior (same length, same line breaks, so offsets and line numbers hold).
function maskRPercentOperators(source: string): string {
  if (!source.includes('%')) return source
  const out = source.split('')
  let quote: string | null = null
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]
    if (quote !== null) {
      if (ch === '\\') { i++; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '#') {
      while (i < source.length && source[i] !== '\n') i++
      continue
    }
    const rOpen = matchRRawOpener(source, i)
    if (rOpen !== null) {
      const end = source.indexOf(rOpen.closer, rOpen.openerEnd)
      if (end === -1) break
      i = end + rOpen.closer.length - 1
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue }
    if (ch === '%') {
      let j = i + 1
      while (j < source.length && source[j] !== '%' && source[j] !== '\n') j++
      if (j < source.length && source[j] === '%') {
        for (let k = i + 1; k < j; k++) out[k] = '_'
        i = j
      }
    }
  }
  return out.join('')
}

// Offset of the `)` closing each `(` reached in code state from `from`; null when it never closes. Quote-aware like findMatchingBraceEndLine: a bracket inside a string (`sep = ")"`) desyncs the walk. One pass answers every opener, so an unclosed signature no longer walks to end of file once per call.
function parenMatches(content: string, from: number): Map<number, number | null> {
  const matches = new Map<number, number | null>()
  const open: number[] = []
  const openSquare: number[] = []
  const openCurly: number[] = []
  let quote: string | null = null
  for (let i = from; i < content.length; i++) {
    const ch = content[i]
    if (quote !== null) {
      if (ch === '\\') { i++; continue }
      if (ch === quote) quote = null
      continue
    }
    // R comments run to end of line, and a `)` inside one is not a delimiter. Backticks quote a name rather than a value in R, but they hide a `)` from the walk just as quotes do.
    if (ch === '#') {
      while (i < content.length && content[i] !== '\n') i++
      continue
    }
    // A raw character constant takes no escapes and may hold an unpaired quote, so it is skipped whole by the shared rule rather than read as an ordinary string: `f <- function(x = r"(a"b)")` re-pairs into code otherwise, and the `)` of the constant's own closer then reads as the end of the parameter list.
    const rOpen = matchRRawOpener(content, i)
    if (rOpen !== null) {
      const end = content.indexOf(rOpen.closer, rOpen.openerEnd)
      if (end === -1) break
      i = end + rOpen.closer.length - 1
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue }
    if (ch === '(') {
      matches.set(i, null)
      open.push(i)
    } else if (ch === ')') {
      const opener = open.pop()
      if (opener !== undefined) matches.set(opener, i)
    } else if (ch === '[' || ch === '{') {
      // Square and curly openers get their own stacks, so an unbalanced one never steals a parenthesis' partner; only an unbraced body walk reads them.
      matches.set(i, null)
      const stack = ch === '[' ? openSquare : openCurly
      stack.push(i)
    } else if (ch === ']' || ch === '}') {
      const opener = (ch === ']' ? openSquare : openCurly).pop()
      if (opener !== undefined) matches.set(opener, i)
    }
  }
  return matches
}

// Looks an opener up in the one-pass table. An opener the pass never reached in code state (inside a string per the pass) is walked alone, which is the old answer.
function matchingParenIndex(content: string, openIndex: number, parens: ReadonlyMap<number, number | null>): number | null {
  const known = parens.get(openIndex)
  if (known !== undefined) return known
  return parenMatches(content, openIndex).get(openIndex) ?? null
}

// An unindented line that starts an assignment: a body walk stops before it, so a definition never swallows the next one however its own last line ends.
const NEXT_ASSIGNMENT_RE = /(?:`[^`]+`|[A-Za-z._][A-Za-z0-9_.]*)[ \t]*(?:<<?-|=(?!=))/y
// A last character after which R reads the expression on the next line: a binary operator, a comma, or the closing `%` of `%op%`.
const CONTINUES_RE = /[-+*/^,|&=<>~!?:%]/

/** End line of a body that has no braces, starting at `start`: the line its expression ends on. The expression goes on across a line end after a binary operator and inside an open bracket (jumped in one step through the `parens` table). `fallback` when a bracket never closes or the body is the start of the next assignment. */
function unbracedBodyEndLine(content: string, lineIndex: readonly number[], start: number, fallback: number, parens: ReadonlyMap<number, number | null>): number {
  const startsAssignment = (at: number): boolean => {
    NEXT_ASSIGNMENT_RE.lastIndex = at
    return NEXT_ASSIGNMENT_RE.test(content)
  }
  if ((start === 0 || content[start - 1] === '\n') && startsAssignment(start)) return fallback
  let last = start
  let k = start
  while (k < content.length) {
    const ch = content[k]!
    if (ch === '\n') {
      if (!CONTINUES_RE.test(content[last]!) || startsAssignment(k + 1)) break
      k++
      continue
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      k++
      continue
    }
    if (ch === '#') {
      while (k < content.length && content[k] !== '\n') k++
      continue
    }
    const raw = matchRRawOpener(content, k)
    if (raw !== null) {
      const end = content.indexOf(raw.closer, raw.openerEnd)
      if (end === -1) return fallback
      last = end + raw.closer.length - 1
      k = last + 1
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      let e = k + 1
      while (e < content.length && content[e] !== ch) e += content[e] === '\\' ? 2 : 1
      if (e >= content.length) return fallback
      last = e
      k = e + 1
      continue
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      const close = parens.get(k)
      if (close === undefined || close === null) return fallback
      last = close
      k = close + 1
      continue
    }
    last = k
    k++
  }
  return offsetToLine(lineIndex, last)
}

/** Last line of a definition whose parameter list opens at `parenIndex`, or `fallback` when there is no braced body to span. R does not require braces: `square <- function(x) x * x` is a complete definition and genuinely one line. That is why the step from the closing parenthesis to the body crosses whitespace only. Anything else there means this function has no block, and a scan that kept looking for a `{` would hand it the next unrelated block in the file and swallow everything in between. */
function bracedBodyEndLine(
  content: string,
  lineIndex: readonly number[],
  parenIndex: number,
  totalLines: number,
  fallback: number,
  parens: ReadonlyMap<number, number | null>,
): number {
  const close = matchingParenIndex(content, parenIndex, parens)
  if (close === null) return fallback
  let j = close + 1
  while (j < content.length) {
    const ch = content[j]
    if (ch === '#') {
      // R treats a comment as whitespace, so one sitting between the signature and the body must not decide that this function has no body at all.
      while (j < content.length && content[j] !== '\n') j++
      continue
    }
    if (ch !== ' ' && ch !== '\t' && ch !== '\r' && ch !== '\n') break
    j++
  }
  if (content[j] !== '{') return j < content.length ? unbracedBodyEndLine(content, lineIndex, j, fallback, parens) : fallback
  // backtickQuote: R quotes identifiers with backticks and such a name may contain `{`, `}`, or `#` (e.g. `` `a}b` <- 1 `` in a body); without it the `}` ends the span early. matchingParenIndex already handles backticks in the signature for the same reason. rRawStrings: a `}` or a stray `"` inside an `r"(...)"` constant in the body is text, not code, and the shared scan needs the same rule the parameter-list walk above uses.
  return findMatchingBraceEndLine(content, j, totalLines, lineIndex, '#', { backtickQuote: true, rRawStrings: true })
}

/** Last line of an S4 `setClass`/`setMethod` call: the line its own argument list closes on. The body of an S4 method is an argument of the call, so the call's closing parenthesis is the end of the definition -- there is no separate block to find. */
function callEndLine(
  content: string,
  lineIndex: readonly number[],
  parenIndex: number,
  fallback: number,
  parens: ReadonlyMap<number, number | null>,
): number {
  const close = matchingParenIndex(content, parenIndex, parens)
  return close === null ? fallback : offsetToLine(lineIndex, close)
}

export function extractR(
  source: string,
  filePath: string,
): { symbols: SymbolEntry[]; imports: AdapterImport[] } {
  const symbols: SymbolEntry[] = []
  const imports: AdapterImport[] = []
  // The scans read `content`, with each custom operator's interior blanked; the stored body is cut from `sourceLines`, the text as written.
  const content = maskRPercentOperators(source)
  const sourceLines = source.split(/\r?\n/)
  const lines = content.split(/\r?\n/)
  // Offsets into the raw `content`, not into any per-line copy: a body span is the one thing here that cannot be decided from a single line.
  const lineIndex = buildLineIndex(content)
  // One table for the whole file: each signature's walk to its closing paren is then not repeated per definition.
  const parens = parenMatches(content, 0)
  const totalLines = countContentLines(content)
  // The stored body is what `read` prints, so it has to be the whole span rather than the signature line: a span that says four lines and a body that holds one is worse than either.
  const spanBody = (startLine: number, endLine: number): string =>
    sourceLines.slice(startLine - 1, endLine).join('\n')

  // R character constants span lines, both the ordinary `"..."`/`'...'` form and the raw `r"(...)"` form, so a line inside one is string content and not code. Without this state a declaration-shaped line in a string body became a symbol for a function that does not exist.
  let stringState: MultilineStringState | null = null

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i] ?? ''
    const lineNum = i + 1

    const masked = stripMultilineStringSpan(rawLine, stringState, 'r')
    stringState = masked.state

    // Strip a trailing `#` line comment (R uses `#` for line comments; R has no block comment).
    const line = stripLineComment(masked.code, ['#']).trimEnd()
    const stripped = line.trim()

    if (!stripped) {
      continue
    }

    const isIndented = line[0] === ' ' || line[0] === '\t'

    // Function assignment — top-level only
    if (!isIndented) {
      let fm = FUNC_ASSIGN_RE.exec(stripped)
      let parenLineIndex = lineIndex[i] ?? 0
      if (!fm) {
        // `name <-` ending its line with `function(` opening the next one is the same definition; the next line is the only one looked at.
        const dangling = /^(?:`[^`]+`|[A-Za-z._][A-Za-z0-9_.]*)\s*(?:<<?-|=)$/.exec(stripped)
        const nextLine = (lines[i + 1] ?? '').trim()
        if (dangling !== null && /^(?:function|\\)\s*\(/.test(nextLine)) {
          fm = FUNC_ASSIGN_RE.exec(`${stripped} ${nextLine}`)
          parenLineIndex = (lineIndex[i + 1] ?? 0) - (stripped.length + 1) + ((lines[i + 1] ?? '').length - (lines[i + 1] ?? '').trimStart().length)
        }
      }
      if (fm) {
        // The line is unindented, so `stripped` starts where the raw line does and the match's own offsets carry straight over to `content`. The match ends on the `(` of the parameter list.
        const parenIndex = parenLineIndex + fm[0].length - 1
        const endLine = bracedBodyEndLine(content, lineIndex, parenIndex, totalLines, lineNum, parens)
        // Group 1 is the backtick-quoted spelling, group 2 the plain one; only one ever matches. The stored name drops the backticks so `token-goat symbol '%+%'` resolves it by the name R code actually calls it by.
        symbols.push(makeSpanSymbol(filePath, fm[1] ?? fm[2] ?? '', 'function', { startLine: lineNum, endLine, body: spanBody(lineNum, endLine) }, undefined, lines, 'hash'))
        continue
      }

      // R6 class bound to a name
      const r6 = R6CLASS_RE.exec(stripped)
      if (r6) {
        const endLine = callEndLine(content, lineIndex, (lineIndex[i] ?? 0) + r6[0].length - 1, lineNum, parens)
        symbols.push(makeSpanSymbol(filePath, r6[1] ?? r6[2] ?? '', 'class', { startLine: lineNum, endLine, body: spanBody(lineNum, endLine) }, undefined, lines, 'hash'))
        continue
      }

      // S4 class definition
      const cm = SETCLASS_RE.exec(stripped)
      if (cm) {
        const endLine = callEndLine(content, lineIndex, (lineIndex[i] ?? 0) + (cm.index + cm[0].indexOf('(')), lineNum, parens)
        symbols.push(makeSpanSymbol(filePath, cm[1] ?? '', 'class', { startLine: lineNum, endLine, body: spanBody(lineNum, endLine) }, undefined, lines, 'hash'))
        continue
      }

      // S4 method definition (less common, but worth capturing)
      const mm = SETMETHOD_RE.exec(stripped)
      if (mm) {
        const endLine = callEndLine(content, lineIndex, (lineIndex[i] ?? 0) + (mm.index + mm[0].indexOf('(')), lineNum, parens)
        symbols.push(makeSpanSymbol(filePath, mm[1] ?? '', 'function', { startLine: lineNum, endLine, body: spanBody(lineNum, endLine) }, undefined, lines, 'hash'))
      }
    }
  }

  return { symbols: symbols.slice(0, MAX_SYMBOLS_PER_FILE), imports }
}

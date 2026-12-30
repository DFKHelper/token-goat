/** PHP symbol extractor — regex-based (no tree-sitter grammar needed). Extracts: namespaces, classes, interfaces, traits, enums, functions, methods, properties, constants, and use/require import directives. */

import type { SymbolEntry } from '../parser_types.js'
import { MAX_SYMBOLS_PER_FILE } from '../constants.js'
import {
  stripBlockCommentSpan,
  stripLineComment,
  stripMultilineStringSpan,
  stripStringLiterals,
  type MultilineStringState,
  type AdapterImport,
  type StripStringOpts,
  makeLineSymbol,
} from './common.js'
import { bodyResumeAt, bodySegments, endOpenMember, type BodySegment, type OpenMember } from './body_segments.js'
import { pushAll } from '../util.js'

// PHP double-quoted strings hold both `{$expr}` and `${expr}` holes (php.net/manual/en/language.types.string.php, "Complex (curly) syntax" and "Simple syntax").
const PHP_STRIP: StripStringOpts = { dollarBraceHoles: true, braceDollarHoles: true }

// PHP keywords are case-insensitive (PHP Manual, "Language Reference" > "Classes and Objects" > "The Basics", and "Functions" > "User-defined functions"), so `Class Repo`, `Public Function run()` and `Var $x` are legal and still turn up in older code. Matching them case-sensitively dropped the entire declaration, and with it every member the class context would have scoped. Each matcher below therefore carries `i`, which changes only the literal keywords: every capture here is `[A-Za-z_]`/`[\w\\]`/`[^'"]`, already case-agnostic, so a name is still indexed with the exact case the source wrote it in.
const NAMESPACE_RE = /^namespace\s+([\w\\]+)\s*;/i
const CLASS_RE = /^(?:(?:abstract|final|readonly)\s+)*(class|interface|trait|enum)\s+([A-Za-z_][A-Za-z0-9_]*)/i
const METHOD_RE = new RegExp(
  '^(?:(?:public|protected|private|static|abstract|final)\\s+)*' +
  // The `&` branch is PHP's return-by-reference declarator (`function &alpha()`), which sits between the `function` keyword and the name; the two branches are disjoint because only the first accepts a `&`.
  'function(?:\\s*&\\s*|\\s+)([A-Za-z_][A-Za-z0-9_]*)\\s*\\(',
  'i',
)
const ANON_FN_RE = /^\s*function\s*\(/i
// One PHP type expression, shared by the typed-constant and typed-property matchers: an optionally nullable, optionally namespaced name, or a union/intersection of those, with the DNF parentheses PHP 8.3 allows around an intersection term. Every repetition past the first needs a literal `|` or `&` separator, so the pattern stays unambiguous and linear.
const TYPE_ATOM = '\\??[A-Za-z_\\\\][A-Za-z0-9_\\\\]*'
const TYPE_TERM = `(?:\\(\\s*${TYPE_ATOM}(?:\\s*[|&]\\s*${TYPE_ATOM})*\\s*\\)|${TYPE_ATOM})`
const TYPE_SLOT = `${TYPE_TERM}(?:\\s*[|&]\\s*${TYPE_TERM})*`

// The type slot is optional and sits between `const` and the name: PHP 8.3 allows a typed class constant (`const int LIMIT = 5;`). Without the slot the matcher captured the type as the constant's name, so `LIMIT` was lost and a constant named `int` was invented in its place.
const CONST_RE = new RegExp(
  '^(?:(?:public|protected|private|static|final)\\s+)*' +
  `const\\s+(?:${TYPE_SLOT}\\s+)?` +
  '([A-Za-z_][A-Za-z0-9_]*)',
  'i',
)
const DEFINE_RE = /^define\s*\(\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]/i
const GLOBAL_ARRAY_RE = /^\$([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:array\s*\(|\[)/i
const CREATE_FUNCTION_ASSIGN_RE = /^\$([A-Za-z_][A-Za-z0-9_]*)\s*=\s*create_function\s*\(/i
// `var` is PHP's legacy property-visibility declarator (a full synonym for `public`), still valid syntax in every current PHP version - without it in the alternation, a `var $foo;` property is silently dropped from the index entirely, unlike every other property-declaration style. `public(set)` / `protected(set)` / `private(set)` are PHP 8.4's asymmetric-visibility set-scope declarators, and `abstract` / `final` are the property modifiers the same version's property hooks admit; each alternative still has to be followed by a `$name`, so none of them can match a line that is not a property declaration.
const PROP_RE = new RegExp(
  '^(?:(?:(?:public|protected|private)\\(set\\)|public|protected|private|static|readonly|abstract|final|var)\\s+)+' +
  `(?:${TYPE_SLOT}\\s+)?` +
  '\\$([A-Za-z_][A-Za-z0-9_]*)',
  'i',
)
// `use function Foo\bar;` / `use const Foo\BAR;` -- PHP 7's single-symbol imports for a namespaced function or constant, distinct from the class-import form GROUP_USE_RE's own `function\s+|const\s+` prefix already handles for the brace-group case. Without the same optional prefix here, USE_RE's `([\w\\]+)` captured "function"/"const" as if it were the imported name itself, then failed to match the trailing `;` (real target text follows), so these single-symbol forms were silently dropped entirely rather than merely mis-captured.
const USE_RE = /^use\s+(?:function\s+|const\s+)?([\w\\]+)(?:\s+as\s+\w+)?\s*;/i
// `use App\{Foo, Bar};` -- PHP 7's group-use declaration, idiomatic when importing several classes from one namespace -- never matched USE_RE at all: the char class `[\w\\]+` stops at `{`, leaving `{Foo, Bar}` where USE_RE's `(?:\s+as\s+\w+)?\s*;` alternative is anchored, so the whole regex failed to match and the entire line was silently dropped (not merely truncated).
const GROUP_USE_RE = /^use\s+(?:function\s+|const\s+)?([\w\\]+)\\\{([^}]*)\}/i
const REQUIRE_RE = /^(?:require|include)(?:_once)?\s+['"]([^'"]+)['"]/i

// An enum case declaration (PHP Manual, "Language Reference" > "Enumerations" > "Basics" and "Backed Enumerations"): `case Hearts;` in a pure enum, `case Hearts = 'H';` in a backed one. Requiring `=` or `;` immediately after the name is what separates this from a `switch` arm, which is `case <expr>:` and so never reaches the terminator this pattern demands; the enum-kind and body-depth gates at the call site cover the `case <expr>;` spelling a switch also accepts.
const ENUM_CASE_RE = /^case\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:=|;)/i

/** The names after the first in a property list, `public $id, $total = 0;`: each `$name` that starts after a comma outside any bracket or string. One linear scan. */
function extraPropertyNames(text: string, from: number): string[] {
  const names: string[] = []
  let depth = 0
  let quote = ''
  for (let i = from; i < text.length; i++) {
    const ch = text[i] ?? ''
    if (quote !== '') {
      if (ch === '\\') i++
      else if (ch === quote) quote = ''
    } else if (ch === '"' || ch === "'") quote = ch
    else if (ch === '(' || ch === '[' || ch === '{') depth++
    else if (ch === ')' || ch === ']' || ch === '}') depth--
    else if (ch === ',' && depth === 0) {
      const next = /^\s*\$([A-Za-z_][A-Za-z0-9_]*)/.exec(text.slice(i + 1, i + 130))
      if (next) names.push(next[1] ?? '')
    }
  }
  return names
}

/** The member one {@link bodySegments} slice declares directly in the body of the `kind` named `parent`, or null. Runs the matchers of extractPhp's line branches, which only ever see the first declaration on a line, so a member written after a class header's `{` or after another member on the same line was dropped. The body is the slice itself, which is the whole member when it closes on this line. */
function inlinePhpMember(text: string, kind: string, parent: string | undefined, filePath: string, lineNum: number): SymbolEntry | null {
  const enumCaseM = kind === 'enum' && parent !== undefined ? ENUM_CASE_RE.exec(text) : null
  if (enumCaseM) return makeLineSymbol(filePath, enumCaseM[1] ?? '', 'const', lineNum, text, parent)
  if (ANON_FN_RE.test(text)) return null
  const methM = METHOD_RE.exec(text)
  if (methM) return makeLineSymbol(filePath, methM[1] ?? '', parent === undefined ? 'function' : 'method', lineNum, text, parent)
  const propM = parent === undefined ? null : PROP_RE.exec(text)
  if (propM) return makeLineSymbol(filePath, propM[1] ?? '', 'var', lineNum, text, parent)
  const constM = CONST_RE.exec(text)
  if (constM) return makeLineSymbol(filePath, constM[1] ?? '', 'const', lineNum, text, parent)
  return null
}

function phpArrayInitializerOpen(line: string, symbol: SymbolEntry): { column: number; open: '(' | '['; close: ')' | ']' } | null {
  let valueStart = -1
  if (symbol.kind === 'var' || symbol.kind === 'function') {
    const variableStart = line.indexOf(`$${symbol.name}`)
    if (variableStart < 0) return null
    const equals = line.indexOf('=', variableStart + symbol.name.length + 1)
    if (equals < 0) return null
    valueStart = equals + 1
  } else if (symbol.kind === 'const') {
    const define = /^\s*define\s*\(/i.exec(line)
    if (define !== null) {
      const comma = line.indexOf(',', define[0].length - 1)
      if (comma < 0) return null
      valueStart = comma + 1
    } else {
      const declaration = /\bconst\s+[A-Za-z_][A-Za-z0-9_]*/i.exec(line)
      if (declaration === null) return null
      const equals = line.indexOf('=', declaration.index + declaration[0].length)
      if (equals < 0) return null
      valueStart = equals + 1
    }
  }
  if (valueStart < 0) return null

  const value = line.slice(valueStart)
  if (symbol.kind === 'function') {
    const dynamicFunction = /^\s*create_function\s*\(/i.exec(value)
    if (dynamicFunction !== null) return { column: valueStart + dynamicFunction[0].lastIndexOf('('), open: '(', close: ')' }
  }
  const longArray = /^\s*array\s*\(/i.exec(value)
  if (longArray !== null) return { column: valueStart + longArray[0].lastIndexOf('('), open: '(', close: ')' }
  if (/^\s*\[/.test(value)) return { column: valueStart + value.indexOf('['), open: '[', close: ']' }
  return null
}

function spanPhpArrayInitializers(symbols: readonly SymbolEntry[], codeLines: readonly string[], sourceLines: readonly string[]): SymbolEntry[] {
  const result = [...symbols]
  const candidatesByLine = new Map<number, Array<{ symbolIndex: number; column: number; open: '(' | '['; close: ')' | ']' }>>()
  for (let symbolIndex = 0; symbolIndex < symbols.length; symbolIndex++) {
    const symbol = symbols[symbolIndex]
    if (symbol === undefined || symbol.lineEnd !== symbol.lineStart || (symbol.kind !== 'var' && symbol.kind !== 'const' && symbol.kind !== 'function')) continue
    const lineIndex = symbol.lineStart - 1
    const start = phpArrayInitializerOpen(codeLines[lineIndex] ?? '', symbol)
    if (start === null) continue
    const candidates = candidatesByLine.get(lineIndex) ?? []
    candidates.push({ symbolIndex, ...start })
    candidatesByLine.set(lineIndex, candidates)
  }

  const active: Array<{ symbolIndex: number; startLine: number; column: number; open: '(' | '['; close: ')' | ']'; depth: number }> = []
  for (let lineIndex = 0; lineIndex < codeLines.length; lineIndex++) {
    for (const candidate of candidatesByLine.get(lineIndex) ?? []) active.push({ ...candidate, startLine: lineIndex, depth: 0 })
    const codeLine = codeLines[lineIndex] ?? ''
    for (let activeIndex = active.length - 1; activeIndex >= 0; activeIndex--) {
      const span = active[activeIndex]
      if (span === undefined) continue
      let endLine = 0
      const startColumn = span.startLine === lineIndex ? span.column : 0
      for (let column = startColumn; column < codeLine.length; column++) {
        const char = codeLine[column]
        if (char === span.open) span.depth++
        if (char === span.close) {
          span.depth--
          if (span.depth === 0) {
            endLine = lineIndex + 1
            break
          }
        }
      }
      if (endLine > span.startLine + 1) {
        const symbol = result[span.symbolIndex]
        if (symbol !== undefined) {
          result[span.symbolIndex] = {
            ...symbol,
            lineEnd: endLine,
            body: sourceLines.slice(symbol.lineStart - 1, endLine).join('\n'),
          }
        }
      }
      if (endLine > 0) active.splice(activeIndex, 1)
    }
  }
  return result
}

function phpSingleQuotedEvalSource(line: string, evalIndex: number): string | null {
  let index = line.indexOf('(', evalIndex) + 1
  while (/\s/.test(line[index] ?? '')) index++
  if (line[index] !== "'") return null
  index++
  let source = ''
  while (index < line.length) {
    const char = line[index]
    if (char === '\\') {
      const next = line[index + 1]
      if (next === undefined) return null
      source += next === '\\' || next === "'" ? next : `\\${next}`
      index += 2
      continue
    }
    if (char === "'") {
      index++
      while (/\s/.test(line[index] ?? '')) index++
      return line[index] === ')' ? source : null
    }
    source += char
    index++
  }
  return null
}

function extractPhpEvalSymbols(codeLines: readonly string[], sourceLines: readonly string[], filePath: string): SymbolEntry[] {
  const symbols: SymbolEntry[] = []
  for (let lineIndex = 0; lineIndex < codeLines.length; lineIndex++) {
    const evalCalls = codeLines[lineIndex]?.matchAll(/\beval\s*\(/ig)
    if (evalCalls === undefined) continue
    for (const call of evalCalls) {
      const evalSource = phpSingleQuotedEvalSource(sourceLines[lineIndex] ?? '', call.index)
      if (evalSource === null) continue
      const parsed = extractPhpInternal(evalSource, filePath, 1)
      for (const symbol of parsed.symbols) {
        if (!['class', 'interface', 'trait', 'enum', 'method', 'function'].includes(symbol.kind)) continue
        if (symbol.kind === 'function' && !/^\s*function\b/i.test(symbol.body)) continue
        symbols.push({
          ...symbol,
          lineStart: lineIndex + 1,
          lineEnd: lineIndex + 1,
          body: sourceLines[lineIndex] ?? '',
        })
      }
    }
  }
  return symbols
}

/** Blanks everything outside `<?php ... ?>`, keeping length and line breaks so every line number still lines up. A `.php` file is an HTML template until an opening tag says otherwise, and this adapter used to read the whole file as PHP. A `<script>function init() {` line in the markup matched the method pattern and was indexed as a PHP function: a fabricated symbol, which this repo treats as worse than a missing one. The brace-span layer walked the same markup and mis-nested on its braces. Exported because {@link extractPhp} and the brace-span pass in registry.ts must agree about where the PHP is; two copies of this rule could drift, which is the defect that produced the Groovy coupling. A file with no opening tag anywhere is returned unchanged: that is a fragment rather than a template, and blanking it would index nothing at all. */
export function maskPhpInlineHtml(content: string): string {
  const opener = /<\?(?:php\b|=)/i
  if (!opener.test(content)) return content
  let out = ''
  let i = 0
  let inPhp = false
  while (i < content.length) {
    if (inPhp) {
      // No closing tag is ordinary in modern PHP, so an unclosed region simply runs to EOF.
      const close = findPhpCloseTag(content, i)
      const end = close === -1 ? content.length : close + 2
      out += content.slice(i, end)
      i = end
      inPhp = false
      continue
    }
    const m = opener.exec(content.slice(i))
    const end = m === null ? content.length : i + m.index
    while (i < end) {
      out += content[i] === '\n' ? '\n' : ' '
      i++
    }
    if (m === null) break
    inPhp = true
  }
  return out
}

/** The index of the `?>` that really ends PHP mode at or after `from`, or -1. Quoted text, heredoc and nowdoc bodies and block comments hold no close tag; a `//` or `#` line comment does, because PHP's lexer ends the comment there. An unterminated string or comment falls back to the first raw `?>`, as before quoting was tracked. */
function findPhpCloseTag(content: string, from: number): number {
  const raw = content.indexOf('?>', from)
  let i = from
  while (i < content.length) {
    const ch = content[i] as string
    if (ch === '?' && content[i + 1] === '>') return i
    if (ch === '"' || ch === "'") {
      const end = skipPhpQuoted(content, i)
      if (end === -1) return raw
      i = end
      continue
    }
    if (ch === '/' && content[i + 1] === '*') {
      const end = content.indexOf('*/', i + 2)
      if (end === -1) return raw
      i = end + 2
      continue
    }
    if ((ch === '/' && content[i + 1] === '/') || (ch === '#' && content[i + 1] !== '[')) {
      const eol = content.indexOf('\n', i)
      const stop = eol === -1 ? content.length : eol
      const close = content.indexOf('?>', i)
      if (close !== -1 && close < stop) return close
      i = stop
      continue
    }
    if (ch === '<' && content.startsWith('<<<', i)) {
      const head = /<<<[ \t]*(['"]?)([A-Za-z_]\w*)\1[ \t]*\r?\n/y
      head.lastIndex = i
      const opened = head.exec(content)
      if (opened !== null) {
        const closer = new RegExp(`^[ \\t]*${opened[2]}(?!\\w)`, 'gm')
        closer.lastIndex = i + opened[0].length
        const found = closer.exec(content)
        if (found === null) return raw
        i = found.index + found[0].length
        continue
      }
    }
    i++
  }
  return -1
}

/** The index just past the quote that closes the string opening at `start`, or -1 when it never closes. A backslash escapes the next character. */
function skipPhpQuoted(content: string, start: number): number {
  const quote = content[start]
  for (let j = start + 1; j < content.length; j++) {
    const c = content[j]
    if (c === '\\') {
      j++
      continue
    }
    if (c === quote) return j + 1
  }
  return -1
}

/** Blanks the text of each `'` or `"` string on one line, keeping the quotes and the line's length, so a brace inside a string never counts toward brace depth. `carried` is the quote a previous line left open; the returned `open` is the quote this line leaves open, which carries on to the next line. A `//` or `#` comment outside a string ends the scan, so an apostrophe in a comment opens nothing. */
function stripPhpQuoteSpan(line: string, carried: '"' | "'" | null): { code: string; open: '"' | "'" | null } {
  let code = ''
  let open = carried
  let i = 0
  while (i < line.length) {
    const ch = line[i] as string
    if (open === null) {
      if ((ch === '/' && line[i + 1] === '/') || (ch === '#' && line[i + 1] !== '[')) return { code: code + line.slice(i), open: null }
      if (ch === '"' || ch === "'") open = ch
      code += ch
      i++
      continue
    }
    if (ch === '\\') {
      const width = Math.min(2, line.length - i)
      code += ' '.repeat(width)
      i += width
      continue
    }
    if (ch === open) {
      code += ch
      open = null
    } else {
      code += ' '
    }
    i++
  }
  return { code, open }
}

/** The text with every leading balanced `#[...]` attribute group removed; unchanged when a group is not closed on the line. */
function stripPhpLeadingAttributes(text: string): string {
  let rest = text
  while (rest.startsWith('#[')) {
    let depth = 0
    let quote = ''
    let end = -1
    for (let i = 1; i < rest.length && end < 0; i++) {
      const ch = rest[i]!
      if (quote !== '') {
        if (ch === '\\') i++
        else if (ch === quote) quote = ''
      } else if (ch === '"' || ch === "'") quote = ch
      else if (ch === '[') depth++
      else if (ch === ']' && --depth === 0) end = i
    }
    if (end < 0) return text
    rest = rest.slice(end + 1).trimStart()
  }
  return rest
}

export function extractPhp(
  content: string,
  filePath: string,
): { symbols: SymbolEntry[]; imports: AdapterImport[]; settled: ReadonlySet<SymbolEntry> } {
  return extractPhpInternal(content, filePath, 0)
}

function extractPhpInternal(
  content: string,
  filePath: string,
  evalDepth: number,
): { symbols: SymbolEntry[]; imports: AdapterImport[]; settled: ReadonlySet<SymbolEntry> } {
  const symbols: SymbolEntry[] = []
  const imports: AdapterImport[] = []
  const lines = maskPhpInlineHtml(content).split(/\r?\n/)
  const codeLines = new Array<string>(lines.length).fill('')
  // Members found on a line after its first declaration already carry their real span, so the brace-span pass must leave them alone: searching from the start of their line it would reach the class's `{` or an earlier member's, and stretch them over that block instead.
  const settled = new Set<SymbolEntry>()
  // Such members wait here for the end of their line, so they follow the line's first declaration in `symbols` the way they follow it in the source.
  let lineMembers: SymbolEntry[] = []
  // The last member on a line whose block was still open at the end of it.
  let openMember: OpenMember | null = null
  // The last member on a line whose signature ended it with no `{` yet (`public function m()`), and the brace depth inside its block: when the next line opens with `{` the member's block starts there.
  let pendingBrace: OpenMember | null = null
  // Returns the member left open at the end of the line, if any.
  const queueMembers = (segs: readonly BodySegment[], line: string, kind: string, parent: string | undefined, lineNum: number, bodyDepth: number): OpenMember | null => {
    let open: OpenMember | null = null
    for (const seg of segs) {
      const text = line.slice(seg.start, seg.end).trim()
      const sym = inlinePhpMember(text, kind, parent, filePath, lineNum)
      if (sym === null) continue
      lineMembers.push(sym)
      settled.add(sym)
      const propM = sym.kind === 'var' ? PROP_RE.exec(text) : null
      if (propM !== null) {
        for (const more of extraPropertyNames(text, propM[0].length)) {
          const extra = makeLineSymbol(filePath, more, 'var', lineNum, text, parent)
          lineMembers.push(extra)
          settled.add(extra)
        }
      }
      if (seg.open) open = { sym, depth: bodyDepth + 1 }
      else if (seg === segs[segs.length - 1] && sym.kind !== 'const' && sym.kind !== 'var' && !/[;}]$/.test(text) && stripStringLiterals(text, PHP_STRIP).split('(').length === stripStringLiterals(text, PHP_STRIP).split(')').length) pendingBrace = { sym, depth: bodyDepth + 1 }
    }
    return open
  }
  const flushMembers = (): void => {
    pushAll(symbols, lineMembers)
    lineMembers = []
  }

  // Stack of (className, braceDepthAtEntry, bodyEntered). Fourth slot is the declaration's own kind (`class`/`interface`/`trait`/`enum`), lower-cased: the enum-case branch below must fire only inside an `enum` body.
  const contextStack: Array<[string, number, boolean, string]> = []
  let braceDepth = 0
  let parenDepth = 0
  let inComment = false
  let mlState: MultilineStringState | null = null
  // The quote a string opened on an earlier line is still waiting to close with.
  let openQuote: '"' | "'" | null = null

  for (let i = 0; i < lines.length; i++) {
    flushMembers()
    const rawLine = lines[i] ?? ''
    const lineNum = i + 1

    // Mask multi-line PHP heredoc/nowdoc string spans first, state carried across lines, so braces inside one of those can never desync braceDepth. Skipped on lines that start already inside a block comment (mlState null) to avoid misreading comment prose that happens to contain opener-shaped text.
    let mlLine = rawLine
    if (mlState !== null || !inComment) {
      const masked = stripMultilineStringSpan(rawLine, mlState, 'php')
      mlLine = masked.code
      mlState = masked.state
    }

    // Strip /* */ block-comment spans (state carried across lines via inComment) and keep the residual code, so a brace or declaration sharing a line with a comment is still counted and parsed - the old line-granular skip dropped them. A `/*` inside an open quote (e.g. glob('src/*.php')) is not treated as a comment opener.
    const { code: codeLine, inComment: nextInComment } = stripBlockCommentSpan(mlLine, inComment)
    inComment = nextInComment
    const line = codeLine.trimEnd()
    const startedInQuote = openQuote !== null
    const quoted = stripPhpQuoteSpan(line, openQuote)
    openQuote = quoted.open
    let stripped = line.trimStart()

    // `#[` opens an attribute, not a comment (PHP 8.0). An attribute whose arguments run over several lines, `#[Assert\Length(` ... `)]` above a promoted parameter, has to stay in the parenthesis count below: skipping the opener as a comment while the closing `)]` line still counted left the depth one short, and the parameter after it read as a property again.
    const attrOpen = stripped.startsWith('#[')
    if (!stripped || stripped.startsWith('//') || (stripped.startsWith('#') && !attrOpen)) continue
    // The declaration matchers below read `stripped`: a line that opens inside a quoted string is read from its blanked copy, so text in the string never looks like code, and an attribute written ahead of a declaration on the same line is dropped.
    if (startedInQuote) stripped = quoted.code.trimStart()
    else if (attrOpen) stripped = stripPhpLeadingAttributes(stripped)

    // Track brace depth. Apply the net delta (opens minus closes) before the pop check so a class's closing brace pops its context on the same line; checking before subtracting closes would leave the stale class on the stack and mis-parent the next top-level declaration. Brace-count on a string-stripped copy of the line so a literal brace inside a string literal is never counted as real nesting. On an attribute line the comment search starts past the `#[`, so the `#` that opens it is not taken for a comment marker.
    const commentFrom = attrOpen ? line.indexOf('#[') + 2 : 0
    const braceLine = stripStringLiterals(quoted.code.slice(0, commentFrom) + stripLineComment(quoted.code.slice(commentFrom), ['//', '#']), PHP_STRIP)
    codeLines[i] = braceLine
    const openB = (braceLine.match(/\{/g) ?? []).length
    const closeB = (braceLine.match(/\}/g) ?? []).length
    braceDepth += openB - closeB
    // Parenthesis depth is tracked the same way so a line inside a parameter list broken across lines is known to be one. A promoted constructor parameter, `private readonly Suit $suit,` on its own line, is spelled exactly like a property declaration, and filing it as one did two things wrong: the phantom property sat on the line after the constructor header, so the brace search that gives a member its span stopped before ever reaching the constructor's `{`, and the last parameter then claimed the constructor body as its own span instead.
    const preLineParenDepth = parenDepth
    const openP = (braceLine.match(/\(/g) ?? []).length
    const closeP = (braceLine.match(/\)/g) ?? []).length
    parenDepth = Math.max(0, parenDepth + openP - closeP)

    // Mark the current frame's body as entered once brace depth has actually risen above its start depth, so a header line with zero net braces (e.g. a multi-line `implements` clause) can't be mistaken for "back down to start" before the class body is ever opened.
    const topFrame = contextStack.length > 0 ? contextStack[contextStack.length - 1] : undefined
    if (topFrame !== undefined && braceDepth > topFrame[1]) {
      topFrame[2] = true
    }

    if (pendingBrace !== null) {
      if (stripped.startsWith('{')) openMember = pendingBrace
      pendingBrace = null
    }

    if (openMember !== null && braceDepth < openMember.depth) {
      endOpenMember(symbols, settled, openMember, lineNum, lines)
      openMember = null
    }

    // A line directly in a type's body can hold several members (`public $a; public $b;`). The branches below index the first; the rest are queued here. A line that begins inside the block of a member opened on an earlier line can close it and go on to declare more (`return 1; } function g() {}`): those are members too, found past the closing brace.
    const bodyBase = topFrame === undefined ? 0 : topFrame[1] + 1
    const preDepth = braceDepth - openB + closeB
    if ((topFrame === undefined || topFrame[2]) && preDepth >= bodyBase && preLineParenDepth === 0) {
      const resume = bodyResumeAt(braceLine, preDepth - bodyBase)
      if (resume >= 0 && (preDepth > bodyBase || topFrame !== undefined)) {
        const segs = bodySegments(braceLine, resume)
        openMember = queueMembers(preDepth === bodyBase ? segs.slice(1) : segs, line, topFrame?.[3] ?? 'file', topFrame?.[0], lineNum, bodyBase) ?? openMember
      }
    }

    // Pop context when we close the class brace. Only pop once bodyEntered is true - this guards multi-line class headers (`class Foo`, `implements Bar, Baz`, `{` each on their own line), where brace depth still equals the frame's start depth on the header line.
    while (contextStack.length > 0) {
      const top = contextStack[contextStack.length - 1]
      if (top !== undefined && top[2] && braceDepth <= top[1]) {
        contextStack.pop()
      } else {
        break
      }
    }

    // namespace
    const nsM = NAMESPACE_RE.exec(stripped)
    if (nsM) {
      symbols.push(makeLineSymbol(filePath, nsM[1] ?? '', 'namespace', lineNum, stripped.slice(0, 200), undefined, lines, 'c'))
      continue
    }

    // use import -- only at top level. Inside a class/interface/trait body, `use Trait;` is a trait-use declaration (mixing a trait's methods into the class), not a namespace import; every other classifier below already gates on contextStack for this same top-level-vs-class-body distinction.
    if (contextStack.length === 0) {
      const groupUseM = GROUP_USE_RE.exec(stripped)
      if (groupUseM) {
        const base = groupUseM[1] ?? ''
        for (const part of (groupUseM[2] ?? '').split(',')) {
          const trimmed = part.trim().replace(/^(?:function|const)\s+/i, '')
          if (trimmed === '') continue
          // A rename (`Foo as Bar`) resolves to the original class name callers reference.
          const name = (trimmed.split(/\s+as\s+/)[0] ?? '').trim()
          if (name === '') continue
          imports.push({ kind: 'import', target: `${base}\\${name}`, line: lineNum })
        }
        continue
      }
      const useM = USE_RE.exec(stripped)
      if (useM) {
        imports.push({ kind: 'import', target: useM[1] ?? '', line: lineNum })
        continue
      }
    }

    // require/include
    const reqM = REQUIRE_RE.exec(stripped)
    if (reqM) {
      imports.push({ kind: 'import', target: reqM[1] ?? '', line: lineNum })
      continue
    }

    // class/interface/trait/enum. Attributed to the enclosing class only when declared directly in that class's own body (pre-line depth exactly one level past its frame's start) - same gate as the method/property/const branches below. PHP has no true nested classes: a class declared inside a method body (a legal idiom for lazy/conditional class definition) is still a standalone global class, not a member of whatever class the method belongs to. Without the gate, currentClass() unconditionally returned the top of the stack regardless of depth, misattributing any function-local class as a real nested member class.
    const clsM = CLASS_RE.exec(stripped)
    if (clsM) {
      // Folded because the capture carries the source's own case: `Interface Repo` would otherwise be filed under the invented kind `Interface`, which no consumer matches on.
      const kind = (clsM[1] ?? 'class').toLowerCase()
      const name = clsM[2] ?? ''
      const preLineDepth = braceDepth - openB + closeB
      const topFrame = contextStack.length > 0 ? contextStack[contextStack.length - 1] : undefined
      const parent = topFrame !== undefined && preLineDepth === topFrame[1] + 1 ? topFrame[0] : null
      symbols.push(makeLineSymbol(filePath, name, kind, lineNum, stripped.slice(0, 200), parent ?? undefined, lines, 'c'))
      contextStack.push([name, braceDepth - openB + closeB, false, kind])
      const bodyOpen = braceLine.indexOf('{')
      if (bodyOpen !== -1) openMember = queueMembers(bodySegments(braceLine, bodyOpen + 1), line, kind, name, lineNum, preLineDepth + 1) ?? openMember
      if (openB > 0 && openB === closeB) {
        // Self-contained one-liner (`class Foo {}`) - body opens and closes on the declaration line itself, so braceDepth never rises above the frame's start depth and the bodyEntered-gated pop above would never fire. Pop it immediately instead.
        contextStack.pop()
      }
      continue
    }

    // enum case. Gated on the same "directly inside the body" pre-line-depth check as the method/property/const branches, plus the enclosing frame actually being an `enum`, so a `switch` arm inside one of the enum's own methods (which sits deeper and, for the `case <expr>;` spelling, would otherwise match) is never filed as a case.
    const enumCaseM = ENUM_CASE_RE.exec(stripped)
    if (enumCaseM) {
      const preLineDepth = braceDepth - openB + closeB
      const topFrame = contextStack.length > 0 ? contextStack[contextStack.length - 1] : undefined
      if (topFrame !== undefined && topFrame[3] === 'enum' && preLineDepth === topFrame[1] + 1) {
        symbols.push(makeLineSymbol(filePath, enumCaseM[1] ?? '', 'const', lineNum, stripped.slice(0, 200), topFrame[0], lines, 'c'))
        continue
      }
    }

    // Anonymous function — skip
    if (ANON_FN_RE.test(stripped)) continue

    // method/function
    const methM = METHOD_RE.exec(stripped)
    if (methM) {
      const name = methM[1] ?? ''
      // Depth of this line before its own brace delta is applied (matches the "start depth" convention used when pushing a class frame): a method is directly in the class body only when that pre-line depth is exactly one level deeper than the class frame's own entry depth, not merely nested somewhere inside the class at large.
      const preLineDepth = braceDepth - openB + closeB
      const topFrame = contextStack.length > 0 ? contextStack[contextStack.length - 1] : undefined
      const parent = topFrame !== undefined && preLineDepth === topFrame[1] + 1 ? topFrame[0] : null
      const kind = parent ? 'method' : 'function'
      const sigEnd = stripped.indexOf(')')
      const sig = sigEnd >= 0 ? stripped.slice(0, sigEnd + 1) : stripped
      symbols.push(makeLineSymbol(filePath, name, kind, lineNum, sig.slice(0, 200), parent ?? undefined, lines, 'c'))
      continue
    }

    // property. Gated on the same "directly inside the class body" pre-line-depth check as the method branch above - PROP_RE's modifier alternation includes `static`, which also matches an ordinary function-local `static $var` declaration inside a method body. Without the gate, that local variable was mistaken for a class property of whatever class happened to still be on top of the context stack.
    const propM = PROP_RE.exec(stripped)
    if (propM) {
      const name = propM[1] ?? ''
      const preLineDepth = braceDepth - openB + closeB
      const topFrame = contextStack.length > 0 ? contextStack[contextStack.length - 1] : undefined
      // A line that starts inside an open parenthesis is a parameter, never a property: see the parenDepth comment above.
      if (topFrame !== undefined && preLineDepth === topFrame[1] + 1 && preLineParenDepth === 0) {
        symbols.push(makeLineSymbol(filePath, name, 'var', lineNum, stripped.slice(0, 200), topFrame[0], lines, 'c'))
        for (const more of extraPropertyNames(stripped, propM[0].length)) {
          symbols.push(makeLineSymbol(filePath, more, 'var', lineNum, stripped.slice(0, 200), topFrame[0], lines, 'c'))
        }
      }
      continue
    }

    // class constant. Gated on the same "directly inside the class body" pre-line-depth check as the method and property branches above - an anonymous class body isn't pushed onto the context stack (it never matches CLASS_RE), so a const declared inside one sits at a deeper brace depth while a named outer class frame is still on top of the stack. Without the gate, that const was mistaken for a constant of the enclosing named class.
    const constM = CONST_RE.exec(stripped)
    if (constM) {
      const name = constM[1] ?? ''
      const preLineDepth = braceDepth - openB + closeB
      const topFrame = contextStack.length > 0 ? contextStack[contextStack.length - 1] : undefined
      const parent = topFrame !== undefined && preLineDepth === topFrame[1] + 1 ? topFrame[0] : undefined
      symbols.push(makeLineSymbol(filePath, name, 'const', lineNum, stripped.slice(0, 200), parent, lines, 'c'))
      continue
    }

    // A named array at file scope is the useful symbol in procedural config/include files; local assignments are intentionally left alone.
    const preLineDepth = braceDepth - openB + closeB
    if (contextStack.length === 0 && preLineDepth === 0 && preLineParenDepth === 0) {
      const arrayM = GLOBAL_ARRAY_RE.exec(stripped)
      if (arrayM) {
        const sym = makeLineSymbol(filePath, arrayM[1] ?? '', 'var', lineNum, stripped.slice(0, 200), undefined, lines, 'c')
        symbols.push(sym)
        settled.add(sym)
        continue
      }
      const createFunctionM = CREATE_FUNCTION_ASSIGN_RE.exec(braceLine.trimStart())
      if (createFunctionM) {
        const sym = makeLineSymbol(filePath, createFunctionM[1] ?? '', 'function', lineNum, stripped.slice(0, 200), undefined, lines, 'c')
        symbols.push(sym)
        settled.add(sym)
        continue
      }
    }

    // global define()
    const defineM = DEFINE_RE.exec(stripped)
    if (defineM) {
      symbols.push(makeLineSymbol(filePath, defineM[1] ?? '', 'const', lineNum, stripped.slice(0, 200), undefined, lines, 'c'))
    }
  }

  flushMembers()
  // Cut to the cap before the spans are built, so a generated file does not get a span for every declaration it holds.
  if (symbols.length > MAX_SYMBOLS_PER_FILE) symbols.length = MAX_SYMBOLS_PER_FILE
  const spannedSymbols = spanPhpArrayInitializers(symbols, codeLines, lines)
  const spannedSettled = new Set<SymbolEntry>()
  for (let symbolIndex = 0; symbolIndex < symbols.length; symbolIndex++) {
    const symbol = symbols[symbolIndex]
    const spanned = spannedSymbols[symbolIndex]
    if (symbol !== undefined && spanned !== undefined && settled.has(symbol)) spannedSettled.add(spanned)
  }
  if (evalDepth === 0) {
    const evalSymbols = extractPhpEvalSymbols(codeLines, lines, filePath)
    pushAll(spannedSymbols, evalSymbols)
    for (const symbol of evalSymbols) spannedSettled.add(symbol)
  }
  if (spannedSymbols.length > MAX_SYMBOLS_PER_FILE) spannedSymbols.length = MAX_SYMBOLS_PER_FILE
  return { symbols: spannedSymbols, imports, settled: spannedSettled }
}

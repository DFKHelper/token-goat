/** Perl symbol extractor: packages and named subs, a sub taking its package as parent. Brace matching is unreliable in Perl (`q{}`, `s{}{}`, heredocs, POD), so a span ends where the next sub or package starts, trimmed back to that body's last `}`. POD, heredoc bodies, multi-line `q`/`qq`/`qw` bracket strings, comments, and everything after `__END__` or `__DATA__` are skipped. */

import type { SymbolEntry } from '../parser_types.js'
import { precedingDocComment } from '../doc_comment.js'
import type { AdapterImport } from './common.js'

export interface PerlResult {
  readonly symbols: SymbolEntry[]
  readonly imports: AdapterImport[]
}

const MAX_SYMBOLS = 10_000

// The Perl and Prolog sniffs live in sniff.ts so language detection on the hook path does not load this adapter.
export { isPerlSource, isPrologSource } from './sniff.js'

type LineClass = 'code' | 'blank' | 'comment' | 'skip'

const SUB_RE = /^\s*sub\s+([A-Za-z_][\w:']*)/
const PACKAGE_RE = /^\s*package\s+([A-Za-z_][\w:]*)/
const HEREDOC_RE = /<<(~?)(?:[ \t]*"([^"\n]*)"|[ \t]*'([^'\n]*)'|([A-Za-z_]\w*))/g
const Q_OPEN_RE = /(?<![\w$@%&])q[qwrx]?\s*([{([<])/g
// A `->` or `sub` before the operator makes it a method or a sub name (`$o->y(1)`, `sub s {`), never a literal.
const QUOTE_OP_AT_RE = /(?<![\w$@%&]|->|\bsub\s{1,64})(q[qwrx]?|m|s|tr|y)\s*(?=[{([</!|])/y
// limit: 64+ spaces between `sub` and its name read the name as a literal revisit-when: real Perl needs more
const CLOSER: Readonly<Record<string, string>> = { '{': '}', '(': ')', '[': ']', '<': '>' }
const BRACKET_OPENERS = '{(<['
const TWO_BODY_OPS = new Set(['s', 'tr', 'y'])
// A `q` family operator ending its line, whose opening delimiter comes on a later line (`my $t = q` then `{`). The q family only: a bare `s` or `y` at a line end is often a hash key.
const QUOTE_OP_TAIL_RE = /(?<![\w$@%&]|->|\bsub\s{1,64})(q[qwrx]?)\s*$/
// limit: m, s, tr, y at a line end are not openers revisit-when: a multi-line body of those hides a sub
const OPERATOR_WORD_RE = /[a-z]+\s*/y
// A sub's last line ends in `}`, or is a lone `};` closing an anonymous or assigned sub; a statement ending `$h{k};` is not a close.
const SUB_CLOSE_RE = /(?:\}|^\s*\};)$/
const BODY_OPENER_LINE_RE = /^\s*([{([<])/
const BLANK_OR_COMMENT_LINE_RE = /^\s*(?:#.*)?$/

/** Index just past the body that opens with the delimiter at `start`, `line.length` if it runs past this line. */
function bodyEnd(line: string, start: number): number {
  const open = line[start]!
  const close = CLOSER[open] ?? open
  let depth = 1
  for (let j = start + 1; j < line.length; j++) {
    const c = line[j]!
    if (c === '\\') j++
    else if (c === close) {
      if (--depth === 0) return j + 1
    } else if (c === open) depth++
  }
  return line.length
}

/** Index just past the quote-like operator (`q`, `qq`, `qw`, `qr`, `qx`, `m`, `s`, `tr`, `y`) opening at `i` (its body may hold `#`), `line.length` if a body runs past this line, or -1 when none opens there. */
function quoteLikeEnd(line: string, i: number): number {
  QUOTE_OP_AT_RE.lastIndex = i
  const m = QUOTE_OP_AT_RE.exec(line)
  if (m === null) return -1
  const start = i + m[0].length
  const first = bodyEnd(line, start)
  if (!TWO_BODY_OPS.has(m[1]!) || first >= line.length) return first
  if (BRACKET_OPENERS.includes(line[start]!)) {
    // A bracketed first body is followed by a second body with its own opener, after optional whitespace.
    let k = first
    while (k < line.length && /\s/.test(line[k]!)) k++
    return k < line.length && BRACKET_OPENERS.includes(line[k]!) ? bodyEnd(line, k) : first
  }
  // A plain delimiter closes the first body and opens the second.
  return bodyEnd(line, first - 1)
}

/** `line` up to its `#` comment, ignoring a `#` inside a quote, a quote-like literal body, or after `$` (`$#array`). */
function stripComment(line: string): string {
  let quote = ''
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!
    const literalEnd = quote === '' && 'qmsty'.includes(c) ? quoteLikeEnd(line, i) : -1
    if (literalEnd >= 0) {
      i = literalEnd - 1
    } else if (quote !== '') {
      if (c === '\\') i++
      else if (c === quote) quote = ''
    } else if (c === '"' || c === "'") {
      quote = c
    } else if (c === '#' && line[i - 1] !== '$') {
      return line.slice(0, i)
    }
  }
  return line
}

/** `code` with the contents of its single- and double-quoted strings and of its quote-like bodies (`q{...}`, `s/a/b/`) blanked. A scan for an opening marker must not match text that is only quoted data: `my $msg = "pass <<EOF to the shell";` otherwise opens a heredoc that no later line terminates, and every sub after it disappears from the file. Length is preserved, so a match offset still lines up with `code`. */
function maskStrings(code: string): string {
  const out = code.split('')
  let quote = ''
  let literalEnd: number
  for (let i = 0; i < code.length; i++) {
    const c = code[i]!
    if (quote !== '') {
      out[i] = ' '
      if (c === '\\') {
        if (i + 1 < code.length) out[i + 1] = ' '
        i++
      } else if (c === quote) {
        out[i] = c
        quote = ''
      }
    } else if ('qmsty'.includes(c) && (literalEnd = quoteLikeEnd(code, i)) >= 0) {
      // The operator and its opening delimiter stay, so a `q{` opener is still found; the body is blanked, quotes in it included.
      OPERATOR_WORD_RE.lastIndex = i
      const opener = i + OPERATOR_WORD_RE.exec(code)![0].length
      // A closed body keeps its last delimiter, so the opener scan below counts it as closed; an unclosed bracket body is blanked whole and counts as open.
      const open = code[opener]!
      const closed = CLOSER[open] === undefined || bodyBalance(code.slice(opener, literalEnd), open) === 0
      for (let j = opener + 1; j < (closed ? literalEnd - 1 : literalEnd); j++) out[j] = ' '
      i = literalEnd - 1
    } else if (c === '"' || c === "'") {
      quote = c
    }
  }
  return out.join('')
}

const SHIFT_LEFT_OPERAND_RE = /(?:\)|\]|[$@%]\w+(?:::\w+)*|\b\d[\w.]*)\s*$/
const PRINT_TO_HANDLE_RE = /\b(?:print|printf|say)\s+\$\w+\s*$/

/** True when `before` ends in a value, so a following `<<WORD` is a left shift by a constant (`1<<FLAG`) and not a heredoc; `print $fh <<EOT` is still a heredoc. */
function isShiftOperand(before: string): boolean {
  // limit: only the last 80 characters are read, so a value name longer than that reads as a heredoc revisit-when: real code needs one
  const tail = before.slice(-80)
  return SHIFT_LEFT_OPERAND_RE.test(tail) && !PRINT_TO_HANDLE_RE.test(tail)
}

/** Net opener minus closer depth of a quote-like body's text. A backslash escapes the next character, as `bodyEnd` reads it, so `\}` inside `q{...}` is data. */
function bodyBalance(s: string, open: string): number {
  const close = CLOSER[open]!
  let n = 0
  for (let j = 0; j < s.length; j++) {
    const c = s[j]
    if (c === '\\') j++
    else if (c === open) n++
    else if (c === close) n--
  }
  return n
}

export function extractPerl(content: string, filePath: string): PerlResult {
  const lines = content.split(/\r?\n/)
  const cls: LineClass[] = new Array<LineClass>(lines.length).fill('skip')
  const decls: Array<{ name: string; kind: 'sub' | 'package'; line: number; parent: string }> = []
  const imports: AdapterImport[] = []
  let pod = false
  let heredocs: Array<{ term: string; indented: boolean }> = []
  let qOpen: { open: string; depth: number } | null = null
  let pkg = ''
  let last = lines.length

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (heredocs.length > 0) {
      const h = heredocs[0]!
      if ((h.indented ? line.trim() : line) === h.term) heredocs = heredocs.slice(1)
      continue
    }
    if (pod) {
      if (/^=cut\b/.test(line)) pod = false
      continue
    }
    if (qOpen !== null) {
      qOpen.depth += bodyBalance(line, qOpen.open)
      if (qOpen.depth <= 0) qOpen = null
      continue
    }
    if (/^=[A-Za-z]/.test(line)) {
      pod = !/^=cut\b/.test(line)
      continue
    }
    if (/^__(?:END|DATA)__\s*$/.test(line)) {
      last = i
      break
    }
    const code = stripComment(line)
    cls[i] = code.trim() === '' ? (line.trim() === '' ? 'blank' : 'comment') : 'code'
    if (cls[i] !== 'code') continue

    const sub = SUB_RE.exec(code)
    const p = sub === null ? PACKAGE_RE.exec(code) : null
    if (sub !== null && decls.length < MAX_SYMBOLS) {
      // `sub name;` and `sub name($);` are forward declarations.
      const rest = code.slice(sub[0].length).replace(/^\s*\([^)]*\)/, '').trimStart()
      if (!rest.startsWith(';')) {
        const full = sub[1]!.replace(/'/g, '::')
        const cut = full.lastIndexOf('::')
        const name = cut < 0 ? full : full.slice(cut + 2)
        const parent = cut < 0 ? (pkg === 'main' ? '' : pkg) : full.slice(0, cut)
        if (name !== '') decls.push({ name, kind: 'sub', line: i, parent })
      }
    } else if (p !== null && decls.length < MAX_SYMBOLS) {
      pkg = p[1]!
      decls.push({ name: pkg, kind: 'package', line: i, parent: '' })
    } else {
      const u = /^\s*(?:use|require)\s+([A-Za-z_][\w:]*)/.exec(code)
      // Pragmas (`strict`, `warnings`, `lib`) are lowercase by convention; a module name has a capital or a `::`.
      if (u !== null && /[A-Z]|::/.test(u[1]!)) imports.push({ kind: 'import', target: u[1]!, line: i + 1 })
    }

    // Both openers are matched against the real code and only FILTERED by the masked copy: a `<<EOF` or `q{` that is merely quoted data opens nothing, and taking it as an opener swallows the rest of the file. Matching against the masked text instead would be wrong, because a heredoc tag is very often quoted itself (`<<'EOT'`, `<<~'EOT'`), and blanking the quoted tag loses the terminator the span is looking for. `maskStrings` preserves length, so a blank at the opener's own index is the test for "this sits inside a string".
    const scan = maskStrings(code)
    const insideString = (index: number): boolean => scan[index] === ' ' && code[index] !== ' '
    HEREDOC_RE.lastIndex = 0
    for (let m = HEREDOC_RE.exec(code); m !== null; m = HEREDOC_RE.exec(code)) {
      if (insideString(m.index)) continue
      if (m[4] !== undefined && isShiftOperand(code.slice(0, m.index))) continue
      heredocs.push({ term: m[2] ?? m[3] ?? m[4] ?? '', indented: m[1] === '~' })
    }
    Q_OPEN_RE.lastIndex = 0
    for (let m = Q_OPEN_RE.exec(code); m !== null; m = Q_OPEN_RE.exec(code)) {
      if (insideString(m.index)) continue
      const open = m[1]!
      const from = m.index + m[0].length - 1
      // Only this body is counted, up to where it closes: counting the rest of the line per opener is quadratic on a line of many literals.
      const depth = bodyBalance(scan.slice(from, bodyEnd(scan, from)), open)
      if (depth > 0) {
        qOpen = { open, depth }
        break
      }
    }
    // The opener may begin the next non-blank line; the body is then counted from that line, and its zero starting depth is the opener's own.
    if (qOpen === null && QUOTE_OP_TAIL_RE.test(code)) {
      let j = i + 1
      while (j < lines.length && BLANK_OR_COMMENT_LINE_RE.test(lines[j] ?? '')) j++
      const opener = BODY_OPENER_LINE_RE.exec(lines[j] ?? '')
      // The blank and comment lines between are skipped, so the zero depth is not closed by them before the opener line counts.
      if (opener !== null) {
        qOpen = { open: opener[1]!, depth: 0 }
        i = j - 1
      }
    }
  }

  const symbols: SymbolEntry[] = decls.map((d, k) => {
    // A sub stops at the next sub or package; a package holds its subs and stops at the next package.
    let next = k + 1
    while (d.kind === 'package' && next < decls.length && decls[next]!.kind !== 'package') next++
    let end = next < decls.length ? decls[next]!.line - 1 : last - 1
    // A sub ends at its body's last `}`; a package at its last line of code. POD, comments and blank lines after either are not part of it.
    if (d.kind === 'sub') {
      let e = end
      while (e > d.line && !(cls[e] === 'code' && SUB_CLOSE_RE.test(stripComment(lines[e]!).trimEnd()))) e--
      end = e > d.line ? e : d.line
    }
    while (end > d.line && cls[end] !== 'code') end--
    return {
      filePath,
      name: d.name,
      kind: d.kind,
      lineStart: d.line + 1,
      lineEnd: end + 1,
      body: lines.slice(d.line, end + 1).join('\n'),
      docstring: precedingDocComment(lines, d.line + 1, 'hash'),
      parent: d.kind === 'sub' ? d.parent : '',
    }
  })
  return { symbols, imports }
}

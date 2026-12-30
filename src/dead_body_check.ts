/** Second look for `dead`: a name that no indexed reference points at may still appear in another symbol's body, and a Rust test function is run by the harness rather than called. */
import { commentSyntaxFor } from './code_fold.js'
import type { SymbolEntry } from './parser_types.js'

/** Reads one file as lines, or null when it cannot be read; each file is asked for at most once per check. */
export type ReadLines = (file: string) => readonly string[] | null

const ELIXIR_FILE = /\.(?:ex|exs)$/i
const RUST_TEST_ATTRIBUTE = /^#\[\s*(?:\w+::)*(?:test|rstest|test_case|wasm_bindgen_test)\b/
const RUST_CFG_TEST_ATTRIBUTE = /^#\[\s*cfg\(\s*test\s*\)\s*\]/
const IDENTIFIER = /[\p{L}_$][\p{L}\p{N}_$]*/gu

function contains(outer: SymbolEntry, inner: SymbolEntry): boolean {
  return outer.filePath === inner.filePath && outer.lineStart <= inner.lineStart && inner.lineEnd <= outer.lineEnd
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Each block comment from `open` to the first `close` after it replaced by one space and its own line breaks, in one forward pass; an opener with no closer after it, and so every opener after it, stays as written. A lazy pattern re-scans to the end of the text from every unclosed opener, which grows with the square of the length. */
export function withoutBlockComments(text: string, open: string, close: string): string {
  let out = ''
  let at = 0
  for (;;) {
    const start = text.indexOf(open, at)
    if (start === -1) break
    const end = text.indexOf(close, start + open.length)
    if (end === -1) break
    out += `${text.slice(at, start)} ${text.slice(start, end + close.length).replace(/[^\n]/g, '')}`
    at = end + close.length
  }
  return out + text.slice(at)
}

/** The text of a body with the comments of the file's own language taken out (marks from the table `code_fold.ts` keeps), so a name that only a comment mentions is not a use. A line mark counts only at the start of a line or after whitespace, which keeps a URL in a string intact. A language the table does not list keeps all its text: `//` is a division in Python and Lua, so stripping on a guess would call a live function dead. */
function withoutComments(text: string, file: string): string {
  const syntax = commentSyntaxFor(file)
  const lineMarks = syntax?.line ?? (ELIXIR_FILE.test(file) ? ['#'] : [])
  let out = text
  if (syntax?.open !== undefined && syntax.close !== undefined) out = withoutBlockComments(out, syntax.open, syntax.close)
  for (const mark of lineMarks) out = out.replace(new RegExp(`(^|[ \\t])${escapeRegex(mark)}[^\\n]*`, 'g'), '$1')
  return out
}

/** One place a name is written inside a symbol's body: the token, the file, the 1-based line, the enclosing symbol, and whether that file defines its own symbol of that name. */
interface BodyUse { token: string; file: string; line: number; sym: SymbolEntry; fileDefinesName: boolean }

/** Every occurrence of one of `names` in the comment-free body of each symbol of `all`, read file by file (each file once). An unreadable file yields nothing. */
function* bodyUses(names: ReadonlySet<string>, all: readonly SymbolEntry[], readLines: ReadLines): Generator<BodyUse> {
  const byFile = new Map<string, SymbolEntry[]>()
  for (const s of all) byFile.set(s.filePath, [...(byFile.get(s.filePath) ?? []), s])
  for (const [file, symbols] of byFile) {
    const lines = readLines(file)
    if (lines === null) continue
    const defined = new Set(symbols.map((x) => x.name))
    for (const sym of symbols) {
      const start = Math.max(0, sym.lineStart - 1)
      const body = withoutComments(lines.slice(start, sym.lineEnd).join('\n'), file).split('\n')
      for (let i = 0; i < body.length; i += 1) {
        for (const token of (body[i] ?? '').match(IDENTIFIER) ?? []) {
          if (names.has(token)) yield { token, file, line: start + i + 1, sym, fileDefinesName: defined.has(token) }
        }
      }
    }
  }
}

/** The suspects whose name appears in the body of a symbol that does not contain them. Each file is read once, however many suspects it holds, and nothing is read when there are no suspects. An unreadable file adds no use, and a file that defines its own copy of a name does not count as a use of another file's copy. */
export function suspectsNamedInOtherBodies(suspects: readonly SymbolEntry[], all: readonly SymbolEntry[], readLines: ReadLines): Set<SymbolEntry> {
  const used = new Set<SymbolEntry>()
  if (suspects.length === 0) return used
  const byName = new Map<string, SymbolEntry[]>()
  for (const s of suspects) byName.set(s.name, [...(byName.get(s.name) ?? []), s])
  for (const use of bodyUses(new Set(byName.keys()), all, readLines)) {
    for (const s of byName.get(use.token) ?? []) {
      // A file that defines its own copy of the name binds its uses to that copy, not to a suspect in another file.
      if (!contains(use.sym, s) && (s.filePath === use.file || !use.fileDefinesName)) used.add(s)
    }
  }
  return used
}

/** Where a name is written as text: the first `shown` places (`file`, 1-based `line`) and how many distinct lines were found before the scan stopped at `cap`. The same body check as `suspectsNamedInOtherBodies`, so `refs` and `dead` agree on what counts as a mention; `defs` are the symbols of that name, whose own bodies and other-file copies are not counted. */
export function textMatchesOfName(name: string, defs: readonly SymbolEntry[], all: readonly SymbolEntry[], readLines: ReadLines, shown: number, cap: number): { places: { file: string; line: number }[]; total: number; capped: boolean } {
  const places: { file: string; line: number }[] = []
  const seen = new Set<string>()
  for (const use of bodyUses(new Set([name]), all, readLines)) {
    if (defs.length > 0 && !defs.some((d) => !contains(use.sym, d) && (d.filePath === use.file || !use.fileDefinesName))) continue
    const key = `${use.file}:${use.line}`
    if (seen.has(key)) continue
    seen.add(key)
    if (places.length < shown) places.push({ file: use.file, line: use.line })
    if (seen.size >= cap) return { places, total: seen.size, capped: true }
  }
  return { places, total: seen.size, capped: false }
}

/** The `#[...]` attribute lines that sit on or directly above a symbol's first line. */
function attributesOf(sym: SymbolEntry, lines: readonly string[]): string[] {
  let i = Math.max(0, sym.lineStart - 1)
  while (i > 0 && (lines[i - 1] ?? '').trim().startsWith('#[')) i -= 1
  const attrs: string[] = []
  for (; i < lines.length && (lines[i] ?? '').trim().startsWith('#['); i += 1) attrs.push((lines[i] ?? '').trim())
  return attrs
}

/** True for a Rust function marked `#[test]` (or a common test-harness attribute), or one inside a module marked `#[cfg(test)]`. */
export function isRustTestFunction(sym: SymbolEntry, all: readonly SymbolEntry[], readLines: ReadLines): boolean {
  if (!sym.filePath.toLowerCase().endsWith('.rs')) return false
  const lines = readLines(sym.filePath)
  if (lines === null) return false
  if (attributesOf(sym, lines).some((a) => RUST_TEST_ATTRIBUTE.test(a))) return true
  return all.some((o) => o !== sym && contains(o, sym) && attributesOf(o, lines).some((a) => RUST_CFG_TEST_ATTRIBUTE.test(a)))
}

/** Second look for `dead`: a name that no indexed reference points at may still appear in another symbol's body, and a Rust test function is run by the harness rather than called. */
import type { SymbolEntry } from './parser_types.js'

/** Reads one file as lines, or null when it cannot be read; each file is asked for at most once per check. */
export type ReadLines = (file: string) => readonly string[] | null

const HASH_COMMENT_FILE = /\.(?:py|rb|sh|bash|pl|r|ex|exs)$/i
const RUST_TEST_ATTRIBUTE = /^#\[\s*(?:\w+::)*(?:test|rstest|test_case|wasm_bindgen_test)\b/
const RUST_CFG_TEST_ATTRIBUTE = /^#\[\s*cfg\(\s*test\s*\)\s*\]/
const IDENTIFIER = /[\p{L}_$][\p{L}\p{N}_$]*/gu

function contains(outer: SymbolEntry, inner: SymbolEntry): boolean {
  return outer.filePath === inner.filePath && outer.lineStart <= inner.lineStart && inner.lineEnd <= outer.lineEnd
}

/** The text of a body with block comments and line comments taken out, so a name that only a comment mentions is not a use. A `//` counts only at the start of a line or after whitespace, which keeps a URL in a string intact. */
function withoutComments(text: string, file: string): string {
  let out = text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[ \t])\/\/[^\n]*/g, '$1')
  if (HASH_COMMENT_FILE.test(file)) out = out.replace(/(^|[ \t])#[^\n]*/g, '$1')
  return out
}

/** The suspects whose name appears in the body of a symbol that does not contain them. Each file is read once, however many suspects it holds, and nothing is read when there are no suspects. An unreadable file adds no use, and a file that defines its own copy of a name does not count as a use of another file's copy. */
export function suspectsNamedInOtherBodies(suspects: readonly SymbolEntry[], all: readonly SymbolEntry[], readLines: ReadLines): Set<SymbolEntry> {
  const used = new Set<SymbolEntry>()
  if (suspects.length === 0) return used
  const byName = new Map<string, SymbolEntry[]>()
  for (const s of suspects) byName.set(s.name, [...(byName.get(s.name) ?? []), s])
  const byFile = new Map<string, SymbolEntry[]>()
  for (const s of all) byFile.set(s.filePath, [...(byFile.get(s.filePath) ?? []), s])
  for (const [file, symbols] of byFile) {
    const lines = readLines(file)
    if (lines === null) continue
    const defined = new Set(symbols.map((x) => x.name))
    for (const sym of symbols) {
      const body = withoutComments(lines.slice(Math.max(0, sym.lineStart - 1), sym.lineEnd).join('\n'), file)
      for (const token of body.match(IDENTIFIER) ?? []) {
        for (const s of byName.get(token) ?? []) {
          // A file that defines its own copy of the name binds its uses to that copy, not to a suspect in another file.
          if (!contains(sym, s) && (s.filePath === file || !defined.has(token))) used.add(s)
        }
      }
    }
  }
  return used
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

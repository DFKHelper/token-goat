/** Language-specific import and export extractors. Scans source text across 25+ programming languages to identify exported symbol names and imported module specifiers, covering tree-sitter languages and specialized legacy languages through dedicated adapter dispatch tables. */

import * as path from 'node:path'

import { basenameImportsExtension, EXTENSION_LANGUAGE, FILENAME_LANGUAGE, languageLabel } from './language_specs.js'
import type { Language } from './language_specs.js'
import { quotedArg } from './hint_suggestion_guard.js'
import { detectLanguage } from './parser_types.js'
import { IMPORT_RE as SWIFT_IMPORT_RE, stripLeadingAttributes as stripSwiftImportAttributes } from './languages/swift.js'
import { extractCobol } from './languages/cobol.js'
import { extractNatural } from './languages/natural.js'
import { extractAbap } from './languages/abap.js'
import { extractAbl, isAblSource } from './languages/abl.js'
import { extractJcl } from './languages/jcl.js'
import { extractPli } from './languages/pli.js'
import { extractRpg } from './languages/rpg.js'
import { extractSas } from './languages/sas.js'
import type { StatementAdapterResult } from './languages/span_collector.js'
import { regexLiteralEnd, scanQuotedStringEnd, startsRegexLiteral } from './languages/common.js'
import type { AdapterImport } from './languages/common.js'
import { extractGroovy } from './languages/groovy.js'
import { extractObjc, isObjcHeader, isObjcSource } from './languages/objc.js'
import { extractPerl, isPerlSource, isPrologSource } from './languages/perl.js'
import { extractCShader } from './languages/shader.js'
import { extractSolidity } from './languages/solidity.js'
import { extractThrift } from './languages/thrift.js'
import { extractFortran } from './languages/fortran.js'
import { extractPascal, isPascalSource } from './languages/pascal.js'
import { extractMatlab, isMatlabSource } from './languages/matlab.js'
import { extractCmake } from './languages/cmake.js'
import { extractAsm } from './languages/asm.js'
import { extractBatch } from './languages/batch.js'
import { extractErlang } from './languages/erlang.js'

/** The statement-scanning adapters whose import targets `imports` reads, by lowercase extension. */
const STATEMENT_ADAPTER_IMPORTS: ReadonlyMap<string, (content: string, filePath: string) => StatementAdapterResult> = new Map([
  ['.abap', extractAbap],
  ['.sas', extractSas],
  ['.pli', extractPli],
  ['.pl1', extractPli],
  ['.rpgle', extractRpg],
  ['.sqlrpgle', extractRpg],
  ['.jcl', extractJcl],
  ...['.f', '.for', '.f77', '.f90', '.f95', '.f03', '.f08'].map((e): [string, typeof extractFortran] => [e, extractFortran]),
  ...['.pas', '.dpr', '.dpk', '.lpr'].map((e): [string, typeof extractPascal] => [e, extractPascal]),
  ['.cmake', extractCmake],
  ...['.s', '.asm', '.nasm'].map((e): [string, typeof extractAsm] => [e, extractAsm]),
  ...['.bat', '.cmd'].map((e): [string, typeof extractBatch] => [e, extractBatch]),
  ...['.erl', '.hrl'].map((e): [string, typeof extractErlang] => [e, extractErlang]),
])

/** The brace-language and Perl adapters whose import targets `imports` reads, by lowercase extension. `.m`, `.h`, `.pl` and `.t` are here only when their content says so (see braceAdapterImportsFor). */
const BRACE_ADAPTER_IMPORTS: ReadonlyMap<string, (content: string, filePath: string) => { imports: readonly AdapterImport[] }> = new Map([
  ['.mm', extractObjc],
  ['.groovy', extractGroovy],
  ['.gvy', extractGroovy],
  ['.gradle', extractGroovy],
  ['.pm', extractPerl],
  ['.sol', extractSolidity],
  ['.thrift', extractThrift],
  ...['.glsl', '.vert', '.frag', '.comp', '.geom', '.tesc', '.tese', '.hlsl', '.hlsli', '.metal'].map((e): [string, typeof extractCShader] => [e, extractCShader]),
])

/** The adapter `imports` reads a file with extension `e` through, or undefined; the shared extensions go to it only when their content is that language, so a MATLAB `.m`, a C header, a Prolog `.pl` or a non-Perl `.t` reads as before. */
function braceAdapterImportsFor(e: string, text: string): ((content: string, filePath: string) => { imports: readonly AdapterImport[] }) | undefined {
  if (e === '.m') return isObjcSource(text) ? extractObjc : isMatlabSource(text) ? extractMatlab : undefined
  if (e === '.pp') return isPascalSource(text) ? extractPascal : undefined
  if (e === '.h') return isObjcHeader(text) ? extractObjc : undefined
  if (e === '.pl') return isPrologSource(text) ? undefined : extractPerl
  if (e === '.t') return isPerlSource(text) ? extractPerl : undefined
  return BRACE_ADAPTER_IMPORTS.get(e)
}

/** The extension a language's hand-written reader is keyed on, so every extension the language spec lists reaches that reader rather than only the ones a list happened to name. */
const READER_EXTENSION_BY_LANGUAGE: ReadonlyMap<Language, string> = new Map([
  ['typescript', '.ts'], ['javascript', '.js'], ['python', '.py'], ['ruby', '.rb'], ['c', '.c'], ['cpp', '.cpp'], ['bash', '.sh'], ['powershell', '.ps1'],
  ['php', '.php'], ['vb', '.vb'], ['css', '.css'], ['kotlin', '.kt'], ['scala', '.scala'], ['graphql', '.graphql'], ['terraform', '.tf'], ['elixir', '.ex'],
  ['fortran', '.f'], ['hlsl', '.hlsl'], ['glsl', '.glsl'], ['rust', '.rs'], ['java', '.java'],
])

/** `ext` (lowercase, with the dot) mapped to the extension its language's reader is keyed on, or `ext` itself when the language has no such alias. */
function readerExtension(ext: string): string {
  const language = EXTENSION_LANGUAGE.get(ext)
  return (language !== undefined ? READER_EXTENSION_BY_LANGUAGE.get(language) : undefined) ?? ext
}

/** The extensions `extractExportNames` has a reader for, after {@link readerExtension}. */
const EXPORT_READER_EXTENSIONS: ReadonlySet<string> = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.py', '.rs', '.java', '.kt', '.kts', '.go'])

/** True when `exports` has a reader for the language of `filePath` (`.go` is read from the index's symbols in read_inspect.ts); the text is unused but keeps the signature of {@link importsAreRead}. */
export function exportsAreRead(_text: string, filePath: string): boolean {
  return EXPORT_READER_EXTENSIONS.has(readerExtension(path.extname(filePath).toLowerCase()))
}

/** True when `imports` reads `filePath` with a reader for its language, not the generic `import`/`use`/`#include` line scan. */
export function importsAreRead(text: string, filePath: string): boolean {
  return !scanImports(text, importsExtensionFor(filePath)).generic
}

/** The extensions whose reader is chosen by the file's content (see braceAdapterImportsFor), so the extension alone cannot say that no reader exists. */
const CONTENT_READ_EXTENSIONS: ReadonlySet<string> = new Set(['.m', '.pp', '.h', '.pl', '.t'])

/** False only when no import reader of any kind can apply to `filePath` by its name, so reading its text can never yield an import; a file whose reader depends on its content counts as readable. */
export function importsMayBeRead(filePath: string): boolean {
  return CONTENT_READ_EXTENSIONS.has(importsExtensionFor(filePath).toLowerCase()) || importsAreRead('', filePath)
}

/** The sentence `exports` and `imports` print instead of "none found" for a language they do not read, naming the command that does. */
export function unreadLanguageNotice(filePath: string): string {
  return `Nothing to list: the language (${languageLabel(detectLanguage(filePath))}) is not read by this command. Try: token-goat outline ${quotedArg(filePath)}`
}

/** Index just past the string, template or regular expression literal that starts at `i`, or `i` when none starts there; `lastSig` is the index of the last non-blank character before `i`, which tells a regex from a division. */
function skipLiteral(text: string, i: number, lastSig: number): number {
  const ch = text[i]
  if (ch === '"' || ch === "'" || ch === '`') return scanQuotedStringEnd(text, i)
  if (ch === '/' && startsRegexLiteral(text, lastSig)) {
    const end = regexLiteralEnd(text, i)
    return end === -1 ? i : end
  }
  return i
}

/** True when the character at `i` sits in JSX text: after the `>` of a tag on the same line, with no `<`, `{`, `}`, `(`, `)`, `=` or `;` between. An opening tag that follows a letter, digit, `_` or `$` is a type argument list (`Array<string>`), not a tag; a closing tag is one wherever it sits. */
function inJsxText(text: string, i: number): boolean {
  const prefix = text.slice(text.lastIndexOf('\n', i - 1) + 1, i)
  return /(?:(?<![\w$])<[A-Za-z][^<>]*|<\/[A-Za-z][^<>]*|(?<![\w$])<)>[^<>{}()=;]*$/.test(prefix)
}

/** `text` with every comment and the inside of every string, template and regular expression literal replaced by spaces (newlines and offsets kept), so a name written in one is never read as code. */
function blankCommentsAndLiterals(text: string, jsx: boolean, keepLiterals = false): string {
  const blank = (s: string): string => s.replace(/[^\n]/g, ' ')
  let out = ''
  let lastSig = -1
  let i = 0
  while (i < text.length) {
    const ch = text[i]!
    const jsxText = jsx && (ch === '`' || ch === '/') && ((ch === '/' && text[i - 1] === '<') || inJsxText(text, i))
    if (ch === '/' && !jsxText && (text[i + 1] === '/' || (text[i + 1] === '*' && text.indexOf('*/', i + 2) !== -1))) {
      let end = text.length
      if (text[i + 1] === '/') {
        const nl = text.indexOf('\n', i)
        if (nl !== -1) end = nl
      } else {
        const close = text.indexOf('*/', i + 2)
        if (close !== -1) end = close + 2
      }
      out += blank(text.slice(i, end))
      i = end
      continue
    }
    const lit = jsxText ? i : skipLiteral(text, i, lastSig)
    const unclosedTemplate = ch === '`' && lit > i && !(lit - i >= 2 && text[lit - 1] === '`')
    if (lit > i && !unclosedTemplate) {
      const body = text.slice(i, lit)
      const quoted = ch !== '/'
      if (keepLiterals) out += body
      else out += quoted && body.length >= 2 && body.endsWith(ch) ? ch + blank(body.slice(1, -1)) + ch : blank(body)
      lastSig = lit - 1
      i = lit
      continue
    }
    out += ch
    if (!/\s/.test(ch)) lastSig = i
    i++
  }
  return out
}

/** Index just past the `>` that closes the type-argument list opened by the `<` at `from`, or -1 when no `>` closes it before the statement ends or a bracket closes that the list did not open. */
function typeArgumentsEnd(text: string, from: number): number {
  let angle = 0
  let nest = 0
  let lastSig = from - 1
  for (let j = from; j < text.length; j++) {
    const c = text[j]!
    const lit = skipLiteral(text, j, lastSig)
    if (lit > j) {
      lastSig = lit - 1
      j = lit - 1
      continue
    }
    if (c === '<') angle++
    else if (c === '>' && text[j - 1] !== '=') {
      angle--
      if (angle === 0) return j + 1
    } else if ('([{'.includes(c)) nest++
    else if (')]}'.includes(c)) {
      nest--
      if (nest < 0) return -1
    } else if (c === ';' && nest === 0) return -1
    if (!/\s/.test(c)) lastSig = j
  }
  return -1
}

/** The declarators of `text` from `from`, split at top-level commas: a comma inside brackets, a string, a template, a regular expression, a type argument or a type parameter list splits nothing. A `<` in an initializer opens type arguments only when the `>` that closes them is followed by `(` or a template, so `a < 3, h = b > 4` stays two declarators. The scan ends at a top-level `;` or at a line end not continued by a comma or `=`, unless `inPattern`, where `text` is the inside of a binding pattern. */
function splitDeclarators(text: string, from: number, inPattern: boolean): string[] {
  const pieces: string[] = []
  let depth = 0
  let start = from
  let lastSig = from - 1
  let inInitializer = false
  let i = from
  while (i < text.length) {
    const ch = text[i]!
    const lit = skipLiteral(text, i, lastSig)
    if (lit > i) {
      lastSig = lit - 1
      i = lit
      continue
    }
    if (ch === '<' && depth === 0) {
      const end = typeArgumentsEnd(text, i)
      const after = end === -1 ? '' : (/^\s*([(`])/.exec(text.slice(end))?.[1] ?? '')
      if (end !== -1 && (!inInitializer || after !== '')) {
        lastSig = end - 1
        i = end
        continue
      }
    } else if ('([{'.includes(ch)) {
      depth++
    } else if (')]}'.includes(ch)) {
      depth = Math.max(0, depth - 1)
    } else if (ch === '=' && depth === 0 && text[i + 1] !== '>' && text[i + 1] !== '=' && !'=!<>'.includes(text[i - 1] ?? ' ')) {
      inInitializer = true
    } else if (ch === ',' && depth === 0) {
      pieces.push(text.slice(start, i))
      start = i + 1
      inInitializer = false
    } else if (!inPattern && depth === 0 && (ch === ';' || (ch === '\n' && !',='.includes(text[lastSig] ?? ' ')))) {
      break
    }
    if (!/\s/.test(ch)) lastSig = i
    i++
  }
  pieces.push(text.slice(start, i))
  return pieces
}

/** Index of the bracket that closes the one `s` opens at index 0, or -1. */
function closingBracketIndex(s: string): number {
  let depth = 0
  let lastSig = -1
  for (let i = 0; i < s.length; i++) {
    const lit = skipLiteral(s, i, lastSig)
    if (lit > i) {
      lastSig = lit - 1
      i = lit - 1
      continue
    }
    const ch = s[i]!
    if ('([{'.includes(ch)) depth++
    else if (')]}'.includes(ch) && --depth === 0) return i
    if (!/\s/.test(ch)) lastSig = i
  }
  return -1
}

/** Index of the first top-level `:` of a destructuring element that comes before any top-level `=`, or -1: the `key: value` separator, never the `:` of a default value. */
function propertyColonIndex(s: string): number {
  let depth = 0
  let lastSig = -1
  for (let i = 0; i < s.length; i++) {
    const lit = skipLiteral(s, i, lastSig)
    if (lit > i) {
      lastSig = lit - 1
      i = lit - 1
      continue
    }
    const ch = s[i]!
    if ('([{'.includes(ch)) depth++
    else if (')]}'.includes(ch)) depth--
    else if (depth === 0 && ch === ':') return i
    else if (depth === 0 && ch === '=') return -1
    if (!/\s/.test(ch)) lastSig = i
  }
  return -1
}

const BINDING_NAME_RE = /^\s*([\p{ID_Start}$_][\p{ID_Continue}$\u200C\u200D]*)/u

/** Push the names one declarator binds: its identifier, or the identifiers of an object or array pattern, taking `value` of `key: value`, ignoring defaults and rest dots. */
function pushBindingNames(declarator: string, out: string[]): void {
  const d = declarator.trim()
  if (d.startsWith('{') || d.startsWith('[')) {
    const close = closingBracketIndex(d)
    if (close === -1) return
    for (const element of splitDeclarators(d.slice(1, close), 0, true)) {
      let e = element.trim().replace(/^\.\.\./, '').trim()
      if (e === '') continue
      if (d.startsWith('{')) {
        const colon = propertyColonIndex(e)
        if (colon !== -1) e = e.slice(colon + 1)
      }
      pushBindingNames(e, out)
    }
    return
  }
  const m = BINDING_NAME_RE.exec(d)
  if (m !== null) out.push(m[1]!)
}

/** The names bound by the declarator list that starts at `from` in `text`, just after `export const|let|var`. */
function exportedDeclaratorNames(text: string, from: number): string[] {
  const names: string[] = []
  for (const piece of splitDeclarators(text, from, false)) pushBindingNames(piece, names)
  return names
}

/** The local names a TypeScript or JavaScript file exports as its default: `export default function|class NAME`, `export default NAME` and `export { NAME as default }` (not a re-export `from` another module). An anonymous default names nothing. */
export function defaultExportNames(text: string, ext: string): string[] {
  const e = readerExtension(ext.toLowerCase())
  if (!['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'].includes(e)) return []
  const code = blankCommentsAndLiterals(text, /^\.[jt]sx$/.test(ext.toLowerCase()))
  const id = '([\\p{ID_Start}$_][\\p{ID_Continue}$\\u200C\\u200D]*)'
  const names: string[] = []
  const add = (s: string | undefined): void => {
    if (s !== undefined && s !== '' && !names.includes(s)) names.push(s)
  }
  const declRe = new RegExp(`\\bexport\\s+default\\s+(?:declare\\s+)?(?:abstract\\s+)?(?:async\\s+)?(?:function\\*?|class)\\s+(?!(?:extends|implements)\\b)${id}`, 'gu')
  const bareRe = new RegExp(`\\bexport\\s+default\\s+${id}\\s*(?:;|$)`, 'gmu')
  const listRe = /\bexport\s+(?:type\s+)?\{([^}]*)\}(\s*from\b)?/g
  let m: RegExpExecArray | null
  while ((m = declRe.exec(code)) !== null) add(m[1])
  while ((m = bareRe.exec(code)) !== null) add(m[1])
  while ((m = listRe.exec(code)) !== null) {
    if (m[2] !== undefined) continue
    for (const part of (m[1] ?? '').split(',')) {
      const pair = /^\s*([\p{ID_Start}$_][\p{ID_Continue}$\u200C\u200D]*)\s+as\s+default\s*$/u.exec(part)
      add(pair?.[1])
    }
  }
  return names
}

/** Extract exported symbol names from source text. The tree-sitter indexer stores a symbol's body starting at the inner declaration (e.g. `function`), not the `export` modifier on its parent statement, so a body-prefix heuristic misses real exports — this scans the source so `exports` is functional for the flagship TS/JS case as well as Python, Rust, and Java. */
export function extractExportNames(text: string, ext: string): string[] {
  const names: string[] = []
  const push = (s: string | undefined): void => {
    let v = (s ?? '').trim()
    if (v.includes(' as ')) v = v.split(/\s+as\s+/).pop()?.trim() ?? v
    if (v !== '' && v !== 'default' && !names.includes(v)) names.push(v)
  }
  const e = readerExtension(ext.toLowerCase())
  const lines = text.split(/\r?\n/)

  if (['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'].includes(e)) {
    // An ECMAScript IdentifierName: ID_Start, $ or _, then ID_Continue, $, ZWNJ or ZWJ, so a name joined by U+200D is read whole rather than cut at the joiner.
    const declRe = /\bexport\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|class|(?:const\s+)?enum|interface|type|namespace)\s+(?!(?:extends|implements)\b)([\p{ID_Start}$_][\p{ID_Continue}$\u200C\u200D]*)/gu
    const varRe = /\bexport\s+(?:declare\s+)?(?:const|let|var)\s+(?!enum\b)/gu
    const starRe = /\bexport\s+\*\s+as\s+([\p{ID_Start}$_][\p{ID_Continue}$\u200C\u200D]*)\s+from\b/gu
    const defaultRe = /\bexport\s+default\s+([\p{ID_Start}$_][\p{ID_Continue}$\u200C\u200D]*)\s*(?:;|$)/gmu
    const namedRe = /\bexport\s+(?:type\s+)?\{([^}]*)\}/g
    let m: RegExpExecArray | null
    // Comments and literals are blanked first (offsets kept), so a name written inside one adds no export.
    const jsx = /^\.[jt]sx$/.test(ext.toLowerCase())
    const code = blankCommentsAndLiterals(text, jsx)
    const commentFree = blankCommentsAndLiterals(text, jsx, true)
    while ((m = declRe.exec(code)) !== null) push(m[1])
    while ((m = varRe.exec(code)) !== null) for (const n of exportedDeclaratorNames(code, m.index + m[0].length)) push(n)
    while ((m = starRe.exec(code)) !== null) push(m[1])
    while ((m = defaultRe.exec(code)) !== null) push(m[1])
    while ((m = namedRe.exec(code)) !== null) {
      // The list is read from the comment-free text at the same offsets, since a quoted export name (`as "name"`) is blanked in `code`.
      const listEnd = m.index + m[0].length - 1
      for (const part of commentFree.slice(listEnd - (m[1] ?? '').length, listEnd).split(',')) push(part.replace(/^\s*type\s+(?=[^\s,])/, ''))
    }
  } else if (e === '.py') {
    for (const line of lines) {
      const m = /^(?:async\s+)?(?:def|class)\s+([\p{XID_Start}_][\p{XID_Continue}]*)/u.exec(line)
      if (m && !(m[1] ?? '').startsWith('_')) push(m[1])
    }
  } else if (e === '.rs') {
    for (const line of lines) {
      const m = /^\s*pub(?:\s*\([^)]*\))?\s+(?:(?:const|async|unsafe|extern(?:\s+"[^"]*")?)\s+)*(?:fn|struct|enum|trait|type|const|mod|static)\s+(?:mut\s+)?([\p{XID_Start}_][\p{XID_Continue}]*)/u.exec(line)
      if (m) push(m[1])
    }
  } else if (e === '.java') {
    for (const line of lines) {
      const m = /\bpublic\s+(?:(?:static|final|abstract|sealed|non-sealed)\s+)*(?:@interface|class|interface|enum|record)\s+([\p{L}$_][\p{L}\p{N}\p{M}$_]*)/u.exec(line)
      if (m) push(m[1])
    }
  } else if (e === '.kt' || e === '.kts') {
    // A Kotlin declaration is public unless it says private, internal or protected; only column 0 is top level.
    const kotlinRe = /^((?:[a-z]+\s+)*?)(?:fun(?:\s+interface)?|class|interface|object|val|var|typealias)\s+(?:<[^>]*>\s*)?(?:[\p{L}_][\p{L}\p{N}_]*\.)?`?([\p{L}_][\p{L}\p{N}_]*)`?/u
    for (const line of lines) {
      const m = kotlinRe.exec(line)
      if (m && !/\b(?:private|internal|protected)\b/.test(m[1] ?? '')) push(m[2])
    }
  }
  return names
}

/** Split `s` on top-level commas only, ignoring commas nested inside `{...}` groups. Used to enumerate a Rust `use` brace group's selectors without splitting inside a nested group (`io::{self, Read}` inside `std::{fs, io::{self, Read}}` must stay one selector). */
function splitTopLevelCommas(s: string): string[] {
  const parts: string[] = []
  let depth = 0
  let cur = ''
  for (const ch of s) {
    if (ch === '{') depth++
    if (ch === '}') depth--
    if (ch === ',' && depth === 0) {
      parts.push(cur)
      cur = ''
    } else {
      cur += ch
    }
  }
  if (cur.trim() !== '') parts.push(cur)
  return parts
}

/** Fold a Rust `use` group written over several lines onto the line that opens it, dropping `//` comments inside it, so the per-line matcher sees the whole group. A group still open at the next `use` item (or the end) is left as it was written. */
function joinRustUseGroups(lines: readonly string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i] ?? ''
    const opens = /^\s*(?:pub(?:\([^)]*\))?\s+)?use\s[^;{]*\{/.test(line) && !/;\s*(?:\/\/.*)?$/.test(line)
    if (opens) {
      let depth = (line.match(/\{/g) ?? []).length - (line.match(/\}/g) ?? []).length
      let joined = line.replace(/\/\/.*$/, '')
      let j = i + 1
      while (depth > 0 && j < lines.length && !/^\s*(?:pub(?:\([^)]*\))?\s+)?use\s/.test(lines[j] ?? '')) {
        const next = (lines[j] ?? '').replace(/\/\/.*$/, '')
        depth += (next.match(/\{/g) ?? []).length - (next.match(/\}/g) ?? []).length
        joined += ` ${next.trim()}`
        j++
      }
      if (depth <= 0) { line = joined; i = j - 1 }
    }
    out.push(line)
  }
  return out
}

/** Expand a Rust `use base::{selector, selector, ...}` brace group into one fully-qualified target per selector, recursing into nested groups (`std::{fs, io::{self, Read}}` -> `std::fs`, `std::io`, `std::io::Read`). `self` resolves to `base` itself (the group's own module), and a rename (`Read as R`) resolves to the original name, matching what call sites actually reference. */
function expandRustUseGroup(base: string, inner: string): string[] {
  const results: string[] = []
  for (const part of splitTopLevelCommas(inner)) {
    const trimmed = part.trim()
    if (trimmed === '' || trimmed === 'self') {
      if (trimmed === 'self') results.push(base)
      continue
    }
    const nested = /^([\w:]+)::\{([\s\S]*)\}$/.exec(trimmed)
    if (nested) {
      results.push(...expandRustUseGroup(`${base}::${nested[1] ?? ''}`, nested[2] ?? ''))
      continue
    }
    const name = (trimmed.split(/\s+as\s+/)[0] ?? '').trim()
    if (name === '' || name === 'self') { results.push(base); continue }
    results.push(`${base}::${name}`)
  }
  return results
}

/** The import targets of `text` for `ext`'s language, one per import in source order, de-duplicated, and whether the generic line scan read it because the language has no reader of its own. */
function scanImports(text: string, ext: string): { found: string[]; generic: boolean } {
  const found: string[] = []
  let generic = false
  const push = (s: string | undefined): void => {
    const v = (s ?? '').trim()
    if (v !== '' && !found.includes(v)) found.push(v)
  }
  const e = readerExtension(ext.toLowerCase())
  const lines = text.split(/\r?\n/)

  if (['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.vue', '.svelte', '.astro'].includes(e)) {
    // A clause ends at a quote, a semicolon, an equals sign, a round bracket, a backtick or the next import or export word, so each start reads to the next statement and the whole scan costs the size of the file; `export const q = sql`... from "t"`` is no import. A comment inside the clause is stepped over whole, up to 64 of them and 2,000 characters each, because its own quotes and brackets end nothing.
    const fromRe = /(?:import|export)\b(?:(?!\b(?:import|export)\b|\/[/*])[^'"=;(`])*?(?:(?:\/\/[^\n]{0,2000}(?=\n|$)|\/\*(?:(?!\*\/)[\s\S]){0,2000}\*\/)(?:(?!\b(?:import|export)\b|\/[/*])[^'"=;(`])*?){0,64}?\bfrom\s*['"]([^'"]+)['"]/g
    const bareRe = /^\s*import\s*['"]([^'"]+)['"]/gm
    const reqRe = /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g
    const dynRe = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*(?:,[^)]{0,512})?\)/g
    const matches: Array<{ index: number; value: string }> = []
    let m: RegExpExecArray | null
    while ((m = fromRe.exec(text)) !== null) matches.push({ index: m.index, value: m[1] ?? '' })
    while ((m = bareRe.exec(text)) !== null) matches.push({ index: m.index, value: m[1] ?? '' })
    while ((m = reqRe.exec(text)) !== null) matches.push({ index: m.index, value: m[1] ?? '' })
    while ((m = dynRe.exec(text)) !== null) matches.push({ index: m.index, value: m[1] ?? '' })
    matches.sort((a, b) => a.index - b.index)
    for (const match of matches) push(match.value)
  } else if (e === '.py') {
    for (const line of lines) {
      const from = /^\s*from\s+([.\w]+)\s+import\b/.exec(line)
      if (from) { push(from[1]); continue }
      const imp = /^\s*import\s+(.+)$/.exec(line)
      if (imp) {
        const spec = (imp[1] ?? '').split('#')[0] ?? ''
        for (const part of spec.split(',')) push(part.trim().split(/\s+as\s+/)[0])
      }
    }
  } else if (e === '.go') {
    let inBlock = false
    for (const line of lines) {
      if (/^\s*import\s*\(/.test(line)) { inBlock = true; continue }
      if (inBlock) {
        if (/^\s*\)/.test(line)) { inBlock = false; continue }
        const m = /['"]([^'"]+)['"]/.exec(line)
        if (m) push(m[1])
        continue
      }
      const single = /^\s*import\s+(?:[\w.]+\s+)?['"]([^'"]+)['"]/.exec(line)
      if (single) push(single[1])
    }
  } else if (e === '.rs') {
    for (const line of joinRustUseGroups(lines)) {
      const groupM = /^\s*(?:pub(?:\([^)]*\))?\s+)?use\s+([\w:]+)::\{([\s\S]*)\}/.exec(line)
      if (groupM) {
        for (const t of expandRustUseGroup(groupM[1] ?? '', groupM[2] ?? '')) push(t)
        continue
      }
      const m = /^\s*(?:pub(?:\([^)]*\))?\s+)?use\s+([^;{]+)/.exec(line)
      if (m) push(m[1])
    }
  } else if (e === '.java') {
    for (const line of lines) {
      const m = /^\s*import\s+(?:static\s+)?([\w.*]+)\s*;/.exec(line)
      if (m) { push(m[1]); continue }
      const req = /^\s*requires\s+(?:transitive\s+|static\s+)*([\w.]+)\s*;/.exec(line)
      if (req) push(req[1])
    }
  } else if (e === '.rb' || e === '.rake') {
    for (const line of lines) {
      const m = /^\s*require(?:_relative)?\s+['"]([^'"]+)['"]/.exec(line)
      if (m) push(m[1])
    }
  } else if (e === '.cs') {
    for (const line of lines) {
      const m = /^\s*(?:global\s+)?using\s+(?:static\s+)?([\w.]+)\s*(?:=\s*([\w.<>,\s]+))?\s*;/.exec(line)
      if (m) push(m[2] ?? m[1])
    }
  } else if (e === '.php') {
    for (const line of lines) {
      const req = /^\s*(?:require|include)(?:_once)?\s*\(?\s*['"]([^'"]+)['"]/.exec(line)
      if (req) { push(req[1]); continue }
      const groupUse = /^\s*use\s+(?:function\s+|const\s+)?([\w\\]+)\\\{([^}]*)\}/.exec(line)
      if (groupUse) {
        const base = groupUse[1] ?? ''
        for (const part of (groupUse[2] ?? '').split(',')) {
          const trimmed = part.trim().replace(/^(?:function|const)\s+/, '')
          if (trimmed === '') continue
          const name = (trimmed.split(/\s+as\s+/)[0] ?? '').trim()
          if (name !== '') push(`${base}\\${name}`)
        }
        continue
      }
      const use = /^\s*use\s+(?:function\s+|const\s+)?([\w\\]+)(?:\s+as\s+\w+)?\s*;/.exec(line)
      if (use) push(use[1])
    }
  } else if (['.c', '.h', '.cpp', '.hpp', '.cc', '.cxx'].includes(e)) {
    for (const line of lines) {
      const m = /^\s*#\s*include\s+[<"]([^>"]+)[>"]/.exec(line)
      if (m) push(m[1])
    }
  } else if (['.sh', '.bash'].includes(e)) {
    for (const line of lines) {
      const m = /^\s*(?:source|\.)\s+['"]?([^\s'";]+)['"]?/.exec(line)
      if (m) push(m[1])
    }
  } else if (['.ps1', '.psm1'].includes(e)) {
    for (const line of lines) {
      const importMod = /^\s*Import-Module\s+(?:-Name\s+)?['"]?([^\s'";]+)/i.exec(line)
      if (importMod) { push(importMod[1]); continue }
      const usingMod = /^\s*using\s+module\s+['"]?([^\s'";]+)/i.exec(line)
      if (usingMod) { push(usingMod[1]); continue }
      const dotSource = /^\s*\.\s+['"]?([^\s'";]+\.psm?1)['"]?\s*$/i.exec(line)
      if (dotSource) push(dotSource[1])
    }
  } else if (e === '.mk') {
    for (const line of lines) {
      const m = /^ *(?:-include|sinclude|include)\s+(.+)$/.exec(line)
      if (m) {
        const targets = (m[1] ?? '').split('#')[0] ?? ''
        for (const target of targets.split(/\s+/)) push(target)
      }
    }
  } else if (e === '.zig') {
    for (const line of lines) {
      const re = /@import\s*\(\s*"([^"]+)"\s*\)/g
      let m: RegExpExecArray | null
      while ((m = re.exec(line)) !== null) push(m[1])
    }
  } else if (e === '.r') {
    for (const line of lines) {
      const re = /\b(?:library|require|source)\s*\(\s*["']?([A-Za-z0-9_./\\-]+)["']?/g
      let m: RegExpExecArray | null
      while ((m = re.exec(line)) !== null) push(m[1])
    }
  } else if (e === '.vb' || e === '.bas' || e === '.vbs') {
    for (const line of lines) {
      const m = /^\s*Imports\s+([^'<][^']*)/i.exec(line)
      if (!m) continue
      for (const clause of m[1]!.split(',')) {
        const c = clause.trim()
        if (c === '' || c.startsWith('<')) continue
        const alias = /^[A-Za-z_]\w*\s*=\s*([\w.]+(?:\(Of[^)]*\))?)/i.exec(c)
        push(alias ? alias[1] : (/^[\w.]+/.exec(c) ?? [undefined])[0])
      }
    }
  } else if (/^\.(?:cbl|cob|cpy|cobol)$/i.test(e)) {
    for (const imp of extractCobol(text, `imports${e}`).imports) push(imp.target)
  } else if (/^\.ns[pnsalgch]$/i.test(e)) {
    for (const imp of extractNatural(text, `imports${e}`).imports) push(imp.target)
  } else if (STATEMENT_ADAPTER_IMPORTS.has(e)) {
    for (const imp of STATEMENT_ADAPTER_IMPORTS.get(e)!(text, `imports${e}`).imports) push(imp.target)
  } else if (braceAdapterImportsFor(e, text) !== undefined) {
    for (const imp of braceAdapterImportsFor(e, text)!(text, `imports${e}`).imports) push(imp.target)
  } else if ((e === '.p' || e === '.w' || e === '.cls') && isAblSource(text)) {
    for (const imp of extractAbl(text, `imports${e}`).imports) push(imp.target)
  } else if (e === '.lua') {
    for (const line of lines) {
      const re = /\brequire\s*\(?\s*["']([^"']+)["']/g
      let m: RegExpExecArray | null
      while ((m = re.exec(line)) !== null) push(m[1])
    }
  } else if (['.scala', '.sc'].includes(e)) {
    for (const line of lines) {
      const stripped = line.trim()
      const braceM = /^import\s+([A-Za-z_][A-Za-z0-9_.]*)\.\{([^}]*)\}/.exec(stripped)
      if (braceM) {
        const base = braceM[1] ?? ''
        for (const sel of (braceM[2] ?? '').split(',')) {
          const original = sel.trim().split(/\s*=>\s*/)[0]?.trim() ?? ''
          if (original === '') continue
          push(original === '_' ? `${base}._` : `${base}.${original}`)
        }
        continue
      }
      const m = /^import\s+([A-Za-z_][A-Za-z0-9_.]*(?:\._)?)/.exec(stripped)
      if (m) push(m[1])
    }
  } else if (['.ex', '.exs'].includes(e)) {
    for (const line of lines) {
      const m = /^\s*(?:alias|import|require|use)\s+([A-Z][A-Za-z0-9_]*(?:\.[A-Z][A-Za-z0-9_]*)*)(?:\.\{([^}]*)\})?/.exec(line)
      if (m === null) continue
      const base = m[1] ?? ''
      const group = m[2]
      if (group !== undefined && group.trim() !== '') {
        for (const part of group.split(',')) push(`${base}.${part.trim()}`)
      } else {
        push(base)
      }
    }
  } else if (['.kt', '.kts'].includes(e)) {
    const re = /^import\s+([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*(?:\.\*)?)/
    for (const line of lines) {
      const m = re.exec(line.trim())
      if (m) push(m[1])
    }
  } else if (e === '.swift') {
    for (const line of lines) {
      const m = SWIFT_IMPORT_RE.exec(stripSwiftImportAttributes(line.trim()))
      if (m) push(m[1])
    }
  } else if (e === '.hs') {
    const re = /^import\s+(?:safe\s+)?(?:qualified\s+)?([A-Za-z_][A-Za-z0-9_.']*)/
    for (const line of lines) {
      const m = re.exec(line.trim())
      if (m) push(m[1])
    }
  } else if (['.tf', '.tfvars', '.hcl'].includes(e)) {
    for (const line of lines) {
      const m = /^\s*source\s*=\s*"([^"]+)"/.exec(line)
      if (m) push(m[1])
    }
  } else if (['.css', '.scss', '.sass', '.less'].includes(e)) {
    for (const line of lines) {
      const urlForm = /@import\s+url\(\s*['"]?([^'")]+)['"]?\s*\)/.exec(line)
      if (urlForm) { push(urlForm[1]); continue }
      if (/^\s*@import\b/.test(line)) {
        const re = /['"]([^'"]+)['"]/g
        let m: RegExpExecArray | null
        let any = false
        while ((m = re.exec(line)) !== null) { push(m[1]); any = true }
        if (any) continue
      }
      const useForward = /@(?:use|forward)\s+['"]([^'"]+)['"]/.exec(line)
      if (useForward) push(useForward[1])
    }
  } else if (['.graphql', '.gql'].includes(e)) {
    const re = /^[ \t]*#[ \t]*import\b(?:[^"'\n]*)?['"]([^'"]+)['"]/gm
    let m: RegExpExecArray | null
    while ((m = re.exec(text)) !== null) push(m[1])
  } else if (e === '.liquid') {
    const re = /{%-?\s*(?:include|render|section)\s+(['"])((?:(?!\1)[\s\S])+?)\1/gi
    let m: RegExpExecArray | null
    while ((m = re.exec(text)) !== null) push(m[2])
  } else {
    generic = true
    for (const line of lines) {
      const m = /(?<![A-Za-z0-9_])(?:import|require|use|#include)\s+['"<]?([^'">;]+)/.exec(line)
      if (m) push(m[1])
    }
  }
  return { found, generic }
}

/** Extract import/include module specifiers from source text, read by the reader for `ext`'s language, else by a generic line scan for `import`, `require`, `use` and `#include`. Deliberately index-independent: the symbol index stores no import rows for the tree-sitter languages, so a query-only `imports` returned nothing for TS/JS/Python and the rest. */
export function extractImports(text: string, ext: string): string[] {
  return scanImports(text, ext).found
}

/** {@link extractImports}'s dispatch key, derived from `filePath` rather than a bare `path.extname()` call: a `Makefile`/`GNUmakefile`/`BSDmakefile` (mirrors parser_types.ts's FILENAME_LANGUAGE basename map) has no real file extension, so `path.extname()` alone always yields `''` for it -- routing to extractImports' generic fallback, which requires a literal `#include` and never matches Make's own `include`/`-include`/`sinclude` directives. Maps such a basename to the synthetic `.mk` key extractImports' Makefile branch dispatches on; every other path falls through to its real `path.extname()`. */
export function importsExtensionFor(filePath: string): string {
  const ext = path.extname(filePath)
  if (ext === '' || FILENAME_LANGUAGE.has(path.basename(filePath).toLowerCase())) return basenameImportsExtension(detectLanguage(filePath)) ?? ext
  return ext
}

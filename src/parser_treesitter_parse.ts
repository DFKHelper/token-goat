/** The tree-sitter-only parse path: native binding and grammar loading, plus the call that turns source text into symbols and refs. Split from parser.ts so the hook start-up set does not load the indexer, the regex fallback or the index writer. */

import { createRequire } from 'node:module'
import * as path from 'node:path'

import { MAX_SYMBOLS_PER_FILE } from './constants.js'
import { blankCppMacros, extractCppSymbols, extractGoSymbols, extractJavaSymbols, extractPythonSymbols, extractRubySymbols, extractRustSymbols, extractTsJsSymbols } from './parser_treesitter.js'
import type { BlankedCpp } from './parser_treesitter.js'
import { extractRefs } from './parser_refs.js'
import { normalizeSourceText } from './source_text.js'
import { TREE_SITTER_LANGUAGES } from './parser_types.js'
import type { Language, RefEntry, SymbolEntry } from './parser_types.js'
import type * as SalesforceFrontend from './languages/salesforce_frontend.js'
import type { Grammar, TsNode, TsParser, TsParserCtor } from './parser_ts_types.js'

const _require = createRequire(import.meta.url)

export const REF_LANGUAGES: ReadonlySet<Language> = new Set<Language>([
  'typescript',
  'javascript',
  'python',
  'go',
  'rust',
  'java',
  'c',
  'cpp',
  'ruby',
  'csharp',
])

let _parserCtor: TsParserCtor | null | undefined
// Last error from loading the core `tree-sitter` binding, kept for `token-goat doctor` diagnostics.
let _parserCtorError: Error | null = null
// Test-only override for the core binding: `undefined` means "use the real lazy-loaded module", `null` or a constructor forces that value instead.
let _parserCtorOverride: TsParserCtor | null | undefined = undefined
// Test-only load error reported alongside a forced binding, so doctor's classification runs on a real captured error.
let _parserCtorErrorOverride: Error | null | undefined = undefined
const _grammarCache = new Map<string, Grammar | null>()
// Tree-sitter parsing is synchronous, so one native parser per resolved grammar can be reused safely on the current thread.
const _parserByGrammar = new Map<Grammar, TsParser>()

function loadParserCtor(): TsParserCtor | null {
  if (_parserCtorOverride !== undefined) return _parserCtorOverride
  if (_parserCtor !== undefined) return _parserCtor
  try {
    _parserCtor = _require('tree-sitter') as TsParserCtor
  } catch (e) {
    _parserCtor = null
    _parserCtorError = e instanceof Error ? e : new Error(String(e))
  }
  return _parserCtor
}

/** True when the core `tree-sitter` native binding is installed and requires cleanly. Without a `language` it is independent of any single grammar (see `isTreeSitterAvailable`), since a missing core binding disables every language at once. With a tree-sitter `language` it also needs that language's grammar, which is what the regex-fallback freshness gate asks: a row parsed while only the grammar was missing becomes stale the moment the grammar installs. */
export function treeSitterCoreAvailable(language?: string): boolean {
  if (language === undefined) return loadParserCtor() !== null
  return isTreeSitterAvailable(language as Language)
}

/** Last error from loading the core `tree-sitter` binding, for diagnostics (`token-goat doctor` style callers). `null` when never attempted, attempted successfully, or overridden for testing. */
export function treeSitterCoreLoadError(): Error | null {
  return _parserCtorErrorOverride !== undefined ? _parserCtorErrorOverride : _parserCtorError
}

/** Test-only: force `loadParserCtor()` (and therefore `treeSitterCoreAvailable()`/`isTreeSitterAvailable()`) to use `mod` instead of the real lazy-loaded binding. Pass `undefined` to restore the real resolution. */
export function setTreeSitterCoreForTesting(mod: TsParserCtor | null | undefined, loadError: Error | null = null): void {
  _parserCtorOverride = mod
  _parserCtorErrorOverride = mod === undefined ? undefined : loadError
  _parserByGrammar.clear()
}

// `.h` is inherently ambiguous between C and C++ (unlike `.hpp`, which is unambiguous cpp) -- the same extension is used for both languages. None of `class`, `namespace`, `template<`, `::`, or an access-specifier label (`public:`/`private:`/`protected:`) are valid C syntax, so any match is a strong, low-false-positive signal that a `.h` file is genuinely a C++ header. Used to route such files to the cpp grammar instead of the c grammar -- parsing C++-only syntax with tree-sitter-c still "succeeds" (error recovery doesn't throw) but produces ERROR nodes around it, silently dropping or mis-scoping symbols/refs, exactly the same failure mode `useTsx` below guards against.
const CPP_HEADER_SNIFF_RE = /\bclass\s+\w|\bnamespace\s+\w|\btemplate\s*<|::\s*\w|\b(?:public|private|protected)\s*:/

// `text` with every comment and string literal replaced by one space, in one linear pass; a block comment that never closes blanks the rest, and a string ends at its closing quote or its line end. A word such as "class" in a comment ("type/class unification") must not send a C header to the cpp grammar, which cannot read `API(type) name(args);` and then loses every function in the file.
function blankCommentsAndStrings(text: string): string {
  const n = text.length
  const out: string[] = []
  let keep = 0
  let i = 0
  while (i < n) {
    const c = text.charCodeAt(i)
    let end = i
    if (c === 47) {
      const d = text.charCodeAt(i + 1)
      if (d === 47) {
        const eol = text.indexOf('\n', i)
        end = eol < 0 ? n : eol
      } else if (d === 42) {
        const close = text.indexOf('*/', i + 2)
        end = close < 0 ? n : close + 2
      }
    } else if (c === 34 || c === 39) {
      let j = i + 1
      while (j < n) {
        const e = text.charCodeAt(j)
        if (e === 92) j += 2
        else if (e === c) { j++; break }
        else if (e === 10) break
        else j++
      }
      end = Math.min(j, n)
    }
    if (end > i) {
      out.push(text.slice(keep, i), ' ')
      keep = end
      i = end
    } else {
      i++
    }
  }
  out.push(text.slice(keep))
  return out.join('')
}

/** True for a `.h` file whose code (comments and strings aside) uses C++-only syntax. */
function isCppHeader(lang: Language, filePath: string | undefined, content: string | undefined): boolean {
  return (
    lang === 'c' &&
    filePath !== undefined &&
    path.extname(filePath).toLowerCase() === '.h' &&
    content !== undefined &&
    CPP_HEADER_SNIFF_RE.test(blankCommentsAndStrings(content))
  )
}

// Error sites in a tree, found iteratively so a deep tree cannot overflow the stack: an ERROR node, or a node with an error inside it and no named child that holds it (a MISSING token sits there). A tree whose only fault is a MISSING token still counts one.
function errorSites(root: TsNode): TsNode[] {
  const sites: TsNode[] = []
  const stack: TsNode[] = [root]
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (!(node.hasError ?? node.type === 'ERROR')) continue
    let inner = false
    for (const child of node.namedChildren) {
      if (child.hasError ?? child.type === 'ERROR') {
        inner = true
        stack.push(child)
      }
    }
    if (node.type === 'ERROR' || !inner) sites.push(node)
  }
  return sites
}

function countErrorNodes(root: TsNode): number {
  return errorSites(root).length
}

// Symbols the C/C++ tree lost inside a blanked else branch: those the first tree read without error, kept when the kept tree has no symbol of the same name and line.
function elseBranchSymbols(firstRoot: TsNode, kept: SymbolEntry[], blanked: BlankedCpp, filePath: string, content: string): SymbolEntry[] {
  if (blanked.elseLines.length === 0) return []
  const bad = errorSites(firstRoot).map((n) => [n.startPosition.row + 1, n.endPosition.row + 1] as const)
  const have = new Set(kept.map((x) => x.name + '@' + x.lineStart))
  const out: SymbolEntry[] = []
  for (const sym of extractCppSymbols(firstRoot, filePath, content.split(/\r?\n/), content)) {
    if (have.has(sym.name + '@' + sym.lineStart)) continue
    if (!blanked.elseLines.some(([lo, hi]) => sym.lineStart >= lo && sym.lineStart <= hi)) continue
    if (bad.some(([lo, hi]) => sym.lineStart <= hi && sym.lineEnd >= lo)) continue
    out.push(sym)
  }
  return out
}

// References the C/C++ tree lost inside a blanked else branch: those the first tree read outside every error site, kept once each when the kept tree has none of the same name, line and context.
function elseBranchRefs(firstRoot: TsNode, kept: RefEntry[], blanked: BlankedCpp, filePath: string, language: Language): RefEntry[] {
  if (blanked.elseLines.length === 0) return []
  const bad = errorSites(firstRoot).map((n) => [n.startPosition.row + 1, n.endPosition.row + 1] as const)
  const have = new Set(kept.map((x) => `${x.name}\0${x.line}\0${x.context}`))
  const out: RefEntry[] = []
  for (const ref of extractRefs(firstRoot, filePath, language)) {
    const key = `${ref.name}\0${ref.line}\0${ref.context}`
    if (have.has(key)) continue
    if (!blanked.elseLines.some(([lo, hi]) => ref.line >= lo && ref.line <= hi)) continue
    if (bad.some(([lo, hi]) => ref.line >= lo && ref.line <= hi)) continue
    have.add(key)
    out.push(ref)
  }
  return out
}

function loadGrammar(lang: Language, filePath?: string, useCppHeader = false): Grammar | null {
  const useTsx = lang === 'typescript' && filePath !== undefined && path.extname(filePath).toLowerCase() === '.tsx'
  const cacheKey = useTsx ? 'typescript:tsx' : useCppHeader ? 'c:cpp-header' : lang
  const cached = _grammarCache.get(cacheKey)
  if (cached !== undefined) return cached

  let grammar: Grammar | null = null
  try {
    if (lang === 'typescript') {
      const mod = _require('tree-sitter-typescript') as { typescript: Grammar; tsx: Grammar }
      grammar = useTsx ? mod.tsx : mod.typescript
    } else if (lang === 'javascript') {
      grammar = _require('tree-sitter-javascript') as Grammar
    } else if (lang === 'python') {
      grammar = _require('tree-sitter-python') as Grammar
    } else if (lang === 'go') {
      grammar = _require('tree-sitter-go') as Grammar
    } else if (lang === 'rust') {
      grammar = _require('tree-sitter-rust') as Grammar
    } else if (lang === 'ruby') {
      grammar = _require('tree-sitter-ruby') as Grammar
    } else if (lang === 'java') {
      grammar = _require('tree-sitter-java') as Grammar
    } else if (lang === 'c') {
      grammar = useCppHeader ? (_require('tree-sitter-cpp') as Grammar) : (_require('tree-sitter-c') as Grammar)
    } else if (lang === 'cpp') {
      grammar = _require('tree-sitter-cpp') as Grammar
    }
  } catch {
    grammar = null
  }

  _grammarCache.set(cacheKey, grammar)
  return grammar
}

/** Is tree-sitter (binding + grammar) available for `lang`? Returns `false` rather than throwing when the native binding or a grammar package is missing, so callers can branch to the regex fallback. Languages without a bundled grammar (markdown, json, yaml, toml, css, dockerfile, bash, unknown) are always `false`. */
export function isTreeSitterAvailable(lang: Language): boolean {
  if (!TREE_SITTER_LANGUAGES.includes(lang)) return false
  return loadParserCtor() !== null && loadGrammar(lang) !== null
}

/** Symbols + refs extracted from one file's content. */
export interface ParseContentResult {
  readonly symbols: SymbolEntry[]
  readonly refs: RefEntry[]
}

export function isLwcFile(filePath: string, extension: '.js' | '.html'): boolean {
  const normalized = filePath.replace(/\\/g, '/')
  return /\/lwc\/[^/]+\/[^/]+$/i.test(normalized) && normalized.toLowerCase().endsWith(extension)
}

export function mergeParseResults(...results: readonly ParseContentResult[]): ParseContentResult {
  const symbols: SymbolEntry[] = []
  const refs: RefEntry[] = []
  const seenSymbols = new Set<string>()
  const seenRefs = new Set<string>()
  for (const result of results) {
    for (const entry of result.symbols) {
      const key = `${entry.filePath}\0${entry.name}\0${entry.kind}\0${entry.lineStart}`
      if (seenSymbols.has(key)) continue
      seenSymbols.add(key)
      symbols.push(entry)
    }
    for (const entry of result.refs) {
      const key = `${entry.filePath}\0${entry.name}\0${entry.line}\0${entry.col}`
      if (seenRefs.has(key)) continue
      seenRefs.add(key)
      refs.push(entry)
    }
  }
  return { symbols, refs }
}

/** The tree-sitter half of {@link parseContent}, split out so a caller that must never be handed the regex fallback can ask for tree-sitter alone. `null` means tree-sitter did not produce this file's symbols: no grammar or no parser constructor for the language, or the parse threw. It never means "this file has no symbols", which is the empty array. {@link parseSourceSymbolsTreeSitterOnly} is the caller that needs that distinction, while {@link parseContent} itself reads null as "fall through to the regex pass", exactly as it did when this block was inline. */
export function parseWithTreeSitter(content: string, filePath: string, language: Language): ParseContentResult | null {
  if (!TREE_SITTER_LANGUAGES.includes(language)) return null
  let grammar: Grammar | null = null
  let parser: TsParser | undefined
  try {
    const Ctor = loadParserCtor()
    if (Ctor === null) return null
    const cppHeader = isCppHeader(language, filePath, content)
    grammar = loadGrammar(language, filePath, cppHeader)
    if (grammar === null) return null
    const parserFor = (g: Grammar): TsParser => {
      let p = _parserByGrammar.get(g)
      if (p === undefined) {
        p = new Ctor()
        p.setLanguage(g)
        _parserByGrammar.set(g, p)
      }
      return p
    }
    parser = parserFor(grammar)
    let root = parser.parse(content).rootNode
    let usedGrammar: Grammar = grammar
    // A header that passed the C++ test may still be C that the cpp grammar cannot read: parse it with the C grammar as well, only after an error so a clean file is parsed once, and keep the tree with fewer errors (C++ on a tie).
    if (cppHeader) {
      const cppErrors = countErrorNodes(root)
      if (cppErrors > 0) {
        const cGrammar = loadGrammar('c', filePath)
        if (cGrammar !== null) {
          const cRoot = parserFor(cGrammar).parse(content).rootNode
          if (countErrorNodes(cRoot) < cppErrors) {
            root = cRoot
            usedGrammar = cGrammar
          }
        }
      }
    }
    // C and C++ text with an error left is parsed once more with macros and conditional lines blanked (same length, same line breaks); the tree with fewer errors wins, the first on a tie. Names, lines and bodies still come from the original text. A header is parsed at most three times in all, any other C or C++ file at most twice.
    let blanked: BlankedCpp | null = null
    const firstRoot = root
    if ((language === 'c' || language === 'cpp') && (root.hasError ?? countErrorNodes(root) > 0)) {
      blanked = blankCppMacros(content)
      if (blanked !== null) {
        const second = parserFor(usedGrammar).parse(blanked.text).rootNode
        if (countErrorNodes(second) < countErrorNodes(root)) root = second
        else blanked = null
      }
    }
    let symbols: SymbolEntry[]
    if (language === 'python') {
      symbols = extractPythonSymbols(root, filePath)
    } else if (language === 'go') {
      symbols = extractGoSymbols(root, filePath, content.split(/\r?\n/))
    } else if (language === 'rust') {
      symbols = extractRustSymbols(root, filePath, content.split(/\r?\n/))
    } else if (language === 'ruby') {
      symbols = extractRubySymbols(root, filePath, content.split(/\r?\n/))
    } else if (language === 'java') {
      symbols = extractJavaSymbols(root, filePath, content.split(/\r?\n/))
    } else if (language === 'cpp' || language === 'c') {
      symbols = extractCppSymbols(root, filePath, content.split(/\r?\n/), content)
      if (blanked !== null && root !== firstRoot) {
        const extra = elseBranchSymbols(firstRoot, symbols, blanked, filePath, content)
        if (extra.length > 0) symbols = [...symbols, ...extra].sort((x, y) => x.lineStart - y.lineStart)
      }
    } else {
      symbols = extractTsJsSymbols(root, filePath, content.split(/\r?\n/))
    }
    let refs = REF_LANGUAGES.has(language) ? extractRefs(root, filePath, language) : []
    if (blanked !== null && root !== firstRoot && REF_LANGUAGES.has(language)) {
      const extraRefs = elseBranchRefs(firstRoot, refs, blanked, filePath, language)
      if (extraRefs.length > 0) refs = [...refs, ...extraRefs].sort((x, y) => x.line - y.line || x.col - y.col)
    }
    const parsed = { symbols, refs }
    return language === 'javascript' && isLwcFile(filePath, '.js')
      ? mergeParseResults(parsed, salesforceFrontend().extractLwcJavaScript(content, filePath))
      : parsed
  } catch {
    // Parser threw on this input: the caller decides whether a regex pass is an acceptable substitute for what it could not produce.
    if (grammar !== null && parser !== undefined) _parserByGrammar.delete(grammar)
    return null
  }
}

/** The one place a file's symbol rows are bounded, so every extractor (tree-sitter, structured and regex) stops at {@link MAX_SYMBOLS_PER_FILE}; the first rows in file order stay, and refs are passed on untouched. */
export function boundSymbols(symbols: SymbolEntry[]): SymbolEntry[] {
  return symbols.length > MAX_SYMBOLS_PER_FILE ? symbols.slice(0, MAX_SYMBOLS_PER_FILE) : symbols
}

/** Symbols for one file's content from tree-sitter and nothing else, or `null` when tree-sitter could not supply them. This exists for the post-read source-skeleton fold in hooks_read.ts, which composes what the model reads out of the symbols returned here. A regex fallback would be wrong there in a way it is not wrong for the index: `extractWithRegex` finds 40-57% of what tree-sitter finds on the same files (measured: 9 against 21, 33 against 82, 48 against 85), and a skeleton built from a partial symbol list omits declarations with nothing in the output to signal the omission. An incomplete map is worse than no map, so that caller delivers the file whole on `null`. Takes content rather than a path on purpose: the fold runs on the FIRST read of a file the indexer may never have touched, and the bytes it has to describe are the ones the harness just delivered, not whatever is on disk now. */
export function parseSourceSymbolsTreeSitterOnly(content: string, filePath: string, language: Language): SymbolEntry[] | null {
  // The same normalization parseContent does, for the same reason: a BOM would shift every tree-sitter offset by one, and a lone CR would put every symbol on line 1.
  const parsed = parseWithTreeSitter(normalizeSourceText(content), filePath, language)
  return parsed === null ? null : boundSymbols(parsed.symbols)
}

// In the global symbol registry so a module reset (vi.resetModules) or a second copy of this module in one process still finds the adapters loaded.
export const SALESFORCE_FRONTEND_SLOT = Symbol.for('token-goat.salesforce-frontend')
export const salesforceSlot = globalThis as unknown as Record<symbol, typeof SalesforceFrontend | undefined>
// The Salesforce LWC/Aura extractors load with the regex adapters, so the hook path never compiles them.
export function salesforceFrontend(): typeof SalesforceFrontend {
  const loaded = salesforceSlot[SALESFORCE_FRONTEND_SLOT]
  if (loaded === undefined) throw new Error('token-goat: the Salesforce frontend adapters are not loaded; await loadRegexExtractors() before parsing')
  return loaded
}

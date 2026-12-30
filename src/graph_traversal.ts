/** Core graph traversal, scope analysis, and cycle detection primitives. Implements pure and DB-backed graph helpers: enclosingSymbol, looksLikeTypeClass, walkCallChainNodes, isDeadSymbol, resolveCallers, ancestry dispatch resolution, symbol kind classifications, and Tarjan SCC cycle detection. */

import { globalDbPath } from './constants.js'
import { getReadDb } from './db.js'
import { defaultImportRefsFor, mergeDefaultImportRefs } from './default_import_refs.js'
import { querySymbols, queryRefs, queryRefsByContext } from './index_reader.js'
import { ownProjectScope } from './nested_worktrees.js'
import { normalizePath } from './paths.js'
import { resolveProjectRoot } from './project.js'
import { findSpecSeparator, readFileText } from './read_commands.js'
import { dropDeniedRows } from './read_deny.js'
import { pathEqClause as pathEq } from './sql_path.js'
import { foldPath } from './util.js'
import { resolveQualifiedSpec, type SymbolResolution } from './read_spec.js'
import { isTsPath, resolveTypedRefs, resolveTypedRefsBatch, type ResolveTypedRefsInput, type TypedRefsSession, type TypedSetAside } from './ts_refs.js'
import { UNBOUNDED_QUERY_LIMIT } from './query_limits.js'
import { buildContextWindow } from './util_context.js'
import { detectLanguage, type SymbolEntry, type RefEntry } from './parser_types.js'
import { languagesInteroperate } from './language_specs.js'

// ---- helpers ----------------------------------------------------------------

/** Reference-query cap shared by every {@link queryRefs} call in code graph traversal (existence checks, caller resolution, dead-symbol detection) -- keeping this as one constant instead of a hardcoded 500 at each site means a future cap change can't miss a site and silently reintroduce the "existence check stops too early" bug this value was raised to fix. */
export const DEFAULT_REF_QUERY_LIMIT = 500

/** Symbol-query cap for "every symbol in one file" lookups. A single filePath already narrows the query to one file with no other predicate to combine against, so any finite cap here is a silent truncation waiting to happen rather than a real bound: a file indexed with more than 10000 symbols (e.g. a generated file with one const per data row) had its tail dropped, and every enclosingSymbol lookup on a line past the cut returned null instead of the real symbol, misreporting callers/impact rows as "(module scope)" and letting runTestFor/find --symbol report false negatives. Set to the same unbounded sentinel as UNBOUNDED_REF_LIMIT below (SQLite: LIMIT -1 is unlimited) rather than a bigger finite number, since there is no size at which "every symbol in one file" stops needing to mean literally every symbol. */
export const ALL_SYMBOLS_IN_FILE_LIMIT = UNBOUNDED_QUERY_LIMIT

/** SQLite: `LIMIT -1` (even as a bound parameter) means unbounded. */
export const UNBOUNDED_REF_LIMIT = UNBOUNDED_QUERY_LIMIT

// ---- pure helpers (exported for unit tests) ---------------------------------

/** Return the innermost symbol whose [lineStart, lineEnd] contains `line`, or null. Innermost is the one with the largest lineStart among all containing symbols. */
export function enclosingSymbol(symbols: SymbolEntry[], line: number): SymbolEntry | null {
  let best: SymbolEntry | null = null
  for (const s of symbols) {
    if (s.lineStart <= line && line <= s.lineEnd) {
      if (best === null || s.lineStart > best.lineStart) best = s
    }
  }
  return best
}

/** Return the innermost class-or-function symbol containing `line`, or null. */
export function enclosingNamedScope(symbols: SymbolEntry[], line: number): SymbolEntry | null {
  let best: SymbolEntry | null = null
  for (const s of symbols) {
    if ((s.kind === 'class' || s.kind === 'function') && s.lineStart <= line && line <= s.lineEnd) {
      if (best === null || s.lineStart > best.lineStart) best = s
    }
  }
  return best
}

/** Return true when a class body matches Python type-container patterns (BaseModel, TypedDict, Protocol, or @dataclass). */
export function looksLikeTypeClass(body: string): boolean {
  return (
    /\bBaseModel\b/.test(body) ||
    /\bTypedDict\b/.test(body) ||
    /\bProtocol\b/.test(body) ||
    /@dataclass\b/.test(body)
  )
}

/** Caller function signature for the BFS helper. Receives a symbol name, returns the names of its direct callers. */
export type CallersOfFn = (name: string) => string[]

/** A step of a call chain that is told apart from other steps of the same name: `key` is its identity, `label` is what a chain prints for it. */
export interface ChainNode {
  key: string
  label: string
}

export interface CallChainWalkLimits {
  /** Most chains to keep; the walk stops as soon as one more than this has been found. */
  top?: number
  /** Chains it returns false for (given as labels) are counted in `dropped` and neither kept nor counted against `top`. */
  keep?: (chain: string[]) => boolean
}

export interface CallChainWalk {
  chains: string[][]
  /** Chains `keep` refused before the walk ended. */
  dropped: number
  /** True when the walk stopped at `top`: more kept chains exist, and how many is not known. */
  truncated: boolean
}

/** BFS over the caller relation from `start`, with steps told apart by `key` rather than by their printed `label`, so two same-named functions in different files are two steps. Chains are returned as labels. Cycle-safe: a cycle inserts a `(cycle:label)` sentinel and stops that branch. Depth is bounded by `maxDepth` hops from the start node. Once `limits.top` chains are kept it finds one more to know there are more, then stops, so a name with tens of thousands of callers costs about `top` lookups, not one per caller. */
export function walkCallChainNodes<T extends ChainNode>(start: T, callersOf: (node: T) => T[], maxDepth: number, limits: CallChainWalkLimits = {}): CallChainWalk {
  if (maxDepth <= 0) return { chains: [[start.label]], dropped: 0, truncated: false }
  const complete: string[][] = []
  let dropped = 0
  let truncated = false
  const finish = (chain: string[]): boolean => {
    if (limits.keep !== undefined && !limits.keep(chain)) {
      dropped += 1
      return false
    }
    complete.push(chain)
    if (limits.top !== undefined && complete.length > limits.top) {
      complete.pop()
      truncated = true
      return true
    }
    return false
  }
  const queue: Array<{ nodes: T[]; labels: string[] }> = [{ nodes: [start], labels: [start.label] }]
  const globalVisited = new Set<string>([start.key])

  walk: while (queue.length > 0) {
    const chain = queue.shift()
    if (chain === undefined) break
    const tip = chain.nodes[chain.nodes.length - 1]
    if (tip === undefined) continue
    const callers = callersOf(tip)
    if (callers.length === 0) {
      if (finish(chain.labels)) break
      continue
    }
    if (chain.nodes.length > maxDepth) {
      if (finish([...chain.labels, '(depth-limit)'])) break
      continue
    }
    let expanded = false
    for (const caller of callers) {
      if (chain.nodes.some((n) => n.key === caller.key)) {
        expanded = true
        if (finish([...chain.labels, `(cycle:${caller.label})`])) break walk
        continue
      }
      if (globalVisited.has(caller.key)) {
        expanded = true
        if (finish([...chain.labels, `(visited:${caller.label})`])) break walk
        continue
      }
      globalVisited.add(caller.key)
      queue.push({ nodes: [...chain.nodes, caller], labels: [...chain.labels, caller.label] })
      expanded = true
    }
    if (!expanded && finish(chain.labels)) break
  }
  return { chains: complete, dropped, truncated }
}

/** {@link walkCallChainNodes} over bare names, uncapped: a step is its name. */
export function bfsCallChains(start: string, callersOf: CallersOfFn, maxDepth: number): string[][] {
  const node = (name: string): ChainNode => ({ key: name, label: name })
  return walkCallChainNodes(node(start), (n) => callersOf(n.label).map(node), maxDepth).chains
}

/** Well-known entry-point names excluded from dead-symbol analysis. */
export const ENTRY_NAMES: ReadonlySet<string> = new Set([
  'main', 'default', 'index', '__init__', '__main__', 'setup', 'run', 'handler', 'constructor',
])

// An operator (`operator+`, `operator int`), a destructor or finalizer (`~Foo`) and an indexer (`this[]`) run from syntax, a `+`, a cast, scope exit or `a[i]`, so no call site ever names them and a name-based ref count of zero says nothing about whether they are used.
const SYNTAX_INVOKED_NAME = /^(?:operator(?:\s|[^\w\s])|~|this\[)/

/** True for a member the language invokes through syntax rather than by name, which ref-based dead and coverage analysis cannot assess. */
export function isSyntaxInvokedName(name: string): boolean {
  return SYNTAX_INVOKED_NAME.test(name)
}

// Go's test runner calls `Test*`, `Benchmark*`, `Fuzz*` and `Example*` functions of a `_test.go` file by name, and `TestMain` too; the rule is that the character after the prefix is not a lower-case letter, so `TestFoo`, `Test_foo` and `Test1` run and `Testify` does not.
const GO_TEST_RUNNER_NAME = /^(?:Test|Benchmark|Fuzz|Example)(?![\p{Ll}])/u

/** True for a function the Go test runner starts by name, which no call site ever names. */
export function isGoTestRunnerEntry(name: string, kind: string, filePath: string): boolean {
  return kind === 'function' && filePath.endsWith('_test.go') && GO_TEST_RUNNER_NAME.test(name)
}

/** Return true when a symbol with the given name and reference count is dead. */
export function isDeadSymbol(name: string, refCount: number): boolean {
  if (ENTRY_NAMES.has(name) || isSyntaxInvokedName(name)) return false
  return refCount === 0
}

// ---- file cache helper used by multiple commands ----------------------------

/** Splits a `token-goat callers/call-chain/impact` positional argument into the bare symbol name to query plus, when a `::`-prefixed file was given, the raw file text. */
export function parseGraphSymbolSpec(spec: string): { name: string; file?: string } {
  const colonIdx = findSpecSeparator(spec)
  if (colonIdx === -1) return { name: spec }
  return { name: spec.slice(colonIdx + 2), file: spec.slice(0, colonIdx) }
}

/** Like parseGraphSymbolSpec, but a qualified `file::Parent.method` spec is resolved through the same candidate lookup `read` uses, so the name to query is the method's own name and `def` is the one definition it names. A spec that resolves to nothing, or to several, keeps the raw name so each command's own not-found/ambiguity message still fires. */
export function resolveGraphSpec(spec: string, rootDir: string): { name: string; file?: string; def?: SymbolEntry; ambiguous?: Extract<SymbolResolution, { kind: 'ambiguous' }> } {
  const parsed = parseGraphSymbolSpec(spec)
  if (parsed.file === undefined || !parsed.name.includes('.')) return parsed
  const resolution = resolveQualifiedSpec(spec, rootDir)
  if (resolution?.kind === 'ok') return { name: resolution.entry.name, file: parsed.file, def: resolution.entry }
  // An overloaded `Class.method` is a real symbol with several definitions; the commands print the same pick-one list `read` does rather than a not-found for a literal dotted name.
  if (resolution?.kind === 'ambiguous') return { ...parsed, ambiguous: resolution }
  return parsed
}

/** The references that bind to `def` according to the type checker (TypeScript only), or null when it cannot tell: no definition, a non-TypeScript file, the compiler unavailable, or a resolution failure. The one typed tier `refs --callers`, `callers`, `brief` and `impact` all share. */
export function typedRefsForDef(refs: RefEntry[], def: SymbolEntry | undefined, setAside?: TypedSetAside): RefEntry[] | null {
  if (def === undefined || refs.length === 0 || !isTsPath(def.filePath)) return null
  try {
    return resolveTypedRefs(typedInput(refs, def), setAside)
  } catch {
    return null
  }
}

function typedInput(refs: RefEntry[], def: SymbolEntry): ResolveTypedRefsInput {
  return { defFile: def.filePath, defLineStart: def.lineStart, defLineEnd: def.lineEnd, symbolName: def.name, candidates: refs }
}

/** {@link typedRefsForDef} for many definitions, sharing one compiler program across them so a whole-project scan does not build one per symbol. Returns one entry per item, in order. */
export function typedRefsForDefs(items: ReadonlyArray<{ refs: RefEntry[]; def: SymbolEntry }>, setAside?: TypedSetAside): Array<RefEntry[] | null> {
  try {
    return resolveTypedRefsBatch(items.map(({ refs, def }) => typedInput(refs, def)), setAside)
  } catch {
    return items.map(() => null)
  }
}

/** Narrows name-matched references to the ones that bind to `def` when the type checker can tell (TypeScript only); otherwise returns them unchanged, since the refs table is keyed by name alone. */
export function narrowRefsToDef(refs: RefEntry[], def: SymbolEntry | undefined, setAside?: TypedSetAside): RefEntry[] {
  return typedRefsForDef(refs, def, setAside) ?? refs
}

/** How many of the set-aside rows the name rules set aside; the rest were the type checker's. */
export type SetAsideDetail = Pick<TypedSetAside, 'sameFile' | 'language'>

/** The stderr note that refs, callers, brief, impact and dead print for rows set aside, with the reason for each group. */
export function setAsideNotice(rows: number, subject: string, detail: SetAsideDetail = {}): string {
  const sameFile = detail.sameFile ?? 0
  const language = detail.language ?? 0
  const typed = rows - sameFile - language
  const noun = rows === 1 ? 'reference row' : 'reference rows'
  const typedWhy = "the type checker binds each call to another declaration of the same name (a different class's method, or a super.<name> call, which runs the ancestor's body)"
  if (sameFile === 0 && language === 0) return `${rows} ${noun} set aside for ${subject}: ${typedWhy}.`
  const parts: string[] = []
  if (typed > 0) parts.push(`${typed} because ${typedWhy}`)
  if (sameFile > 0) parts.push(`${sameFile} because the calling file defines its own symbol of that name`)
  if (language > 0) parts.push(`${language} because the calling language cannot call this definition`)
  return `${rows} ${noun} set aside for ${subject}: ${parts.join('; ')}.`
}

/** The --json field for set-aside rows: absent when none were set aside, so an unchanged answer keeps its shape. */
export function setAsideJson(setAside: TypedSetAside): { setAside?: { rows: number; typed: number; sameFile: number; language: number }; nameOnly?: { files: number } } {
  const nameOnly = setAside.nameOnly !== undefined && setAside.nameOnly > 0 ? { nameOnly: { files: setAside.nameOnly } } : {}
  if (setAside.rows <= 0) return nameOnly
  const sameFile = setAside.sameFile ?? 0
  const language = setAside.language ?? 0
  return { setAside: { rows: setAside.rows, typed: setAside.rows - sameFile - language, sameFile, language }, ...nameOnly }
}

/** The stderr line for a name matched in more files than the type check handles: empty when the check ran, else says the rows are name matches only and which narrower command to run. */
export function nameOnlyNotice(detail: TypedSetAside | undefined, subject: string): string {
  const files = detail?.nameOnly ?? 0
  if (files <= 0) return ''
  return `The callers of ${subject} are name matches only: the name occurs in ${files} files and the type check did not cover them, so a call of another symbol of that name may be listed. Narrow it with the same command and --exclude-tests or --grep <text>.`
}

export function buildFileSymCache(): (fp: string) => SymbolEntry[] {
  const cache = new Map<string, SymbolEntry[]>()
  return (fp: string): SymbolEntry[] => {
    let syms = cache.get(fp)
    if (syms === undefined) {
      syms = querySymbols({ filePath: fp, limit: ALL_SYMBOLS_IN_FILE_LIMIT }, undefined)
      cache.set(fp, syms)
    }
    return syms
  }
}

export interface CallerEntry {
  caller: string
  kind: string
  file: string
  line: number
}

/** A bounded, ordered caller lookup over the indexed caller/callee matrix. */
export function scanCallGraphCallers(
  opts: {
    name: string
    filePath?: string
    limit?: number
    rootDir?: string
  },
  dbPath: string = globalDbPath(),
): CallerEntry[] {
  const where: string[] = ['r.name = ?']
  const params: (string | number)[] = [opts.name]
  if (opts.filePath !== undefined) {
    where.push(pathEq('r.file_path'))
    params.push(foldPath(normalizePath(opts.filePath)))
  }
  if (opts.rootDir !== undefined) {
    const scope = ownProjectScope('r.file_path', normalizePath(opts.rootDir))
    where.push(scope.clause)
    params.push(...scope.params)
  }
  const limit = opts.limit ?? DEFAULT_REF_QUERY_LIMIT
  const sql = `
    SELECT
      COALESCE(caller_symbol.name, '(module scope)') AS caller,
      COALESCE(caller_symbol.kind, '') AS kind,
      r.file_path AS file,
      r.line AS line
    FROM refs AS r
    LEFT JOIN symbols AS caller_symbol ON caller_symbol.id = COALESCE(
      (
        SELECT scoped_symbol.id
        FROM symbols AS scoped_symbol
        WHERE TG_LOWER(scoped_symbol.file_path) = TG_LOWER(r.file_path)
          AND scoped_symbol.name = r.context
          AND scoped_symbol.line_start <= r.line
          AND scoped_symbol.line_end >= r.line
        ORDER BY scoped_symbol.line_start DESC, scoped_symbol.id ASC
        LIMIT 1
      ),
      (
        SELECT enclosing_symbol.id
        FROM symbols AS enclosing_symbol
        WHERE TG_LOWER(enclosing_symbol.file_path) = TG_LOWER(r.file_path)
          AND enclosing_symbol.line_start <= r.line
          AND enclosing_symbol.line_end >= r.line
        ORDER BY enclosing_symbol.line_start DESC, enclosing_symbol.id ASC
        LIMIT 1
      )
    )
    WHERE ${where.join(' AND ')}
    ORDER BY r.file_path, r.line, r.col, r.context, r.id
    LIMIT ?
  `
  const db = getReadDb(dbPath)
  return db.prepare(sql).all(...params, limit) as CallerEntry[]
}

/** The callers the read rules let through: the scan's rows without those of a denied file. */
export function queryCallGraphCallers(opts: Parameters<typeof scanCallGraphCallers>[0], dbPath: string = globalDbPath()): CallerEntry[] {
  return dropDeniedRows(scanCallGraphCallers(opts, dbPath), (c) => c.file)
}

/** True when `fp` has its own symbol definition named `name`. */
export function fileDefinesName(fp: string, name: string, getSyms: (fp: string) => SymbolEntry[]): boolean {
  return getSyms(fp).some((s) => s.name === name)
}

/** A require or import binding, or a prototype with no body: it names the symbol without defining a second one, so a call in its file may still be a call of the definition. */
function bindsWithoutDefining(s: SymbolEntry): boolean {
  const body = s.body.trim()
  if (s.kind !== 'function' && s.kind !== 'method' && s.kind !== 'class') {
    const first = body.split('\n', 1)[0] ?? ''
    return /^(?:export\s+)?(?:const|let|var)\b[^=]*=\s*(?:await\s+)?require\s*\(|^import\b/.test(first)
  }
  return s.kind !== 'class' && body.endsWith(';') && !body.includes('{')
}

/** For each line, whether an `impl` or `trait` block covers it: one pass over the file's symbols, so asking per method stays linear. */
function implCoverage(syms: readonly SymbolEntry[]): (line: number) => boolean {
  const blocks = syms.filter((s) => s.kind === 'impl' || s.kind === 'trait')
  if (blocks.length === 0) return () => false
  let last = 0
  for (const b of blocks) last = Math.max(last, b.lineEnd + 1)
  const delta = new Int32Array(last + 2)
  for (const b of blocks) {
    delta[b.lineStart] = (delta[b.lineStart] ?? 0) + 1
    delta[b.lineEnd + 1] = (delta[b.lineEnd + 1] ?? 0) - 1
  }
  const covered = new Uint8Array(last + 2)
  let run = 0
  for (let i = 0; i <= last; i++) {
    run += delta[i] ?? 0
    covered[i] = run > 0 ? 1 : 0
  }
  return (line) => line >= 0 && line <= last && covered[line] === 1
}

/** True when the call at `col` of `text` is a `.name` member access: such a call runs a method, never a free function of that name. The column is where the call expression starts, so a receiver comes first. A line that cannot be read or does not show the name is not proof, so it returns false. */
function isMemberCallAt(text: string | undefined, col: number, name: string): boolean {
  if (text === undefined || col < 0) return false
  const tail = text.slice(col)
  let from = 0
  for (;;) {
    const at = tail.indexOf(name, from)
    if (at === -1) return false
    from = at + name.length
    if (/[A-Za-z0-9_]/.test(tail.charAt(at + name.length)) || (at > 0 && /[A-Za-z0-9_]/.test(tail.charAt(at - 1)))) continue
    return at > 0 && tail.charAt(at - 1) === '.'
  }
}

/** The text of every line of `fp`, by 1-based line number, read once; empty when it cannot be read. */
function sourceLines(fp: string): Map<number, string> {
  const out = new Map<number, string>()
  for (const l of buildContextWindow(fp, 1, Number.MAX_SAFE_INTEGER) ?? []) out.set(l.line, l.text)
  return out
}

type FileVerdict = 'defines' | 'binds' | 'members-only'

/** How a ref's file relates to `name`: it has a real definition of its own, only bindings of it, or (Rust) only methods of its own types, which a bare call cannot reach. */
function verdictForFile(fp: string, name: string, getSyms: (fp: string) => SymbolEntry[]): FileVerdict | undefined {
  const all = getSyms(fp)
  const same = all.filter((s) => s.name === name)
  if (same.length === 0) return undefined
  if (same.every(bindsWithoutDefining)) return 'binds'
  if (detectLanguage(fp) === 'rust') {
    const covered = implCoverage(all)
    if (same.every((s) => bindsWithoutDefining(s) || covered(s.lineStart))) return 'members-only'
  }
  return 'defines'
}

/** Filter `refs` down to the ones plausibly attributable to the symbol defined at `filePath`. A file with a real second definition of the name loses its rows, and `setAside` counts them; a file that only binds the name (a require or import, a prototype) keeps them, and so does a bare call in a Rust file whose own types have a method of that name. */
export function filterRefsForSymbol(
  refs: RefEntry[],
  name: string,
  filePath: string,
  getSyms: (fp: string) => SymbolEntry[],
  setAside?: TypedSetAside,
): RefEntry[] {
  const defFile = foldPath(filePath)
  const verdicts = new Map<string, FileVerdict | undefined>()
  const lines = new Map<string, Map<number, string>>()
  const defLanguage = detectLanguage(filePath)
  const languages = new Map<string, string>()
  return refs.filter((ref) => {
    if (foldPath(ref.filePath) === defFile) return true
    if (!languages.has(ref.filePath)) languages.set(ref.filePath, detectLanguage(ref.filePath))
    if (!languagesInteroperate(languages.get(ref.filePath) ?? '', defLanguage)) {
      if (setAside !== undefined) {
        setAside.rows += 1
        setAside.language = (setAside.language ?? 0) + 1
      }
      return false
    }
    if (!verdicts.has(ref.filePath)) verdicts.set(ref.filePath, verdictForFile(ref.filePath, name, getSyms))
    const verdict = verdicts.get(ref.filePath)
    if (verdict === undefined || verdict === 'binds') return true
    if (verdict === 'members-only') {
      if (!lines.has(ref.filePath)) lines.set(ref.filePath, sourceLines(ref.filePath))
      if (!isMemberCallAt(lines.get(ref.filePath)?.get(ref.line), ref.col, name)) return true
    }
    if (setAside !== undefined) {
      setAside.rows += 1
      setAside.sameFile = (setAside.sameFile ?? 0) + 1
    }
    return false
  })
}

/** The references attributable to the symbol `name` defined at `filePath`, tiered like `refs --callers`: the type checker's binding when it can tell, and the same-name-in-another-file heuristic only as the fallback. The heuristic must not run first: it drops every reference in a file that defines its own same-named symbol, including a typed call that binds to this definition. Without a `def` (a plain `file::name` spec) the definition is the one symbol of that name in the file, when there is exactly one. */
export function scopeRefsToDefinition(
  refs: RefEntry[],
  name: string,
  filePath: string,
  getSyms: (fp: string) => SymbolEntry[],
  def?: SymbolEntry,
  setAside?: TypedSetAside,
): RefEntry[] {
  const defs = def === undefined ? definitionsIn(name, filePath) : [def]
  const typed = defs.length > 1 ? unionTypedRefs(refs, defs, typedRefsForDef, setAside) : typedRefsForDef(refs, defs[0], setAside)
  return typed ?? filterRefsForSymbol(refs, name, filePath, getSyms, setAside)
}

export interface ScopeRequest {
  refs: RefEntry[]
  name: string
  filePath: string
  def?: SymbolEntry | undefined
}

/** {@link scopeRefsToDefinition} for many requests at once, resolving every typed lookup through `session`, so a traversal that scopes many nodes (`impact`, one hop at a time) grows one compiler program instead of building one per node. Returns one list per request, in order. */
export function scopeRefsToDefinitions(session: TypedRefsSession, requests: readonly ScopeRequest[], getSyms: (fp: string) => SymbolEntry[], setAside?: TypedSetAside): RefEntry[][] {
  const typedAt: number[] = []
  const multi = new Map<number, SymbolEntry[]>()
  const inputs: ResolveTypedRefsInput[] = []
  requests.forEach((r, i) => {
    const defs = r.def === undefined ? definitionsIn(r.name, r.filePath) : [r.def]
    if (defs.length > 1) {
      multi.set(i, defs)
      return
    }
    const target = defs[0]
    if (target === undefined || r.refs.length === 0 || !isTsPath(target.filePath)) return
    typedAt.push(i)
    inputs.push(typedInput(r.refs, target))
  })
  let typed: Array<RefEntry[] | null>
  try {
    typed = session.resolve(inputs, setAside)
  } catch {
    typed = inputs.map(() => null)
  }
  const typedByRequest = new Map(typedAt.map((i, k) => [i, typed[k] ?? null]))
  const resolveOne = (refs: RefEntry[], d: SymbolEntry, acc?: TypedSetAside): RefEntry[] | null => {
    if (refs.length === 0 || !isTsPath(d.filePath)) return null
    try {
      return session.resolve([typedInput(refs, d)], acc)[0] ?? null
    } catch {
      return null
    }
  }
  return requests.map((r, i) => {
    const defs = multi.get(i)
    const unioned = defs === undefined ? undefined : unionTypedRefs(r.refs, defs, resolveOne, setAside)
    return unioned ?? typedByRequest.get(i) ?? filterRefsForSymbol(r.refs, r.name, r.filePath, getSyms, setAside)
  })
}

const MAX_SAME_FILE_DEFINITIONS = 8

/** The symbols named `name` in `filePath`; empty when the file holds more than {@link MAX_SAME_FILE_DEFINITIONS}, since the type check per definition is then not worth it and the name rules apply. */
function definitionsIn(name: string, filePath: string): SymbolEntry[] {
  const defs = querySymbols({ name, filePath, limit: MAX_SAME_FILE_DEFINITIONS + 1 })
  return defs.length > MAX_SAME_FILE_DEFINITIONS ? [] : defs
}

const refKey = (r: RefEntry): string => `${r.line}:${r.col}:${r.filePath}`

/** The rows that bind to any one of several same-named definitions in one file: each definition's typed result, merged. Null when any definition's check cannot run, so the caller falls back to the name rules rather than trusting half an answer. Rows no definition keeps count as set aside once. */
function unionTypedRefs(refs: RefEntry[], defs: readonly SymbolEntry[], resolve: (refs: RefEntry[], def: SymbolEntry, acc?: TypedSetAside) => RefEntry[] | null, setAside?: TypedSetAside): RefEntry[] | null {
  const keep = new Set<string>()
  const acc: TypedSetAside = { rows: 0 }
  for (const d of defs) {
    const kept = resolve(refs, d, acc)
    if (kept === null) return null
    for (const r of kept) keep.add(refKey(r))
  }
  const union = refs.filter((r) => keep.has(refKey(r)))
  if (setAside !== undefined) {
    setAside.rows += refs.length - union.length
    if (acc.nameOnly !== undefined) setAside.nameOnly = Math.max(setAside.nameOnly ?? 0, acc.nameOnly)
  }
  return union
}

/** Resolves callers of a symbol. */
export function resolveCallers(name: string, limit?: number, filePath?: string, rootDir?: string, excludeTests?: boolean, def?: SymbolEntry, report?: { scannedRows: number; deniedRows: number; notedDenials?: Set<string>; setAsideRows?: number; setAsideDetail?: TypedSetAside }): CallerEntry[] {
  const resolvedRootDir = rootDir ?? resolveProjectRoot({ project: process.cwd() })
  const queryLimit = excludeTests === true ? UNBOUNDED_REF_LIMIT : (limit ?? 500)
  if (filePath === undefined && def === undefined) {
    const rows = scanCallGraphCallers({ name, limit: queryLimit, rootDir: resolvedRootDir })
    if (report !== undefined) report.scannedRows = rows.length
    const kept = dropDeniedRows(rows, (c) => c.file, report?.notedDenials)
    if (report !== undefined) report.deniedRows = rows.length - kept.length
    return kept
  }
  const queried = queryRefs({ name, limit: queryLimit, rootDir: resolvedRootDir })
  // Uses through a default import under another name are rows of another name; the defining file is known here, so they join the rows, each spot once.
  const defFile = def?.filePath ?? filePath
  const refs = defFile === undefined ? queried : mergeDefaultImportRefs(queried, defaultImportRefsFor(name, defFile, readFileText, { rootDir: resolvedRootDir }))
  const getSyms = buildFileSymCache()
  const setAside = { rows: 0 }
  const scoped = filePath === undefined ? narrowRefsToDef(refs, def, setAside) : scopeRefsToDefinition(refs, name, filePath, getSyms, def, setAside)
  if (report !== undefined) {
    report.setAsideRows = setAside.rows
    report.setAsideDetail = setAside
  }

  const callers = scoped.map((ref) => {
    const enc = enclosingSymbol(getSyms(ref.filePath), ref.line)
    return {
      caller: enc?.name ?? '(module scope)',
      kind: enc?.kind ?? '',
      file: ref.filePath,
      line: ref.line,
    }
  })
  // report.scannedRows is the window's row count before the read rules drop a denied file's rows; the caller reads it to tell a cut list from a short one.
  if (report !== undefined) report.scannedRows = callers.length
  const kept = dropDeniedRows(callers, (c) => c.file, report?.notedDenials)
  if (report !== undefined) report.deniedRows = callers.length - kept.length
  return kept
}

/** Deterministic tiebreak for impact-hop entries: primary key is hop distance, secondary key is symbol name alphabetical. */
export function compareHopEntries(a: readonly [string, number], b: readonly [string, number]): number {
  if (a[1] !== b[1]) return a[1] - b[1]
  return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0
}

// ---- ancestor dispatch -------------------------------------------------------

export const MAX_ANCESTOR_DEPTH = 8

export function directBaseClassName(scopeName: string, classFile: string, rootDir: string): string | null {
  const candidates = queryRefsByContext(scopeName, classFile)
  for (const ref of candidates) {
    if (querySymbols({ name: ref.name, kind: 'class', limit: 1, rootDir }).length > 0) return ref.name
  }
  return null
}

export function hasAncestorDispatchRef(methodName: string, scopeName: string, classFile: string, rootDir: string): boolean {
  let currentName = scopeName
  let currentFile = classFile
  const seen = new Set<string>([scopeName])
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth++) {
    const baseName = directBaseClassName(currentName, currentFile, rootDir)
    if (baseName === null || seen.has(baseName)) return false
    seen.add(baseName)
    const baseSyms = querySymbols({ name: baseName, kind: 'class', limit: 1, rootDir })
    const baseSym = baseSyms[0]
    if (baseSym === undefined) return false
    let baseRefs = queryRefs({ name: methodName, filePath: baseSym.filePath, limit: DEFAULT_REF_QUERY_LIMIT, rootDir })
    if (baseRefs.length >= DEFAULT_REF_QUERY_LIMIT && !baseRefs.some((ref) => ref.line >= baseSym.lineStart && ref.line <= baseSym.lineEnd)) {
      baseRefs = queryRefs({ name: methodName, filePath: baseSym.filePath, limit: UNBOUNDED_REF_LIMIT, rootDir })
    }
    if (baseRefs.some((ref) => ref.line >= baseSym.lineStart && ref.line <= baseSym.lineEnd)) return true
    currentName = baseName
    currentFile = baseSym.filePath
  }
  return false
}

// ---- symbol kind classifications --------------------------------------------

export const GENERIC_SYMBOL_KINDS: ReadonlyArray<string> = [
  'function', 'method', 'class', 'variable', 'const', 'namespace', 'module', 'property',
  'field', 'constructor', 'macro', 'alias', 'directive', 'var', 'impl',
]

export const OTHER_ADAPTER_SYMBOL_KINDS: ReadonlyArray<string> = [
  'heading', 'selector', 'env_key', 'key', 'section', 'html_class', 'html_id',
  'apex_method', 'sf_record_type', 'sf_apex_class', 'sf_flow', 'sf_flow_record_lookup',
  'sf_flow_action', 'sf_flow_subflow', 'sf_mystery_type', 'sf_lightning_component_bundle',
  'sf_lwc_target', 'sf_lwc_property', 'liquid_schema', 'liquid_section_file',
  'lwc_bundle', 'lwc_component_alias', 'lwc_api_property', 'lwc_api_method', 'lwc_ref',
]

export const TYPE_KINDS: ReadonlyArray<string> = [
  'type',
  'interface',
  'enum',
  'struct',
  'trait',
  'union',
  'protocol',
  'opaque',
  'mixin',
  'extension',
  'extension_type',
  'actor',
  'proto_message',
  'proto_enum',
  'proto_service',
  'apex_class',
  'apex_interface',
  'apex_enum',
  'graphql_type',
  'graphql_interface',
  'graphql_input',
  'graphql_enum',
  'graphql_union',
  'graphql_scalar',
  'object',
  'sfc_script_class',
  'graphql_extend',
]

export const REF_BLIND_KINDS: ReadonlyArray<string> = [...new Set([...TYPE_KINDS, 'impl'])]

export function refBlindKindVerdict(rows: ReadonlyArray<{ kind: string }>): { blindKinds: string[]; blindCount: number; allBlind: boolean } {
  const blind = rows.filter((r) => REF_BLIND_KINDS.includes(r.kind))
  return {
    blindKinds: [...new Set(blind.map((r) => r.kind))],
    blindCount: blind.length,
    allBlind: rows.length > 0 && blind.length === rows.length,
  }
}

export const CORE_SYMBOL_KINDS: ReadonlyArray<string> = [
  ...new Set([...GENERIC_SYMBOL_KINDS, ...TYPE_KINDS, ...OTHER_ADAPTER_SYMBOL_KINDS]),
]

// ---- cycle detection --------------------------------------------------------

export const MAX_CYCLES = 200

/** The most node expansions one cycle search makes across every component, so a component with exponentially many simple paths and few cycles ends with `truncated` set instead of running for hours. */
export const MAX_CYCLE_EXPANSIONS = 200_000

export function tarjanSCCs(graph: Map<string, string[]>): string[][] {
  let index = 0
  const indices = new Map<string, number>()
  const lowlink = new Map<string, number>()
  const onStack = new Set<string>()
  const stack: string[] = []
  const result: string[][] = []

  interface Frame {
    node: string
    iter: Iterator<string>
  }

  for (const start of graph.keys()) {
    if (indices.has(start)) continue

    const workStack: Frame[] = [{ node: start, iter: (graph.get(start) ?? [])[Symbol.iterator]() }]
    indices.set(start, index)
    lowlink.set(start, index)
    index++
    stack.push(start)
    onStack.add(start)

    while (workStack.length > 0) {
      const frame = workStack[workStack.length - 1]!
      const v = frame.node
      const next = frame.iter.next()

      if (!next.done) {
        const w = next.value
        if (!indices.has(w)) {
          indices.set(w, index)
          lowlink.set(w, index)
          index++
          stack.push(w)
          onStack.add(w)
          workStack.push({ node: w, iter: (graph.get(w) ?? [])[Symbol.iterator]() })
        } else if (onStack.has(w)) {
          lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!))
        }
        continue
      }

      workStack.pop()
      const parentFrame = workStack[workStack.length - 1]
      if (parentFrame !== undefined) {
        lowlink.set(parentFrame.node, Math.min(lowlink.get(parentFrame.node)!, lowlink.get(v)!))
      }

      if (lowlink.get(v) === indices.get(v)) {
        const component: string[] = []
        let w: string
        do {
          w = stack.pop()!
          onStack.delete(w)
          component.push(w)
        } while (w !== v)
        result.push(component)
      }
    }
  }
  return result
}

export function canonicalCycleKey(cyclePath: string[]): string {
  const nodes = cyclePath.slice(0, -1)
  let minIdx = 0
  for (let i = 1; i < nodes.length; i++) {
    if (nodes[i]! < nodes[minIdx]!) minIdx = i
  }
  return [...nodes.slice(minIdx), ...nodes.slice(0, minIdx)].join(' ')
}

export function findCycles(graph: Map<string, string[]>): string[][] {
  return findCyclesCapped(graph).cycles
}

export function findCyclesCapped(graph: Map<string, string[]>): { cycles: string[][]; truncated: boolean } {
  const cycles: string[][] = []
  const seen = new Set<string>()
  const sccs = tarjanSCCs(graph)
  const probeLimit = MAX_CYCLES + 1
  let expansions = 0
  let budgetHit = false

  for (const component of sccs) {
    if (cycles.length >= probeLimit || budgetHit) break
    if (component.length === 1) {
      const [only] = component
      if (only !== undefined && (graph.get(only) ?? []).includes(only)) cycles.push([only, only])
      continue
    }
    const sccSet = new Set(component)

    for (const start of component) {
      if (cycles.length >= probeLimit || budgetHit) break
      // Explicit stack, not recursion: a ring of tens of thousands of nodes would overflow the call stack.
      const onPath = new Set<string>()
      const path: string[] = []
      const frames: Array<{ readonly next: readonly string[]; i: number }> = []
      const enter = (node: string): void => {
        if (++expansions > MAX_CYCLE_EXPANSIONS) {
          budgetHit = true
          return
        }
        onPath.add(node)
        path.push(node)
        frames.push({ next: graph.get(node) ?? [], i: 0 })
      }
      enter(start)
      while (frames.length > 0 && !budgetHit && cycles.length < probeLimit) {
        const frame = frames[frames.length - 1]!
        if (frame.i >= frame.next.length) {
          frames.pop()
          onPath.delete(path.pop()!)
          continue
        }
        const nb = frame.next[frame.i++]!
        if (!sccSet.has(nb)) continue
        if (nb === start) {
          const cyclePath = [...path, start]
          const key = canonicalCycleKey(cyclePath)
          if (!seen.has(key)) {
            seen.add(key)
            cycles.push(cyclePath)
          }
        } else if (!onPath.has(nb)) {
          enter(nb)
        }
      }
    }
  }

  if (cycles.length > MAX_CYCLES) return { cycles: cycles.slice(0, MAX_CYCLES), truncated: true }
  return { cycles, truncated: budgetHit }
}

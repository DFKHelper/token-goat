/** The `refs` command: every call site of a symbol, found by name in the index, narrowed by the TypeScript checker when the definition is a single TypeScript symbol, and printed per line, grouped by caller, or ranked by file with `--top`. */

import { isIgnoredIndexPath } from './baseline.js'
import { globalDbPath } from './constants.js'
import { textMatchesOfName } from './dead_body_check.js'
import { defaultImportRefsFor, mergeDefaultImportRefs } from './default_import_refs.js'
import { deliveredOutputBytes } from './delivery_cap.js'
import { emit, emitErr } from './emit.js'
import { refBlindKindVerdict } from './graph_commands.js'
import { isIndexEmptyForProject, emptyIndexMessage, indexCoverageLine } from './index_health.js'
import { isInsideRoot } from './path_containment.js'
import { querySymbols, queryRefs, countRefs, getFileEntry, DEFAULT_QUERY_LIMIT } from './index_reader.js'
import { detectLanguageOfFile, type RefEntry, type SymbolEntry } from './parser_types.js'
import { displaySafeJson, displaySafeText, toDisplayPath } from './paths.js'
import { redactReadJson } from './fence_cap.js'
import { resolveSpecPath } from './spec_path.js'
import { getDisplayRoot, resolveProjectRoot } from './project.js'
import { UNBOUNDED_QUERY_LIMIT } from './query_limits.js'
import { DELETED_TAG, STALE_CHECK_FILE_CAP, emitGuarded, fileIsGone, findFileSpecSeparator, guardJsonRows, guardText, healStaleIndex, healStaleResultFiles, readFileText, recordReadStat, withGoneMemo, sinkGoneRows, truncationFooter, truncationNotice, warnIfFilesStale, type TruncationTotal } from './read_commands.js'
import { fallbackNoticeForSpec, confinedProjectRoot,confinementRefusal, parseCrossFileMultiSpec, formatAmbiguity, parseReadSpec, resolveProjectConfinement, resolveQualifiedSpec, resolveQualifiedSpecDef, specScopeRoot } from './read_spec.js'
import { unknownSymbolSuggestion } from './read_suggest.js'
import { isRefIndexedFile, refBlindLanguageNotice, refBlindKindNotice, refBlindKindPartialNote, REF_BLIND_DEF_PROBE_LIMIT } from './ref_blindness.js'
import { nameOnlyNotice, setAsideJson, setAsideNotice, typedRefsForDef } from './graph_traversal.js'
import type { TypedSetAside } from './ts_refs.js'
import { compileGrepMatcher, countNoun, excludeTestsHiddenNote, isTestFile } from './util.js'
import { grepFilteredToEmptyNotice } from './filter_notice.js'
import { forClient } from './mcp_client_text.js'
import { dropDeniedRows, keepAllowedRows } from './read_deny.js'
import { buildContextWindow, renderContextWindow, type SourceContextLine } from './util_context.js'
import { CliError, formatCommandError } from './command_error.js'
import { echoedValue } from './hint_suggestion_guard.js'

export interface RefsOptions {
  spec: string
  callers?: boolean
  json?: boolean
  limit?: number
  /** Group references by file (count only, no per-line context) and show only the top N files by reference count. For a high-fanout symbol (hundreds of refs across dozens of files -- e.g. a widely-extended base class or widely-implemented interface) the normal per-line output degrades into the unusable wall of text this tool exists to prevent; this mode stays surgical by trading per-line context for a ranked-by-fanout summary. Independent of `--callers`: when both are set, `--top` wins for text output (its summary supersedes the caller-grouped per-line view; the choice is between them, not a composition of both). */
  top?: number
  /** `-C, --context <n>`: lines of real source text to show either side of each reference. The existing per-reference line already answers *where* a symbol is used and names the enclosing symbol, but never shows the call site itself; this adds the surrounding source in `grep -C`'s exact framing (see {@link renderContextWindow}). Defaults to 0, in which case every output byte -- text and JSON alike -- is unchanged. */
  context?: number
  /** `--exclude-tests`: drop references whose call site lives in a test file (per isTestFile). Opt-in; omitted or false leaves output byte-identical to today. */
  excludeTests?: boolean
  /** Only list references whose call-site FILE PATH matches this pattern (rows render as `file:line: symbol`, so this is the field each row is keyed on -- matched against the path as RENDERED under displayRoot, so an anchored `--grep "^src/"` matches what the caller sees; the high-value case is a wide-fanout symbol where that drops test/vendored hits). Regex, falling back to a literal substring match when it does not compile -- see compileGrepMatcher. */
  grep?: string
  /** Workspace root to scope this lookup to: resolves the `file::symbol` defining-file hint against, and scopes queryRefs' call-site rows to this root (the same `queryOpts.rootDir` mechanism `symbol` uses) so refs from other projects in the shared global index never surface. Optional and unset for CLI callers, who resolve against `process.cwd()` -- see `resolveAgainstProjectRoot`/`SemanticOptions.projectRoot` for the established convention this mirrors. */
  projectRoot?: string
}

/** The coverage line for an answer made of index rows: only when files of the project are not indexed, since a complete index needs no note. */
function partialCoverageLine(queryRoot: string | undefined, opts: RefsOptions): string | undefined {
  return indexCoverageLine(globalDbPath(), queryRoot ?? opts.projectRoot ?? resolveProjectRoot({ project: process.cwd() }), true)
}

// The ONE place every `refs` output path -- text rows, --top summaries, --json payloads, and the --grep filter -- turns a stored absolute path into the path a caller sees. It takes no root argument on purpose: the previous shape passed a root per call site, so runRefsSingle rendered root-relative while the multi-symbol and cross-file paths passed `undefined` and rendered absolute (the same path spelled two ways depending only on how many symbols you asked for), and a filter handed a different root than its renderer silently tested a string the caller could not see (the `--grep "^src/"` matches-nothing bug). Sourcing the root here makes both divergences unrepresentable rather than merely fixed.
function refsDisplayPath(p: string): string {
  return toDisplayPath(getDisplayRoot(), p)
}

/** The per-row DELETED suffix `symbol` prints, for a reference whose file is gone from disk (a deleted worktree's rows survive sweepKnownRoots' missing-root grace), so a caller never edits a call site that no longer exists. */
function goneSuffix(filePath: string): string {
  return fileIsGone(filePath) ? `  ${DELETED_TAG}` : ''
}

function refGrepFilter(grep: string | undefined): ((r: RefEntry) => boolean) | undefined {
  if (grep === undefined) return undefined
  const matches = compileGrepMatcher(grep)
  return (r) => matches(refsDisplayPath(r.filePath))
}

/** JSON reference rows as emitted: `-C` windows attached first (they read from disk, so they need the raw absolute path), then `filePath` rewritten to the same display spelling the text rows use -- root-relative and reproducible rather than absolute and specific to one machine's drive-letter casing, matching what outline/skeleton `--json` already do. */
function refsJsonItems<T extends RefEntry>(items: T[], contextLines: number): (T & { contextLines?: SourceContextLine[] })[] {
  return withContextLines(items, contextLines).map((r) => ({ ...r, filePath: refsDisplayPath(r.filePath), ...(fileIsGone(r.filePath) ? { deleted: true } : {}) }))
}

/** One reference rendered as `path:line: <enclosing symbol>` (today's line, always emitted verbatim), optionally followed by its `-C` source window. Shared by all three `refs` rendering paths (single, multi-symbol, cross-file) so `-C` cannot drift between them. */
function renderRefLines(ref: RefEntry, contextLines: number, indent = '  '): string[] {
  const displayPath = refsDisplayPath(ref.filePath)
  // The path and the one-line context are repo-chosen text quoted into token-goat's own listing row. The `-C` window below is file content and is deliberately left as it is: that is the payload the reader asked for, and this file's read output is unfenced by design.
  const base = `${indent}${displaySafeText(displayPath)}:${ref.line}: ${displaySafeText(ref.context)}${goneSuffix(ref.filePath)}`
  const window = buildContextWindow(ref.filePath, ref.line, contextLines)
  if (window === null) return [base]
  return [base, ...renderContextWindow(displaySafeText(displayPath), ref.line, window, '', `${indent}  `)]
}

/** Attaches a `contextLines` array to each JSON reference item when `-C` was requested. The pre-existing `context` field (the enclosing symbol NAME) is left untouched -- these are different things and consumers already depend on the old one. */
function withContextLines<T extends RefEntry>(items: T[], contextLines: number): (T & { contextLines?: SourceContextLine[] })[] {
  if (!(contextLines > 0)) return items
  return items.map((r) => ({ ...r, contextLines: buildContextWindow(r.filePath, r.line, contextLines) ?? [] }))
}

/** Best-effort "exact" tier for `refs`: name-based matching (via `queryRefs`) conflates two unrelated symbols that happen to share a name -- see `ts_refs.ts`'s module doc. When the symbol's definition is unambiguous (exactly one `querySymbols` hit for `symName`/`file`) and is a TypeScript file, this narrows `results` using the TypeScript compiler API's type checker. Always degrades to `results` unchanged when the tier can't apply: ambiguous or missing definition, non-TS definition file, `typescript` unavailable, or any resolution failure. No CLI flag gates this -- it applies silently whenever the file type qualifies, the same best-available-accuracy pattern `embeddings.ts`'s `isAvailable()`-gated semantic tier uses. */
function applyTypedRefsTier(
  symName: string,
  file: string | undefined,
  results: RefEntry[],
  qualifiedDef: SymbolEntry | undefined,
  setAside: { rows: number },
  rootDir?: string,
): RefEntry[] {
  if (results.length === 0) return results
  try {
    const symbolQueryOpts: Parameters<typeof querySymbols>[0] = { name: symName, limit: 2 }
    if (file !== undefined) symbolQueryOpts.filePath = file
    // A query scoped to one project looks for its definition there, so a second checkout defining the same name does not make it ambiguous.
    if (rootDir !== undefined) symbolQueryOpts.rootDir = rootDir
    // A qualified spec already named its one definition, which a same-file name collision (Circle.area / Square.area) would otherwise make ambiguous here.
    const defs = qualifiedDef !== undefined ? [qualifiedDef] : querySymbols(symbolQueryOpts)
    if (defs.length !== 1) return results
    return typedRefsForDef(results, defs[0], setAside) ?? results
  } catch {
    return results
  }
}

/** Splits a refs spec into an optional `::`-prefixed file scope and the comma-separated symbol list after it. With no `::`, the whole spec is the comma-separated symbol list; with no comma, a single-element list (the original single-symbol form). */
function parseMultiRefsSpec(spec: string, projectRoot?: string): { file: string | undefined; symbols: string[] } {
  const colonIdx = findFileSpecSeparator(spec, projectRoot)
  const file = colonIdx === -1 ? undefined : spec.slice(0, colonIdx)
  const symPart = colonIdx === -1 ? spec : spec.slice(colonIdx + 2)
  const symbols = symPart.split(',').map((s) => s.trim()).filter((s) => s.length > 0)
  return { file, symbols }
}

/** The root every `refs` query is scoped to. A bare name is searched by symbol NAME alone, so leaving `rootDir` unset returns reference sites -- path, line and surrounding source context -- from every project on the machine; it falls back to the confining root, the way `symbol`'s bare-name path does. A `file::symbol` spec names the file that defines the symbol, so it scopes to the project that owns that file (specScopeRoot, as `callers`, `impact`, `call-chain` and `brief` do): the same name in a sibling project is a different symbol. A root the caller supplied (the MCP tools' workspace) is already the scope and wins. This scopes by root and never by file, so {@link collectRefs}'s defining-file hint stays out of the query. */
function refsRootDir(opts: { projectRoot?: string }, defFile?: string, symbol?: string): string | undefined {
  if (opts.projectRoot !== undefined) return opts.projectRoot
  if (defFile !== undefined && symbol !== undefined && symbol !== '') return specScopeRoot(`${defFile}::${symbol}`, resolveProjectRoot({ project: process.cwd() })).root
  return confinedProjectRoot() ?? undefined
}

/** Every file named by a `refs` spec: the cross-file form's per-pair files, or the single file of a `file::symbol` spec. A bare symbol name contributes none, and is confined by {@link refsRootDir} instead. */
function refsSpecFiles(spec: string, projectRoot?: string): string[] {
  const crossFile = parseCrossFileMultiSpec(spec)
  if (crossFile !== null) return [...new Set(crossFile.map((p) => p.file))]
  const { file } = parseMultiRefsSpec(spec, projectRoot)
  return file === undefined ? [] : [file]
}

/** One name to report references for: the symbol, the file that DEFINES it (used only to disambiguate same-named symbols, never to narrow the query -- and absent for a bare-name spec, which is why it is optional), and the key it is listed under in the output. */
interface RefsTarget {
  file: string | undefined
  symbol: string
  key: string
}

/** One name's references as every `refs` renderer receives them, with the counts each needs for an honest total (see {@link refsTotal}). */
interface CollectedRefs {
  queryOpts: Parameters<typeof queryRefs>[0]
  defFileHint: string | undefined
  results: RefEntry[]
  preScanCount: number
  scanLimit: number
  suppressed: number
  preGrepCount: number
  clientFiltered: boolean
  filteredTotal: number | undefined
  setAsideRows: number
  /** Said when no project was asked for and this page holds rows of this project and of others, the former listed first. */
  mineFirstNote?: string
  /** The file count of a name too widespread for the type check, whose rows are therefore name matches only; absent when the check ran. */
  nameOnlyFiles?: number
}

// The scanned set's heal stops at its file budget, so a printed row can sit in a file never checked: heal the printed files and run the pass again when any changed.
function settledRefs(pass: () => CollectedRefs, opts: RefsOptions): CollectedRefs {
  const first = pass()
  if (opts.top === undefined && healStaleResultFiles(first.results.map((r) => r.filePath), first.results.length).healed) return pass()
  return first
}

/** Query and filter one name's references the same way for every spec form -- single symbol, same-file multi-symbol, cross-file pairs: the query window, the typed tier, `--exclude-tests`, `--grep`, then the requested-limit slice when a client-side filter ran. These steps were written out twice, once in runRefsSingle and once in the multi-target loop, and the copies had drifted: only the single form resolved the defining file before the typed tier looked it up. */
function collectRefs(requestedName: string, defFile: string | undefined, opts: RefsOptions, resolvedDef?: SymbolEntry): CollectedRefs {
  // The multi-symbol paths pass `Parent.method` through unresolved; the single path has already resolved it.
  const qualifiedDef = resolvedDef ?? (defFile !== undefined && requestedName.includes('.') ? resolveQualifiedSpecDef(`${defFile}::${requestedName}`, opts.projectRoot ?? process.cwd()) : undefined)
  const symName = qualifiedDef?.name ?? requestedName
  const queryOpts: Parameters<typeof queryRefs>[0] = { name: symName }
  // `defFile` (the `file` in `file::symbol`) names where the symbol is DEFINED, used only to disambiguate a same-named symbol elsewhere in the index (fed to applyTypedRefsTier's querySymbols({name, filePath}) call, where filePath genuinely is the defining file). It must never be passed to queryRefs/countRefs: refs.file_path there is the file a REFERENCE occurs in, not where the symbol is defined, so doing so would wrongly narrow every result (not just --callers) to same-file references only. Resolved to the absolute path the index stores, since a relative spelling matches no definition and silently skips the typed tier.
  const defFileHint = defFile !== undefined ? resolveSpecPath(defFile, opts.projectRoot ?? process.cwd()) : undefined
  // --grep needs the same full-headroom query as --exclude-tests, since it also filters the resolved set client-side (on filePath) AFTER the query -- slicing to the requested limit before it runs would silently under-return by letting non-matching refs occupy slots ahead of the cutoff.
  if (opts.excludeTests === true || opts.grep !== undefined) queryOpts.limit = UNBOUNDED_QUERY_LIMIT
  else if (opts.limit !== undefined) queryOpts.limit = opts.limit
  else if (opts.top !== undefined) queryOpts.limit = UNBOUNDED_QUERY_LIMIT
  const rootDir = refsRootDir(opts, defFile, requestedName)
  if (rootDir !== undefined) queryOpts.rootDir = rootDir

  // The spec's defining file is the one file this command names up front, so it heals before the query the way `read`/`symbol` heal theirs: a call added to it out of band has no row yet, and no row can lead the query to it afterwards.
  if (defFileHint !== undefined && !fileIsGone(defFileHint)) healStaleIndex(defFileHint)
  // Uses of the symbol through a default import under another name are rows of another name; they join the rows by name, and the scan then runs unbounded so the page and the total count the merged set.
  const defaultImportRows = (): RefEntry[] => (defFileHint === undefined ? [] : defaultImportRefsFor(symName, defFileHint, readFileText, queryOpts.rootDir !== undefined ? { rootDir: queryOpts.rootDir } : {}))
  const followsDefaultImport = defaultImportRows().length > 0
  if (followsDefaultImport) queryOpts.limit = UNBOUNDED_QUERY_LIMIT
  // With no project asked for, the rows of the project the command runs in come first: path order alone buries them under another project's, and a page cut would drop them.
  const preferRoot = opts.projectRoot === undefined && queryOpts.rootDir === undefined ? resolveProjectRoot({ project: process.cwd() }) : undefined
  // Per file, not per row: a name with many rows in one file asks the same question of the same path each time.
  const mineByFile = new Map<string, boolean>()
  const isMine = (r: RefEntry): boolean => {
    if (preferRoot === undefined) return false
    let mine = mineByFile.get(r.filePath)
    if (mine === undefined) {
      mine = isInsideRoot(r.filePath, preferRoot)
      mineByFile.set(r.filePath, mine)
    }
    return mine
  }
  const queryMineFirst = (): RefEntry[] => {
    const page = (over: Partial<Parameters<typeof queryRefs>[0]>): RefEntry[] => queryRefs({ ...queryOpts, ...over })
    if (preferRoot === undefined) return page({})
    const limit = queryOpts.limit ?? DEFAULT_QUERY_LIMIT
    const mine = page({ rootDir: preferRoot })
    if (mine.length === 0) return page({})
    const rowKey = (r: RefEntry): string => [r.filePath, r.line, r.col, r.name].join('|')
    const mineKeys = new Set(mine.map(rowKey))
    const rest = page({ limit: limit < 0 ? limit : limit + mine.length }).filter((r) => !mineKeys.has(rowKey(r)))
    const merged = [...mine, ...rest]
    return limit < 0 ? merged : merged.slice(0, limit)
  }
  const fetchRows = (): RefEntry[] => {
    const rows = queryMineFirst()
    if (!followsDefaultImport) return rows
    return mergeDefaultImportRefs(rows, defaultImportRows()).sort((a, b) => Number(isMine(b)) - Number(isMine(a)) || (a.filePath < b.filePath ? -1 : a.filePath > b.filePath ? 1 : a.line - b.line))
  }
  let scanned = fetchRows()
  // The other files are found only by querying, so heal what the query hit and ask once more: answering from the rows already fetched would print pre-edit line numbers (or a call that is gone) under a note saying a repeat would be current. A file whose reparse failed stays stale and warnIfFilesStale still warns about it.
  if (healStaleResultFiles(scanned.map((r) => r.filePath)).healed) scanned = fetchRows()
  // How full the query window came back, and how big that window was, so a client-side filter drawn from a window that filled can report its count as a floor rather than as a total. See {@link refsTotal}.
  let preScanCount = scanned.length
  // A call site in a denied file carries stored source text: its row is dropped, the path said once.
  const notedDenied = new Set<string>()
  const allowedRows = dropDeniedRows(scanned, (r) => r.filePath, notedDenied)
  // A full page that lost rows to the deny rules is cut before the drop: ask again without the cap so allowed rows further on fill it (the page is sliced again below).
  const deniedPage = allowedRows.length < scanned.length && (queryOpts.limit ?? DEFAULT_QUERY_LIMIT) >= 0 && scanned.length >= (queryOpts.limit ?? DEFAULT_QUERY_LIMIT)
  // The SQL count includes call sites in denied files, so a page that lost rows counts its own survivors instead.
  const deniedRows = allowedRows.length < scanned.length
  if (deniedPage) {
    queryOpts.limit = UNBOUNDED_QUERY_LIMIT
    scanned = fetchRows()
    preScanCount = scanned.length
    scanned = dropDeniedRows(scanned, (r) => r.filePath, notedDenied)
  } else scanned = allowedRows
  let scanLimit = queryOpts.limit ?? DEFAULT_QUERY_LIMIT
  let setAside: TypedSetAside = { rows: 0 }
  let results = applyTypedRefsTier(symName, defFileHint, scanned, qualifiedDef, setAside, queryOpts.rootDir)
  // A full page that lost rows to the type check is read again without the cap, so later rows fill it (the page is cut again below); a name in more files than the check handles keeps its first page as name matches only.
  const refilled = results.length < scanned.length && scanLimit >= 0 && scanned.length >= scanLimit
  if (refilled) {
    queryOpts.limit = UNBOUNDED_QUERY_LIMIT
    scanLimit = UNBOUNDED_QUERY_LIMIT
    scanned = dropDeniedRows(fetchRows(), (r) => r.filePath, notedDenied)
    preScanCount = scanned.length
    setAside = { rows: 0 }
    results = applyTypedRefsTier(symName, defFileHint, scanned, qualifiedDef, setAside, queryOpts.rootDir)
  }
  // Whether the type-based tier filter itself dropped anything, not merely whether it ran: a query where it dropped nothing is still entitled to the exact-total form. Measured before --exclude-tests/--grep can drop further rows of their own, so this reflects only the typed filter's own effect on the scanned window.
  const typedFilterDropped = results.length < scanned.length
  let suppressed = 0
  if (opts.excludeTests === true) {
    const f = applyExcludeTestsFilter(results, queryOpts.rootDir ?? opts.projectRoot ?? resolveProjectRoot({ project: process.cwd() }))
    suppressed = f.suppressed
    results = f.refs
  }
  // --grep narrows by the reference's call-site FILE PATH (the field each row is keyed on: `file:line: symbol`), and runs BEFORE the requested-limit slice below so it selects from the whole (test-filtered) set rather than from an already-capped page. It tests the path as refsDisplayPath renders it, so an anchored pattern matches what the caller sees.
  const preGrepCount = results.length
  const matchesGrep = refGrepFilter(opts.grep)
  if (matchesGrep !== undefined) results = results.filter(matchesGrep)
  // The typed-tier filter is a client-side filter over the same window as --exclude-tests/--grep, so a query where it alone dropped rows reports a floor whenever that window was finite: see refsTotal's doc comment.
  const clientFiltered = opts.excludeTests === true || matchesGrep !== undefined || typedFilterDropped || deniedPage || deniedRows || refilled || followsDefaultImport
  const filteredTotal = clientFiltered ? results.length : undefined
  // Ahead of the page slice, so a page cut short keeps the live call sites and lets the dead ones fall off the end: see sinkGoneRows.
  results = sinkGoneRows(results, (r) => r.filePath)
  if (clientFiltered && opts.top === undefined) results = results.slice(0, opts.limit ?? 100)
  const mineShown = results.filter(isMine).length
  const mineFirstNote = mineShown > 0 && mineShown < results.length ? `token-goat: ${countNoun(mineShown, 'reference')} in this project listed first` : undefined
  return { ...(mineFirstNote !== undefined ? { mineFirstNote } : {}), queryOpts, defFileHint, results, preScanCount, scanLimit, suppressed, preGrepCount, clientFiltered, filteredTotal, setAsideRows: setAside.rows, ...(setAside.nameOnly !== undefined && setAside.nameOnly > 0 ? { nameOnlyFiles: setAside.nameOnly } : {}) }
}

/** The honest reference total for a page of `refs` output. `countRefs` reruns the SQL filters with no LIMIT, which is exact. The client-side filters (`--exclude-tests`, `--grep`, and the typed-refs tier) have no SQL equivalent, so their total is the post-filter count of the window the rows came from: exact only while that window had room to spare, a floor once it filled. `scanLimit` is the window the rows were actually fetched under, which is NOT one fixed number. `--exclude-tests`/`--grep`/`--top` scan unbounded (`UNBOUNDED_QUERY_LIMIT`, negative), an explicit `--limit` sets it, and a query with none of those gets queryRefs' own DEFAULT_QUERY_LIMIT. A negative window never fills, so the client-side filters on those routes saw every matching row and their post-filter count is the exact total rather than a floor -- which is why the sign is tested rather than the count compared against a constant that no longer exists. No CLI path reaches that wrong branch today, and the fix is deliberately not sold as one: {@link truncationNotice} prints nothing unless `shown >= limit` and `count > shown`, and on every route that leaves this window narrow the window IS the display limit, so the post-filter count cannot exceed what was shown. That is a coincidence held together three call frames apart, and it is the whole reason to compare against the window actually used instead: widening a default here, or slicing to something other than the query limit there, silently turns a floor into a claimed total with no test able to see it happen. */
function refsTotal(clientFiltered: boolean, filteredTotal: number | undefined, shown: number, countExact: () => number, preScanCount: number, scanLimit: number): TruncationTotal {
  if (!clientFiltered) return { count: countExact(), exact: true }
  if (scanLimit < 0) return { count: filteredTotal ?? shown, exact: true }
  return { count: filteredTotal ?? shown, exact: preScanCount < scanLimit }
}

/** Counterfactual byte cost of the search `refs` replaces: one `path:line: label` hit line per reference, the shape `grep -n <symbol>` prints. This is deliberately NOT sumFileSizes over the files those references live in: nobody reads forty files end to end to find call sites, they run a search, so crediting `refs` with those files' whole contents overstated a multi-file result by orders of magnitude (a real ledger showed ~466KB claimed per `refs` event, because the 100KB-per-file ceiling in sumFileSizes bounds each file and never the sum). Deliberately a LOWER bound on what the equivalent search would emit, and only a lower bound: `ref.context` is the short enclosing-symbol label refs renders, where a grep hit line carries the whole matched source line, and a textual grep also returns comments, strings and unrelated same-named symbols that are not references at all. Neither of those is knowable without re-reading every hit file, so the ledger claims only what it can prove from rows already in hand. Requested `--context` lines are excluded for the same reason they cannot earn credit: they are extra output the caller asked for on top of what the plain search prints. That search is one shell command, so its output is priced the way every shell saving is, by what the harness would have delivered of it (deliveredOutputBytes): a 10MB hit list reaches the model as a 2KB preview, not 10MB, and a real ledger credited one `refs` call 2.5M tokens by skipping that step. */
function refsSearchBaselineBytes(rows: Iterable<RefEntry>): number {
  let total = 0
  // One display conversion per file, not per row: a name with many rows in a file would otherwise walk the filesystem for each.
  const displayed = new Map<string, string>()
  for (const ref of rows) {
    let shown = displayed.get(ref.filePath)
    if (shown === undefined) {
      shown = refsDisplayPath(ref.filePath)
      displayed.set(ref.filePath, shown)
    }
    total += Buffer.byteLength(`${shown}:${ref.line}: ${ref.context}\n`, 'utf8')
  }
  return deliveredOutputBytes(total)
}

/** Render references for several named targets, one block (or JSON entry) each. Shared by runRefs's same-file multi-symbol path (`file::a,b`, keyed by bare symbol) and runRefsCrossFile's pair path (`a.ts::x,b.ts::y`, keyed by symbol or by the full `file::symbol` pair). Those were two loops written out separately and kept in step by hand, described in runRefsCrossFile's own docblock as mirroring this one -- same query construction, same `--callers`/`--limit`/`--top`/`--grep`/`--exclude-tests`/`--json` handling, differing only in where each target's `file` and output key come from. Keeping two copies of that in step by hand is how they drift, and they already had: only the same-file loop carried `hiddenByGrep`. Prints directly and returns a bare exit code rather than `{text, code}`, per runRefs's own existing convention. */
function renderRefsTargets(targets: RefsTarget[], opts: RefsOptions): number {
  // An overloaded `Class.method` target would otherwise print "(no references found)" for a symbol that exists: refuse the whole request with the @line picks, as the single-symbol form does.
  for (const { file, symbol } of targets) {
    if (file === undefined || !symbol.includes('.')) continue
    const qualified = resolveQualifiedSpec(`${file}::${symbol}`, opts.projectRoot ?? process.cwd())
    if (qualified?.kind !== 'ambiguous') continue
    emitErr(formatCommandError(new CliError(formatAmbiguity(qualified.symbol, qualified.file, qualified.candidates, opts.projectRoot, 'refs').split('\n'))))
    return 1
  }
  // Every entry uses the same envelope shape as the single-symbol `refs`/`symbol`/`skeleton`/ `outline` JSON output ({ items, truncated, totalCount }), whether or not it was truncated — a JSON consumer should never have to branch on shape depending on truncation. `--top` opts into a distinct, deliberately different envelope ({ fileCounts, totalFiles, totalRefs, shown }) since the caller explicitly asked for the grouped summary shape instead.
  const jsonOut: Record<string, RefsJsonEntry> = {}
  let anyFound = false
  // A target whose references --grep filtered out entirely is an answer, not a miss: the single-symbol path prints that notice on stdout and exits 0, so a call whose every target was filtered must too, rather than reporting the same outcome as a failure because two names were asked for instead of one.
  let anyFilteredByGrep = false
  const lines: string[] = []
  const refRows: RefEntry[] = []
  const noticed = new Set<string>()
  let coverageRoot: string | undefined
  for (const { file, symbol } of targets) {
    const lacking = refuseNameFileLacks(file, symbol, opts)
    if (lacking !== undefined) return lacking
  }
  for (const { file, symbol, key } of targets) {
    if (file !== undefined) printFallbackNotice(`${file}::${symbol}`, opts, noticed)
    const { queryOpts, defFileHint, results, preScanCount, scanLimit, suppressed, preGrepCount, clientFiltered, filteredTotal, setAsideRows, nameOnlyFiles, mineFirstNote } = settledRefs(() => collectRefs(symbol, file, opts), opts)
    if (mineFirstNote !== undefined) emitErr(mineFirstNote)
    if (setAsideRows > 0) emitErr(setAsideNotice(setAsideRows, echoedValue(symbol)))
    const nameOnlyDetail: TypedSetAside = { rows: 0, ...(nameOnlyFiles !== undefined ? { nameOnly: nameOnlyFiles } : {}) }
    const nameOnlyLine = nameOnlyNotice(nameOnlyDetail, echoedValue(symbol))
    if (nameOnlyLine !== '') emitErr(nameOnlyLine)
    // The reason a name has no references, the one the single form gives: only for a plain miss, since a grep-filtered or test-only zero already has its own notice.
    const plainMiss = results.length === 0 && !(opts.grep !== undefined && preGrepCount > 0) && !(opts.excludeTests === true && suppressed > 0)
    const missReasons: string[] = []
    if (plainMiss) {
      const verdict = zeroRefsReason(queryOpts.name ?? symbol, file !== undefined, queryOpts, defFileHint, opts)
      missReasons.push(verdict.message)
      if (verdict.partialNote !== undefined) missReasons.push(verdict.partialNote)
      if (verdict.textNote !== undefined) missReasons.push(verdict.textNote)
    }
    coverageRoot = queryOpts.rootDir
    if (results.length > 0) anyFound = true
    else if (opts.grep !== undefined && preGrepCount > 0) anyFilteredByGrep = true
    // A loop, not a spread: spreading a row-count-sized array into push throws past ~140k rows.
    for (const ref of results) refRows.push(ref)
    if (opts.json === true) {
      // Same omit-when-zero `hiddenByGrep` the single-spec JSON path emits, per target here: a symbol whose entry is `items: []` because --grep matched none of its references must not be indistinguishable from one that genuinely has none.
      const hiddenByGrep = opts.grep !== undefined ? preGrepCount - (filteredTotal ?? results.length) : 0
      const withHidden = <T extends object>(payload: T): T => ({ ...payload, ...(hiddenByGrep > 0 ? { hiddenByGrep } : {}), ...setAsideJson(nameOnlyDetail) })
      if (opts.top !== undefined && missReasons.length === 0) {
        jsonOut[key] = withHidden(topFilesJsonPayload(results, opts.top, topWindowLimit(opts, results.length)))
      } else if (missReasons.length > 0) {
        jsonOut[key] = { items: [], truncated: false, totalCount: 0, reason: missReasons.join('; ') }
      } else {
        // `results` is already truncated by queryRefs's own SQL `LIMIT` (opts.limit, or the default 100) before guardJsonRows ever sees it, so capped.totalCount (== results.length) is not the real number of matching refs -- countRefs reruns the same filters with no LIMIT to report an honest total (same fix as runSymbol's countSymbols call). Under --exclude-tests or --grep, countRefs has no way to rerun that filter, so filteredTotal (the pre-slice filtered count, already scanned with full headroom above) is the honest total. The `-C` windows are part of each printed row, so the cap measures the rows with them.
        const capped = guardJsonRows(refsJsonItems(results, opts.context ?? 0))
        const trueTotal = clientFiltered ? (filteredTotal ?? results.length) : countRefs(queryOpts)
        jsonOut[key] = withHidden({ items: capped.items, truncated: capped.truncated || trueTotal > results.length, totalCount: trueTotal })
      }
      continue
    }
    if (results.length === 0) {
      // Distinguish "--grep matched none of the N references that do exist" for this target from a genuine absence -- same trap already fixed for dead/deps/types, and checked first so it takes priority over the --exclude-tests message below.
      if (opts.grep !== undefined && preGrepCount > 0) {
        lines.push(`${key}: ${grepFilteredToEmptyNotice(preGrepCount, opts.grep ?? '', 'reference', 'references').trim()}`)
        continue
      }
      // A symbol referenced only from tests must not read as unreferenced here either -- same reasoning as the single-spec path above. Flag-absent output is untouched: suppressed is always 0 then.
      lines.push(opts.excludeTests === true && suppressed > 0 ? `${key}: (no non-test references found; ${excludeTestsHiddenNote(suppressed)})` : `${key}: (no references found)`)
      for (const reason of missReasons) lines.push(`  ${reason}`)
      continue
    }
    lines.push(`${key}:`)
    if (opts.top !== undefined) {
      lines.push(...renderTopFilesSummary(results, opts.top, suppressed, topWindowLimit(opts, results.length)))
    } else if (opts.callers === true) {
      if (opts.excludeTests === true && suppressed > 0) lines.push(`  ${countNoun(results.length, 'reference')} (${excludeTestsHiddenNote(suppressed)})`)
      for (const line of renderCallerGroups(results, opts.context ?? 0)) lines.push(line)
    } else {
      if (opts.excludeTests === true && suppressed > 0) lines.push(`  ${countNoun(results.length, 'reference')} (${excludeTestsHiddenNote(suppressed)})`)
      for (const ref of results) lines.push(...renderRefLines(ref, opts.context ?? 0))
    }
    // Per target, not once for the whole call: each name has its own total, and a single footer under the last block would read as applying to all of them. `--top` renders its own note.
    if (opts.top === undefined) {
      const notice = truncationNotice(
        results.length,
        opts.limit ?? 100,
        () => refsTotal(clientFiltered, filteredTotal, results.length, () => countRefs(queryOpts), preScanCount, scanLimit),
        'references',
        '--limit',
      )
      if (notice !== null) lines.push(`  token-goat: ${notice}`)
    }
  }
  warnIfFilesStale(refRows.map((r) => r.filePath), 'refs', opts.top === undefined ? refRows.length : STALE_CHECK_FILE_CAP)
  const fullSourceBytes = refsSearchBaselineBytes(refRows)
  // The JSON answer is a map keyed by symbol, so the line goes to stderr in both modes; once for the call, only when an answer was found.
  const partialLine = anyFound ? partialCoverageLine(coverageRoot, opts) : undefined
  if (partialLine !== undefined) emitErr(partialLine)
  if (opts.json === true) {
    const text = redactReadJson(jsonOut)
    emit(text)
    if (anyFound) recordReadStat('symbol_read', fullSourceBytes, text, opts.spec)
    return anyFound || anyFilteredByGrep ? 0 : 1
  }
  // Every target missed, so the call failed: its per-target reasons are the error, written to stderr under one token-goat: line as the single-symbol miss is, never to stdout beside an exit 1. Under --json the map above stays the stdout answer, as writeCommandFailure keeps a --json body.
  if (!anyFound && !anyFilteredByGrep) {
    emitErr(formatCommandError(new CliError(lines)))
    return 1
  }
  const text = lines.join('\n')
  emitGuarded(text, 'symbol')
  if (anyFound) recordReadStat('symbol_read', fullSourceBytes, text, opts.spec)
  return 0
}

/** Handle ``token-goat refs <spec>``. A comma-separated spec (`a,b,c` or `file::a,b`) merges the references of several symbols into one call, each group headed by its symbol name; a single symbol keeps the original behavior verbatim via {@link runRefsSingle}. */
export function runRefs(opts: RefsOptions): number {
  return withGoneMemo(() => runRefsMemoized(opts))
}

function runRefsMemoized(opts: RefsOptions): number {
  // A limit of 0 (or negative) would translate to SQL `LIMIT 0`, which always returns zero rows regardless of whether references exist -- silently reporting "no references found" for a symbol that's actually referenced. Reject it explicitly instead of querying with it. Both callers (this multi-symbol path and the single-symbol runRefsSingle it delegates to) are covered by this one check since runRefsSingle is never called from outside this file.
  if (opts.limit !== undefined && opts.limit <= 0) {
    emitErr(formatCommandError(`--limit must be a positive number, got: ${echoedValue(String(opts.limit))}`))
    return 1
  }
  // Same reasoning: --top 0 (or negative) is never a meaningful request -- reject explicitly rather than silently rendering an empty summary.
  if (opts.top !== undefined && opts.top <= 0) {
    emitErr(formatCommandError(`--top must be a positive number, got: ${echoedValue(String(opts.top))}`))
    return 1
  }

  // Same confinement the file-spec read commands enforce, applied before any query: an explicit --project or an out-of-root file in the spec would otherwise re-open the channel that refsRootDir closes for the bare-name form.
  const { root: confinedRoot, denial: projectDenial } = resolveProjectConfinement(opts.projectRoot)
  if (projectDenial !== null) {
    emitErr(formatCommandError(projectDenial))
    return 1
  }
  if (confinedRoot !== null) {
    for (const file of refsSpecFiles(opts.spec, opts.projectRoot)) {
      const denial = confinementRefusal('This file', resolveSpecPath(file, opts.projectRoot ?? process.cwd()), confinedRoot)
      if (denial !== null) {
        emitErr(formatCommandError(denial))
        return 1
      }
    }
  }

  // Cross-file multi-spec `src/a.ts::fnA,src/b.ts::fnB`. Checked before the single-file `::` handling below for the same reason runRead/runSection check it first (see parseCrossFileMultiSpec) -- parseMultiRefsSpec's findSpecSeparator is a lastIndexOf('::'), so a spec crossing a file boundary would otherwise fold into one bogus file/symbol-list pair and silently miss every symbol but the last (the reported bug: `refs "a.ts::x,b.ts::y"` parsed as file=`a.ts::x,b.ts` symbol=`y`, that nonexistent file matched nothing, and a referenced symbol was reported as unreferenced). parseCrossFileMultiSpec already declines (falling through here unchanged) for every spec the single-file path below already handles correctly, including the pre-existing same-file `file::a,b` multi-symbol form.
  const crossFilePairs = parseCrossFileMultiSpec(opts.spec)
  if (crossFilePairs !== null) return runRefsCrossFile(crossFilePairs, opts)

  const { file, symbols } = parseMultiRefsSpec(opts.spec, opts.projectRoot)
  if (symbols.length <= 1) return runRefsSingle(opts)

  return renderRefsTargets(
    symbols.map((symbol) => ({ file, symbol, key: symbol })),
    opts,
  )
}

/** Cross-file refs, e.g. `src/a.ts::fnA,src/b.ts::fnB`. Renders through the shared renderRefsTargets above, same as runRefs's same-file multi-symbol path -- the two used to be separate loops kept in step by hand. What is local to this form is the `keyFor` rule it shares with runSectionCrossFile/runReadMulti: one distinct file across all pairs keys by bare symbol (matches today's same-file `refs "file::a,b"` output byte-for-byte), more than one keys by the full `file::symbol` pair so two files contributing the same symbol name stay distinct. */
function runRefsCrossFile(pairs: { file: string; symbol: string }[], opts: RefsOptions): number {
  const distinctFiles = new Set(pairs.map((p) => p.file))
  const keyFor = (p: { file: string; symbol: string }): string => (distinctFiles.size === 1 ? p.symbol : `${p.file}::${p.symbol}`)
  return renderRefsTargets(
    pairs.map((p) => ({ file: p.file, symbol: p.symbol, key: keyFor(p) })),
    opts,
  )
}

type ZeroRefsVerdict = { kind: 'unknown' | 'blind' | 'none'; message: string; /** The message as separate lines, for the single form's CliError; `message` joins them for the multi-name form. */ lines?: string[]; partialNote?: string; textNote?: string; rootDir: string }

const TEXT_MATCH_SHOWN = 5
const TEXT_MATCH_SCAN_CAP = 200
const TEXT_MATCH_FILE_CAP = 400

/** One line saying where a name with no reference row is still written in a body (a string, a table, a reflective call), or undefined when nowhere. These are text matches, not recorded references, and the answer to the query stays "none". The same body check `dead` runs, over at most TEXT_MATCH_FILE_CAP files, each read once. */
function textMatchNote(symName: string, rootDir: string, defs: readonly SymbolEntry[]): string | undefined {
  const all = keepAllowedRows(querySymbols({ rootDir, limit: UNBOUNDED_QUERY_LIMIT }), (r) => r.filePath).filter((r) => !isIgnoredIndexPath(r.filePath, rootDir))
  const files = new Set<string>()
  const scanned = all.filter((r) => files.has(r.filePath) || (files.size < TEXT_MATCH_FILE_CAP && files.add(r.filePath).size > 0))
  const cache = new Map<string, readonly string[] | null>()
  const readLines = (file: string): readonly string[] | null => {
    if (!cache.has(file)) {
      try {
        cache.set(file, readFileText(file)?.split(/\r\n|\r|\n/) ?? null)
      } catch {
        cache.set(file, null)
      }
    }
    return cache.get(file) ?? null
  }
  const found = textMatchesOfName(symName, defs, scanned, readLines, TEXT_MATCH_SHOWN, TEXT_MATCH_SCAN_CAP)
  if (found.total === 0) return undefined
  const where = found.places.map((p) => `${refsDisplayPath(p.file)}:${p.line}`).join(', ')
  const more = found.total > found.places.length ? ` and ${found.total - found.places.length}${found.capped ? '+' : ''} more` : ''
  return displaySafeText(`${countNoun(found.total, 'text match', 'text matches')}${found.capped ? '+' : ''} for ${symName} (text matches, not recorded references): ${where}${more}`)
}

/** Why a name came back with no references and nothing was filtered away: it is not indexed, its language or kind is never traced, or it is indexed and unreferenced. Shared by the single form, which prints it as the error, and the multi-name form, which prints it under each such name. Resolved only once the query already came back empty. */
function zeroRefsReason(symName: string, hasFile: boolean, queryOpts: { rootDir?: string | undefined }, defFileHint: string | undefined, opts: RefsOptions): ZeroRefsVerdict {
  // Distinguish "not indexed at all" from "indexed, genuinely zero references" -- the latter keeps its message byte-identical (see unknownSymbolSuggestion's own doc comment for why this matters).
  const rootDir = (hasFile ? queryOpts.rootDir : undefined) ?? opts.projectRoot ?? resolveProjectRoot({ project: process.cwd() })
  // Fetched as rows rather than as a bare existence count, because the defining file's LANGUAGE decides whether an empty result is an answer at all: parser.ts's REF_LANGUAGES walks call sites for nine tree-sitter languages only, and for a file outside that set the refs table is empty by construction.
  const defRows = querySymbols({ name: symName, rootDir, limit: REF_BLIND_DEF_PROBE_LIMIT })
  if (defRows.length === 0) {
    const lines = [`Symbol not found: ${echoedValue(symName)}`, ...unknownSymbolSuggestion(symName, rootDir)]
    return { kind: 'unknown', message: lines.join('\n'), lines, rootDir }
  }
  // When EVERY file defining this name is in a language whose call sites are never indexed, "No references found" is a statement about token-goat's index that reads as a statement about the code, so say which it is.
  const defPaths = defFileHint !== undefined ? [defFileHint] : defRows.map((r) => r.filePath)
  const firstDefPath = defPaths[0]
  if (firstDefPath !== undefined && defPaths.every((fp) => !isRefIndexedFile(fp))) {
    return { kind: 'blind', message: refBlindLanguageNotice(symName, detectLanguageOfFile(firstDefPath), refsDisplayPath(firstDefPath)), rootDir }
  }
  // The kind half of the same gate, the one that fires in TypeScript, where an interface is annotated everywhere and referenced nowhere as a value.
  const kindRows = defFileHint !== undefined ? querySymbols({ name: symName, filePath: defFileHint, rootDir, limit: REF_BLIND_DEF_PROBE_LIMIT }) : defRows
  const kindVerdict = refBlindKindVerdict(kindRows)
  if (kindVerdict.allBlind) return { kind: 'blind', message: refBlindKindNotice(symName, kindVerdict.blindKinds), rootDir }
  const textNote = textMatchNote(symName, rootDir, defRows)
  // A partial answer presented as a whole one is the same defect as a refusal that was not needed: the other definitions were genuinely searched, so the message stands, but the ref-blind ones it cannot speak for are named rather than dropped.
  return {
    kind: 'none',
    message: `No references found for ${echoedValue(symName)}`,
    ...(kindVerdict.blindCount > 0 ? { partialNote: refBlindKindPartialNote(symName, kindVerdict.blindKinds, kindVerdict.blindCount, kindRows.length) } : {}),
    ...(textNote !== undefined ? { textNote } : {}),
    rootDir,
  }
}

/** Name the file that answered when a spec's own file is not on disk: on stdout, or on stderr under --json so the document stays parseable; once per file. */
function printFallbackNotice(spec: string, opts: RefsOptions, seen: Set<string>): void {
  const notice = fallbackNoticeForSpec(spec, opts.projectRoot)
  if (notice === null || seen.has(notice)) return
  seen.add(notice)
  if (opts.json === true) emitErr(notice)
  else emit(notice)
}

// limit: a file over this size is never scanned for a re-export, so a name in it is never refused. revisit-when: a refused name turns out to be re-exported from a file this large.
const NAME_SCAN_MAX_CHARS = 2_000_000

// A wildcard import or re-export provides names the file never spells: TypeScript `export *` and `export * as ns`, Dart `export 'x'`, Python `import *`, Rust `::*`, Java and Kotlin `.*;`, Go `import .`. TypeScript `import * as ns` is left out: it provides only the name it spells. Each pattern is a literal word then a bounded class, so none backtracks on hostile text.
const WILDCARD_REEXPORT = /\bexport\s*\*|\bexport\s+['"]|\bimport\s+\*(?!\s*as\b)|::\*|\.\*\s*;|\bimport\s+\.\s/

const IDENTIFIER_CHAR = /[\p{L}\p{N}_$]/u

/** True when `text` holds `name` with no identifier character against an edge of it that is itself an identifier character; a name's own `-`, `?`, `!`, `@` or `#` at an edge asks for no boundary there. */
function holdsWholeName(text: string, name: string): boolean {
  const chars = Array.from(name)
  const needBefore = IDENTIFIER_CHAR.test(chars[0] ?? '')
  const needAfter = IDENTIFIER_CHAR.test(chars[chars.length - 1] ?? '')
  for (let at = text.indexOf(name); at !== -1; at = text.indexOf(name, at + 1)) {
    const beforeChar = Array.from(text.slice(Math.max(0, at - 2), at)).pop() ?? ''
    const afterChar = Array.from(text.slice(at + name.length, at + name.length + 2))[0] ?? ''
    if (needBefore && IDENTIFIER_CHAR.test(beforeChar)) continue
    if (needAfter && IDENTIFIER_CHAR.test(afterChar)) continue
    return true
  }
  return false
}

/** True when the file's text holds the name as a whole word or holds a wildcard import or re-export, or when the file cannot be read: the index keeps no row for an import or a re-export, so the text is the only witness, and an unreadable or oversized file is no reason to refuse. */
function fileTextNamesIdentifier(filePath: string, name: string): boolean {
  try {
    const text = readFileText(filePath)
    if (text === null || text.length > NAME_SCAN_MAX_CHARS) return true
    return WILDCARD_REEXPORT.test(text) || holdsWholeName(text, name)
  } catch {
    return true
  }
}

/** Refuse a `file::name` whose indexed file holds no symbol of that name, in the words `callers` uses, instead of listing every same-named reference in the project. Left alone: a bare name, a file not indexed or not on disk, a dotted `Class.method` name, and a file whose text names it, as an import or a re-export does. */
function refuseNameFileLacks(file: string | undefined, symbol: string | undefined, opts: RefsOptions): number | undefined {
  if (file === undefined || symbol === undefined || symbol.includes('.')) return undefined
  const root = opts.projectRoot ?? process.cwd()
  if (fallbackNoticeForSpec(`${file}::${symbol}`, opts.projectRoot) !== null) return undefined
  const fileHint = resolveSpecPath(file, root)
  if (getFileEntry(fileHint) === null) return undefined
  if (querySymbols({ name: symbol, filePath: fileHint, limit: 1 }).length > 0) return undefined
  if (fileTextNamesIdentifier(fileHint, symbol)) return undefined
  emitErr(formatCommandError(`Symbol ${echoedValue(symbol)} not found in ${echoedValue(file)}`))
  return 1
}

/** Handle ``token-goat refs file::symbol``. */
function runRefsSingle(opts: RefsOptions): number {
  const { file, symbol } = parseReadSpec(opts.spec, opts.projectRoot)
  if (symbol !== undefined) printFallbackNotice(opts.spec, opts, new Set<string>())
  const lacking = refuseNameFileLacks(file, symbol, opts)
  if (lacking !== undefined) return lacking
  // A qualified `file::Parent.method` resolves to the method's own name plus its one definition, so refs are keyed by the real name and the typed tier knows which declaration is meant.
  const qualified = resolveQualifiedSpec(opts.spec, opts.projectRoot ?? process.cwd())
  // An overloaded `Class.method` is a real symbol with several definitions: list them with their @line picks, as `read` does, instead of reporting a literal dotted name as not found.
  if (qualified?.kind === 'ambiguous') {
    emitErr(formatCommandError(new CliError(formatAmbiguity(qualified.symbol, qualified.file, qualified.candidates, opts.projectRoot, 'refs').split('\n'))))
    return 1
  }
  const qualifiedDef = qualified?.kind === 'ok' ? qualified.entry : undefined
  const symName = qualifiedDef?.name ?? symbol ?? file
  // A bare-name spec parses as a file with no symbol, and names no defining file at all.
  const { queryOpts, defFileHint, results, preScanCount, scanLimit, suppressed, preGrepCount, clientFiltered, filteredTotal, setAsideRows, nameOnlyFiles, mineFirstNote } = settledRefs(() => collectRefs(symName, symbol !== undefined ? file : undefined, opts, qualifiedDef), opts)
  if (setAsideRows > 0) emitErr(setAsideNotice(setAsideRows, echoedValue(symName)))
  const nameOnlyDetail: TypedSetAside = { rows: 0, ...(nameOnlyFiles !== undefined ? { nameOnly: nameOnlyFiles } : {}) }
  const nameOnlyLine = nameOnlyNotice(nameOnlyDetail, echoedValue(symName))
  if (nameOnlyLine !== '') emitErr(nameOnlyLine)

  if (results.length === 0) {
    // Distinguish "--grep matched none of the N references that do exist" from a symbol that genuinely has no references (or none outside tests) -- same "filtered store renders as populated" trap already fixed for dead/deps/types. Checked first so it takes priority over the --exclude-tests message below when both filters are active and --grep is what zeroed the remaining set.
    if (opts.grep !== undefined && preGrepCount > 0) {
      // Exits 0, so under --json a prose notice would pair a success status with an unparseable body. Same `{items, truncated, totalCount}` envelope the populated branch emits, with the post-filter count; text mode keeps the human notice.
      if (opts.json === true) {
        // `hiddenByGrep` (brief --json's own convention) is what tells the consumer this empty envelope is a filtered view rather than a symbol with no references -- `totalCount: 0` alone reads identically for both.
        emit(displaySafeJson({ items: [], truncated: false, totalCount: 0, hiddenByGrep: preGrepCount }))
        return 0
      }
      emit(grepFilteredToEmptyNotice(preGrepCount, opts.grep ?? '', 'reference', 'references'))
      return 0
    }
    // "No references found" plus exit 1 for a symbol that IS referenced -- only from tests -- reads as "this symbol is unused", which invites deleting live code. Name the suppressed count so the filtered view is never mistaken for absence. Flag-absent output is untouched: suppressed is always 0 then.
    if (opts.excludeTests === true && suppressed > 0) {
      emitErr(formatCommandError(`No non-test references found for ${echoedValue(symName)} (${excludeTestsHiddenNote(suppressed)})`))
      return 1
    }
    const verdict = zeroRefsReason(symName, symbol !== undefined, queryOpts, defFileHint, opts)
    emitErr(formatCommandError(verdict.lines !== undefined ? new CliError(verdict.lines) : verdict.message))
    // An empty project index makes EVERY symbol look unindexed, so the real cause is surfaced instead of leaving a suggestion-free "not found" for a project that was simply never indexed.
    const { rootDir } = verdict
    if (verdict.kind === 'unknown' && opts.json !== true && isIndexEmptyForProject(globalDbPath(), rootDir)) emitErr(emptyIndexMessage(rootDir))
    if (verdict.kind !== 'none') return 1
    if (verdict.partialNote !== undefined) emitErr(verdict.partialNote)
    if (verdict.textNote !== undefined) emitErr(verdict.textNote)
    // Only paid after the query already came back empty, and only in text mode -- this branch already emits plain prose regardless of --json (there's no separate opts.json check here), so there's no JSON envelope to protect either way.
    if (opts.json !== true) {
      const indexNote = isIndexEmptyForProject(globalDbPath(), rootDir) ? emptyIndexMessage(rootDir) : indexCoverageLine(globalDbPath(), rootDir)
      if (indexNote !== undefined) emitErr(indexNote)
    }
    return 1
  }

  warnIfFilesStale(results.map((r) => r.filePath), 'refs', opts.top === undefined ? results.length : STALE_CHECK_FILE_CAP)
  const fullSourceBytes = refsSearchBaselineBytes(results)
  const partialLine = partialCoverageLine(queryOpts.rootDir, opts)
  if (partialLine !== undefined && opts.json !== true) emitErr(partialLine)

  if (opts.json === true) {
    let payload: RefsJsonEntry
    if (opts.top !== undefined) {
      payload = topFilesJsonPayload(results, opts.top, topWindowLimit(opts, results.length))
    } else {
      // Same "SQL LIMIT applied before totalCount is taken" fix as runRefs's per-symbol branch above. Same --exclude-tests/--grep honest-total reasoning as runRefs's per-symbol branch above. The `-C` windows are part of each printed row, so the cap measures the rows with them.
      const capped = guardJsonRows(refsJsonItems(results, opts.context ?? 0))
      const trueTotal = clientFiltered ? (filteredTotal ?? results.length) : countRefs(queryOpts)
      payload = { items: capped.items, truncated: capped.truncated || trueTotal > results.length, totalCount: trueTotal }
    }
    // Same omit-when-zero `hiddenByGrep` as the filtered-to-empty branch above, so a partially filtered page carries the count too rather than only the fully emptied one. Spread onto the emitted object rather than into `payload` so both `--top` and per-reference envelopes get it without either shape's interface growing an optional field the other never sets.
    const hiddenByGrep = opts.grep !== undefined ? preGrepCount - (filteredTotal ?? results.length) : 0
    const text = redactReadJson({ ...payload, ...(hiddenByGrep > 0 ? { hiddenByGrep } : {}), ...setAsideJson(nameOnlyDetail), ...(partialLine !== undefined ? { indexCoverage: partialLine } : {}) })
    emit(text)
    recordReadStat('symbol_read', fullSourceBytes, text, symName)
    return 0
  }

  const lines =
    opts.top !== undefined
      ? renderTopFilesSummary(results, opts.top, suppressed, topWindowLimit(opts, results.length))
      : opts.callers === true
        ? [...(opts.excludeTests === true && suppressed > 0 ? [`${countNoun(results.length, 'reference')} (${excludeTestsHiddenNote(suppressed)})`] : []), ...renderCallerGroups(results, opts.context ?? 0)]
        : [...(opts.excludeTests === true && suppressed > 0 ? [`${countNoun(results.length, 'reference')} (${excludeTestsHiddenNote(suppressed)})`] : []), ...results.flatMap((ref) => renderRefLines(ref, opts.context ?? 0, ''))]
  // `--top` renders its own elision note; the per-reference modes printed exactly `limit` lines and stopped, so 100 of 150 references read as "these are all of them". Same honest total the --json branch above computes, and only paid when the page came back full.
  const refsFooter = opts.top !== undefined ? '' : truncationFooter(results.length, opts.limit ?? 100, () => refsTotal(clientFiltered, filteredTotal, results.length, () => countRefs(queryOpts), preScanCount, scanLimit), 'references', '--limit')
  const text = lines.join('\n')
  // Guarded first, footer after: the overflow guard must not be able to trim off the very line that says how much was left out.
  const labels = [...new Set(results.map((ref) => displaySafeText(refsDisplayPath(ref.filePath))))]
  emit(guardText(text, 'symbol', undefined, labels) + refsFooter + (mineFirstNote !== undefined ? `\n${mineFirstNote}` : ''))
  recordReadStat('symbol_read', fullSourceBytes, text + refsFooter, symName)
  return 0
}

interface FileRefCount {
  readonly file: string
  readonly count: number
  /** Set only in `--top --json` output, and only when the file is gone from disk (same key `symbol --json` uses). */
  readonly deleted?: true
}

/** `--exclude-tests`: drops references whose call site is a test file, per {@link isTestFile}. Callers must query unbounded so this runs BEFORE any `--limit`/`--top` slicing, or the flag silently under-returns by letting suppressed test refs occupy slots ahead of the cutoff -- and no finite headroom is sufficient, since the rows are ordered alphabetically rather than by relevance. */
function applyExcludeTestsFilter(refs: RefEntry[], root: string | undefined): { refs: RefEntry[]; suppressed: number } {
  // The display form of a folder is worked out once and each file's own name is appended, so the filesystem walk behind toDisplayPath follows the folders, not the rows.
  const folderDisplay = new Map<string, string>()
  const displayOf = (filePath: string): string => {
    const cut = filePath.lastIndexOf('/')
    if (cut <= 0) return toDisplayPath(root, filePath)
    const folder = filePath.slice(0, cut)
    let shown = folderDisplay.get(folder)
    if (shown === undefined) {
      shown = toDisplayPath(root, folder)
      folderDisplay.set(folder, shown)
    }
    const name = filePath.slice(cut + 1)
    return shown === '.' ? name : `${shown}/${name}`
  }
  const filtered = refs.filter((r) => !isTestFile(displayOf(r.filePath)))
  return { refs: filtered, suppressed: refs.length - filtered.length }
}

/** Groups `refs` by file, counting occurrences per file and sorting by count descending (ties broken alphabetically by path for stable output). */
function groupRefsByFile(refs: RefEntry[]): FileRefCount[] {
  const byFile = new Map<string, number>()
  for (const ref of refs) byFile.set(ref.filePath, (byFile.get(ref.filePath) ?? 0) + 1)
  return [...byFile.entries()]
    .map(([file, count]) => ({ file, count }))
    // Ordinal (not locale-aware) tiebreak -- an unlocaled localeCompare() sorts differently across Node's small-icu vs full-icu builds and different system default locales, making the truncation-affecting top-N ranking nondeterministic across machines/CI runners.
    .sort((a, b) => b.count - a.count || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
}

/** The `--limit` that capped a `--top` scan, when the scan filled it: the file counts then cover only that window, not every reference. */
function topWindowLimit(opts: RefsOptions, rows: number): number | undefined {
  return opts.top !== undefined && opts.limit !== undefined && rows >= opts.limit ? opts.limit : undefined
}

/** Renders the `--top N` grouped-by-file summary: a header line with total refs/files, then one `count  file` line per shown file, then an elision note naming exactly how many files and refs were dropped (never a silent truncation -- see this repo's no-silent-caps convention). `suppressed`, when > 0, appends an additive note naming how many test-file references `--exclude-tests` hid -- omitted entirely (byte-identical to today) whenever it's 0/undefined. */
function renderTopFilesSummary(refs: RefEntry[], topN: number, suppressed?: number, windowLimit?: number): string[] {
  const grouped = groupRefsByFile(refs)
  const shown = grouped.slice(0, topN)
  const suppressedNote = suppressed !== undefined && suppressed > 0 ? ` (${excludeTestsHiddenNote(suppressed)})` : ''
  const lines = [`${countNoun(refs.length, 'reference')} across ${countNoun(grouped.length, 'file')} (showing top ${shown.length})${suppressedNote}`]
  for (const { file, count } of shown) lines.push(`  ${count}  ${refsDisplayPath(file)}${goneSuffix(file)}`)
  const omittedFiles = grouped.length - shown.length
  if (omittedFiles > 0) {
    const shownRefs = shown.reduce((sum, g) => sum + g.count, 0)
    lines.push(forClient(`  ...(${countNoun(omittedFiles, 'more file')}, ${countNoun(refs.length - shownRefs, 'more reference')} elided; use a higher --top to see more)`))
  }
  if (windowLimit !== undefined) lines.push(`token-goat: counts cover only the first ${countNoun(windowLimit, 'reference')} (--limit ${windowLimit}); rerun with a higher --limit to count more`)
  return lines
}

/** The `--top N` JSON envelope: ranked-by-count file list plus the totals needed to know how much was elided, without ever including a per-reference line (that's the point of the mode). */
interface RefsTopJsonEntry {
  readonly fileCounts: FileRefCount[]
  readonly totalFiles: number
  readonly totalRefs: number
  readonly shown: number
  readonly truncated?: boolean
}

function topFilesJsonPayload(refs: RefEntry[], topN: number, windowLimit?: number): RefsTopJsonEntry {
  const grouped = groupRefsByFile(refs)
  const shown = grouped.slice(0, topN)
  // Same display spelling as the text `--top` summary this envelope mirrors -- see refsDisplayPath.
  return { fileCounts: shown.map((g) => ({ ...g, file: refsDisplayPath(g.file), ...(fileIsGone(g.file) ? { deleted: true } : {}) })), totalFiles: grouped.length, totalRefs: refs.length, shown: shown.length, ...(windowLimit !== undefined ? { truncated: true } : {}) }
}

type RefsJsonEntry = { items: RefEntry[]; truncated: boolean; totalCount: number; reason?: string } | RefsTopJsonEntry

function renderCallerGroups(refs: RefEntry[], contextLines = 0): string[] {
  const byFile = new Map<string, RefEntry[]>()
  for (const ref of refs) {
    const bucket = byFile.get(ref.filePath)
    if (bucket !== undefined) {
      bucket.push(ref)
    } else {
      byFile.set(ref.filePath, [ref])
    }
  }
  const lines: string[] = []
  for (const [file, fileRefs] of byFile) {
    const displayPath = refsDisplayPath(file)
    lines.push(`${displaySafeText(displayPath)}:${goneSuffix(file)}`)
    for (const ref of fileRefs) {
      lines.push(`  :${ref.line}  ${ref.context !== '' ? displaySafeText(ref.context) : '(module scope)'}`)
      const window = buildContextWindow(file, ref.line, contextLines)
      if (window !== null) lines.push(...renderContextWindow(displaySafeText(displayPath), ref.line, window, '', '    '))
    }
  }
  return lines
}

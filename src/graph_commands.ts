/** CLI command handlers for code-graph commands. Implements callers, call-chain, and impact, and re-exports the full code graph public API across traversal, inspection, and analysis submodules. */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { randomUUID } from 'node:crypto'

import { countRefsByFile, querySymbols, queryRefs, searchSymbolsFts } from './index_reader.js'
import { toDisplayPath, displaySafeJson, displaySafeText } from './paths.js'
import { redactReadJson, redactReadText } from './fence_cap.js'
import { echoedValue, quotedArg } from './hint_suggestion_guard.js'
import { resolveSpecPath } from './spec_path.js'
import { resolveProjectRoot } from './project.js'
import { specScopeRoot } from './read_spec.js'
import {
  REF_BLIND_DEF_PROBE_LIMIT,
  isRefIndexedFile,
  refBlindLanguageNotice,
  refBlindKindNotice,
  refBlindKindPartialNote,
} from './ref_blindness.js'
import { detectLanguageOfFile } from './parser_types.js'
import { createDefaultImportIndex, mergeDefaultImportRefs } from './default_import_refs.js'
import { guardJsonRows, healStaleIndex, healStaleResultFiles, readFileText, resolveBody, warnIfFilesStale } from './read_commands.js'
import { formatAmbiguity } from './read_spec.js'
import { dropDeniedRows, keepAllowedRows } from './read_deny.js'
import type { RefEntry, SymbolEntry } from './parser_types.js'
import { unknownSymbolSuggestion } from './read_suggest.js'
import {
  isTestFile,
  compileGrepMatcher,
  excludeTestsHiddenNote,
  countNoun,
  resolveOnPath,
} from './util.js'
import { grepFilteredToEmptyNotice } from './filter_notice.js'
import { EXTERNAL_TOOL_TIMEOUT_MS, spawnCommandFor } from './process_util.js'
import { spawnOwned, type OwnedChild } from './process_tree.js'
import { buildContextWindow, renderContextWindow } from './util_context.js'
import { globalDbPath } from './constants.js'
import { isIndexEmptyForProject, emptyIndexMessage, indexCoverageLine } from './index_health.js'
import { fenceUntrustedFileContent } from './injection_scan.js'
import { redactSecrets } from './secret_redact.js'
import { createTypedRefsSession, type TypedSetAside } from './ts_refs.js'

import {
  DEFAULT_REF_QUERY_LIMIT,
  UNBOUNDED_REF_LIMIT,
  enclosingSymbol,
  walkCallChainNodes,
  type ChainNode,
  resolveGraphSpec,
  parseGraphSymbolSpec,
  scopeRefsToDefinition,
  scopeRefsToDefinitions,
  type ScopeRequest,
  buildFileSymCache,
  resolveCallers,
  queryCallGraphCallers,
  refBlindKindVerdict,
  setAsideNotice,
  nameOnlyNotice,
  setAsideJson,
} from './graph_traversal.js'
import { compareImpactHops } from './impact_order.js'
import { emit, emitErr } from './emit.js'
import { fallbackNoticeForSpec, resolveSymbolSpec } from './read_spec.js'
import { CliError, formatCommandError, formatIndexSearchFailure } from './command_error.js'

// Re-export all graph traversal, inspection, and analysis APIs for 100% backward compatibility
export * from './graph_traversal.js'
export * from './graph_inspection.js'
export * from './graph_analysis.js'
export { isTestFile }

/** Reindexes the file a `file::name` spec names when it changed since it was indexed, as resolveSymbolSpec does, so a function added since is found rather than reported as not in its file. */
function healNamedFile(spec: string, cwdRoot: string): void {
  const { file } = parseGraphSymbolSpec(spec)
  if (file !== undefined) healStaleIndex(resolveSpecPath(file, cwdRoot))
}

/** Prints the pick-one list `read` prints for an overloaded `file::Class.method` and returns the exit code. */
function refuseAmbiguousSpec(command: string, ambiguous: NonNullable<ReturnType<typeof resolveGraphSpec>['ambiguous']>, rootDir: string): number {
  emitErr(formatCommandError(new CliError(formatAmbiguity(ambiguous.symbol, ambiguous.file, ambiguous.candidates, rootDir, command).split('\n'))))
  return 1
}

// ---- callers ----------------------------------------------------------------

export interface CallersOptions {
  symbol: string
  json?: boolean
  limit?: number
  context?: number
  excludeTests?: boolean
  grep?: string
}

/** The name's ref total without the denied files: one count per file, one Read verdict per file. A denied file is not named here. */
function allowedRefTotal(name: string, rootDir: string): number {
  let total = 0
  const perFile = new Map(countRefsByFile({ name, rootDir }).map((r) => [r.file, r.count] as const))
  for (const file of keepAllowedRows([...perFile.keys()], (f) => f)) total += perFile.get(file) ?? 0
  return total
}

export function runCallers(opts: CallersOptions): number {
  if (opts.limit !== undefined && opts.limit <= 0) {
    emitErr(formatCommandError(`--limit must be a positive number, got: ${echoedValue(String(opts.limit))}`))
    return 1
  }

  const cwdRoot = resolveProjectRoot({ project: process.cwd() })
  const scope = specScopeRoot(opts.symbol, cwdRoot)
  if (scope.denial !== null) {
    emitErr(formatCommandError(scope.denial))
    return 1
  }
  const rootDir = scope.root
  healNamedFile(opts.symbol, cwdRoot)
  const { name, file, def, ambiguous } = resolveGraphSpec(opts.symbol, cwdRoot)
  if (ambiguous !== undefined) return refuseAmbiguousSpec('callers', ambiguous, rootDir)
  const fallbackNotice = file !== undefined ? fallbackNoticeForSpec(opts.symbol, cwdRoot) : null
  if (fallbackNotice !== null) {
    if (opts.json === true) emitErr(fallbackNotice)
    else emit(fallbackNotice)
  }
  let fileHint = file !== undefined ? resolveSpecPath(file, cwdRoot) : undefined
  if (fileHint !== undefined && fallbackNotice !== null && querySymbols({ name, filePath: fileHint, limit: 1 }).length === 0) {
    // The named file is not on disk and the notice said which file answered: look the symbol up in that one.
    const answered = resolveSymbolSpec(opts.symbol, false, cwdRoot)
    if (answered.kind === 'ok') fileHint = answered.entry.filePath
  }
  if (fileHint !== undefined && querySymbols({ name, filePath: fileHint, limit: 1 }).length === 0) {
    emitErr(formatCommandError(`Symbol ${echoedValue(name)} not found in ${echoedValue(file ?? '')}`))
    return 1
  }

  const unbounded = opts.excludeTests === true || opts.grep !== undefined || fileHint !== undefined
  const requestedLimit = opts.limit ?? DEFAULT_REF_QUERY_LIMIT
  const newReport = (): { scannedRows: number; deniedRows: number; notedDenials: Set<string>; setAsideRows: number; setAsideDetail?: TypedSetAside } => ({ scannedRows: 0, deniedRows: 0, notedDenials: new Set<string>(), setAsideRows: 0 })
  let report = newReport()
  let probed = resolveCallers(name, unbounded ? opts.limit : requestedLimit + 1, fileHint, rootDir, unbounded, def, report)
  // A caller's line comes from the index, so a file edited since is refreshed and the query asked again: the first answer would print pre-edit line numbers.
  if (healStaleResultFiles(probed.map((e) => e.file)).healed) {
    report = newReport()
    probed = resolveCallers(name, unbounded ? opts.limit : requestedLimit + 1, fileHint, rootDir, unbounded, def, report)
  }
  // A full window hides allowed callers only when a denied row was dropped from it: then count them in full.
  const windowFull = !unbounded && report.scannedRows > requestedLimit
  const fullScan = windowFull && report.deniedRows > 0
  const allowedCallers = fullScan ? resolveCallers(name, undefined, fileHint, rootDir, true, def, report) : probed
  const sqlTruncated = windowFull && (!fullScan || allowedCallers.length > requestedLimit)
  const resolved = windowFull ? (fullScan ? allowedCallers : probed).slice(0, requestedLimit) : probed
  if (report.setAsideRows > 0) emitErr(setAsideNotice(report.setAsideRows, echoedValue(opts.symbol), report.setAsideDetail))
  if (nameOnlyNotice(report.setAsideDetail, echoedValue(opts.symbol)) !== '') emitErr(nameOnlyNotice(report.setAsideDetail, echoedValue(opts.symbol)))

  const suppressed = opts.excludeTests === true ? resolved.filter((e) => isTestFile(toDisplayPath(rootDir, e.file))).length : 0
  let filtered = opts.excludeTests === true ? resolved.filter((e) => !isTestFile(toDisplayPath(rootDir, e.file))) : resolved

  const preGrepCount = filtered.length
  const matchesGrep = opts.grep !== undefined ? compileGrepMatcher(opts.grep) : undefined
  if (matchesGrep !== undefined) filtered = filtered.filter((e) => matchesGrep(e.caller))
  const entries = unbounded ? filtered.slice(0, opts.limit ?? 500) : filtered
  // A cut's total: the full scan's allowed count when one ran, else the allowed count per file, from the refs table.
  const totalCallers = sqlTruncated ? (fullScan ? allowedCallers.length : allowedRefTotal(name, rootDir)) : filtered.length

  if (entries.length === 0) {
    if (matchesGrep !== undefined && preGrepCount > 0) {
      if (opts.json === true) {
        emit(displaySafeJson({ items: [], truncated: false, totalCount: 0, hiddenByGrep: preGrepCount }))
        return 0
      }
      emit(grepFilteredToEmptyNotice(preGrepCount, opts.grep ?? '', 'caller', 'callers'))
      return 0
    }
    if (opts.excludeTests === true && suppressed > 0) {
      if (opts.json === true) {
        emit(displaySafeJson({ items: [], truncated: false, totalCount: 0, hiddenByExcludeTests: suppressed }))
        return 1
      }
      emitErr(formatCommandError(`No non-test references found for ${echoedValue(opts.symbol)} (${excludeTestsHiddenNote(suppressed)})`))
      return 1
    }

    const defRows = querySymbols({ name, rootDir, limit: REF_BLIND_DEF_PROBE_LIMIT })
    if (defRows.length === 0) {
      emitErr(formatCommandError(new CliError([`Symbol not found: ${echoedValue(opts.symbol)}`, ...unknownSymbolSuggestion(name, rootDir)])))
      if (opts.json !== true && isIndexEmptyForProject(globalDbPath(), rootDir)) emitErr(emptyIndexMessage(rootDir))
      return 1
    }

    const defPaths = fileHint !== undefined ? [fileHint] : defRows.map((r) => r.filePath)
    const firstDefPath = defPaths[0]
    if (firstDefPath !== undefined && defPaths.every((fp) => !isRefIndexedFile(fp))) {
      emitErr(formatCommandError(refBlindLanguageNotice(name, detectLanguageOfFile(firstDefPath), toDisplayPath(rootDir, firstDefPath))))
      return 1
    }

    const kindRows = fileHint !== undefined ? querySymbols({ name, filePath: fileHint, limit: REF_BLIND_DEF_PROBE_LIMIT }) : defRows
    const kindVerdict = refBlindKindVerdict(kindRows)
    if (kindVerdict.allBlind) {
      emitErr(formatCommandError(refBlindKindNotice(name, kindVerdict.blindKinds)))
      return 1
    }
    emitErr(formatCommandError(`No references found for ${echoedValue(opts.symbol)}`))
    if (kindVerdict.blindCount > 0) emitErr(refBlindKindPartialNote(name, kindVerdict.blindKinds, kindVerdict.blindCount, kindRows.length))
    if (opts.json !== true) {
      const indexNote = isIndexEmptyForProject(globalDbPath(), rootDir) ? emptyIndexMessage(rootDir) : indexCoverageLine(globalDbPath(), rootDir)
      if (indexNote !== undefined) emitErr(indexNote)
    }
    return 1
  }

  warnIfFilesStale(entries.map((e) => e.file), 'callers')
  const contextLines = opts.context ?? 0
  // The list is made of index rows, so a file the index never saw cannot show up in it: a short list from a partly indexed project says so.
  const partialLine = indexCoverageLine(globalDbPath(), rootDir, true)
  if (partialLine !== undefined && opts.json !== true) emitErr(partialLine)

  if (opts.json === true) {
    const withContext = contextLines > 0
      ? entries.map((e) => ({ ...e, contextLines: buildContextWindow(e.file, e.line, contextLines) ?? [] }))
      : entries
    const rows = withContext.map((e) => {
      const displayPath = toDisplayPath(rootDir, e.file)
      return { ...e, file: displayPath, filePath: displayPath }
    })
    const capped = guardJsonRows(rows)
    const limitTruncated = entries.length < filtered.length || sqlTruncated
    const hiddenByGrep = preGrepCount - filtered.length
    emit(redactReadJson({
      items: capped.items,
      truncated: capped.truncated || limitTruncated,
      totalCount: totalCallers,
      ...(report.setAsideDetail !== undefined ? setAsideJson(report.setAsideDetail) : {}),
      ...(hiddenByGrep > 0 ? { hiddenByGrep } : {}),
      ...(opts.excludeTests === true && suppressed > 0 ? { hiddenByExcludeTests: suppressed } : {}),
      ...(partialLine !== undefined ? { indexCoverage: partialLine } : {}),
    }))
    return 0
  }

  if (opts.excludeTests === true && suppressed > 0) {
    emit(`${countNoun(entries.length, 'caller')} found (${excludeTestsHiddenNote(suppressed)})`)
  }

  // Text mode: mirror impact --top's notice; a cut takes its total from totalCallers, else filtered.
  const overflowed = sqlTruncated || entries.length < filtered.length
  if (overflowed) {
    emitErr(`Showing the first ${entries.length} of ${countNoun(totalCallers, 'caller')} (raise --limit to see the rest).`)
  }

  for (const e of entries) {
    const displayPath = toDisplayPath(rootDir, e.file)
    emit(redactReadText(`${displaySafeText(e.caller)}\t${displaySafeText(displayPath)}:${e.line}`, [displaySafeText(displayPath)]))
    const window = buildContextWindow(e.file, e.line, contextLines)
    if (window !== null) for (const l of renderContextWindow(displayPath, e.line, window, '', '    ')) emit(l)
  }
  return 0
}

// ---- call-chain -------------------------------------------------------------

export interface CallChainOptions {
  symbol: string
  depth?: number
  json?: boolean
  excludeTests?: boolean
  grep?: string
  top?: number
}

/** Prints the error for a `--top` that is not a positive number and returns true when it did. */
function rejectBadTop(top: number | undefined): boolean {
  if (top === undefined || top > 0) return false
  emitErr(formatCommandError(`--top must be a positive number, got: ${echoedValue(String(top))}`))
  return true
}

/** How many rows `call-chain` and `impact` show unless `--top` says otherwise. */
const GRAPH_DEFAULT_TOP = 20

/** The name a caller at file level (no enclosing function) goes by in a call chain or an impact row, followed by its file. */
const MODULE_SCOPE_PREFIX = '(module scope) '

export function runCallChain(opts: CallChainOptions): number {
  if (opts.depth !== undefined && opts.depth <= 0) {
    emitErr(formatCommandError(`--depth must be a positive number, got: ${echoedValue(String(opts.depth))}`))
    return 1
  }
  if (rejectBadTop(opts.top)) return 1
  const maxDepth = opts.depth ?? 8
  const top = opts.top ?? GRAPH_DEFAULT_TOP
  const cwdRoot = resolveProjectRoot({ project: process.cwd() })
  const scope = specScopeRoot(opts.symbol, cwdRoot)
  if (scope.denial !== null) {
    emitErr(formatCommandError(scope.denial))
    return 1
  }
  const rootDir = scope.root
  healNamedFile(opts.symbol, cwdRoot)
  const { name, file, def, ambiguous } = resolveGraphSpec(opts.symbol, cwdRoot)
  if (ambiguous !== undefined) return refuseAmbiguousSpec('call-chain', ambiguous, rootDir)
  const fileHint = file !== undefined ? resolveSpecPath(file, cwdRoot) : undefined

  if (fileHint !== undefined) {
    if (querySymbols({ name, filePath: fileHint, limit: 1 }).length === 0) {
      emitErr(formatCommandError(`Symbol ${echoedValue(name)} not found in ${echoedValue(file ?? '')}`))
      if (opts.json !== true && isIndexEmptyForProject(globalDbPath(), rootDir)) emitErr(emptyIndexMessage(rootDir))
      return 1
    }
  } else if (querySymbols({ name, rootDir, limit: 1 }).length === 0) {
    emitErr(formatCommandError(new CliError([`Symbol not found: ${echoedValue(opts.symbol)}`, ...unknownSymbolSuggestion(name, rootDir)])))
    if (opts.json !== true && isIndexEmptyForProject(globalDbPath(), rootDir)) emitErr(emptyIndexMessage(rootDir))
    return 1
  }

  const refBlindRootPath = (): string | undefined => {
    const paths = fileHint !== undefined ? [fileHint] : querySymbols({ name, rootDir, limit: REF_BLIND_DEF_PROBE_LIMIT }).map((r) => r.filePath)
    return paths.length > 0 && paths.every((fp) => !isRefIndexedFile(fp)) ? paths[0] : undefined
  }

  const refBlindRootKinds = (): { blindKinds: string[]; blindCount: number; allBlind: boolean; total: number } => {
    const rows = fileHint !== undefined
      ? querySymbols({ name, filePath: fileHint, limit: REF_BLIND_DEF_PROBE_LIMIT })
      : querySymbols({ name, rootDir, limit: REF_BLIND_DEF_PROBE_LIMIT })
    return { ...refBlindKindVerdict(rows), total: rows.length }
  }

  const getSyms = buildFileSymCache()
  const defaultImports = createDefaultImportIndex(readFileText, { rootDir })
  let suppressedCount = 0
  const setAside: TypedSetAside = { rows: 0 }

  // A step is told apart from other steps of the same name by its definition: a name with several definitions in the project has its refs scoped to the definition being expanded, so a chain never walks from one into the callers of another. A name defined once keeps the call-graph lookup by name. A module scope caller is a step of its own, keyed by its file, that ends its chain.
  interface ChainStep extends ChainNode {
    name: string
    file: string | undefined
    def: SymbolEntry | undefined
    scoped: boolean
    moduleScope: boolean
  }
  const stepKeyOf = (name: string, file: string | undefined, def: SymbolEntry | undefined, scoped: boolean): string =>
    scoped && file !== undefined ? (def !== undefined ? `${def.filePath}|${def.parent ?? ''}|${def.name}|${def.lineStart}` : `${file}|${name}`) : name
  const makeStep = (name: string, file: string | undefined, def: SymbolEntry | undefined, scoped: boolean): ChainStep =>
    ({ key: stepKeyOf(name, file, def, scoped), label: name, name, file, def, scoped, moduleScope: false })
  const moduleStep = (file: string): ChainStep => {
    const label = MODULE_SCOPE_PREFIX + toDisplayPath(rootDir, file)
    return { key: label, label, name: label, file: undefined, def: undefined, scoped: false, moduleScope: true }
  }
  const sharedNames = new Map<string, boolean>()
  const isSharedName = (n: string): boolean => {
    let shared = sharedNames.get(n)
    if (shared === undefined) {
      shared = querySymbols({ name: n, rootDir, limit: 2 }).length > 1
      sharedNames.set(n, shared)
    }
    return shared
  }
  const stepAt = (name: string, file: string, def: SymbolEntry | undefined): ChainStep => makeStep(name, file, def, isSharedName(name))
  const deniedNoted = new Set<string>()

  const callersOf = (step: ChainStep): ChainStep[] => {
    if (step.moduleScope) return []
    const n = step.name
    if (!step.scoped || step.file === undefined) {
      const found = new Map<string, ChainStep>()
      for (const caller of queryCallGraphCallers({ name: n, limit: UNBOUNDED_REF_LIMIT, rootDir })) {
        if (opts.excludeTests === true && isTestFile(toDisplayPath(rootDir, caller.file))) {
          suppressedCount += 1
          continue
        }
        // Only a name shared by several definitions needs its own definition looked up; a unique name never costs a per-file symbol query.
        const own = caller.caller === '(module scope)' ? [] : isSharedName(caller.caller) ? getSyms(caller.file).filter((s) => s.name === caller.caller) : []
        const next = caller.caller === '(module scope)' ? moduleStep(caller.file) : stepAt(caller.caller, caller.file, own.length === 1 ? own[0] : undefined)
        if (!found.has(next.key)) found.set(next.key, next)
      }
      return [...found.values()]
    }

    const refs = dropDeniedRows(mergeDefaultImportRefs(queryRefs({ name: n, limit: UNBOUNDED_REF_LIMIT, rootDir }), defaultImports.refsFor(n, step.file)), (r) => r.filePath, deniedNoted)
    if (refs.length === 0) return []
    const scoped = scopeRefsToDefinition(refs, n, step.file, getSyms, step.def, setAside)
    const found = new Map<string, ChainStep>()
    for (const ref of scoped) {
      if (opts.excludeTests === true && isTestFile(toDisplayPath(rootDir, ref.filePath))) {
        suppressedCount += 1
        continue
      }
      const enc = enclosingSymbol(getSyms(ref.filePath), ref.line)
      const next = enc !== null ? stepAt(enc.name, ref.filePath, enc) : moduleStep(ref.filePath)
      if (!found.has(next.key)) found.set(next.key, next)
    }
    return [...found.values()]
  }

  const matchesGrep = opts.grep !== undefined ? compileGrepMatcher(opts.grep) : undefined
  // The walk stops at `top` kept chains, so a name with tens of thousands of callers costs about `top` lookups. A one-name chain (no callers at all) always stays.
  const walk = walkCallChainNodes(makeStep(name, fileHint, def, fileHint !== undefined), callersOf, maxDepth, { top, ...(matchesGrep !== undefined ? { keep: (chain: string[]) => chain.length === 1 || chain.some((n) => matchesGrep(n)) } : {}) })
  const filteredChains = walk.chains
  const totalChains = filteredChains.length + walk.dropped
  // Every step is a row of the index, so a chain from a partly indexed project is a floor on what calls the function: the line says how much of the project it rests on.
  const partialLine = indexCoverageLine(globalDbPath(), rootDir, true)
  if (setAside.rows > 0) emitErr(setAsideNotice(setAside.rows, echoedValue(opts.symbol), setAside))
  if (nameOnlyNotice(setAside, echoedValue(opts.symbol)) !== '') emitErr(nameOnlyNotice(setAside, echoedValue(opts.symbol)))
  const noCallers = filteredChains.length === 1 && filteredChains[0]?.length === 1 && filteredChains[0][0] === name

  if (opts.json === true) {
    const hiddenByGrep = walk.dropped
    const hiddenByExcludeTests = noCallers && opts.excludeTests === true ? suppressedCount : 0
    const refBlindKinds = noCallers ? refBlindRootKinds().blindKinds : []
    const blindRootPath = noCallers ? refBlindRootPath() : undefined
    const refBlindLanguage = blindRootPath !== undefined ? { language: detectLanguageOfFile(blindRootPath), definedIn: toDisplayPath(rootDir, blindRootPath) } : undefined
    emit(redactReadJson({
      chains: filteredChains,
      ...(walk.truncated ? { truncated: true, top } : {}),
      ...(hiddenByGrep > 0 ? { hiddenByGrep } : {}),
      ...(hiddenByExcludeTests > 0 ? { hiddenByExcludeTests } : {}),
      ...(refBlindKinds.length > 0 ? { refBlindKinds } : {}),
      ...(refBlindLanguage !== undefined ? { refBlindLanguage } : {}),
      ...setAsideJson(setAside),
      ...(partialLine !== undefined ? { indexCoverage: partialLine } : {}),
    }))
    return 0
  }

  if (partialLine !== undefined) emitErr(partialLine)
  if (noCallers) {
    if (opts.excludeTests === true && suppressedCount > 0) {
      emit(`${displaySafeText(name)}  (no non-test callers; ${excludeTestsHiddenNote(suppressedCount)})`)
      return 0
    }
    const blindRoot = refBlindRootPath()
    if (blindRoot !== undefined) {
      emitErr(refBlindLanguageNotice(name, detectLanguageOfFile(blindRoot), toDisplayPath(rootDir, blindRoot)))
      emit(`${displaySafeText(name)}  (no callers recorded)`)
      return 0
    }
    const rootKinds = refBlindRootKinds()
    if (rootKinds.allBlind) {
      emitErr(refBlindKindNotice(name, rootKinds.blindKinds))
      emit(`${displaySafeText(name)}  (no callers recorded)`)
      return 0
    }
    emit(`${displaySafeText(name)}  (no callers)`)
    if (rootKinds.blindCount > 0) emitErr(refBlindKindPartialNote(name, rootKinds.blindKinds, rootKinds.blindCount, rootKinds.total))
    return 0
  }

  if (matchesGrep !== undefined && filteredChains.length === 0) {
    emit(grepFilteredToEmptyNotice(totalChains, opts.grep as string, 'chain', 'chains'))
    return 0
  }

  if (walk.truncated) {
    const again = ['token-goat call-chain', quotedArg(opts.symbol), `--top ${top * 2}`]
    if (opts.depth !== undefined) again.push(`--depth ${opts.depth}`)
    if (opts.excludeTests === true) again.push('--exclude-tests')
    if (opts.grep !== undefined) again.push(`--grep ${quotedArg(opts.grep)}`)
    emitErr(`Showing the first ${top} chains; more exist, and the walk stopped there, so how many is not known. To see more: ${again.join(' ')}`)
  }
  for (const chain of filteredChains) {
    emit(redactReadText(displaySafeText(chain.join(' -> '))))
  }
  return 0
}

// ---- impact -----------------------------------------------------------------

export interface ImpactOptions {
  symbol: string
  top?: number
  json?: boolean
  excludeTests?: boolean
  grep?: string
}

export function runImpact(opts: ImpactOptions): number {
  if (rejectBadTop(opts.top)) return 1
  const top = opts.top ?? GRAPH_DEFAULT_TOP
  const DEPTH_CAP = 8
  const cwdRoot = resolveProjectRoot({ project: process.cwd() })
  const scope = specScopeRoot(opts.symbol, cwdRoot)
  if (scope.denial !== null) {
    emitErr(formatCommandError(scope.denial))
    return 1
  }
  const rootDir = scope.root
  healNamedFile(opts.symbol, cwdRoot)
  const { name: rootName, file, def: rootDef, ambiguous } = resolveGraphSpec(opts.symbol, cwdRoot)
  if (ambiguous !== undefined) return refuseAmbiguousSpec('impact', ambiguous, rootDir)
  const fileHint = file !== undefined ? resolveSpecPath(file, cwdRoot) : undefined
  if (fileHint !== undefined && querySymbols({ name: rootName, filePath: fileHint, limit: 1 }).length === 0) {
    emitErr(formatCommandError(`Symbol ${echoedValue(rootName)} not found in ${echoedValue(file ?? '')}`))
    return 1
  }

  const getSyms = buildFileSymCache()
  // Hops are keyed by definition identity, not bare name: a caller that merely shares the target's name (an override, Other.run calling Service().run()) is a different symbol and must not be mistaken for the root. With no single definition named (a bare name), every definition of that name is the root, as before.
  const defKey = (s: SymbolEntry): string => `${s.filePath}|${s.parent ?? ''}|${s.name}|${s.lineStart}`
  const rootRows = rootDef !== undefined ? [rootDef] : querySymbols({ name: rootName, ...(fileHint !== undefined ? { filePath: fileHint } : {}), rootDir, limit: UNBOUNDED_REF_LIMIT })
  const hops = new Map<string, { name: string; hop: number; filePath: string }>(rootRows.map((r) => [defKey(r), { name: rootName, hop: 0, filePath: r.filePath }]))
  // Every node is expanded once per definition. A name with several definitions in the project (Outer.run and Other.run) has its refs scoped to the definition being expanded, so impact never walks from one into the callers of the other; a name defined once keeps every ref, as before.
  const queue: Array<{ name: string; depth: number; def?: SymbolEntry }> = [{ name: rootName, depth: 0 }]
  const expandedDefs = new Set<string>()
  const refsByName = new Map<string, RefEntry[]>()
  const deniedNoted = new Set<string>()
  const defaultImports = createDefaultImportIndex(readFileText, { rootDir })
  const sharedNames = new Map<string, boolean>()
  const refsOf = (name: string): RefEntry[] => {
    let refs = refsByName.get(name)
    if (refs === undefined) {
      refs = dropDeniedRows(queryRefs({ name, limit: UNBOUNDED_REF_LIMIT, rootDir }), (r) => r.filePath, deniedNoted)
      refsByName.set(name, refs)
    }
    return refs
  }
  const isSharedName = (name: string): boolean => {
    let shared = sharedNames.get(name)
    if (shared === undefined) {
      shared = querySymbols({ name, rootDir, limit: 2 }).length > 1
      sharedNames.set(name, shared)
    }
    return shared
  }
  let suppressedCount = 0
  let depthCapped = 0
  const setAside: TypedSetAside = { rows: 0 }

  // The queue is breadth-first, so it is drained one hop level at a time and every node of a level that needs scoping is scoped in one call through one session: a wide graph then grows a single compiler program about once per level, where scoping node by node built a fresh ~600ms program for each shared name and ran for minutes.
  const typedSession = createTypedRefsSession()
  while (queue.length > 0) {
    const depth = queue[0]!.depth
    const level: Array<{ refs: RefEntry[]; scope: ScopeRequest | undefined }> = []
    while (queue.length > 0 && queue[0]!.depth === depth) {
      const { name, def } = queue.shift()!
      if (def !== undefined) {
        const key = defKey(def)
        if (expandedDefs.has(key)) continue
        expandedDefs.add(key)
      }
      if (depth >= DEPTH_CAP) { depthCapped += 1; continue }
      const defFile = def?.filePath ?? fileHint
      const refs = defFile === undefined ? refsOf(name) : mergeDefaultImportRefs(refsOf(name), dropDeniedRows(defaultImports.refsFor(name, defFile), (r) => r.filePath, deniedNoted))
      const scope: ScopeRequest | undefined = def === undefined
        ? (fileHint !== undefined ? { refs, name, filePath: fileHint, def: rootDef } : undefined)
        : (isSharedName(name) ? { refs, name, filePath: def.filePath, def } : undefined)
      level.push({ refs, scope })
    }
    const scopeRequests = level.flatMap((node) => (node.scope === undefined ? [] : [node.scope]))
    const scopedRefs = scopeRefsToDefinitions(typedSession, scopeRequests, getSyms, setAside)
    let nextScoped = 0
    for (const node of level) {
      const scoped = node.scope === undefined ? node.refs : scopedRefs[nextScoped++]!
      expandNode(depth, scoped)
    }
  }
  if (setAside.rows > 0) emitErr(setAsideNotice(setAside.rows, echoedValue(opts.symbol), setAside))
  if (nameOnlyNotice(setAside, echoedValue(opts.symbol)) !== '') emitErr(nameOnlyNotice(setAside, echoedValue(opts.symbol)))

  function expandNode(depth: number, scoped: RefEntry[]): void {
    for (const ref of scoped) {
      if (opts.excludeTests === true && isTestFile(toDisplayPath(rootDir, ref.filePath))) {
        suppressedCount += 1
        continue
      }
      const newHop = depth + 1
      const enc = enclosingSymbol(getSyms(ref.filePath), ref.line)
      if (enc === null) {
        const fileKey = `(module scope) ${ref.filePath}`
        const existing = hops.get(fileKey)
        if (existing === undefined || existing.hop > newHop) hops.set(fileKey, { name: fileKey, hop: newHop, filePath: ref.filePath })
        continue
      }
      const key = defKey(enc)
      const existing = hops.get(key)
      if (existing === undefined || existing.hop > newHop) {
        hops.set(key, { name: enc.name, hop: newHop, filePath: enc.filePath })
        queue.push({ name: enc.name, depth: newHop, def: enc })
      }
    }
  }

  for (const r of rootRows) hops.delete(defKey(r))

  // Two distinct definitions can share a name; the key (file, parent, line) keeps their order stable.
  const rootFilePaths = rootRows.map((r) => r.filePath)
  const allSorted = [...hops.entries()].sort((a, b) => compareImpactHops({ left: { key: a[0], ...a[1] }, right: { key: b[0], ...b[1] }, rootFilePaths })).map(([, v]): [string, number, string] => [v.name, v.hop, v.filePath])
  const matchesGrep = opts.grep !== undefined ? compileGrepMatcher(opts.grep) : undefined
  const grepped = matchesGrep !== undefined ? allSorted.filter(([symbol]) => matchesGrep(symbol)) : allSorted
  const sorted = grepped.slice(0, top)

  if (depthCapped > 0) {
    emitErr(`Impact truncated at the ${DEPTH_CAP}-hop depth limit: ${depthCapped} symbol${depthCapped === 1 ? '' : 's'} at that depth ${depthCapped === 1 ? 'was' : 'were'} not expanded, so callers reachable only beyond ${DEPTH_CAP} hops are missing.`)
  }
  if (grepped.length > sorted.length) {
    emitErr(`Showing top ${sorted.length} of ${grepped.length} impacted symbols (raise --top to see the rest).`)
  }

  if (matchesGrep !== undefined && sorted.length === 0 && allSorted.length > 0) {
    if (opts.json === true) {
      emitErr(grepFilteredToEmptyNotice(allSorted.length, opts.grep as string, 'impacted symbol', 'impacted symbols'))
      emit(displaySafeJson([]))
      return 0
    }
    emit(grepFilteredToEmptyNotice(allSorted.length, opts.grep as string, 'impacted symbol', 'impacted symbols'))
    return 0
  }

  if (sorted.length === 0) {
    if (opts.excludeTests === true && suppressedCount > 0) {
      if (opts.json === true) {
        emit(displaySafeJson([]))
        return 1
      }
      emitErr(formatCommandError(`No non-test impact found for ${echoedValue(opts.symbol)} (${excludeTestsHiddenNote(suppressedCount)})`))
      return 1
    }

    const defRows = querySymbols({ name: rootName, rootDir, limit: REF_BLIND_DEF_PROBE_LIMIT })
    if (defRows.length === 0) {
      emitErr(formatCommandError(new CliError([`Symbol not found: ${echoedValue(opts.symbol)}`, ...unknownSymbolSuggestion(rootName, rootDir)])))
      return 1
    }

    const defPaths = fileHint !== undefined ? [fileHint] : defRows.map((r) => r.filePath)
    const firstDefPath = defPaths[0]
    if (firstDefPath !== undefined && defPaths.every((fp) => !isRefIndexedFile(fp))) {
      emitErr(formatCommandError(refBlindLanguageNotice(rootName, detectLanguageOfFile(firstDefPath), toDisplayPath(rootDir, firstDefPath))))
      return 1
    }

    const kindRows = fileHint !== undefined ? querySymbols({ name: rootName, filePath: fileHint, limit: REF_BLIND_DEF_PROBE_LIMIT }) : defRows
    const kindVerdict = refBlindKindVerdict(kindRows)
    if (kindVerdict.allBlind) {
      emitErr(formatCommandError(refBlindKindNotice(rootName, kindVerdict.blindKinds)))
      return 1
    }
    emitErr(formatCommandError(`No callers found for ${echoedValue(opts.symbol)}`))
    if (kindVerdict.blindCount > 0) emitErr(refBlindKindPartialNote(rootName, kindVerdict.blindKinds, kindVerdict.blindCount, kindRows.length))
    if (opts.json !== true) {
      const indexNote = isIndexEmptyForProject(globalDbPath(), rootDir) ? emptyIndexMessage(rootDir) : indexCoverageLine(globalDbPath(), rootDir)
      if (indexNote !== undefined) emitErr(indexNote)
    }
    return 1
  }

  warnIfFilesStale(sorted.map(([, , file]) => file), 'impact')
  // The JSON answer is a bare array with no room for a field, so the line goes to stderr in both modes.
  const partialLine = indexCoverageLine(globalDbPath(), rootDir, true)
  if (partialLine !== undefined) emitErr(partialLine)
  if (opts.json === true) {
    const items = sorted.map(([symbol, h, callerFile]) => ({ symbol, hops: h, ...(symbol.startsWith(MODULE_SCOPE_PREFIX) ? {} : { file: toDisplayPath(rootDir, callerFile) }) }))
    emit(redactReadJson(items))
    return 0
  }

  for (const [symbol, h, callerFile] of sorted) {
    if (symbol.startsWith(MODULE_SCOPE_PREFIX)) {
      const path = displaySafeText(toDisplayPath(rootDir, symbol.slice(MODULE_SCOPE_PREFIX.length)))
      emit(redactReadText(`${MODULE_SCOPE_PREFIX}${path}\t(hops: ${h})`, [path]))
      continue
    }
    const path = displaySafeText(toDisplayPath(rootDir, callerFile))
    emit(redactReadText(`${displaySafeText(symbol)}\t(hops: ${h})\t${path}`, [path]))
  }
  return 0
}

// ---- ask (experimental) -----------------------------------------------------

export interface AskOptions {
  question: string
  top?: number
  json?: boolean
  // test seam: the backend's time limit in ms; the CLI leaves it unset, so the default applies
  backendTimeoutMs?: number
}

// The answer backend's time limit and the most output it may send. The CLI sets neither.
const ASK_BACKEND_LIMIT_MS = EXTERNAL_TOOL_TIMEOUT_MS
const ASK_BACKEND_OUTPUT_CAP = 1024 * 1024
const ASK_SNIPPET_CHARS = 16_000
// Stderr is kept whole up to the keep cap, redacted, and only then cut to the shown size, so a secret is never cut before it is masked.
const ASK_BACKEND_STDERR_KEEP = 64 * 1024
const ASK_BACKEND_STDERR_SHOWN = 2000

type AskBackendRun =
  | { kind: 'answered'; stdout: string }
  | { kind: 'timeout' }
  | { kind: 'failed'; status: string; stderr: string }


function startErrorCode(err: unknown): string {
  const code = err instanceof Error && 'code' in err ? err.code : undefined
  return displaySafeText(typeof code === 'string' ? code : 'unknown error')
}

/** The arguments `ask` gives the claude backend. `--bare` never reads a subscription login (`claude --help`), so it goes on only with an API key; without one `--safe-mode` keeps hooks, CLAUDE.md and plugins out and leaves the login working. */
export function claudeAskArgs(env: NodeJS.ProcessEnv = process.env): string[] {
  const keyed = (env['ANTHROPIC_API_KEY'] ?? '').trim() !== ''
  return ['--print', keyed ? '--bare' : '--safe-mode', '--no-session-persistence']
}

// Runs the backend through spawnOwned, so a timeout, an overflow or a signal ends the whole tree, not only the process the shell started. The prompt goes on stdin.
function runAskBackend(backendPath: string, args: string[], prompt: string, limitMs: number): Promise<AskBackendRun> {
  return new Promise((resolve) => {
    let owned: OwnedChild
    try {
      const cmd = spawnCommandFor(backendPath, args)
      owned = spawnOwned(cmd.file, cmd.args, { stdio: ['pipe', 'pipe', 'pipe'], windowsVerbatimArguments: cmd.windowsVerbatimArguments })
    } catch (err) {
      resolve({ kind: 'failed', status: `could not start (${startErrorCode(err)})`, stderr: '' })
      return
    }
    let settled = false
    const settle = (run: AskBackendRun): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      owned.release()
      resolve(run)
    }
    const timer = setTimeout(() => {
      owned.kill()
      settle({ kind: 'timeout' })
    }, limitMs)
    const out: Buffer[] = []
    const errChunks: Buffer[] = []
    let outBytes = 0
    let errBytes = 0
    owned.child.stdout?.on('data', (chunk: Buffer) => {
      outBytes += chunk.length
      if (outBytes > ASK_BACKEND_OUTPUT_CAP) {
        owned.kill()
        settle({ kind: 'failed', status: 'wrote more than 1 MB', stderr: '' })
        return
      }
      out.push(chunk)
    })
    owned.child.stderr?.on('data', (chunk: Buffer) => {
      if (errBytes >= ASK_BACKEND_STDERR_KEEP) return
      errBytes += chunk.length
      errChunks.push(chunk)
    })
    owned.child.stdin?.on('error', () => { /* EPIPE: a backend that exits unread is reported by its exit status */ })
    owned.child.stdin?.end(prompt)
    owned.child.once('error', (err) => settle({ kind: 'failed', status: `could not start (${startErrorCode(err)})`, stderr: '' }))
    owned.child.once('close', (code, signal) => {
      owned.endLeftovers()
      if (code === 0) settle({ kind: 'answered', stdout: Buffer.concat(out).toString('utf8') })
      else settle({ kind: 'failed', status: signal !== null ? `ended by signal ${signal}` : `exit code ${code}`, stderr: Buffer.concat(errChunks).toString('utf8') })
    })
  })
}

export async function runAsk(opts: AskOptions): Promise<number> {
  if (rejectBadTop(opts.top)) return 1
  const top = opts.top ?? 8
  const rootDir = resolveProjectRoot({ project: process.cwd() })
  // Hit bodies go to the answer backend, so a file the host denies is dropped first.
  let found: ReturnType<typeof searchSymbolsFts>
  try {
    found = searchSymbolsFts(opts.question, top + 1, undefined, rootDir)
  } catch (err) {
    emitErr(formatIndexSearchFailure(err))
    return 1
  }
  const fetched = dropDeniedRows(found, (h) => h.filePath)
  const moreBeyondTop = fetched.length > top
  const hits = fetched.slice(0, top)
  if (moreBeyondTop) {
    emitErr(`Answer is grounded in the top ${countNoun(top, 'match', 'matches')}; more matched (raise --top to widen the evidence).`)
  }
  warnIfFilesStale(hits.map((h) => h.filePath), 'ask')

  const BACKEND_ENV = 'TOKEN_GOAT_ASK_BACKEND'
  const backendLabel = process.env[BACKEND_ENV] ?? ''

  interface AskEntry { file: string; symbol: string; kind: string; line: number; readCmd: string }
  const entries: AskEntry[] = hits.map((h) => ({ file: h.filePath, symbol: h.name, kind: h.kind, line: h.lineStart, readCmd: `token-goat read ${quotedArg(`${displaySafeText(h.filePath)}::${displaySafeText(h.name)}@${h.lineStart}`)}` }))

  const degrade = (reason: string, extraNote?: string): number => {
    if (opts.json === true) {
      emit(redactReadJson({ degraded: true, note: reason, ...(extraNote !== undefined ? { hint: extraNote } : {}), context: entries }))
      return 0
    }
    emit(`[degraded mode - ${reason}]`)
    if (extraNote !== undefined) emit(extraNote)
    for (const e of entries) {
      const path = displaySafeText(toDisplayPath(rootDir, e.file))
      emit(redactReadText(`token-goat read ${quotedArg(`${path}::${displaySafeText(e.symbol)}@${e.line}`)}`, [path]))
    }
    return 0
  }

  if (!backendLabel) return degrade(`set ${BACKEND_ENV}=claude|codex for LLM synthesis`)

  if (hits.length === 0) {
    if (isIndexEmptyForProject(globalDbPath(), rootDir)) return degrade(`${BACKEND_ENV}=${backendLabel} is set, but nothing is indexed for this project yet, so there is no context to answer from`, emptyIndexMessage(rootDir))
    return degrade(`${BACKEND_ENV}=${backendLabel} is set, but no indexed symbol matched this question, so there is no context to answer from -- try different wording or token-goat semantic`)
  }

  const backendPath = resolveOnPath(backendLabel)

  if (!backendPath) return degrade(`${BACKEND_ENV}=${backendLabel} is set, but ${echoedValue(backendLabel)} was not found on PATH`)

  // A body over the stored cap, or a heading, is stored as '' and re-read from the file, as every other reader does; the re-read text is bounded so one huge symbol cannot fill the prompt.
  const snippetOf = (h: (typeof hits)[number]): string => (h.body === undefined || h.body === '' ? resolveBody({ body: '', filePath: h.filePath, lineStart: h.lineStart, lineEnd: h.lineEnd, kind: h.kind }).slice(0, ASK_SNIPPET_CHARS) : h.body)
  const rawContext = hits.map((h, i) => `[${i + 1}] ${h.filePath}\n${snippetOf(h)}`).join('\n\n')
  const context = fenceUntrustedFileContent(redactSecrets(rawContext).text)
  const prompt = `Answer the QUESTION using only the CODE SNIPPETS below.\nQUESTION: ${opts.question}\n\nSNIPPETS:\n${context}\n\nANSWER:`

  const limitMs = opts.backendTimeoutMs ?? ASK_BACKEND_LIMIT_MS
  const isCodex = backendLabel === 'codex'
  let codexOutPath: string | null = null
  try {
    let askArgs: string[]
    if (isCodex) {
      codexOutPath = path.join(os.tmpdir(), `tg-ask-${process.pid}-${randomUUID()}.txt`)
      askArgs = ['exec', '--ephemeral', '--output-last-message', codexOutPath]
    } else {
      askArgs = claudeAskArgs()
    }
    const run = await runAskBackend(backendPath, askArgs, prompt, limitMs)
    if (run.kind === 'timeout') return degrade(`${BACKEND_ENV}=${backendLabel} did not answer within its time limit, so the backend was stopped`)
    if (run.kind === 'failed') {
      const stderr = redactSecrets(run.stderr).text.trim().slice(0, ASK_BACKEND_STDERR_SHOWN)
      return degrade(`${BACKEND_ENV}=${backendLabel} failed (${run.status})`, stderr ? fenceUntrustedFileContent(stderr) : undefined)
    }
    let answer = ''
    if (codexOutPath) {
      try { answer = fs.readFileSync(codexOutPath, 'utf8').trim() } catch { /* leave answer empty */ }
    } else {
      answer = run.stdout.trim()
    }
    if (answer) {
      if (opts.json === true) {
        emit(redactReadJson({ answer, context: entries }))
      } else {
        emit(redactReadText(answer))
      }
      return 0
    }
  } finally {
    if (codexOutPath) {
      try { fs.unlinkSync(codexOutPath) } catch { /* best-effort cleanup */ }
    }
  }

  return degrade(`${BACKEND_ENV}=${backendLabel} ran but returned no answer`)
}


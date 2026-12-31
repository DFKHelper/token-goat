/** Code graph inspection commands: dead, deps, types, and scope. Implements: - token-goat dead: Unreferenced symbol detection with test exclusion and reachability filters - token-goat deps: Internal and external import dependency analysis - token-goat types: Type declaration listing and filtering - token-goat scope: Enclosing symbol resolution for a file:line coordinate */

import * as fs from 'node:fs'
import * as path from 'node:path'

import { querySymbols, queryRefs, distinctSymbolKinds } from './index_reader.js'
import { displaySafeText, normalizePath, toDisplayPath, displaySafeJson } from './paths.js'
import { redactReadJson, redactReadText } from './fence_cap.js'
import { isRustTestFunction, suspectsNamedInOtherBodies } from './dead_body_check.js'
import { resolveSpecPath } from './spec_path.js'
import { getDisplayRoot, resolveProjectRoot } from './project.js'
import { REF_BLIND_KIND_REASON, isRefIndexedFile } from './ref_blindness.js'
import { createDefaultImportIndex, mergeDefaultImportRefs } from './default_import_refs.js'
import { guardJsonRows, healStaleResultFiles, readFileText, warnIfFilesStale } from './read_commands.js'
import { symbolExtractorGap } from './read_meta.js'
import { extractImports, importsAreRead, importsExtensionFor, unreadLanguageNotice } from './import_export_extract.js'
import { deniedFileFilter, fileConfinementRefusal } from './read_spec.js'
import { rankSimilarNames, didYouMean } from './read_suggest.js'
import { decodeSource, isTestFile, compileGrepMatcher, excludeTestsHiddenNote, countNoun, foldPath } from './util.js'
import { grepFilteredToEmptyNotice } from './filter_notice.js'
import { buildImportGraph, untracedLanguageOf, untracedNoticeFor } from './import_graph.js'
import type { RefEntry, SymbolEntry } from './parser_types.js'
import { globalDbPath } from './constants.js'
import { isTsPath, type TypedSetAside } from './ts_refs.js'
import { formatSymbolLocation } from './indexed_source.js'
import { isIndexEmptyForProject, emptyIndexMessage, indexCoverageLine } from './index_health.js'
import {
  ALL_SYMBOLS_IN_FILE_LIMIT,
  DEFAULT_REF_QUERY_LIMIT,
  UNBOUNDED_REF_LIMIT,
  enclosingNamedScope,
  looksLikeTypeClass,
  isDeadSymbol,
  isGoTestRunnerEntry,
  buildFileSymCache,
  filterRefsForSymbol,
  typedRefsForDefs,
  setAsideNotice,
  nameOnlyNotice,
  setAsideJson,
  hasAncestorDispatchRef,
  REF_BLIND_KINDS,
  CORE_SYMBOL_KINDS,
  TYPE_KINDS,
} from './graph_traversal.js'
import { emit, emitErr } from './emit.js'
import { formatCommandError } from './command_error.js'
import { echoedValue } from './hint_suggestion_guard.js'
import { couldNotReadError } from './could_not_read.js'
import { keepAllowedRows, readDenial } from './read_deny.js'
import { isIgnoredIndexPath } from './baseline.js'

// ---- dead -------------------------------------------------------------------

export interface DeadOptions {
  kind?: string
  includePrivate?: boolean
  top?: number
  json?: boolean
  /** `--exclude-tests`: drop dead symbols DEFINED in a test file (per isTestFile), not ones merely referenced there. */
  excludeTests?: boolean
  /** Only list dead symbols whose NAME matches this pattern. */
  grep?: string
}

export function runDead(opts: DeadOptions): number {
  if (opts.top !== undefined && opts.top <= 0) {
    emitErr(formatCommandError(`--top must be a positive number, got: ${echoedValue(String(opts.top))}`))
    return 1
  }
  const kinds = opts.kind !== undefined
    ? [...new Set(opts.kind.split(',').map((k) => k.trim()).filter((k) => k.length > 0))]
    : ['function']
  const rootDir = resolveProjectRoot({ project: process.cwd() })

  let knownKinds: string[] = [...CORE_SYMBOL_KINDS]
  let unknownKinds = kinds.filter((k) => !knownKinds.includes(k))
  if (unknownKinds.length > 0) {
    knownKinds = [...new Set([...distinctSymbolKinds(rootDir), ...CORE_SYMBOL_KINDS])]
    unknownKinds = kinds.filter((k) => !knownKinds.includes(k))
  }
  if (unknownKinds.length > 0) {
    const label = unknownKinds.length === 1 ? 'kind' : 'kinds'
    const quoted = unknownKinds.map((k) => `${echoedValue(k)}`).join(', ')
    emitErr(formatCommandError(`Unrecognized ${label}: ${quoted}`))
    for (const k of unknownKinds) {
      const closes = rankSimilarNames(knownKinds, k)
      if (closes.length > 0) emitErr(didYouMean(closes))
    }
    return 1
  }

  const blindKinds = kinds.filter((k) => REF_BLIND_KINDS.includes(k))
  const assessableKinds = kinds.filter((k) => !REF_BLIND_KINDS.includes(k))
  if (blindKinds.length > 0 && assessableKinds.length === 0) {
    const blindLabel = blindKinds.length === 1 ? 'kind' : 'kinds'
    emitErr(formatCommandError(`Cannot assess deadness for ${blindLabel}: ${blindKinds.map((k) => `${echoedValue(k)}`).join(', ')} -- ${REF_BLIND_KIND_REASON}.`))
    emitErr(`Every symbol of ${blindKinds.length === 1 ? 'this kind' : 'these kinds'} would be reported dead, so no result is emitted rather than a wrong one. To hunt unused type declarations, list them with \`token-goat types --json\` and search the source for each name directly.`)
    return 1
  }
  const blindKindNote = blindKinds.length > 0
    ? `Note: ${blindKinds.map((k) => `${echoedValue(k)}`).join(', ')} excluded -- ${REF_BLIND_KIND_REASON}.`
    : undefined
  if (blindKindNote !== undefined && opts.json !== true) emitErr(blindKindNote)

  // A denied file's symbols are never listed and its references never count as a use of another symbol.
  const isAllowed = deniedFileFilter()
  const scanned = assessableKinds.flatMap((k) => querySymbols({ kind: k, limit: UNBOUNDED_REF_LIMIT, rootDir }))
  if (scanned.length === 0) {
    // Nothing of the scanned kind exists, so "No dead symbols found." would mean nothing was checked; say which kinds the index does hold.
    const present = distinctSymbolKinds(rootDir)
    const tryKind = present.find((k) => !REF_BLIND_KINDS.includes(k))
    if (present.length > 0) emitErr(`Note: the index holds no symbol of kind ${assessableKinds.join(', ')}, so nothing was checked. Kinds present: ${present.join(', ')}.${tryKind !== undefined ? ` Run dead again with --kind set to one of them.` : ''}`)
  }
  const scannedFiles = [...new Set(scanned.map((s) => s.filePath))]
  const allowedFiles = new Set(keepAllowedRows(scannedFiles, (f) => f))
  const allowedRows = scanned.filter((s) => allowedFiles.has(s.filePath))
  // A row the index holds out of band (a hook indexed a file under node_modules or dist) is not the project's own function, so it is counted, never listed.
  const syms = allowedRows.filter((s) => !isIgnoredIndexPath(s.filePath, rootDir))
  const ignoredRows = allowedRows.length - syms.length
  const getSyms = buildFileSymCache()
  // A function reached only through a default import under another name is used: the marker rows are read once for the whole scan.
  const defaultImports = createDefaultImportIndex(readFileText, { rootDir })

  const results: Array<{ name: string; kind: string; file: string; line: number }> = []

  let suppressed = 0
  let refBlindByLanguage = 0
  const suspects: Array<{ sym: SymbolEntry; refs: RefEntry[] }> = []
  // The rows the same-name rule set aside for each suspect: they count in the note only for a symbol that ends up reported dead.
  const droppedByName = new Map<SymbolEntry, number>()
  for (const sym of syms) {
    if (!isRefIndexedFile(sym.filePath)) {
      refBlindByLanguage += 1
      continue
    }
    if (opts.includePrivate !== true && sym.name.startsWith('_')) continue
    if (isGoTestRunnerEntry(sym.name, sym.kind, sym.filePath)) continue
    const viaDefaultImport = defaultImports.refsFor(sym.name, sym.filePath)
    let fetched = mergeDefaultImportRefs(queryRefs({ name: sym.name, limit: DEFAULT_REF_QUERY_LIMIT, rootDir }), viaDefaultImport)
    let refs = fetched.filter((r) => isAllowed(r.filePath))
    let dropped: TypedSetAside = { rows: 0 }
    let scoped = filterRefsForSymbol(refs, sym.name, sym.filePath, getSyms, dropped)
    if (scoped.length === 0 && fetched.length >= DEFAULT_REF_QUERY_LIMIT) {
      fetched = mergeDefaultImportRefs(queryRefs({ name: sym.name, limit: UNBOUNDED_REF_LIMIT, rootDir }), viaDefaultImport)
      refs = fetched.filter((r) => isAllowed(r.filePath))
      dropped = { rows: 0 }
      scoped = filterRefsForSymbol(refs, sym.name, sym.filePath, getSyms, dropped)
    }
    if (isDeadSymbol(sym.name, scoped.length)) {
      suspects.push({ sym, refs })
      droppedByName.set(sym, dropped.rows)
    }
  }
  // The name heuristic drops every ref in a file that defines its own same-named symbol, so before calling a symbol dead the typed binding gets to claim those refs, as callers does; every suspect with refs shares one compiler program, which keeps the scan to a single build.
  const typedInputs = suspects.filter((s) => s.refs.length > 0).map((s) => ({ refs: s.refs, def: s.sym }))
  const setAside: TypedSetAside = { rows: 0 }
  const typedRefs = typedInputs.length > 0 ? typedRefsForDefs(typedInputs, setAside) : []
  const refsBySuspect = new Map(suspects.map((s) => [s.sym, s.refs] as const))
  const typed = new Map(typedInputs.map((t, i) => [t.def, typedRefs[i]] as const))
  const survivors: SymbolEntry[] = []
  for (const { sym } of suspects) {
    if (!isDeadSymbol(sym.name, typed.get(sym)?.length ?? 0)) continue
    if (sym.kind === 'method') {
      const ownScope = enclosingNamedScope(getSyms(sym.filePath), sym.lineStart)
      if (ownScope !== null && hasAncestorDispatchRef(sym.name, ownScope.name, sym.filePath, rootDir)) continue
    }
    survivors.push(sym)
  }
  // A name no reference points at can still be named in another body (a string, a table, a reflective call); only the suspects left after every check above are looked up, and each file is read once.
  const fileLines = new Map<string, readonly string[] | null>()
  const readLines = (file: string): readonly string[] | null => {
    if (!fileLines.has(file)) {
      try {
        fileLines.set(file, decodeSource(fs.readFileSync(file)).split(/\r\n|\r|\n/))
      } catch {
        fileLines.set(file, null)
      }
    }
    return fileLines.get(file) ?? null
  }
  const namedElsewhere = suspectsNamedInOtherBodies(survivors, syms, readLines)
  for (const sym of survivors) {
    if (namedElsewhere.has(sym)) continue
    if (opts.excludeTests === true && (isTestFile(toDisplayPath(rootDir, sym.filePath)) || isRustTestFunction(sym, getSyms(sym.filePath), readLines))) {
      suppressed += 1
      continue
    }
    results.push({ name: sym.name, kind: sym.kind, file: sym.filePath, line: sym.lineStart })
    const symRefs = refsBySuspect.get(sym) ?? []
    if (symRefs.length > 0 && isTsPath(sym.filePath) && typed.get(sym) === null) setAside.nameOnly = Math.max(setAside.nameOnly ?? 0, new Set(symRefs.map((r) => r.filePath)).size)
    const byName = droppedByName.get(sym) ?? 0
    setAside.rows += byName
    setAside.sameFile = (setAside.sameFile ?? 0) + byName
  }
  if (setAside.rows > 0) emitErr(setAsideNotice(setAside.rows, 'the dead-code check', setAside))
  const nameOnly = nameOnlyNotice(setAside, 'the dead-code check')
  if (nameOnly !== '') emitErr(nameOnly)

  if (refBlindByLanguage > 0 && opts.json !== true) {
    emitErr(`Note: ${countNoun(refBlindByLanguage, 'symbol')} skipped -- defined in a language whose call sites token-goat does not index, so deadness cannot be determined for them.`)
  }

  // Every answer here is made of rows, so a file the index does not hold cannot show up as used or as defined; the line says how much of the project the list rests on.
  const partialLine = indexCoverageLine(globalDbPath(), rootDir, true)
  if (partialLine !== undefined && opts.json !== true) emitErr(partialLine)
  if (ignoredRows > 0 && opts.json !== true) emitErr(ignoredPathsNote(ignoredRows, 'symbol'))

  const preGrepCount = results.length
  const matchesGrep = opts.grep !== undefined ? compileGrepMatcher(opts.grep) : undefined
  const grepped = matchesGrep !== undefined ? results.filter((r) => matchesGrep(r.name)) : results
  const sliced = grepped.slice(0, opts.top ?? grepped.length)

  if (opts.json === true) {
    const capped = guardJsonRows(sliced.map((r) => {
      const displayPath = toDisplayPath(rootDir, r.file)
      return { ...r, file: displayPath, filePath: displayPath }
    }))
    const topTruncated = sliced.length < grepped.length
    const hiddenByGrep = preGrepCount - grepped.length
    emit(redactReadJson({
      items: capped.items,
      truncated: capped.truncated || topTruncated,
      totalCount: grepped.length,
      ...setAsideJson(setAside),
      ...(hiddenByGrep > 0 ? { hiddenByGrep } : {}),
      ...(opts.excludeTests === true && suppressed > 0 ? { hiddenByExcludeTests: suppressed } : {}),
      ...(blindKinds.length > 0 ? { excludedKinds: blindKinds, excludedKindsReason: REF_BLIND_KIND_REASON } : {}),
      ...(refBlindByLanguage > 0 ? { unassessableByLanguage: refBlindByLanguage } : {}),
      ...(partialLine !== undefined ? { indexCoverage: partialLine } : {}),
      ...(ignoredRows > 0 ? { hiddenByIgnoredPath: ignoredRows } : {}),
    }))
    return 0
  }

  if (sliced.length === 0) {
    if (matchesGrep !== undefined && preGrepCount > 0) {
      emit(grepFilteredToEmptyNotice(preGrepCount, opts.grep ?? '', 'dead symbol', 'dead symbols'))
      return 0
    }
    if (opts.excludeTests === true && suppressed > 0) {
      emit(`No dead symbols found (${excludeTestsHiddenNote(suppressed)}).`)
    } else {
      emit('No dead symbols found.')
    }
    if (isIndexEmptyForProject(globalDbPath(), rootDir)) emit(emptyIndexMessage(rootDir))
    return 0
  }

  if (opts.excludeTests === true && suppressed > 0) {
    emit(`${countNoun(sliced.length, 'dead symbol')} (${excludeTestsHiddenNote(suppressed)})`)
  }

  // Without --top the text lists DEAD_TEXT_DEFAULT_ROWS rows and then says how many there are; the JSON stays whole.
  const shown = opts.top === undefined ? sliced.slice(0, DEAD_TEXT_DEFAULT_ROWS) : sliced
  for (const r of shown) {
    const path = displaySafeText(toDisplayPath(rootDir, r.file))
    emit(redactReadText(`${displaySafeText(r.name)}\t${path}:${r.line}`, [path]))
  }
  if (shown.length < sliced.length) emit(`Showing ${shown.length} of ${sliced.length} dead symbols; pass --top ${sliced.length} to list them all.`)
  return 0
}

/** Rows a text listing of `dead` prints when --top is not given. */
const DEAD_TEXT_DEFAULT_ROWS = 100

/** The line that says rows of vendored or generated directories were left out of a list. */
function ignoredPathsNote(count: number, noun: string): string {
  return `${countNoun(count, noun)} in vendored or generated directories (node_modules, dist, build and the like) not listed.`
}

// ---- deps -------------------------------------------------------------------

export interface DepsOptions {
  file: string
  json?: boolean
  /** Only list dependencies whose MODULE SPECIFIER matches this pattern. */
  grep?: string
  /** List the project files that import this file instead of the files it imports. */
  importers?: boolean
}

/** The reverse of runDeps: the git-tracked project files whose relative imports resolve to `file`. It reads the shared import graph rather than the index, because the index records a reference by name alone and a name cannot tell which of two same-named exports an importer reached. */
function runDepsImporters(opts: DepsOptions): number {
  const abs = path.resolve(opts.file)
  const rootDir = resolveProjectRoot({ project: path.dirname(abs) })
  const importGraph = buildImportGraph(rootDir)
  const { files, importedBy } = importGraph
  // The tracked list uses the platform separator and a resolved path uses forward slashes, so both sides are normalized before folding, the same match computeAffected makes for its seeds.
  const trackedByFolded = new Map<string, string>()
  for (const f of files) trackedByFolded.set(foldPath(normalizePath(f)), f)
  const tracked = trackedByFolded.get(foldPath(normalizePath(abs)))
  if (tracked === undefined) {
    emitErr(formatCommandError(`importers come from git-tracked files; ${displaySafeText(toDisplayPath(rootDir, normalizePath(abs)))} is not tracked, or this is not a git repository`))
    return 1
  }
  // Named as git spells it, so a target typed in another case on a case-insensitive filesystem still reports the file's real name.
  const display = toDisplayPath(rootDir, normalizePath(tracked))

  // An importer the host denies is dropped silently before it is counted, grepped or printed.
  const isAllowed = deniedFileFilter()
  const importers = [...(importedBy.get(tracked) ?? [])]
    .filter(isAllowed)
    .map((f) => toDisplayPath(rootDir, normalizePath(f)))
    .sort()
  const matchesGrep = opts.grep !== undefined ? compileGrepMatcher(opts.grep) : undefined
  const filtered = matchesGrep !== undefined ? importers.filter((i) => matchesGrep(i)) : importers
  // Only an empty answer can be a false "none"; a list that names importers is not made wrong by an untraced one.
  const notTraced = importers.length === 0 ? untracedNoticeFor(importGraph, tracked) : null

  // The importers of a file in a language whose imports are never traced are unknown, never none.
  if (untracedLanguageOf(tracked) !== null && notTraced !== null) {
    if (opts.json === true) emit(displaySafeJson({ file: display, notTraced }))
    else emit(notTraced)
    return 0
  }

  if (opts.json === true) {
    const hiddenByGrep = importers.length - filtered.length
    emit(displaySafeJson({ file: display, importedBy: filtered, ...(hiddenByGrep > 0 ? { hiddenByGrep } : {}), ...(notTraced !== null ? { notTraced } : {}) }))
    return 0
  }
  if (matchesGrep !== undefined && importers.length > 0 && filtered.length === 0) {
    emit(grepFilteredToEmptyNotice(importers.length, opts.grep ?? '', 'importer', 'importers'))
    return 0
  }
  if (filtered.length === 0) {
    emit('(no project file imports it)')
    if (notTraced !== null) emit(notTraced)
    return 0
  }
  emit('imported by:')
  for (const i of filtered) emit(`  ${displaySafeText(i)}`)
  return 0
}

const SOURCE_EXTENSIONS = [
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts',
  '.py', '.go', '.rs', '.java', '.rb', '.c', '.h', '.cpp', '.hpp',
]

export function runDeps(opts: DepsOptions): number {
  const denial = readDenial(opts.file)
  if (denial !== null) {
    emitErr(formatCommandError(denial))
    return 1
  }
  let text: string
  try {
    text = decodeSource(fs.readFileSync(opts.file))
  } catch {
    emitErr(formatCommandError(couldNotReadError(opts.file)))
    return 1
  }
  if (opts.importers === true) return runDepsImporters(opts)

  const ext = importsExtensionFor(opts.file)
  const raw = extractImports(text, ext)
  const dir = path.dirname(opts.file)

  const internal: string[] = []
  const external: string[] = []

  for (const imp of raw) {
    if (imp.startsWith('./') || imp.startsWith('../')) {
      const base = path.resolve(dir, imp)
      let resolved = imp
      if (fs.existsSync(base) && fs.statSync(base).isFile()) {
        resolved = base
      } else {
        const baseExt = path.extname(base)
        const bareBase = SOURCE_EXTENSIONS.includes(baseExt) ? base.slice(0, -baseExt.length) : base
        for (const srcExt of SOURCE_EXTENSIONS) {
          const candidate = bareBase + srcExt
          if (fs.existsSync(candidate)) {
            resolved = candidate
            break
          }
        }
        if (resolved === imp && fs.existsSync(base) && fs.statSync(base).isDirectory()) {
          for (const srcExt of SOURCE_EXTENSIONS) {
            const candidate = path.join(base, 'index' + srcExt)
            if (fs.existsSync(candidate)) {
              resolved = candidate
              break
            }
          }
        }
      }
      internal.push(resolved)
    } else if (/^\.+/.test(imp)) {
      internal.push(imp)
    } else {
      external.push(imp)
    }
  }

  const rootDir = resolveProjectRoot({ project: process.cwd() })
  const displayInternal = internal.map((i) => (path.isAbsolute(i) ? toDisplayPath(rootDir, normalizePath(i)) : i))

  const preFilterCount = displayInternal.length + external.length
  const matchesGrep = opts.grep !== undefined ? compileGrepMatcher(opts.grep) : undefined
  const filteredInternal = matchesGrep !== undefined ? displayInternal.filter((i) => matchesGrep(i)) : displayInternal
  const filteredExternal = matchesGrep !== undefined ? external.filter((e) => matchesGrep(e)) : external

  if (opts.json === true) {
    const hiddenByGrep = preFilterCount - (filteredInternal.length + filteredExternal.length)
    emit(displaySafeJson({ file: toDisplayPath(rootDir, normalizePath(opts.file)), internal: filteredInternal, external: filteredExternal, ...(hiddenByGrep > 0 ? { hiddenByGrep } : {}) }))
    return 0
  }

  if (matchesGrep !== undefined && preFilterCount > 0 && filteredInternal.length === 0 && filteredExternal.length === 0) {
    emit(grepFilteredToEmptyNotice(preFilterCount, opts.grep ?? '', 'dependency', 'dependencies'))
    return 0
  }

  if (filteredInternal.length > 0) {
    emit('internal:')
    for (const i of filteredInternal) emit(`  ${displaySafeText(i)}`)
  }
  if (filteredExternal.length > 0) {
    emit('external:')
    for (const e of filteredExternal) emit(`  ${displaySafeText(e)}`)
  }
  if (filteredInternal.length === 0 && filteredExternal.length === 0) {
    emit(importsAreRead(text, opts.file) ? '(no imports found)' : displaySafeText(unreadLanguageNotice(opts.file)))
  }
  return 0
}

// ---- types ------------------------------------------------------------------

export interface TypesOptions {
  file?: string
  json?: boolean
  limit?: number
  /** Only list type declarations whose NAME matches this pattern. */
  grep?: string
  /** `--exclude-tests`: drop type declarations DEFINED in a test file (per isTestFile). */
  excludeTests?: boolean
}

export const TYPES_SCAN_LIMIT = -1

export function runTypes(opts: TypesOptions): number {
  if (opts.limit !== undefined && opts.limit <= 0) {
    emitErr(formatCommandError(`--limit must be a positive number, got: ${echoedValue(String(opts.limit))}`))
    return 1
  }

  if (opts.file !== undefined) {
    const denial = readDenial(opts.file)
    if (denial !== null) {
      emitErr(formatCommandError(denial))
      return 1
    }
  }

  const limit = opts.limit ?? 500
  const excludeTests = opts.excludeTests === true
  const filePath = opts.file !== undefined ? resolveSpecPath(opts.file) : undefined
  const fpOpt = filePath !== undefined ? { filePath } : {}
  const rootDir = resolveProjectRoot({ project: process.cwd() })
  // The named file's rows are refreshed before they answer; one that cannot be refreshed is warned about and marked in the JSON.
  const typesStale = filePath !== undefined && healStaleResultFiles([filePath]).stillStale.has(filePath)
  if (typesStale && opts.json !== true) warnIfFilesStale([filePath], 'types')

  const results: SymbolEntry[] = []
  let suppressed = 0
  const isAllowed = deniedFileFilter()
  // A named file is asked for by name and listed whatever directory it is in; a project-wide listing leaves out rows held out of band under node_modules, dist and the like, and counts them.
  let ignoredRows = 0
  const leaveOutIgnored = (r: SymbolEntry): boolean => {
    if (filePath !== undefined || !isAllowed(r.filePath) || !isIgnoredIndexPath(r.filePath, rootDir)) return false
    ignoredRows += 1
    return true
  }

  for (const k of TYPE_KINDS) {
    const rows = querySymbols({ kind: k, ...fpOpt, limit: TYPES_SCAN_LIMIT, rootDir })
    const syms = rows.filter((r) => isAllowed(r.filePath) && !leaveOutIgnored(r))
    for (const sym of syms) {
      if (excludeTests && isTestFile(toDisplayPath(rootDir, sym.filePath))) {
        suppressed += 1
        continue
      }
      results.push(sym)
    }
  }

  const classRows = querySymbols({ kind: 'class', ...fpOpt, limit: TYPES_SCAN_LIMIT, rootDir })
  const classes = classRows.filter((r) => isAllowed(r.filePath) && looksLikeTypeClass(r.body) && !leaveOutIgnored(r))
  for (const cls of classes) {
    if (!looksLikeTypeClass(cls.body)) continue
    if (excludeTests && isTestFile(toDisplayPath(rootDir, cls.filePath))) {
      suppressed += 1
      continue
    }
    results.push(cls)
  }

  results.sort(
    (a, b) => a.filePath.localeCompare(b.filePath, 'en') || a.lineStart - b.lineStart,
  )
  if (ignoredRows > 0 && opts.json !== true) emitErr(ignoredPathsNote(ignoredRows, 'type declaration'))

  if (results.length === 0) {
    if (opts.file !== undefined && !fs.existsSync(opts.file)) {
      emitErr(formatCommandError(couldNotReadError(opts.file)))
      return 1
    }
    const ctx = opts.file !== undefined ? ` in ${echoedValue(opts.file)}` : ''
    if (excludeTests && suppressed > 0) {
      if (opts.json === true) {
        emit(displaySafeJson({ items: [], truncated: false, totalCount: 0, hiddenByExcludeTests: suppressed }))
        return 0
      }
      emit(`No non-test type declarations found${ctx} (${excludeTestsHiddenNote(suppressed)})`)
      return 0
    }
    emitErr(formatCommandError(`No type declarations found${ctx}`))
    if (opts.json !== true && isIndexEmptyForProject(globalDbPath(), rootDir)) emitErr(emptyIndexMessage(rootDir))
    return 1
  }

  const preFilterCount = results.length
  const matchesGrep = opts.grep !== undefined ? compileGrepMatcher(opts.grep) : undefined
  const matched = matchesGrep !== undefined ? results.filter((r) => matchesGrep(r.name)) : results

  const eligibleCount = matched.length
  const perKindShown = new Map<string, number>()
  const filtered = matched.filter((r) => {
    const seen = perKindShown.get(r.kind) ?? 0
    if (seen >= limit) return false
    perKindShown.set(r.kind, seen + 1)
    return true
  })
  const cappedOut = eligibleCount - filtered.length

  if (filtered.length === 0) {
    if (opts.json === true) {
      emit(displaySafeJson({ items: [], truncated: false, totalCount: 0, hiddenByGrep: preFilterCount }))
      return 0
    }
    emit(grepFilteredToEmptyNotice(preFilterCount, opts.grep ?? '', 'type declaration', 'type declarations'))
    return 0
  }

  if (opts.json === true) {
    const capped = guardJsonRows(filtered.map((r) => ({ ...r, filePath: toDisplayPath(rootDir, r.filePath), ...(typesStale ? { stale: true } : {}) })))
    const hiddenByGrep = preFilterCount - eligibleCount
    emit(redactReadJson({
      items: capped.items,
      truncated: capped.truncated || cappedOut > 0,
      totalCount: eligibleCount,
      ...(hiddenByGrep > 0 ? { hiddenByGrep } : {}),
      ...(excludeTests && suppressed > 0 ? { hiddenByExcludeTests: suppressed } : {}),
      ...(ignoredRows > 0 ? { hiddenByIgnoredPath: ignoredRows } : {}),
    }))
    return 0
  }

  if (excludeTests && suppressed > 0) {
    emit(`${countNoun(filtered.length, 'type declaration')} (${excludeTestsHiddenNote(suppressed)})`)
  }

  for (const r of filtered) {
    const path = toDisplayPath(rootDir, r.filePath)
    emit(redactReadText(`${displaySafeText(r.name)}\t${displaySafeText(r.kind)}\t${formatSymbolLocation(displaySafeText(path), r.lineStart)}`, [displaySafeText(path)]))
  }
  if (cappedOut > 0) {
    emitErr(`Showing ${filtered.length} of ${eligibleCount} type declarations (--limit is per kind; raise it to see the rest).`)
  }
  return 0
}

// ---- scope ------------------------------------------------------------------

export interface ScopeOptions {
  spec: string
  json?: boolean
  projectRoot?: string
}

export function runScope(opts: ScopeOptions): number {
  const colonIdx = opts.spec.lastIndexOf(':')
  if (colonIdx <= 0) {
    emitErr(formatCommandError(`Invalid spec — expected "file:line", got: ${opts.spec}`))
    return 1
  }

  const file = opts.spec.slice(0, colonIdx)
  const lineStr = opts.spec.slice(colonIdx + 1)

  if (!/^\d+$/.test(lineStr)) {
    emitErr(formatCommandError(`Invalid line number: ${lineStr}`))
    return 1
  }
  const line = Number.parseInt(lineStr, 10)
  if (!Number.isSafeInteger(line) || line < 1) {
    emitErr(formatCommandError(`Invalid line number: ${lineStr}`))
    return 1
  }

  const confined = fileConfinementRefusal('This file', file, opts.projectRoot)
  if (confined !== null) {
    emitErr(formatCommandError(confined))
    return 1
  }

  const filePath = resolveSpecPath(file, opts.projectRoot ?? process.cwd())
  const denial = readDenial(filePath)
  if (denial !== null) {
    emitErr(formatCommandError(denial))
    return 1
  }
  // The line is matched against the file as it is now: refresh its rows first, and say so when they stay old.
  const scopeStale = healStaleResultFiles([filePath]).stillStale.has(filePath)
  if (scopeStale && opts.json !== true) warnIfFilesStale([filePath], 'scope')
  const enclosing = querySymbols({ filePath, enclosingLine: line, limit: ALL_SYMBOLS_IN_FILE_LIMIT })
    .sort((a, b) => b.lineStart - a.lineStart || a.lineEnd - b.lineEnd || a.name.localeCompare(b.name, 'en'))

  if (enclosing.length === 0) {
    if (querySymbols({ filePath, limit: 1 }).length === 0) {
      if (!fs.existsSync(filePath)) {
        emitErr(formatCommandError(couldNotReadError(file)))
        return 1
      }
      emitErr(
        formatCommandError(symbolExtractorGap(file, filePath) ??
          `No indexed symbols in ${echoedValue(file)} — the file exists but nothing is indexed for it, so every line looks empty`),
      )
      return 1
    }
    emitErr(formatCommandError(`No symbols enclosing line ${line} in ${echoedValue(file)}`))
    return 1
  }

  const scopeDisplayRoot = getDisplayRoot()

  if (opts.json === true) {
    emit(
      redactReadJson(
        // The body stays out of the answer: scope names where a line sits, and `read` fetches the code.
        enclosing.map(({ body: _body, ...s }) => ({ ...s, filePath: toDisplayPath(scopeDisplayRoot, s.filePath), ...(scopeStale ? { stale: true } : {}) }))),
    )
    return 0
  }

  for (const s of enclosing) {
    const path = toDisplayPath(scopeDisplayRoot, s.filePath)
    emit(redactReadText(`${displaySafeText(s.name)}\t${displaySafeText(s.kind)}\t${formatSymbolLocation(displaySafeText(path), s.lineStart, s.lineEnd)}`, [displaySafeText(path)]))
  }
  return 0
}

/** Code graph analysis and query commands: similar, context-for, test-for, coverage-gaps, arch, blame, and ask. */

import * as fs from 'node:fs'
import * as path from 'node:path'

import { extractImports, importsExtensionFor } from './import_export_extract.js'
import { querySymbols, queryRefs, searchSymbolsFts } from './index_reader.js'
import { displaySafeText, normalizePath, toDisplayPath, displaySafeJson } from './paths.js'
import { redactReadJson, redactReadText } from './fence_cap.js'
import { echoedValue, quotedArg } from './hint_suggestion_guard.js'
import { couldNotReadError } from './could_not_read.js'
import { resolveSpecPath } from './spec_path.js'
import { fenceUntrusted } from './untrusted_fence.js'
import { UNTRUSTED_FILE_TAG } from './injection_scan.js'
import { getDisplayRoot, resolveProjectRoot } from './project.js'
import { createDefaultImportIndex, mergeDefaultImportRefs } from './default_import_refs.js'
import { guardJsonRows, readFileText } from './read_commands.js'
import { deniedFileFilter, resolveSymbolSpecOrEmitError } from './read_spec.js'
import { buildImportGraph, formatUntraced, untracedNoticeFor } from './import_graph.js'
import type { ImportGraph } from './import_graph.js'
import { detectModules, renderModules } from './modules.js'
import { estimateTokens } from './overflow_guard.js'
import { runGit, isTestFile, extractErrorMessage, countNoun, foldPath } from './util.js'
import { filteredSubject } from './filter_notice.js'
import { globalDbPath } from './constants.js'
import { formatSymbolLocation } from './indexed_source.js'
import { isIndexEmptyForProject, emptyIndexMessage, indexCoverageLine } from './index_health.js'
import {
  ALL_SYMBOLS_IN_FILE_LIMIT,
  UNBOUNDED_REF_LIMIT,
  MAX_CYCLES,
  ENTRY_NAMES,
  isSyntaxInvokedName,
  enclosingSymbol,
  buildFileSymCache,
  findCyclesCapped,
} from './graph_traversal.js'
import { emit, emitErr } from './emit.js'
import { detectLanguage, type RefEntry } from './parser_types.js'
import { languagesInteroperate } from './language_specs.js'
import { readDenial } from './read_deny.js'
import { isRefIndexedFile, languageLabel } from './ref_blindness.js'
import { formatCommandError, formatGitFailure, formatIndexSearchFailure } from './command_error.js'

// ---- similar ----------------------------------------------------------------

const SIMILAR_FETCH_FACTOR = 5
const SIMILAR_FETCH_FLOOR = 500

export interface SimilarOptions {
  spec: string
  top?: number
  json?: boolean
}

export function runSimilar(opts: SimilarOptions): number {
  if (opts.top !== undefined && opts.top <= 0) {
    emitErr(formatCommandError(`--top must be a positive number, got: ${echoedValue(String(opts.top))}`))
    return 1
  }
  const sepIdx = opts.spec.lastIndexOf('::')
  if (sepIdx < 0) {
    emitErr(formatCommandError(`Invalid spec - expected "file::symbol", got: ${opts.spec}`))
    return 1
  }
  const top = opts.top ?? 10

  const anchor = resolveSymbolSpecOrEmitError('similar', opts.spec, undefined)
  if (anchor === null) return 1

  const words = [anchor.name, ...(anchor.docstring ?? '').split(/\s+/).filter((w: string) => w.length > 4)]
  const query = words.slice(0, 8).join(' ')

  const rootDir = resolveProjectRoot({ project: process.cwd() })
  // Each fetched row carries its body, so the fetch is a few times the top with a floor, never the whole index.
  const fetchLimit = Math.max(top * SIMILAR_FETCH_FACTOR, SIMILAR_FETCH_FLOOR)
  let hits: ReturnType<typeof searchSymbolsFts>
  try {
    hits = searchSymbolsFts(query, fetchLimit, undefined, rootDir)
  } catch (err) {
    emitErr(formatIndexSearchFailure(err))
    return 1
  }
  const isAllowed = deniedFileFilter()
  const matches = hits.filter(
    (h) => isAllowed(h.filePath) && !(h.filePath === anchor.filePath && h.name === anchor.name),
  )
  const results = matches.slice(0, top)

  if (matches.length > results.length) {
    const count = hits.length >= fetchLimit ? `at least ${matches.length}` : `${matches.length}`
    emitErr(`Showing top ${results.length} of ${count} similar symbols (raise --top to see the rest).`)
  }

  if (opts.json === true) {
    emit(redactReadJson(results.map((h) => ({ name: h.name, kind: h.kind, file: h.filePath, line: h.lineStart }))))
    return 0
  }
  for (const h of results) {
    const path = toDisplayPath(rootDir, h.filePath)
    emit(redactReadText(`${displaySafeText(h.name)}\t${displaySafeText(h.kind)}\t${formatSymbolLocation(displaySafeText(path), h.lineStart)}`, [displaySafeText(path)]))
  }
  return 0
}

// ---- context-for ------------------------------------------------------------

export interface ContextForOptions {
  task: string
  top?: number
  budget?: number
  json?: boolean
}

export function runContextFor(opts: ContextForOptions): number {
  if (opts.top !== undefined && opts.top <= 0) {
    emitErr(formatCommandError(`--top must be a positive number, got: ${echoedValue(String(opts.top))}`))
    return 1
  }
  const top = opts.top ?? 12
  const budget = opts.budget

  const rootDir = resolveProjectRoot({ project: process.cwd() })
  let fetched: ReturnType<typeof searchSymbolsFts>
  try {
    fetched = searchSymbolsFts(opts.task, top + 1, undefined, rootDir)
  } catch (err) {
    emitErr(formatIndexSearchFailure(err))
    return 1
  }
  const moreBeyondTop = fetched.length > top
  const hits = fetched.slice(0, top)

  if (hits.length === 0) {
    emitErr(formatCommandError(`No matches found for ${echoedValue(opts.task)}`))
    return 1
  }

  interface ContextEntry { file: string; symbol: string; kind: string; line: number; readCmd: string }
  const entries: ContextEntry[] = []
  let tokensSoFar = 0

  for (const h of hits) {
    const bodyTokens = estimateTokens(h.body ?? '')
    if (budget !== undefined && tokensSoFar + bodyTokens > budget) continue
    tokensSoFar += bodyTokens
    entries.push({ file: h.filePath, symbol: h.name, kind: h.kind, line: h.lineStart, readCmd: `token-goat read ${quotedArg(`${displaySafeText(h.filePath)}::${displaySafeText(h.name)}@${h.lineStart}`)}` })
  }

  const skippedByBudget = hits.length - entries.length
  const notices: string[] = []
  if (skippedByBudget > 0 && budget !== undefined) {
    notices.push(
      entries.length === 0
        ? `Nothing is shown: ${filteredSubject(skippedByBudget, 'matching symbol', 'matching symbols').subject} larger than --budget ${countNoun(budget, 'token')}. Raise --budget.`
        : `Showing ${entries.length} of ${countNoun(hits.length, 'matching symbol')}; ${skippedByBudget} did not fit --budget ${countNoun(budget, 'token')}.`,
    )
  }
  if (moreBeyondTop) notices.push(`More matches exist beyond --top ${top} (raise it to see them).`)
  for (const n of notices) emitErr(n)

  if (opts.json === true) {
    emit(redactReadJson(entries))
    return 0
  }
  for (const e of entries) {
    const path = displaySafeText(toDisplayPath(rootDir, e.file))
    emit(redactReadText(`token-goat read ${quotedArg(`${path}::${displaySafeText(e.symbol)}@${e.line}`)}`, [path]))
  }
  return 0
}

// ---- test-for ---------------------------------------------------------------

export interface TestForOptions {
  file: string
  json?: boolean
}

export interface TestForEntry { testFile: string; testFunctions: string[] }

/** Whether `fromFile` names `target` in a relative import. The specifier is resolved the way import_graph.ts resolves one: a `.js`/`.mjs`/`.cjs` suffix written against compiled output stands for the source file, and a directory stands for its `index` file. */
function importsFile(fromFile: string, target: string): boolean {
  let text: string
  try {
    text = fs.readFileSync(fromFile, 'utf8')
  } catch {
    return false
  }
  const exact = foldPath(normalizePath(target))
  const bare = exact.replace(/\.[^./]+$/, '')
  for (const spec of extractImports(text, importsExtensionFor(fromFile))) {
    if (!spec.startsWith('.')) continue
    const base = foldPath(normalizePath(path.resolve(path.dirname(fromFile), spec.replace(/\.(m?js|cjs)$/, ''))))
    if (base === exact || base === bare || `${base}/index` === bare) return true
  }
  return false
}

const CFG_TEST_ATTRIBUTE = /^\s*#\[cfg\(test\)\]\s*$/

/** The line spans of the items a Rust file marks `#[cfg(test)]` (the unit-test module, or a test-only function), read once per file; an empty list for any other language or an unreadable file. */
function cfgTestSpans(filePath: string, cache: Map<string, Array<[number, number]>>): Array<[number, number]> {
  const key = foldPath(filePath)
  const cached = cache.get(key)
  if (cached !== undefined) return cached
  const spans: Array<[number, number]> = []
  cache.set(key, spans)
  if (detectLanguage(filePath) !== 'rust' || readDenial(filePath) !== null) return spans
  let lines: string[]
  try {
    lines = fs.readFileSync(filePath, 'utf8').split(/\r\n|\r|\n/)
  } catch {
    return spans
  }
  const attributeLines: number[] = []
  lines.forEach((line, i) => {
    if (CFG_TEST_ATTRIBUTE.test(line)) attributeLines.push(i + 1)
  })
  if (attributeLines.length === 0) return spans
  const symbols = querySymbols({ filePath, limit: ALL_SYMBOLS_IN_FILE_LIMIT }).sort((a, b) => a.lineStart - b.lineStart)
  for (const attributeLine of attributeLines) {
    const item = symbols.find((s) => s.lineStart >= attributeLine)
    if (item !== undefined) spans.push([item.lineStart, item.lineEnd])
  }
  return spans
}

/** True when the reference sits inside an item its own Rust file marks `#[cfg(test)]`. */
function inCfgTest(ref: { filePath: string; line: number }, cache: Map<string, Array<[number, number]>>): boolean {
  return cfgTestSpans(ref.filePath, cache).some(([start, end]) => ref.line >= start && ref.line <= end)
}

export function runTestFor(opts: TestForOptions): number {
  const filePath = resolveSpecPath(opts.file)
  const symbols = querySymbols({ filePath, limit: ALL_SYMBOLS_IN_FILE_LIMIT })

  if (!fs.existsSync(opts.file) && symbols.length === 0) {
    emitErr(formatCommandError(couldNotReadError(opts.file)))
    return 1
  }

  const rootDir = resolveProjectRoot({ project: process.cwd() })
  const testFileMap = new Map<string, Set<string>>()
  const getSyms = buildFileSymCache()
  const targetKey = foldPath(normalizePath(filePath))
  const importVerdicts = new Map<string, boolean>()
  const cfgSpans = new Map<string, Array<[number, number]>>()
  const ownTestFns = new Set<string>()
  const defaultImports = createDefaultImportIndex(readFileText, { rootDir })
  // The import graph is built at most once per run, and only when a name collision or an empty answer needs it; null when the project has no git-tracked file list to build it from.
  let importGraph: ImportGraph | null | undefined
  const getImportGraph = (): ImportGraph | null => {
    if (importGraph === undefined) {
      try {
        importGraph = buildImportGraph(rootDir)
      } catch {
        importGraph = null
      }
    }
    return importGraph
  }
  let importersOfTarget: Set<string> | undefined
  const graphSaysImports = (fromFile: string): boolean => {
    if (importersOfTarget === undefined) {
      importersOfTarget = new Set<string>()
      const graph = getImportGraph()
      if (graph !== null) {
        for (const [file, importers] of graph.importedBy) {
          if (foldPath(normalizePath(file)) !== targetKey) continue
          for (const i of importers) importersOfTarget.add(foldPath(normalizePath(i)))
        }
      }
    }
    return importersOfTarget.has(foldPath(normalizePath(fromFile)))
  }

  // A reference is recorded by name alone, so it only points at this file when nothing else in the project defines that name. zip_bounds.ts declares interface members called `name`, `start` and `push`, and a constructor; every test file in the repository uses one of those, so all 605 of them were listed where five import the module. A name some other non-test file also defines is therefore evidence only in a test file that imports this one.
  for (const name of new Set(symbols.map((s) => s.name))) {
    const definedElsewhere = querySymbols({ name, rootDir, limit: ALL_SYMBOLS_IN_FILE_LIMIT }).some(
      (d) => foldPath(normalizePath(d.filePath)) !== targetKey && !isTestFile(toDisplayPath(rootDir, d.filePath)),
    )
    const refs = mergeDefaultImportRefs(queryRefs({ name, limit: UNBOUNDED_REF_LIMIT, rootDir }), defaultImports.refsFor(name, filePath))
    for (const ref of refs) {
      const isTestPath = isTestFile(toDisplayPath(rootDir, ref.filePath))
      // A reference inside a Rust `#[cfg(test)]` item of the target's own file is a test of it, whatever else defines the name.
      const ownTest = !isTestPath && foldPath(ref.filePath) === targetKey && inCfgTest(ref, cfgSpans)
      if (!isTestPath && !ownTest) continue
      if (!ownTest) {
        let imports = importVerdicts.get(ref.filePath)
        if (imports === undefined) {
          imports = graphSaysImports(ref.filePath) || importsFile(ref.filePath, filePath)
          importVerdicts.set(ref.filePath, imports)
        }
        // A test that imports the target is listed; one that only shares the name is not when it defines the name itself, is written in a language that cannot call the target, or the name is defined elsewhere.
        if (!imports && (definedElsewhere || getSyms(ref.filePath).some((s) => s.name === name && !/^\s*declare\b/.test(s.body)) || !languagesInteroperate(detectLanguage(ref.filePath), detectLanguage(filePath)))) continue
      }
      if (!testFileMap.has(ref.filePath)) testFileMap.set(ref.filePath, new Set())
      const enc = enclosingSymbol(getSyms(ref.filePath), ref.line)
      if (enc !== null) {
        testFileMap.get(ref.filePath)!.add(enc.name)
        if (ownTest) ownTestFns.add(enc.name)
      }
    }
  }

  const results: TestForEntry[] = []

  for (const [tf, referencingFns] of testFileMap) {
    const testSyms = querySymbols({ filePath: tf, limit: ALL_SYMBOLS_IN_FILE_LIMIT })
    const testFns = testSyms
      .filter((s) => (/^(test|Test|spec|describe|it)(?:[A-Z_0-9]|$)/.test(s.name) || (foldPath(tf) === targetKey && ownTestFns.has(s.name))) && referencingFns.has(s.name))
      .map((s) => s.name)
    results.push({ testFile: tf, testFunctions: testFns })
  }

  if (opts.json === true) {
    const capped = guardJsonRows(results.map((r) => ({ ...r, testFile: toDisplayPath(rootDir, r.testFile) })))
    emit(redactReadJson({ items: capped.items, truncated: capped.truncated, totalCount: capped.totalCount }))
    return 0
  }
  if (results.length === 0 && symbols.length === 0) {
    emit(`No indexed symbols in ${echoedValue(opts.file)}, so no test could be matched to it. Search the tests for the file's name with token-goat search, or run the project's whole test suite.`)
    return 0
  }
  if (results.length === 0) {
    emit(`No test files found referencing symbols in ${echoedValue(opts.file)}`)
    const graph = getImportGraph()
    const notTraced = graph !== null ? untracedNoticeFor(graph, filePath) : null
    if (notTraced !== null) emit(displaySafeText(notTraced))
    return 0
  }
  for (const r of results) {
    emit(displaySafeText(toDisplayPath(rootDir, r.testFile)))
    for (const fn of r.testFunctions) emit(redactReadText(`  ${displaySafeText(fn)}`))
  }
  return 0
}

// ---- coverage-gaps ----------------------------------------------------------

export interface CoverageGapsOptions {
  top?: number
  includePrivate?: boolean
  json?: boolean
}

export function runCoverageGaps(opts: CoverageGapsOptions): number {
  if (opts.top !== undefined && opts.top <= 0) {
    emitErr(formatCommandError(`--top must be a positive number, got: ${echoedValue(String(opts.top))}`))
    return 1
  }
  const top = opts.top ?? 50
  const rootDir = resolveProjectRoot({ project: process.cwd() })
  const allFns = querySymbols({ kind: 'function', limit: UNBOUNDED_REF_LIMIT, rootDir })
  const allMethods = querySymbols({ kind: 'method', limit: UNBOUNDED_REF_LIMIT, rootDir })
  const candidates = [...allFns, ...allMethods]

  const gaps: Array<{ name: string; kind: string; file: string; line: number }> = []
  // A language whose indexer records no references (outside REF_LANGUAGES) cannot show a test calling anything, so its functions are left out rather than all reported as untested.
  const leftOut = new Set<string>()
  // Same-named symbols share one reference query, and a file is judged a test file once.
  const testRefByName = new Map<string, boolean>()
  const testVerdictByFile = new Map<string, boolean>()
  const cfgSpans = new Map<string, Array<[number, number]>>()
  const defaultImports = createDefaultImportIndex(readFileText, { rootDir })
  const refsHaveTest = (rows: readonly RefEntry[]): boolean =>
    rows.some((r) => {
      let isTest = testVerdictByFile.get(r.filePath)
      if (isTest === undefined) {
        isTest = isTestFile(toDisplayPath(rootDir, r.filePath))
        testVerdictByFile.set(r.filePath, isTest)
      }
      return isTest || inCfgTest(r, cfgSpans)
    })

  for (const sym of candidates) {
    if (!opts.includePrivate && sym.name.startsWith('_')) continue
    if (ENTRY_NAMES.has(sym.name) || isSyntaxInvokedName(sym.name)) continue
    if (!isRefIndexedFile(sym.filePath)) {
      leftOut.add(languageLabel(detectLanguage(sym.filePath)))
      continue
    }
    let nameHasTest = testRefByName.get(sym.name)
    if (nameHasTest === undefined) {
      nameHasTest = refsHaveTest(queryRefs({ name: sym.name, limit: UNBOUNDED_REF_LIMIT, rootDir }))
      testRefByName.set(sym.name, nameHasTest)
    }
    // The default-import rows reach one definition, so they are judged for each symbol and never cached under the name.
    const hasTestRef = nameHasTest || refsHaveTest(defaultImports.refsFor(sym.name, sym.filePath))
    if (!hasTestRef) gaps.push({ name: sym.name, kind: sym.kind, file: sym.filePath, line: sym.lineStart })
  }
  const leftOutList = [...leftOut].sort()
  const leftOutNote = leftOutList.length === 0 ? null : `Left out ${leftOutList.join(', ')}: the index records no references for ${leftOutList.length === 1 ? 'that language' : 'those languages'}, so no test can be seen calling their functions.`

  const sliced = gaps.slice(0, top)

  if (gaps.length > sliced.length) {
    emitErr(`Showing top ${sliced.length} of ${gaps.length} coverage gaps (raise --top to see the rest).`)
  }

  if (leftOutNote !== null) emitErr(leftOutNote)
  // A function whose tests sit in a file the index does not hold reads as untested, so the line goes out beside the list (stderr keeps the JSON a bare array).
  const partialLine = indexCoverageLine(globalDbPath(), rootDir, true)
  if (partialLine !== undefined) emitErr(partialLine)
  if (opts.json === true) {
    emit(redactReadJson(sliced))
    return 0
  }
  if (sliced.length === 0) {
    emit('No coverage gaps found.')
    if (leftOutNote !== null) emit(leftOutNote)
    if (isIndexEmptyForProject(globalDbPath(), rootDir)) emit(emptyIndexMessage(rootDir))
    return 0
  }
  for (const g of sliced) {
    const path = displaySafeText(toDisplayPath(rootDir, g.file))
    emit(redactReadText(`${displaySafeText(g.name)}\t${displaySafeText(g.kind)}\t${path}:${g.line}`, [path]))
  }
  return 0
}

// ---- arch -------------------------------------------------------------------

export interface ArchOptions {
  top?: number
  json?: boolean
  cwd?: string
  modules?: boolean
}

export function runArch(opts: ArchOptions): number {
  if (opts.top !== undefined && opts.top <= 0) {
    emitErr(formatCommandError(`--top must be a positive number, got: ${echoedValue(String(opts.top))}`))
    return 1
  }
  const cwd = opts.cwd ?? process.cwd()
  const top = opts.top ?? 10
  // The whole repository, so a sibling package's imports count; a file outside the folder's own project prints as an absolute path, which resolves from any folder.
  const graphRoot = resolveProjectRoot({ project: cwd })
  const importGraph = buildImportGraph(graphRoot)
  const { files, graph, importedBy } = importGraph
  const notTraced = formatUntraced(importGraph.untraced)
  if (files.length === 0 && opts.json !== true) {
    emit(`no tracked files found under ${echoedValue(toDisplayPath(getDisplayRoot(cwd), cwd))} (is it a git repo?). Nothing to analyse.`)
    return 0
  }

  const allHubs = [...importedBy.entries()].sort((a, b) => b[1].size - a[1].size).map(([f, importers]) => ({ file: f, importedBy: importers.size }))
  const hubsTotal = allHubs.length
  const hubs = allHubs.slice(0, top)

  const allEntryPoints = files.filter((f) => !importedBy.has(f) && (graph.get(f) ?? []).length > 0).map((f) => ({ file: f }))
  const entryPointsTotal = allEntryPoints.length
  const entryPoints = allEntryPoints.slice(0, top)

  const { cycles, truncated: cyclesTruncated } = findCyclesCapped(graph)
  const moduleResult = opts.modules === true ? detectModules(importGraph, graphRoot, top) : null

  if (opts.json === true) {
    const modulePayload = moduleResult === null ? {} : { modules: moduleResult.modules, modulesTotal: moduleResult.modulesTotal, modulesTruncated: moduleResult.modules.length < moduleResult.modulesTotal, modularity: moduleResult.modularity, isolatedCount: moduleResult.isolatedCount, crossImports: moduleResult.crossImports, crossImportsTotal: moduleResult.crossImportsTotal, crossImportsTruncated: moduleResult.crossImports.length < moduleResult.crossImportsTotal, noImportEdges: moduleResult.noEdges }
    emit(displaySafeJson({ hubs, hubsTotal, hubsTruncated: hubs.length < hubsTotal, entryPoints, entryPointsTotal, entryPointsTruncated: entryPoints.length < entryPointsTotal, cycles, ...(cyclesTruncated ? { cyclesTruncated: true } : {}), ...(notTraced !== null ? { notTraced } : {}), ...modulePayload }))
    return 0
  }

  emit(hubs.length < hubsTotal ? `hubs (top ${hubs.length} of ${hubsTotal} most-imported):` : `hubs (${hubsTotal} most-imported):`)
  for (const h of hubs) emit(`  ${h.importedBy} importers\t${displaySafeText(toDisplayPath(getDisplayRoot(opts.cwd), h.file))}`)
  emit(entryPoints.length < entryPointsTotal ? `entry points (imported by nobody, top ${entryPoints.length} of ${entryPointsTotal}):` : `entry points (imported by nobody, ${entryPointsTotal} found):`)
  for (const e of entryPoints) emit(`  ${displaySafeText(toDisplayPath(getDisplayRoot(opts.cwd), e.file))}`)
  emit(cyclesTruncated ? `cycles (first ${cycles.length}, truncated at the ${MAX_CYCLES}-cycle enumeration limit: more cycles exist):` : `cycles (${cycles.length} found):`)
  for (const c of cycles) emit(`  ${c.map((f) => displaySafeText(toDisplayPath(getDisplayRoot(opts.cwd), f))).join(' -> ')}`)
  if (moduleResult !== null) for (const line of renderModules(moduleResult, top)) emit(line)
  if (notTraced !== null) emit(notTraced)
  return 0
}

// ---- blame ------------------------------------------------------------------

export interface BlameOptions {
  spec: string
  json?: boolean
  cwd?: string
}

/** `author-time` plus `author-tz` rendered as plain blame prints a date: `YYYY-MM-DD HH:MM:SS +ZZZZ`. */
function porcelainDate(time: string, tz: string): string {
  const seconds = Number.parseInt(time, 10)
  const tzMatch = /^([+-])(\d{2})(\d{2})$/.exec(tz)
  if (!Number.isFinite(seconds) || tzMatch === null) return ''
  const offsetMinutes = (tzMatch[1] === '-' ? -1 : 1) * (Number.parseInt(tzMatch[2] ?? '0', 10) * 60 + Number.parseInt(tzMatch[3] ?? '0', 10))
  const shifted = new Date((seconds + offsetMinutes * 60) * 1000).toISOString()
  return `${shifted.slice(0, 10)} ${shifted.slice(11, 19)} ${tz}`
}

/** Parse `git blame --line-porcelain`: a header `<sha> <orig> <final> [<n>]`, header lines such as `author` and `author-time`, a `filename` line, then the source line behind a tab. Reads fields by name, so a line that came from another path (a renamed file) parses like any other. */
function parseLinePorcelain(raw: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  let cur: { commit: string; line: number; author: string; time: string; tz: string; boundary: boolean } | null = null
  for (const l of raw.split('\n')) {
    if (cur === null) {
      const h = /^([0-9a-f]{7,64}) \d+ (\d+)(?: \d+)?$/.exec(l)
      if (h !== null) cur = { commit: h[1] ?? '', line: Number.parseInt(h[2] ?? '0', 10), author: '', time: '', tz: '', boundary: false }
      else if (l.length > 0) out.push({ raw: l })
      continue
    }
    if (l.startsWith('\t')) {
      out.push({ commit: cur.commit, boundary: cur.boundary, author: cur.author, date: porcelainDate(cur.time, cur.tz), line: cur.line, content: l.slice(1) })
      cur = null
    } else if (l.startsWith('author ')) cur.author = l.slice(7).trim()
    else if (l.startsWith('author-time ')) cur.time = l.slice(12).trim()
    else if (l.startsWith('author-tz ')) cur.tz = l.slice(10).trim()
    else if (l === 'boundary') cur.boundary = true
  }
  return out
}

export function runBlame(opts: BlameOptions): number {
  const sepIdx = opts.spec.lastIndexOf('::')
  if (sepIdx < 0) {
    emitErr(formatCommandError(`Invalid spec - expected "file::symbol", got: ${displaySafeText(opts.spec)}`))
    return 1
  }
  const cwd = opts.cwd ?? process.cwd()

  const sym = resolveSymbolSpecOrEmitError('blame', opts.spec, undefined)
  if (sym === null) return 1
  const filePath = sym.filePath
  const start = sym.lineStart
  const end = sym.lineEnd

  let raw: string
  try {
    const result = runGit(['blame', ...(opts.json === true ? ['--line-porcelain'] : []), '-L', `${start},${end}`, '--', filePath], { cwd })
    if (result.exitCode !== 0) {
      emitErr(formatGitFailure('blame', result.stderr))
      return 1
    }
    raw = result.stdout
  } catch (e) {
    emitErr(formatCommandError(`git blame failed: ${extractErrorMessage(e)}`))
    return 1
  }

  if (opts.json === true) {
    emit(redactReadJson({ symbol: sym.name, file: filePath, lines: parseLinePorcelain(raw) }))
    return 0
  }

  const path = displaySafeText(toDisplayPath(getDisplayRoot(opts.cwd), filePath))
  emit(redactReadText(`${displaySafeText(sym.name)}\t${path}:${start}-${end}`, [path]))
  emit(fenceUntrusted(redactReadText(raw.trim()), UNTRUSTED_FILE_TAG))
  return 0
}


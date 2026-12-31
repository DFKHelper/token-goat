/** Outline and skeleton command handlers. Implements token-goat skeleton and token-goat outline, extracting symbol maps without loading full bodies, with multi-file support and filtering. */

import * as fs from 'node:fs'
import type { SymbolEntry } from './parser_types.js'
import { indexedSourceText } from './indexed_source.js'
import { toDisplayPath, displaySafeText } from './paths.js'
import { redactReadJson, redactReadText } from './fence_cap.js'
import { resolveSpecPath } from './spec_path.js'
import {
  queryFileSymbolsWithIds,
  countSymbols,
  queryRefCounts,
  queryRefs,
  getFileEntry,
} from './index_reader.js'
import { SKELETON_SYMBOL_CAP, globalDbPath } from './constants.js'
import { INI_ENTRY_CAP, extractEnvUncapped, extractIniUncapped } from './languages/ini_idx.js'
import { quotedArg } from './hint_suggestion_guard.js'
import { compileGrepMatcher, countContentLines, countNoun, decodeSource } from './util.js'
import { filtersFilteredToEmptyNotice } from './filter_notice.js'
import { resolveProjectRoot, getDisplayRoot } from './project.js'
import { isVirtualIndexedPath, NOTEBOOK_CELL_LINES_SUFFIX } from './indexed_source.js'
import { enqueueDirtyPathSafe } from './hooks_index.js'

import { indexFileSyncPinned, healStaleIndex, staleWarning, guardText, fileIsGone, indexFreshness, recordReadStat, recordStaleServed, guardJsonRows, resolveBody, sumFileSizes } from './read_commands.js'
import { noSymbolsMessage, formatStatsSuffix, hasRealDocstring } from './read_meta.js'
import { firstBodyLine } from './read_suggest.js'
import { parseMultiFileSpec, fileConfinementRefusal, deniedFileFilter } from './read_spec.js'
import { extractSignature } from './read_signature.js'
import { assertReadAllowed, hookDeadlineAt, readDenial, ReadDeniedError } from './read_deny.js'
import { loadPermissionSnapshotOrThrow } from './rewrite_permission.js'
import { getOutlineListingCache, setOutlineListingCache, type OutlineListingCacheValue } from './read_outline_cache.js'

export interface SkeletonOptions {
  file: string
  json?: boolean
  minLines?: number
  /** Match symbol names, plus Java declaration signatures (including annotations). Regex, falling back to a literal substring match when it does not compile -- see compileGrepMatcher. */
  grep?: string
  /** Internal. Set only by the multi-file path, where several files merge into one payload and each row needs to name its own file. Single-file callers already know the file they asked for, and every extra field per row costs rows under the byte cap. */
  includeFilePath?: boolean
  forceRefresh?: boolean
  stats?: boolean
  /** Project root `file` resolves against when relative. Defaults to `process.cwd()`; same field name as {@link SemanticOptions.projectRoot}. Relevant for callers (e.g. an MCP server) whose cwd is not the workspace root -- a relative `file` would otherwise resolve to the wrong absolute index key and silently match nothing. */
  projectRoot?: string
}

export type OutlineOptions = SkeletonOptions

interface OutlineCacheIdentity {
  key: string
  filePath: string
}

/** Character cap for the per-symbol doc annotation in `outline`'s text mode. */
const DOC_SUMMARY_MAX_CHARS = 140
const OUTLINE_CACHE_MAX_GREP_CHARS = 256

function outlineCacheKey(
  resolved: string,
  opts: { minLines?: number; grep?: string; stats?: boolean; projectRoot?: string },
): OutlineCacheIdentity | null {
  if (opts.stats === true || (opts.grep?.length ?? 0) > OUTLINE_CACHE_MAX_GREP_CHARS) return null

  let stat: fs.Stats
  try {
    stat = fs.statSync(resolved)
    if (!stat.isFile()) return null
  } catch {
    return null
  }

  const entry = getFileEntry(resolved)
  if (entry === null || entry.sha === '') return null
  return {
    key: JSON.stringify([
      globalDbPath(),
      resolved,
      entry.sha,
      entry.parserSha ?? '',
      entry.language,
      stat.dev,
      stat.ino,
      stat.size,
      stat.mtimeMs,
      stat.ctimeMs,
      opts.minLines ?? null,
      opts.grep ?? null,
      opts.projectRoot ?? process.cwd(),
    ]),
    filePath: entry.filePath,
  }
}

/** Shortest prefix of a doc line that is a complete sentence, or `null` when it has no usable sentence end. */
function firstSentenceEnd(line: string): number | null {
  const MIN_SENTENCE_CHARS = 30
  const ABBREV = /(?:\b(?:e\.g|i\.e|vs|cf|etc|approx|al|Dr|Mr|Ms|St|Fig|No)\.|\b\p{L}\.)$/u
  for (const m of line.matchAll(/[.!?](?=\s|$)/gu)) {
    const end = m.index + 1
    if (end < MIN_SENTENCE_CHARS) continue
    const head = line.slice(0, end)
    if (ABBREV.test(head)) continue
    return end
  }
  return null
}

/** The line count the skeleton header names: the lines of the document the stored ranges address (a final newline ends the last line rather than starting another), never less than the last line any symbol reaches. The file's own tail after the last symbol (a closing comment, a trailing block of top-level statements) counts, which the last symbol's end does not. An unreadable file falls back to the symbol extent. */
function fileLineCount(resolved: string, symbolExtent: number): number {
  try {
    const text = indexedSourceText(resolved, decodeSource(fs.readFileSync(resolved)))
    if (text === '') return symbolExtent
    return Math.max(symbolExtent, countContentLines(text))
  } catch {
    return symbolExtent
  }
}

/** A doc comment's first line, clipped for the outline, ending in an ellipsis whenever the doc says more than the hint shows: a later sentence on that line, or a later non-blank line. */
function clipDocSummary(docstring: string): string {
  const [firstLine = '', ...rest] = redactReadText(docstring).split('\n')
  const more = rest.some((l) => l.trim() !== '') ? '…' : ''
  const sentence = firstSentenceEnd(firstLine)
  if (sentence !== null && sentence <= DOC_SUMMARY_MAX_CHARS) {
    return sentence === firstLine.length ? `${firstLine}${more}` : `${firstLine.slice(0, sentence)}…`
  }
  if (firstLine.length <= DOC_SUMMARY_MAX_CHARS) return `${firstLine}${more}`
  const cut = firstLine.lastIndexOf(' ', DOC_SUMMARY_MAX_CHARS)
  return `${firstLine.slice(0, cut > 40 ? cut : DOC_SUMMARY_MAX_CHARS).trimEnd()}…`
}

export function filteredToEmptyNotice(preFilterCount: number, minLines: number | undefined, grep: string | undefined): string {
  const parts: string[] = []
  if (minLines !== undefined) parts.push(`--min-lines ${minLines}`)
  if (grep !== undefined) parts.push(`--grep ${grep}`)
  return filtersFilteredToEmptyNotice(preFilterCount, parts, 'indexed symbol', 'indexed symbols', 'the file is indexed')
}

/** Whether any deny rule is loaded for this call; a check that cannot run counts as one. */
function denyRulesInForce(rootDir: string): boolean {
  let denyCount: number | undefined
  const refusal = readDenial(rootDir, {
    loadSnapshot: (cwd, projectDir) => {
      const snapshot = loadPermissionSnapshotOrThrow(cwd, projectDir, {
        outsideProject: 'project-only',
        sources: 'host-loaded',
        deadlineAt: hookDeadlineAt(),
      })
      denyCount = snapshot.deny.length
      return snapshot
    },
  })
  return refusal !== null || (denyCount ?? 0) > 0
}

/** The project-wide reference count per name, less the references a file the host denies holds; a count the filter leaves whole is the stored one. */
function allowedRefCounts(names: string[], rootDir: string): Map<string, number> {
  const counts = queryRefCounts(names, globalDbPath(), rootDir)
  if (!denyRulesInForce(rootDir)) return counts
  const isAllowed = deniedFileFilter()
  for (const [name, stored] of counts) {
    const denied = queryRefs({ name, rootDir, limit: stored }).filter((r) => !isAllowed(r.filePath)).length
    if (denied > 0) counts.set(name, Math.max(0, stored - denied))
  }
  return counts
}

export function prepareSymbolListing(
  file: string,
  opts: { minLines?: number; grep?: string; forceRefresh?: boolean; stats?: boolean; projectRoot?: string },
): { kind: 'confined'; text: string } | { kind: 'empty'; text: string } | { kind: 'ok'; resolved: string; displayRoot: string | undefined; filtered: SymbolEntry[]; preFilterCount: number; refCounts: Map<string, number> | undefined; fullSourceBytes: number; symbolsTruncated: boolean; trueSymbolCount: number | undefined; totalLines: number } {
  const resolved = resolveSpecPath(file, opts.projectRoot ?? process.cwd())
  const confined = fileConfinementRefusal('This file', file, opts.projectRoot)
  if (confined !== null) return { kind: 'confined', text: confined }
  // The listing prints stored signature lines, so a denied file is refused before any row is read.
  assertReadAllowed(resolved)
  if (opts.forceRefresh === true) {
    indexFileSyncPinned(resolved, globalDbPath())
    enqueueDirtyPathSafe(resolved, { alreadyResolved: true })
  } else {
    healStaleIndex(resolved)
  }
  const cache = outlineCacheKey(resolved, opts)
  const cacheKey = cache?.key ?? null
  const displayRoot = getDisplayRoot(opts.projectRoot)
  if (cache !== null && opts.forceRefresh !== true) {
    const cached = getOutlineListingCache(cache.key, { dbPath: globalDbPath(), resolved, filePath: cache.filePath, displayRoot })
    if (cached !== undefined) return { kind: 'ok', ...cached }
  }
  const matchesGrep = opts.grep !== undefined ? compileGrepMatcher(opts.grep) : undefined
  const matches = (s: SymbolEntry): boolean => {
    if (opts.minLines !== undefined && s.lineEnd - s.lineStart + 1 < opts.minLines) return false
    if (matchesGrep === undefined || matchesGrep(s.name)) return true
    if (!s.filePath.toLowerCase().endsWith('.java')) return false
    const body = s.body === '' ? resolveBody(s) : s.body
    return matchesGrep(extractSignature(body, s.kind, s.filePath))
  }

  // Page the scan rather than filtering one capped window: `--grep` compiles to a JS matcher (a guarded regex, or a substring fallback when the pattern is refused), so no SQL clause can express it, and applying it after `LIMIT SKELETON_SYMBOL_CAP` meant a symbol past the 5000th in source order was cut before the predicate ever saw it -- an empty result byte-identical to an honest no-match, under a notice blaming a filter that never ran. The cap now bounds the *matches* and stops the walk as soon as it has that many, so the common case still costs one query. There is deliberately no second cap on how far the walk may go: `isParseSkipEligible` already refuses to index a file larger than `indexing.large_file_skip_kb`, which bounds how many symbols one file can contribute, and peak memory here is one page plus the matches either way, since bodies for non-matching rows are dropped with the page.
  const filtered: SymbolEntry[] = []
  const symbolIds: number[] = []
  let scanned = 0
  let matchesTruncated = false
  let totalLines = 0
  for (let offset = 0; ; offset += SKELETON_SYMBOL_CAP) {
    const page = queryFileSymbolsWithIds({ filePath: resolved, limit: SKELETON_SYMBOL_CAP, offset })
    if (page.length === 0) break
    scanned += page.length
    for (const { id, symbol: s } of page) {
      // `totalLines` measures the file, not the listing: it is the extent the header names beside the symbol count, and it is taken over every row examined rather than only the ones a cap or filter kept, so a cap no longer shrinks the file's reported size along with the listing.
      if (s.lineEnd > totalLines) totalLines = s.lineEnd
      if (!matches(s)) continue
      if (filtered.length === SKELETON_SYMBOL_CAP) { matchesTruncated = true; break }
      filtered.push(s)
      symbolIds.push(id)
    }
    if (matchesTruncated || page.length < SKELETON_SYMBOL_CAP) break
  }

  if (scanned === 0) {
    return { kind: 'empty', text: noSymbolsMessage(file, resolved) }
  }

  // Only a full match list can hide anything now: the walk runs to the end of the file otherwise, so an empty or short listing is a real verdict on every symbol and needs no count to say so.
  const trueSymbolCount = matchesTruncated ? countSymbols({ filePath: resolved }) : undefined
  const symbolsTruncated = matchesTruncated

  const refCounts =
    opts.stats === true
      ? allowedRefCounts(
        filtered.map((s) => s.name),
        resolveProjectRoot({ project: opts.projectRoot ?? process.cwd() }),
      )
      : undefined

  const listing: OutlineListingCacheValue = {
    resolved,
    displayRoot,
    filtered,
    symbolIds,
    preFilterCount: scanned,
    refCounts,
    fullSourceBytes: sumFileSizes([resolved]),
    symbolsTruncated,
    trueSymbolCount,
    totalLines: fileLineCount(resolved, totalLines),
  }
  if (cacheKey !== null) setOutlineListingCache(cacheKey, listing)
  return { kind: 'ok', ...listing }
}

export function runPerFileListing(
  files: string[],
  run: (file: string) => { text: string; code: number },
  json = false,
): { text: string; code: number } {
  const blocks: string[] = []
  let anyOk = false
  for (const file of files) {
    let r: { text: string; code: number }
    try {
      r = run(file)
    } catch (e) {
      // One denied file in a list refuses itself and leaves the other blocks to print.
      if (!(e instanceof ReadDeniedError)) throw e
      r = { text: `${e.prefix}${e.message}`, code: 1 }
    }
    if (r.code === 0) anyOk = true
    blocks.push(r.text)
  }
  if (json) return mergeListingJson(files, blocks, anyOk)
  return { text: blocks.join('\n\n'), code: anyOk ? 0 : 1 }
}

export function mergeListingJson(files: string[], blocks: string[], anyOk: boolean): { text: string; code: number } {
  const items: unknown[] = []
  const errors: { file: string; message: string }[] = []
  let truncated = false
  let totalCount = 0
  // Per-file flags a single-file answer carries, kept under the file's name so a merged answer still says which file they are about.
  const deleted: string[] = []
  const stale: string[] = []
  const leftOut: { file: string; count: number; command: string }[] = []
  type Listing = { items?: unknown[]; truncated?: boolean; totalCount?: number; deleted?: boolean; stale?: boolean; leftOut?: { count: number; command: string } }
  for (const [i, block] of blocks.entries()) {
    const file = files[i] ?? ''
    let parsed: Listing | undefined
    try {
      parsed = JSON.parse(block) as Listing
    } catch {
      parsed = undefined
    }
    if (parsed === undefined || !Array.isArray(parsed.items)) {
      errors.push({ file, message: block.trim() })
      continue
    }
    items.push(...parsed.items)
    if (parsed.truncated === true) truncated = true
    totalCount += parsed.totalCount ?? parsed.items.length
    if (parsed.deleted === true) deleted.push(file)
    if (parsed.stale === true) stale.push(file)
    if (parsed.leftOut !== undefined) leftOut.push({ file, count: parsed.leftOut.count, command: parsed.leftOut.command })
  }
  const payload = {
    items,
    truncated,
    totalCount,
    ...(deleted.length > 0 ? { deleted } : {}),
    ...(stale.length > 0 ? { stale } : {}),
    ...(leftOut.length > 0 ? { leftOut } : {}),
    ...(errors.length > 0 ? { errors } : {}),
  }
  return { text: redactReadJson(payload), code: anyOk ? 0 : 1 }
}

function symbolCountLabel(shown: number, truncated: boolean, trueCount: number | undefined): string {
  if (!truncated || trueCount === undefined || trueCount <= shown) return countNoun(shown, 'symbol')
  return `${shown} of ${countNoun(trueCount, 'symbol')}`
}

export function runSkeleton(opts: SkeletonOptions): { text: string; code: number } {
  const multiFiles = parseMultiFileSpec(opts.file)
  if (multiFiles !== null) return runPerFileListing(multiFiles, (file) => runSkeleton({ ...opts, file, includeFilePath: true }), opts.json === true)

  const prep = prepareSymbolListing(opts.file, opts)
  if (prep.kind === 'confined' || prep.kind === 'empty') {
    return { text: prep.text, code: 1 }
  }
  const { resolved, displayRoot, filtered, preFilterCount, refCounts, fullSourceBytes, symbolsTruncated, trueSymbolCount, totalLines } = prep
  const leftOut = entriesPastIndexLimit(resolved, opts.file, preFilterCount, filtered[0]?.kind)

  if (opts.json === true) {
    const rows = filtered.map((s) => ({
      ...(opts.includeFilePath === true ? { filePath: toDisplayPath(displayRoot, s.filePath) } : {}),
      name: s.name,
      kind: s.kind,
      lineStart: s.lineStart,
      lineEnd: s.lineEnd,
      ...(refCounts !== undefined
        ? { refCount: refCounts.get(s.name) ?? 0, hasDoc: hasRealDocstring(s.docstring) }
        : {}),
    }))
    const capped = guardJsonRows(rows)
    const freshness = indexFreshness(resolved)
    const payload = {
      items: capped.items,
      truncated: capped.truncated || symbolsTruncated || leftOut !== null,
      totalCount: symbolsTruncated ? Math.max(trueSymbolCount ?? 0, capped.totalCount) : leftOut !== null ? Math.max(leftOut.total, capped.totalCount) : capped.totalCount,
      ...(leftOut !== null ? { leftOut: { count: leftOut.count, command: leftOut.command } } : {}),
      ...(fileIsGone(resolved) ? { deleted: true } : {}),
      ...(freshness === 'stale' ? { stale: true } : {}),
    }
    const text = redactReadJson(payload)
    recordStaleServed('skeleton', freshness)
    recordReadStat('stub_view', fullSourceBytes, text, opts.file)
    return { text, code: 0 }
  }

  const lines: string[] = [`# Skeleton: ${displaySafeText(opts.file)}  (${symbolCountLabel(filtered.length, symbolsTruncated, trueSymbolCount)}, ${countNoun(totalLines, 'line')})`]
  if (filtered.length === 0 && preFilterCount > 0) lines.push(filteredToEmptyNotice(preFilterCount, opts.minLines, opts.grep))
  const skeletonRows = foldMacroRows(filtered, opts.file, 'skeleton')
  for (const sym of skeletonRows.shown) {
    const lineStr = sym.lineStart.toString().padStart(6)
    const statsStr = formatStatsSuffix(refCounts, sym)
    lines.push(`  ${lineStr}  ${sym.kind.padEnd(10)}  ${displaySafeText(sym.name)}  ${displaySafeText(firstBodyLine(sym.body === '' ? resolveBody(sym) : sym.body))}${statsStr}`)
  }
  if (skeletonRows.notice !== null) lines.push(skeletonRows.notice)
  const guarded = guardText(staleWarning(resolved, 'skeleton') + lines.join('\n'), 'symbol', undefined, [displaySafeText(opts.file)])
  const text = leftOut === null ? guarded : `${guarded}\nNot listed: ${countNoun(leftOut.count, leftOut.kind)}, because the index keeps the first ${INI_ENTRY_CAP} of ${leftOut.total}. Show them with: ${leftOut.command}`
  recordReadStat('stub_view', fullSourceBytes, text, opts.file)
  return { text, code: 0 }
}

const MACRO_ROWS_LISTED = 200
const MACRO_ROW_FILE = /\.(?:c|h|cc|cpp|cxx|c\+\+|hh|hpp|hxx|h\+\+|ino|cu|cuh)$/i

/** The rows a C or C++ file's outline or skeleton lists: its first MACRO_ROWS_LISTED `#define` rows and every other row, with one notice line for the rest of the macros (read one with the printed command), so a header with hundreds of definitions stays as short as before they were indexed. */
function foldMacroRows(rows: readonly SymbolEntry[], file: string, listing: 'outline' | 'skeleton'): { shown: SymbolEntry[]; notice: string | null } {
  const isMacro = (s: SymbolEntry): boolean => (s.kind === 'constant' || s.kind === 'macro') && MACRO_ROW_FILE.test(s.filePath)
  let seen = 0
  const shown: SymbolEntry[] = []
  const folded: SymbolEntry[] = []
  for (const row of rows) {
    if (isMacro(row) && ++seen > MACRO_ROWS_LISTED) folded.push(row)
    else shown.push(row)
  }
  const first = folded[0]
  if (first === undefined) return { shown, notice: null }
  return { shown, notice: `Not listed: ${folded.length} more ${countNoun(folded.length, 'macro').replace(/^\d+ /, '')}, because the ${listing} lists the first ${MACRO_ROWS_LISTED}. Read one with: token-goat read ${quotedArg(`${file}::${first.name}`)}` }
}

interface EntriesPastIndexLimit {
  count: number
  total: number
  kind: string
  command: string
}

/** The entries of an ini or env file the indexer's own cap kept out of the listing, counted from the file itself, or null when none were. The indexer keeps the first INI_ENTRY_CAP entries and the listing shows what it kept, so a file with more looked complete. */
function entriesPastIndexLimit(resolved: string, file: string, scanned: number, kind: string | undefined): EntriesPastIndexLimit | null {
  if (scanned < INI_ENTRY_CAP || (kind !== 'ini_section' && kind !== 'env_key')) return null
  let text: string
  try {
    text = indexedSourceText(resolved, decodeSource(fs.readFileSync(resolved)))
  } catch {
    return null
  }
  const all = kind === 'ini_section' ? extractIniUncapped(text, resolved) : extractEnvUncapped(text, resolved)
  const first = all[scanned]
  if (first === undefined) return null
  const window = `${first.lineStart}-${Math.max(countContentLines(text), first.lineStart)}`
  return { count: all.length - scanned, total: all.length, kind, command: `token-goat read ${quotedArg(file)} ${quotedArg(window)}` }
}

export function runOutline(opts: OutlineOptions): { text: string; code: number } {
  const multiFiles = parseMultiFileSpec(opts.file)
  if (multiFiles !== null) return runPerFileListing(multiFiles, (file) => runOutline({ ...opts, file, includeFilePath: true }), opts.json === true)

  const prep = prepareSymbolListing(opts.file, opts)
  if (prep.kind === 'confined' || prep.kind === 'empty') {
    return { text: prep.text, code: 1 }
  }
  const { resolved, displayRoot, filtered, preFilterCount, refCounts, fullSourceBytes, symbolsTruncated, trueSymbolCount } = prep
  const leftOut = entriesPastIndexLimit(resolved, opts.file, preFilterCount, filtered[0]?.kind)

  if (opts.json === true) {
    const rows = filtered.map((s) => ({
      ...(opts.includeFilePath === true ? { filePath: toDisplayPath(displayRoot, s.filePath) } : {}),
      name: s.name,
      kind: s.kind,
      lineStart: s.lineStart,
      lineEnd: s.lineEnd,
      docstring: s.docstring,
      parent: s.parent,
      ...(refCounts !== undefined ? { refCount: refCounts.get(s.name) ?? 0, hasDoc: hasRealDocstring(s.docstring) } : {}),
    }))
    const capped = guardJsonRows(rows)
    const freshness = indexFreshness(resolved)
    const payload = {
      items: capped.items,
      truncated: capped.truncated || symbolsTruncated || leftOut !== null,
      totalCount: symbolsTruncated ? Math.max(trueSymbolCount ?? 0, capped.totalCount) : leftOut !== null ? Math.max(leftOut.total, capped.totalCount) : capped.totalCount,
      ...(leftOut !== null ? { leftOut: { count: leftOut.count, command: leftOut.command } } : {}),
      ...(fileIsGone(resolved) ? { deleted: true } : {}),
      ...(freshness === 'stale' ? { stale: true } : {}),
    }
    const text = redactReadJson(payload)
    recordStaleServed('outline', freshness)
    recordReadStat('outline', fullSourceBytes, text, opts.file)
    return { text, code: 0 }
  }

  const lines: string[] = [`# Outline: ${displaySafeText(opts.file)}  (${symbolCountLabel(filtered.length, symbolsTruncated, trueSymbolCount)})`]
  if (filtered.length === 0 && preFilterCount > 0) lines.push(filteredToEmptyNotice(preFilterCount, opts.minLines, opts.grep))
  const outlineRows = foldMacroRows(filtered, opts.file, 'outline')
  for (const sym of outlineRows.shown) {
    const rangeStr = `${sym.lineStart.toString().padStart(4)}-${sym.lineEnd.toString().padEnd(6)}`
    const kindStr = sym.kind.padEnd(14)
    const bodyLen = sym.lineEnd - sym.lineStart + 1
    const docFirst = hasRealDocstring(sym.docstring) ? `  # ${displaySafeText(clipDocSummary(sym.docstring))}` : ''
    const statsStr = formatStatsSuffix(refCounts, sym)
    const notebookSuffix = isVirtualIndexedPath(sym.filePath) ? NOTEBOOK_CELL_LINES_SUFFIX : ''
    lines.push(`  ${rangeStr}  ${kindStr}  ${displaySafeText(sym.name)}  (${bodyLen}ℓ)${docFirst}${statsStr}${notebookSuffix}`)
  }
  if (outlineRows.notice !== null) lines.push(outlineRows.notice)
  const guarded = guardText(staleWarning(resolved, 'outline') + lines.join('\n'), 'symbol', undefined, [displaySafeText(opts.file)])
  const text = leftOut === null ? guarded : `${guarded}\nNot listed: ${countNoun(leftOut.count, leftOut.kind)}, because the index keeps the first ${INI_ENTRY_CAP} of ${leftOut.total}. Show them with: ${leftOut.command}`
  recordReadStat('outline', fullSourceBytes, text, opts.file)
  return { text, code: 0 }
}

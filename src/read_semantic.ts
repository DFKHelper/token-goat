/** The `semantic` command: a dense embedding search fused with a BM25 keyword pass by reciprocal rank, each hit tagged with the symbol that encloses it. */

import * as fs from 'node:fs'
import * as path from 'node:path'

import { loadConfig } from './config.js'
import { formatIndexSearchFailure } from './command_error.js'
import { globalDbPath } from './constants.js'
import { chunkVectorsTableExists } from './chunk_vectors.js'
import { getReadDb } from './db.js'
import { deliveredOutputBytes } from './delivery_cap.js'
import { emitErr } from './emit.js'
import { ORT_WEB_WASM, RUNTIME_UNAVAILABLE_ADVICE } from './embed_runtime.js'
import { isAvailable as embeddingModelAvailable, embeddingBackendLoadError, type EmbeddingPreflightResult, type SearchHit } from './embeddings.js'
import { searchSemantic, OVER_FETCH_FACTOR, MAX_OVER_FETCH } from './semantic_query.js'
import { currentChunkRange, mergeNearbyHits } from './semantic_merge.js'
import { commentSyntaxFor, type CommentSyntax } from './code_fold.js'
import { checkSemanticReadiness, foregroundDownloadDeferred, modelDownloadHeld, WARM_COMMAND } from './embed_preflight.js'
import { withExplicitDownload } from './model_download_gate.js'
import { searchEvidenceSemantically } from './evidence_cache.js'
import { isIndexEmptyForProject, emptyIndexMessage, getEmbeddingCoverage, indexCoverageLine } from './index_health.js'
import { querySymbols, searchSymbolsFts } from './index_reader.js'
import type { SymbolEntry } from './parser_types.js'
import { explainMissingOwnChunk } from './own_chunk_missing.js'
import { displaySafeJson, toDisplayPath } from './paths.js'
import { redactReadJson, redactReadText } from './fence_cap.js'
import { sourceLines } from './source_lines.js'
import { indexedSourceText } from './indexed_source.js'
import { resolveProjectRoot } from './project.js'
import { recordSemanticQuery } from './semantic_distances.js'
import { assessDenseRelevance, floorEmptiedPhrase, weakMatchPhrase } from './semantic_relevance.js'
import { guardJsonRows, guardText, largestFileSize, readFileText, recordReadStat, warnIfFilesStale } from './read_commands.js'
import { keepAllowedRows, ReadDeniedError } from './read_deny.js'
import { previewLines } from './read_meta.js'
import { computeLexicalOverlapBoost, refineSemanticWindow } from './semantic_window.js'
import { deniedFileFilter, resolveProjectConfinement } from './read_spec.js'
import { ensureWorkerAlive } from './worker_lifecycle.js'
import { compileGrepMatcher, countNoun, excludeTestsHiddenNote, extractErrorMessage, isTestFile } from './util.js'
import { grepFilteredToEmptyNotice } from './filter_notice.js'
import { echoedValue, fencedCommand, quotedArg } from './hint_suggestion_guard.js'
import { forClient } from './mcp_client_text.js'

// Resolves the enclosing symbol for a semantic chunk's line range, keyed off its `startLine`.
//
// Containment rule (documented per the semantic-fields task): a symbol is a candidate only if `symbol.lineStart <= chunk.startLine <= symbol.lineEnd` -- the chunk's START line must fall strictly inside the symbol's own indexed range. This deliberately does NOT use "nearest symbol by start line": a top-of-file chunk (imports/module header, before any symbol starts) would otherwise get wrongly labelled with whatever symbol happens to sit below it, even though it isn't inside that symbol at all. Chunk boundaries don't always align with symbol boundaries (embeddings.ts's chunkFile folds short boundary ranges into neighbors and can merge across gaps), so a chunk may overlap zero, one, or several symbols -- the START line picks the candidates, the same "does this line belong to a definition" question `read`/`skeleton` already answer elsewhere in this file, and the end line only rules out the several-symbols case below.
//
// Among all containing candidates, innermost wins: the smallest range (fewest lines) is preferred, e.g. a method chunk resolves to the method itself, not its enclosing class. A candidate is also dropped when the chunk reaches a symbol that is neither inside it nor around it: a window chunk on a small file (the leading gap folded forward, short ranges merged together) or two hits merged by mergeNearbyHits can cover several sibling symbols from the first one's opening line, and naming only the first would say the whole range sits inside it. Any start within the chunk counts, not only one past the candidate's last line, because a sibling can open on the line that closes it (`} function next() {`). Nested symbols and ancestors never disqualify, so a run of sibling methods falls back to the class that holds them all. The same holds for code that is no symbol at all: a top-level call or a class field after the candidate drops it, while the trailing blank and comment lines chunkFile folds onto a symbol's own chunk keep their label. An extension with no known comment syntax counts only blank lines as not code, and a file that cannot be read skips the check rather than guess.
/** One line of a database error, for a notice the user reads in place of a claim of absence. */
function oneLineError(err: unknown): string {
  return extractErrorMessage(err, 'unknown error').split(/\r?\n/)[0]!.slice(0, 200)
}

function resolveEnclosingSymbol(filePath: string, chunkStartLine: number, chunkEndLine: number, linesOf: (filePath: string) => readonly string[] | null): { name: string; kind: string; lineStart: number } | null {
  // No rootDir scope here: filePath alone already narrows to the exact file the hit came from (an absolute path from the embeddings index), so an additional project-prefix filter is redundant and, worse, can spuriously exclude the very row being looked up whenever the stored/queried root strings don't normalize identically (e.g. a symlinked or 8.3-short temp path) -- the same file_path equality check every exact-file lookup in read_commands.ts already relies on without a rootDir filter (see its `resolved` lookups). Unbounded (-1), not a finite cap: querySymbols orders by (file_path, line_start), so a per-file cap on a bare filePath query has no predicate left to combine against and silently drops every symbol past the cutoff -- a generated/data-shaped file with more flat top-level declarations than the old 100,000 cap lost its tail (confirmed with a 100,051-symbol fixture), so a hit landing in the last symbol resolved to no enclosing symbol instead of the real one. Same fix and reasoning as ALL_SYMBOLS_IN_FILE_LIMIT in graph_commands.ts.
  const symbols = querySymbols({ filePath, limit: -1 }, globalDbPath())
  const related = (s: SymbolEntry, t: SymbolEntry): boolean => (t.lineStart >= s.lineStart && t.lineEnd <= s.lineEnd) || (t.lineStart <= s.lineStart && t.lineEnd >= s.lineEnd)
  const holdsChunk = (s: SymbolEntry): boolean => {
    if (symbols.some((t) => t !== s && !related(s, t) && t.lineStart >= chunkStartLine && t.lineStart <= chunkEndLine)) return false
    if (chunkEndLine <= s.lineEnd) return true
    const lines = linesOf(filePath)
    return lines === null || onlyBlankOrComment(lines.slice(s.lineEnd, chunkEndLine), commentSyntaxFor(filePath))
  }
  let best: SymbolEntry | null = null
  for (const s of symbols) {
    if (s.lineStart <= chunkStartLine && chunkStartLine <= s.lineEnd) {
      if ((best === null || s.lineEnd - s.lineStart < best.lineEnd - best.lineStart) && holdsChunk(s)) best = s
    }
  }
  // lineStart is returned alongside name/kind because the fusion key below needs it: a bare name is not unique within a file (two classes can each define a same-named method), and keying on name alone silently collapses two genuinely different symbols into one Map entry, dropping one.
  return best === null ? null : { name: best.name, kind: best.kind, lineStart: best.lineStart }
}

// True when every line is blank or comment under `syntax`; a block comment counts from its opening marker through the line holding its close.
function onlyBlankOrComment(lines: readonly string[], syntax: CommentSyntax | null): boolean {
  let inBlock = false
  for (const line of lines) {
    const trimmed = line.trim()
    if (inBlock) {
      if (syntax?.close !== undefined && trimmed.includes(syntax.close)) inBlock = false
      continue
    }
    if (trimmed === '') continue
    if (syntax === null) return false
    if (syntax.open !== undefined && trimmed.startsWith(syntax.open)) {
      const rest = trimmed.slice(syntax.open.length)
      if (syntax.close === undefined || !rest.includes(syntax.close)) inBlock = true
      else if (rest.slice(rest.indexOf(syntax.close) + syntax.close.length).trim() !== '') return false
      continue
    }
    if (!syntax.line.some((p) => trimmed.startsWith(p))) return false
  }
  return true
}

interface SemanticOptions {
  limit?: number
  /** Project root to scope the search to. Defaults to `process.cwd()`; same field name as {@link ChangedOptions.projectRoot}. Callers whose cwd is not the workspace root (e.g. an MCP server launched by a client from an opaque directory) should pass the actual workspace root explicitly -- otherwise the search silently scopes to the wrong project (or the whole machine-wide index yields nothing under it). */
  projectRoot?: string
  /** Emit machine-readable JSON instead of the human-formatted preview blocks, matching every other surgical-read command's --json convention (symbol, skeleton, outline, refs). */
  json?: boolean
  /** Filter to hits whose FILE PATH matches this pattern (matched against the path as rendered under displayRoot, same convention as `refs --grep`). Regex, falling back to a literal substring match when it does not compile -- see compileGrepMatcher. Applied before the `--limit` slice in both the embeddings and FTS-fallback branches. */
  grep?: string
  /** `--exclude-tests`: drop hits whose file lives in a test file (per isTestFile), matching `refs`/`callers`/`dead`'s flag of the same name. Opt-in; omitted or false leaves output byte-identical to today. Distinct from `grep`, which can only ever *select* paths -- there is no `--grep` pattern that reliably excludes tests, since a negative lookahead silently degrades to a literal substring match on the regex-compile fallback. Composes with `grep`: a hit must satisfy both. Applied before the `--limit` slice in both branches. */
  excludeTests?: boolean
  /** Run semantic embedding preflight check and exit. */
  preflight?: boolean
  /** Warm up the embedding model session in memory before query execution. */
  warm?: boolean
  /** Where the notices go when the caller wants them instead of stderr: each is appended here and none is printed. The CLI leaves it unset and keeps printing; the MCP server collects them so they reach the model. */
  noticeSink?: string[]
}

// Ported from cli.ts's cmdSemantic, which used to throw a CliError (caught by the generic `guard` wrapper, which prefixes it with "token-goat: " before printing to stderr) on a no-matches miss instead of returning a code. The "token-goat: " prefix is baked into the returned text here so the CLI's output stays byte-identical to that historical path. Reciprocal Rank Fusion constant (score = sum over lists of 1/(RRF_K + rank)) -- the conventional k=60, chosen because RRF needs only each list's RANK (not its raw score), which sidesteps having to normalize dense cosine/L2 distance against BM25's unbounded score on incomparable scales.
const RRF_K = 60

// One row of runSemantic's fused dense+BM25 candidate set: dense-sourced rows carry a non-null distance and (when resolveEnclosingSymbol found a containing symbol) a name/kind pulled from that containment lookup, while FTS-sourced rows always carry the exact symbol's own name/kind and a null distance (BM25 has no notion of vector distance) -- a row present in both lists keeps its dense fields (distance, containment-derived name/kind) and simply accumulates the FTS list's rank into its score.
interface FusedSemanticHit {
  filePath: string
  startLine: number
  endLine: number
  name: string | null
  kind: string | null
  distance: number | null
  previewText: string
  windowStartLine: number
  windowEndLine: number
  rrf: number
  // Which of the two retrievals produced this row. Derivable from `distance` for the dense leg alone, but not for the lexical one: a row the dense pass found and the FTS pass also voted for keeps its dense fields and only accumulates rank into `rrf`, so before these flags a both-lists row and a dense-only row rendered identically while sorting differently. That is the whole of what a reader cannot otherwise reconstruct from the printed output.
  inDense: boolean
  inLexical: boolean
}

function semanticHitWindowFields(
  text: string,
  startLine: number,
  query: string,
  name: string | null,
  rrf: number,
  source: 'dense' | 'fts',
): Pick<FusedSemanticHit, 'previewText' | 'windowStartLine' | 'windowEndLine' | 'rrf'> {
  const redacted = redactReadText(text)
  const window = refineSemanticWindow(redacted, startLine, query)
  return {
    previewText: window.text,
    windowStartLine: window.windowStartLine,
    windowEndLine: window.windowEndLine,
    rrf: rrf + (source === 'dense' ? computeLexicalOverlapBoost(query, name ?? '', '', redacted) : 0),
  }
}

/** The fields every `--json` answer carries when matching on meaning took no part in it: the preflight's status, summary and required action when the embeddings are not ready, or the error the dense search raised when they were. Nothing when it ran, so a consumer reads a degraded answer the same way whether hits came back, none did, or the index is empty. */
function semanticDegradedFields(preflight: EmbeddingPreflightResult, searchSemanticError: string | null): { preflightStatus?: string; warning?: string; actionRequired?: string } {
  if (preflight.status !== 'ready') {
    return {
      preflightStatus: preflight.status,
      warning: preflight.summary,
      ...(preflight.actionRequired ? { actionRequired: preflight.actionRequired } : {}),
    }
  }
  if (searchSemanticError !== null) {
    return { preflightStatus: 'degraded', warning: `Matching on meaning failed (${searchSemanticError}); results come from keyword search alone.` }
  }
  return {}
}

export async function runSemantic(query: string, opts: SemanticOptions): Promise<{ text: string; code: number }> {
  // Every notice goes through one of these two, so a caller that passes a sink gets all of them and a caller that does not sees today's stderr output unchanged.
  const warn = (message: string): void => (opts.noticeSink !== undefined ? void opts.noticeSink.push(message) : console.warn(message))
  const warnLine = (message: string): void => (opts.noticeSink !== undefined ? void opts.noticeSink.push(message) : emitErr(message))
  // Same reasoning as runSymbol in read_symbol.ts: a limit of 0 (or negative) would silently query for zero results instead of surfacing a clear "you asked for nothing" error.
  if (opts.limit !== undefined && opts.limit <= 0) {
    const message = (shown: string): string => `--limit must be a positive number, got: ${shown}`
    if (opts.json === true) {
      return { text: displaySafeJson({ error: message(String(opts.limit)) }), code: 1 }
    }
    return { text: message(echoedValue(String(opts.limit))), code: 1 }
  }

  const n = opts.limit !== undefined && Number.isFinite(opts.limit) ? opts.limit : 20

  // A caller-supplied projectRoot must be an absolute, existing directory -- otherwise searchSemantic silently finds nothing under the bogus root and this function falls back to the (now project-scoped) FTS search using that same bogus root, which also finds nothing, and the caller gets a plain "no matches" instead of a clear signal that the scope they asked for doesn't exist. Fail loudly instead of silently widening/losing scope.
  if (opts.projectRoot !== undefined) {
    if (!path.isAbsolute(opts.projectRoot) || !fs.existsSync(opts.projectRoot) || !fs.statSync(opts.projectRoot).isDirectory()) {
      const message = (shown: string): string => `projectRoot must be an absolute, existing directory, got ${shown}`
      if (opts.json === true) {
        return { text: displaySafeJson({ error: message(opts.projectRoot) }), code: 1 }
      }
      return { text: message(echoedValue(opts.projectRoot)), code: 1 }
    }
  }
  // Both halves of the search read the machine-wide index, so a caller-named root outside what indexing.cross_project_symbols = false admits is refused the way `symbol` refuses it, rather than searched.
  const projectDenial = resolveProjectConfinement(opts.projectRoot).denial
  if (projectDenial !== null) {
    return { text: opts.json === true ? displaySafeJson({ error: projectDenial }) : projectDenial, code: 1 }
  }
  const rootDir = opts.projectRoot ?? resolveProjectRoot({ project: process.cwd() })
  let projectCoverage: { indexedFiles: number; embeddedFiles: number } | undefined
  let vectorsLoaded: boolean | undefined
  try {
    projectCoverage = getEmbeddingCoverage(globalDbPath(), rootDir)
    // No index file yet means no table to judge: getReadDb answers a missing file with an empty in-memory index that never has one, which would read as an extension that failed to load.
    vectorsLoaded = fs.existsSync(globalDbPath()) ? chunkVectorsTableExists(getReadDb(globalDbPath())) : undefined
  } catch {
    // DB or project root not yet initialized
  }

  // `--warm` is the user asking for the model now, so it downloads through a hold a failed background try left behind (model_download_gate.ts).
  const readiness = (): Promise<EmbeddingPreflightResult> => {
    const check = (): Promise<EmbeddingPreflightResult> =>
      checkSemanticReadiness({
        ...(opts.warm !== undefined ? { warm: opts.warm } : {}),
        projectRoot: rootDir,
        ...(projectCoverage !== undefined ? { coverage: projectCoverage } : {}),
        ...(vectorsLoaded !== undefined ? { vectorsLoaded } : {}),
      })
    return opts.warm === true ? withExplicitDownload(check) : check()
  }

  // `--warm` with no query is the foreground warm-up command: it loads the model and reports readiness the way `--preflight` does, rather than searching for ''.
  if (opts.preflight === true || (opts.warm === true && query === '')) {
    const preflight = await readiness()
    if (opts.json === true) {
      return { text: displaySafeJson(preflight), code: preflight.status === 'ready' ? 0 : 1 }
    }
    const lines = [
      `Semantic embedding status: ${preflight.status.toUpperCase()}`,
      `  Summary: ${preflight.summary}`,
      `  Config (indexing.embeddings_enabled): ${preflight.configEnabled ? 'enabled' : 'disabled'}`,
      `  ONNX runtime (${preflight.runtime}): ${preflight.runtimeAvailable ? `available (${preflight.runtimeVersion})` : 'unavailable'}`,
      ...(preflight.runtimeBinaryPresent === null
        ? []
        : [`  Runtime binary (${ORT_WEB_WASM.name}, ~14 MB): ${preflight.runtimeBinaryPresent ? 'downloaded' : 'not downloaded yet, fetched once on first use'}`]),
      `  Model files (~35 MB): ${preflight.modelFilesPresent ? 'present' : 'missing'}`,
      `  In-memory session: ${preflight.modelWarmed ? 'ready / warmed' : 'not loaded'}`,
      `  Project coverage: ${preflight.embeddedFiles}/${countNoun(preflight.indexedFiles, 'file')} (${preflight.coveragePercent}%)`,
    ]
    if (preflight.actionRequired) {
      lines.push(`  Action: ${preflight.actionRequired}`)
    }
    return { text: lines.join('\n'), code: preflight.status === 'ready' ? 0 : 1 }
  }

  // Preflight check surfaces broken or degraded embeddings before a query is attempted.
  const preflight = await readiness()

  // Same flag that gates embedding at index time (parser.ts, worker.ts) must also gate it here at query time, or TOKEN_GOAT_EMBEDDINGS_ENABLED=0 -- read by every other embedding-adjacent path in this codebase, including memory_prune.ts's tryEmbeddingClusters -- does nothing for `semantic`: embeddingModelAvailable() below only checks whether the optional onnxruntime-node runtime is installed, not whether the user opted out, so a disabled-but-installed runtime would still call searchSemantic, which calls embedTexts, which downloads the ~34 MB model on a cold cache regardless of this setting. Checked once here so both the availability warning below and the searchSemantic call are skipped together.
  const embeddingsEnabled = loadConfig().indexing?.embeddings_enabled ?? true

  if (embeddingsEnabled && !embeddingModelAvailable()) {
    warn(
      `Matching on meaning is off (${embeddingBackendLoadError()?.message ?? 'the inference runtime could not start'}); these results come from keyword search alone. ${RUNTIME_UNAVAILABLE_ADVICE}`,
    )
  } else if (!embeddingsEnabled) {
    warn(
      'Matching on meaning is off (indexing.embeddings_enabled / TOKEN_GOAT_EMBEDDINGS_ENABLED is disabled); these results come from keyword search alone.',
    )
  } else if (preflight.status !== 'ready') {
    warn(
      `Matching on meaning is degraded (${preflight.summary}); these results come from keyword search alone.${preflight.actionRequired ? ` Action: ${preflight.actionRequired}` : ''}`,
    )
  }
  // --grep and --exclude-tests drop hits after the fetch, so such a run fetches the full bound rather than n times the factor.
  const filtersAfterFetch = opts.grep !== undefined || opts.excludeTests === true
  const overFetchForMerge = filtersAfterFetch ? MAX_OVER_FETCH : Math.min(MAX_OVER_FETCH, n * OVER_FETCH_FACTOR)
  // The dense half is best-effort, and this catch is the whole of what makes that true. The package being absent is handled inside searchSemantic (it returns no hits), but the model files are a separate thing that can be missing on their own: the runtime installs fine and then the weights cannot be fetched -- offline mode, no cache yet, a network failure, a digest that does not match. That throws out of embedTexts, and before this catch it escaped runSemantic entirely, so `semantic` exited non-zero with nothing on stdout at the exact moment it was supposed to degrade to keyword search. Same treatment as the absent package: say what is missing, then carry on with the BM25 pass below, which is the half that still works.
  let rawHits: SearchHit[] = []
  let searchSemanticError: string | null = null
  // A held download (see modelDownloadHeld) would only fail again, and the warning above already says why and how to fix it. A download this process would make around the machine's proxy is left to the worker (see foregroundDownloadDeferred), which is started if it is not running, since that is where the download now happens.
  const deferred = embeddingsEnabled && foregroundDownloadDeferred()
  if (deferred && !modelDownloadHeld()) {
    ensureWorkerAlive()
    warn(`The embedding model is not downloaded yet. This process would go around the proxy in HTTPS_PROXY to fetch it, so the background worker downloads it through the proxy instead; these results come from keyword search alone until then. To download it now, run \`${WARM_COMMAND}\`.`)
  }
  if (embeddingsEnabled && !deferred) {
    try {
      rawHits = await searchSemantic(
        getReadDb(globalDbPath()),
        query,
        overFetchForMerge,
        undefined,
        undefined,
        rootDir,
      )
    } catch (e) {
      searchSemanticError = explainMissingOwnChunk(e)
      if (preflight.status === 'ready') {
        warn(
          `Matching on meaning is off (${searchSemanticError}); these results come from keyword search alone.`,
        )
      }
    }
  }

  // A hit in a file the host denies leaves silently before any distance, floor or weak-match diagnostic is measured.
  const isAllowed = deniedFileFilter()
  rawHits = rawHits.filter((h) => isAllowed(h.filePath))
  // Relevance floor, applied here rather than inside the scan -- see the max_distance comment on SemanticConfig for why the scan's own bound is the wrong place for it. Reading the nearest rejected distance before filtering is the whole point of the diagnostic below: without it, a floor set too tight for a given corpus removes real answers and says nothing, which is the silent-recall-loss shape this command already had one instance of (an empty dense half only warns when the project is partly unembedded, so on a fully embedded project it warned about nothing at all).
  const relevance = assessDenseRelevance(rawHits)
  const floorNearestRejected = relevance.nearestRejected
  const floorEmptied = floorEmptiedPhrase(relevance)
  if (floorEmptied !== null) {
    warn(
      `Matching on meaning found ${floorEmptied}; ` +
        `these results come from keyword search alone. Raise semantic.max_distance to see weaker matches.`,
    )
  }
  rawHits = relevance.kept
  // Nearest-neighbour search always returns something, so a page of noise prints exactly like a page of answers; the floor above is left loose on purpose and cannot say so. Measured on the floor's survivors, and only when there are any: an empty dense half already has its own warning.
  const closestDense = relevance.closestDistance
  const { weakDistance, weakClosestDistance } = relevance
  const weakPhrase = weakMatchPhrase(relevance)
  // A query with no dense answer because the model was not ready says nothing about distances, so only a returned hit or a ready, error-free pass is recorded.
  if (closestDense !== null || (preflight.status === 'ready' && !searchSemanticError)) {
    recordSemanticQuery({ projectRoot: rootDir, closestDistance: closestDense, floorRejectedMin: floorNearestRejected, weak: weakClosestDistance !== null })
  }

  // The dense half contributing nothing is the moment this search is most misleading, because the BM25 pass below still answers and the output looks like a complete result. It is also the only moment worth paying for the coverage query, so it is gated here rather than run every call: with hits, the reader has evidence embeddings are working; with none, they have no way to tell "nothing in your code is similar" from "almost none of your code was ever embedded". Warn only when the model itself is available and didn't fail with an error, since those branches already explain that case. floorNearestRejected guards this: when the floor is what emptied the half, it has already said so with the concrete distance, and following that with a coverage hypothesis would offer a second explanation for something already explained.
  if (
    rawHits.length === 0 &&
    floorNearestRejected === null &&
    embeddingModelAvailable() &&
    preflight.status === 'ready' &&
    !searchSemanticError
  ) {
    try {
      // Config read and coverage query both inside the try: this whole block is a diagnostic aid, and a diagnostic that can throw is worse than no diagnostic -- it would turn a search that otherwise answered into a crash.
      const enabled = loadConfig().indexing.embeddings_enabled
      const { indexedFiles, embeddedFiles } = enabled
        ? getEmbeddingCoverage(globalDbPath(), rootDir)
        : { indexedFiles: 0, embeddedFiles: 0 }
      if (indexedFiles > 0 && embeddedFiles < indexedFiles) {
        warn(
          `Matching on meaning found nothing, and only ${embeddedFiles} of ${countNoun(indexedFiles, 'indexed file')} in this ` +
            `project have embeddings — these results come from keyword search alone. Run \`token-goat doctor\` for why.`,
        )
      }
    } catch {
      // Coverage is a diagnostic aid, never a reason to fail a search that otherwise works.
    }
  }
  // One read per hit file: several chunks of the same file each check their trailing lines against it.
  const fileLines = new Map<string, readonly string[] | null>()
  const linesOf = (p: string): readonly string[] | null => {
    if (!fileLines.has(p)) {
      // A file the host denies has no snippet lines: the hit keeps its chunk range.
      const text = ((): string | null => {
        try {
          return readFileText(p)
        } catch (err) {
          if (err instanceof ReadDeniedError) return null
          throw err
        }
      })()
      // A notebook's chunks are cut from the flattened cell source, so compare with that and not the JSON on disk.
      fileLines.set(p, text === null ? null : sourceLines(indexedSourceText(p, text)))
    }
    return fileLines.get(p) ?? null
  }
  // A chunk is stored with the file's sha, so a file edited after it was cut can still match its sha while the chunk text sits at old line numbers; compare each chunk with the disk and move or drop it.
  let outdatedChunks = 0
  const currentHits = rawHits.flatMap((h) => {
    const current = currentChunkRange(h, linesOf(h.filePath))
    if (current === null) {
      outdatedChunks++
      return []
    }
    return [current === h ? h : { ...h, startLine: current.startLine, endLine: current.endLine }]
  })
  if (outdatedChunks > 0) {
    warn(`Left out ${countNoun(outdatedChunks, 'match', 'matches')} whose indexed text no longer matches the file on disk (outdated until the worker reindexes it).`)
  }
  // The silent filter above already removed every denied hit; this is the checked backstop before a stored chunk can become a preview.
  const mergedHits = keepAllowedRows(mergeNearbyHits(currentHits), (h) => h.filePath)
  // BM25 full-text search over symbol names/bodies/docstrings, over-fetched for the same reason as the dense side above: searchSymbolsFts caps at the DB level via its own SQL LIMIT, so a post-hoc filter (--grep/--exclude-tests) or a post-hoc fusion rank on an already-`n`-capped result would silently under-represent this list relative to the dense one -- always called now (previously gated behind the dense branch returning zero hits), reusing the same OVER_FETCH_FACTOR/MAX_OVER_FETCH ratio the dense branch already uses.
  const overFetchFts = filtersAfterFetch ? MAX_OVER_FETCH : Math.min(MAX_OVER_FETCH, n * OVER_FETCH_FACTOR)
  let ftsFound: ReturnType<typeof searchSymbolsFts>
  try {
    ftsFound = searchSymbolsFts(query, overFetchFts, undefined, rootDir)
  } catch (err) {
    return { text: formatIndexSearchFailure(err), code: 1 }
  }
  const ftsRows = keepAllowedRows(ftsFound, (s) => s.filePath)

  // Fuse both candidate lists with Reciprocal Rank Fusion -- a row is keyed by its enclosing symbol (filePath + name + the symbol's own lineStart) when one is known, since that is the only identity both a dense chunk and a BM25 symbol row can genuinely share; the lineStart component matters because name alone is not unique within a file (e.g. a same-named method on two different classes), and dropping it would silently collapse two distinct symbols into one fused row. A dense hit with no resolvable enclosing symbol falls back to filePath + start line, which an FTS row (always symbol-backed) can never collide with, so it simply stays its own row.
  const fused = new Map<string, FusedSemanticHit>()
  mergedHits.forEach((h, denseRank) => {
    const enclosing = resolveEnclosingSymbol(h.filePath, h.startLine, h.endLine, linesOf)
    const key = enclosing !== null ? `${h.filePath}::${enclosing.name}@${enclosing.lineStart}` : `${h.filePath}::L${h.startLine}`
    // A long symbol is several chunks, and the list is best-first, so the first chunk to claim a symbol is its best: a later one taking the row would report a worse range at a worse rank.
    if (fused.has(key)) return
    fused.set(key, {
      filePath: h.filePath,
      startLine: h.startLine,
      endLine: h.endLine,
      name: enclosing?.name ?? null,
      kind: enclosing?.kind ?? null,
      distance: h.distance,
      ...semanticHitWindowFields(h.bestChunk?.text ?? h.text, h.bestChunk?.startLine ?? h.startLine, query, enclosing?.name ?? null, 1 / (RRF_K + denseRank), 'dense'),
      inDense: true,
      inLexical: false,
    })
  })
  ftsRows.forEach((s, ftsRank) => {
    const key = `${s.filePath}::${s.name}@${s.lineStart}`
    const existing = fused.get(key)
    if (existing !== undefined) {
      // Already present from the dense pass -- keep its dense-sourced fields (distance, containment-derived name/kind) and just add this list's rank contribution to the score.
      existing.rrf += 1 / (RRF_K + ftsRank)
      existing.inLexical = true
    } else {
      fused.set(key, {
        filePath: s.filePath,
        startLine: s.lineStart,
        endLine: s.lineEnd,
        name: s.name,
        kind: s.kind,
        distance: null,
        ...semanticHitWindowFields(s.body, s.lineStart, query, s.name, 1 / (RRF_K + ftsRank), 'fts'),
        inDense: false,
        inLexical: true,
      })
    }
  })
  // Map insertion order (JS Map iterates in insertion order) puts every dense-pass row ahead of any FTS-only row it didn't merge with, so a stable sort's tie-break (identical RRF score, e.g. both lists' rank-0) prefers the dense-backed row -- deliberate, since a dense hit is a direct answer to the query's semantics while a tied BM25-only row only matched a shared term.
  const fusedHits = Array.from(fused.values()).sort((a, b) => b.rrf - a.rrf)

  // --grep narrows on the FILE PATH AS RENDERED (toDisplayPath), matching `refs --grep`'s convention -- an anchored `^src/` must match what the human/JSON output actually shows, not the stored absolute path; applied here, between fusion and slice, so `--limit 20 --grep '^src/'` returns 20 src/ hits rather than however many of the top-20 *unfiltered* hits happen to live under src/ -- the "filter must precede slice" trap this repo has hit before. --exclude-tests rides the same seam for the same reason: filtering after the slice would return however many of the top-`n` hits happen not to be tests, rather than `n` non-test hits -- it is checked against the RENDERED path too, the same string --grep matches, so both filters judge one path.
  const matchesGrep = opts.grep !== undefined ? compileGrepMatcher(opts.grep) : undefined
  const preFilterCount = fusedHits.length
  const keepHit = (h: { filePath: string }): boolean => {
    if (opts.excludeTests === true && isTestFile(toDisplayPath(rootDir, h.filePath))) return false
    return matchesGrep === undefined || matchesGrep(toDisplayPath(rootDir, h.filePath))
  }
  const anyFilter = matchesGrep !== undefined || opts.excludeTests === true
  const filteredHits = anyFilter ? fusedHits.filter(keepHit) : fusedHits
  // Counted on the grep-surviving set, so the number reported by the --exclude-tests notice is "tests hidden among the hits you actually asked for", not tests hidden repo-wide.
  const suppressedTotal = opts.excludeTests === true
    ? fusedHits.filter((h) => (matchesGrep === undefined || matchesGrep(toDisplayPath(rootDir, h.filePath))) && isTestFile(toDisplayPath(rootDir, h.filePath))).length
    : 0
  // Measured before the slice. `guardJsonRows` below counts whatever array it is handed, so running it on the already-sliced list made `totalCount` report the number of survivors and `truncated` describe only the overflow guard: `--limit 2` on a 6-match query answered `totalCount: 2, truncated: false`, which is a wrong number rather than a missing one.
  const eligibleCount = filteredHits.length
  const hits = filteredHits.slice(0, n)
  // Both candidate lists are over-fetched to a bound (OVER_FETCH_FACTOR/MAX_OVER_FETCH). When a list came back AT its bound the fused set may itself be clipped, so `eligibleCount` is a floor rather than a total, and the wording below has to say so rather than name a number it cannot stand behind.
  const candidatesClipped = rawHits.length >= overFetchForMerge || ftsFound.length >= overFetchFts

  // Which list(s) actually contributed a candidate decides the reported `source` -- 'hybrid' only when both lists had at least one raw hit (even if they didn't fuse into the same row), never 'embeddings' silently standing in for a result that is partly BM25.
  const hadDense = mergedHits.length > 0
  const hadFts = ftsRows.length > 0
  const source = hadDense && hadFts ? 'hybrid' : hadDense ? 'embeddings' : 'fts'

  // Same multi-file self-heal-and-warn as runAsk/refs above -- `semantic` fuses hits across however many distinct files matched, none of which the caller named as a single spec.
  warnIfFilesStale(hits.map((h) => h.filePath), 'semantic')

  if (hits.length > 0) {
    if (opts.json === true) {
      // `filePath` rewritten to the same root-relative spelling the human blocks below render (toDisplayPath(rootDir, ...)) -- root-relative is reproducible while absolute is specific to one machine and one drive-letter casing, matching outline/skeleton/refs --json. `rank`, `rrf` and `retrieval` are what make the ordering reproducible: `distance` is the dense leg's own score and does not explain the order, since the list is sorted by the fused rrf total and an FTS-only row has no distance at all. A consumer given distance alone can only conclude the results are mis-sorted.
      const items = hits.map((h, i) => ({
        filePath: toDisplayPath(rootDir, h.filePath),
        name: h.name,
        kind: h.kind,
        startLine: h.startLine,
        endLine: h.endLine,
        windowStartLine: h.windowStartLine,
        windowEndLine: h.windowEndLine,
        rank: i + 1,
        rrf: h.rrf,
        retrieval: h.inDense && h.inLexical ? 'both' : h.inDense ? 'dense' : 'lexical',
        distance: h.distance,
        preview: previewLines(h.previewText, 3),
      }))
      // Same {items, truncated, totalCount} envelope guardJsonRows returns for symbol/refs/skeleton/outline's --json mode (see the comment at the grep --json call site) -- a bare {source, items} payload would silently hand a JSON consumer fewer hits than actually matched with no way to tell "capped by the overflow guard" apart from "there just weren't more", and would let `--limit 500 --json` emit an unbounded payload.
      const capped = guardJsonRows(items)
      // Two independent losses -- the --limit slice above and the overflow guard inside guardJsonRows -- so `truncated` is the OR of both, and `totalCount` is the count before either ran. `totalCountIsFloor` is set only when the candidate over-fetch was itself at its bound, so a consumer can tell an exact total from a lower bound instead of being handed a number that quietly means different things on different runs.
      const limitTruncated = hits.length < eligibleCount
      const text = redactReadJson({
        source,
        ...capped,
        truncated: capped.truncated || limitTruncated,
        totalCount: eligibleCount,
        ...(candidatesClipped ? { totalCountIsFloor: true } : {}),
        ...(weakClosestDistance !== null ? { lowConfidence: { closestDistance: weakClosestDistance, threshold: weakDistance } } : {}),
        ...semanticDegradedFields(preflight, searchSemanticError),
      })
      recordReadStat('semantic_search', largestFileSize(hits.map((h) => h.filePath)), text, query)
      return { text, code: 0 }
    }
    // A dense-sourced row (distance !== null) renders the distance-annotated block the embeddings branch always used, including the "— inside NAME (KIND)" containment suffix when resolved; an FTS-only row (distance === null, always symbol-backed) renders the plain "name (kind) — path" header the FTS fallback always used, with no "distance" or "inside" wording, since it IS the symbol, not a chunk found to be inside one.
    const blocks = hits.map((h, i) => {
      // The rank prefix is the fix for a list whose printed numbers do not explain its order: rows are sorted by the fused rrf total, so a dense row at distance 0.850 legitimately outranks one at 0.776 when the keyword pass voted for the first as well, and without the position that reads as a sorting bug. `+keyword` marks exactly those rows, and `keyword` marks a row the dense pass never returned -- which is why it carries no distance to print. A dense-only row stays byte-identical to what it always rendered, so the common case costs nothing extra.
      const mark = h.inDense && h.inLexical ? ', +keyword' : ''
      if (h.distance !== null) {
        const suffix = h.name !== null ? ` — inside ${h.name} (${h.kind})` : ''
        return `# ${i + 1}. ${toDisplayPath(rootDir, h.filePath)}:${h.startLine}-${h.endLine} (distance ${h.distance.toFixed(3)}${mark})${suffix}\n${previewLines(h.previewText, 3)}`
      }
      return `# ${i + 1}. ${h.name} (${h.kind}) — ${toDisplayPath(rootDir, h.filePath)}:${h.startLine}-${h.endLine} (keyword)\n${previewLines(h.previewText, 3)}`
    })
    const text = guardText(blocks.join('\n\n'), 'semantic', undefined, hits.map((h) => toDisplayPath(rootDir, h.filePath)))
    // stderr rather than appended to `text`: this function returns its text to callers that route it to stdout (and to the MCP server in-process), so a notice folded into the payload would become part of the search result itself.
    if (hits.length < eligibleCount) {
      warnLine(`Showing ${hits.length} of ${candidatesClipped ? 'at least ' : ''}${countNoun(eligibleCount, 'match', 'matches')} (raise --limit to see the rest).`)
    }
    // Names the query because a multi-query call prints every block's stderr ahead of the blocks themselves.
    if (weakPhrase !== null) {
      warn(
        `Matching on meaning found nothing close for ${echoedValue(query)} (${weakPhrase}); these results may be unrelated. ` +
          `For a known name try token-goat symbol --grep <pattern> or rg, or rephrase the query.`,
      )
    }
    recordReadStat('semantic_search', largestFileSize(hits.map((h) => h.filePath)), text, query)
    return { text, code: 0 }
  }

  // Total number of fused hits that existed BEFORE --grep was applied -- used to distinguish "--grep matched none of the N hits that do exist" (this is a real store that a filter emptied out) from a genuinely empty index/search, per this repo's filtered-store convention (dead/refs/exports/imports all draw this same distinction).
  if (matchesGrep !== undefined && preFilterCount > 0) {
    const notice = grepFilteredToEmptyNotice(preFilterCount, opts.grep ?? '', 'match', 'matches')
    if (opts.json === true) {
      const payload = { source: 'fts', items: [], truncated: false, totalCount: 0, grepFilteredToEmpty: true, hint: notice.trim() }
      return { text: displaySafeJson(payload), code: 0 }
    }
    return { text: `token-goat: ${notice.trim()}`, code: 0 }
  }
  // Same distinction one flag over: "--exclude-tests hid every hit there was" is a filtered store, not an empty one, so it exits 0 with a notice naming the count instead of the exit-1 "no matches" below -- checked after --grep so a run with both flags reports the narrower grep story first, matching runRefs's ordering.
  if (opts.excludeTests === true && suppressedTotal > 0) {
    const hidden = excludeTestsHiddenNote(suppressedTotal)
    if (opts.json === true) {
      // displaySafeJson escapes the hint as a leaf string, so the query goes in as typed rather than escaped twice.
      const payload = { source: 'fts', items: [], truncated: false, totalCount: 0, excludeTestsFilteredToEmpty: true, hint: `no non-test matches for "${query}" (${hidden})` }
      return { text: displaySafeJson(payload), code: 0 }
    }
    return { text: `token-goat: no non-test matches for ${echoedValue(query)} (${hidden})`, code: 0 }
  }
  // Evidence is a project-scoped fallback, not a replacement for source-index matches: its entries are redacted historical observations and carry no source line contract. Only consult it after both source retrieval paths miss and when no source-specific filter was requested. It matches by meaning, so it keeps to what the dense half keeps to: not with matching on meaning switched off or the model download left to the worker, which would load the model the notices above said this call leaves alone; not for an entry whose source the Read rules deny or cannot be judged; and not beyond the relevance floor.
  if (!anyFilter && embeddingsEnabled && !deferred) {
    const found = await searchEvidenceSemantically(rootDir, query, n, {
      keepAllowed: (entries) => keepAllowedRows(entries.filter((entry) => path.isAbsolute(entry.source) && !entry.source.includes('\0')), (entry) => entry.source),
      onLeftOut: (count) => warn(`Left out of the cached-entry search to bound its cost: ${countNoun(count, 'entry', 'entries')} without a stored vector. Searching again embeds the next ones.`),
    })
    const evidenceRelevance = assessDenseRelevance(found)
    const evidenceHits = evidenceRelevance.kept
    const evidenceWeakPhrase = weakMatchPhrase(evidenceRelevance)
    if (evidenceHits.length > 0) {
      if (evidenceWeakPhrase !== null) {
        warn(`Matching on meaning found nothing close for ${echoedValue(query)} (${evidenceWeakPhrase}); these cached entries may be unrelated.`)
      }
      // What this hit avoids is re-reading the cached entries in full, so the saving is measured against their whole text: the preview below is what gets emitted, and recordReadStat subtracts it. Each entry is recalled by its own shell command, so each is priced at what the harness would have delivered of it.
      const evidenceFullBytes = evidenceHits.reduce((sum, entry) => sum + deliveredOutputBytes(Buffer.byteLength(entry.text, 'utf8')), 0)
      if (opts.json === true) {
        const items = evidenceHits.map((entry) => ({
          source: toDisplayPath(rootDir, entry.source),
          representation: entry.representation,
          preview: previewLines(redactReadText(entry.text), 3),
          cachedAt: entry.createdAt,
        }))
        const capped = guardJsonRows(items)
        const weak = evidenceRelevance.weakClosestDistance
        const text = redactReadJson({
          source: 'workspace-evidence',
          ...capped,
          ...(weak !== null ? { lowConfidence: { closestDistance: weak, threshold: evidenceRelevance.weakDistance } } : {}),
        })
        recordReadStat('semantic_search', evidenceFullBytes, text, query)
        return { text, code: 0 }
      }
      const text = guardText(
        evidenceHits
          .map((entry) => {
            const head = `# cached ${entry.representation} evidence — ${toDisplayPath(rootDir, entry.source)}`
            return `${head}\n${previewLines(redactReadText(entry.text), 3)}`
          })
          .join('\n\n'),
        'semantic',
        undefined,
        evidenceHits.map((entry) => toDisplayPath(rootDir, entry.source)),
      )
      recordReadStat('semantic_search', evidenceFullBytes, text, query)
      return { text, code: 0 }
    }
  }
  // Only paid after both the dense search and the BM25 search already came back empty.
  const indexEmpty = isIndexEmptyForProject(globalDbPath(), rootDir)
  if (opts.json === true) {
    // A dedicated field, never prose folded into an existing string field -- same "add a field, don't rewrite an existing one" convention doctor's own {status, message} shape follows, and consistent with this payload's own {source, items, truncated, totalCount} envelope.
    let symFound = false
    let symbolLookupError: string | undefined
    const trimmedQuery = query.trim()
    const isIdentifier = /^[A-Za-z0-9_.:-]+$/.test(trimmedQuery)
    if (!indexEmpty && isIdentifier) {
      try {
        const symMatches = querySymbols({ name: trimmedQuery, rootDir, limit: 1 })
        if (symMatches.length > 0) {
          symFound = true
        }
      } catch (err) {
        symbolLookupError = oneLineError(err)
      }
    }
    const payload = indexEmpty
      ? {
          source: 'fts',
          items: [],
          truncated: false,
          totalCount: 0,
          indexEmpty: true,
          hint: emptyIndexMessage(rootDir),
          ...semanticDegradedFields(preflight, searchSemanticError),
        }
      : {
          source: 'fts',
          items: [],
          truncated: false,
          totalCount: 0,
          ...semanticDegradedFields(preflight, searchSemanticError),
          ...(!indexEmpty && isIdentifier
            ? {
                symbolSuggestion: `token-goat symbol ${quotedArg(trimmedQuery)}`,
                ...(symFound ? { indexedSymbolFound: true } : {}),
                ...(symbolLookupError !== undefined ? { symbolLookupError } : {}),
              }
            : {}),
        }
    const text = redactReadJson(payload)
    return { text, code: 1 }
  }
  let text = indexEmpty
    ? `no matches for ${echoedValue(query)}\n${emptyIndexMessage(rootDir)}`
    : `no matches for ${echoedValue(query)}`
  const trimmedQuery = query.trim()
  const isIdentifier = /^[A-Za-z0-9_.:-]+$/.test(trimmedQuery)
  if (!indexEmpty && isIdentifier) {
    let symFound = false
    let textLookupError: string | undefined
    try {
      const symMatches = querySymbols({ name: trimmedQuery, rootDir, limit: 1 })
      if (symMatches.length > 0) {
        symFound = true
      }
    } catch (err) {
      textLookupError = oneLineError(err)
    }
    if (textLookupError !== undefined) {
      text += forClient(`\n(note: the symbol lookup for ${echoedValue(trimmedQuery)} failed: ${textLookupError}; this is not a finding that the symbol is absent)`)
    } else if (symFound) {
      text += forClient(`\n(note: ${echoedValue(trimmedQuery)} is an indexed symbol name; use: ${fencedCommand('token-goat symbol ' + quotedArg(trimmedQuery))})`)
    } else {
      text += forClient(`\nTry: token-goat symbol ${quotedArg(trimmedQuery)}`)
    }
  }
  // The empty-index case above already says no file is indexed; every other empty result gets how much of the project the empty answer covers.
  const coverageLine = indexEmpty ? undefined : indexCoverageLine(globalDbPath(), rootDir)
  if (coverageLine !== undefined) text += forClient(`\n${coverageLine}`)
  if (preflight.status !== 'ready') {
    text += `\n(note: semantic indexing is degraded [${preflight.status}]: ${preflight.summary}${preflight.actionRequired ? ` — ${preflight.actionRequired}` : ''})`
  } else if (searchSemanticError !== null) {
    text += `\n(note: semantic matching degraded: ${searchSemanticError}; results come from keyword search alone)`
  }
  return { text, code: 1 }
}

/** `semantic "a" "b" ...`: one runSemantic call per query in argument order, each block headed by its query, or in JSON an array of `{ query, ...what a single-query call returns }`. Sequential in one process, so the embedding extractor and config the first query loads serve the rest; `warm` goes to the first call only, since each warm loads the model afresh. Exits 0 when any query answered, as runReadMulti does. */
export async function runSemanticMulti(queries: readonly string[], opts: SemanticOptions): Promise<{ text: string; code: number }> {
  const laterOpts: SemanticOptions = { ...opts }
  delete laterOpts.warm
  const blocks: string[] = []
  const entries: unknown[] = []
  let anyOk = false
  for (const [i, query] of queries.entries()) {
    const sub = await runSemantic(query, i === 0 ? opts : laterOpts)
    if (sub.code === 0) anyOk = true
    if (opts.json === true) {
      // A JSON return from runSemantic is a displaySafeJson object and nests as real JSON; a failed index search answers in plain text, which is kept as that query's error.
      let parsed: Record<string, unknown> | undefined
      try {
        const value: unknown = JSON.parse(sub.text)
        if (typeof value === 'object' && value !== null && !Array.isArray(value)) parsed = value as Record<string, unknown>
      } catch {
        parsed = undefined
      }
      entries.push({ query, ...(parsed ?? { error: sub.text }) })
      continue
    }
    blocks.push(`${echoedValue(query)}:\n${sub.text}`)
  }
  return { text: opts.json === true ? displaySafeJson(entries) : blocks.join('\n\n'), code: anyOk ? 0 : 1 }
}

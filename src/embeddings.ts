/** Semantic search: chunking, embedding, storage and the search itself. The embedding backend lives in embed_model.ts (the model, verified and run), embed_runtime.ts (the ONNX Runtime build that runs it) and embed_tokenizer.ts (the text, cut into the pieces it was trained on). It can be unavailable: with no inference runtime that will start, everything here degrades to empty results rather than throwing, and `semantic` answers on its keyword half alone. */

import type { SqliteDatabase, SqliteStatement } from './sqlite_driver.js'

import {
  DEFAULT_DIM,
  DEFAULT_MODEL,
  EmbeddingModel,
  PINNED_MODEL_REVISION,
  checkEmbeddingPreflight,
  type EmbeddingPreflightResult,
  type EmbeddingPreflightStatus,
} from './embed_model.js'
import { activeRuntime, isRuntimeAvailable, runtimeLoadError, runtimeVersion } from './embed_runtime.js'
import { pathEqClause } from './sql_path.js'
import { chunkVectorsTableExists, deleteFileEmbeddings, vectorOriginTableExists } from './chunk_vectors.js'
import { foldPath, pushAll } from './util.js'
import { normalizeSourceText } from './source_text.js'
import { registerReset } from './reset.js'
import { holdsStampAuthority } from './stamp_authority.js'
import { EMBED_FINGERPRINT, EMBED_KIND_FINGERPRINTS, PRE_KIND_EMBED_FINGERPRINT, SPLIT_EMBED_FINGERPRINT } from './embed_fingerprint.js'
import { embedKindForPath } from './embed_stamp.js'
import { MAX_SEQUENCE_TOKENS } from './embed_tokenizer.js'

// Re-exported because the model's identity belongs to the module that fetches and verifies it, and because every existing caller and test reads these three from here.
export {
  DEFAULT_DIM,
  DEFAULT_MODEL,
  PINNED_MODEL_REVISION,
  checkEmbeddingPreflight,
  chunkVectorsTableExists,
  deleteFileEmbeddings,
  type EmbeddingPreflightResult,
  type EmbeddingPreflightStatus,
}

// BGE's retrieval-tuned checkpoints (bge-small/base/large-en) expect an asymmetric instruction prefix on the QUERY side only -- passages/documents are embedded plain. See https://huggingface.co/BAAI/bge-small-en-v1.5#model-list. Apply this to query text only (never to chunk/document text, which would just add noise) to improve retrieval quality for this model family.
export const QUERY_INSTRUCTION_PREFIX = 'Represent this sentence for searching relevant passages: '

// Building an extractor loads the ONNX graph and the 30k-entry vocabulary, so it is memoized per model name and cached as a Promise (not the resolved extractor) so concurrent embedTexts calls racing on a cold cache share the same in-flight construction instead of each kicking off a redundant load. Cleared via registerReset so tests that mock the pipeline factory start from a clean slate.
type FeatureExtractor = ((text: string, options: Record<string, unknown>) => Promise<unknown>) & { countTokens?: (text: string) => number }
type PipelineFn = (
  task: string,
  model: string,
  options?: Record<string, unknown>,
) => Promise<FeatureExtractor>
const _extractorCache = new Map<string, Promise<FeatureExtractor>>()

/** The real backend, in the shape the cache and the retry loop already expect. The `task` argument is ignored: there is exactly one thing this builds. It kept its name and signature through the move off @xenova/transformers so the override below, and every test using it, still fit. (That name survives in this file's comments only where it is describing history.) */
const inHousePipelineFn: PipelineFn = async (_task, modelName) => {
  const model = await EmbeddingModel.load(modelName)
  return Object.assign(async (text: string) => ({ data: await model.embed(text) }), { countTokens: (text: string) => model.countTokens(text) })
}

// The backend is loaded through Node's real CJS loader rather than vitest's mockable module graph, so vi.mock can't intercept it. This override lets tests substitute a cheap fake factory (mirrors the setXForTesting pattern already used in skill_cache.ts) instead of loading a real model.
let _pipelineFnOverride: PipelineFn | null = null

export function setPipelineFnForTesting(fn: PipelineFn | null): void {
  _pipelineFnOverride = fn
}

registerReset(() => {
  _extractorCache.clear()
  _pipelineFnOverride = null
})

// Building an extractor downloads the model on a cold cache, so a single transient CDN blip fails it outright. Retrying with backoff absorbs that; PIPELINE_RETRY_DELAY_MS is overridable so tests exercising the retry/failure path don't pay real wall-clock delay.
const PIPELINE_RETRY_ATTEMPTS = 3
let PIPELINE_RETRY_DELAY_MS = 250

const DEFAULT_PIPELINE_RETRY_DELAY_MS = PIPELINE_RETRY_DELAY_MS

export function setPipelineRetryDelayForTesting(ms: number): void {
  PIPELINE_RETRY_DELAY_MS = ms
}

registerReset(() => {
  PIPELINE_RETRY_DELAY_MS = DEFAULT_PIPELINE_RETRY_DELAY_MS
})

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function buildExtractorWithRetry(
  pipelineFn: PipelineFn,
  modelName: string,
): Promise<FeatureExtractor> {
  let lastError: unknown
  for (let attempt = 1; attempt <= PIPELINE_RETRY_ATTEMPTS; attempt++) {
    try {
      // The revision is pinned inside embed_model.ts, which is the only thing that can act on it: it is what the digests belong to. Passing it here as well would be a second copy of the same fact, and the one a reader would trust is not necessarily the one that is used.
      return await pipelineFn('feature-extraction', modelName)
    } catch (e) {
      // A download that already failed was retried by pinned_fetch.ts and recorded against its host, and the record holds every later try, so going round again only prints "Downloading..." twice more and turns the real reason into "Not downloading yet". Imported here rather than at the top because embeddings.ts is on the hook path, and the hook never builds an extractor.
      const { failedAtOf } = await import('./model_download_gate.js')
      if (failedAtOf(e) !== null) throw e
      lastError = e
      if (attempt < PIPELINE_RETRY_ATTEMPTS) await sleep(PIPELINE_RETRY_DELAY_MS * attempt)
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

// Chunk size constraints. MIN_CHUNK_CHARS filters trivial symbols. MAX_CHUNK_TOKENS is the bound that matters: the model reads MAX_SEQUENCE_TOKENS wordpieces, [CLS] and [SEP] included, and silently drops the rest, so a chunk past it got a vector for its head while its row claimed every line. A char cap cannot stand in for it: measured over 6,117 stored chunks, a wordpiece covers 1.59 chars at the 1st percentile and 3.48 at the median, so the old 8,000-char cap let 32.8% of chunks through too long and 55% of all embedded tokens were never read. MAX_CHUNK_CHARS still bounds a chunk's stored text when its lines are mostly whitespace, and is the only bound when no tokenizer is supplied.
export const MIN_CHUNK_CHARS = 50
export const MAX_CHUNK_CHARS = 8000
export const MAX_CHUNK_TOKENS = MAX_SEQUENCE_TOKENS - 2

// Line-window size for sliding-window fallback on unparsed files.
export const WINDOW_LINES = 100

// Search-time tunables (re-ranking, filtering, threshold)
export const DEFAULT_DISTANCE_THRESHOLD = 1.2

// ============================================================================ Types ============================================================================

/** A contiguous code or text segment suitable for embedding. */
export interface Chunk {
  filePath: string
  startLine: number
  endLine: number
  text: string
  kind: string // function|class|method|section|window|symbol
}

/** A structural cut point chunkFile can snap to instead of slicing blindly through a fixed-size sliding window. Sourced from the same indexing pass's already-committed symbol rows (kind: 'symbol') for source files, or from markdown heading extraction (kind: 'section') for doc files - see `indexFileEmbeddings` in parser.ts. `start`/`end` are 1-based, inclusive line numbers. */
export interface ChunkBoundary {
  start: number
  end: number
  kind: 'symbol' | 'section'
}

/** Result of a semantic search query. */
export interface SearchHit {
  filePath: string
  startLine: number
  endLine: number
  kind: string
  distance: number
  text: string
  /** Rerank score (distance - verbatimBoost + generatedPathPenalty) computed by rerankHits. Absent on hits that never went through reranking. Downstream consumers that resort hits (e.g. mergeNearbyHits) must sort by this field when present so the rerank order survives merging - falling back to `distance` would silently discard the verbatim-token boost and generated-path penalty. */
  adjustedDistance?: number
}

// ============================================================================ Public API ============================================================================

/** Whether embedding is possible at all: the inference runtime is installed and loadable. It says nothing about whether the model files are on disk yet, which is a question only answerable by going and looking, and which resolves itself by downloading them. */
export function isAvailable(): boolean {
  return isRuntimeAvailable()
}

/** Why the backend did not load, or `null` when it loaded. `isAvailable()` collapses both failures into `false`, which is the right answer for a caller deciding whether to embed but the wrong one for `doctor`, whose whole job is naming the fix: a package that is absent is one install command away, and a package that is present but throwing is a different problem entirely. Mirrors `ts_refs.ts`'s `loadError()`, which exists for the same reason and is consumed by the same doctor check one line above this one. */
export function embeddingBackendLoadError(): Error | null {
  return runtimeLoadError()
}

// Memoized per model name so the model is only loaded once per process (see _extractorCache above) instead of reading the graph and the vocabulary again on every embedTexts call.
function getExtractor(modelName: string): Promise<FeatureExtractor> {
  let extractorPromise = _extractorCache.get(modelName)
  if (!extractorPromise) {
    const pipelineFn: PipelineFn = _pipelineFnOverride ?? inHousePipelineFn
    // Building an extractor downloads the model over the network on a cold cache, so a single transient CDN blip (a dropped connection, a brief rate-limit window) fails outright. Retrying here absorbs that. The cache MUST be populated with a promise that only resolves on eventual success, never with the raw pipelineFn() promise directly - on a terminal failure (all attempts exhausted) the entry is deleted rather than left holding a rejected promise, because this cache is keyed by model name and lives for the process lifetime: a rejected promise cached here would permanently poison every future embedTexts call for that model, even long after a transient outage clears, since a Promise's settled state never changes once observed.
    extractorPromise = buildExtractorWithRetry(pipelineFn, modelName)
    _extractorCache.set(modelName, extractorPromise)
    extractorPromise.catch(() => {
      if (_extractorCache.get(modelName) === extractorPromise) _extractorCache.delete(modelName)
    })
  }
  return extractorPromise
}

/** Asked before each model call; resolves false when the caller is stopping or refused for good, which ends the embed with {@link EmbedPausedError}. */
export type EmbedPause = () => Promise<boolean>

/** Thrown by {@link embedTexts} when its pause refuses. Nothing was written, so the file stays owed. */
export class EmbedPausedError extends Error {
  constructor() {
    super('embedding paused before it finished')
    this.name = 'EmbedPausedError'
  }
}

/** Embed a batch of texts to fixed-dimension semantic vectors. Uses the pinned bge-small-en-v1.5 checkpoint on ONNX Runtime (384-dimensional output); which build runs it is embed_runtime.ts's decision. @param texts - Strings to embed. Empty array returns empty array. @param modelName - HuggingFace model identifier (default: bge-small-en-v1.5). @returns List of embedding vectors, one per input string. @throws Error if transformer is not available or dimension mismatch occurs. */
export async function embedTexts(
  texts: string[],
  modelName: string = DEFAULT_MODEL,
  pause?: EmbedPause,
): Promise<number[][]> {
  if (!isAvailable()) {
    throw new Error(
      `Embedding backend not available: ${runtimeLoadError()?.message ?? 'unknown error'}`,
    )
  }

  if (texts.length === 0) {
    return []
  }

  const extractor = await getExtractor(modelName)

  const vecs: number[][] = []
  const expectedDim = DEFAULT_DIM

  try {
    for (const text of texts) {
      // Only the worker passes a pause: one turn for the event loop, so edits are picked up and the heartbeat is written, then the processor budget. No database transaction is open here (upsertChunks writes after the last vector), so resting costs no lock.
      if (pause !== undefined) {
        await new Promise<void>((resolve) => setImmediate(resolve))
        if (!(await pause())) throw new EmbedPausedError()
      }
      const embedding = await extractor(text, {
        pooling: 'mean',
        normalize: true,
      })

      // embedding is a Tensor; convert to array.
      let vec: number[]
      const embeddingObj = embedding as Record<string, unknown> | null
      const embData = embeddingObj?.['data']
      if (Array.isArray(embData)) {
        vec = Array.from(embData as unknown as ArrayLike<number>)
      } else if (embData instanceof Float32Array) {
        vec = Array.from(embData)
      } else {
        throw new Error(
          `Unexpected embedding type: ${typeof embData}`,
        )
      }

      if (vec.length !== expectedDim) {
        throw new Error(
          `Dimension mismatch: model returned ${vec.length}-dim vector, expected ${expectedDim}`,
        )
      }
      // The length was the only thing checked here, so a vector holding a NaN or an infinity was stored as readily as a real one. sqlite-vec then reports no distance at all for that row, which reads as nearer than everything else and puts it at the top of every search. Refuse the vector instead: the file is left unembedded and retried later, which is the same outcome as any other embedding failure and far better than one poisoned row.
      const badIndex = vec.findIndex((component) => !Number.isFinite(component))
      if (badIndex !== -1) {
        throw new Error(
          `Non-finite embedding component at index ${badIndex}: model returned ${String(vec[badIndex])}`,
        )
      }

      vecs.push(vec)
    }
  } finally {
    // Clean up resources if needed (transformer pipeline may cache).
  }

  return vecs
}

/** Pack a float vector into the binary format expected by sqlite-vec (IEEE 754). Uses Float32Array for efficiency, mirroring Python's array.tobytes(). @param vec - Array of floats to pack. @returns Binary representation suitable for storage in vec0 table. */
export function packVec(vec: number[]): Buffer {
  const view = new Float32Array(vec.length)
  for (const [i, val] of vec.entries()) {
    view[i] = val
    // Checked here, after the narrowing, rather than only on the way out of the model. A value that is a perfectly finite JavaScript number but too large for a 32-bit float -- 1e39, or Number.MAX_VALUE -- becomes Infinity the moment it is written into this array, so a guard that only asks Number.isFinite(val) upstream lets it through and stores the poisoned vector anyway. This is the one place every stored vector passes through (insertChunkVector and upsertChunks both pack here), so it is where the guarantee belongs.
    if (!Number.isFinite(view[i])) {
      throw new Error(
        `Non-finite embedding component at index ${i}: ${String(val)} is not representable as a 32-bit float`,
      )
    }
  }
  return Buffer.from(view.buffer)
}

/** Split one line range into size-capped chunks via a sliding window. Shared core for the no-boundary fallback (the whole file is one range, tagged 'window') and for emitting/sub-splitting a single structural boundary passed in from chunkFile: a boundary whose body fits under `chunkSize` comes back as exactly one chunk, because the accumulation loop below never trips its overflow branch; an oversized boundary is sub-split the same way the old whole-file window logic always worked, still tagged with the boundary's own `kind`. Overlap is clamped to `rangeStart` so a sub-split never bleeds backward into a preceding, differently tagged range. */
function splitRangeIntoChunks(
  filePath: string,
  lines: string[],
  rangeStart: number,
  rangeEnd: number,
  chunkSize: number,
  overlap: number,
  kind: string,
  countTokens?: (text: string) => number,
): Chunk[] {
  const chunks: Chunk[] = []

  // Wordpieces per line, 0 throughout when no tokenizer was given. Words never span a newline, so a chunk's count is the sum of its lines' and each line is counted once.
  const lineTokenCache = new Map<number, number>()
  const tokensOf = (lineNo: number): number => {
    if (countTokens === undefined) return 0
    let n = lineTokenCache.get(lineNo)
    if (n === undefined) {
      n = countTokens(lines[lineNo - 1] ?? '')
      lineTokenCache.set(lineNo, n)
    }
    return n
  }

  let currentChunk = ''
  let currentTokens = 0
  let startLine = rangeStart
  let currentLine = rangeStart

  for (let lineNo = rangeStart; lineNo <= rangeEnd; lineNo++) {
    const line = lines[lineNo - 1] ?? ''
    const lineWithNewline = line + '\n'
    const lineTokens = tokensOf(lineNo)
    if ((currentChunk.length + lineWithNewline.length > chunkSize || currentTokens + lineTokens > MAX_CHUNK_TOKENS) && currentChunk.length > 0) {
      // Flush current chunk if adding the next line would exceed size. Measured against the TRIMMED length, not the raw accumulated buffer: a long run of whitespace-only lines can clear MIN_CHUNK_CHARS in raw chars while trimming down to an empty string, and the text actually pushed below is `currentChunk.trim()` -- comparing the untrimmed length here let an all-whitespace chunk sail past this "too small" filter and get embedded/stored with text === "" (confirmed via a scratch repro: 30 whitespace- only lines followed by real content produced a chunk with rawTextLen 60+ but an entirely empty trimmed text).
      const trimmedLength = currentChunk.trim().length
      // A below-floor chunk is carried into the next one by the overlap pin below, which makes that one this buffer plus the line that did not fit beside it. Under a token budget that is a chunk over the budget by construction, so there it goes out short instead: a short vector costs one more row, a truncated one loses its tail.
      const currentChunkTooSmall = trimmedLength === 0 || (trimmedLength < MIN_CHUNK_CHARS && countTokens === undefined)
      if (!currentChunkTooSmall) {
        chunks.push({
          filePath,
          startLine,
          endLine: currentLine - 1,
          text: currentChunk.trim(),
          kind,
        })
      }

      // Start new chunk with overlap, never reaching before this range's own start. `overlap` is a CHARACTER budget (chunkFile documents it as "Overlap in chars between consecutive chunks", default 200), so the window is measured in the real lengths of the lines it covers. It used to be `Math.ceil(overlap / 40)` -- a fixed line count derived from a guess that every line is about 40 characters wide. On any file whose lines are wider than that guess, the guess is the only thing that bounded the window, and it bounded it in the wrong unit: 200 chars became 5 lines regardless, so a file of 3,000-char lines carried 15,000 characters of overlap into each chunk instead of 200. That broke the size cap this function exists to enforce -- `MAX_CHUNK_CHARS` is documented as the limit "before embedding: bge-small has ~512-token context window", and stored chunks reached 18,005 chars against a cap of 8,000, because the prefilled overlap alone was already over it before a single new line was added. It also multiplied what the database holds: measured over a 300 KB file of 3,000-char lines, the chunks stored 1,752,485 chars for 300,099 chars of source, 5.84x amplification, every duplicated byte also being embedded. Minified bundles, generated code, long CSV or log lines and single-line JSON all have lines far wider than 40 chars.
      let overlapChars = 0
      let overlapTokens = 0
      let computedOverlapStart = currentLine
      while (computedOverlapStart > rangeStart) {
        // +1 for the newline the rebuild below rejoins with.
        const candidateChars = (lines[computedOverlapStart - 2] ?? '').length + 1
        if (overlapChars + candidateChars > overlap) break
        // The overlap and the line that tripped this flush start the next chunk together, so both count against its budget.
        const candidateTokens = tokensOf(computedOverlapStart - 1)
        if (overlapTokens + candidateTokens + lineTokens > MAX_CHUNK_TOKENS) break
        overlapChars += candidateChars
        overlapTokens += candidateTokens
        computedOverlapStart--
      }
      // A below-MIN_CHUNK_CHARS chunk is dropped above (never pushed) rather than merged, so its lines must not be silently lost -- overlapStart normally starts fresh at `currentLine - overlapLines`, which can land AFTER this dropped chunk's own startLine whenever it spans more lines than the overlap window covers (e.g. several short lines followed immediately by one line long enough alone to trip the size flush). Confirmed via a scratch repro: ~5 one-char lines ahead of an 8500-char line vanished from every emitted chunk entirely -- never embedded, never semantically searchable -- because the recomputed overlap window (5 lines back from the huge line) started after them. Flooring at this chunk's own `startLine` when it was too small to keep on its own guarantees every source line survives into some chunk, at the cost of a larger-than-usual overlap on the rare case this triggers. Pinning applies only when the dropped chunk actually held something. The pin exists to stop a below-floor chunk's *content* being lost, and a buffer that trims to nothing has no content to lose -- while pinning it is what made this loop quadratic. `startLine` stops advancing, so the buffer grows without bound, so every following line re-trips the size flush and re-runs `trim()` over an ever-longer string. Measured on files that are entirely blank lines: 8,000 lines took 127 ms and 64,000 took 11.3 s, an 89-fold rise for an 8-fold input, and every run produced zero chunks. At the 500 KB the indexer accepts that is minutes of one core inside the worker's drain loop, spent to produce nothing. A blank-padded log or a half-written file is all it takes.
      const droppedChunkHadContent = currentChunkTooSmall && trimmedLength > 0
      const overlapStart = droppedChunkHadContent ? Math.min(computedOverlapStart, startLine) : computedOverlapStart
      // Only rebuild when the window actually moved. When it was pinned back to where it already began -- `overlapStart === startLine` -- the lines it covers are the lines `currentChunk` already holds, so slicing and joining them reconstructs the identical string. That rebuild was not just wasted work, it was quadratic. Content that never clears MIN_CHUNK_CHARS -- a file of blank lines, or one whose entire non-whitespace content is shorter than that floor -- pins the window on every flush, so `startLine` never advances and each flush re-joined a window one line longer than the last. 8,000 blank lines took 127 ms and 64,000 took 11.3 s, an 89-fold rise for an 8-fold input, and every one of those runs produced zero chunks. At the 500 KB the indexer accepts, that is minutes of one core inside the worker's drain loop, buying nothing. A blank-padded log or a half-written file is all it takes.
      if (overlapStart !== startLine) {
        const overlapText = lines
          .slice(overlapStart - 1, currentLine - 1)
          .join('\n')
        currentChunk = overlapText + '\n'
        currentTokens = overlapTokens
        startLine = overlapStart
      }
    }

    if (countTokens !== undefined && (lineTokens > MAX_CHUNK_TOKENS || lineWithNewline.length > chunkSize)) {
      // One line past the budget on its own (minified code, a long generated string): cut it across chunks of its own line number, keeping the last piece open for the lines after it. Anything still buffered here is overlap out of the chunk the flush above just pushed, or whitespace, so starting over loses nothing.
      const pieces = splitToFit(line, (piece) => piece.length + 1 <= chunkSize && countTokens(piece) <= MAX_CHUNK_TOKENS)
      const last = pieces.pop() ?? ''
      for (const piece of pieces) {
        if (piece.trim().length > 0) chunks.push({ filePath, startLine: lineNo, endLine: lineNo, text: piece.trim(), kind })
      }
      currentChunk = last + '\n'
      currentTokens = countTokens(last)
      startLine = lineNo
      currentLine++
      continue
    }

    currentChunk += lineWithNewline
    currentTokens += lineTokens
    currentLine++
  }

  // Flush final chunk. A below-floor trailing fragment is merged into the last emitted chunk (rather than dropped) when one exists, for the same reason as the mid-loop fix above -- the alternative silently drops the file's own final lines from the semantic index. When no chunk was emitted yet, there is nothing to merge into; dropping an entire too-small range is existing, intended behavior (chunkFile's own boundary/gap folding already guarantees a boundary-derived range clears MIN_CHUNK_CHARS before calling here -- this remaining case is only reachable for the whole-file window path with no boundaries at all). Same trimmed-length check as the mid-loop flush above -- an all-whitespace trailing buffer must not be pushed as an empty-text chunk just because its raw length cleared MIN_CHUNK_CHARS.
  if (currentChunk.trim().length >= MIN_CHUNK_CHARS) {
    chunks.push({
      filePath,
      startLine,
      endLine: rangeEnd,
      text: currentChunk.trim(),
      kind,
    })
  } else if (currentChunk.length > 0 && chunks.length > 0) {
    const last = chunks[chunks.length - 1]!
    let mergedTokens = 0
    for (let lineNo = last.startLine; lineNo <= rangeEnd; lineNo++) mergedTokens += tokensOf(lineNo)
    // The merge rebuilds the last chunk from whole lines, so it is refused when those lines are over the token budget, and the fragment goes out on its own.
    if (mergedTokens <= MAX_CHUNK_TOKENS) {
      last.endLine = rangeEnd
      last.text = lines.slice(last.startLine - 1, rangeEnd).join('\n').trim()
    } else if (currentChunk.trim().length > 0) {
      chunks.push({ filePath, startLine, endLine: rangeEnd, text: currentChunk.trim(), kind })
    }
  }

  return chunks
}

/** Cut `text` into consecutive pieces that each satisfy `fits`, halving at the whitespace nearest the middle (or at the middle when there is none) so the tokenizer is run over the text about log2(pieces) times rather than once per piece. The pieces concatenate back to `text`. */
function splitToFit(text: string, fits: (piece: string) => boolean): string[] {
  if (text.length < 2 || fits(text)) return [text]
  const mid = Math.floor(text.length / 2)
  let cut = mid
  for (let d = 0; d <= Math.floor(text.length / 4); d++) {
    if (/\s/.test(text[mid - d] ?? '')) {
      cut = mid - d
      break
    }
    if (/\s/.test(text[mid + d] ?? '')) {
      cut = mid + d
      break
    }
  }
  // Never between the halves of a surrogate pair.
  const before = text.charCodeAt(cut - 1)
  if (before >= 0xd800 && before <= 0xdbff) cut++
  if (cut <= 0 || cut >= text.length) return [text]
  return [...splitToFit(text.slice(0, cut), fits), ...splitToFit(text.slice(cut), fits)]
}

/** Chunk file content into semantically meaningful segments. With no boundaries (the default), splits on newlines using a fixed-size sliding window, respecting requested chunk size and overlap - the original behavior, unchanged, and the fallback for any file with zero parsed symbols/headings. With `boundaries` supplied (symbol rows for source files, markdown headings for doc files - see `indexFileEmbeddings` in parser.ts), chunk cuts snap to structure instead of slicing blindly: one chunk per boundary, tagged with its `kind`. An oversized boundary is sub-split with the same sliding-window logic the fallback path uses. Small gaps between boundaries - or before the first one - are folded into the nearest adjacent chunk rather than becoming their own tiny fragment; a gap large enough to clear MIN_CHUNK_CHARS on its own still becomes a standalone 'window' chunk. Nested boundaries (a class symbol row and its own methods' rows both cover the same lines) collapse to the outermost one so the same lines are never embedded twice under two different chunks. A boundary that only partially overlaps a previously-accepted one (starts inside it but extends past its end) is not dropped - it is clipped to start right after the accepted boundary's end and keeps its own `kind`, so its non-overlapping tail still gets its own chunk instead of silently vanishing into an unrelated chunk. @param filePath - Relative path to the file. @param content - File content. @param chunkSize - Target chunk size in chars (default: MAX_CHUNK_CHARS). @param overlap - Overlap in chars between consecutive chunks (default: 200). @param boundaries - Optional structural cut points (symbol or section ranges). @param countTokens - The embedding model's wordpiece count for a text; when given, no chunk exceeds MAX_CHUNK_TOKENS, and a line too long for one chunk is cut across several. @returns Array of Chunk objects. */
export function chunkFile(
  filePath: string,
  content: string,
  chunkSize: number = MAX_CHUNK_CHARS,
  overlap: number = 200,
  boundaries: ChunkBoundary[] = [],
  countTokens?: (text: string) => number,
): Chunk[] {
  // The parser counts lines on normalizeSourceText, so a lone-CR file must be cut into the same lines here or every chunk label disagrees with read.
  const lines = normalizeSourceText(content).split(/\r?\n/)
  // splitlines() parity: a trailing newline must not introduce a phantom empty final line (it would inflate endLine by one and append a stray blank line).
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  const totalLines = lines.length

  if (boundaries.length === 0) {
    return splitRangeIntoChunks(filePath, lines, 1, totalLines, chunkSize, overlap, 'window', countTokens)
  }

  // Clip to the file's actual line range and drop anything inverted, then sort by start (ties broken longest-first) so the flattening pass below always meets an outer boundary before any boundary nested inside it.
  const clipped = boundaries
    .map((b) => ({
      start: Math.max(1, Math.min(b.start, totalLines)),
      end: Math.max(1, Math.min(b.end, totalLines)),
      kind: b.kind as string,
    }))
    .filter((b) => b.end >= b.start)
    .sort((a, b) => a.start - b.start || b.end - a.end)

  if (clipped.length === 0) {
    return splitRangeIntoChunks(filePath, lines, 1, totalLines, chunkSize, overlap, 'window', countTokens)
  }

  // Flatten nested/overlapping boundaries so each line belongs to exactly one chunk. A boundary fully contained in a previously-accepted one (a class row containing its own method rows) is dropped entirely - nothing new to add. A boundary that only partially overlaps a previously-accepted one is clipped to start right after that boundary's end, keeping its own kind for the non-overlapping tail instead of losing it.
  const flattened: { start: number; end: number; kind: string }[] = []
  let openEnd = 0
  for (const b of clipped) {
    const start = Math.max(b.start, openEnd + 1)
    if (start > b.end) continue
    flattened.push({ ...b, start })
    openEnd = b.end
  }

  // Measured on the TRIMMED text of the range, matching the threshold splitRangeIntoChunks itself now applies (see the currentChunkTooSmall fix above) -- a raw-char-count version of this check let a whitespace-heavy range (or gap) clear MIN_CHUNK_CHARS here and stay standalone instead of folding into a neighbor, only for splitRangeIntoChunks to then silently drop that same range's real content (interspersed with the whitespace) because its own trimmed-length check disagreed, with no neighbor left to fold into by that point. Using the same trimmed measure here keeps the outer fold-vs-standalone decision and the inner drop-vs-keep decision consistent, so real content lines are never silently lost between them.
  const gapLength = (start: number, end: number): number => {
    let text = ''
    for (let lineNo = start; lineNo <= end; lineNo++) text += (lines[lineNo - 1] ?? '') + '\n'
    return text.trim().length
  }

  interface Range {
    start: number
    end: number
    kind: string
  }
  const ranges: Range[] = []
  let cursor = 1

  for (const b of flattened) {
    let boundaryStart = b.start
    let boundaryKind = b.kind
    const gapStart = cursor
    const gapEnd = b.start - 1
    if (gapEnd >= gapStart) {
      if (gapLength(gapStart, gapEnd) < MIN_CHUNK_CHARS) {
        // Fold the small gap into whichever chunk is adjacent: the previous boundary if one has already been emitted, otherwise forward into this boundary (the "content before the first heading/symbol" case has no previous to join).
        const prev = ranges[ranges.length - 1]
        if (prev !== undefined) {
          prev.end = gapEnd
        } else {
          boundaryStart = gapStart
          // The folded-forward range now spans non-boundary content in addition to this boundary's own lines, so it's no longer purely `b.kind` (e.g. 'symbol') - relabel it 'window', the same generic kind already used above for gap content that isn't tied to a specific boundary.
          boundaryKind = 'window'
        }
      } else {
        ranges.push({ start: gapStart, end: gapEnd, kind: 'window' })
      }
    }
    ranges.push({ start: boundaryStart, end: b.end, kind: boundaryKind })
    cursor = b.end + 1
  }

  if (cursor <= totalLines) {
    const gapStart = cursor
    const gapEnd = totalLines
    if (gapLength(gapStart, gapEnd) < MIN_CHUNK_CHARS) {
      ranges[ranges.length - 1]!.end = gapEnd
    } else {
      ranges.push({ start: gapStart, end: gapEnd, kind: 'window' })
    }
  }

  // A boundary range itself (not just an inter-boundary gap) can still be shorter than MIN_CHUNK_CHARS on its own -- a short-symbol-dominated file (barrel/index re-exports, enum/const modules) would otherwise have every one of its boundary chunks silently dropped by splitRangeIntoChunks's own floor below, one at a time, leaving the file entirely absent from the semantic index. Fold any such range into a neighbor first, same as the gap-folding above: prefer the previous range (already finalized), falling back to merging forward only for a too-short first range.
  let i = 0
  while (i < ranges.length) {
    const r = ranges[i]!
    if (gapLength(r.start, r.end) >= MIN_CHUNK_CHARS) {
      i++
      continue
    }
    if (i > 0) {
      // The absorbing range already passed MIN_CHUNK_CHARS and only grows, so it is not re-measured.
      ranges[i - 1]!.end = r.end
      ranges.splice(i, 1)
    } else if (ranges.length > 1) {
      ranges[i + 1]!.start = r.start
      ranges.splice(i, 1)
    } else {
      i++
    }
  }

  const chunks: Chunk[] = []
  for (const r of ranges) {
    pushAll(chunks, splitRangeIntoChunks(filePath, lines, r.start, r.end, chunkSize, overlap, r.kind, countTokens))
  }
  return chunks
}

/** Insert chunks into the database with computed embeddings. Upserts chunks in the index, computing and storing their embeddings in the chunk_vectors table. @param db - SQLite database connection. @param chunks - Array of chunks to insert. @throws Error if embeddings are not available or insertion fails. */
// Insert one chunk vector. sqlite-vec's vec0 chunk_vectors table declares rowid as a strict INTEGER PRIMARY KEY that rejects a plain JS number ("Only integers are allowed for primary key values"); the rowid must be coerced to BigInt. Centralizing the insert keeps that binding rule in one place so upsertChunks and its tests cannot drift from it.
export function insertChunkVector(
  stmt: SqliteStatement,
  rowid: number | bigint,
  embedding: number[],
): void {
  stmt.run(BigInt(rowid), packVec(embedding))
}

/** Outcome of an embedding attempt, so callers can distinguish a real embed (or a legitimately empty file) from a skip forced by absent optional deps (the inference runtime or the sqlite-vec `chunk_vectors` table). The caller (parser.ts::indexFileEmbeddings) stamps a bare `embed_sha` for `'embedded'` but an `unavailable:`-prefixed marker for `'unavailable'`, so a file skipped only because deps were missing is re-embedded once the deps are installed instead of masquerading as permanently fresh. See {@link embeddingsDepsAvailable}. */
// 'stale' means nothing was written and the caller must not stamp: the file was reindexed to a different sha while this embed ran, or another build owns the stamps and cut the database's chunks differently
export type EmbedOutcome = 'embedded' | 'unavailable' | 'stale'

function readProvenanceStamp(db: SqliteDatabase): string | undefined {
  return db.prepare('SELECT provenance FROM embedding_provenance WHERE id = 1').pluck().get() as string | undefined
}

/** The vectors a file already has, keyed by the exact chunk text, and the stamp they were read under. Empty unless the database stamp and the file's own origin row both name this process's embedding stack: the stamp alone is rewritten by a chunker-only reset that keeps older vectors serving, so only the origin row, written by the upsert that made the vectors, says they were made by the present fingerprint. A vector of the wrong length or holding a non-finite number is left out, so its text is embedded again. */
function readStoredVectors(db: SqliteDatabase, filePath: string): { stamp: string | undefined; vectors: Map<string, Buffer>; ids: Map<string, number[]> } {
  const stamp = readProvenanceStamp(db)
  const vectors = new Map<string, Buffer>()
  const ids = new Map<string, number[]>()
  const current = embeddingProvenance()
  if (stamp !== current) return { stamp, vectors, ids }
  if (!vectorOriginTableExists(db)) return { stamp, vectors, ids }
  const origin = db.prepare('SELECT stamp FROM embedding_vector_origin WHERE file_path = ?').pluck().get(foldPath(filePath)) as string | undefined
  if (origin !== current) return { stamp, vectors, ids }
  const rows = db.prepare(`SELECT id, text FROM chunks WHERE ${pathEqClause('file_path')} ORDER BY id`).all(foldPath(filePath)) as { id: number; text: string }[]
  const vectorStmt = db.prepare('SELECT embedding FROM chunk_vectors WHERE rowid = ?').pluck()
  for (const row of rows) {
    const raw = vectorStmt.get(BigInt(row.id)) as Buffer | Uint8Array | undefined
    if (raw === undefined || raw.byteLength !== DEFAULT_DIM * 4) continue
    const bytes = Buffer.from(raw)
    const view = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength))
    if (!view.every((component) => Number.isFinite(component))) continue
    if (!vectors.has(row.text)) vectors.set(row.text, bytes)
    const held = ids.get(row.text)
    if (held) held.push(row.id)
    else ids.set(row.text, [row.id])
  }
  return { stamp, vectors, ids }
}

export async function upsertChunks(
  db: SqliteDatabase,
  chunks: Chunk[],
  expectedSha?: string,
  pause?: EmbedPause,
): Promise<EmbedOutcome> {
  if (chunks.length === 0) {
    return 'embedded'
  }
  // Every chunk here comes from chunkFile(filePath, content) for one file, so they all share the same filePath - safe to read it once, guarded by the length check above.
  const filePath = chunks[0]!.filePath

  if (!isAvailable()) {
    console.warn('Embeddings not available; skipping semantic indexing')
    // Still clear the file's stale rows even though we can't reinsert - matches the unconditional cleanup indexFile used to perform before this delete moved here.
    deleteFileEmbeddings(db, filePath)
    // Report the skip so the caller stamps an unavailable-marker embed_sha (not a bare sha), letting this file be re-embedded once the model dependency is installed.
    return 'unavailable'
  }

  // Without the optional sqlite-vec chunk_vectors table (the table is absent when the native binary did not load), semantic indexing is impossible and chunk rows have no independent reader - they are only ever read as JOIN targets of a vector hit - so skip the whole operation rather than inserting unsearchable rows and paying the embedTexts cost. isAvailable() above gates only the model, which installs independently of sqlite-vec.
  if (!chunkVectorsTableExists(db)) {
    deleteFileEmbeddings(db, filePath)
    return 'unavailable'
  }

  // Asked before the model runs, not only under the lock below: a build that cannot write these vectors would otherwise run the model on every owed file, again and again, only to throw the result away. The lock still decides, since another build can write its stamp in between.
  if (chunkingOwnedByAnotherBuild(db)) return 'stale'

  // Embed only the texts that have no stored vector; the rest keep the bytes already stored for the identical text.
  const stored = readStoredVectors(db, filePath)
  const texts = chunks.map((c) => c.text)
  const missing = [...new Set(texts.filter((t) => !stored.vectors.has(t)))]
  let fresh: number[][]
  try {
    fresh = missing.length === 0 ? [] : await embedTexts(missing, undefined, pause)
  } catch (err) {
    // A refused pause wrote nothing and the prior rows are untouched: report it as not done, so the caller leaves the file unstamped and owed, without logging a failure.
    if (err instanceof EmbedPausedError) return 'stale'
    throw err
  }
  const freshByText = new Map<string, number[]>()
  for (const [i, text] of missing.entries()) {
    const vec = fresh[i]
    if (vec) freshByText.set(text, vec)
  }

  // Insert chunks into the database.
  const chunkInsertStmt = db.prepare(`
    INSERT INTO chunks (file_path, start_line, end_line, text, kind)
    VALUES (?, ?, ?, ?, ?)
  `)

  // Explicit rowid ties the vector row to its chunk metadata row so searchSemantic can JOIN by rowid without a separate foreign-key column.
  const vectorInsertStmt = db.prepare(`
    INSERT INTO chunk_vectors (rowid, embedding)
    VALUES (?, ?)
  `)

  const tx = db.transaction((): EmbedOutcome => {
    // Embedding awaited above, so the worker may have reindexed this file meanwhile; writing version 1's vectors over version 2's would be stamped fresh by nobody but never corrected. Compare under the write lock and leave the newer rows alone.
    if (expectedSha !== undefined) {
      const current = db.prepare(`SELECT sha FROM files WHERE ${pathEqClause('path')}`).pluck().get(foldPath(filePath)) as string | null | undefined
      if (current !== expectedSha) return 'stale'
    }
    // Re-read the stamp under the write lock: this connection's one-time check can predate a stamp another install wrote since, and these vectors must not join that index. A build that does not own the stamps writes nothing when only the chunking differs, so embed_sha stays empty for the build that does; 'stale' is the outcome that leaves the file unstamped.
    if (stored.vectors.size > 0 && readProvenanceStamp(db) !== stored.stamp) return 'stale'
    if (reconcileEmbeddingProvenance(db).chunkingIsAnotherBuilds) return 'stale'
    // A row whose text is still in the file keeps its chunk row and vector row and only has its lines and kind updated: vec0 puts inserts in its newest block and frees a block only when every slot in it is dead, so deleting and re-inserting an unchanged vector leaves a dead slot behind for good. Rows are read again here under the write lock, since the read above predates the embed await.
    const live = readStoredVectors(db, filePath)
    const reusable = new Map([...live.ids].map(([text, held]) => [text, [...held]]))
    const plan: Array<{ chunk: Chunk; reuseId: number | undefined }> = []
    const keep = new Set<number>()
    for (const chunk of chunks) {
      if (!chunk) continue
      const reuseId = reusable.get(chunk.text)?.shift()
      if (reuseId === undefined && !stored.vectors.has(chunk.text) && !freshByText.has(chunk.text)) continue
      if (reuseId !== undefined) keep.add(reuseId)
      plan.push({ chunk, reuseId })
    }
    // Every other prior row of the file goes in this same transaction, so a failed write rolls the delete back too instead of leaving the file's embeddings deleted-but-not-replaced.
    const priorIds = db.prepare(`SELECT id FROM chunks WHERE ${pathEqClause('file_path')}`).pluck().all(foldPath(filePath)) as number[]
    const deleteVector = db.prepare('DELETE FROM chunk_vectors WHERE rowid = ?')
    const deleteChunk = db.prepare('DELETE FROM chunks WHERE id = ?')
    for (const id of priorIds) {
      if (keep.has(id)) continue
      deleteVector.run(id)
      deleteChunk.run(id)
    }
    db.exec('CREATE TABLE IF NOT EXISTS embedding_vector_origin (file_path TEXT PRIMARY KEY, stamp TEXT NOT NULL)')
    db.prepare('INSERT OR REPLACE INTO embedding_vector_origin (file_path, stamp) VALUES (?, ?)').run(foldPath(filePath), embeddingProvenance())

    const chunkUpdateStmt = db.prepare('UPDATE chunks SET file_path = ?, start_line = ?, end_line = ?, kind = ? WHERE id = ?')
    for (const { chunk, reuseId } of plan) {
      if (reuseId !== undefined) {
        chunkUpdateStmt.run(chunk.filePath, chunk.startLine, chunk.endLine, chunk.kind, reuseId)
        continue
      }
      const kept = stored.vectors.get(chunk.text)
      const chunkResult = chunkInsertStmt.run(
        chunk.filePath,
        chunk.startLine,
        chunk.endLine,
        chunk.text,
        chunk.kind,
      )
      if (kept !== undefined) vectorInsertStmt.run(BigInt(chunkResult.lastInsertRowid), kept)
      else insertChunkVector(vectorInsertStmt, chunkResult.lastInsertRowid, freshByText.get(chunk.text)!)
    }
    return 'embedded'
  })

  // `.immediate()` -- BEGIN IMMEDIATE. The driver issues a plain call as a deferred BEGIN, which takes a read snapshot first and only asks for the write lock at the first writing statement. SQLite refuses that upgrade with SQLITE_BUSY straight away instead of consulting the busy handler, so `busy_timeout` does nothing for it and a concurrent writer fails outright. This database is shared by the worker daemon, the hook processes and the CLI at once, so that is an ordinary situation rather than a rare one. See writeParseResult in parser.ts.
  return tx.immediate()
}

/** Index a single file, computing and storing embeddings. @param db - SQLite database connection. @param filePath - Relative path to the file. @param content - File content. @param boundaries - Optional structural cut points (symbol or section ranges) to snap chunking to instead of the plain sliding window - see chunkFile. @returns Number of chunks created and indexed. */
export async function indexFile(
  db: SqliteDatabase,
  filePath: string,
  content: string,
  boundaries: ChunkBoundary[] = [],
  expectedSha?: string,
  pause?: EmbedPause,
): Promise<EmbedOutcome> {
  // Before any text is cut, for the reason upsertChunks asks it before the model runs.
  if (chunkingOwnedByAnotherBuild(db)) return 'stale'
  let chunks = chunkFile(filePath, content, undefined, undefined, boundaries)
  // Replace, do not append: drop the file's prior chunks (and their vectors) before inserting, so a reindex - or an edit that empties the file - leaves no stale rows behind.
  if (chunks.length > 0) {
    // Re-cut to what the model reads, with its own tokenizer, whenever these chunks are going to be embedded. The char-sized cut above is kept only to learn that there is anything to embed without loading the model for an empty file, and to serve the skip below when the model is absent.
    if (embeddingsDepsAvailable(db)) {
      const { countTokens } = await getExtractor(DEFAULT_MODEL)
      if (countTokens !== undefined) chunks = chunkFile(filePath, content, undefined, undefined, boundaries, countTokens)
    }
    // upsertChunks deletes the file's prior chunks/vectors as part of the same transaction as the new insert, so a failed insert can't leave them deleted-but-not-replaced. It returns 'unavailable' when the optional embedding deps are absent so the caller can avoid falsely stamping the file as embedded.
    return upsertChunks(db, chunks, expectedSha, pause)
  }
  // An empty file has nothing to embed regardless of whether the optional deps are present, so it is a genuinely terminal 'embedded' state (a bare embed_sha), never 'unavailable'.
  deleteFileEmbeddings(db, filePath)
  return 'embedded'
}

/** Are BOTH optional embedding dependencies present on this connection: the model on an ONNX Runtime build that can start ({@link isAvailable}) AND a usable sqlite-vec `chunk_vectors` table ({@link chunkVectorsTableExists})? A real embed needs both -- upsertChunks reports `'unavailable'` when either is missing. Freshness gates (worker.ts/cli.ts) use this to decide whether an `unavailable:`-marked embed_sha must trigger a re-embed (deps now present) or can still be treated as fresh (deps still absent, so re-embedding would just re-skip). */
export function embeddingsDepsAvailable(db: SqliteDatabase): boolean {
  return isAvailable() && chunkVectorsTableExists(db)
}


/** Clear the `embed_sha` of every file that has chunk rows, so the freshness gate re-embeds it (see {@link isEmbedFresh} in parser.ts), and drop those chunks and their vectors unless `keepVectors` is set, in which case they keep answering searches until each file is re-embedded (upsertChunks replaces a file's chunks in one transaction, so the rebuild never duplicates them). Only files that actually had chunk rows are cleared. A file carrying a bare `embed_sha` with no chunks is a deliberate terminal skip -- an empty file, or a policy-excluded one like a multi-megabyte `.profile-meta.xml` -- and re-entering those would re-read their whole content just to reach the same early return. Collecting the paths before the delete rather than after is what makes that distinction possible at all, and mirrors purgeDotenvEmbeddings in db.ts. Returns how many files were marked for re-embedding. */
export function resetAllEmbeddings(db: SqliteDatabase, keepVectors = false): number {
  const paths = db.prepare('SELECT DISTINCT file_path FROM chunks').pluck().all() as string[]
  const clearEmbedSha = db.prepare(`UPDATE files SET embed_sha = NULL WHERE ${pathEqClause('path')}`)
  const tx = db.transaction(() => {
    if (!keepVectors) for (const p of paths) deleteFileEmbeddings(db, p)
    for (const p of paths) clearEmbedSha.run(foldPath(p))
  })
  tx.immediate()
  return paths.length
}

/** A stable identifier for the embedding stack in this process: the model, the exact revision of it that was fetched, the inference runtime's major.minor version, and EMBED_FINGERPRINT, a digest of the chunker and document-extraction sources (see embedFingerprintSources() in scripts/parser-fingerprint.mjs). The runtime version is in here because it changes the numbers. Running the same quantized model through two runtime versions produced final vectors 0.9925-0.9978 cosine apart -- both about equally close to the unquantized model, so neither is wrong, but near-ties reorder between them. Major.minor rather than the full version is a judgement call: int8 kernel changes land in minor releases, and keying on the patch would re-embed every project on the machine for a bug fix that cannot plausibly move a number. It errs toward not re-embedding, so a patch release that DID change a kernel would go unnoticed. EMBED_FINGERPRINT is in here because model/revision/backend alone answer "which model produced these numbers" but not "which chunker sliced this file into the text that got embedded" -- without it, a change to chunkFile, buildEmbeddingBoundaries, or a pdf/docx/pptx/xlsx extractor left every already-embedded file's vectors built by the old code indefinitely, since neither embed_sha (content-only) nor the rest of this string moved. */
export function embeddingProvenance(modelName: string = DEFAULT_MODEL): string {
  const revision = modelName === DEFAULT_MODEL ? PINNED_MODEL_REVISION.slice(0, 12) : 'unpinned'
  const kinds = [...EMBED_KIND_FINGERPRINTS].map(([kind, digest]) => `+${kind}-${digest}`).join('')
  return `${modelName}@${revision}/${backendId()}/embed-${EMBED_FINGERPRINT}${kinds}`
}

/** The chunking half of a provenance stamp, split into the global digest and the per-kind ones. A stamp written before the split carries the global digest alone and no kinds, which is exactly what {@link resetStaleChunking} keys the upgrade path on. */
function chunkStampsOf(provenance: string): { globalDigest: string; kinds: Map<string, string> } {
  const at = provenance.lastIndexOf('/embed-')
  const kinds = new Map<string, string>()
  if (at === -1) return { globalDigest: '', kinds }
  const [globalDigest = '', ...kindParts] = provenance.slice(at + '/embed-'.length).split('+')
  for (const part of kindParts) {
    const dash = part.lastIndexOf('-')
    if (dash !== -1) kinds.set(part.slice(0, dash), part.slice(dash + 1))
  }
  return { globalDigest, kinds }
}

/** Mark stale exactly the already-embedded files a chunking-half move invalidates, keeping their vectors serving until each is re-embedded, and report how many were marked. Three outcomes, in the order they are decided. A stamp carrying the pre-split whole-set digest and no kinds, read by a build whose own global digest is still SPLIT_EMBED_FINGERPRINT, is the upgrade into per-kind stamps itself: no source that produces chunk text moved between those two digests, so every stored vector already agrees with every stamp this build would write and nothing is re-embedded -- an upgrade must not bill 45 minutes of inference for a change whose entire purpose is to stop billing it. Both halves of that test are load-bearing. The stored digest alone does not expire: a database still carrying it is a user who skipped a release, which is the exact population the clause exists for, so once a later build genuinely moves the chunker the stored-only test would grandfather those vectors past the change that invalidated them, permanently and silently. Pinning the current digest too makes the clause lapse the moment EMBED_FINGERPRINT leaves the value it was written against, and the full-reset path below takes over on its own. A moved global digest means the chunker or a source every kind reaches moved, so every embedded file is marked, as before the split. Otherwise only the kinds whose digests disagree are marked: an edit to pdf_extract.ts can alter a PDF's chunk text and nothing else's. */
function resetStaleChunking(db: SqliteDatabase, stored: string, current: string): number {
  const before = chunkStampsOf(stored)
  const now = chunkStampsOf(current)
  if (before.kinds.size === 0 && before.globalDigest === PRE_KIND_EMBED_FINGERPRINT && now.globalDigest === SPLIT_EMBED_FINGERPRINT) return 0
  if (before.globalDigest !== now.globalDigest) return resetAllEmbeddings(db, true)
  const changed = new Set<string>()
  for (const kind of new Set([...before.kinds.keys(), ...now.kinds.keys()])) {
    if (before.kinds.get(kind) !== now.kinds.get(kind)) changed.add(kind)
  }
  return changed.size === 0 ? 0 : resetEmbeddingsForKinds(db, changed)
}

/** {@link resetAllEmbeddings} narrowed to the files whose extraction kind is one of `kinds`, resolved from each path the same way the extractors dispatch on it (see embedKindForPath). Vectors are always kept: a kind digest can only move when chunk text moved, never the vector space. */
function resetEmbeddingsForKinds(db: SqliteDatabase, kinds: ReadonlySet<string>): number {
  const paths = (db.prepare('SELECT DISTINCT file_path FROM chunks').pluck().all() as string[]).filter((p) => {
    const kind = embedKindForPath(p)
    return kind !== null && kinds.has(kind)
  })
  const clearEmbedSha = db.prepare(`UPDATE files SET embed_sha = NULL WHERE ${pathEqClause('path')}`)
  const tx = db.transaction(() => {
    for (const p of paths) clearEmbedSha.run(foldPath(p))
  })
  tx.immediate()
  return paths.length
}

/** Which runtime computes the vectors, at which version -- see the note above on why that is the half of the stamp that moves, and why it is keyed to major.minor. The runtime's name is in it as well as its version: the native binding and the bundled WebAssembly build (see embed_runtime.ts) get separate stamps even at the same version, because their vectors were measured bit-identical on win32-x64 only, and treating them as one space anywhere else would be an unmeasured assumption. Switching between them discards and rebuilds the vectors, which is the safe direction. For the native binding, `runtimeVersion()` answers 'unknown' if it cannot find the installed package's manifest, and two installs that both fail that read stamp the same string and are then treated as one stack. That is a real hole and a narrow one: reaching it means the runtime loaded from somewhere with no manifest above it, and every caller is already behind {@link isAvailable}, which only passes once it has loaded. */
function backendId(): string {
  return `${activeRuntime()}@${majorMinor(runtimeVersion())}`
}

/** The first two components of a version, or the whole thing when it has no second component. */
function majorMinor(version: string): string {
  const parts = version.split('.')
  return parts.length >= 2 ? `${parts[0]}.${parts[1]}` : version
}

// Memoized per connection, like _chunkVectorsUsable above and for the same reason: the answer cannot change during a connection's life (the provenance is fixed once the runtime has loaded, and the stamp is rewritten in the same call that finds it stale), so re-running the read on every embed and every search would be pure overhead on the hot path.
const _provenanceChecked = new WeakSet<SqliteDatabase>()

/** The half of a provenance stamp that decides whether its vectors can be compared with this process's query vectors: the model, its revision and the runtime, i.e. everything before the `/embed-` chunking suffix, or the whole stamp when it was written before that suffix existed. */
function vectorSpaceOf(provenance: string): string {
  const at = provenance.lastIndexOf('/embed-')
  return at === -1 ? provenance : provenance.slice(0, at)
}

/** Make sure the vectors already in this database were produced by the stack running right now. When the stored stamp matches there is nothing to do, the overwhelmingly common path. When only the chunking half moved, the stored vectors still live in the same space as the query vectors and are only cut at old chunk boundaries, so they are kept serving while the files that move are marked stale: reconcileProject enqueues each one for the worker and `token-goat index` re-embeds them. Which files those are is {@link resetStaleChunking}'s decision -- every embedded file when the global digest moved, only one document format's when a single kind's digest did. Discarding them here instead emptied semantic search in every project on the machine at once, and since embeddings.ts is itself a hashed source, any edit to this file did that. When the model, revision or runtime moved, or nothing is stored but chunks exist (vectors that predate this stamp, whose provenance is unknowable -- the upgrade path for any database written by an earlier release), every vector is discarded, because there is no way to tell which rows came from where once they are in the table and a partially-foreign index gives wrong neighbours quietly; the caller is told how to rebuild. With nothing stored and no chunks, a fresh index, the stamp is just recorded. */
export function ensureEmbeddingProvenance(db: SqliteDatabase, modelName: string = DEFAULT_MODEL): void {
  if (_provenanceChecked.has(db)) return
  reconcileEmbeddingProvenance(db, modelName)
  // Remembered only once the stamp is written. Recorded before the work, one failed write left this connection answering "already checked" for its whole life, and a long-lived worker then ranked this stack's query vectors against the previous stack's stored ones indefinitely.
  _provenanceChecked.add(db)
}

/** Whether the stamp in `db` records another build's chunking over this stack's own vector space while this build does not own the stamps, so any embed from here would be thrown away as `stale` and the files stay owed. Read-only apart from the authority ask every freshness gate already makes, so a caller asks it before cutting a text or loading the model; upsertChunks asks the same question again under its write lock. A stamp that cannot be read answers false, leaving that decision to the write path. */
export function chunkingOwnedByAnotherBuild(db: SqliteDatabase, modelName: string = DEFAULT_MODEL): boolean {
  try {
    const stored = db.prepare('SELECT provenance FROM embedding_provenance WHERE id = 1').pluck().get() as string | undefined
    if (stored === undefined) return false
    const current = embeddingProvenance(modelName)
    return stored !== current && vectorSpaceOf(stored) === vectorSpaceOf(current) && !holdsStampAuthority(db)
  } catch {
    return false
  }
}

/** The read-and-reset behind {@link ensureEmbeddingProvenance}, without its per-connection memo, so an upsert can re-read the stamp under its own write lock. */
function reconcileEmbeddingProvenance(db: SqliteDatabase, modelName: string = DEFAULT_MODEL): { chunkingIsAnotherBuilds: boolean } {
  const current = embeddingProvenance(modelName)
  const stored = db.prepare('SELECT provenance FROM embedding_provenance WHERE id = 1').pluck().get() as
    | string
    | undefined
  if (stored === current) return { chunkingIsAnotherBuilds: false }

  const keepVectors = stored !== undefined && vectorSpaceOf(stored) === vectorSpaceOf(current)
  // A chunking-only difference recorded by a newer build is that build's to keep: re-marking its files stale from here made two builds on one database take turns re-embedding everything. See stamp_authority.ts. The caller of an embed must then write no vectors either: they would be cut at this build's boundaries and stamped as current by the build that cleared them.
  if (keepVectors && !holdsStampAuthority(db)) return { chunkingIsAnotherBuilds: true }
  // The reset and the stamp commit together or not at all: a failure between them (SQLITE_BUSY past busy_timeout is the ordinary one, with the worker, the hooks and the CLI all writing this database) would otherwise discard vectors under a stamp that still names the old stack. The helpers' own transactions nest inside this one as savepoints.
  const cleared = db
    .transaction(() => {
      const count = stored !== undefined && keepVectors ? resetStaleChunking(db, stored, current) : resetAllEmbeddings(db, false)
      // Whatever vectors stay serving after a stamp move were made by the older stack, so no file's vectors may be reused for new text until its next upsert records the present stack again.
      if (vectorOriginTableExists(db)) db.prepare('DELETE FROM embedding_vector_origin').run()
      db.prepare(
        'INSERT INTO embedding_provenance (id, provenance) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET provenance = excluded.provenance',
      ).run(current)
      return count
    })
    .immediate()
  if (cleared > 0 && !keepVectors) {
    console.warn(
      `Embedding stack changed (${stored ?? 'unrecorded'} -> ${current}); discarded ${cleared} ` +
        `file${cleared === 1 ? '' : 's'} worth of vectors because they no longer reliably describe this file's current chunks. ` +
        'Run `token-goat index` to rebuild them.',
    )
  }
  return { chunkingIsAnotherBuilds: false }
}

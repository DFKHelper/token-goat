import * as fs from 'node:fs';
import * as path from 'node:path';
import { chunkVectorsTableExists } from '../chunk_vectors.js';
import { getReadDb } from '../db.js';
import { globalDbPath } from '../constants.js';
import { DEFAULT_MODEL, DEFAULT_DISTANCE_THRESHOLD } from '../embeddings.js'
import { searchSemantic } from '../semantic_query.js';
import { currentChunkRange, mergeNearbyHits } from '../semantic_merge.js';
import { checkSemanticReadiness, foregroundDownloadDeferred, modelDownloadHeld, WARM_COMMAND } from '../embed_preflight.js';
import { getOwnProjectFileEntries } from '../index_reader.js';
import { searchSymbolsFtsByKind } from './symbol_fts.js';
import { projectPathIsConsultable } from '../bridges/project_scope_guard.js';
import { fileIsGone, readFileText, sinkGoneRows } from '../read_commands.js';
import { collapseIdenticalCopies, fuseChannelHits, MAX_COPY_PATHS } from './rrf.js';
import { keepAllowedRows, noteUnsearchedDenied, readDenialJudge, ReadDeniedError } from '../read_deny.js';
import { countNoun } from '../util.js';
import { bodyFromDeclaration } from '../read_suggest.js';
import { pathPriorityWeight } from './path_weight.js';
import { loadConfig } from '../config.js';
import { resolveProjectRoot } from '../project.js';
import { EMBED_COVERAGE_WARN_FRACTION, getEmbeddingCoverage } from '../index_health.js';
import { redactReadText } from '../fence_cap.js';
import { sourceLines } from '../source_lines.js';
import { indexedSourceText } from '../indexed_source.js';
import { snippetAround } from '../snippet_window.js';
import { assessDenseRelevance, floorEmptiedPhrase, weakMatchPhrase } from '../semantic_relevance.js';
import type { SymbolEntry } from '../parser_types.js';
import { ALL_CHANNELS, type ChannelHit, type FusedSearchResult, type SearchChannel, type SearchExecutionSummary, type SearchLowConfidence, type SearchOptions } from './types.js';

const MAX_TEXT_SCAN_BYTES = 64 * 1024 * 1024;
const MAX_TEXT_CACHE_ESTIMATED_BYTES = 2 * MAX_TEXT_SCAN_BYTES;
const TEXT_CACHE_ENTRY_OVERHEAD_BYTES = 64;

/** Text read during one search request, with the size and mtime it was read at; a hit is served only while both still match the file. */
export type TextSearchCache = Map<string, { content: string; size: number; mtimeMs: number }>;

const textSearchCacheSizes = new WeakMap<TextSearchCache, number>();

interface SearchExecutionContext {
  readonly textCache?: TextSearchCache;
}

/** A symbol hit's preview: its docstring, else the first 140 characters of its body from the declaration on, so a decorated symbol previews as `def area(...)` rather than `@property`. */
export function symbolPreview(sym: { name: string; docstring?: string | null; body?: string | null }): string {
  if (sym.docstring) return redactReadText(sym.docstring);
  return sym.body ? bodyFromDeclaration(redactReadText(sym.body)).slice(0, 140).trim() : `Symbol: ${sym.name}`;
}

/** A text hit's preview: a window of its line around the match, sized to fit the terminal's 120-character preview, so a match past the line's opening columns is still in what gets printed. */
function matchPreview(line: string, lowerQuery: string): string {
  const text = line.trim();
  return snippetAround(text, Math.max(0, text.toLowerCase().indexOf(lowerQuery)), 114);
}

// limit: the cache key is size and mtime, not a hash of the bytes, so a same-size edit inside one mtime tick is served from cache. revisit-when: the cache keys on a content hash.
function cacheTextIfWithinBudget(cache: TextSearchCache, filePath: string, content: string, stat: { size: number; mtimeMs: number }): void {
  const estimatedBytes = 2 * (filePath.length + content.length) + TEXT_CACHE_ENTRY_OVERHEAD_BYTES;
  const cachedBytes = textSearchCacheSizes.get(cache) ?? 0;
  if (cachedBytes + estimatedBytes > MAX_TEXT_CACHE_ESTIMATED_BYTES) return;
  cache.set(filePath, { content, size: stat.size, mtimeMs: stat.mtimeMs });
  textSearchCacheSizes.set(cache, cachedBytes + estimatedBytes);
}

/** Searches symbols via Full-Text Search and symbol queries. */
// limit: the candidates past this many denied, gone or folded-away equal rows are not reached before the cut. revisit-when: a live hit is missing behind more denied, gone or equal rows than this.
const CHANNEL_CANDIDATE_OVERFETCH = 500;

/** A channel's rows to show: denied rows dropped silently first, gone rows sunk below live ones, then cut to `limit`. */
function rowsToShow<T extends { filePath: string }>(candidates: readonly T[], limit: number): T[] {
  return sinkGoneRows(keepAllowedRows(candidates, (row) => row.filePath), (row) => row.filePath).slice(0, limit);
}

/** The symbol rows to show: denied rows dropped and gone rows sunk as in {@link rowsToShow}, then equal definitions (same name and preview, other file) folded onto the first before the cut to `limit`, so a name defined forty times does not fill the page. Holds at most `limit` rows, and each row's copy list is bounded by MAX_COPY_PATHS. */
function symbolHitsToShow(candidates: readonly SymbolEntry[], limit: number): ChannelHit[] {
  const live = sinkGoneRows(keepAllowedRows(candidates, (row) => row.filePath), (row) => row.filePath);
  const slots: Array<{ sym: SymbolEntry; preview: string; paths: string[]; count: number; files: Set<string> }> = [];
  const slotOfKey = new Map<string, (typeof slots)[number]>();
  for (const sym of live) {
    const preview = symbolPreview(sym);
    const key = `${sym.name}\u0000${preview}`;
    const slot = preview === '' ? undefined : slotOfKey.get(key);
    if (slot !== undefined && slot.sym.filePath !== sym.filePath) {
      if (!slot.files.has(sym.filePath)) {
        slot.files.add(sym.filePath);
        slot.count++;
        if (slot.paths.length < MAX_COPY_PATHS) slot.paths.push(sym.filePath);
      }
      continue;
    }
    if (slots.length >= limit) continue;
    const added = { sym, preview, paths: [], count: 0, files: new Set<string>() };
    slots.push(added);
    if (preview !== '' && slot === undefined) slotOfKey.set(key, added);
  }
  return slots.map((s, idx) => ({
    channel: 'symbol' as SearchChannel,
    filePath: s.sym.filePath,
    name: s.sym.name,
    kind: s.sym.kind,
    lineStart: s.sym.lineStart,
    lineEnd: s.sym.lineEnd,
    preview: s.preview,
    rank: idx + 1,
    ...(s.count > 0 ? { copyPaths: s.paths, copyCount: s.count } : {}),
  }));
}

async function searchSymbolChannel(query: string, limit: number, rootDir?: string): Promise<{ hits: ChannelHit[]; degradedReason?: string }> {
  try {
    return { hits: symbolHitsToShow(searchSymbolsFtsByKind(query, limit + CHANNEL_CANDIDATE_OVERFETCH, globalDbPath(), rootDir, { notEquals: 'heading' }), limit) };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return { hits: [], degradedReason: msg };
  }
}

/** Searches document and code section headings. */
async function searchHeadingChannel(query: string, limit: number, rootDir?: string): Promise<{ hits: ChannelHit[]; degradedReason?: string }> {
  try {
    const hits = rowsToShow(searchSymbolsFtsByKind(query, limit + CHANNEL_CANDIDATE_OVERFETCH, globalDbPath(), rootDir, { equals: 'heading' }), limit);
    return {
      hits: hits.map((sym, idx) => ({
        channel: 'heading' as SearchChannel,
        filePath: sym.filePath,
        name: sym.name,
        kind: 'heading',
        lineStart: sym.lineStart,
        lineEnd: sym.lineEnd,
        preview: sym.name,
        rank: idx + 1,
      })),
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return { hits: [], degradedReason: msg };
  }
}

/** The previews of a words-apart file's best lines, from a fresh read redacted whole; a line the file no longer holds a query word on, or a file that changed or vanished, gives no preview. */
function apartPreviews(filePath: string, indexes: readonly number[], queryWords: readonly string[]): Array<{ line: number; preview: string }> {
  try {
    const fresh = readFileText(filePath);
    if (fresh === null) return [];
    const stored = sourceLines(fresh);
    const shown = sourceLines(redactReadText(fresh));
    const out: Array<{ line: number; preview: string }> = [];
    for (const index of indexes) {
      const word = queryWords.find((q) => (stored[index] ?? '').toLowerCase().includes(q));
      if (word !== undefined) out.push({ line: index + 1, preview: matchPreview(shown[index] ?? '', word) });
    }
    return out;
  } catch {
    // A file that changed or vanished since the scan is left out of the page, never an error.
    return [];
  }
}

/** Searches textual file contents in parallel with resource bounding. */
export async function searchTextChannel(query: string, limit: number, rootDir?: string, textCache?: TextSearchCache, scanBudgetBytes: number = MAX_TEXT_SCAN_BYTES): Promise<{ hits: ChannelHit[]; degradedReason?: string; note?: string }> {
  await Promise.resolve();
  try {
    const fileEntries = getOwnProjectFileEntries(rootDir ?? process.cwd());
    const lowerQuery = query.toLowerCase();
    // Counted over every project file before any budget or query applies, so the line is the same whatever the query and never names a file. The one pass that asks the path, existence and Read rules: the scan below visits only the files it kept, and asks the Read rule again just before each read.
    const keptFiles: Array<{ filePath: string }> = [];
    let deniedCount = 0;
    const firstPassDenial = readDenialJudge();
    for (const file of fileEntries.values()) {
      if (!projectPathIsConsultable(file.filePath, rootDir ?? process.cwd()) || !fs.existsSync(file.filePath)) continue;
      if (firstPassDenial(file.filePath) !== null) deniedCount++;
      else keptFiles.push(file);
    }
    noteUnsearchedDenied(deniedCount);
    let totalBytesScanned = 0;
    let filesScanned = 0;
    let visited = 0;
    let unreadableCount = 0;
    const overBudgetFiles: string[] = [];
    let capped = false;
    // A byte budget, not a file count: a count of 300 stopped this repo's scan at src/ while its 1,874 indexed files came to 22.8 MB, read in under 200 ms.
    const PER_FILE_HITS = 3;
    const matched: Array<{ lines: Array<{ line: number; preview: string }>; count: number; filePath: string; copied: Set<string>; pending?: () => Array<{ line: number; preview: string }> }> = [];
    // Several words: the files holding every word, noted in the same read and used only when no file holds the whole phrase. Empty for one word, which adds no work to its scan.
    const queryWords = [...new Set(lowerQuery.split(/\s+/).filter((w) => w !== ''))];
    const apartFiles: typeof matched = [];

    const scanPassDenial = readDenialJudge();
    for (const file of keptFiles) {
      if (totalBytesScanned >= scanBudgetBytes) {
        capped = true;
        break;
      }
      if (++visited % 50 === 0) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      const fullPath = file.filePath;
      try {
        // Before the budget check: a refused file is never read, so it is never named as skipped for size either; its count is said above. Asked again here because a rule can change between the two passes.
        if (scanPassDenial(fullPath) !== null) continue;
        if (!fs.existsSync(fullPath)) continue;
        const stat = fs.statSync(fullPath);
        if (totalBytesScanned + stat.size > scanBudgetBytes) {
          overBudgetFiles.push(fullPath);
          continue;
        }
        filesScanned++;
        totalBytesScanned += stat.size;

        // Through the reader seam, not a plain utf-8 read: the matching line is printed as the preview, so a dotenv value has to come back masked the way `read` shows it, and a UTF-16 file has to be decoded before a query can match it.
        const cached = textCache?.get(fullPath);
        let content: string | null;
        if (cached !== undefined && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
          content = cached.content;
        } else {
          content = readFileText(fullPath);
          if (content !== null && textCache) cacheTextIfWithinBudget(textCache, fullPath, content, stat);
        }
        if (content === null) {
          unreadableCount++;
          continue;
        }
        const lines = sourceLines(content);
        const found: { lines: Array<{ line: number; preview: string }>; count: number; filePath: string; copied: Set<string> } = { lines: [], count: 0, filePath: fullPath, copied: new Set() };
        // Matched on the text as stored, previewed from the text redacted whole, so the window cut around a match never splits a secret and a query naming one still finds its line.
        let shownLines: string[] | null = null;
        const wordsSeen = new Set<string>();
        const wordLines: Array<{ index: number; words: number }> = [];
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          if (line && queryWords.length > 1 && found.count === 0) {
            const lower = line.toLowerCase();
            const here = queryWords.filter((w) => lower.includes(w));
            for (const w of here) wordsSeen.add(w);
            if (here.length > 0) wordLines.push({ index: i, words: here.length });
          }
          if (line && line.toLowerCase().includes(lowerQuery)) {
            found.count++;
            if (found.lines.length < PER_FILE_HITS) {
              shownLines ??= sourceLines(redactReadText(content));
              found.lines.push({ line: i + 1, preview: matchPreview(shownLines[i] ?? '', lowerQuery) });
            }
          }
        }
        if (found.count > 0) matched.push(found);
        else if (queryWords.length > 1 && wordsSeen.size === queryWords.length) {
          // The lines with most words first, earlier lines first among equals.
          const best = wordLines.sort((a, b) => b.words - a.words || a.index - b.index).slice(0, PER_FILE_HITS);
          const bestIndexes = best.map((w) => w.index);
          apartFiles.push({ lines: [], count: (best[0]?.words ?? 0) * 1_000_000 + wordLines.length, filePath: fullPath, copied: new Set<string>(), pending: () => apartPreviews(fullPath, bestIndexes, queryWords) });
        }
      } catch (err: unknown) {
        // A denied file is left out and counted above; a refusal raised here is not a read error.
        if (!(err instanceof ReadDeniedError)) unreadableCount++;
      }
    }

    // Every file is scanned before any hit is kept, then the files that mention the query most go first and each gives one line per round: stopping at the first `limit` matching lines handed every slot to whatever sorted first, so a changelog or a docs folder that mentions a name often could crowd out the file that defines it.
    const apart = matched.length === 0 && apartFiles.length > 0;
    if (apart) matched.push(...apartFiles);
    matched.sort((a, b) => b.count - a.count);
    // A line already taken from another file is a copy: it is counted on that row and takes no slot, so the page fills with different lines. At most `limit` previews and MAX_COPY_PATHS paths each are held, however many files match.
    const hits: ChannelHit[] = [];
    const copiesOfHit = new Map<ChannelHit, { paths: string[]; count: number }>();
    const hitByPreview = new Map<string, ChannelHit>();
    for (let round = 0; round < PER_FILE_HITS; round++) {
      for (const file of matched) {
        if (file.pending !== undefined) {
          // Redacted only for a file that can still reach the page, after the fold above has the earlier lines.
          if (hits.length >= limit) continue;
          file.lines = file.pending();
          delete file.pending;
        }
        const hit = file.lines[round];
        if (!hit) continue;
        const earlier = hitByPreview.get(hit.preview);
        if (earlier !== undefined && earlier.filePath !== file.filePath) {
          // A file is one copy of a line however many of its rounds hold it: counted and listed once.
          if (file.copied.has(hit.preview)) continue;
          file.copied.add(hit.preview);
          const copies = copiesOfHit.get(earlier) ?? { paths: [], count: 0 };
          copies.count++;
          if (copies.paths.length < MAX_COPY_PATHS) copies.paths.push(file.filePath);
          copiesOfHit.set(earlier, copies);
          continue;
        }
        if (hits.length >= limit) continue;
        const added: ChannelHit = { channel: 'text' as SearchChannel, filePath: file.filePath, lineStart: hit.line, lineEnd: hit.line, preview: hit.preview, rank: hits.length + 1 };
        hits.push(added);
        if (earlier === undefined) hitByPreview.set(hit.preview, added);
      }
    }
    for (const [i, hit] of hits.entries()) {
      const copies = copiesOfHit.get(hit);
      if (copies !== undefined) hits[i] = { ...hit, copyPaths: copies.paths, copyCount: copies.count };
    }

    const degradedParts: string[] = [];
    if (capped) {
      degradedParts.push(`Scanned ${filesScanned} files (${Math.round(totalBytesScanned / 1024)} KB, capped)`);
    }
    if (overBudgetFiles.length > 0) {
      const named = overBudgetFiles.slice(0, 3).map((f) => path.basename(f)).join(', ');
      degradedParts.push(`${countNoun(overBudgetFiles.length, 'file')} skipped, larger than the scan budget left (${named})`);
    }
    if (unreadableCount > 0) {
      degradedParts.push(`${unreadableCount} files skipped due to read errors`);
    }

    return {
      hits,
      ...(degradedParts.length > 0 ? { degradedReason: degradedParts.join('; ') } : {}),
      ...(apart && hits.length > 0 ? { note: 'matched the words apart from each other, no line holds them as one phrase' } : {}),
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return { hits: [], degradedReason: msg };
  }
}

/** Says how much of the project the vectors cover, so a page drawn from part of it does not read as the whole answer; a failed count says nothing. */
function embeddingCoverageNote(rootDir: string | undefined): string | undefined {
  try {
    const { indexedFiles, embeddedFiles } = getEmbeddingCoverage(globalDbPath(), rootDir);
    if (indexedFiles > 0 && embeddedFiles / indexedFiles < EMBED_COVERAGE_WARN_FRACTION) {
      return `only ${embeddedFiles} of ${countNoun(indexedFiles, 'indexed file')} have embeddings, so these hits cover part of the project; run \`token-goat doctor\` for why`;
    }
  } catch {
    // Coverage is a diagnostic aid, never a reason to fail a search that otherwise works.
  }
  return undefined;
}

/** Searches dense embeddings and semantic vectors, through the same relevance floor and weak-match label `semantic` applies, so a configured `semantic.max_distance` narrows both and a page of nearest-neighbour noise says so in both. */
async function searchSemanticChannel(query: string, limit: number, rootDir?: string): Promise<{ hits: ChannelHit[]; degradedReason?: string; note?: string; lowConfidence?: SearchLowConfidence }> {
  try {
    // An unreadable database leaves the state unknown, and the preflight then answers as it did before.
    let vectorsLoaded: boolean | undefined;
    try {
      // No index file yet means no table to judge: getReadDb answers a missing file with an empty in-memory index that never has one, which would read as an extension that failed to load.
      vectorsLoaded = fs.existsSync(globalDbPath()) ? chunkVectorsTableExists(getReadDb(globalDbPath())) : undefined;
    } catch {
      vectorsLoaded = undefined;
    }
    const preflight = await checkSemanticReadiness({ ...(rootDir !== undefined ? { projectRoot: rootDir } : {}), ...(vectorsLoaded !== undefined ? { vectorsLoaded } : {}) });
    if (preflight.status !== 'ready') {
      return { hits: [], degradedReason: `Semantic indexing not ready: ${preflight.summary}` };
    }
    // A held or proxy-bypassing download is not made here: searchSemantic would try it in this process, fail, and record a hold, so the channel says why it is off and the worker does the download.
    if (foregroundDownloadDeferred()) {
      return {
        hits: [],
        degradedReason: modelDownloadHeld()
          ? `Matching on meaning is on hold: the embedding model download is held by offline mode or a recent failure; run \`${WARM_COMMAND}\` to try it now`
          : `Matching on meaning waits for the background worker: this process would go around the proxy in HTTPS_PROXY to download the embedding model, so the worker downloads it instead; run \`${WARM_COMMAND}\` to download it now`,
      };
    }
    const db = getReadDb(globalDbPath());
    const relevance = assessDenseRelevance(await searchSemantic(db, query, limit * 2, DEFAULT_MODEL, DEFAULT_DISTANCE_THRESHOLD, rootDir));
    // A chunk whose text no longer matches the file moves to its new lines, or is left out: its stored line numbers would point at other text.
    const diskLines = new Map<string, readonly string[] | null>();
    const linesOf = (p: string): readonly string[] | null => {
      if (!diskLines.has(p)) {
        try {
          const text = readFileText(p);
          diskLines.set(p, text === null ? null : sourceLines(indexedSourceText(p, text)));
        } catch (err) {
          if (!(err instanceof ReadDeniedError)) throw err;
          diskLines.set(p, null);
        }
      }
      return diskLines.get(p) ?? null;
    };
    const current = relevance.kept.flatMap((h) => {
      const range = currentChunkRange(h, linesOf(h.filePath));
      return range === null ? [] : [range === h ? h : { ...h, startLine: range.startLine, endLine: range.endLine }];
    });
    const merged = mergeNearbyHits(current);
    const floorEmptied = floorEmptiedPhrase(relevance);
    const weakPhrase = weakMatchPhrase(relevance);
    const relevanceNote = floorEmptied !== null
      ? `found ${floorEmptied}; raise semantic.max_distance to see weaker matches`
      : weakPhrase !== null ? `found nothing close (${weakPhrase}); its hits may be unrelated` : undefined;
    const note = [relevanceNote, embeddingCoverageNote(rootDir)].filter((n): n is string => n !== undefined).join('; ') || undefined;

    const hits = merged.slice(0, limit).map((hit, idx) => ({
      channel: 'semantic' as SearchChannel,
      filePath: hit.filePath,
      kind: hit.kind,
      lineStart: hit.startLine,
      lineEnd: hit.endLine,
      preview: hit.text ? redactReadText(hit.text).slice(0, 140).trim() : `Match in ${hit.filePath}`,
      rawScore: hit.distance,
      rank: idx + 1,
    }));
    return {
      hits,
      ...(note !== undefined ? { note } : {}),
      ...(relevance.weakClosestDistance !== null ? { lowConfidence: { closestDistance: relevance.weakClosestDistance, threshold: relevance.weakDistance } } : {}),
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return { hits: [], degradedReason: msg };
  }
}

/** Executes multi-angle searches concurrently across all requested channels. */
export async function executeParallelSearch(options: SearchOptions, context: SearchExecutionContext = {}): Promise<SearchExecutionSummary> {
  const startTime = Date.now();
  const query = options.query.trim().slice(0, 500);
  const limit = options.limit ?? 15;
  // The whole project, not the folder the command runs in: a sibling package holds matches too.
  const projectRoot = options.projectRoot ?? resolveProjectRoot({ project: process.cwd() });

  if (options.limit === 0) {
    return {
      query,
      durationMs: 0,
      totalHits: 0,
      activeChannels: [],
      channelCounts: { symbol: 0, heading: 0, text: 0, semantic: 0 },
      results: [],
    };
  }

  const requestedChannels = options.channels && options.channels.length > 0
    ? options.channels.filter((ch) => ALL_CHANNELS.includes(ch))
    : ALL_CHANNELS;

  const channelPromises: Array<Promise<{ channel: SearchChannel; hits: ChannelHit[]; degradedReason?: string; note?: string; lowConfidence?: SearchLowConfidence }>> = [];

  for (const ch of requestedChannels) {
    if (ch === 'symbol') {
      channelPromises.push(
        searchSymbolChannel(query, limit, projectRoot)
          .then((res) => ({
            channel: ch,
            hits: res.hits,
            ...(res.degradedReason !== undefined ? { degradedReason: res.degradedReason } : {}),
          }))
          .catch((err: unknown) => ({ channel: ch, hits: [], degradedReason: String(err) })),
      );
    } else if (ch === 'heading') {
      channelPromises.push(
        searchHeadingChannel(query, limit, projectRoot)
          .then((res) => ({
            channel: ch,
            hits: res.hits,
            ...(res.degradedReason !== undefined ? { degradedReason: res.degradedReason } : {}),
          }))
          .catch((err: unknown) => ({ channel: ch, hits: [], degradedReason: String(err) })),
      );
    } else if (ch === 'text') {
      channelPromises.push(
        searchTextChannel(query, limit, projectRoot, context.textCache)
          .then((res) => ({
            channel: ch,
            hits: res.hits,
            ...(res.degradedReason !== undefined ? { degradedReason: res.degradedReason } : {}),
            ...(res.note !== undefined ? { note: res.note } : {}),
          }))
          .catch((err: unknown) => ({ channel: ch, hits: [], degradedReason: String(err) })),
      );
    } else if (ch === 'semantic') {
      channelPromises.push(
        searchSemanticChannel(query, limit, projectRoot)
          .then((res) => ({
            channel: ch,
            hits: res.hits,
            ...(res.degradedReason !== undefined ? { degradedReason: res.degradedReason } : {}),
            ...(res.note !== undefined ? { note: res.note } : {}),
            ...(res.lowConfidence !== undefined ? { lowConfidence: res.lowConfidence } : {}),
          }))
          .catch((err: unknown) => ({ channel: ch, hits: [], degradedReason: String(err) })),
      );
    }
  }

  const settled = await Promise.allSettled(channelPromises);
  const channelHitsMap = new Map<SearchChannel, ChannelHit[]>();
  const degradedChannels: Array<{ channel: SearchChannel; reason: string }> = [];
  const notes: Array<{ channel: SearchChannel; note: string }> = [];
  let lowConfidence: SearchLowConfidence | undefined;

  for (const res of settled) {
    if (res.status === 'fulfilled') {
      const { channel, hits, degradedReason, note, lowConfidence: channelLowConfidence } = res.value;
      // Every channel's preview is file text, so one filter here covers all four channels. Silent: a free-text match must not print a line, so no channel names a denied file.
      channelHitsMap.set(channel, keepAllowedRows(hits, (h) => h.filePath));
      if (degradedReason) {
        degradedChannels.push({ channel, reason: degradedReason });
      }
      if (note !== undefined) notes.push({ channel, note });
      if (channelLowConfidence !== undefined) lowConfidence = channelLowConfidence;
    }
  }

  const semanticConfig = loadConfig().semantic;
  // Fused without the limit so a row whose file is gone can be sunk below every live one before the cut, the order refs pages in: see sinkGoneRows. Identical copies collapse only after the sink, so the copy kept is the first live one and a gone row never absorbs it.
  const fused = fuseChannelHits(channelHitsMap, {
    limit: Number.MAX_SAFE_INTEGER,
    collapseCopies: false,
    weightOf: (p) => pathPriorityWeight(p, semanticConfig),
    ...(options.minScore !== undefined ? { minScore: options.minScore } : {}),
  });

  const collapsed = collapseIdenticalCopies(sinkGoneRows(fused, (r) => r.filePath));
  // A channel that came back with a full page may hold more behind it, so it counts as cut even when the merged list fits.
  const truncated = collapsed.length > limit || [...channelHitsMap.values()].some((hits) => hits.length >= limit);
  const fusedResults: FusedSearchResult[] = collapsed
    .slice(0, limit)
    .map((r) => (fileIsGone(r.filePath) ? { ...r, deleted: true as const } : r));
  // Counted over what is shown: a channel's own hit count includes hits the limit cut, which overstated what the header's channels contributed.
  const channelCounts: Record<SearchChannel, number> = { symbol: 0, heading: 0, text: 0, semantic: 0 };
  for (const r of fusedResults) for (const c of r.channels) channelCounts[c] += 1;

  const durationMs = Date.now() - startTime;

  return {
    query,
    durationMs,
    totalHits: fusedResults.length,
    activeChannels: requestedChannels,
    channelCounts,
    ...(degradedChannels.length > 0 ? { degradedChannels } : {}),
    ...(notes.length > 0 ? { notes } : {}),
    ...(lowConfidence !== undefined ? { lowConfidence } : {}),
    ...(truncated ? { truncated } : {}),
    results: fusedResults,
  };
}

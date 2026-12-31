import { nearSymbolNames } from '../read_suggest.js';
import { executeParallelSearch, type TextSearchCache } from './parallel_search.js';
import { ALL_CHANNELS, type FusedSearchResult, type SearchChannel, type SearchExecutionSummary, type SearchOptions } from './types.js';
import { displaySafeJson, displaySafeText } from '../paths.js';
import { redactReadJson, redactReadText } from '../fence_cap.js';
import { DELETED_TAG, warnIfFilesStale } from '../read_commands.js';
import { resolveProjectConfinement } from '../read_spec.js';
import { globalDbPath } from '../constants.js';
import { indexCoverageLine } from '../index_health.js';
import { resolveProjectRoot } from '../project.js';
import { indexedFilesNamed } from '../indexed_file_names.js';
import { keepAllowedRows } from '../read_deny.js';
import { canQuoteArg, echoedValue, fencedCommand, quotedArg, stripUnsafeSuggestions } from '../hint_suggestion_guard.js'

/** The default `--limit` of `token-goat search`, as src/cli.ts applies it: a rerun prints `--limit` only when the page's search used another. */
const DEFAULT_SEARCH_LIMIT = 20;
const TEXT_SHOWN_COPY_PATHS = 3;

/** A weak semantic-only page shows this many hits before it names the one command that lists the rest. limit: three hits unless --channels is named, and --limit does not raise it. revisit-when: a reported weak page hides a hit the user needed, found by a rerun at rank four or lower. */
const WEAK_PAGE_SHOWN_HITS = 3;

/** The flags of the search that printed a page, which its rerun command repeats so it lists the same hits. */
interface WeakPageRerun {
  readonly limit?: number | undefined;
  readonly projectRoot?: string | undefined;
  readonly minScore?: number | undefined;
}

/** Formats one fused result as its location line, naming the channels that agreed on it, and a one-line preview. The fusion score stays in `--json`: it orders the list but tells a reader nothing the order does not. */
export function formatTerminalHit(hit: FusedSearchResult, rank: number): string {
  const wide = hit.lineStart !== hit.lineEnd;
  const showMatch = hit.matchLine !== undefined && wide;
  const lineRange = showMatch ? `:${hit.matchLine}` : wide ? `:${hit.lineStart}-${hit.lineEnd}` : `:${hit.lineStart}`;
  const loc = `${displaySafeText(hit.filePath)}${lineRange}`;
  const spanInfo = showMatch ? `${hit.lineStart}-${hit.lineEnd}` : '';
  const symInfo = hit.name ? ` (${displaySafeText(hit.name)}${hit.kind ? ` · ${displaySafeText(hit.kind)}` : ''}${spanInfo ? ` ${spanInfo}` : ''})` : spanInfo ? ` (${spanInfo})` : '';

  const lines = [`${rank}. ${loc}${symInfo} ${hit.channels.join('+')}${hit.deleted === true ? `  ${DELETED_TAG}` : ''}`];

  // A one-line hit shows its text match too: the fused preview is the longest of its channels' previews, and a semantic chunk's opening outlengths a line windowed on the match.
  const shownPreview = hit.matchPreview && (showMatch || hit.matchLine === hit.lineStart) ? hit.matchPreview : hit.preview;
  if (shownPreview) {
    const cleanPreview = displaySafeText(redactReadText(shownPreview).replace(/\r?\n/g, ' ').slice(0, 120)).trim();
    if (cleanPreview) lines.push(`   ${cleanPreview}`);
  }

  // Text shows a few collapsed copies; --json lists them all.
  if (hit.copyPaths !== undefined && hit.copyPaths.length > 0) {
    const shownCopies = hit.copyPaths.slice(0, TEXT_SHOWN_COPY_PATHS).map((copy) => displaySafeText(copy));
    const hidden = hit.copyPaths.length - shownCopies.length;
    lines.push(`   also in ${shownCopies.join(', ')}${hidden > 0 ? ` and ${hidden} more` : ''}`);
  }

  return lines.join('\n');
}

/** The path labels a text search prints (hit locations, shown copies, named files), passed to the outer redaction so strict mode leaves them readable. */
function searchPathLabels(summary: SearchExecutionSummary, fileNames: readonly string[]): string[] {
  return [...summary.results.flatMap((hit) => [hit.filePath, ...(hit.copyPaths ?? []).slice(0, TEXT_SHOWN_COPY_PATHS)]), ...fileNames].map((p) => displaySafeText(p));
}

/** Whether the summary is a weak semantic-only page: the semantic channel's best hit is above its weak distance and no other channel found anything. */
function isWeakSemanticPage(summary: SearchExecutionSummary): boolean {
  return summary.lowConfidence !== undefined && ALL_CHANNELS.every((c) => c === 'semantic' || summary.channelCounts[c] === 0);
}

/** The line standing in for the hits a weak page hides: the command that lists them when its query quotes and shows as typed, else the flag to add by hand. */
function hiddenWeakHitsLine(query: string, hidden: number, rerun: WeakPageRerun): string {
  const more = `${hidden} more weak semantic hit${hidden === 1 ? '' : 's'} not shown`;
  const byHand = `(${more}; rerun with -c semantic to list them)`;
  const projectRoot = rerun.projectRoot;
  if (!canQuoteArg(query) || displaySafeText(query) !== query) return byHand;
  if (projectRoot !== undefined && !canQuoteArg(projectRoot)) return byHand;
  const flags = [
    ...(rerun.limit !== undefined && rerun.limit !== DEFAULT_SEARCH_LIMIT ? [`--limit ${rerun.limit}`] : []),
    ...(projectRoot !== undefined ? [`--project ${quotedArg(projectRoot)}`] : []),
    ...(rerun.minScore !== undefined ? [`--min-score ${rerun.minScore}`] : []),
  ];
  const line = `(${more} -- ${fencedCommand(['token-goat search', quotedArg(query), ...flags, '-c semantic'].join(' '))} lists them)`;
  return stripUnsafeSuggestions(line) === line ? line : byHand;
}

/** Renders a search summary as terminal text: one header line with the per-channel counts, any degraded-channel and relevance notes, then each hit on consecutive lines. A weak semantic-only page with no channels named shows its first hits and one line for the rest. */
export function formatSearchText(summary: SearchExecutionSummary, explicitChannels = false, rerun: WeakPageRerun = {}): string {
  const notes = [
    ...(summary.degradedChannels ?? []).map((d) => `\n(note: ${d.channel} channel degraded: ${displaySafeText(d.reason)})`),
    ...(summary.notes ?? []).map((n) => `\n(note: ${n.channel} channel ${displaySafeText(n.note)})`),
  ].join('');

  if (summary.totalHits === 0) {
    return `No results found across active channels [${summary.activeChannels.join(', ')}] for: ${echoedValue(summary.query)} (${summary.durationMs}ms)${notes}`;
  }

  const counts = Object.entries(summary.channelCounts).map(([c, n]) => `${c}:${n}`).join(', ');
  const header = `${summary.totalHits} result${summary.totalHits === 1 ? '' : 's'} for ${echoedValue(summary.query)} in ${summary.durationMs}ms [${counts}]${notes}`;
  const capped = !explicitChannels && isWeakSemanticPage(summary) && summary.results.length > WEAK_PAGE_SHOWN_HITS;
  const shown = capped ? summary.results.slice(0, WEAK_PAGE_SHOWN_HITS) : summary.results;
  const lines = [header, ...shown.map((hit, idx) => formatTerminalHit(hit, idx + 1))];
  if (capped) lines.push(hiddenWeakHitsLine(summary.query, summary.results.length - WEAK_PAGE_SHOWN_HITS, rerun));
  if (summary.truncated === true && !capped) lines.push('(a search reached its limit, so more results may match; raise it with --limit <n>)');
  return lines.join('\n');
}

/** At most this many near-word retries follow one search miss, so a miss never fans out into a search per candidate. */
export const NEAR_RETRY = { max: 3 } as const;

/** The channels a near-word retry searches when the user named none: semantic is the costly one, and it maps a conceptual query onto unrelated names. */
const NEAR_RETRY_CHANNELS: ReadonlyArray<SearchChannel> = ['symbol', 'heading', 'text'];

export interface NearRetryOutcome {
  summary: SearchExecutionSummary;
  /** The query as typed, when a near-word name answered the miss; null when the first search hit or no retry hit. */
  answeredFrom: string | null;
  retries: number;
}

/** Runs the search and, on a miss, retries the near-word names {@link nearSymbolNames} ranks, stopping at the first that hits. */
export async function searchWithNearRetry(options: SearchOptions): Promise<NearRetryOutcome> {
  const searchContext: { textCache: TextSearchCache } = { textCache: new Map() };
  const first = await executeParallelSearch(options, searchContext);
  if (first.totalHits > 0 || options.limit === 0) return { summary: first, answeredFrom: null, retries: 0 };

  const near = nearSymbolNames(first.query, options.projectRoot ?? resolveProjectRoot({ project: process.cwd() }));
  if (near.skipped) return { summary: first, answeredFrom: null, retries: 0 };

  // A name that is one word of a several-word query is no near spelling of the query: it answers a different, shorter question. A name that joins the words, or any near name for a one-word query, is still retried.
  const queryWords = new Set(first.query.toLowerCase().split(/\s+/).filter((w) => w !== ''));
  const candidates = near.candidates.filter((name) => name !== first.query && !(queryWords.size > 1 && queryWords.has(name.toLowerCase()))).slice(0, NEAR_RETRY.max);
  const retryChannels = options.channels ?? NEAR_RETRY_CHANNELS;
  let retries = 0;
  for (const candidate of candidates) {
    retries += 1;
    const summary = await executeParallelSearch({ ...options, query: candidate, channels: retryChannels }, searchContext);
    if (summary.totalHits > 0) return { summary, answeredFrom: first.query, retries };
  }
  return { summary: first, answeredFrom: null, retries };
}

/** limit: three paths of files named like the one-word query are printed; revisit-when: a reported search for a file name shows its file only past the third path. */
const MAX_NAMED_FILES = 3;

/** The indexed files called like a one-word query (its basename or stem), up to {@link MAX_NAMED_FILES}; none for a query of several words. */
function filesNamedLikeQuery(options: SearchOptions): string[] {
  const word = options.query.trim();
  if (word === '' || /\s/.test(word)) return [];
  // A file the host denies is dropped before the cut, so it takes no place and its path is never printed.
  return keepAllowedRows(indexedFilesNamed(word, options.projectRoot ?? resolveProjectRoot({ project: process.cwd() })), (p) => p).slice(0, MAX_NAMED_FILES);
}

/** Runs the parallel search command and formats the output. */
export async function runParallelSearch(options: SearchOptions): Promise<{ text: string; code: number }> {
  if (!options.query || options.query.trim().length === 0) {
    return {
      text: 'Usage: token-goat search <query> [--channels symbol,heading,text,semantic] [--limit <n>] [--json]',
      code: 1,
    };
  }

  // The symbol, heading and semantic channels read the machine-wide index, so a `--project` root outside what indexing.cross_project_symbols = false admits is refused the way `symbol --project` refuses it, rather than searched.
  const projectDenial = resolveProjectConfinement(options.projectRoot).denial;
  if (projectDenial !== null) {
    return { text: options.json === true ? displaySafeJson({ error: projectDenial }) : projectDenial, code: 1 };
  }

  const { summary, answeredFrom, retries } = await searchWithNearRetry(options);
  warnIfFilesStale(summary.results.map((r) => r.filePath), 'search');
  const fileNames = filesNamedLikeQuery(options);

  if (options.json) {
    const retryFields = { ...(answeredFrom !== null ? { answeredFrom } : {}), ...(retries > 0 ? { retries } : {}), ...(fileNames.length > 0 ? { fileNames } : {}) };
    return {
      text: redactReadJson(Object.keys(retryFields).length === 0 ? summary : { ...summary, ...retryFields }),
      code: 0,
    };
  }

  // Named on the output so the model sees the substitution, not a result for a spelling it did not type.
  const note = answeredFrom === null ? '' : `(note: no match for ${echoedValue(answeredFrom)}; showing results for near name ${echoedValue(summary.query)})\n`;
  // A miss says how much of the project it searched; hits say so only when part of it was never indexed, since the list may then be short.
  const coverageLine = indexCoverageLine(globalDbPath(), options.projectRoot ?? resolveProjectRoot({ project: process.cwd() }), summary.totalHits !== 0);
  const coverage = coverageLine === undefined ? '' : `\n${coverageLine}`;
  const namedFiles = fileNames.length === 0 ? '' : `files named ${echoedValue(options.query.trim())}: ${fileNames.map((p) => displaySafeText(p)).join(', ')}\n`;
  const body = namedFiles + note + formatSearchText(summary, options.channels !== undefined, { limit: options.limit, projectRoot: options.projectRoot, minScore: options.minScore }) + coverage;
  return { text: redactReadText(body, searchPathLabels(summary, fileNames)), code: 0 };
}

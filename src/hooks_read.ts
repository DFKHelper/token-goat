/** pre_tool_use read hooks (Read / Grep / Glob). Ports the re-read dedup and large-file nudge from `hooks_read.py::pre_read` to the TypeScript hook surface. On each Read/Grep/Glob the handler: 1. extracts `file_path` (passes through when absent), 2. emits a re-read hint if the file was already read this session, 3. emits a large-file hint when the file exceeds {@link LARGE_FILE_BYTES}, 4. records the read so later calls dedup against it. The handler returns at most one `context` output per call; image routing (Layer 6) and the heavier `pre_read` machinery are out of scope here. The post_tool_use Read handler lives in hooks_read_post.ts, which takes its path and recording helpers from this module. */

import * as fs from 'node:fs'
import * as path from 'node:path'

import { getCwd, getFilePath, getReadTarget, isReadEvent, resolveEventPath } from './hooks_common.js'
import type { HintsConfig } from './config_types.js'
import type { HookEvent } from './hook_registry.js'
import { registerHook, sessionStateKey } from './hook_registry.js'
import { applyHintTracking, classifyReadHint, logSuppressedDetection, meetsSavingsFloor } from './hint_stats.js'
import { preToolPathDeclined } from './vscode_path_gate.js'
import { detectHarness } from './bridges/registry.js'
import { loadingHiddenRuleCheck, readHintCrossesRule } from './rewrite_permission.js'
import { leadWithCommand, docNavigation, fencedCommand, fileSubject, nameSubject, quotedArg, quotedArgs, configGetCommand, sentenceStart } from './hint_suggestion_guard.js'
import { escapeHintName, firstLinesCommand, headingTreeParts, hintIndexProbe, hintTarget, hintTargetFromNames, queryPathArg, sectionOrRangeCommand, sliceCommand, sliceForPath, structureCommandsRun, fileQueryHint, HINT_PLACEHOLDERS } from './hint_target.js'
import { addSectionReadReceipt } from './served_extent.js'
import { isInsideRoot, isNodeModulesPath } from './path_containment.js'
import { fingerprintContent } from './fingerprint.js'
import { readLineWindowFromDiskStreaming } from './hooks_read_window_stream.js'
import { displaySafePath, hostPathOfIndexKey, normalizePath, TOOL_RESULTS_ID_CHARS } from './paths.js'
import { countNoun, foldPath, isWithinQuietHours, statSize, toKB, PER_FILE_COUNTERFACTUAL_CEILING, IDENTICAL_READ_MIN_BODY_BYTES, containsLineRun, isSequentialPagingChain } from './util.js'
import { loadConfig } from './config.js'
import { DELIVERS_CONTENT_RE } from './delivering_deny.js'
import { statIdentity, bookFileRead, bookReadWindow, confirmFileReadDelivered, toolUseIdOf,unrecordRefusedRead, wasFileReadThisSession, wasFileReadOrBookedThisSession, wasFileFullyReadThisSession, truncatedRepeatsServed, getCompactedAt, epochReadCounts, getSessionFileEntry, getFileLineRangeIdentity, rangeContentVerdict, getConsumedSectionTargets, getSessionFiles, wasFileTruncatedThisSession, getSessionId, getTranscriptPath, recordLargeFileHintPending, takePendingLargeFileHint, markHintShown, wasHintShown, isStaleEditMarked, getFileServedOutputs, getFileLineRanges, resetFileLineRanges, dropFileLineRangesIfChanged, onceCurrentFileHash, wasMarkdownHeadingHintShown, recordMarkdownHeadingHint, type CurrentFileHash } from './session.js'
import { clearReadRangeIfChanged, evaluateRangeEvasion, exportReadRangeEvasion, importReadRangeEvasion, getReadRangeDenials, getRecentReadRanges, hasReadRangeDenials, hasReadRangeHistory, lockReadRange, rangeLockMessage, recordReadRangeLockRefusal, recordRecentReadRange } from './read_range_evasion.js'
import { getBashOutput } from './bash_output_cache.js'
import { readAllSessionManifests, eventContextPressure } from './compact.js'
import { contextOutput, passOutput, denyOutput } from './hooks_common.js'
import { store as snapshotStore } from './snapshots.js'
import { escalateRepeatedFileTypeDeny, fileTypeHost, readFilePrefix, readOverridesFileTypeDeny, readOverridesLargeFileDeny } from './hooks_read_override.js'
import {
  readRequestedSliceWindow,
  type RequestedSliceWindow,
  requestedSliceSpan,
  estimateRequestedSlice,
  describeSliceAdvice,
  hookReadDenied,
  loadSnapshotDiff,
  rereadIdentity,
  type SnapshotDiffResult,
  countTextLines,
  estimateTruncatedLineCount,
  editAnywayHint,
  editAnywayHelpHint,
  truncatedReadDenyMessage,
  readWindowFromDisk,
  SLICE_ESTIMATE_SCAN_CAP_BYTES,
  isSmallSlice,
  isUnseenWindow,
  mergeLineRanges,
  describeReadCoverage,
  holdsWholeFile,
  isFolderView,
} from './hooks_read_slice.js'

import type { HookOutput } from './types.js'
import {
  buildReadPolicyContext,
  evaluateFirstReadSymbolPolicy,
  formatKb,
  meetsFirstReadSymbolThreshold,
  type ReadPolicyContext,
  type ReadPolicyDecision,
} from './hooks_read_policy.js'
import { buildPackageManifestHint } from './hints.js'
import { querySymbolSpans, getFileEntry } from './index_reader.js'
import { getReadNavigationEvidence } from './read_navigation_evidence.js'
import { extractShellBannerHeading } from './section_reader.js'
import { isLockFile, isManifestFile, isInBuildDir, isGeneratedFile } from './hints/lang_patterns.js'
import {
  extractMarkdownHeadings,
  formatRepeatedHeadingHint,
  getWellKnownSections,
  extractChangelogVersionHint,
  MARKDOWN_SIZE_THRESHOLD,
} from './hints/markdown_hints.js'
import { dispatchFileTypeHandler, FILE_TYPE_THRESHOLDS, LARGE_SYMBOL_LINE_THRESHOLD, TEXT_PREFIX_PROBE_BYTES } from './hints/file_type_handler.js'
import { fenceUntrustedFileContent } from './injection_scan.js'
import { recordStat as writeStat, savedTokensFromBytes } from './stats.js'

/** Stat rows of the pre-read call in flight; null outside one. A refusal that a host rule turns into a pass drops them, so a deny that never reached the model books nothing. */
let statJournal: Parameters<typeof writeStat>[] | null = null
function recordStat(...args: Parameters<typeof writeStat>): void {
  if (statJournal !== null) statJournal.push(args)
  else writeStat(...args)
}
import { findProject, makeProjectAt } from './project.js'
import { isCompactStale, contentHash, getCompactAnySessionSync } from './skill_cache.js'
import { isImagePath } from './asset_extensions.js'
import { compactPathFor, isCompactFresh, readCompactBody } from './doc_compact.js'
import { findVerifiedFileEvidence, readEvidenceFileText } from './evidence_cache.js'
import { cutLinesToCap, getOrCreateSidecar, NB_STRIP_MIN_SAVINGS } from './notebook_compact.js'
import { dataDir, INLINE_SYMBOL_MAX_BYTES, MAX_CAPTURE_BYTES } from './constants.js'
import { detectLanguage } from './parser_types.js'
import { languageHasFlag } from './language_specs.js'
import { fileIdentity } from './handle_stat.js'
import { hasImageProbe, hasImageRefusal, imageProbeLedgerAcceptsWrites, recordImageRefusal, sessionFileStem } from './session_store.js'

/** True when `basename` is a tsconfig or jsconfig file. */
function isTsConfigFile(basename: string): boolean {
  const lower = basename.toLowerCase()
  return /^tsconfig(\..+)?\.json$/i.test(lower) || lower === 'jsconfig.json'
}

/** Size at or above which a read is nudged toward a surgical command. Shared with {@link FILE_TYPE_THRESHOLDS}.generic — both represent the same "large file" boundary and must stay numerically identical, or a file sized between the two literals gets a hard block from the universal file-type handler (checked further below) instead of the softer "large" context nudge this branch would otherwise give it. */
const LARGE_FILE_BYTES = FILE_TYPE_THRESHOLDS.generic

/** Size gate for the *first* read of a tasks/<id>.output file. Unlike the markdown intercept (MARKDOWN_SIZE_THRESHOLD) and the generic large-file gate (LARGE_FILE_BYTES) in this same function, the tasks/*.output first-read branch used to let any size through unconditionally with only an advisory hint -- a real session showed a 57,920-byte first read going through unsized. Small task outputs stay a cheap advisory pass; anything at or above this is denied outright, same as a re-read. */
const TASK_OUTPUT_DENY_BYTES = 20 * 1024

/** Size gate for `hints.subagent_markdown_first_read_deny`: a subagent's first, un-ranged Read of a markdown file this large is denied in favour of its heading tree. 30KB, not the 10KB where the measured pool starts. Across 4,664 real session transcripts, a subagent's first un-ranged Read of a >=10KB markdown file was 1,645 events / 50.7MB -- 10.4% of all Reads but 38.5% of all Read result bytes, and only 12% of them were followed by an Edit of the same file within 10 calls, so this is overwhelmingly reading-to-understand. The >=30KB slice is 643 of those events / 31.3MB: roughly 62% of the bytes for 39% of the interruptions, which is the highest-value, lowest-regret cut of the pool. Widening to 10KB triples the number of denied reads for the remaining 38% of the bytes and is deliberately left for a later version, after this one has enough fires for session-audit to report real outcome rates. */
const SUBAGENT_MD_FIRST_READ_DENY_BYTES = 30 * 1024

/** Markdown extensions the subagent first-read deny covers. Narrower than the heading-tree intercept's own regex, which also accepts `.rst`: the measured pool is markdown only, so reStructuredText is left to the existing advisory path. */
const SUBAGENT_MD_FIRST_READ_DENY_EXT_RE = /\.(md|mdx|markdown)$/i

/** Multiplies `hints.large_read_redirect_bytes` down as context pressure rises, so a first read that's fine when the session is cool gets redirected to a surgical read sooner once the window is nearly full. Mirrors the pre-TS-port pressure-scaling design (commit 66a25e88): cool keeps the configured base, critical tightens to ~18% of it. */
const DENY_THRESHOLD_TIER_MULTIPLIERS: Record<'cool' | 'warm' | 'hot' | 'critical', number> = {
  cool: 1.0,
  warm: 0.67,
  hot: 0.33,
  critical: 0.18,
}

/** First-read deny threshold: files this large are denied even on the first read (too expensive to load), tightened by the current session's context pressure. */
export function largeFileDenyBytes(event?: HookEvent): number {
  const base = loadConfig().hints.large_read_redirect_bytes
  const tier = eventContextPressure(event, getSessionId(), getTranscriptPath()).tier
  return Math.round(base * DENY_THRESHOLD_TIER_MULTIPLIERS[tier])
}

/** Bytes a pre-read intercept may honestly claim it saved. The counterfactual is the Read this intercept replaced, and that Read would itself have been truncated, so it is capped at PER_FILE_COUNTERFACTUAL_CEILING before anything the intercept still emits (a compact body, a stripped notebook, a diff) is subtracted back off. */
function counterfactualCredit(counterfactualBytes: number, emittedBytes = 0): number {
  return Math.max(0, Math.min(counterfactualBytes, PER_FILE_COUNTERFACTUAL_CEILING) - emittedBytes)
}

/** Counterfactual credit for a diff-hint body actually delivered to the model (fence + surgical-hint suffix included), or null when it doesn't clear hints.diff_hint_min_tokens_saved. Both the floor and the credit must price the same bytes the model receives -- the wrapped body, not the raw diff underneath it -- or a diff hint can pass the floor on the diff alone while its wrapper pushes the true delivered body over what a plain deny would have cost. */
function diffHintCredit(counterfactualBytes: number, body: string): number | null {
  const credit = counterfactualCredit(counterfactualBytes, body.length)
  if (savedTokensFromBytes(credit) < loadConfig().hints.diff_hint_min_tokens_saved) return null
  return credit
}

/** The words that open the diff a re-read deny serves in place of the file, which hands the model the current content and so counts as the read it replaced (see {@link preReadHandler}). */
const SNAPSHOT_DIFF_LEAD = 'Here is what changed:'

/** The measured fact an "unchanged since last read" deny rests on, as a parenthesised clause built only from hex digits, a count and fixed words (no file text, so no display-safe wrapper): the 7-char sha-256 of the content the hook compared and its line count; an empty file is a measurement too, so it states its sha and "0 lines". */
export function witnessedFact(content: string): string {
  const lines = countTextLines(content)
  return ' (sha256 ' + fingerprintContent(content).slice(0, 7) + ', ' + lines + (lines === 1 ? ' line' : ' lines') + ')'
}

/** The deny text for a re-read whose session snapshot shows the file unchanged, or changed by the diff it serves fenced as file content, followed by `suffix`, the narrower read to make instead. Every snapshot-backed re-read deny builds its text here, so none can drift from the shapes session_audit.ts's DENY_TEMPLATES census counts: doc_unchanged_deny and doc_diff_deny, or the session_artifact pair when `suffix` is the bash-output recall. */
function snapshotDenyText(normalized: string, snap: Exclude<SnapshotDiffResult, { kind: 'none' }>, suffix: string): string {
  const subject = readSubject(normalized, suffix)
  const lead = snap.kind === 'unchanged'
    ? sentenceStart(subject) + ' is unchanged since last read' + witnessedFact(snap.currentContent) + '. '
    : 'Content changed since last read of ' + subject + '. ' + SNAPSHOT_DIFF_LEAD + '\n\n' + fenceUntrustedFileContent('```diff\n' + snap.diff + '\n```') + '\n\n'
  return (lead + suffix).trimEnd()
}

/** {@link fileSubject} for the file a read hook answers, given `rest`, the commands sent with it. */
function readSubject(normalized: string, rest: string): string {
  return fileSubject(rest, displaySafePath(normalized), normalized)
}

/** {@link snapshotDenyText} for a document re-read, whose suffix is the surgical hint for the file as the snapshot now reads it. */
function docSnapshotDenyText(normalized: string, basename: string, snap: Exclude<SnapshotDiffResult, { kind: 'none' }>): string {
  return snapshotDenyText(normalized, snap, surgicalHint(normalized, basename, countTextLines(snap.currentContent), snap.currentContent))
}

/** Forward-slashed path of `target` relative to `root`, or null when `target` is not actually inside `root`. A bare `!rel.startsWith('..')` check (the previous form of this guard, at both cross-session-manifest call sites below) is not sufficient on Windows: when `root` and `target` are on different drive letters, `path.relative` returns `target`'s own absolute path unchanged rather than a `..`-prefixed relative path (this is documented Node behavior, not a bug in path.relative), so a file on an unrelated drive silently passed the guard and got written into (or matched against) the project's cross-session read-dedup manifest as if it were a real in-project relative path -- leaking an out-of-project absolute path into a manifest meant to hold only project-relative paths. Mirrors pack.ts's `isPathWithinRoot` guard, which already includes the `!path.isAbsolute(rel)` check this lacked. */
export function relPathWithinRoot(root: string, target: string): string | null {
  const native = path.relative(root, target)
  if (path.isAbsolute(native)) return null
  // On POSIX the swap can make a backslash name rooted or a '..' path, so both are checked after it.
  const rel = native.replace(/\\/g, '/')
  // limit: a POSIX name reading as '..' or rooted is refused; revisit-when: a real project file is refused
  if (path.isAbsolute(rel) || rel.split('/').includes('..')) return null
  return rel
}

/** Build or generated by the path below its project root: a checkout under a build folder stays readable. */
function isBuildArtifactPath(normalized: string): boolean {
  if (!isInBuildDir(normalized) && !isGeneratedFile(normalized)) return false
  // Only a path that trips the whole-path test pays for the root lookup; a file in no project keeps that test.
  const root = findProject(path.dirname(normalized))?.root
  const below = (root === undefined ? null : relPathWithinRoot(root, normalized)) ?? normalized
  return isInBuildDir(below) || isGeneratedFile(below)
}

/** True for documentation/markup files where `section` applies but `skeleton` and `symbol` do not. */
function _isDocFile(filePath: string): boolean {
  const lower = filePath.toLowerCase()
  return (
    lower.endsWith('.md') ||
    lower.endsWith('.mdx') ||
    lower.endsWith('.markdown') ||
    lower.endsWith('.rst')
  )
}

/** True when the path is a Claude session artifact file: a tasks output blob (`…/tasks/<id>.output`) or a tool-results file (`…/tool-results/<id>.txt`). Matches both forward-slash and backslash separators. */
export function isSessionArtifactFile(filePath: string): boolean {
  if (/[/\\]tasks[/\\][a-z0-9]+\.output$/i.test(filePath)) return true
  if (new RegExp('[/\\\\]tool-results[/\\\\]' + TOOL_RESULTS_ID_CHARS + '\\.txt$', 'i').test(filePath)) return true
  return false
}

/** Measured bytes of `limit` lines of `filePath` from 1-based line `offset`; Infinity if unreadable. */
export function lineWindowBytes(filePath: string, offset: number, limit: number): number {
  if (limit <= 0) return 0
  try {
    const found = readLineWindowFromDiskStreaming(filePath, offset, limit, 'lf')
    return found === undefined ? 0 : Buffer.byteLength(found.text, 'utf-8') + 1 + found.leadingBomBytes
  } catch {
    return Infinity
  }
}

// A stat-keyed entry computed within one coarse timestamp tick (about 2 s) of its file's mtime is never stored.
const HINT_MEMO_RACY_MS = 2000
const HINT_MEMO_MAX_ENTRIES = 256
const surgicalHintMemo = new Map<string, string>()
const surgicalLineCountMemo = new Map<string, number>()
// Read hintIndexProbe at call time: hint_target.ts imports this file, so a load-time alias can be undefined.

// Memoizes compute per file identity (path, mtime, size, extra); a cache hit makes no lookup. mayRemember is asked after a compute: a result it refuses is not stored.
function memoByFileIdentity<T>(
  memo: Map<string, T>,
  filePath: string,
  extra: string,
  compute: () => T,
  mayRemember: () => boolean = () => true,
  now: () => number = Date.now,
): T {
  const observedAt = now()
  let mtimeMs: number
  let key: string
  try {
    const st = fs.statSync(hostPathOfIndexKey(filePath))
    mtimeMs = st.mtimeMs
    key = JSON.stringify([filePath, st.mtimeMs, st.size, extra])
  } catch {
    return compute()
  }
  const cached = memo.get(key)
  if (cached !== undefined) return cached
  const value = compute()
  if (observedAt - mtimeMs > HINT_MEMO_RACY_MS && mayRemember()) {
    if (memo.size >= HINT_MEMO_MAX_ENTRIES) {
      const oldest = memo.keys().next()
      if (!oldest.done) memo.delete(oldest.value)
    }
    memo.set(key, value)
  }
  return value
}

/** True when the file exists and is over the size `bash-output --file` reads whole; an unreadable path is not. */
function fileOverCaptureLimit(rawPath: string): boolean {
  try {
    return fs.statSync(rawPath).size > MAX_CAPTURE_BYTES
  } catch {
    return false
  }
}

/** Recall hint for a session artifact file. Names a `bash-output --file` command that actually works: the artifact is on disk but not in the bash-output cache, so a bare `bash-output --tail N` (no id/path) or `bash-output <id>` (id is not a cache key) both error. `--file <path>` reads the file and applies the slice. */
function sessionArtifactRecall(rawPath: string): string {
  const filePath = displaySafePath(rawPath)
  // A file over the capture limit is refused whole by --grep and --lines, so only its two ends are offered.
  if (fileOverCaptureLimit(rawPath)) return 'Use `token-goat bash-output --file ' + quotedArg(filePath) + ' --tail 50` (or `--head 50`) to read an end of the file instead of the full file.'
  return 'Use `token-goat bash-output --file ' + quotedArg(filePath) + ' --tail 50` (or `--grep PATTERN`) to read a slice instead of the full file.'
}

/** The refusal of a cut-short saved result: the unseen lines as `--lines`, since `--tail` cannot reach a middle the host skipped. */
function unseenArtifactRecall(normalized: string): string {
  const unseen = truncatedUnseenRange(normalized)
  if (unseen === null || fileOverCaptureLimit(normalized)) return sessionArtifactRecall(normalized)
  return 'Use `token-goat bash-output --file ' + quotedArg(displaySafePath(normalized)) + ' --lines ' + unseen.start + '-' + unseen.end + '` to read the lines the host never showed.'
}

/** Recall pointer for prior output of a file served earlier this session. */
export function priorOutputRecallHint(normalized: string): string {
  const ids = getFileServedOutputs(normalized)
  if (ids.length === 0) return ''
  // The newest id whose file is still there: a pointer at a removed file would only end in an error (a file lookup, no DB read, as the Bash pre-hook does).
  let latestId: string | undefined
  for (let i = ids.length - 1; i >= 0 && latestId === undefined; i--) if (getBashOutput(ids[i]!) !== null) latestId = ids[i]
  if (latestId === undefined) return ''
  return ' Recall earlier content with `token-goat bash-output ' + latestId + ' --full`.'
}

/** Source/style/data files eligible for diff-on-reread when serve_diff_on_reread is enabled: the `diffable` column of src/language_specs.ts. */
export function isDiffableSource(basename: string): boolean {
  return languageHasFlag(detectLanguage(basename), 'diffable')
}

/** Files where `token-goat skeleton`/`outline` are the intended re-read tool: the `sourceHints` column of src/language_specs.ts. Markdown, JSON, YAML and the other data formats have adapters too but keep their own read path (`token-goat section`), so their rows leave it off. */
export function isSourceExtension(basename: string): boolean {
  return languageHasFlag(detectLanguage(basename), 'sourceHints')
}

// Extensions dispatchFileTypeHandler() (hints/file_type_handler.ts) recognizes and gives type-specific advice for (real headers/sample rows for CSV, always-block for PDF, etc). BINARY_FILE_TYPE_EXTS/TEXT_FILE_TYPE_EXTS mirror that dispatcher's own binary/text split (binary ones are never read as utf8 text before dispatch) -- single source of truth for both the early large-file-gate exemption below and the universal handler further down.
const BINARY_FILE_TYPE_EXTS = new Set(['pdf', 'docx', 'xlsx', 'pptx', 'odt', 'ods', 'ott', 'odp', 'sqlite', 'db', 'sqlite3', 'db3', 'parquet'])
// svg/xml belong here for the same reason as every other entry: dispatchFileTypeHandler routes them to handlers with their own thresholds (8 KB and 20 KB), and an extension it knows that this list does not is a handler nothing can reach below the 100 KB generic gate, which is past the point where the catch-all would have fired anyway.
const TEXT_FILE_TYPE_EXTS = new Set(['html', 'htm', 'xhtml', 'txt', 'log', 'out', 'err', 'trace', 'csv', 'tsv', 'vtt', 'srt', 'svg', 'xml', 'dtsx', 'ampkg', 'xaml', 'json', 'yaml', 'yml', 'jsonl'])
const DISPATCHED_FILE_TYPE_EXTS = new Set([...BINARY_FILE_TYPE_EXTS, ...TEXT_FILE_TYPE_EXTS])

function isDispatchedFileType(basename: string): boolean {
  return DISPATCHED_FILE_TYPE_EXTS.has(path.extname(basename).slice(1).toLowerCase())
}

/** Extract quick top-level symbol names from source text without heavy parser dependencies. `limit` is how many names to collect before stopping; a caller that filters the result afterwards has to raise it, because stopping at the number it wants to display puts the cap before its own predicate. */
export function extractQuickSymbolSamples(content: string, _filePath?: string, limit = 3): string[] {
  const symbols: string[] = []

  // Check if content is a shell script (.sh, .bash) or begins with a bash shebang
  const isShell = _filePath !== undefined
    ? /\.(sh|bash|zsh|ksh)$/i.test(_filePath)
    : /^#!\s*\/(?:usr\/)?(?:bin\/|local\/bin\/)?(?:bash|sh|zsh)/.test(content)

  if (isShell) {
    const lines = content.split(/\r?\n/)
    for (const line of lines) {
      const banner = extractShellBannerHeading(line)
      if (banner !== null && !symbols.includes(banner.heading)) {
        symbols.push(banner.heading)
        if (symbols.length >= limit) return symbols
      }
    }
  }

  // Matches Pester Describe, Context, It, and setup/lifecycle blocks in PowerShell test files
  const pesterRegex = /^\s*(?:Describe|Context|It|BeforeAll|BeforeEach|AfterAll|AfterEach)\b(?:\s+-[A-Za-z0-9_-]+(?:\s+(?:'[^']*'|"[^"]*"|[^\s{]+))?)*\s*(?:'([^']*)'|"([^"]*)"|([A-Za-z0-9_.-]+))?/gim
  let match: RegExpExecArray | null
  while ((match = pesterRegex.exec(content)) !== null) {
    const rawMatch = match[0].trimStart()
    const blockKeyword = rawMatch.split(/\s+/)[0] ?? ''
    const explicitName = match[1] ?? match[2] ?? match[3]
    const name = explicitName || blockKeyword
    if (name && !symbols.includes(name)) {
      symbols.push(name)
      if (symbols.length >= limit) return symbols
    }
  }

  // Matches PowerShell functions with hyphenated names (e.g. Audit-NonInternalPaths) or scope prefixes
  const psFnRegex = /^\s*(?:function|filter|workflow|configuration)\s+(?:(?:global|local|script|private):)?([A-Za-z0-9_\u00C0-\uFFFF-]+)/gim
  while ((match = psFnRegex.exec(content)) !== null) {
    const name = match[1]
    if (name && !symbols.includes(name)) {
      symbols.push(name)
      if (symbols.length >= limit) return symbols
    }
  }

  const fnRegex = /(?:(?:export\s+(?:default\s+)?(?:async\s+)?)?(?:function\s+|class\s+|(?:const|let|var)\s+)|def\s+|func(?:\s*\([^)]*\))?\s+|fn\s+)([A-Za-z0-9_$]+)/g
  while ((match = fnRegex.exec(content)) !== null) {
    const name = match[1]
    if (name && !symbols.includes(name)) {
      symbols.push(name)
      if (symbols.length >= limit) break
    }
  }
  return symbols
}

/** How many indexed symbols a hint scans before giving up on finding three it can name. escapeHintName refuses anything displaySafeText would rewrite, so the names it drops are not evenly spread: a repository that puts a marker character or an emoji zero-width joiner in one label usually does it in several adjacent ones, and querying exactly three would let that cluster decide the hint. Bounded rather than unbounded because the contract here is "three usable names", not "every match" -- a hint has no reason to page a ten-thousand-symbol file. */
const HINT_NAME_SCAN_LIMIT = 500
/** How many names a surgical-read hint lists. */
const HINT_NAME_COUNT = 3

/** Index-backed names for a surgical-read hint: over-fetch, drop what escapeHintName refuses, then take three. Filtering after a `limit: 3` query put the cap before the predicate, so three unusable names hid every usable one behind them and collapsed the hint to its generic placeholder. This mirrors the in-memory sibling below, which filters the whole heading list before slicing. */
function indexedHintNames(opts: Parameters<typeof querySymbolSpans>[0]): string[] {
  hintIndexProbe.attempted = true
  const rows = querySymbolSpans({ ...opts, limit: HINT_NAME_SCAN_LIMIT })
  if (rows.length > 0) hintIndexProbe.rowFound = true
  return rows
    .map((symbol) => escapeHintName(symbol.name))
    .filter((name) => name !== '')
    .slice(0, HINT_NAME_COUNT)
}

/** Generate extension-aware surgical-read hint for a file, gated on hints.min_file_lines_for_hint — files below the threshold return '' since a surgical-read suggestion isn't worth the noise for a file that's already small enough to read whole. */
export function surgicalHint(filePath: string, basename: string, lineCount: number, fileContent?: string): string {
  if (fileContent !== undefined) return surgicalHintUncached(filePath, basename, lineCount, fileContent)
  const compute = (): string => {
    hintIndexProbe.attempted = false
    hintIndexProbe.rowFound = false
    return surgicalHintUncached(filePath, basename, lineCount)
  }
  const threshold = loadConfig().hints.min_file_lines_for_hint
  // The sections already read shape a Markdown hint's lead name, so they are part of the key.
  const consumed = /\.(md|mdx|markdown|rst)$/i.test(basename) ? [...getConsumedSectionTargets(filePath)].sort() : []
  const extra = JSON.stringify([basename, lineCount, threshold, consumed])
  // A hint that read the index and found no row for the file is recomputed next time, so it picks up the row once indexed.
  return memoByFileIdentity(surgicalHintMemo, filePath, extra, compute, () => !hintIndexProbe.attempted || hintIndexProbe.rowFound)
}

function surgicalHintUncached(filePath: string, basename: string, lineCount: number, fileContent?: string): string {
  if (lineCount < loadConfig().hints.min_file_lines_for_hint) return ''

  const isDocFile = /\.(md|mdx|rst|txt)$/i.test(basename)
  const isJsonFile = /\.(json|jsonc)$/i.test(basename)
  const isYamlFile = /\.(yaml|yml)$/i.test(basename)
  const isHtmlFile = /\.(html|htm)$/i.test(basename)
  const isSectionFile = /\.(css|scss|sass|less|toml)$/i.test(basename)
  const isXmlFile = /\.(xml|dtsx|ampkg|xaml)$/i.test(basename) && !basename.toLowerCase().endsWith('-meta.xml')

  if (isXmlFile) {
    return leadWithCommand(`token-goat xml-outline ${quotedArg(filePath)}`, 'for the structure to pick nodes from')
  } else if (isDocFile && !docNavigation(filePath).section) {
    // A .txt file has no headings, so `section` exits 1 on it; a read of its first lines runs, where grep would need a pattern this hint cannot know.
    return leadWithCommand(sectionOrRangeCommand(filePath, hintTargetFromNames([], 'section')), 'to read the first lines')
  } else if (isDocFile) {
    // The lead name comes from hintTarget, which passes over a document's lone title (its section is the whole file just refused); the list after it is the first headings in file order, as before.
    const markdownFile = /\.(md|mdx|markdown|rst)$/i.test(basename)
    const consumedSections = markdownFile ? getConsumedSectionTargets(filePath) : new Set<string>()
    let top: string[] = []
    if (fileContent !== undefined && /\.(md|mdx)$/i.test(basename)) {
      top = extractMarkdownHeadings(fileContent)
        .map((h) => escapeHintName(h.text.trim()))
        .filter((name) => name !== '' && !consumedSections.has(name))
        .slice(0, HINT_NAME_COUNT)
    } else if (fileContent === undefined) {
      try {
        top = indexedHintNames({ filePath, kind: 'heading' }).filter((name) => !consumedSections.has(name))
      } catch {
        // The index is advisory; retain the clean fallback when it is unavailable.
      }
    }
    const heading = hintTarget(filePath, 'section', { content: fileContent, consumedSections })
    const exhausted = markdownFile && !heading.real && consumedSections.size > 0
    const command = exhausted
      ? `token-goat outline ${quotedArg(filePath)}`
      : sectionOrRangeCommand(filePath, heading)
    const nextStep = heading.real && markdownFile ? addSectionReadReceipt(command) : command
    return leadWithCommand(
      nextStep,
      exhausted ? 'to navigate the document' : (top.length > 0 ? `(or sections: ${top.join(', ')}) ` : '') + 'to extract a part',
    )
  } else if (isJsonFile || isYamlFile) {
    const fmt = isJsonFile ? 'json' : 'yaml'
    const key = hintTarget(filePath, 'key', { content: fileContent })
    if (key.real) return leadWithCommand(sliceCommand(filePath, key), `to read that value, or \`token-goat ${fmt}-outline ${quotedArg(filePath)}\` for every top-level key`)
    return leadWithCommand(`token-goat ${fmt}-outline ${quotedArg(filePath)}`, 'to list the top-level keys')
  } else if (isHtmlFile) {
    return leadWithCommand(sectionOrRangeCommand(filePath, hintTarget(filePath, 'section', { content: fileContent })), `or \`token-goat outline ${quotedArg(filePath)}\` to navigate HTML structure`)
  } else if (isSectionFile) {
    // A stylesheet has no headings (`section` exits 1 on it), but `outline` lists its selectors and `read` returns one rule.
    if (!/\.toml$/i.test(basename)) return leadWithCommand(`token-goat outline ${quotedArg(filePath)}`, 'to list every selector')
    return leadWithCommand(sectionOrRangeCommand(filePath, hintTarget(filePath, 'section', { content: fileContent })), 'to extract a part')
  } else {
    const isShellScript = /\.(sh|bash|zsh|ksh)$/i.test(basename)
    // skeleton and outline exit 1 on a language with no extractor, so they are named only where they run.
    const structureTail = structureCommandsRun(filePath, fileContent) ? `, or \`token-goat skeleton ${quotedArg(filePath)}\` / \`token-goat outline ${quotedArg(filePath)}\` for structure` : ''
    // `section` resolves headings only, so it is offered only for names that came from the banner-heading list.
    let namesAreHeadings = false
    const samples = fileContent !== undefined
      ? extractQuickSymbolSamples(fileContent, filePath, HINT_NAME_SCAN_LIMIT).map(escapeHintName).filter((name) => name !== '').slice(0, HINT_NAME_COUNT)
      : (() => {
          try {
            if (isShellScript) {
              const headings = indexedHintNames({ filePath, kind: 'heading' })
              if (headings.length > 0) {
                namesAreHeadings = true
                return headings
              }
            }
            return indexedHintNames({ filePath })
          } catch {
            return []
          }
        })()
    const fallback = samples.length > 0 ? null : hintTarget(filePath, 'symbol', { content: fileContent })
    const sym = samples[0] ?? fallback?.name ?? HINT_PLACEHOLDERS.symbol
    const avail = samples.length > 0 ? `(available: ${samples.join(', ')}) ` : ''
    if (namesAreHeadings) {
      return leadWithCommand(`token-goat section ${quotedArg(`${filePath}::${sym}`)}`, `${avail}for a section${structureTail}`)
    }
    // The DB, not fileContent's naive regex scan, is what knows a symbol's real line span -- consulted here purely as a size check even on the fileContent-available path, so a symbol this large is never recommended for a whole-body read regardless of which branch found its name.
    if (samples.length > 0) {
      try {
        const indexed = querySymbolSpans({ filePath, name: sym, limit: 1 })[0]
        if (indexed !== undefined && isLargeSymbolSpan(indexed.lineStart, indexed.lineEnd, filePath)) {
          return `${sentenceStart(nameSubject('symbol', sym))} spans ${indexed.lineEnd - indexed.lineStart + 1} lines -- use \`${symbolSliceCommand(filePath, indexed.lineStart, indexed.lineEnd)}\` for a slice inside it, or \`token-goat scope ${quotedArg(`${filePath}:${indexed.lineStart}`)}\` to confirm the enclosing symbol.`
        }
      } catch {
        // The index is advisory; retain the plain read recommendation when it is unavailable.
      }
    }
    // With no name the file really holds, only the structure commands run as printed; a read of a placeholder symbol would not.
    if (fallback?.real === false) return structureTail === '' ? leadWithCommand(firstLinesCommand(filePath), 'to read its first lines') : leadWithCommand(`token-goat skeleton ${quotedArg(filePath)}`, `or \`token-goat outline ${quotedArg(filePath)}\` for structure`)
    return leadWithCommand(`token-goat read ${quotedArg(`${filePath}::${sym}`)}`, `${avail}for one function${structureTail}`)
  }
}

/** True when a symbol spanning `lineStart`-`lineEnd` is too big to recommend for a whole-body `read "file::Symbol"`: more than LARGE_SYMBOL_LINE_THRESHOLD lines, or more than half of `filePath`'s own line count. Shared by every hint site that names a real indexed symbol, so a whole-body read is never pointed at a symbol that would just hand back nearly the whole file under a symbol-shaped name. */
function isLargeSymbolSpan(lineStart: number, lineEnd: number, filePath: string): boolean {
  const span = lineEnd - lineStart + 1
  if (span > LARGE_SYMBOL_LINE_THRESHOLD) return true
  const totalLines = lineCountForSurgicalHint(filePath)
  return totalLines > 0 && span > totalLines / 2
}


/** How many of a file's symbols one hint query reads at a time. */
const SYMBOL_HINT_PAGE = 500

/** How many lines of an oversized symbol a hint's runnable slice command opens with. */
const SYMBOL_SLICE_LINES = 100

/** The runnable slice a hint offers inside a symbol too big to read whole: its first lines, or the requested window when that is shorter. */
function symbolSliceCommand(shown: string, start: number, end: number): string {
  return 'token-goat read ' + quotedArg(shown + '@' + start + '-' + Math.max(start, Math.min(end, start + SYMBOL_SLICE_LINES - 1)))
}

/** Every symbol indexed for `filePath` whose span meets `range`, paged rather than filtered out of one capped window. `firstPage` is the window the caller already holds, so the common small file costs no extra query. Rows arrive ordered by starting line, which is what lets paging stop: once a page ends past the range, no later symbol can begin before it and reach back. Filtering a single `limit: 500` window looked equivalent and was not -- 76 of the 13,900 files in this machine's index hold more than 500 symbols, and in those the window only ever held the top of the file, so a range further down matched nothing and the caller named its very first symbol for a read thousands of lines away. */
function symbolsMeetingRange(
  filePath: string,
  range: { start: number; end: number },
  firstPage: { name: string; lineStart: number; lineEnd: number }[],
): { name: string; lineStart: number; lineEnd: number }[] {
  const meets = (s: { lineStart: number; lineEnd: number }): boolean => s.lineStart <= range.end && s.lineEnd >= range.start
  const found = firstPage.filter(meets)
  let page = firstPage
  let offset = 0
  for (;;) {
    const last = page.length === SYMBOL_HINT_PAGE ? page[page.length - 1] : undefined
    if (last === undefined || last.lineStart > range.end) break
    offset += SYMBOL_HINT_PAGE
    page = querySymbolSpans({ filePath, limit: SYMBOL_HINT_PAGE, offset })
      .map((s) => ({ name: escapeHintName(s.name), lineStart: s.lineStart, lineEnd: s.lineEnd }))
    for (const symbol of page) if (meets(symbol)) found.push(symbol)
  }
  return found
}

/** Names up to 3 real symbols indexed for `filePath` instead of the bare `::Symbol`/`::SymbolName` placeholder a deny/hint text would otherwise print even when the file has none. It attempts the synchronous stale-index heal before querying so a newly created or edited file does not look symbol-less while the worker is behind. When `range` is given (a ranged Read's offset/limit), symbols overlapping those lines are preferred over the file's first few. Falls back to a line-range read (`range` given) or `outline` (whole-file) when parsing still yields no indexed symbols. When the top pick is a large symbol (see {@link isLargeSymbolSpan}), the hint points at a `grep -C --symbol` slice (or `scope` to confirm the enclosing symbol) instead of naming it for a whole-body read. */
export function realSymbolReadHint(filePath: string, shown: string, range?: { start: number; end: number }): string {
  let candidates: { name: string; lineStart: number; lineEnd: number }[]
  try {
    const all = querySymbolSpans({ filePath, limit: SYMBOL_HINT_PAGE }).map((s) => ({ name: escapeHintName(s.name), lineStart: s.lineStart, lineEnd: s.lineEnd }))
    const overlapping = range !== undefined ? symbolsMeetingRange(filePath, range, all) : []
    candidates = (overlapping.length > 0 ? overlapping : all).filter((s) => s.name !== '')
  } catch {
    candidates = []
  }
  const top = candidates[0]
  if (top === undefined) {
    return range !== undefined
      ? '`token-goat read ' + quotedArg(shown + '@' + range.start + '-' + range.end) + '`'
      : structureCommandsRun(filePath) ? '`token-goat outline ' + quotedArg(shown) + '`' : '`' + firstLinesCommand(shown) + '`'
  }
  if (isLargeSymbolSpan(top.lineStart, top.lineEnd, filePath)) {
    const line = range !== undefined ? range.start : top.lineStart
    const span = top.lineEnd - top.lineStart + 1
    return '`' + symbolSliceCommand(shown, line, range?.end ?? top.lineEnd) + '` for a slice inside ' + nameSubject('symbol', top.name) + ' (' + span + ' lines), or `token-goat scope ' + quotedArg(shown + ':' + line) + '` to confirm the enclosing symbol'
  }
  const names = candidates.map((s) => s.name).slice(0, 3)
  const rest = names.length > 1 ? ' (or: ' + names.slice(1).join(', ') + ')' : ''
  return '`token-goat read ' + quotedArg(shown + '::' + names[0]) + '`' + rest
}

function lineCountForSurgicalHint(filePath: string, fileStatSize?: number, readText?: () => string): number {
  if (readText !== undefined) return lineCountUncached(filePath, fileStatSize, readText)
  const compute = (): number => lineCountUncached(filePath, fileStatSize)
  return memoByFileIdentity(surgicalLineCountMemo, filePath, String(fileStatSize ?? ''), compute)
}

function lineCountUncached(filePath: string, fileStatSize?: number, readText?: () => string): number {
  try {
    const onDisk = hostPathOfIndexKey(filePath)
    if (fileStatSize !== undefined && fileStatSize > SLICE_ESTIMATE_SCAN_CAP_BYTES) {
      return 0
    }
    const sz = fileStatSize ?? statSize(onDisk)
    if (sz !== null && sz > SLICE_ESTIMATE_SCAN_CAP_BYTES) {
      return 0
    }
    return countTextLines(readText === undefined ? fs.readFileSync(onDisk, 'utf8') : readText())
  } catch {
    return 0
  }
}

// Check if a file is a skill definition file (SKILL.md in ~/.claude/skills/<name>/SKILL.md) and return the skill name, or null.
function detectSkillFile(filePath: string): string | null {
  const match = filePath.match(/\.claude[\\/]skills[\\/]([^\\/]+)[\\/]SKILL\.md$/i)
  // The directory name, which a checkout chooses, and the hint quoting it leaves on the context channel, which neither fences its payload nor escapes the markers token-goat speaks in. Unreachable today for a reason that is not this one: the only caller feeds the name to getCompactAnySessionSync, whose safeSkillName refuses anything outside [A-Za-z0-9_:-], and every spoken marker needs a bracket and a space. That gate exists to keep the name safe as a filename, not to stop an injection, so it is the kind of thing a later change relaxes without noticing what else it was holding. tests/skill_stale_compact_marker_name.test.ts pins it; this call is the survival layer for the day it moves.
  return match ? displaySafePath(match[1]!) : null
}

/** True if a sibling session's manifest (see compact.ts) shows a recent read of filePath. Delegates the directory walk / staleness / corrupt-JSON handling to readAllSessionManifests instead of re-implementing it, so both cross-session dedup and compaction share one reader. */
function scanCrossSessionManifests(
  projectRoot: string,
  projectHash: string,
  filePath: string,
  ttlSecs: number,
  ownStem: string,
): boolean {
  try {
    const relPath = relPathWithinRoot(projectRoot, filePath)
    if (relPath === null) return false
    // Case-insensitive filesystems (Windows, macOS): rel_path is stored case-preserved by writeSessionManifest/readAllSessionManifests, so a sibling session that read the same physical file under a different literal casing (e.g. "Worker.ts" vs "worker.ts") must still fold-match here -- foldPath (util.ts) is already used elsewhere in this file (see isNodeModulesPath above).
    const foldedRelPath = foldPath(relPath)
    const manifests = readAllSessionManifests(projectHash, ttlSecs, ownStem)

    for (const data of manifests) {
      const files = data['files']
      if (!Array.isArray(files)) continue

      for (const entry of files) {
        if (typeof entry !== 'object' || entry === null) continue
        const entryRelPath = (entry as Record<string, unknown>)['rel_path']
        const entryHitCount = (entry as Record<string, unknown>)['hit_count']
        if (
          typeof entryRelPath === 'string' &&
          foldPath(entryRelPath) === foldedRelPath &&
          typeof entryHitCount === 'number' &&
          entryHitCount > 0
        ) {
          return true
        }
      }
    }
  } catch {
    // Fail-soft: ignore any errors in cross-session scanning
  }

  return false
}


// Grep's cost/relevance depends on its search pattern, not the file's total size or content — re-scoping several Greps at the same path is a legitimate workflow, so Grep must never feed the Read-specific read-count that the count-based deny check (and every "already read X" hint below) relies on. Route every recordFileRead call in this handler through here so a Grep on a file can never poison a subsequent single Read's count.
const recordedReadEvents = new WeakSet<HookEvent>()

function recordActualRead(event: HookEvent, filePath: string): void {
  if (event.toolName === 'Grep') return
  // One Read is one read: a path that records it and then falls through to a later gate that records it again would count a single whole read twice.
  if (recordedReadEvents.has(event)) return
  recordedReadEvents.add(event)
  bookFileRead(filePath, !readRequestedSliceWindow(event).isExplicitSlice, toolUseIdOf(event))
  // A host that sends no post event for its Read would leave the booking open for good, and every repeat read would pass; there the pre event is the only confirmation there is.
  if (HOSTS_WITHOUT_READ_POST_EVENT.has(detectHarness())) confirmFileReadDelivered(filePath, toolUseIdOf(event))
}

// Hermes answers post events only through its transform_tool_result plugin, which skips a non-string result and one over 1 MiB (bridges/hermes_plugin.ts); every other host with hooks wires a post event for its read tool (install.ts toolMatcherFor, the per-host install writers), and the hostless installs (Cursor, JetBrains, Zed, Neovim, Visual Studio) have no hooks at all.
const HOSTS_WITHOUT_READ_POST_EVENT: ReadonlySet<string> = new Set(['hermes'])

/** Turns the first-read policy's decision into hook output, booking the same stats at both call sites. A deny withholds a whole-file read, so it books the counterfactual credit the large-file deny books for the same withheld read. A warn on a file under LARGE_FILE_BYTES lets the read proceed and leaves the pending large-file hint for hint-stats; a bigger file returns null so the large-file gate below advises on it. */
function firstReadSymbolOutput(decision: ReadPolicyDecision, policyContext: ReadPolicyContext, hints: HintsConfig, recordRead: boolean, hashNow?: CurrentFileHash): HookOutput | null {
  const { event, normalizedPath, fileSize } = policyContext
  if (decision.action === 'deny') {
    const firstReadDenyKey = 'first-read-symbol-deny:' + getCompactedAt() + ':' + foldPath(normalizedPath)
    if (wasHintShown(firstReadDenyKey)) {
      if (recordRead) {
        recordActualRead(event, normalizedPath)
        recordActualSlice(event, normalizedPath, hashNow)
      }
      return quietContextOutput(
        '[tg] First-read symbol circuit breaker: whole-file read allowed after previous denial. ' +
        decision.message,
        [policyContext.shownPath],
      )
    }
    markHintShown(firstReadDenyKey)
    const denyCredit = counterfactualCredit(fileSize)
    recordStat('session_hint', denyCredit, savedTokensFromBytes(denyCredit), undefined, 'first-read-symbol-deny')
    return denyOutput(decision.message)
  }
  if (decision.action === 'warn' && fileSize < LARGE_FILE_BYTES) {
    if (recordRead) {
      recordActualRead(event, normalizedPath)
      recordActualSlice(event, normalizedPath, hashNow)
    }
    if (hints.log_large_file_hint_outcomes) {
      recordLargeFileHintPending(normalizedPath, fileSize)
    }
    if (!policyContext.quiet) {
      recordStat('session_hint', 0, 0)
    }
    return quietContextOutput(decision.message + contextPressureAdvisorySuffix(policyContext.event),[policyContext.shownPath])
  }
  return null
}

export function recordActualSlice(event: HookEvent, filePath: string, hashNow?: CurrentFileHash): void {
  const window = readRequestedSliceWindow(event)
  const span = requestedSliceSpan(window)
  if (window.isExplicitSlice && span !== undefined) {
    // A window held for the host's confirmation is no slice the model saw yet; the post event records it.
    if (bookReadWindow(filePath, span.start, span.end, hashNow) === 'recorded') recordRecentReadRange(foldPath(normalizePath(filePath)), [span.start, span.end])
  }
}

/** The Hermes marker for a re-read the count-deny would block. postReadHandler (hooks_read_post.ts) reads it back after the read, once this pre side has passed the read. */
export function hermesRereadKey(normalized: string, hash: string): string {
  return 'hermes-reread:' + getCompactedAt() + ':' + foldPath(normalized) + ':' + hash
}

/** The read-dedup refusals, the only denies the Hermes chokepoint in preReadHandler turns into a pass. A range lock, a served-range breaker or a first-read deny is never in this set, so it stays a deny on Hermes. */
const readDedupDenies = new WeakSet<HookOutput>()

/** A read-dedup refusal: a deny that preReadHandler may pass on Hermes (see readDedupDenies). */
function readDedupDeny(message: string): HookOutput {
  const output = denyOutput(message)
  readDedupDenies.add(output)
  return output
}

// limit: 1 MiB hash cap on Hermes re-reads. revisit-when: a larger Hermes re-read needs dedup text.
export const HERMES_HASH_MAX_BYTES = 1024 * 1024
// limit: 16 MiB cap on the pre-read preimage (notebook strip, markdown). revisit-when: a notebook over it needs stripping.
export const PREIMAGE_READ_MAX_BYTES = 16 * 1024 * 1024

/** The Hermes marker for a path whose re-read was passed on, whatever its bytes. postReadHandler (hooks_read_post.ts) checks it before it hashes the file. */
export function hermesRereadPathKey(normalized: string): string {
  return 'hermes-reread-path:' + getCompactedAt() + ':' + foldPath(normalized)
}

/** The Hermes answer for a re-read the count-deny would block: no deny, because Hermes' only blocking answer is exit 2 and it would take the read away. The read proceeds and the marker is set against the file's bytes, so an edit makes it stale. Only Hermes calls it. */
export function hermesRereadPass(normalized: string): HookOutput {
  markHintShown(hermesRereadPathKey(normalized))
  // Over the cap no hash is taken, so no key marks the bytes and the post side skips the dedup text too.
  const hash = (statSize(normalized) ?? 0) > HERMES_HASH_MAX_BYTES ? null : onceCurrentFileHash(normalized)()
  if (hash !== null) markHintShown(hermesRereadKey(normalized, hash))
  return passOutput()
}

/** True for a Hermes Read of a whole file. A ranged Hermes read keeps the deny every other host gets, so the pass answer never lets a model page through lines it already holds. */
export function isHermesWholeFileRead(event: HookEvent): boolean {
  return event.toolName === 'Read' && event.raw['_tg_harness'] === 'hermes' && !readRequestedSliceWindow(event).isExplicitSlice
}

/** The Hermes pass for a whole-file read, booked as the read it is: the model gets the bytes, so the post side counts the reads before it from this booking. A Grep never takes this path (isHermesWholeFileRead). */
export function hermesRereadPassFor(event: HookEvent, normalized: string): HookOutput {
  recordActualRead(event, normalized)
  return hermesRereadPass(normalized)
}

/** The read-dedup text for a re-read that quotes `reads` earlier reads. It is the count-deny's own text, so Hermes receives the text Claude Code receives on that deny, appended to the result. */
export function rereadDenyText(normalized: string, reads: number): string {
  const basename = displaySafePath(path.basename(normalized))
  const hint = surgicalHint(normalized, basename, lineCountForSurgicalHint(normalized))
  const plural = reads === 1 ? 'read' : 'reads'
  return (hint + ' ' + sentenceStart(readSubject(normalized, hint)) + ' was already read this session (' + reads + ' ' + plural + ').' + priorOutputRecallHint(normalized) + ' Do not attempt to re-read this file with shifted or different line ranges.').trimStart()
}

/** contextOutput, degraded to passOutput during hints.quiet_hours. Only the advisory/ informational hint paths (contextOutput -- lets the call proceed, injects a suggestion) are gated this way; correctness-relevant denyOutput blocks (truncation, oversized-file, reread-deny) are never suppressed by quiet hours. A hint that names a real heading or symbol passes its path as `correlators`, so hint-stats credits a follow-through on any part of that file, as it did when the hint printed a placeholder extractPathCorrelator strips. */
export function quietContextOutput(context: string, correlators?: readonly string[]): HookOutput {
  if (isWithinQuietHours(loadConfig().hints.quiet_hours)) {
    return passOutput()
  }
  return contextOutput(context, correlators)
}

/** Suffix appended to the large-file structural-nav hint when context pressure is elevated, gated on hints.context_threshold_advisory. Only 'hot'/'critical' warrant surfacing this -- 'cool'/'warm' are the normal operating range and would just be noise on every large-file hint. */
function contextPressureAdvisorySuffix(event?: HookEvent): string {
  if (!loadConfig().hints.context_threshold_advisory) return ''
  const tier = eventContextPressure(event, getSessionId(), getTranscriptPath()).tier
  if (tier === 'hot') {
    return ' Context pressure: hot -- consider wrapping up soon or running /compact.'
  }
  if (tier === 'critical') {
    return ' Context pressure: critical -- strongly consider /compact now.'
  }
  return ''
}

/** True if `normalized` is among the `n` most-recently-read files this session (ranked by lastReadAt descending, ties broken by path for determinism). `n` <= 0 means no exemption ever applies. Used to exempt just-read files from the re-read-deny hints below. The path tiebreak uses a plain ordinal (UTF-16 code-unit) comparison, never localeCompare() -- with no explicit locale it resolves to the host's default ICU collation (Windows regional setting, or LANG/LC_ALL on Linux/CI), which genuinely differs across locales for non-ASCII paths. lastReadAt ties are common in practice: a reloaded session's entries come from session_store.ts's second-granularity persisted timestamps (`lastReadTs * 1000`), so any two files read within the same second tie exactly, and a locale-dependent tiebreak could silently protect a different file on a different machine. Same fix already applied to graph_commands.ts's compareHopEntries for the identical reason. */
function isProtectedRecentRead(normalized: string, n: number): boolean {
  if (n <= 0) return false
  const entry = getSessionFileEntry(normalized)
  // If the file has already been read repeatedly (4+ reads since the last compaction), recency no longer protects it from re-read dedup. In sessions with <=4 active files, rank < 4 is trivially true on every call, which would otherwise exempt re-read loops indefinitely. Reads from before the compaction left nothing in context, so they do not count toward the four.
  if (entry && epochReadCounts(entry).reads >= 4) return false

  // Pre-compaction reads are excluded from the ranking entirely, not just from being protected themselves: this exemption is about content the model still holds, so a stale entry must not occupy one of the n protection slots and push a genuinely-recent post-compaction read out of the window.
  const compactedAt = getCompactedAt()
  const ranked = Array.from(getSessionFiles().entries()).filter(([, e]) => e.lastReadAt >= compactedAt).sort((a, b) => {
    const byRecency = b[1].lastReadAt - a[1].lastReadAt
    return byRecency !== 0 ? byRecency : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0
  })
  // A session key keeps the casing of the file's first read (session.ts's resolveFilesKey), so a re-read under another casing on a case-insensitive filesystem must match it folded, the way getSessionFileEntry above already found its entry.
  const target = foldPath(normalized)
  const rank = ranked.findIndex(([filePath]) => foldPath(filePath) === target)
  return rank !== -1 && rank < n
}

/** The id of an already-served body that provably contains every line this Read would deliver, or null when there is no such proof. The count-based re-read machinery below reasons about how many times a *file* was read. That is a heuristic, and the recent-read protection window exists precisely because it can be wrong. This is not a heuristic: the bytes this Read would hand over are compared, whole-line aligned, against bytes the session recorded as already delivered for this same file. A hit means the model is holding this exact text. Everything about the comparison fails toward allowing the read: - the current text comes from disk, so a file that changed since the earlier delivery no longer matches and the read proceeds. Line numbers are never consulted, for the reason stated on `_fileServedOutputs` in session.ts: an edit token-goat did not observe moves them. - stored bodies pass through secret redaction on the way in, so a body that carried a secret no longer matches the raw file and the read proceeds rather than being answered from a redacted copy. - a body below the shared floor is not worth a pointer that is itself ~200 bytes. */
function alreadyServedOutputId(event: HookEvent, normalized: string): { id: string; bytes: number } | null {
  try {
    const ids = getFileServedOutputs(normalized)
    if (ids.length === 0) return null
    const wouldServe = readWindowFromDisk(event, normalized)
    if (wouldServe === null) return null
    const bytes = Buffer.byteLength(wouldServe, 'utf-8')
    if (bytes < IDENTICAL_READ_MIN_BODY_BYTES) return null
    // Newest first: the most recent delivery is the one most likely still in context.
    for (let i = ids.length - 1; i >= 0; i--) {
      const id = ids[i]
      if (id === undefined) continue
      const prior = getBashOutput(id)
      if (prior !== null && containsLineRun(prior.output, wouldServe)) return { id, bytes }
    }
    return null
  } catch {
    return null
  }
}

/** pre_tool_use handler for Read/Grep/Glob. Returns `deny` for: node_modules, lock files, .tsbuildinfo, build artifacts, large markdown files with headings, re-reads of files >50KB, first reads of files >500KB, and file-type specific oversize files. Returns `context` for: manifest/tsconfig re-reads, and large files 100KB–500KB. Returns `pass` otherwise. Always records the read so the re-read hint fires on the next touch. */
/** True when the session's last read of `normalized` is shown to be stale (rereadIdentity), measured before the read being decided is recorded. The whole-file "already read" denies that decide from a read count alone gate on this so a changed file is read through. */
function knownChangedSinceRead(event: HookEvent, normalized: string): boolean {
  return rereadIdentity(sessionStateKey(event), normalized, getSessionFileEntry(normalized)).identity === 'changed'
}

/** The exemptions the early refusals of lock, content.json and .env files share: a Grep (its pattern decides its cost), a file shown changed since the last read, or an explicit slice the session has not served. */
function exemptFromEarlyRefusal(event: HookEvent, normalized: string): boolean {
  if (event.toolName === 'Grep' || knownChangedSinceRead(event, normalized)) return true
  const window = readRequestedSliceWindow(event)
  if (!window.isExplicitSlice) return false
  const entry = getSessionFileEntry(normalized)
  const fullReads = entry !== undefined ? epochReadCounts(entry).fullReads : 0
  return isUnseenWindow(window, getFileLineRanges(normalized), fullReads)
}

/** A cut-short small file: its first repeat is served; past that, the Item 1 branch names the unseen lines. */
function truncatedRereadPassesThrough(event: HookEvent, normalized: string): boolean {
  if (!wasFileTruncatedThisSession(normalized)) return false
  const window = readRequestedSliceWindow(event)
  // A ranged read is judged by the lines it asks for, before the file's size, so the unseen rest of a large cut file is not refused.
  if (window.isExplicitSlice) return cutShortReadReachesUnseen(window, normalized)
  if (estimateTruncatedLineCount(normalized) >= loadConfig().hints.truncated_read_min_lines) return false
  return truncatedRepeatsServed(normalized) < 1 || truncatedUnseenRange(normalized) === null
}

/** Lines Gemini CLI and Qwen Code show of a file per read (docs/loop-ledger.md row 77). No other host has a limit the hook can read before the read runs, so no other host counts as delivering the whole file. */
const RAW_TEXT_HOST_LINE_LIMIT = 2000

/** Whether the host will hand the model every line of this whole-file read, so a list of its headings tells it nothing the file does not. */
function hostDeliversWholeFile(event: HookEvent, normalized: string): boolean {
  const harness = event.raw['_tg_harness']
  if (harness !== 'gemini' && harness !== 'qwen') return false
  if (readRequestedSliceWindow(event).isExplicitSlice) return false
  return estimateTruncatedLineCount(normalized) <= RAW_TEXT_HOST_LINE_LIMIT
}

/** The lines past the head the host delivered, or null when none is known or left unseen. */
function truncatedUnseenRange(normalized: string): { start: number; end: number } | null {
  const headEnd = mergeLineRanges(getFileLineRanges(normalized)).find(([start]) => start === 1)?.[1] ?? 0
  const total = estimateTruncatedLineCount(normalized)
  return headEnd >= 1 && Number.isFinite(total) && headEnd < total ? { start: headEnd + 1, end: total } : null
}

/** The deny for a repeat past the first served one: a command that reads the unseen lines as printed. */
function truncatedRepeatDenyMessage(normalized: string, range: { start: number; end: number }): string {
  const command = 'token-goat read ' + quotedArg(displaySafePath(normalized) + '::' + range.start + '-' + range.end)
  return leadWithCommand(command, 'for the lines the host never showed', 'the same whole Read repeats the head it cut short')
}

/** A ranged read of a cut-short file, judged against the head the cut-short whole Read booked (the first merged line range from line 1; none booked is 0). A read ending inside that head asks for text the model already holds; one reaching past it names the unseen rest. */
function cutShortReadReachesUnseen(window: RequestedSliceWindow, normalized: string): boolean {
  if (!window.isExplicitSlice || !wasFileTruncatedThisSession(normalized)) return false
  const headEnd = mergeLineRanges(getFileLineRanges(normalized)).find(([start]) => start === 1)?.[1] ?? 0
  return (window.limit === undefined ? Infinity : (window.offset ?? 1) + window.limit - 1) > headEnd
}

function hasHighIouOverlap(span: readonly [number, number], priorRanges: ReadonlyArray<readonly [number, number]>): boolean {
  const [start, end] = span
  return priorRanges.some(([priorStart, priorEnd]) => {
    // Deliberate same-anchor expansions (>20 lines) are managed by range-evasion policy
    if (priorStart === start && end - priorEnd > 20) return false
    const intersection = Math.max(0, Math.min(end, priorEnd) - Math.max(start, priorStart) + 1)
    if (intersection === 0) return false
    const union = Math.max(end, priorEnd) - Math.min(start, priorStart) + 1
    return intersection / union > 0.6
  })
}

/** What preReadHandlerInner hands the public wrapper besides its own answer: advisories that may only be delivered when no gate answered. */
interface PreReadDeferred {
  evidenceAdvisory?: () => HookOutput | null
  /** Marks the heading tree shown; the wrapper calls it only when the tree reaches the model, not when hint tracking swaps it for a pass. */
  markdownHeadingHint?: () => void
  crossSessionHint?: () => HookOutput
}

function preReadHandlerInner(event: HookEvent, deferred: PreReadDeferred): HookOutput {
  let filePath = getFilePath(event)
  if (filePath === undefined && event.toolName === 'Grep') {
    const rawPath = event.toolInput['path']
    if (typeof rawPath === 'string' && rawPath !== '') filePath = resolveEventPath(event, rawPath)
  }
  if (filePath === undefined) return passOutput()

  const normalized = normalizePath(filePath)
  // ICO files are non-text but aren't handled by the image pipeline's isImagePath list.
  const isImageAsset = isImagePath(normalized) || path.extname(normalized).toLowerCase() === '.ico'
  const shown = displaySafePath(normalized)
  // The index key the session, snapshots and hints are keyed on is not always a path this host can open: on WSL a drive-letter key (a path typed as `C:\x`, or one recorded by an earlier version) names its mount. Every stat and read below goes through `onDisk`.
  const onDisk = hostPathOfIndexKey(normalized)
  // A folder is no file: its listing is booked, counted and refused as nothing, so the third view of one is never denied and no line range is suggested for it.
  if (event.toolName !== 'Grep' && isFolderView(normalized, onDisk)) return passOutput()
  // One read of the file's bytes serves every hash check and the range record in this hook call; the next call makes its own.
  const hashNow = onceCurrentFileHash(normalized)
  // Several gates can inspect the same preimage during one hook decision. Keep a bounded raw-byte copy for the hash/type scan and a decoded view for later text checks, rather than reopening the file for every gate. Large files that were already read as bytes are not retained past this decision's existing scan cap.
  let preimageBytes: Buffer | undefined
  let preimageText: string | undefined
  const readPreimageBytes = (): Buffer => {
    if (preimageBytes === undefined) {
      // The stat comes first: an over-size notebook or markdown file is never loaded and hashed, and its callers fall through.
      if (fs.statSync(onDisk).size > PREIMAGE_READ_MAX_BYTES) throw new Error(`file over ${PREIMAGE_READ_MAX_BYTES} bytes: preimage not read`)
      const bytes = fs.readFileSync(onDisk)
      if (bytes.length <= SLICE_ESTIMATE_SCAN_CAP_BYTES) {
        preimageBytes = bytes
        hashNow.adopt(bytes)
      }
      return bytes
    }
    return preimageBytes
  }
  const readPreimageText = (): string => {
    if (preimageText === undefined) {
      if (preimageBytes === undefined && fs.statSync(onDisk).size > PREIMAGE_READ_MAX_BYTES) throw new Error(`file over ${PREIMAGE_READ_MAX_BYTES} bytes: preimage not read`)
      preimageText = preimageBytes?.toString('utf8') ?? fs.readFileSync(onDisk, 'utf8')
    }
    return preimageText
  }
  // A failed Edit said the file changed since the model read it, so every refusal that rests on earlier reads (diff, unchanged, already served, overlap, paging, range lock) would hand the model nothing it holds. Size protection and images keep their own path; the mark clears when the host confirms delivery, never here.
  if (event.toolName !== 'Grep' && !isImageAsset && isStaleEditMarked(normalized) && !isDispatchedFileType(normalized)) {
    const staleSize = statSize(onDisk)
    const staleSlice = staleSize !== null && staleSize >= LARGE_FILE_BYTES ? estimateRequestedSlice(event, normalized) : undefined
    const staleGateSize = staleSize !== null && staleSlice !== undefined ? (staleSlice.kind === 'bytes' ? Math.min(staleSlice.bytes, staleSize) : staleSize) : 0
    if (staleGateSize < largeFileDenyBytes(event) || readOverridesLargeFileDeny(event, normalized, onDisk)) {
      recordActualRead(event, normalized)
      recordActualSlice(event, normalized, hashNow)
      return passOutput()
    }
  }
  const rangeWindow = readRequestedSliceWindow(event)
  const rangeSpan = rangeWindow.isExplicitSlice ? requestedSliceSpan(rangeWindow) : undefined
  const rangeKey = foldPath(normalized)
  let rangeIdentity: { size: number; mtimeMs: number } | undefined
  if (event.toolName !== 'Grep' && rangeSpan !== undefined && loadConfig().hints.reread_deny) {
    // First-time ranged reads have no lock or served-range identity to validate, so skip stat/hash work until history exists. Lock sites fall back to statIdentity so a lock made without history still carries a fingerprint an edit can clear.
    const hasRangeHistory = hasReadRangeHistory(rangeKey) ||
      getFileLineRanges(normalized).length > 0 ||
      getFileLineRangeIdentity(normalized) !== undefined
    if (hasRangeHistory) {
      // Identity changes invalidate the lock before any early-return hint or containing-range check.
      rangeIdentity = dropFileLineRangesIfChanged(normalized, false, hashNow)
      clearReadRangeIfChanged(rangeKey, rangeIdentity)
      if (hasReadRangeDenials(rangeKey)) {
        // A range lock remains closed for this compaction epoch. Repeated denials must not reopen the raw Read/view path and turn the breaker into a bypass.
        lockReadRange(rangeKey, [rangeSpan.start, rangeSpan.end], rangeIdentity)
        const lockCount = recordReadRangeLockRefusal(rangeKey)
        recordStat('session_hint', 0, 0)
        return denyOutput(rangeLockMessage(shown, [rangeSpan.start, rangeSpan.end], lockCount))
      }
    }
  }

  // A Grep passes: a search inside a dependency is how a caller finds the one line it needs, and nothing here names a command that searches. A Read is refused once, with a command for that file (a section or symbol spec fails on a plain .js file, so the range form is the one named).
  if (event.toolName !== 'Grep' && isNodeModulesPath(normalized)) {
    return denyOutput(
      'node_modules is typically noise; use npm ls, npm outdated, or npm audit instead for dependency info. ' +
      'To read this file anyway, run: token-goat read ' + quotedArg(displaySafePath(normalized)) + ' "1-200"',
    )
  }

  // The advisory is the weakest thing this hook can say, so it is only offered here: preReadHandler delivers it when no gate below spoke, never in place of a lock-file, markdown or large-file answer. A re-read in this session falls through to the same-session path below; cross-session wording is for a file this session has not read.
  if (event.toolName === 'Read' && loadConfig().hints.cross_session_read_dedup && !wasFileReadOrBookedThisSession(normalized)) {
    deferred.evidenceAdvisory = () => {
      try {
        const cwd = getCwd(event) ?? process.cwd()
        const project = findProject(cwd) ?? makeProjectAt(cwd)
        // Outside-project files cannot have project-scoped evidence; for in-project files the lazy reader also avoids opening bytes when no cached evidence exists for this exact path.
        if (relPathWithinRoot(project.root, normalized) === null) return null
        // A link inside the project can point out of it, so resolve links before any bytes are opened.
        if (!isInsideRoot(normalized, project.root)) return null
        const evidence = findVerifiedFileEvidence(project.root, normalized, () => readEvidenceFileText(normalized), sessionStateKey(event))
        if (evidence === null) return null
        const slice = hintTarget(normalized, sliceForPath(normalized))
        const narrowCommand = slice.real ? sliceCommand(shown, slice) : 'token-goat outline ' + quotedArg(shown)
        return quietContextOutput(
          `Verified cross-session evidence exists for this unchanged file (${evidence.id}), so a full read is probably not needed. ` +
          'Run `' + narrowCommand + '` to find the specific content you still need.',
        )
      } catch {
        // A cache miss or unreadable file must preserve the normal Read path.
        return null
      }
    }
  }

  // Sanitized at its derivation, the same way `shown` is, because it is interpolated into read hints that leave on the context channel, which unlike the deny channel neither fences its payload nor escapes the markers token-goat speaks in, and a repository names its own files. Everything else it feeds is an extension test or a diff header, and the escaping is the identity function on any name without a marker or a control character.
  const basename = displaySafePath(path.basename(normalized))

  if (isLockFile(basename) && !exemptFromEarlyRefusal(event, normalized)) {
    return denyOutput(
      'Lock files are rarely useful to read in full. ' + fileQueryHint(shown, 'Or read the relevant manifest instead.', normalized),
    )
  }

  if (normalized.toLowerCase().endsWith('.tsbuildinfo') && !exemptFromEarlyRefusal(event, normalized)) {
    return denyOutput(
      'This is a TypeScript incremental build cache file. You don\'t need to read it directly.',
    )
  }

  // A .tsbuildinfo is also a generated extension, so the exemption its own refusal made above is made here too: it is JSON text, and its Grep, unseen window and read after a change are not a request to read a binary artifact.
  const tsbuildinfoExempt = normalized.toLowerCase().endsWith('.tsbuildinfo') && exemptFromEarlyRefusal(event, normalized)
  if (event.toolName !== 'Grep' && !tsbuildinfoExempt && isBuildArtifactPath(normalized)) {
    return denyOutput(
      'Generated/build artifact — read the source file instead.',
    )
  }

  if (!wasFileReadThisSession(normalized)) {
    const manifestHint = buildPackageManifestHint({ file_path: normalized, shown })
    if (manifestHint) {
      recordActualRead(event, normalized)
      markHintShown('manifest-hint:' + normalized)
      return quietContextOutput(manifestHint.text)
    }
  }

  if (isTsConfigFile(basename) && wasFileReadThisSession(normalized)) {
    recordActualRead(event, normalized)
    return quietContextOutput(
      leadWithCommand(configGetCommand(shown, 'compilerOptions.target'),'for a single compiler option, or `token-goat json-outline ' + quotedArg(shown) + '` for every top-level key', 'Already read this file.'),
    )
  }

  if (isManifestFile(basename) && wasFileReadThisSession(normalized)) {
    recordActualRead(event, normalized)
    const field = hintTarget(normalized, sliceForPath(normalized))
    return quietContextOutput(
      field.real
        ? leadWithCommand(sliceCommand(shown, field), 'to extract just the value you need', 'You\'ve already read this file.')
        : fileQueryHint(shown, 'You\'ve already read this file.', normalized),
      [shown],
    )
  }

  // Skill file stale compact advisory.
  const skillName = detectSkillFile(normalized)
  if (skillName && basename === 'SKILL.md') {
    try {
      const body = readPreimageText()
      const bodySha = contentHash(body)
      const compact = getCompactAnySessionSync(skillName)
      const stale = isCompactStale(compact, skillName, bodySha)
      if (stale === true) {
        recordActualRead(event, normalized)
        return quietContextOutput(
          'This skill\'s cached compact is stale. Run `token-goat skill-compact ' + quotedArg(skillName) + '` to regenerate it.',
        )
      }
    } catch {
      // fail-soft: ignore errors and continue with normal read processing
    }
  }

  // Stable-doc compact serving: if a fresh extractive compact sidecar exists for this doc (built via `token-goat compact-doc`), serve its content in place of the full file — typically 60-95% smaller. Runs ahead of the markdown large-file intercept below, which is the expensive full-read path this preempts. Gated by [hints] stable_doc_compacts (default on). Grep needs to search the doc's live content for a pattern — serving the compact sidecar instead would swap out the actual search target and skip the search entirely, so Grep is exempt from this intercept (same rationale as the count-based re-read dedup and large-file gate exemptions further below). A Read carrying offset/limit is asking for one line window, and the compact is a summary of the whole file: serving it answers a different question and silently drops the requested range. It also costs more than it saves -- a 5-line window of a 100KB doc is ~200 bytes against a ~9KB compact. Same rule the subagent-markdown deny below already applies: a read that is surgical already is left alone.
  const compactUnrangedRead = !readRequestedSliceWindow(event).isExplicitSlice
  if (
    event.toolName !== 'Grep' &&
    compactUnrangedRead &&
    loadConfig().hints.stable_doc_compacts &&
    _isDocFile(normalized)
  ) {
    const compactPath = compactPathFor(normalized)
    if (isCompactFresh(compactPath, onDisk)) {
      const compactBody = readCompactBody(compactPath)
      if (compactBody !== null) {
        // The lossy extract is not the file: booking it would refuse the offset/limit read this deny advises as already read.
        const fullSize = statSize(onDisk) ?? 0
        const savedBytes = counterfactualCredit(fullSize, compactBody.length)
        recordStat('session_hint', savedBytes, savedTokensFromBytes(savedBytes), undefined, 'stable-doc-compact')
        const consumedSections = getConsumedSectionTargets(normalized)
        const compactTarget = hintTarget(normalized, 'section', { consumedSections })
        const compactExhausted = !compactTarget.real && consumedSections.size > 0
        const compactSectionCommand = compactExhausted
          ? `token-goat outline ${quotedArg(shown)}`
          : compactTarget.real
            ? addSectionReadReceipt(sliceCommand(shown, compactTarget))
            : firstLinesCommand(shown)
        return denyOutput(
          'Serving the extractive compact sidecar in place of the full file ' +
          '(source unchanged since the last `compact-doc` build):\n\n' +
          fenceUntrustedFileContent(compactBody) +
          '\n\nThis is a lossy extract, not the whole file: front matter and any prose before ' +
          'the first heading are dropped entirely, each section is cut to its opening ' +
          'sentences, and long code fences are truncated. If you need content it left out, ' +
          're-read with offset/limit for a line window, or ' +
          '`' + compactSectionCommand + '` ' + (compactExhausted ? 'to navigate the document. ' : compactTarget.real ? 'for one section in full. ' : 'to read its first lines. ') +
          'Use `token-goat compact-doc ' + quotedArg(shown) + ' --force` to rebuild it, ' +
          'or `token-goat compact-doc ' + quotedArg(shown) + ' --show` to view it directly. ' +
          editAnywayHint(normalized),
        )
      }
    }
  }

  // Notebook output stripping: .ipynb reads get code-cell `outputs` and `execution_count` fields stripped before the content reaches the model (cell source and metadata are preserved). Restores the original Python-era behavior, which was never config-gated, unlike the doc-compact block above, which always applies for eligible files. Falls through unchanged for malformed/non-notebook JSON, binary files, or when stripping wouldn't save enough to be worth denying the original Read over.
  const isNotebook = /\.ipynb$/i.test(basename)
  // Grep needs to search the notebook's actual content, not the output-stripped sidecar this intercept would serve instead — exempt it from this intercept (same rationale as the doc-compact exemption above). already the stripped copy: stripping it again could only refuse the one way to see the lines a deny withheld; isInsideRoot resolves links and short Windows names on both sides, so a data folder reached by another spelling still matches
  const insideStripFolder = isNotebook && onDisk !== path.join(dataDir(), 'nb_strip') && isInsideRoot(onDisk, path.join(dataDir(), 'nb_strip'))
  if (event.toolName !== 'Grep' && isNotebook && !insideStripFolder) {
    try {
      const rawBytes = readPreimageBytes()
      const [sidecarPath] = getOrCreateSidecar(rawBytes, dataDir())
      const sidecarContent = fs.readFileSync(sidecarPath, 'utf-8')
      const savedBytes = rawBytes.length - Buffer.byteLength(sidecarContent, 'utf8')
      // The sidecar folder is named by the content hash, so the key is one refusal per content, path and compaction epoch; a repeat Read then reaches the file, which NotebookEdit needs.
      const nbDenyKey = 'nb-strip-deny:' + getCompactedAt() + ':' + foldPath(normalized) + ':' + path.basename(path.dirname(sidecarPath))
      if (savedBytes >= NB_STRIP_MIN_SAVINGS && !wasHintShown(nbDenyKey)) {
        markHintShown(nbDenyKey)
        recordActualRead(event, normalized)
        // Held to INLINE_SYMBOL_MAX_BYTES, the cap every deny that inlines a body is held to; the withheld lines name a Read of the sidecar.
        const cut = cutLinesToCap(sidecarContent, INLINE_SYMBOL_MAX_BYTES)
        const nbCredit = counterfactualCredit(rawBytes.length, cut.shown.length)
        recordStat('session_hint', nbCredit, savedTokensFromBytes(nbCredit), undefined, 'notebook-strip')
        const withheld = cut.totalLines - cut.shownLines
        const cutNotice = withheld > 0
          ? '\n... ' + withheld + ' line' + (withheld === 1 ? '' : 's') + ' (' + (cut.shownLines + 1) + '-' + cut.totalLines + ') withheld from the stripped notebook -- Read ' + quotedArg(sidecarPath) + ' with offset=' + (cut.shownLines + 1) + ', limit=' + withheld
          : ''
        return denyOutput(
          'Serving the output-stripped notebook in place of the full file ' +
          '(code-cell outputs and execution counts removed; source and metadata preserved):\n\n' +
          fenceUntrustedFileContent(cut.shown) +
          cutNotice + '\n\n' + editAnywayHint(normalized),
        )
      }
    } catch {
      // Malformed JSON, non-notebook JSON shape, or a binary file with an .ipynb extension: fall through to the normal read path unchanged.
    }
  }

  // One snapshot diff per hook run: the markdown intercept and the ranged-read check below both ask for it on the same file.
  let snapDiffMemo: ReturnType<typeof loadSnapshotDiff> | undefined
  const snapshotDiffOnce = (): ReturnType<typeof loadSnapshotDiff> => (snapDiffMemo ??= loadSnapshotDiff(sessionStateKey(event), normalized, basename))

  // Markdown large-file intercept
  const isMarkdown = /\.(md|mdx|markdown|rst)$/i.test(basename)
  // Grep's operation is a search over the file's content, not a read of the whole file — the heading-tree deny/hint below only makes sense for an actual Read, so Grep is exempt from this intercept (same rationale as the doc-compact and notebook exemptions above).
  if (event.toolName !== 'Grep' && isMarkdown) {
    let fileContent: string | null = null
    let markdownSize: number | null = null
    let markdownMtimeMs: number | null = null
    try {
      const markdownStat = fs.statSync(onDisk)
      if (markdownStat.size >= MARKDOWN_SIZE_THRESHOLD) {
        markdownSize = markdownStat.size
        markdownMtimeMs = markdownStat.mtimeMs
        fileContent = readPreimageText()
      }
    } catch {
      // best-effort
    }
    if (fileContent !== null) {
      const headings = extractMarkdownHeadings(fileContent)
      if (headings.length >= 3) {
        const alreadyRead = wasFileFullyReadThisSession(normalized)
      const consumedSections = getConsumedSectionTargets(normalized)
        const { guidance, sectionsList } = headingTreeParts(headings, normalized, fileContent)
        // Filter the hardcoded per-basename shortcut list down to headings that actually exist in this file — otherwise a README missing e.g. 'API' or 'Getting Started' gets a hint recommending a `section` command that will just 404.
        const headingTextsLower = new Set(headings.map((h) => h.text.trim().toLowerCase()))
      const wellKnown = getWellKnownSections(basename).filter((s) => {
        if (!headingTextsLower.has(s.trim().toLowerCase()) || consumedSections.has(s)) return false
        const actualHeading = headings.find((h) => h.text.trim().toLowerCase() === s.trim().toLowerCase())?.text.trim()
        return actualHeading === undefined || !consumedSections.has(actualHeading)
      })
        const wellKnownText =
          wellKnown.length > 0
            ? '\nQuick access: ' +
            wellKnown
              .map((s) => addSectionReadReceipt(sliceCommand(shown, { name: s, real: true, slice: 'section' })))
                .join(' | ')
            : ''
        const changelogExtra = basename.toLowerCase() === 'changelog.md'
        ? extractChangelogVersionHint(fileContent, normalized, {
            consumedSections,
            sectionCommand: (target) =>
              addSectionReadReceipt(sliceCommand(shown, { name: target, real: true, slice: 'section' })),
          })
          : ''
        // guidance is token-goat's own authored instruction text (the "use token-goat section" preamble plus the "Sections:" label) and stays OUTSIDE the fence, same as wellKnownText below. sectionsList (the actual heading text) and changelogExtra (version headings) are verbatim bytes from the file, so they are fenced as untrusted data before being spliced into a message the harness attributes to token-goat. wellKnownText is not fenced either: it is built from token-goat's own hardcoded shortcut list plus the file path, with no file-derived bytes, so fencing it would spend markers on nothing. formatHeadingTreeParts' example line names a literal "Heading Name", which `section` cannot find; with a real heading in hand a command naming it leads and that line is dropped. The swap happens here because markdown_hints.ts is an embedding-fingerprinted source.
        const headingTarget = hintTarget(normalized, 'section', { headings, content: fileContent, consumedSections })
        const treeLead = headingTarget.real
          ? leadWithCommand(addSectionReadReceipt(sliceCommand(shown, headingTarget)), 'to read one section') + '\n'
          : consumedSections.size > 0
            ? leadWithCommand(`token-goat outline ${quotedArg(shown)}`, 'to navigate the document') + '\n'
            : leadWithCommand(firstLinesCommand(shown), 'to read its first lines') + '\n'
        const treeGuidance = guidance
        const headingHintAlreadyShown =
          markdownSize !== null &&
          markdownMtimeMs !== null &&
          wasMarkdownHeadingHintShown(normalized, markdownSize, markdownMtimeMs)
        const repeatedSection = headingHintAlreadyShown && headingTarget.real
          ? addSectionReadReceipt(`token-goat section ${quotedArg(`${shown}::${headingTarget.name}`)}`)
          : null
        const repeatedHint = headingHintAlreadyShown
          ? repeatedSection !== null
            ? formatRepeatedHeadingHint(repeatedSection)
            : `token-goat outline ${quotedArg(shown)}`
          : null
        // Refusal wording is for denied reads; an allowed read gets the pointer as a plain note.
        const repeatedNote = repeatedSection !== null
          ? `The heading tree for this file was already shown. Read the one section you need: ${repeatedSection}`
          : repeatedHint
        let message = repeatedHint ?? (treeLead + treeGuidance + '\n' + fenceUntrustedFileContent(sectionsList + changelogExtra) + wellKnownText)
        // A re-read is always hard-denied. A first read is also hard-denied when the file is at or above the generic large-file deny threshold: this branch returns before the size-based deny further below ever runs, so it must enforce that gate itself. A genuine, bounded offset/limit request gates on the requested slice's size instead of the whole file's, same as the generic large-file gate and the file-type dispatcher further below — a small window into a huge markdown file should be let through rather than hard-denied.
        const slice = estimateRequestedSlice(event, normalized)
        const gateSize =
          slice.kind === 'bytes' && markdownSize !== null
            ? Math.min(slice.bytes, markdownSize)
            : markdownSize
        const tooLargeForFirstRead = gateSize !== null && gateSize >= largeFileDenyBytes(event)
        const config = loadConfig()
        // The gate evaluateFirstReadSymbolPolicy applies to code: a positive byte threshold, and an index entry that still matches the file, so an unindexed or since-edited file keeps the heading tree. The count is the index's own, since `headings` stops at the first 40 H1-H3 lines.
        const policyEvidence = !alreadyRead && gateSize !== null &&
          config.hints.first_read_symbol_policy === 'deny' &&
          meetsFirstReadSymbolThreshold(config.hints.first_read_symbol_policy, config.hints.first_read_symbol_bytes, gateSize)
          ? getReadNavigationEvidence(normalized)
          : null
        const policyHeadingCount = policyEvidence !== null && !policyEvidence.isStale ? policyEvidence.headingCount : 0
        const firstReadSymbolDeny = policyHeadingCount > 0
        // A file read in full this session has served every line, so no slice of it is unseen: a re-read is denied whatever its size.
        const cutShortRest = cutShortReadReachesUnseen(readRequestedSliceWindow(event), normalized)
        // A cut-short whole read served only its head, so a ranged read of the rest is not already read.
        const lastSize = getSessionFileEntry(normalized)?.sizeBytes
        // A moved size proves a change even when the snapshot is over 50 KB and cannot be diffed.
        const sizeMoved = lastSize !== undefined && (statSize(hostPathOfIndexKey(normalized)) ?? lastSize) !== lastSize
        const changedSinceRead = alreadyRead && (sizeMoved || snapshotDiffOnce().kind === 'diff')
        if ((alreadyRead && !cutShortRest) || tooLargeForFirstRead || firstReadSymbolDeny) {
          if (firstReadSymbolDeny) {
            recordStat('session_hint', 0, 0)
            const safeHeading = headingTarget.real ? headingTarget.name : null
            // quotedArg keeps a `$` or backtick in the path from making the relay guard cut the commands, and the edit-anyway hint takes its own line so a cut in the explanation stops short of it.
            const explanation =
              `This file is large (${formatKb(markdownSize ?? 0)}KB with ${countNoun(policyHeadingCount, 'heading')}). Whole-file first read denied by first_read_symbol_policy. ` +
              `Use ${fencedCommand('token-goat outline ' + quotedArg(shown))} to map sections, or re-read with offset/limit for a specific section.`
            const safeSectionCommand = safeHeading === null ? null : addSectionReadReceipt(sliceCommand(shown, headingTarget))
            return denyOutput(
                (safeSectionCommand !== null ? leadWithCommand(safeSectionCommand, 'to read surgically', explanation) : explanation) +
              '\n' + editAnywayHelpHint()
            )
          }
          // A genuinely-first read that's blocked outright (tooLargeForFirstRead, not alreadyRead) never actually happened, so don't record it against re-read dedup -- mirrors the generic large-file path's same rule further below. Otherwise a retry (offset/limit) on the same file hits the "already read this session" 2nd-read deny instead of this same heading-tree guidance, which a genuinely-unread file should still get. A deny that IS because of a real prior read (alreadyRead) still records, same as every other re-read-deny branch in this file, and preReadHandler takes that record back when the deny hands over neither the file nor a diff of it.
          if (alreadyRead) {
            // A genuine re-read of a large markdown file: prefer the same unchanged/diff snapshot machinery the isDocDiffable block further below uses, rather than re-emitting the (roughly 1.1KB median) heading tree that says nothing new. This branch is otherwise unreachable for markdown files large enough to trip the heading-tree intercept, since that intercept returns before isDocDiffable runs. Reuses that block's exact message shapes so the session-audit census (DENY_TEMPLATES in session_audit.ts) recognizes them as doc_unchanged_deny/doc_diff_deny rather than a new, invisible shape. recordStat stays session_hint/0 on every branch here (never diff_hint with a byte credit, unlike the isDocDiffable block) because these heading-tree denies are measured to be frequently routed around by a shell re-read anyway, so crediting withheld bytes would book a saving this path cannot back up.
            const snapDiff = snapshotDiffOnce()
            if (snapDiff.kind === 'unchanged') {
              if (isHermesWholeFileRead(event)) return hermesRereadPassFor(event, normalized)
              recordActualRead(event, normalized)
              recordStat('session_hint', 0, 0)
              return readDedupDeny(docSnapshotDenyText(normalized, basename, snapDiff))
            }
            if (snapDiff.kind === 'diff') {
              const diffBody = docSnapshotDenyText(normalized, basename, snapDiff)
              if (diffHintCredit(snapDiff.currentContent.length, diffBody) !== null) {
                if (isHermesWholeFileRead(event)) return hermesRereadPassFor(event, normalized)
                recordActualRead(event, normalized)
                recordStat('session_hint', 0, 0)
                snapshotStore(sessionStateKey(event), normalized, snapDiff.currentBytes)
                return readDedupDeny(diffBody)
              }
            }
            // A changed file that no diff can serve is handed over, not refused as already shown.
            if (changedSinceRead) return passOutput()
            // No snapshot, a snapshot too large/truncated for loadSnapshotDiff to use (kind 'none'), or a diff that doesn't clear the savings floor -- fall back to the heading tree below, unchanged.
            recordActualRead(event, normalized)
            recordStat('session_hint', 0, 0)
          } else {
            // Only a genuinely-first read leaves Read/Edit's precondition unsatisfied -- a prior real read (alreadyRead) already satisfied it, so the "edit anyway" escape hatch would steer toward token-goat replace/write-file when a plain Edit works fine.
            if (!headingHintAlreadyShown) message += ' ' + editAnywayHint(normalized)
          }
          if (markdownSize !== null && markdownMtimeMs !== null) {
            recordMarkdownHeadingHint(normalized, markdownSize, markdownMtimeMs)
          }
          return denyOutput(message)
        }
        // Subagent first-read markdown deny, behind hints.subagent_markdown_first_read_deny (default false, so the path above is what ships until someone opts in). Reaching here means: a genuinely-first read of a markdown file with >=3 headings that is under the generic large-file deny threshold. Narrow it further to the measured pool -- a subagent lane, an un-ranged Read, a real markdown extension, and at least SUBAGENT_MD_FIRST_READ_DENY_BYTES -- and hard-deny it with the same heading tree the advisory branch below would have offered. A read that already carries offset/limit is surgical already and is left alone. Like the tooLargeForFirstRead branch above, this deliberately skips recordActualRead: the read never happened, so a retry with offset/limit must still count as a first read rather than tripping the re-read denies.
        const unrangedRead = !readRequestedSliceWindow(event).isExplicitSlice
        if (
          loadConfig().hints.subagent_markdown_first_read_deny &&
          event.agentId !== undefined &&
          unrangedRead &&
          SUBAGENT_MD_FIRST_READ_DENY_EXT_RE.test(basename) &&
          markdownSize !== null &&
          markdownSize >= SUBAGENT_MD_FIRST_READ_DENY_BYTES
        ) {
          // 0 bytes and 0 tokens, deliberately, exactly as the heading-tree re-read deny above books itself. There is no first-read deny of this shape anywhere in the transcript corpus, so its outcome rates (abandoned / substituted / shell-read / retried) are unknown -- the only figures available are borrowed from the re-read heading-tree census, and crediting withheld bytes against borrowed rates would book a saving this path has never demonstrated. The stat exists to make the intervention countable in `session-audit` so its kill conditions can be checked, not to claim a win.
          recordStat('subagent_markdown_first_read_deny', 0, 0)
          if (markdownSize !== null && markdownMtimeMs !== null) {
            recordMarkdownHeadingHint(normalized, markdownSize, markdownMtimeMs)
          }
          return denyOutput(
            'Subagent first read of a large markdown file (' +
            Math.round(markdownSize / 1024) + 'KB). Read the section you need, not the whole file.\n\n' +
            message + ' ' + editAnywayHint(normalized),
          )
        }
        recordActualRead(event, normalized)
        const wholeReadNote = repeatedNote === null && hostDeliversWholeFile(event, normalized) ? treeLead.trimEnd() : null
        const headingOutput = quietContextOutput(wholeReadNote ?? repeatedNote ?? message, [normalized])
        if (headingOutput.hookType === 'context' && markdownSize !== null && markdownMtimeMs !== null) {
          const headingSize = markdownSize
          const headingMtimeMs = markdownMtimeMs
          deferred.markdownHeadingHint = () => recordMarkdownHeadingHint(normalized, headingSize, headingMtimeMs)
        }
        return headingOutput
      }
    }
  }

  // Item 5: .improve-state-*.json re-read denial
  if (/^\.improve-state-.*\.json$/.test(basename) && wasFileReadThisSession(normalized) && !exemptFromEarlyRefusal(event, normalized)) {
    recordActualRead(event, normalized)
    recordStat('session_hint', 0, 0)
    return readDedupDeny(
      'Orchestrator state already read this session. ' + sessionArtifactRecall(normalized),
    )
  }

  // content.json / tool spill re-read: deny after first read
  if (basename.toLowerCase() === 'content.json' && wasFileReadThisSession(normalized) && !exemptFromEarlyRefusal(event, normalized)) {
    recordActualRead(event, normalized)
    recordStat('session_hint', 0, 0)
    const arg = queryPathArg(normalized, 'json')
    const [quotedShown, quotedQuery] = quotedArgs(shown, arg ?? '')
    return readDedupDeny(
      'This file was already read this session. Tool output spill files should not be re-read whole. ' +
      (arg === null
        ? 'Use `token-goat json-outline ' + quotedShown + '` to list its top-level keys.'
        : 'Use `token-goat json-query ' + quotedShown + ' ' + quotedQuery + '` or `token-goat mcp-output --file ' + quotedShown + ' --json-query ' + quotedQuery + '` to extract what you need.'),
    )
  }

  // .env re-read: deny after first read (size thresholds never catch tiny env files)
  if (/^\.env(\.\w+)?$/.test(basename) && wasFileReadThisSession(normalized) && !exemptFromEarlyRefusal(event, normalized)) {
    recordActualRead(event, normalized)
    recordStat('session_hint', 0, 0)
    return readDedupDeny(leadWithCommand(
      configGetCommand(shown, hintTarget(normalized, 'key').name),
      'to extract a specific variable',
      'This file was already read this session. Environment files rarely change mid-session.',
    ))
  }

  // Session artifact re-read dedup: tasks/<id>.output and tool-results/<id>.txt On first read of tasks/*.output, emit a proactive hint toward --tail/--grep. On re-reads (either type), inject a diff or "unchanged" denial using the same snapshot logic as doc files. Read-only denials skip Grep: a Grep searches the file and has no window to price.
  if (event.toolName !== 'Grep' && isSessionArtifactFile(normalized)) {
    if (wasFileFullyReadThisSession(normalized)) {
      // A task output grows while its task runs: a file shown to have changed is never refused as "already read", so it falls through to the read-through path below.
      const artifactKnownChanged = knownChangedSinceRead(event, normalized)
      if (wasFileTruncatedThisSession(normalized) && !artifactKnownChanged) {
        recordActualRead(event, normalized)
        recordStat('session_hint', 0, 0)
        return readDedupDeny(
          'File was truncated on last read. ' + unseenArtifactRecall(normalized),
        )
      }
      const artifactSessionId = sessionStateKey(event)
      const snapDiff = loadSnapshotDiff(artifactSessionId, normalized, basename)
      if (snapDiff.kind === 'unchanged') {
        recordActualRead(event, normalized)
        recordStat('session_hint', 0, 0)
        return readDedupDeny(snapshotDenyText(normalized, snapDiff, sessionArtifactRecall(normalized)))
      }
      if (snapDiff.kind === 'diff') {
        const diffBody = snapshotDenyText(normalized, snapDiff, sessionArtifactRecall(normalized))
        const artifactDiffCredit = diffHintCredit(snapDiff.currentContent.length, diffBody)
        if (artifactDiffCredit !== null) {
          recordActualRead(event, normalized)
          recordStat('session_hint', artifactDiffCredit, savedTokensFromBytes(artifactDiffCredit), undefined, 'artifact-snapshot-diff')
          return readDedupDeny(diffBody)
        }
      }
      // No snapshot or file too large — generic re-read denial, only for a file not known to have changed
      if (!artifactKnownChanged) {
        recordActualRead(event, normalized)
        recordStat('session_hint', 0, 0)
        return readDedupDeny(
          'This file was already read this session. ' + sessionArtifactRecall(normalized),
        )
      }
    }
    // First read of tasks/*.output or tool-results/*.txt — size-gated like every other first-read intercept in this function. A small file is a cheap advisory pass; at/above TASK_OUTPUT_DENY_BYTES it's denied outright, forcing even the first read through bash-output --file/--tail instead of one free unsized full dump. Both artifact kinds share this gate -- tool-results/*.txt previously fell through to the lenient generic 100KB threshold with no advisory at all, unlike tasks/*.output.
    {
      const isTaskOutput = /[/\\]tasks[/\\][a-z0-9]+\.output$/i.test(normalized)
      const label = isTaskOutput ? 'Session transcript' : 'Tool-result file'
      const outputSize = statSize(onDisk)
      // The gate is on the read, not the file. Claude Code persists every Bash result past 20,000 bytes to tool-results/ and tells the model to Read the file, so every persisted result is past this floor, and denying a bounded window of it left the model no way to see lines the preview cut off: the recall named here pages by head, tail or pattern, never by line range.
      const window = readRequestedSliceWindow(event)
      const windowBytes = window.limit === undefined ? undefined : lineWindowBytes(onDisk, window.offset ?? 1, window.limit)
      if (outputSize !== null && outputSize >= TASK_OUTPUT_DENY_BYTES && (windowBytes === undefined || windowBytes >= TASK_OUTPUT_DENY_BYTES)) {
        // Not recorded as a read: the model never saw the file, and recording it made the bounded retry the refusal invites hit "was already read this session" instead, the same rule the file-type gate below keeps.
        const artifactDenyCredit = counterfactualCredit(outputSize)
        recordStat('session_hint', artifactDenyCredit, savedTokensFromBytes(artifactDenyCredit), undefined, 'artifact-large-deny')
        // A window too wide is named with its own size: the refusal otherwise reads exactly like the whole-file one, and a repeat of that text is cut to "Repeat refusal of this exact call" without the limit the retry has to fit under.
        const windowNote = windowBytes === undefined || window.limit === undefined || !Number.isFinite(windowBytes) ? '' : ' Lines ' + (window.offset ?? 1) + '-' + ((window.offset ?? 1) + window.limit - 1) + ' span ' + toKB(windowBytes) + 'KB.'
        // A size gate, not a re-read refusal: it stays out of readDedupDenies so Hermes keeps the deny.
        return denyOutput(
          label + ' is large (' + toKB(outputSize) + 'KB).' + windowNote + ' ' + sessionArtifactRecall(normalized) +
            ' A Read with `offset` and `limit` spanning under ' + toKB(TASK_OUTPUT_DENY_BYTES) + 'KB goes through.',
        )
      }
      recordActualRead(event, normalized)
      return quietContextOutput(label + ': ' + sessionArtifactRecall(normalized))
    }
  }

  // Doc-file auto-diff on re-read: .md/.mdx/.rst/.txt files that have been read before get a compact diff (or "unchanged") instead of a wasteful full re-read, provided a snapshot was captured by postReadHandler on the first read. When serve_diff_on_reread is enabled, source/style/data files also get diffs. Falls through to the generic wasFileReadThisSession block when no snapshot exists, preserving existing context vs. deny behavior for un-snapshotted files.
  const isDocDiffable = /\.(md|mdx|markdown|rst|txt)$/i.test(basename)
  const isSourceDiffable = loadConfig().hints.serve_diff_on_reread && isDiffableSource(basename)
  if (
    event.toolName !== 'Grep' &&
    (isDocDiffable || isSourceDiffable) &&
    wasFileFullyReadThisSession(normalized) &&
    !isProtectedRecentRead(normalized, loadConfig().hints.protect_recent_reads) &&
    !truncatedRereadPassesThrough(event, normalized)
  ) {
    // Truncation takes priority: redirect to skeleton/surgical reads, gated on hints.truncated_read_min_lines so a small file that happened to trip the token-based truncation marker doesn't get denied for a redirect that wouldn't help it.
    if (!readRequestedSliceWindow(event).isExplicitSlice && wasFileTruncatedThisSession(normalized)) {
      if (estimateTruncatedLineCount(normalized) >= loadConfig().hints.truncated_read_min_lines) {
        recordActualRead(event, normalized)
        recordStat('session_hint', 0, 0)
        return readDedupDeny(truncatedReadDenyMessage(normalized))
      }
      const unseen = truncatedUnseenRange(normalized)
      if (unseen !== null) {
        recordActualRead(event, normalized)
        recordStat('session_hint', 0, 0)
        return readDedupDeny(truncatedRepeatDenyMessage(normalized, unseen))
      }
    }

    const sessionId = sessionStateKey(event)
    const snapDiff = loadSnapshotDiff(sessionId, normalized, basename)

    // Hermes gets the read-dedup text appended to the result, never an exit-2 deny (hooks_read.ts hermesRereadPass, Ruling 23).
    if (snapDiff.kind === 'unchanged') {
      if (isHermesWholeFileRead(event)) return hermesRereadPassFor(event, normalized)
      recordActualRead(event, normalized)
      recordStat('session_hint', 0, 0)
      return readDedupDeny(docSnapshotDenyText(normalized, basename, snapDiff))
    }

    if (snapDiff.kind === 'diff') {
      // Savings guard, uniform for doc and source files: only serve the diff if the full body it wraps (fence + surgical-hint suffix, not the raw diff alone) clears the configured token-savings floor (hints.diff_hint_min_tokens_saved). diffHintCredit prices the floor and the credit from the same bytes, so they can never disagree on scale.
      const diffBody = docSnapshotDenyText(normalized, basename, snapDiff)
      const diffCredit = diffHintCredit(snapDiff.currentContent.length, diffBody)
      if (diffCredit !== null) {
        if (isHermesWholeFileRead(event)) return hermesRereadPassFor(event, normalized)
        recordActualRead(event, normalized)
        recordStat('diff_hint', diffCredit, savedTokensFromBytes(diffCredit))
        // The diff the model is about to hold describes the file as it is now: the next Read compares with this version, not the first one, or a switch back to it reads as unchanged.
        snapshotStore(sessionId, normalized, snapDiff.currentBytes)
        return readDedupDeny(diffBody)
      }
      // Diff is not a good savings — fall through to generic deny block below
    }

    // No snapshot yet or file too large — fall through to generic wasFileReadThisSession logic below, which uses readCount and file size to pick context vs. deny.
  }

  // Cross-session read dedup: check if another session (different sessionId) working in the same project already read this file recently
  const config = loadConfig()
  if (config.hints.cross_session_read_dedup && !wasFileReadThisSession(normalized)) {
    try {
      const cwd = getCwd(event) ?? process.cwd()
      let project = findProject(cwd)
      if (!project) {
        project = makeProjectAt(cwd)
      }

      if (relPathWithinRoot(project.root, normalized) !== null) {
        const ttlSecs = config.hints.cross_session_read_dedup_ttl_secs
        if (scanCrossSessionManifests(project.root, project.hash, normalized, ttlSecs, sessionFileStem(sessionStateKey(event)))) {
          const slice = hintTarget(normalized, sliceForPath(normalized))
          const narrowCommand = slice.real
            ? sliceCommand(shown, slice)
            : 'token-goat outline ' + quotedArg(shown)
          // Held back rather than returned: the size refusal, the large-file warning and the file-type checks below answer first, and this hint only fills a read they let through.
          deferred.crossSessionHint = () => {
            recordActualRead(event, normalized)
            return quietContextOutput(
              leadWithCommand(narrowCommand, 'to fetch just the part you need') + ' ' +
              'This file may have already been read by another agent/session working in this project recently. ' +
              'If its content is already in your context, continue without another read.',
              [shown],
            )
          }
        }
      }
    } catch {
      // Fail-soft: ignore any errors in cross-session checking
    }
  }

  // Grep's cost/relevance depends on its pattern, not just the directory/file it's scoped to — re-scoping several Greps at the same path with different patterns is a legitimate workflow, so Grep is exempt from the count-based re-read dedup below (unlike a repeated whole-file Read).
  if (event.toolName !== 'Grep' && !isImageAsset && wasFileReadThisSession(normalized)) {
    const entry = getSessionFileEntry(normalized)
    const hintCwd = getCwd(event) ?? process.cwd()
    // A file outside the hook folder's project belongs to another repository: git is told that folder, and `changed` (which reads this project's index) is left out.
    const outsideProject = !isInsideRoot(normalized, (findProject(hintCwd) ?? makeProjectAt(hintCwd)).root)
    const editedPagingHint = entry?.wasEdited !== true
      ? ''
      : outsideProject
        ? ' Recently edited -- run `git -C ' + quotedArg(path.dirname(normalized)) + ' diff HEAD -- ' + quotedArg(path.basename(normalized)) + '` to inspect recent changes.'
        : ' Recently edited -- run `git diff HEAD -- ' + quotedArg(shown) + '` or `token-goat changed --symbol` to inspect recent changes.'
    // Both counts are epoch-scoped: a read from before the last compaction no longer describes what the model currently holds, so it neither counts toward a deny nor shows in the "N reads" a deny quotes. `fullReads` is whole-file re-reads only -- a file touched by nothing but a few narrow offset/limit/view-range slices has never actually been read in full, so the count-based denies below (which assume every prior touch handed over the whole file) must gate on it, not on `reads`, which a slice bumps too.
    const counts = entry !== undefined ? epochReadCounts(entry) : { reads: 1, fullReads: 0 }
    const reads = Math.max(1, counts.reads)
    const plural = reads === 1 ? 'read' : 'reads'
    const isSourceExt = isSourceExtension(basename)
    const fullReads = counts.fullReads

    // Rank must be computed against session state as of the *last* read, before the read below bumps this file's own lastReadAt -- otherwise every re-read would trivially rank itself as the most recent and the protection window would be meaningless.
    const protectedRead = isProtectedRecentRead(normalized, loadConfig().hints.protect_recent_reads)

    recordActualRead(event, normalized)
    const rereadBytes = statSize(onDisk) ?? 0
    // A denied Read that carried offset/limit was only ever going to hand over its requested window, not the whole file -- crediting rereadBytes (the on-disk file size) unconditionally here booked every windowed re-read as if it had asked for everything, the same defect the read_served_deny branch above already avoids via counterfactualCredit(alreadyServed.bytes). estimateRequestedSlice cheaply sizes just that window when one was requested; anything else (no offset/limit, or a shape it can't size cheaply) still gates on the whole file.
    const requestedSlice = estimateRequestedSlice(event, normalized)
    const rereadCreditBasis = requestedSlice.kind === 'bytes' ? requestedSlice.bytes : rereadBytes
    // What a blocked re-read may claim it saved. Gating below still uses the true size -- only the amount CREDITED is capped, because the counterfactual being priced is "the Read that didn't happen", and that Read would itself have been truncated. See PER_FILE_COUNTERFACTUAL_CEILING.
    const rereadCredit = counterfactualCredit(rereadCreditBasis)

    const config = loadConfig()
    const window = readRequestedSliceWindow(event)
    const isSmallUnseenSlice = isSmallSlice(requestedSlice, config.hints.reread_deny_min_bytes, rereadBytes) && isUnseenWindow(window, getFileLineRanges(normalized), fullReads)

    if (fullReads === 0 && !window.isExplicitSlice && !isDispatchedFileType(normalized) &&
      meetsFirstReadSymbolThreshold(config.hints.first_read_symbol_policy, config.hints.first_read_symbol_bytes, rereadBytes)) {
      const policyContext = buildReadPolicyContext({ event, normalizedPath: normalized, shownPath: shown, fileSize: rereadBytes, hints: config.hints, window, slice: requestedSlice })
      const policyOutput = firstReadSymbolOutput(evaluateFirstReadSymbolPolicy(policyContext), policyContext, config.hints, false)
      if (policyOutput !== null) return policyOutput
    }
    if (config.hints.log_large_file_hint_outcomes) {
      const pendingSize = takePendingLargeFileHint(normalized)
      if (pendingSize !== null) {
        recordStat('large_file_hint_ignored', 0, 0, undefined, `${normalized} (${pendingSize} bytes) — hint fired but file was fully re-read instead of surgically read`)
      }
    }

    // Whole-file circuit breaker: at most one verbatim/count/format re-read denial per file per compaction epoch. Explicit range refusals instead lock subsequent Read/view slices until the file changes or the session compacts.
    const fileRereadDenyKey = 'reread-file-deny:' + getCompactedAt() + ':' + foldPath(normalized)
    const fileAlreadyDenied = wasHintShown(fileRereadDenyKey)

    // Proof beats the count. Every branch below reasons about how many times this file has been read, and the recent-read protection window exists because that reasoning can be wrong -- it waves through the four most recently read files precisely so a legitimate re-read is never blocked on a guess. Measured over a month of real sessions, 830 Read calls returned a line range the session had already been given, and the largest reason nothing fired was that the file sat inside that window: exactly the case where the bytes are most certainly still in context. So when the bytes are *known* rather than guessed, the guess-protection does not apply, and the read is answered with a pointer at the copy already delivered. Still gated on hints.reread_deny: a user who turned denials off asked for hints, not blocks, and having proof does not change what they asked for.
    if (config.hints.reread_deny) {
      const alreadyServed = alreadyServedOutputId(event, normalized)
      if (alreadyServed !== null && !fileAlreadyDenied) {
        markHintShown(fileRereadDenyKey)
        if (rangeSpan !== undefined) {
          lockReadRange(rangeKey, [rangeSpan.start, rangeSpan.end], rangeIdentity ?? statIdentity(normalized))
        }
        // Credit the bytes this read would actually have delivered, not the whole file: a Read carrying offset/limit was only ever going to hand over its window, and crediting the file would book bytes nothing was ever going to spend.
        const blocked = counterfactualCredit(alreadyServed.bytes)
        recordStat('read_served_deny', blocked, savedTokensFromBytes(blocked))
        recordStat('session_hint', 0, 0)
        // No editAnywayHint here: this file was already read successfully this session (that's the whole premise of "already served"), so Read/Edit's precondition holds only while the file is as it was: once something outside the session changes it, Claude Code's Edit fails "modified since read" and the failed-edit mark at the top of this handler lets the repair Read pass.
        const alreadyServedMessage =
          'Every line of this file this read would return was already served in this session, byte for byte. ' +
          'Recall it with `token-goat bash-output ' + alreadyServed.id + ' --full`, or pull just the part you need with ' +
          realSymbolReadHint(normalized, shown) + '.' +
          ' Do not attempt to re-read this file with shifted or different line ranges.'
        // A ranged read locked its range above, and that lock stays a deny on Hermes; only a whole-file re-read is a read-dedup refusal.
        return rangeSpan !== undefined ? denyOutput(alreadyServedMessage) : readDedupDeny(alreadyServedMessage)
      }

      const prevRanges = getFileLineRanges(normalized)
      if (window.isExplicitSlice && window.offset !== undefined && window.limit !== undefined) {
        const start = window.offset
        const end = window.offset + window.limit - 1
        const containing = prevRanges.find(([s, e]) => s <= start && e >= end)
        if (containing !== undefined) {
          // A prior overlapping range only proves this span was served before, never that it still matches disk: an edit outside this session (another tool, another process, the user's own editor) can land between the two reads with nothing here to observe it. Reuse the same snapshot-fingerprint mechanism the whole-file "unchanged since last read" check above relies on rather than trusting the recorded range alone; only a confirmed byte-for-byte match denies.
          const snapDiff = snapshotDiffOnce()
          const denyRangeReread = (): HookOutput => {
            markHintShown(fileRereadDenyKey)
            lockReadRange(rangeKey, [start, end], rangeIdentity ?? statIdentity(normalized))
            const blocked = counterfactualCredit(rereadCreditBasis)
            recordStat('read_served_deny', blocked, savedTokensFromBytes(blocked))
            recordStat('session_hint', 0, 0)
            const [cStart, cEnd] = containing
            const rangeNote = (cStart === start && cEnd === end)
              ? 'Lines ' + start + '..' + end + ' of this file were already read this session. '
              : 'Lines ' + start + '..' + end + ' of this file were already read this session (served within lines ' + cStart + '..' + cEnd + '). '
            return denyOutput(
              rangeNote +
              'Pull just the part you need with ' + realSymbolReadHint(normalized, shown, { start, end }) + '.' +
              ' Do not attempt to re-read this file with shifted or different line ranges.',
            )
          }
          if (snapDiff.kind === 'unchanged') {
            return denyRangeReread()
          }
          if (snapDiff.kind === 'none') {
            // No snapshot exists to diff against -- postReadHandler only snapshots doc/artifact/diffable-source files up to 256KB, so a large file or an unsnapshotted extension (.html, .csv, .log, ...) always lands here. Fall back to the file identity (size + mtimeMs + a hash of files up to 2 MiB) captured when the range was recorded: if the stat moved, an edit happened between the two reads and the ranges must not keep denying; if it matches, only the hash can say the bytes are the same, so a file without one is read through and its ranges dropped; if no identity was ever recorded (legacy session state predating this field), deny as the pre-range-identity code did.
            const recordedIdentity = getFileLineRangeIdentity(normalized)
            let currentIdentity: { size: number; mtimeMs: number } | undefined
            try {
              const st = fs.statSync(onDisk)
              currentIdentity = { size: st.size, mtimeMs: st.mtimeMs }
            } catch {
              currentIdentity = undefined
            }
            // No recorded identity (a session saved before ranges carried one) is unknown, and unknown is read through: the reset below lets this read proceed and the post hook records an identity with a hash for the next one.
            if (recordedIdentity !== undefined && currentIdentity !== undefined && recordedIdentity.size === currentIdentity.size && recordedIdentity.mtimeMs === currentIdentity.mtimeMs) {
              // An equal stat is not proof: a same-size rewrite that kept or restored the mtime matches it too. Only the hash taken when the ranges were recorded denies; a file without one (too large to hash) is unknown, and an unknown file is read through, the extra read being the cost.
              if (rangeContentVerdict(normalized, hashNow) === 'same') return denyRangeReread()
            }
            resetFileLineRanges(normalized)
          } else {
            // Content confirmed changed (kind 'diff'): the recorded ranges no longer describe what disk holds, so they must not keep denying this or any other overlapping read of this file. Drop them and let the read proceed to fresh content.
            resetFileLineRanges(normalized)
          }
        }
      }

      // Item 2.5: sequential line-range paging on source files and docs/XML (3+ slices read so far)
      const isPagingTracked = isSourceExt || /\.(md|mdx|markdown|rst|xml|dtsx|ampkg|xaml)$/i.test(basename)
      // The first paging refusal locks all further explicit slices in this epoch, even shifted retries.
      const pagingWindowSpan = requestedSliceSpan(window)
      // The chain is the slices already read plus the one being asked for: three contiguous slices followed by a jump elsewhere in the file are not paging.
      const isSequentialChain = pagingWindowSpan !== undefined && isSequentialPagingChain([...prevRanges, [pagingWindowSpan.start, pagingWindowSpan.end]], 4)
      if (isPagingTracked && window.isExplicitSlice && prevRanges.length >= 3 && isSequentialChain && pagingWindowSpan !== undefined) {
        lockReadRange(rangeKey, [pagingWindowSpan.start, pagingWindowSpan.end], rangeIdentity ?? statIdentity(normalized))
        recordStat('read_count_deny', rereadCredit, savedTokensFromBytes(rereadCredit))
        recordStat('session_hint', 0, 0)
        // Preserve the requested window, even inside a much larger symbol; never expand to its body.
        const hint = 'For lines ' + pagingWindowSpan.start + '..' + pagingWindowSpan.end + ', run `token-goat read ' +
          quotedArg(shown + '@' + pagingWindowSpan.start + '-' + pagingWindowSpan.end) + '`' + (structureCommandsRun(normalized) ? '; `token-goat skeleton ' + quotedArg(shown) + '` maps the rest.' : '.') +
          (isSourceExt ? '' : ' ' + surgicalHint(normalized, basename, lineCountForSurgicalHint(normalized)))
        return denyOutput(
          'Sequential line-range paging detected on ' + readSubject(normalized, hint) + ' (' + (prevRanges.length + 1) + ' slices read). ' + hint +
          editedPagingHint +
          ' Further line-range Read/view requests are blocked.',
        )
      }
      const recentRanges = getRecentReadRanges(rangeKey)
      if (rangeSpan !== undefined && hasHighIouOverlap([rangeSpan.start, rangeSpan.end], recentRanges)) {
        lockReadRange(rangeKey, [rangeSpan.start, rangeSpan.end], rangeIdentity ?? statIdentity(normalized))
        recordStat('session_hint', 0, 0)
        return denyOutput(
          'deny: overlapping line-range paging detected. Use ' +
          realSymbolReadHint(normalized, shown, rangeSpan) + '.',
        )
      }
      if (rangeSpan !== undefined && evaluateRangeEvasion({
        span: [rangeSpan.start, rangeSpan.end], served: recentRanges,
        denied: getReadRangeDenials(rangeKey),
      }) !== null) {
        lockReadRange(rangeKey, [rangeSpan.start, rangeSpan.end], rangeIdentity ?? statIdentity(normalized))
        const lockCount = recordReadRangeLockRefusal(rangeKey)
        recordStat('session_hint', 0, 0)
        return denyOutput(rangeLockMessage(shown, [rangeSpan.start, rangeSpan.end], lockCount))
      }
    }

    // session_hint is recorded per-branch below, only where a deny actually returns or the final quietContextOutput will actually be visible -- recording it unconditionally here (as this used to) over-counted the ledger on every quiet-hours re-read that degraded to passOutput(), including protected/non-denying re-reads whose only possible output is that same quiet-hours-degradable fallback note. Session tracking above is unaffected either way; only this stat's accounting changes.

    // All deny branches below are gated on hints.reread_deny -- with it disabled, a re-read still gets recorded/stat'd above (session tracking is unaffected) but never blocked, only hinted via the contextOutput fallback at the bottom of this block. Which whole-file deny below fired, and whether the file it refused still held what the session last read (rereadIdentity). These denies decide from the read count alone, so this row is what tells a deny that saved a redundant read apart from one that withheld a changed file. Zero bytes: a measurement, not a saving.
    const bookDenyIdentity = (branch: string): void => {
      const { identity, basis } = rereadIdentity(sessionStateKey(event), normalized, entry)
      recordStat('reread_deny_identity', 0, 0, undefined, `branch=${branch} identity=${identity} basis=${basis} edited=${entry?.wasEdited === true ? 1 : 0}`)
    }
    // A whole-file re-read deny never fires on a file shown to have changed since the read the model holds (snapshot bytes, else size and mtime); that Read goes through. 'unknown' only arises for a file that is gone or was empty, where a deny withholds nothing.
    const knownChanged = rereadIdentity(sessionStateKey(event), normalized, entry).identity === 'changed'
    if (config.hints.reread_deny && !protectedRead && !knownChanged && !truncatedRereadPassesThrough(event, normalized)) {
      // Item 1: file was truncated on last read — surgical reads only, gated on hints.truncated_read_min_lines (same gate as the doc/source diff-on-reread branch above) so a small file that happened to trip the token-based truncation marker doesn't get denied for a redirect that wouldn't help it.
      if (!window.isExplicitSlice && wasFileTruncatedThisSession(normalized)) {
        if (estimateTruncatedLineCount(normalized) >= config.hints.truncated_read_min_lines) {
          recordStat('session_hint', rereadCredit, savedTokensFromBytes(rereadCredit), undefined, 'reread-truncated-deny')
          bookDenyIdentity('truncated')
          return readDedupDeny(truncatedReadDenyMessage(normalized))
        }
        const unseen = truncatedUnseenRange(normalized)
        if (unseen !== null) {
          recordStat('session_hint', rereadCredit, savedTokensFromBytes(rereadCredit), undefined, 'reread-truncated-repeat-deny')
          bookDenyIdentity('truncated-repeat')
          return readDedupDeny(truncatedRepeatDenyMessage(normalized, unseen))
        }
      }

      // Item 2: any .md/.mdx/.markdown/.rst already read this session is denied on 2nd+ read regardless of size Sliced/ranged reads (carrying offset/limit) are surgical already and are left alone. Also requires a prior *whole-file* read (fullReads >= 1): a file touched only by narrow slices so far has never actually been read in full, so this unranged read is its first real full read, not a re-read.
      if (!window.isExplicitSlice && fullReads >= 1 && /\.(md|mdx|markdown|rst)$/i.test(basename)) {
        recordStat('session_hint', rereadCredit, savedTokensFromBytes(rereadCredit), undefined, 'reread-doc-deny')
        bookDenyIdentity('doc')
        // No editAnywayHint here: this branch only fires inside the wasFileReadThisSession block above, so a prior real Read already satisfied Read/Edit's precondition -- a plain Edit works fine.
        const consumedSections = getConsumedSectionTargets(normalized)
        const target = hintTarget(normalized, 'section', { consumedSections })
        const nextStep =
          !target.real && consumedSections.size > 0
            ? `token-goat outline ${quotedArg(shown)}`
            : target.real
              ? addSectionReadReceipt(sectionOrRangeCommand(shown, target))
              : sectionOrRangeCommand(shown, target)
        return readDedupDeny(leadWithCommand(
          nextStep,
          'to read one section',
          'Markdown file already read this session.' + priorOutputRecallHint(normalized),
        ))
      }

      // Structured re-read denial: .json / .html files >= 8KB already read this session (fullReads >= 1: same reasoning as the markdown branch above)
      if (!window.isExplicitSlice && fullReads >= 1 && /\.(json|jsonc|html|htm)$/i.test(basename) && rereadBytes >= 8192) {
        const hint = surgicalHint(normalized, basename, lineCountForSurgicalHint(normalized, rereadBytes))
        recordStat('session_hint', rereadCredit, savedTokensFromBytes(rereadCredit), undefined, 'reread-structured-deny')
        bookDenyIdentity('structured')
        return readDedupDeny((hint + ' ' + sentenceStart(readSubject(normalized, hint)) + ' was already read this session (' + reads + ' ' + plural + ').' + priorOutputRecallHint(normalized)).trimStart())
      }

      // Count-based deny: 3rd+ read of source files — even small ones that the size threshold misses
      if (isSourceExt && fullReads >= 2 && !fileAlreadyDenied) {
        if (isHermesWholeFileRead(event)) return hermesRereadPassFor(event, normalized)
        markHintShown(fileRereadDenyKey)
        // read_count_deny carries the credit for this blocked read. Both it and session_hint map to SOURCE_HINT (see stats.ts's KIND_TO_SOURCE), so a second, non-zero session_hint row here would double the same blocked bytes into the by_source rollup that hint-stats reads -- one deny, one blocked read, one credit. session_hint is still recorded (at 0, 0) so this branch stays visible in its own per-kind breakdown.
        recordStat('read_count_deny', rereadCredit, savedTokensFromBytes(rereadCredit))
        recordStat('session_hint', 0, 0)
        bookDenyIdentity('source-count')
        // No editAnywayHint here: this branch only fires inside the wasFileReadThisSession block above, so a prior real Read already satisfied Read/Edit's precondition -- a plain Edit works fine.
        return readDedupDeny((surgicalHint(normalized, basename, lineCountForSurgicalHint(normalized)) + ' Tried to read this file ' + reads + ' times already.' + priorOutputRecallHint(normalized) + ' Do not attempt to re-read this file with shifted or different line ranges.').trimStart())
      }
    }

    const hint = surgicalHint(normalized, basename, lineCountForSurgicalHint(normalized))
    // Small cut-short file: its first repeat, or a ranged read past the head, is not a count-deny.
    const truncatedSmallServed = wasFileTruncatedThisSession(normalized) && estimateTruncatedLineCount(normalized) < config.hints.truncated_read_min_lines && (window.isExplicitSlice ? cutShortReadReachesUnseen(window, normalized) : truncatedRepeatsServed(normalized) < 1)
    if (config.hints.reread_deny && !protectedRead && !knownChanged && !isSmallUnseenSlice && ((fullReads >= 1 && rereadBytes >= config.hints.reread_deny_min_bytes) || fullReads >= 2) && !fileAlreadyDenied && !truncatedSmallServed) {
      if (isHermesWholeFileRead(event)) return hermesRereadPassFor(event, normalized)
      markHintShown(fileRereadDenyKey)
      recordStat('session_hint', rereadCredit, savedTokensFromBytes(rereadCredit), undefined, 'reread-count-deny')
      bookDenyIdentity('count')
      // No editAnywayHint here: this branch only fires inside the wasFileReadThisSession block above, so a prior real Read already satisfied Read/Edit's precondition -- a plain Edit works fine.
      return readDedupDeny((hint + ' ' + sentenceStart(readSubject(normalized, hint)) + ' was already read this session (' + reads + ' ' + plural + ').' + priorOutputRecallHint(normalized) + ' Do not attempt to re-read this file with shifted or different line ranges.').trimStart())
    }
    // Only counted when the note actually reaches the caller -- quietContextOutput silently degrades to passOutput() during hints.quiet_hours, and recording unconditionally (as this used to) over-counted the ledger on every quiet-hours re-read that produced no visible output at all. Zero bytes, deliberately: this branch does NOT block the read. The note is appended and the Read still proceeds, so the file's full contents reach the model anyway and the hint text is spent on top of them -- crediting rereadCredit here booked the entire file as saved on the one path where nothing was. The event is still recorded (count, not bytes) because how often the soft note fires is worth knowing; what it is worth is separately measurable through hint-stats' acted-on tracking, which is the only thing that can tell whether the note ever changed what the model did next.
    const pagingWindow = readRequestedSliceWindow(event)
    const activeRanges = [...getFileLineRanges(normalized)]
    const activeSpan = requestedSliceSpan(pagingWindow)
    const isSequentialNote = activeSpan !== undefined && isSequentialPagingChain([...activeRanges, [activeSpan.start, activeSpan.end]], 3)
    const pagingNote = (pagingWindow.isExplicitSlice && activeRanges.length >= 2 && isSequentialNote)
      ? ' Sequential line-range paging detected (' + (activeRanges.length + 1) + ' slices read). Stop paging; use ' +
        realSymbolReadHint(normalized, shown, activeSpan) + (structureCommandsRun(normalized) ? ' or `token-goat skeleton ' + quotedArg(shown) + '` for structure' : '') + '.' + editedPagingHint
      : ''
    // A ranged Read whose window touches no line served before, with no whole-file read behind it, hands over lines the model has never seen: the already-read note would be false.
    const windowIsNew = isUnseenWindow(pagingWindow, activeRanges, cutShortReadReachesUnseen(pagingWindow, normalized) ? 0 : fullReads)
    if (windowIsNew) {
      recordActualSlice(event, normalized, hashNow)
      if (pagingNote === '') return passOutput()
      if (!isWithinQuietHours(config.hints.quiet_hours)) {
        recordStat('session_hint', 0, 0)
      }
      return quietContextOutput(pagingNote.trimStart(), [shown])
    }
    // A whole Read when only slices were read before (or the last whole read predates a compaction) hands over text the model does not hold: it is a first read, so it falls through to the first-read gates below instead of drawing a note that says it was read already.
    if (fullReads !== 0 || pagingWindow.isExplicitSlice) {
      if (!isWithinQuietHours(config.hints.quiet_hours)) {
        recordStat('session_hint', 0, 0)
      }
      recordActualSlice(event, normalized, hashNow)
      const markdownSectionPath = /\.(md|mdx|markdown|rst)$/i.test(basename)
      const consumedSections = markdownSectionPath ? getConsumedSectionTargets(normalized) : new Set<string>()
      const sectionTarget = _isDocFile(normalized)
        ? hintTarget(normalized, 'section', { consumedSections })
        : null
      const sectionExhausted = markdownSectionPath && sectionTarget !== null && !sectionTarget.real && consumedSections.size > 0
      const sectionCommand =
        sectionTarget === null
          ? firstLinesCommand(shown)
          : sectionExhausted
            ? `token-goat outline ${quotedArg(shown)}`
            : sectionTarget.real
              ? addSectionReadReceipt(sliceCommand(shown, sectionTarget))
              : firstLinesCommand(shown)
      const coverage = describeReadCoverage({
        wholeFile: holdsWholeFile({ fullReads, truncated: wasFileTruncatedThisSession(normalized), knownChanged }),
        ranges: knownChanged ? [] : activeRanges,
      })
      const rereadNote = 'Note: ' + readSubject(normalized, sectionCommand + pagingNote) + ' was already read this session (' + reads + ' ' + plural + ').' + (coverage === '' ? '' : ' ' + coverage)
      return quietContextOutput(
        leadWithCommand(sectionCommand, sectionExhausted ? 'to navigate the document' : sectionTarget?.real ? 'to read one section' : 'to read its first lines', rereadNote) + pagingNote,
        [shown],
      )
    }
  }

  const size = statSize(onDisk)

  // First-read symbol-aware policy: evaluate files with size >= first_read_symbol_bytes (default 50KB) on broad/whole-file reads when indexed symbols or headings exist.
  if (
    event.toolName !== 'Grep' &&
    size !== null &&
    !wasFileReadThisSession(normalized) &&
    !isImageAsset &&
    !isDispatchedFileType(normalized)
  ) {
    const hints = loadConfig().hints
    const policyContext = buildReadPolicyContext({ event, normalizedPath: normalized, shownPath: shown, fileSize: size, hints })
    const policyOutput = firstReadSymbolOutput(evaluateFirstReadSymbolPolicy(policyContext), policyContext, hints, true, hashNow)
    if (policyOutput !== null) return policyOutput
  }

  // Grep never reads/returns the whole file — its cost is the search pattern's match count, not the file's total size (same rationale as the re-read dedup exemption above), and estimateRequestedSlice() always reports 'unbounded' for it (no offset/limit on its schema), which would otherwise gate it on the full file size and hard-deny it with an "edit it anyway" message that makes no sense for a search operation.
  if (
    event.toolName !== 'Grep' &&
    size !== null &&
    size >= LARGE_FILE_BYTES &&
    !isImageAsset &&
    !isDispatchedFileType(normalized)
  ) {
    // A genuine, bounded offset/limit request gates on the requested slice's size instead of the whole file's — a small window into a huge file should be let through. Whole-file requests (no offset/limit, or an unboundable window) keep gating on the real file size.
    const slice = estimateRequestedSlice(event, normalized)
    const gateSize = slice.kind === 'bytes' ? Math.min(slice.bytes, size) : size

    if (gateSize < LARGE_FILE_BYTES) {
      recordActualRead(event, normalized)
      recordActualSlice(event, normalized, hashNow)
      return passOutput()
    }

    const kb = toKB(size)
    const config = loadConfig()
    const hint = surgicalHint(normalized, basename, 1000)
    if (gateSize >= largeFileDenyBytes(event) && !readOverridesLargeFileDeny(event, normalized, onDisk)) {
      // The read is blocked outright, so it never actually happened — don't record it against re-read dedup. Otherwise a retry (this hook doesn't distinguish offset/limit params from a plain re-read) hits "already read this session" instead of this same actionable deny, leaving no way to follow its own advice.
      const denyCredit = counterfactualCredit(size)
      recordStat('session_hint', denyCredit, savedTokensFromBytes(denyCredit), undefined, 'large-file-deny')
      const advice = describeSliceAdvice(slice, normalized) + ' ' + editAnywayHint(normalized)
      return denyOutput((hint + ' ' + sentenceStart(readSubject(normalized, hint + advice)) + ' is very large (' + kb + 'KB). ').trimStart() + advice)
    }
    recordActualRead(event, normalized)
    recordActualSlice(event, normalized, hashNow)
    if (!meetsSavingsFloor(size)) {
      // Refused on price, not absence: the file is real, it sits under the deny threshold, and a surgical hint was already composed above, so the only thing that stopped it reaching the caller was the floor. `read_structural_nav` is the category classifyReadHint assigns the text this would have emitted -- it carries none of the "already read" phrasing that routes to read_reread_dedup -- so the declined rows key to the same population as the shown ones.
      logSuppressedDetection('read_structural_nav', event.sessionId, normalized)
      return passOutput()
    }
    if (config.hints.log_large_file_hint_outcomes) {
      recordLargeFileHintPending(normalized, size)
    }
    // Only counted when the hint actually reaches the caller -- quietContextOutput silently degrades to passOutput() during hints.quiet_hours, and recording unconditionally here (as this used to, before the deny-gate check above) over-counted the session_hint ledger on every quiet-hours large-file read that produced no visible hint at all. Zero bytes for the same reason as the re-read note above: this is advisory, not a block. The Read proceeds and the whole file reaches the model anyway, so the hint is a cost, not a saving; the event is still counted because how often it fires is worth knowing.
    if (!isWithinQuietHours(config.hints.quiet_hours)) {
      recordStat('session_hint', 0, 0)
    }
    return quietContextOutput((hint + ' ' + sentenceStart(readSubject(normalized, hint)) + ' is large (' + kb + 'KB).').trimStart() + contextPressureAdvisorySuffix(event), [shown])
  }

  // Universal file type handler (catch-all for non-code, non-markdown large files)
  const fileTypeExt = path.extname(normalized).slice(1).toLowerCase()
  const fileStatSize = size ?? statSize(onDisk) ?? 0
  const isKnownFileType = DISPATCHED_FILE_TYPE_EXTS.has(fileTypeExt)
  // Same Grep exemption as the large-file gate above: this catch-all's per-type handlers (handleTxt/handleCsv/handleHtml/handleGenericLarge/handlePdf/handleOfficeBinary) block purely on the whole file's size/type, with no notion of a search pattern — without this, a Grep call would fall through from the exempted gate above straight into an equally tool-blind deny here for any large .txt/.log/.csv/.html/binary file.
  if (
    event.toolName !== 'Grep' &&
    !isImageAsset &&
    (isKnownFileType || fileStatSize >= FILE_TYPE_THRESHOLDS.generic)
  ) {
    // Same offset/limit honoring as above: gate the per-type handlers (handleTxt/handleCsv/ handleHtml/handleGenericLarge) on the requested slice's size when one was given.
    const ftSlice = estimateRequestedSlice(event, normalized)
    const ftEffectiveLength = ftSlice.kind === 'bytes' ? Math.min(ftSlice.bytes, fileStatSize) : fileStatSize
    let ftContent = ''
    let ftBytes: Buffer = Buffer.alloc(0)
    // Only the head of a text file past the scan cap is read: it sizes the window the deny names and the one a repeat inlines, and nothing else of the file is loaded.
    let ftHead: Buffer | undefined
    // Guarded the same way every other full-content fs.readFileSync in this file is (see SLICE_ESTIMATE_SCAN_CAP_BYTES's other call sites above) -- without this, a multi-GB .csv/.txt/.log/.html file (isKnownFileType is unconditional on size) would be read into a JS string in full on every single call, even a cheap bounded offset/limit request whose small ftEffectiveLength was always going to pass every handler's length-gate below without ever touching content.
    if (!BINARY_FILE_TYPE_EXTS.has(fileTypeExt) && fileStatSize <= SLICE_ESTIMATE_SCAN_CAP_BYTES) {
      try {
        // The preimage reader adopts bounded raw bytes for the range hash as well as dispatch.
        ftBytes = readPreimageBytes()
        ftContent = readPreimageText()
      } catch {
        // best-effort — empty content will pass through
      }
    } else if (TEXT_FILE_TYPE_EXTS.has(fileTypeExt) && fileStatSize > SLICE_ESTIMATE_SCAN_CAP_BYTES) {
      ftHead = readFilePrefix(onDisk, TEXT_PREFIX_PROBE_BYTES)
    }
    // A `.db` or `.db3` file is told from a database by its first 16 bytes; the probe is bounded and runs only for a regular file of those two extensions.
    const dbHead = (fileTypeExt === 'db' || fileTypeExt === 'db3') && statSize(onDisk) !== null ? readFilePrefix(onDisk, 16) : undefined
    const ftResult = dispatchFileTypeHandler(normalized, ftContent, ftEffectiveLength, fileTypeHost(event), ftHead ?? dbHead, (format) => queryPathArg(normalized, format, ftContent === '' ? undefined : ftContent))
    if (ftResult?.shouldBlock && !readOverridesFileTypeDeny(event, fileTypeExt, TEXT_FILE_TYPE_EXTS.has(fileTypeExt), onDisk)) {
      // Blocked read never happened — don't count it against re-read dedup. These messages (large txt/log/csv/generic) tell the caller to retry with offset/limit; recording the read here would make that retry hit the "already read this session" deny instead, with no way to ever read the file.
      const escalated = escalateRepeatedFileTypeDeny(event, normalized, ftHead === undefined ? { bytes: ftBytes, complete: true } : { bytes: ftHead, complete: false })
      return denyOutput(escalated ?? ftResult.message)
    }
  }

  // Lightweight pre-tool-call nudge for XML/DTSX/AMPKG/XAML, Markdown, PowerShell, and indexed non-image files read across >80%. Large CSV, PDF, and Office files use the universal handler.
  const isXmlNudge = /\.(xml|dtsx|ampkg|xaml)$/i.test(basename)
  const isDocNudge = /\.(md|mdx|markdown)$/i.test(basename)
  const isScriptNudge = /\.(ps1|psm1)$/i.test(basename)

  // Grep is exempt from pre-read nudges: it performs content searches, not reads.
  if (
    event.toolName !== 'Grep' &&
    !isImageAsset &&
    !BINARY_FILE_TYPE_EXTS.has(fileTypeExt) &&
    (!isKnownFileType || isXmlNudge)
  ) {
    const reqWindow = readRequestedSliceWindow(event)
    const lineCount = lineCountForSurgicalHint(normalized, fileStatSize, readPreimageText)
    const isSubstantial = fileStatSize >= 5 * 1024 || lineCount >= 50
    const isSpanningOver80 = !reqWindow.isExplicitSlice ||
      (reqWindow.limit !== undefined && lineCount > 0 && reqWindow.limit / lineCount >= 0.8)

    let isIndexedFile = false
    if (isSpanningOver80 && isSubstantial) {
      try {
        isIndexedFile = getFileEntry(normalized) !== null || (filePath !== undefined && getFileEntry(filePath) !== null)
      } catch {
        isIndexedFile = false
      }
    }

    // Markdown files with < 3 headings are allowed to pass through without pre-read nudge unless explicitly paged
    let isDocEligible = isDocNudge && (reqWindow.isExplicitSlice || lineCount >= 50)
    if (isDocEligible && !reqWindow.isExplicitSlice) {
      try {
        let content = ''
        if (fileStatSize <= SLICE_ESTIMATE_SCAN_CAP_BYTES) {
          content = readPreimageText()
        }
        const headings = extractMarkdownHeadings(content)
        if (headings.length < 3) {
          isDocEligible = false
        }
      } catch {
        // fail-soft
      }
    }

    const shouldNudge = (isXmlNudge || isDocEligible || isScriptNudge || isIndexedFile) &&
      !isWithinQuietHours(config.hints.quiet_hours) &&
      (reqWindow.isExplicitSlice || isSubstantial)

    if (shouldNudge) {
      recordActualRead(event, normalized)
      recordActualSlice(event, normalized, hashNow)
      recordStat('session_hint', 0, 0)
      const isTestFile = /\.(tests|test)\.(ps1|[jt]sx?|py)$/i.test(basename)
      let docSectionCommand = ''
      let docSectionExhausted = false
      if (isDocNudge) {
        const consumedSections = getConsumedSectionTargets(normalized)
        const target = hintTarget(normalized, 'section', { consumedSections })
        docSectionExhausted = !target.real && consumedSections.size > 0
        docSectionCommand = docSectionExhausted
          ? `token-goat outline ${quotedArg(shown)}`
          : target.real
            ? addSectionReadReceipt(sectionOrRangeCommand(shown, target))
            : sectionOrRangeCommand(shown, target)
      }
      const nudge = isXmlNudge
        ? `Note: token-goat available for this file type, consider xml-outline first: \`token-goat xml-outline ${quotedArg(shown)}\``
        : isDocNudge
        ? `Note: token-goat available for this file type, consider ${docSectionExhausted ? 'outline' : 'section'} first: \`${docSectionCommand}\``
        : isTestFile
        ? `Note: token-goat available for this test file, consider surgical read first: \`${sectionOrRangeCommand(shown, hintTarget(normalized, 'symbol'))}\` or \`token-goat skeleton ${quotedArg(shown)}\``
        : isScriptNudge
        ? `Note: token-goat available for this PowerShell file, consider surgical read first: \`${sectionOrRangeCommand(shown, hintTarget(normalized, 'symbol'))}\` or \`token-goat skeleton ${quotedArg(shown)}\``
        : `Note: token-goat has this file indexed (>80% read), consider surgical read first: ${surgicalHint(normalized, basename, lineCount)}`
      return quietContextOutput(nudge, isXmlNudge ? undefined : [shown])
    }
  }

  recordActualRead(event, normalized)
  recordActualSlice(event, normalized, hashNow)
  return passOutput()
}

/** Records the one refusal a state key gets per image identity; false lets the Read pass. */
function takeImageRefusal(event: HookEvent, target: string): boolean {
  let identity: string
  try {
    identity = fileIdentity(fs.statSync(target, { bigint: true }))
  } catch {
    // The file vanished since the size check: pass it so the host reports the missing file.
    return false
  }
  const sessionId = getSessionId()
  const stateKey = sessionStateKey(event)
  if (hasImageRefusal(sessionId, stateKey, target, identity)) return false
  return recordImageRefusal(sessionId, stateKey, target, identity)
}

/** Public wrapper: intercepts every `context` (hint) output from {@link preReadHandlerInner} for efficacy tracking/suppression — see hint_stats.ts's module doc comment. */
export function preReadHandler(event: HookEvent): HookOutput {
  const rawGrepPath = event.toolName === 'Grep' ? event.toolInput['path'] : undefined
  const target = getReadTarget(event) ??
    (typeof rawGrepPath === 'string' && rawGrepPath !== ''
      ? resolveEventPath(event, rawGrepPath)
      : undefined)
  // Before any path metadata lookup: declined and host-denied paths pass through untouched.
  if (preToolPathDeclined(event, target)) return passOutput()
  if (target !== undefined && hookReadDenied(target, getCwd(event))) return passOutput()
  if (
    (event.toolName === 'Read' || event.toolName === 'view') &&
    target !== undefined &&
    isImagePath(target) &&
    !hasImageProbe(getSessionId(), target)
  ) {
    // Keep successful shrink Reads and the large-image overlap on their existing Read path.
    const shrinkReadAlreadyRecorded =
      event.toolName === 'Read' && wasFileReadThisSession(target)
    const largeImageRead =
      event.toolName === 'Read' && (statSize(target) ?? 0) >= largeFileDenyBytes(event)
    // A missing image, one a permission rule covers, or one whose ledger cannot take a write passes: the host reports or asks, and a deny that cannot lift never fires.
    const gateDenies = !shrinkReadAlreadyRecorded && !largeImageRead && statSize(target) !== null &&
      !readHintCrossesRule(detectHarness(), getCwd(event) ?? process.cwd(), [target]) &&
      imageProbeLedgerAcceptsWrites(getSessionId())
    if (gateDenies && takeImageRefusal(event, target)) {
      const imagePath = displaySafePath(normalizePath(target))
      return denyOutput(
        `Image gate: run ${fencedCommand('token-goat image-meta ' + quotedArg(imagePath))} (and ${fencedCommand('token-goat image-text ' + quotedArg(imagePath))} if reading text/OCR) before opening an image with view/Read. Re-run view afterwards only if pixel layout/color inspection is still needed. This refusal happens once per image; a second Read is allowed.`,
      )
    }
  }
  // A host-denied path gets no diff, hint or snapshot: the call passes through to the host.
  const before = isReadEvent(event) && target !== undefined ? getSessionFileEntry(target) : undefined
  // Read before the inner decision records this call's own read, so a re-read is one the file was read for earlier.
  const priorRead = isHermesWholeFileRead(event) && event.toolName === 'Read' && target !== undefined && wasFileReadThisSession(target)
  // Let the content-aware policy decide re-reads. A second count-only gate here bypasses changed-file checks, exact-output redirects, configuration, and the range/whole-file circuit breakers that prevent repeated denial loops.
  const deferred: PreReadDeferred = {}
  const journal: Parameters<typeof writeStat>[] = []
  const outerJournal = statJournal
  const evasionBefore = exportReadRangeEvasion()
  statJournal = journal
  let output: HookOutput
  try {
    output = preReadHandlerInner(event, deferred)
  } finally {
    statJournal = outerJournal
  }
  // A refusal a host rule turns into a pass never reached the model: its stat rows and range lock are not booked.
  const droppedByRule = output.hookType !== 'pass' && target !== undefined && readHintCrossesRule(detectHarness(), getCwd(event) ?? process.cwd(), [target])
  if (droppedByRule) importReadRangeEvasion(evasionBefore)
  else for (const args of journal) recordStat(...args)
  // Ruling 23: Hermes has no blocking answer short of exit 2, so a re-read it asked for gets the read-dedup text on the result, never a deny.
  if (output.hookType === 'deny' && priorRead && target !== undefined && readDedupDenies.has(output)) output = hermesRereadPassFor(event, normalizePath(target))
  // Only a pass leaves room for it: every gate that fired has already answered, and a hint or deny of its own outranks an advisory about cached evidence.
  if (output.hookType === 'pass' && deferred.crossSessionHint !== undefined) output = deferred.crossSessionHint()
  const advisory = output.hookType === 'pass' ? (deferred.evidenceAdvisory?.() ?? null) : null
  if (advisory !== null && advisory.hookType !== 'pass') output = advisory
  // Every hint here names a token-goat command that reads the file itself, so on a path a deny or ask rule covers it would lead around the rule: Claude Code answers the call on its own.
  if (droppedByRule || (output.hookType !== 'pass' && target !== undefined && readHintCrossesRule(detectHarness(), getCwd(event) ?? process.cwd(), [target]))) return passOutput()
  // The re-read denies record the Read before refusing it; one that hands over neither the file nor a diff of it left the model holding what it held, so the read is taken back and a repeated refusal neither inflates the counts it quotes nor the manifest's re-read tally.
  if (output.hookType === 'deny' && isReadEvent(event) && target !== undefined && !DELIVERS_CONTENT_RE.test(output.message) && !output.message.includes(SNAPSHOT_DIFF_LEAD)) {
    unrecordRefusedRead(target, before)
  } else if (output.hookType === 'deny' && isReadEvent(event) && target !== undefined) {
    // No post event follows a denied call, and this deny put the content in front of the model, so the booking is the delivery.
    confirmFileReadDelivered(target, toolUseIdOf(event))
  }
  if (advisory !== null && output === advisory) recordStat('evidence_cache_hit', 0)
  const tracked = applyHintTracking(event, output, classifyReadHint)
  // A heading tree that hint tracking replaced with a pass never reached the model, so it does not count as shown.
  if (tracked.hookType === 'context') deferred.markdownHeadingHint?.()
  return tracked
}

// The image Read shrink loads image_shrink.ts and the image engine only for a Read of an image path. It is registered ahead of preReadHandler, where evaluating image_shrink.ts used to register it, so a delivered shrink still answers before the Read is counted.
async function deferredPreReadImage(event: HookEvent): Promise<HookOutput> {
  const filePath = getFilePath(event)
  if (filePath === undefined || !isImagePath(filePath)) return passOutput()
  return (await import('./image_shrink.js')).preReadImageHandler(event)
}
registerHook('pre_tool_use', loadingHiddenRuleCheck(deferredPreReadImage), { toolName: 'Read' })
registerHook('pre_tool_use', preReadHandler, { toolName: 'Read' })
registerHook('pre_tool_use', preReadHandler, { toolName: 'view' })
registerHook('pre_tool_use', preReadHandler, { toolName: 'Grep' })

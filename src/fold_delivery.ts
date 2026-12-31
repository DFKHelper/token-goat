/** Turning a delivered slice of a source file into a folded one: pick the spans, render the notices. Split out of hooks_read.ts when the shell read path became a second caller. The two surfaces gate very differently (a Read is a whole file with a numbered rendering around it, a shell read is bare text from a command that may or may not pin its line numbers) but everything between "here are the delivered rows" and "here is the folded text" is identical, and that middle is where the index-freshness rule and the notice wording live. One copy, so a change to either reaches both. */
import { countNoun } from './util.js'
import { canQuoteArg, quotedArg, stripUnsafeSuggestions } from './hint_suggestion_guard.js'
import { readFileSync, statSync } from 'node:fs'

import { commentSyntaxFor, mergeFolds, planBodyFolds, planCommentFolds, planProseFolds, type BodyFold, type FoldSpan } from './code_fold.js'
import { loadConfig } from './config.js'
import { fingerprintFile } from './fingerprint.js'
import { meetsSavingsFloor } from './hint_stats.js'
import { enqueueDirtyPathSafe } from './hooks_index.js'
import { isVirtualIndexedPath } from './indexed_source.js'
import { getFileEntry, querySymbols } from './index_reader.js'
import { isTreeSitterAvailable, parseSourceSymbolsTreeSitterOnly, treeSitterCoreAvailable, treeSitterWasNeeded } from './tree_sitter_fold.js'
import { parserStampCurrent } from './stamp_authority.js'
import { globalDbPath } from './constants.js'
import { detectLanguage } from './parser_types.js'
import { displaySafeText, hostPathOfIndexKey } from './paths.js'
import { findContainingSection } from './section_reader.js'

/** Lines kept at the head of each folded body: the declaration plus enough to judge the rest. */
export const BODY_FOLD_KEEP_LINES = 8

/** Shortest function span worth folding, in lines. Measured with this code path over the 162 source files in this repo above 8 KB, against an index written by the same parser build: keep=10/span>=25 removes 34.8% of delivered bytes across 150 files, keep=20/span>=40 removes 25.8% across 126, keep=6/span>=15 removes 41.0% across 152. The aggressive setting cuts into bodies short enough to read at a glance, which is where a fold costs the reader more than it saves; this is the middle one. */
export const BODY_FOLD_MIN_SPAN = 20

/** Rows kept at the head of each folded comment block: enough for the summary a doc block opens with, and for a banner's title. */
export const COMMENT_FOLD_KEEP_LINES = 2

/** Shortest comment block worth folding, in rows. Measured over this repo's 256 source files, holding keep=10/span>=25 fixed and varying only this: >=30 rows adds 2.6 points of first-read savings, >=20 adds 5.1, >=12 adds 9.9, >=8 adds 14.2. The last of those starts folding ordinary eight-line explanations, which is where the notice costs a reader more than the rationale it defers; 12 is the point where a block is an essay rather than a note. */
export const COMMENT_FOLD_MIN_BLOCK = 12

/** Symbols pulled per file for body-fold candidates. Deliberately a real finite cap (unlike graph_commands.ts's ALL_SYMBOLS_IN_FILE_LIMIT, which had to become unbounded because a truncated fetch there fed a caller-attribution verdict): a file past this many symbols just gets fewer bodies folded on this hook path, never a wrong fold, so bounding the per-Read hook cost here is safe. */
const BODY_FOLD_SYMBOL_LIMIT = 10000

/** The line standing in for a folded body. It names the symbol, the exact line range removed, and the command that returns it -- everything needed to undo the fold without re-reading the file. Unlike a re-read elision, the reader has never seen these lines, so the notice must read as "here is what is missing and how to get it", not as a pointer to something already in context. */
export function bodyFoldNotice(name: string, firstLine: number, lastLine: number, shownPath: string, declLine?: number, windowCut = false): string | null {
  const n = lastLine - firstLine + 1
  const spec = windowCut ? `${shownPath}@${firstLine}-${lastLine}` : bodyFoldSpec(name, shownPath, declLine)
  // A path or name holding `'` together with `$`, a backtick or `"` fits no quote mark, and quotedArg would print a placeholder that runs nothing: the caller keeps the body instead.
  if (!canQuoteArg(spec)) return null
  return `... ${countNoun(n, 'more line')} of ${displaySafeText(name)} (${firstLine}-${lastLine}) folded -- token-goat read ${quotedArg(spec)}`
}

/** The `file::symbol@LINE` spec {@link bodyFoldNotice} names, so the fold planner can drop a body whose spec no quote mark holds before it counts as folded. */
function bodyFoldSpec(name: string, shownPath: string, declLine?: number): string {
  // The anchor is emitted whenever the declaration line is known, never only when a duplicate name is detected: the fold sees one file's spans and cannot cheaply know whether a name is unique, and an anchored command resolves identically for one that is. The `file::symbol@LINE` grammar is resolveSymbolSpec's, adopted by graph_commands.ts for this same failure. The symbol name comes from the file being read, so it is untrusted text on a line this notice speaks in token-goat's own voice: a name shaped like one of our spoken markers would read as a directive rather than as a symbol. The path beside it is escaped by every caller already; the name was not.
  return `${shownPath}::${displaySafeText(name)}${declLine === undefined ? '' : `@${declLine}`}`
}

/** True when any of the three folds is enabled. The two hook entry points gate on this rather than on one setting each: which kind of fold a given file is eligible for is decided inside {@link foldDelivery} by what the file actually is, and a caller checking only one setting would make a file unfoldable no matter how the other two were left. */
export function foldingEnabled(): boolean {
  const hints = loadConfig().hints
  return hints.fold_code_bodies || hints.fold_comment_blocks || hints.fold_prose_paragraphs
}

/** Document extensions a prose fold applies to. Narrower than the shell path's `isDoc` classification, which also admits `.rst` and `.txt`: pointing a reader at `section` is harmless on any document, while folding one is only safe where the planner can recognise the structure it must leave alone, and every rule it has for that is markdown (fences, ATX headings, pipe tables, blockquotes). Against a `.txt` there is no markup at all to recognise, so a wrapped log record reads as a paragraph and folds to its first sentence with every stack frame after it discarded, and `.rst` marks its literal blocks by indentation and `..` directives that none of those rules see. */
const PROSE_FOLDABLE_EXT_RE = /\.(?:md|mdx|markdown)$/i

/** True for a path a prose fold may touch. */
export function isProseFoldablePath(normalizedPath: string): boolean {
  return PROSE_FOLDABLE_EXT_RE.test(normalizedPath)
}

/** The opening sentence of a folded paragraph, followed by the pointer that returns the rest -- or `null` when no such pointer exists, in which case the caller must not fold the paragraph at all. Named a real, resolved heading via {@link findContainingSection} rather than a placeholder the reader has to work out themselves, which an earlier draft did and which this repo's own test suite caught as unactionable. A one-line ranged Read (`Read "file" with offset=N, limit=1`) looks more precise, but naming it as a fallback when no enclosing section resolves used to withhold bytes behind a route that never actually worked: prose folding only ever applies to a markdown/mdx document, and hooks_read.ts's large-markdown intercept hard-denies every re-read of a markdown file with 3+ headings regardless of how narrow the offset/limit window is (the branch's own comment says so: "regardless of size"), while the paragraph most likely to have no enclosing section is one that sits before the document's first heading at all, which is exactly the shape that intercept guards. `token-goat section` is a CLI command, not a Read the intercept ever sees, so it is the one route guaranteed to round-trip; when it cannot resolve, the honest choice is to deliver the paragraph whole rather than name a pointer that may be refused. */
export function proseFoldNotice(keep: string, line: number, shownPath: string, normalizedPath: string): string | null {
  const heading = proseFoldHeading(normalizedPath, line, shownPath)
  if (heading === null) return null
  // Both the kept sentence and the resolved heading are document text, and this notice is not inside a fence: unescaped, a paragraph opening with one of our spoken markers speaks as token-goat.
  return `${displaySafeText(keep)} ... rest of paragraph folded (line ${line}) -- token-goat section ${quotedArg(`${shownPath}::${heading}`)}`
}

/** The display-safe heading a prose fold at `line` is recalled by, or null when no section encloses it or its `section` spec holds a line break, or holds `$`, a backtick, `"`, U+201C-U+201E, or a backslash followed by another backslash or ending the value, together with `'`, a U+2018-U+201B quote, or a control or bidi character, which no quote mark holds and quotedArg would print as a placeholder that runs nothing, or whose pointer stripUnsafeSuggestions would strip (a U+FE0F or a command substitution). One resolver for the fold planner, the notice and the combined command, so a paragraph whose pointer cannot be printed is never counted as folded. */
function proseFoldHeading(normalizedPath: string, line: number, shownPath: string): string | null {
  const section = findContainingSection(normalizedPath, line, line)
  if (section === null) return null
  const heading = displaySafeText(section.heading)
  // Backticks are blanked: the stripper reads one inside a single-quoted spec as a fence end, but this pointer sits in the rewritten body (relay.ts strips only context), where no fence holds it.
  const pointer = `token-goat section ${quotedArg(`${shownPath}::${heading}`)}`.replace(/`/g, '_')
  return canQuoteArg(`${shownPath}::${heading}`) && stripUnsafeSuggestions(pointer) === pointer ? heading : null
}

/** One `section` command naming, in file order, every heading the prose folds in `folds` sit under (resolved as {@link proseFoldNotice} resolves each), so a reader who needs every folded paragraph back spends one call instead of one per heading, and how many headings it names. A heading holding a comma, `::` or a backtick is left to its own per-paragraph pointer, since `section` would split a comma into two names and read a `::` as a file boundary, and a backtick closes the backtick fence leadWithCommand sets the command in, so the line would no longer read as one command; null when fewer than two headings remain or the command would still hold a backtick (one in the path) or the relay would strip it. */
export function foldedSectionsCommand(folds: readonly BodyFold[], normalizedPath: string, shownPath: string): { command: string; sections: number } | null {
  const headings: string[] = []
  for (const fold of folds) {
    if (fold.kind !== 'prose') continue
    const heading = proseFoldHeading(normalizedPath, fold.firstLine, shownPath)
    if (heading === null) continue
    if (!/[,`]|::/.test(heading) && !headings.includes(heading)) headings.push(heading)
  }
  if (headings.length < 2) return null
  const command = `token-goat section ${quotedArg(`${shownPath}::${headings.join(',')}`)}`
  // quotedArg swaps a value no quote can hold for a placeholder, which would print a command that does not run; a backtick left in the path would close the fence the caller sets the command in.
  return command.includes(`${shownPath}::${headings.join(',')}`) && !command.includes('`') && stripUnsafeSuggestions(command) === command ? { command, sections: headings.length } : null
}

/** The line standing in for a folded comment block. A comment has no symbol to name, so there is no `token-goat read "file::symbol"` that returns it. What does return it is a ranged Read of the exact span. That Read cannot fold its own answer, because the span is one comment run from edge to edge and a windowed delivery drops any fold touching its first or last row ({@link strictlyInteriorOnWindow}). Nor may it be refused as lines already read: a fold from a ranged delivery takes back the line range that delivery was recorded under (hooks_read_post.ts::forgetFoldedWindow, and the shell-read fold in hooks_bash_post.ts). */
export function commentFoldNotice(firstLine: number, lastLine: number, shownPath: string): string {
  const n = lastLine - firstLine + 1
  return `... ${countNoun(n, 'more comment line')} (${firstLine}-${lastLine}) folded -- Read "${displaySafeText(shownPath)}" with offset=${firstLine}, limit=${n}`
}

/** One delivered line. `raw` is the form the caller has to put back on the wire (numbered, for a Read); `text` is the file's own line, which is what the served-output store compares against. On a shell read the two are the same string. */
export interface FoldRow {
  readonly no: number
  readonly text: string
  readonly raw: string
}

/** A folded delivery, as two renderings that are deliberately not parallel: `numbered` goes back to the model and carries a notice in place of each folded span, while `raw` goes to the served-output store and carries neither the folded lines nor the notice. That asymmetry is the point. The store answers "which lines of this file has the reader already been shown", so a folded line must be absent from it or a later read would withhold a line nobody ever saw, and the notice must be absent too because it is not a line of the file and would misalign every line after it. */
export interface FoldedDelivery {
  readonly numbered: string[]
  readonly raw: string[]
  readonly folds: readonly BodyFold[]
}

/** How a withheld run sits in the delivered text. `compact`: one notice line stands in for the whole run, which is right wherever nobody numbers the result by position -- a shell read's stdout, or a delivery whose rows carry their own numbers. `aligned`: the notice takes the run's first line and every other withheld line is left empty, so the delivery keeps exactly one line per line it replaced. `aligned` exists because Claude Code numbers a Read result itself, as `startLine + i` for line `i` of the text it is handed (see `harnessNumbersReadContent` in hooks_read_slice.ts). A compact fold there shifted every later line up by the run's length less one, so after six 20-line folds real line 150 was displayed as 57 -- and that displayed number is the one a model cites and edits by. */
export type FoldLayout = 'compact' | 'aligned'

/** The layout note a rewrite in `aligned` layout hands the reader alongside the result, so an empty line is not mistaken for an empty line of the file. One place, so every aligned producer describes the layout the same way. Worded to cover both notice shapes an aligned rewrite can open a withheld run with: a `...` pointer (every structural fold) and a `[token-goat] lines ... were already served` notice (elideAlreadyServedLines), rather than naming only the first and leaving the second looking undocumented. */
export const ALIGNED_LAYOUT_NOTE = 'Line numbers are real; a withheld run is its first line (a `...` pointer or a `[token-goat] ... already served` notice), then empty lines.'

/** Append the notice standing in for `len` withheld rows. In `aligned` layout the rest of the run is padded with empty lines, and a notice spanning more than one line is joined onto one: either way the count of lines appended is exactly `len`, which is the whole invariant the layout exists for. */
export function pushWithheld(out: string[], notice: string, len: number, layout: FoldLayout): void {
  if (layout === 'compact') {
    out.push(notice)
    return
  }
  out.push(notice.replace(/\r?\n/g, ' '))
  for (let i = 1; i < len; i++) out.push('')
}

/** Bytes an `aligned` rewrite pays for one withheld run beyond its notice: the newline ending each padded line. Priced by the planners that compare a notice against the run it replaces, so padding can never make a fold cost more than the lines it withheld. */
export function alignedPaddingBytes(len: number, layout: FoldLayout): number {
  return layout === 'aligned' ? Math.max(0, len - 1) : 0
}

/** Largest file this will parse on the read path when the index cannot answer. A body fold is worth a few milliseconds and not a few hundred: past this the read stays whole and the enqueued reindex is left to serve the next one. */
const FOLD_SPAN_PARSE_MAX_BYTES = 400_000

/** Symbol spans for a file the index cannot vouch for, parsed from disk on the spot. The index is the fast path and stays the fast path; this is what the miss falls back to. It exists because the miss is not the rare case it reads as. The freshness gate demands both a content hash and a parser stamp match, and the stamp changes whenever extraction logic does, which invalidates every already-indexed file at once. Measured on the live index while writing this: 46 of 17,952 files carried the shipping stamp, 0.3%, and 0 of 3,322 `.js` files did. Enqueueing the miss for reindex, which the caller does, heals a file for next time but returns nothing for this read, and a project that was never indexed at all is never healed by it either. So the lever that folds a long function body out of a delivered slice was firing on almost nothing. The whole file is parsed, never the delivered slice, and that is the point rather than an inefficiency. Spans have to be absolute file line numbers for {@link planBodyFolds} to place them, and a slice starting mid-body parses as a fragment whose recovered spans name the wrong lines. Parsing the file the reader is reading gives the same spans the indexer would have written, so a window is folded on the same evidence as a whole-file read. */
function parseFoldSpansFromDisk(normalizedPath: string, rows: readonly FoldRow[]): FoldSpan[] {
  try {
    const onDisk = hostPathOfIndexKey(normalizedPath)
    if (statSync(onDisk).size > FOLD_SPAN_PARSE_MAX_BYTES) return []
    const language = detectLanguage(normalizedPath)
    if (!isTreeSitterAvailable(language)) return []
    const fileText = readFileSync(onDisk, 'utf-8')
    // The spans about to be produced are line numbers into this disk text, and they get applied to rows delivered by someone else. If the two disagree the fold cuts at a line the reader never saw, under a notice naming a symbol that is not there. So the delivered rows are checked against the file they claim to come from, and one mismatch abandons the whole file rather than a single span: once any line is displaced, every later line number is suspect too. Comparison ignores a trailing carriage return, which is the one difference a shell read legitimately introduces on this platform. This check is what makes the disk parse safer than the index path it falls back from, which only ever verified the index against disk and took delivered-equals-disk on trust.
    const diskLines = fileText.split('\n')
    for (const row of rows) {
      const disk = diskLines[row.no - 1]
      if (disk === undefined || disk.replace(/\r$/, '') !== row.text.replace(/\r$/, '')) return []
    }
    // Tree-sitter only, never the regex fallback: a regex adapter recovers a declaration line but not a reliable body end, and a body fold that trusts a wrong `lineEnd` withholds lines belonging to the next declaration under a notice naming this one.
    const symbols = parseSourceSymbolsTreeSitterOnly(fileText, normalizedPath, language)
    if (symbols === null) return []
    return symbols.slice(0, BODY_FOLD_SYMBOL_LIMIT).map((s) => ({ name: s.name, kind: s.kind, lineStart: s.lineStart, lineEnd: s.lineEnd }))
  } catch {
    // The file may have moved, been deleted or be unreadable since the read that delivered it, and a hook that already has the caller's output in hand must not turn that into a failure.
    return []
  }
}

/** The symbol spans to fold against: from the index when it can vouch for them, otherwise parsed from disk. The spans come from the index, so they describe the file the indexer last parsed. Fold only when that is still this file, on BOTH freshness keys: files.sha answers "has the content changed", parser_sha answers "did different extraction logic write these rows". Content alone is not enough -- measured on a real index, 37 of 237 source files disagreed with what the current parser produced while their content sha still matched. A stale span cuts at the wrong line, and on a first read there is no earlier copy for the reader to notice that against. On a miss the file is queued for the worker's next drain, so the NEXT read of it can fold bodies too. Without this the miss is permanent for any file nothing happens to edit: measured over 201 session transcripts, 32 whole-file reads folded and another 22 would have once reindexed, worth 76% more folded bytes than the fold currently produces. Gated on a known comment syntax so reads of files the parser does not handle at all do not append to the queue on every read. A miss is not a decline. It falls through to {@link parseFoldSpansFromDisk}, which answers the same question from the file itself, so a project the indexer has never touched folds on its first read rather than on some later one. */
function resolveFoldSpans(normalizedPath: string, hasCommentSyntax: boolean, rows: readonly FoldRow[]): FoldSpan[] {
  try {
    const entry = getFileEntry(normalizedPath)
    // The freshness gate below asks whether the index is current, not whether it measures the same document as `rows`. For a notebook it is both current and unusable here: the spans are lines of the virtual Python source, the rows are lines of JSON. Measured before this guard, a 123-line notebook came back with its JSON cut mid-array and a notice reading "114 more lines of big_one (10-123) folded" over a region that held no such body. Comment folds still apply, because those are read off the delivered text itself.
    if (entry !== null && entry.sha !== '' && !isVirtualIndexedPath(normalizedPath) && entry.sha === fingerprintFile(hostPathOfIndexKey(normalizedPath)) && parserStampCurrent(globalDbPath(), entry.parserSha, entry.language, treeSitterCoreAvailable)) {
      return querySymbols({ filePath: normalizedPath, limit: BODY_FOLD_SYMBOL_LIMIT })
    }
    // A premature answer from the unloaded parse chunk is re-run once it loads, and that run enqueues; this one would queue the path twice.
    if (hasCommentSyntax && !treeSitterWasNeeded()) enqueueDirtyPathSafe(normalizedPath)
  } catch {
    // A missing or locked index is not a reason to fail a read that already succeeded. An unusable index costs the body folds and nothing else: comment blocks are read off the delivered text, so they cannot be stale and do not need the index at all, which is what keeps this working on a file the indexer has never seen.
  }
  return parseFoldSpansFromDisk(normalizedPath, rows)
}

/** Drop any fold touching the first or last delivered row, on a window only. This is what lets a windowed read fold comment blocks and prose paragraphs at all. The two notices point at a ranged Read of exactly the span they replaced, so before this the only way to stop a recall read from re-folding its own answer was to decline every window. A recall read delivers precisely the folded span, so any fold it plans spans every row it was given and touches both ends -- filtered here, and the reader gets the lines the notice promised. A fold strictly inside a wider window has no such loop: its recall is narrower than the window that produced it, and narrows again to nothing foldable. Deliberately keyed on row position rather than on a line-number comparison against the requested offset. The rows are what the reader is actually holding, so an off-by-one in an offset the harness reported cannot turn a fold that touches the edge into one that looks interior. */
function strictlyInteriorOnWindow(folds: readonly BodyFold[], rowCount: number, windowed: boolean): BodyFold[] {
  if (!windowed) return [...folds]
  return folds.filter((f) => f.startIdx > 0 && f.startIdx + f.len < rowCount)
}

/** All-or-nothing savings floor on the prose folds of one delivery. Each fold's net is the raw bytes it withholds minus its own notice, the newline included on both sides, and the set clears only when the summed net meets `hints.min_session_hint_savings_bytes`. Judged as a set because a document's paragraphs are folded together and one short paragraph folded beside a long one should not be the only reason a reader needs a second call. A floor of 0 keeps the set as planned, as it did before the floor existed. */
function proseFoldsClearFloor(folds: readonly BodyFold[], rows: readonly FoldRow[], normalizedPath: string, shownPath: string, minSavingsBytes: number): boolean {
  if (folds.length === 0 || minSavingsBytes <= 0) return true
  let net = 0
  for (const fold of folds) {
    let withheld = 0
    for (let i = fold.startIdx; i < fold.startIdx + fold.len; i++) withheld += Buffer.byteLength(rows[i]?.raw ?? '', 'utf-8') + 1
    const notice = proseFoldNotice(fold.keep ?? '', fold.firstLine, shownPath, normalizedPath) ?? ''
    net += withheld - (Buffer.byteLength(notice, 'utf-8') + 1)
  }
  return meetsSavingsFloor(net, minSavingsBytes)
}

/** Fold the long bodies and long comment blocks out of one delivered slice of a file. Returns null when nothing is worth folding, which the callers treat as "leave the output exactly as it arrived". Header and trailer lines are the caller's business: a Read result carries a preamble this never sees, and a shell read has none. `layout` decides how each folded span sits in `numbered` (see {@link FoldLayout}); `raw` is the same either way. */
export function foldDelivery(rows: readonly FoldRow[], normalizedPath: string, shownPath: string, windowed = false, layout: FoldLayout = 'compact'): FoldedDelivery | null {
  const hints = loadConfig().hints
  const syntax = commentSyntaxFor(normalizedPath)
  // Resolved only when a body fold could use it. Spans cost a whole-file hash against the index plus, on a miss, an append to the dirty reindex queue, and both are pure waste for the caller that cannot fold bodies. That caller is now every stock install: prose folding ships on, so `foldingEnabled` is true everywhere and each read of a source file reaches this line, where the old default left it unreachable. A miss is also the common case rather than the rare one (measured on a real index, the parser stamp was stale on 95% of this project's files), so an unguarded call would enqueue most source files for reindex on every read and fold nothing at all in return.
  const foldBodies = hints.fold_code_bodies
  const spans = foldBodies ? resolveFoldSpans(normalizedPath, syntax !== null, rows) : []

  // A body whose `read` spec no quote mark holds has no printable pointer, so it is kept rather than counted as folded.
  const bodyFolds = foldBodies ? planBodyFolds(rows, spans, BODY_FOLD_KEEP_LINES, BODY_FOLD_MIN_SPAN).filter((f) => canQuoteArg(bodyFoldSpec(f.name, shownPath, f.declLine))) : []
  const claimed = new Set<number>()
  for (const fold of bodyFolds) for (let i = fold.startIdx; i < fold.startIdx + fold.len; i++) claimed.add(i)
  const commentFolds = hints.fold_comment_blocks ? strictlyInteriorOnWindow(planCommentFolds(rows, syntax, COMMENT_FOLD_KEEP_LINES, COMMENT_FOLD_MIN_BLOCK, claimed), rows.length, windowed) : []
  for (const fold of commentFolds) for (let i = fold.startIdx; i < fold.startIdx + fold.len; i++) claimed.add(i)
  // Prose folding is the only thing that reaches a document, which has no symbol spans for the body planner and no comment syntax for the comment planner. It carries its own setting because the trade differs from code's: a folded body is recovered by naming its symbol, while a folded paragraph is recovered from the cached original. Admitted on a window through {@link strictlyInteriorOnWindow} rather than declined outright. The decline this replaces was justified on the grounds that both notices point at a ranged Read of their own span, so a recall would re-fold and hand back less than was promised. That holds for the PROSE fold, whose pointer is `limit=1` on the very row it folded, which the planner would fold again to the same opening sentence. It does NOT hold for the comment fold, and the old comment here was wrong to claim it did: the recall range starts after the kept `/**` and summary line, and planCommentFolds needs an opening marker to enter a block, so the recalled rows are not a comment run and fold to nothing. Measured, not reasoned -- the test's positive control failed when it asserted otherwise. The edge filter is kept for both anyway, since it costs one predicate and makes the property structural rather than dependent on where a planner happens to place its kept lines. A body fold is never filtered, its pointer being a `token-goat read "file::symbol"` that does not re-enter this path. A candidate prose fold whose line has no enclosing section is dropped here, before it ever reaches `folds`, rather than surviving into the merged list and only being caught when its notice is built: `folds` is what {@link isRewriteWorthwhile}/`isStructuralRewriteAccepted` price as bytes withheld, and a fold entry that ends up delivering its span raw (see the null-notice branch below) is not actually withholding anything, so it must never count as one.
  const candidateProse = isProseFoldablePath(normalizedPath) && hints.fold_prose_paragraphs
    ? strictlyInteriorOnWindow(planProseFolds(rows, claimed), rows.length, windowed).filter((f) => proseFoldHeading(normalizedPath, f.firstLine, shownPath) !== null)
    : []
  const proseFolds = proseFoldsClearFloor(candidateProse, rows, normalizedPath, shownPath, hints.min_session_hint_savings_bytes) ? candidateProse : []
  const folds = mergeFolds(mergeFolds(bodyFolds, commentFolds), proseFolds)
  if (folds.length === 0) return null

  const numbered: string[] = []
  const raw: string[] = []
  let at = 0
  const keepRows = (from: number, to: number): void => {
    for (let i = from; i < to; i++) {
      numbered.push(rows[i]?.raw ?? '')
      raw.push(rows[i]?.text ?? '')
    }
  }
  for (const fold of folds) {
    keepRows(at, fold.startIdx)
    // Written as an exhaustive switch rather than a ternary chain: a new fold kind added to `BodyFold` must fail to compile here instead of silently rendering as a body fold and naming a symbol that does not exist.
    let notice: string | null
    switch (fold.kind) {
      case 'comment':
        notice = commentFoldNotice(fold.firstLine, fold.lastLine, shownPath)
        break
      case 'prose':
        notice = proseFoldNotice(fold.keep ?? '', fold.firstLine, shownPath, normalizedPath)
        break
      case 'body':
        notice = bodyFoldNotice(fold.name, fold.firstLine, fold.lastLine, shownPath, fold.declLine, fold.windowCut === true)
        break
      default: {
        const unreachable: never = fold.kind
        throw new Error(`unhandled fold kind: ${String(unreachable)}`)
      }
    }
    if (notice === null) {
      // No working recall route for this span (no enclosing section, which is the paragraph-before-the-first-heading case a Read offset/limit pointer would name a re-read the markdown intercept can refuse outright, or a spec no quote mark holds): deliver it whole instead of withholding it behind a pointer that may not work. The planner filters above already drop both, so this is the backstop.
      keepRows(fold.startIdx, fold.startIdx + fold.len)
      at = fold.startIdx + fold.len
      continue
    }
    pushWithheld(numbered, notice, fold.len, layout)
    at = fold.startIdx + fold.len
  }
  keepRows(at, rows.length)
  return { numbered, raw, folds }
}

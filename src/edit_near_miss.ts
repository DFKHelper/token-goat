/** Near-miss search for an Edit whose `old_string` is not in the file. The model's copy of the text usually differs from the disk by something invisible in a transcript (trailing blanks, a curly quote, a dash, a non-breaking space, a re-indented block), so the diagnostic that names the exact on-disk lines saves the read-and-retry round trip. findNearMiss is pure; the caller owns the file read and its size cap, and describeNearMiss owns the redaction, caps and fencing of what is printed. */

import { canQuoteArg, quotedArgs } from './hint_suggestion_guard.js'
import { isDotenvPath } from './dotenv_redact.js'
import { isSecretFileName } from './secret_file_names.js'
import { redactOrWithhold } from './redact_or_withhold.js'
import { UNTRUSTED_FILE_TAG } from './injection_scan.js'
import { fenceFileText } from './untrusted_fence.js'

/** The three ladders, in the order they are tried. A later rung is only reached when every earlier one found nothing. */
export type NearMissRung = 'trailing-whitespace' | 'unicode-punctuation' | 'indentation'

/** One place `old_string` matches once the rung's normalization is applied. Lines are 1-based and inclusive, offsets index the original text (`end` is exclusive and stops before the last line's terminator). */
export interface NearMissHit {
  startLine: number
  endLine: number
  start: number
  end: number
  /** Set only when the first file line holds text (or indentation) before what `old_string` matched. */
  moreBefore?: true
  /** Set only when the last file line holds text after what `old_string` matched. */
  moreAfter?: true
}

export interface NearMiss {
  rung: NearMissRung
  /** At most {@link MAX_HITS}; `truncated` says whether more existed. */
  hits: NearMissHit[]
  truncated: boolean
}

/** Hits kept per rung. The caller only names five line numbers, so a search that keeps going past this is spending time on text it will not print. */
const MAX_HITS = 20

/** Longest `old_string` searched, in lines and in UTF-16 code units. The search compares each candidate start against every old line, so a long `old_string` against a long file is the product of the two; a block this large was pasted rather than mistyped, and the diagnostic is skipped for it. */
const MAX_OLD_LINES = 200
const MAX_OLD_CHARS = 16384

/** The least share of a file line a one-line `old_string` must cover to count as a near miss of it. A shorter fragment is a guess at which line was meant, and the diagnostic would hand back a whole line the model never named most of. */
const MIN_LINE_COVERAGE = 0.5

/** Folded to the ASCII character a model would have typed: curly and low/high-reversed quotes, the dash family, and the minus sign. NFKC already turns NBSP, U+202F and the ellipsis character into plain space and `...`. */
const FOLDS: ReadonlyArray<readonly [RegExp, string]> = [
  [/[‘’‚‛′]/g, "'"],
  [/[“”„‟″]/g, '"'],
  [/[‐‑‒–—―−]/g, '-'],
]

function normalizeLineEnding(line: string): string {
  return line.replace(/\r$/, '')
}

function foldPunctuation(line: string): string {
  let out = normalizeLineEnding(line).normalize('NFKC')
  for (const [pattern, replacement] of FOLDS) out = out.replace(pattern, replacement)
  return out
}

/** A reverse scan: the anchored `/[ \t]+$/` regex retries from every blank of a long run that is not at the end, which is quadratic in the run. */
function trimEndBlanks(line: string): string {
  let end = line.length
  while (end > 0 && ' \t\r\f\v'.includes(line[end - 1] as string)) end--
  return line.slice(0, end)
}

const RUNGS: ReadonlyArray<{ rung: NearMissRung; normalize: (line: string) => string }> = [
  { rung: 'trailing-whitespace', normalize: trimEndBlanks },
  { rung: 'unicode-punctuation', normalize: (line) => trimEndBlanks(foldPunctuation(line)) },
  { rung: 'indentation', normalize: (line) => foldPunctuation(line).trim() },
]

interface FileLine {
  text: string
  start: number
  end: number
}

function splitLines(text: string): FileLine[] {
  const lines: FileLine[] = []
  let start = 0
  while (start <= text.length) {
    const nl = text.indexOf('\n', start)
    const end = nl === -1 ? text.length : nl
    const sliceEnd = end > start && text.charCodeAt(end - 1) === 13 ? end - 1 : end
    lines.push({ text: text.slice(start, sliceEnd), start, end })
    if (nl === -1) break
    start = nl + 1
  }
  return lines
}

/** Whether the run of normalized file lines starting at `at` carries the normalized old lines. The first old line may begin mid-line and the last may stop mid-line (an `old_string` need not start or end on a line boundary), so those two compare by suffix and prefix; every line between must be equal. A one-line `old_string` compares by containment, and only when it covers at least {@link MIN_LINE_COVERAGE} of the line. `tailAnchored` is set when the last old line ended in blanks the normalization stripped: those blanks ended the model's text, so the file line must end there too, or a stripped `foo  ` would be taken to match the start of `foo bar`. */
function matchesAt(fileLines: readonly string[], oldLines: readonly string[], at: number, tailAnchored: boolean): boolean {
  const last = oldLines.length - 1
  if (last === 0) {
    const line = fileLines[at] as string
    const old = oldLines[0] as string
    return tailAnchored ? line.endsWith(old) : old.length >= line.length * MIN_LINE_COVERAGE && line.includes(old)
  }
  if (!(fileLines[at] as string).endsWith(oldLines[0] as string)) return false
  for (let i = 1; i < last; i++) {
    if (fileLines[at + i] !== oldLines[i]) return false
  }
  const tail = fileLines[at + last] as string
  return tailAnchored ? tail === oldLines[last] : tail.startsWith(oldLines[last] as string)
}

/** Find where `oldString` almost matches `fileText`. Returns null when it matches exactly (nothing to diagnose), when it is blank after normalization (it would match every blank line), or when no rung finds it. */
export function findNearMiss(fileText: string, oldString: string): NearMiss | null {
  if (oldString === '' || fileText.includes(oldString)) return null
  const lines = splitLines(fileText)
  const rawOld = oldString.split(/\r?\n/)
  // A trailing newline in `old_string` names a whole last line, which the line-wise compare already treats as a full line.
  if (rawOld.length > 1 && rawOld[rawOld.length - 1] === '') rawOld.pop()
  if (rawOld.length > lines.length || rawOld.length > MAX_OLD_LINES || oldString.length > MAX_OLD_CHARS) return null
  for (const { rung, normalize } of RUNGS) {
    const oldLines = rawOld.map(normalize)
    const tailAnchored = /[ \t\r\f\v]$/.test(rawOld[rawOld.length - 1] as string)
    if (oldLines.every((line) => line === '')) return null
    const normalized = lines.map((line) => normalize(line.text))
    const hits: NearMissHit[] = []
    let truncated = false
    for (let at = 0; at + oldLines.length <= lines.length; at++) {
      if (!matchesAt(normalized, oldLines, at, tailAnchored)) continue
      if (hits.length === MAX_HITS) {
        truncated = true
        break
      }
      const first = lines[at] as FileLine
      const final = lines[at + oldLines.length - 1] as FileLine
      const last = oldLines.length - 1
      const head = normalized[at] as string
      const indentOf = (text: string): number => text.length - text.trimStart().length
      // A one-line `old_string` may sit anywhere in its line; a longer one starts at the end of its first line and stops at the start of its last (see matchesAt). Indentation counts as text before the match only when old_string spells none; one that spells a different indentation is addressing the whole line.
      const moreBefore = (last === 0 ? head.indexOf(oldLines[0] as string) > 0 : head.length > (oldLines[0] as string).length) || (indentOf(first.text) > 0 && indentOf(rawOld[0] as string) === 0)
      const moreAfter = last === 0 ? head.indexOf(oldLines[0] as string) + (oldLines[0] as string).length < head.length : (normalized[at + last] as string).length > (oldLines[last] as string).length
      hits.push({ startLine: at + 1, endLine: at + oldLines.length, start: first.start, end: final.end, ...(moreBefore ? { moreBefore: true as const } : {}), ...(moreAfter ? { moreAfter: true as const } : {}) })
    }
    if (hits.length > 0) return { rung, hits, truncated }
  }
  return null
}

/** What the rung forgave, in the words the diagnostic prints. */
export const NEAR_MISS_RUNG_NOTE: Readonly<Record<NearMissRung, string>> = {
  'trailing-whitespace': 'ignoring trailing whitespace',
  'unicode-punctuation': 'ignoring quote, dash and space-character differences',
  indentation: 'ignoring indentation',
}

/** Longest span printed back: past either bound the lines are named and the model views them, since a long copy costs about what the read it replaces would. */
export const MAX_SPAN_LINES = 20
export const MAX_SPAN_BYTES = 1536

/** Whether `text` is advice {@link describeNearMiss} produced, so a caller that only holds the string can log it under its own hint category. Pinned against every shape describeNearMiss emits by tests/edit_near_miss.test.ts. */
export function isNearMissAdvice(text: string): boolean {
  return /^\[token-goat\] Edit failed: string not found in [^\n]*?, but (?:line \d+ matches|lines \d+-\d+ match|\d+\+? places match),/.test(text)
}

/** Most spans one diagnostic prints: enough to tell candidates apart; {@link MAX_SPAN_LINES} and {@link MAX_SPAN_BYTES} bound all of them together. */
export const MAX_SPANS = 3

/** A run of file lines, 1-based and inclusive. */
export interface LineRange {
  startLine: number
  endLine: number
}

interface SpanPlan extends LineRange {
  matches: LineRange[]
}

const rangeWords = (range: LineRange): string => (range.startLine === range.endLine ? `line ${range.startLine}` : `lines ${range.startLine}-${range.endLine}`)

/** `ranges` (ascending) each widened by `context` lines and clipped to the file, with spans that touch folded into one so a line is printed once. */
function planSpans(ranges: readonly LineRange[], context: number, lineCount: number): SpanPlan[] {
  const plan: SpanPlan[] = []
  for (const range of ranges) {
    const startLine = Math.max(1, range.startLine - context)
    const endLine = Math.min(lineCount, range.endLine + context)
    const prev = plan[plan.length - 1]
    if (prev !== undefined && startLine <= prev.endLine + 1) {
      prev.endLine = Math.max(prev.endLine, endLine)
      prev.matches.push(range)
    } else {
      plan.push({ startLine, endLine, matches: [range] })
    }
  }
  return plan
}

/** Whether fencing changed `text`: the body inside the fence is not the text, because a marker or an invisible character in it was escaped, so copying the fence would not give the file's bytes. */
function fencingChanged(text: string, fenced: string): boolean {
  const open = `<${UNTRUSTED_FILE_TAG}>\n`
  const from = fenced.indexOf(open)
  const to = fenced.lastIndexOf(`\n</${UNTRUSTED_FILE_TAG}>`)
  if (from === -1 || to === -1) return fenced !== text
  return fenced.slice(from + open.length, Math.max(to, from + open.length)) !== text
}

/** The sentence that replaces "copy exactly" when fencing changed a span: it names the lines and sends the model to the file, since the fenced text is not what the file holds. */
function readInstead(changed: readonly string[], masked: readonly string[] = []): string {
  const both = [...changed, ...masked.filter((m) => !changed.includes(m))]
  const where = both.join(', ')
  const why = [
    ...(masked.length > 0 ? [`a value in ${masked.join(', ')} is masked by a placeholder`] : []),
    ...(changed.length > 0 ? [`fencing escaped characters in ${changed.join(', ')}`] : []),
  ].join(' and ')
  return `${why}, so that text cannot be copied from this message: read ${where} of the file to copy it`
}

/** Whether the file's name says it holds credentials or env values: the credential names and every name `isDotenvPath` reads as an env file (`.envrc`, `prod.env`), so no function here prints text from it. */
function holdsNoPrintableText(display: string): boolean {
  return isSecretFileName(display) || isDotenvPath(display)
}

/** The on-disk text of up to {@link MAX_SPANS} of `ranges`, each widened by one of `contexts` (the widest that fits is used) and fenced as third-party file text, with its line numbers outside the fence; null when nothing may or can be printed: a file whose name marks it as holding credentials, or a first range that does not fit. The caps bound all spans together and are measured on the redacted text that would be printed; redaction runs before them so a secret cut by a cap cannot survive as a prefix. More spans are kept before a wider context is, since the point of a span is telling the candidates apart. */
export function fencedSpans(fileText: string, display: string, ranges: readonly LineRange[], contexts: readonly number[], fullPath: string = display): { text: string; count: number; changed: string[]; masked: string[] } | null {
  if (holdsNoPrintableText(fullPath)) return null
  const lines = splitLines(fileText)
  const final = lines[lines.length - 1]
  const lineCount = final !== undefined && lines.length > 1 && final.start === fileText.length ? lines.length - 1 : lines.length
  const wanted = ranges.slice(0, MAX_SPANS).filter((range) => range.startLine >= 1 && range.startLine <= lineCount).map((range) => ({ startLine: range.startLine, endLine: Math.min(range.endLine, lineCount) }))
  for (let take = wanted.length; take >= 1; take--) {
    for (const context of contexts) {
      const plan = planSpans(wanted.slice(0, take), context, lineCount)
      const totalLines = plan.reduce((sum, span) => sum + span.endLine - span.startLine + 1, 0)
      if (totalLines > MAX_SPAN_LINES) continue
      const raw = plan.map((span) => fileText.slice((lines[span.startLine - 1] as FileLine).start, (lines[span.endLine - 1] as FileLine).end))
      // Redaction runs over what would be printed, so a span far past the byte cap is skipped before it is scanned.
      if (raw.reduce((sum, text) => sum + text.length, 0) > MAX_SPAN_BYTES * 4) continue
      const texts = raw.map((text) => redactOrWithhold(text, true))
      if (texts.reduce((sum, text) => sum + Buffer.byteLength(text, 'utf8'), 0) > MAX_SPAN_BYTES) continue
      const changed: string[] = []
      const masked: string[] = []
      const blocks = plan.map((span, i) => {
        if (texts[i] !== raw[i]) masked.push(rangeWords(span))
        const exact = span.matches.length === 1 && (span.matches[0] as LineRange).startLine === span.startLine && (span.matches[0] as LineRange).endLine === span.endLine
        const label = exact ? rangeWords(span) : `${rangeWords(span)} (match${span.matches.length > 1 ? 'es' : ''} at ${span.matches.map(rangeWords).join(', ')})`
        const fenced = fenceFileText(texts[i] as string)
        if (fencingChanged(texts[i] as string, fenced)) changed.push(rangeWords(span))
        return `${label}:\n${fenced}`
      })
      return { text: blocks.join('\n'), count: take, changed, masked }
    }
  }
  return null
}

/** What follows the line numbers of an `old_string` that matches more than once: the on-disk lines around the first few matches, so the model can widen `old_string` without reading the file. Null when they cannot be printed (see {@link fencedSpans}); the line numbers alone then stand. */
export function describeDuplicateSpans(fileText: string, display: string, matches: readonly LineRange[], fullPath: string = display): string | null {
  const shown = fencedSpans(fileText, display, matches, [2, 1], fullPath)
  if (shown === null) return null
  const how = shown.changed.length + shown.masked.length === 0 ? 'copy the text inside the fences exactly' : readInstead(shown.changed, shown.masked)
  return `On-disk lines around the first ${shown.count} (${how}; the line numbers are not part of it):\n${shown.text}`
}

/** What follows "a similar line was found" for an `old_string` whose first line is on disk but whose whole is not: the on-disk text from each similar line on, as many lines as `old_string` has, since the part that differs is usually after the first line. */
export function describeSimilarSpans(fileText: string, display: string, startLines: readonly number[], oldLineCount: number, fullPath: string = display): string | null {
  const shown = fencedSpans(fileText, display, startLines.map((startLine) => ({ startLine, endLine: startLine + Math.max(1, oldLineCount) - 1 })), [0], fullPath)
  if (shown === null) return null
  const how = shown.changed.length + shown.masked.length === 0 ? 'copy it exactly' : readInstead(shown.changed, shown.masked)
  return `On-disk text from ${shown.count === 1 ? 'there' : `the first ${shown.count}`}, as many lines as old_string has (${how}):\n${shown.text}`
}

/** How the harness's own read-before-write guard fired: the file was never read, or was written after it was. */
export type ReadRequirement = 'never-read' | 'changed-since-read'

export interface ReadFirstAdvice {
  state: ReadRequirement
  /** The display-safe path for the sentence. */
  display: string
  /** The path as the failed call spelled it, display-safe, for the read command. */
  path: string
  /** `host-read` names the harness's Read tool (Claude Code's `file_path` spelling); `token-goat-read` names the CLI window for a host whose tool spells the path another way. */
  via: 'host-read' | 'token-goat-read'
  /** Where old_string is (its closest match when not exact); null when the file is too large to search. */
  place: { at: LineRange; exact: boolean; lineCount: number } | null
}

/** The narrowest read that clears the harness's read-before-write guard: the lines the edit touches with two lines either side, as the Read tool's offset and limit (or the token-goat window), instead of a whole-file read that costs a turn and the file's tokens. */
export function describeReadFirst(advice: ReadFirstAdvice): string {
  const why = advice.state === 'never-read' ? `${advice.display} has not been read, and the harness only edits a file it has read` : `${advice.display} changed on disk since it was read (the user or a linter wrote to it), and the harness refuses an edit from a stale read`
  if (advice.place === null) return `[token-goat] Edit failed: ${why}. Read just the lines you are editing, then repeat the edit (the file is too large to search for old_string here).`
  const { at, exact, lineCount } = advice.place
  const offset = Math.max(1, at.startLine - 2)
  const last = Math.max(offset, Math.min(lineCount, at.endLine + 2))
  const where = `${exact ? 'old_string is at' : 'the closest on-disk match to old_string is at'} ${rangeWords(at)}`
  // A path no quote mark holds would print a placeholder in the command, so its lines go in prose.
  if (!canQuoteArg(advice.path)) return `[token-goat] Edit failed: ${why}. Read lines ${offset}-${last} of ${advice.display}, then repeat the edit (${where}).`
  const [path, rows] = quotedArgs(advice.path, `${offset}-${last}`)
  const read = advice.via === 'host-read' ? `Read ${path} with offset=${offset}, limit=${last - offset + 1}` : `token-goat read ${path} ${rows}`
  return `[token-goat] Edit failed: ${why}. Read just the lines you are editing, then repeat the edit: ${read} (${where}).`
}

/** The advice for a near miss, or null when `miss` has no hit. `display` is the already display-safe path. One hit under the caps returns the on-disk lines, redacted and then fenced as third-party file text; redaction runs before the caps so a secret cut by a cap cannot survive as a prefix, and the cap is measured on what would be printed. A file whose name marks it as holding credentials gets the line numbers only, never its text. */
export function describeNearMiss(fileText: string, display: string, miss: NearMiss, fullPath: string = display): string | null {
  const [only, ...rest] = miss.hits
  if (only === undefined) return null
  const note = NEAR_MISS_RUNG_NOTE[miss.rung]
  const head = `[token-goat] Edit failed: string not found in ${display}`
  if (rest.length > 0) {
    const where = miss.hits.slice(0, 5).map((hit) => (hit.startLine === hit.endLine ? `${hit.startLine}` : `${hit.startLine}-${hit.endLine}`))
    const count = `${miss.hits.length}${miss.truncated ? '+' : ''}`
    const base = `${head}, but ${count} places match, ${note} (lines ${where.join(', ')}).`
    const shown = fencedSpans(fileText, display, miss.hits, [0], fullPath)
    if (shown === null) return `${base} View one range and add surrounding context to old_string.`
    const more = moreTextNote(miss.hits)
    const how = shown.changed.length + shown.masked.length === 0 ? 'copy the one you mean exactly' : readInstead(shown.changed, shown.masked)
    return `${base}${more} Add surrounding context to old_string to pick one. On-disk text of the first ${shown.count}, ${how}:\n${shown.text}`
  }
  const range = only.startLine === only.endLine ? `line ${only.startLine} matches` : `lines ${only.startLine}-${only.endLine} match`
  const rawSpan = fileText.slice(only.start, only.end)
  const span = redactOrWithhold(rawSpan, true)
  if (holdsNoPrintableText(fullPath) || only.endLine - only.startLine + 1 > MAX_SPAN_LINES || Buffer.byteLength(span, 'utf8') > MAX_SPAN_BYTES) {
    return `${head}, but ${range}, ${note}. View that range to copy the exact text.`
  }
  const fenced = fenceFileText(span)
  const more = moreTextNote([only])
  const fencedChanged = fencingChanged(span, fenced)
  const maskedHere = span !== rawSpan
  if (fencedChanged || maskedHere) return `${head}, but ${range}, ${note}.${more} In the text below ${readInstead(fencedChanged ? [rangeWords(only)] : [], maskedHere ? [rangeWords(only)] : [])}.\n${fenced}`
  return `${head}, but ${range}, ${note}.${more} Copy the on-disk text below into old_string exactly:\n${fenced}`
}

/** A leading space and a sentence saying the printed lines hold more than `old_string` matched, so a new string written from the match alone would drop it; empty when no hit does. */
function moreTextNote(hits: readonly NearMissHit[]): string {
  const before = hits.some((hit) => hit.moreBefore === true)
  const after = hits.some((hit) => hit.moreAfter === true)
  if (!before && !after) return ''
  return ` The printed lines hold more text than old_string matched (${before && after ? 'before and after it' : before ? 'before it' : 'after it'}); new_string must keep it.`
}

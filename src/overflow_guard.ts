/** Overflow guard — cap oversized output to protect the model's context. Provides token-count estimation and line-based truncation for safety-net protection against accidentally dumping huge payloads to the model. */

import { stripAnsiEscapes } from './render/ansi.js'
import { safeSlice } from './util.js'
import { forClient } from './mcp_client_text.js'
import type { ContentClass } from './token_estimate.js'
import { GUARD_UNITS_PER_TOKEN, TEXT_GUARD_UNITS, classifyContent, guardDivisor, guardTokens, guardUnits } from './token_estimate.js'

/** Estimate tokens from a character count: ~3 chars/token (conservative). Split out from {@link estimateTokens} so a caller that only has a size -- a byte count read from a file stat or a transcript line length, with no string in hand -- estimates against the same ratio instead of reimplementing it or materializing a throwaway string of that length. The two have drifted apart in this codebase before; this keeps the arithmetic in one place. */
/** Never use this to credit a saving. It divides by three at the default class, which over-estimates on purpose: this is an overflow guard's estimator, and guessing high is its safe direction. Crediting a saving reverses that, so savings go through `stats.ts::savedTokensFromBytes` instead. A guard test pins the separation. Pass `cls` when the caller knows the bytes are a dense payload; omitted, it prices them as text, which is what this function has always done. */
export function estimateTokensFromLength(length: number, cls: ContentClass = 'text'): number {
  return Math.max(1, Math.floor(Math.max(0, length) / guardDivisor(cls)) + 1)
}

/** Estimate tokens from text, at ~3 chars/token for ordinary text and ~1.1 for a dense payload. Strips ANSI color codes before counting to avoid inflating token estimates. Classifies rather than taking the class from the caller: this overload is the one that has the string in hand, so the one thing it can do that a byte count cannot is look. A base64 blob costs nearly three times what the flat estimate said, and a guard that under-estimates by that much fires after the context it was protecting is already spent. */
export function estimateTokens(text: string): number {
  const stripped = stripAnsiEscapes(text)
  return Math.max(1, Math.floor(guardTokens(stripped, classifyContent(stripped) === 'dense')) + 1)
}

/** The ` (~N tok)` note appended after a `bash-output <id> --full` pointer: the {@link estimateTokens} figure for the stored text that `--full` returns, rounded to two significant figures and written in thousands as `K` (`37`, `1.2K`), the way `formatTokenEstimate` writes them. It sits after the command, never inside it, so the printed command stays runnable as printed. Every pointer that names a stored output goes through here so the figure is priced one way. */
export function fullRecallSizeNote(storedText: string): string {
  const n = estimateTokens(storedText)
  const magnitude = n < 100 ? 1 : 10 ** (Math.floor(Math.log10(n)) - 1)
  const rounded = Math.round(n / magnitude) * magnitude
  const label = rounded >= 1000 ? `${rounded / 1000}K` : String(rounded)
  return ` (~${label} tok)`
}

/** The longest prefix of `text` whose {@link guardTokens} price is within `tokens`, cut on a whole character. Prices each character as {@link guardTokens} does, so the cut agrees with the cost that decided to make it. */
function sliceToGuardTokens(text: string, tokens: number, dense: boolean): string {
  let used = 0
  let end = 0
  for (const ch of text) {
    used += guardTokens(ch, dense)
    if (used > tokens) break
    end += ch.length
  }
  return safeSlice(text, end)
}

/** Adds no cut note, so it is for text the model is handed as a briefing, never for a result a read command serves (those go through trimToBudget or the JSON caps, which isCappedOutput recognises). The longest prefix of `text` that {@link estimateTokens} prices at `maxTokens` or fewer, never splitting a surrogate pair, and `text` itself when it already fits; found by searching the prefix length against the estimator itself, so the cut agrees with the check at the exact edge. */
export function sliceToEstimatedTokens(text: string, maxTokens: number): string {
  if (estimateTokens(text) <= maxTokens) return text
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (estimateTokens(safeSlice(text, mid)) <= maxTokens) lo = mid
    else hi = mid - 1
  }
  return safeSlice(text, lo)
}

/** The opening of the note {@link trimToBudget} ends a cut result with, shared so a reader can tell a capped result from a whole one. */
const CAP_MARKER_PREFIX = '[token-goat: output capped at ~'

/** The flag a `--json` listing carries when {@link capJsonRows} or `capListField` dropped trailing items: valid JSON has no room for the note, so the cut says so in the `truncated` field instead. */
const JSON_CUT_FLAG = /"truncated"\s*:\s*true\b/

/** The header Codex puts on output it cut before the hook saw it, anchored to the start so a file that quotes the words mid-text does not match. Wording is from the Q3 report and unverified against a shipped build. */
const CODEX_CUT_HEADER = /^Warning: truncated output \(original token count: \d+\)/

/** Whether `text` opens with Codex's own truncation header, so the model got a cut copy of what the command printed. */
export function opensWithCodexCutHeader(text: string): boolean {
  return CODEX_CUT_HEADER.test(text)
}

/** Whether `text` carries the note {@link trimToBudget} adds to a result it cut, or the `"truncated": true` flag of a `--json` listing cut by {@link capJsonRows} or `capListField`. Text that merely quotes either reads as capped too, which errs toward counting less as seen. */
export function isCappedOutput(text: string): boolean {
  return text.includes(CAP_MARKER_PREFIX) || JSON_CUT_FLAG.test(text)
}

/** Where a cut text came from, so the cut note can name the lines it left out: the text is `headerLines` of header followed by source lines `firstLine` to `lastLine` one for one, and `command` builds the runnable read of a window. */
export interface TrimResume {
  headerLines: number
  firstLine: number
  lastLine: number
  command: (start: number, end: number) => string
}

export interface TrimOptions {
  reserveTokens?: number
  resume?: TrimResume
}

/** Trim text to fit within a token budget, keeping leading lines. Preserves as many leading whole lines as fit within the budget, appending a marker line that explains the cap and suggests remediation. @param text The text to trim. @param budgetTokens The maximum allowed tokens. @param command Optional command label for tailored hint text. @param opts.reserveTokens Tokens of the budget a caller will spend around the result (a fence's tags and notice), kept out of both the entry check and the body; the marker still names `budgetTokens`. @returns Trimmed text with marker, or original text if within budget. */
export function trimToBudget(text: string, budgetTokens: number, command?: string, opts: TrimOptions = {}): string {
  const markerMarginTokens = 64
  const reserve = Math.max(0, opts.reserveTokens ?? 0)

  // Classify once and spend the same divisor the entry check measured with. These were two different divisors: the check classified, while the char budget below multiplied by guardDivisor()'s `text` default, so a base64 payload was priced at ~1.09 bytes/token on the way in and at 3.0 on the way out. A 1000-token cap then emitted 2583 tokens of it -- an overflow guard overshooting by 2.6x is the one failure it exists to prevent.
  const strippedAll = stripAnsiEscapes(text)
  const dense = classifyContent(strippedAll) === 'dense'
  const totalTokens = Math.max(1, Math.floor(guardTokens(strippedAll, dense)) + 1)
  if (totalTokens <= budgetTokens - reserve) {
    return text
  }

  const lines = text.split('\n')
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  // A trailing newline leaves an empty piece behind. Counting it inflates the "of N lines" total, and keeping it can spend budget on a blank line.
  const totalLines = lines.length

  const bodyBudget = Math.max(1, budgetTokens - markerMarginTokens - reserve)

  const kept: string[] = []
  let usedTokens = 0

  for (const ln of lines) {
    const stripped = stripAnsiEscapes(ln)
    // Price the line character by character, as the entry check does, so a CJK line costs what it does among English ones and a hash line in English text stays priced as text. A whole-text dense class stays: a 76-column base64 line is too short to classify on its own. Charge the RAW line length, not the ANSI-stripped length: kept.push(ln) below retains the raw (un-stripped) line, so accounting must match what is actually emitted.
    const costTokens = guardTokens(`${ln}\n`, dense)

    if (kept.length === 0 && costTokens > bodyBudget) {
      // Slice the stripped string so the budget is measured and cut on visible characters; avoids ANSI bytes silently consuming budget and dangling escape sequences from a mid-code cut. safeSlice never splits a UTF-16 surrogate pair.
      const truncated = sliceToGuardTokens(stripped, bodyBudget, dense)
      kept.push(truncated)
      break
    }
    if (kept.length > 0 && usedTokens + costTokens > bodyBudget) {
      break
    }
    kept.push(ln)
    usedTokens += costTokens
  }

  const shown = kept.length
  const hint = getHintFor(command, opts.resume, shown)
  const marker = `${CAP_MARKER_PREFIX}${budgetTokens} tokens to protect context — showing ${shown} of ${totalLines} lines. ${hint}]`

  return kept.join('\n') + '\n' + forClient(marker)
}

/** Result of capping a JSON-serializable array to a token budget. */
export interface JsonRowCapResult<T> {
  items: T[]
  truncated: boolean
  totalCount: number
}

/** Cap a JSON-serializable array to fit within a token budget, keeping as many leading whole items as fit. Unlike {@link trimToBudget}, this never truncates mid-item -- truncating inside a serialized JSON value would corrupt the payload -- so callers must surface the cap via the returned `truncated` flag (e.g. an added `truncated`/`totalCount` field in the JSON response) rather than a trailing text marker. The first item is always kept even if it alone exceeds the budget, matching {@link trimToBudget}'s "never return nothing" behavior. */
export function capJsonRows<T>(items: readonly T[], budgetTokens: number): JsonRowCapResult<T> {
  const totalCount = items.length
  const budget = Math.max(TEXT_GUARD_UNITS, budgetTokens * GUARD_UNITS_PER_TOKEN)
  const kept: T[] = []
  let used = 0
  for (const item of items) {
    const cost = guardUnits(JSON.stringify(item)) + 2 * TEXT_GUARD_UNITS
    if (kept.length > 0 && used + cost > budget) break
    kept.push(item)
    used += cost
  }
  return { items: kept, truncated: kept.length < totalCount, totalCount }
}

/** Get a tailored remediation hint based on the originating command. */
function getHintFor(command?: string, resume?: TrimResume, shown = 0): string {
  const cmd = (command || '').toLowerCase().trim()
  if (cmd === 'heading' || cmd === 'section') {
    // The window is as long as what was shown, so following the hint stays inside the same budget.
    const start = resume !== undefined ? resume.firstLine + Math.max(0, shown - resume.headerLines) : 0
    if (resume !== undefined && start <= resume.lastLine) return `Next lines: ${resume.command(start, Math.min(resume.lastLine, start + Math.max(1, shown - resume.headerLines) - 1))}`
    return 'Narrow it with --grep PATTERN or --max-lines N.'
  }
  if (cmd === 'symbol') {
    return "Request a specific method (file.py::Class.method) or use --json for structured access."
  }
  if (cmd === 'lines') {
    return "Request a smaller line range, e.g. 'file.py@100-150'."
  }
  if (cmd === 'bash-output' || cmd === 'web-output') {
    return "Use --grep PATTERN, --section HEADING, or --tail N to narrow the cached output."
  }
  if (cmd === 'semantic') {
    return 'Narrow your query text or pass --limit to reduce the number of matches returned.'
  }
  return 'Narrow your query or raise overflow_guard max_tokens in config.'
}

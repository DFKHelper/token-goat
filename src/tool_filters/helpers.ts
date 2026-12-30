// Shared helper layer for the bash-output compression filter framework.
//
// This module is the DRY core every tool filter builds on: text normalisation (ANSI / progress / control-char stripping), line/byte/token capping with error-signal preservation, run-length dedupe, command-prefix resolution, and the small line-shaping utilities (head/tail collapse, repeated-prefix trimming, timestamp stripping) that recur across dozens of filters.
//
// Ported faithfully from the Python `bash_compress.py` foundation so the per-tool filters that depend on these primitives compress identically.

import { countNoun, escapeRegExp } from '../util.js'
import * as fs from 'node:fs'
import * as path from 'node:path'

import { stripAnsiEscapes } from '../render/ansi.js'

// --------------------------------------------------------------------------- Constants ---------------------------------------------------------------------------

/** Maximum line count produced by any filter before middle-truncation. */
export const DEFAULT_MAX_LINES = 1000
/** Maximum byte count produced by any filter (~16K tokens). Hard backstop. */
export const DEFAULT_MAX_BYTES = 64 * 1024
/** Max bytes of normalised input a filter inspects before head/tail fallback. */
export const MAX_INSPECT_BYTES = 2 * 1024 * 1024
/** Max bytes of raw input accepted before pre-normalisation truncation. */
export const DEFAULT_MAX_INPUT_BYTES = 500 * 1024
/** Per-line char cap in fallback truncation (minified JS, base64 blobs). */
export const FALLBACK_MAX_LINE_CHARS = 400

/** Longest single line any filter's output may carry before {@link capLongLines} clips it. Deliberately looser than {@link FALLBACK_MAX_LINE_CHARS}, which applies only to a runaway log already being head/tail truncated: this one runs over ordinary, otherwise-untouched output, where a wide table row or a long path list is real content and clipping it would be a loss. Measured over 814 session transcripts (77.0 MB of shell output), lines past 1,000 chars hold 1.32 MB and are almost entirely machine-generated -- minified source, base64, a JSON record on one line. The same measurement at 400 chars reaches 5.25 MB and was rejected: the filtered body is what gets cached, so clipped characters are not recoverable afterwards, and a threshold that low would spend real content to buy the difference. */
export const LONG_LINE_MAX_CHARS = 1000

/** A line already carrying an elision marker, from this helper or from the grep clip beside it. */
const ELIDED_MARKER_RE = /… \[\d+ chars elided\]/
/** {@link clipWideLines}'s own marker, whose captured count is what it dropped from the middle of the original line. A different word and a different ellipsis from the one above, so {@link ELIDED_MARKER_RE} never matched it. */
const CLIPPED_MARKER_RE = / \.\.\. \[(\d+) chars clipped\] \.\.\. /

/** Effective input cap: env `TOKEN_GOAT_FILTER_MAX_BYTES` override or default. */
export function getMaxInputBytes(): number {
  const raw = process.env['TOKEN_GOAT_FILTER_MAX_BYTES']
  const v = raw ? Number.parseInt(raw, 10) : 0
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_MAX_INPUT_BYTES
}

/** Largest cut point at or below `n` that does not land inside a UTF-8 sequence. Continuation bytes match `10xxxxxx`, so a cut whose first excluded byte is one of those is splitting a character and has to back off to that character's lead byte. */
function utf8SafeEnd(buf: Buffer, n: number): number {
  if (n >= buf.length) return buf.length
  let end = n
  while (end > 0 && ((buf[end] as number) & 0xc0) === 0x80) end--
  return end
}

/** Clamp `text` to `maxBytes`, keeping its head **and** its tail. Returns `null` when it already fits. A head-only cut is wrong for very nearly every command a filter runs over, because the verdict lives at the end: a test runner's summary and its failure bodies, a linter's error count, a compiler's last diagnostic, an installer's result. Measured on this repository's own suite, a 2,406,737-byte `npm test` cut to its first 512,000 bytes delivered 5.5KB holding none of `Test Files 577 passed`, `Tests 12100 passed | 17 skipped` or `Duration` -- those four lines sit in the final 200 bytes. Had that run failed, vitest prints its failure section at the end too, so a red suite would have arrived looking green. The budget is split evenly. Both ends carry content worth keeping (the head has the command echo and the earliest failures, the tail has the verdict) and nothing measured here justifies a ratio between them, so this does not invent one. Cuts land on line boundaries, which both keeps a UTF-8 sequence intact and avoids presenting half a line as whole; the marker matches {@link headTailCompress} rather than adding a second spelling of the same idea. A single line wider than the whole budget has no boundary to cut on and falls back to a character-safe prefix. */
/** Bound the width of every line before any per-tool filter regex sees it. The filter regexes are line-oriented and 205 of them carry a standing `no-super-linear-backtracking` suppression, on the stated grounds that polynomial backtracking "for the line-at-a-time inputs these patterns see is not the same class of risk". Nothing enforced that premise: the input clamp in step 2 bounds a stream's total bytes, not any single line, so one wide line passed through intact. Measured against the shipped bundle, a single 480 KB adversarial line took 47.5 s inside the hook the harness blocks on, against 0.16 s for the same bytes in ordinary shape. A per-line bound is the fix that covers all 205 at once rather than one pattern at a time. Every line survives -- only the middle of an over-wide one is dropped, and it says so -- since discarding whole lines here would put a head bias back into output whose verdict often sits at the end. */
export const INPUT_MAX_LINE_CHARS = 4000

export function clipWideLines(text: string, maxChars = INPUT_MAX_LINE_CHARS): string {
  if (text.length <= maxChars) return text
  let clipped = 0
  const out = text.split('\n').map((line) => {
    if (line.length <= maxChars) return line
    // A line this function already clipped is maxChars of content plus its marker; clipping it again would stack a second marker over the first.
    const marker = CLIPPED_MARKER_RE.exec(line)
    if (marker && line.length - marker[0].length <= maxChars) return line
    clipped += 1
    const keep = Math.floor(maxChars / 2)
    return line.slice(0, keep) + ` ... [${line.length - maxChars} chars clipped] ... ` + line.slice(line.length - (maxChars - keep))
  })
  return clipped === 0 ? text : out.join('\n')
}

/** True when the trimmed text is exactly one JSON object or array. JSON.parse is linear, so a stream that passes needs no per-line width bound: that bound exists for the line-oriented regexes, which a whole-document JSON consumer does not run on the raw text. */
export function isWholeJsonDocument(text: string): boolean {
  const t = text.trim()
  if (t[0] !== '{' && t[0] !== '[') return false
  try {
    JSON.parse(t)
    return true
  } catch {
    return false
  }
}

export function clampKeepingEnds(text: string, maxBytes: number): string | null {
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= maxBytes) return null
  const lines = text.split('\n')
  // The marker is part of the output, so its width comes out of the budget before the two ends are measured. Sized against the largest count it can ever print, so the figure finally rendered is never wider than the space reserved for it. Without this the result overran `maxBytes` by the marker's ~40 bytes, which is nothing against the 500KB input cap and decisive against a caller passing 60: {@link capBytes} is one, and it more than doubled its own limit. Where the reservation leaves nothing to split, there is no room for two ends and a marker at all, and the character-safe prefix below is the only shape that respects the cap.
  const budget = maxBytes - Buffer.byteLength(`... [${lines.length} more lines elided by token-goat]\n`, 'utf8')
  const half = Math.floor(budget / 2)
  let headEnd = 0
  for (let used = 0; headEnd < lines.length; headEnd++) {
    const n = Buffer.byteLength(lines[headEnd] as string, 'utf8') + 1
    if (used + n > half) break
    used += n
  }
  let tailStart = lines.length
  for (let used = 0; tailStart > headEnd; tailStart--) {
    const n = Buffer.byteLength(lines[tailStart - 1] as string, 'utf8') + 1
    if (used + n > half) break
    used += n
  }
  if (headEnd === 0 && tailStart === lines.length) return buf.subarray(0, utf8SafeEnd(buf, maxBytes)).toString('utf8')
  const elided = tailStart - headEnd
  return [
    ...lines.slice(0, headEnd),
    `... [${elided} more line${elided === 1 ? '' : 's'} elided by token-goat]`,
    ...lines.slice(tailStart),
  ].join('\n')
}

/** {@link clampKeepingEnds}'s marker line, with the count of lines it stands for. */
const LINES_ELIDED_LINE_RE = /^\.\.\. \[(\d+) more lines? elided by token-goat\]$/
/** The notice {@link capTokens} appends on its own last line. */
const TOKEN_CAP_NOTICE_LINE_RE = /^\[token-goat: output capped at ~\d+ tokens\]$/

/** The 1-based line span of `stored` that `shown` left out, so a recall pointer can name `--lines A-B` instead of the whole output: `shown` must be `stored` with one run of lines replaced by {@link clampKeepingEnds}'s marker (a trailing {@link capTokens} notice and blank lines allowed), every line before the marker equal to the stored copy's first lines and every line after it to its last lines, compared ANSI-stripped as capTokens measures, and the marker's count equal to the lines between. Null on any other shape, such as a filter that rewrote lines or a redaction that changed one, so the span never names a line the reader already saw or misses one it did not. `stored` is called only once `shown` carries exactly one marker, so a caller whose stored copy costs a redaction pass pays it only then. */
export function elidedLineRange(stored: () => string, shown: string): { from: number; to: number } | null {
  const lines = shown.split('\n')
  while (lines.length > 0 && (lines.at(-1) === '' || TOKEN_CAP_NOTICE_LINE_RE.test(lines.at(-1) as string))) lines.pop()
  let at = -1
  let count = 0
  for (const [i, line] of lines.entries()) {
    const m = LINES_ELIDED_LINE_RE.exec(line)
    if (m === null) continue
    if (at !== -1) return null
    at = i
    count = Number(m[1])
  }
  if (at === -1 || count < 1) return null
  // Mirrors how `bash-output --lines` numbers the stored text (src/cli_cached_output.ts): a final newline does not start another line.
  const all = stored().split('\n')
  if (all[all.length - 1] === '') all.pop()
  const head = lines.slice(0, at)
  const tail = lines.slice(at + 1)
  if (head.length + count + tail.length !== all.length) return null
  const differs = (line: string, at: number): boolean => stripAnsiEscapes(all[at] as string) !== line
  if (head.some((line, i) => differs(line, i)) || tail.some((line, i) => differs(line, all.length - tail.length + i))) return null
  return { from: head.length + 1, to: head.length + count }
}

/** The recall line naming exactly the lines {@link elidedLineRange} finds missing from `shown`, led by a newline, or '' when no single checked span exists. */
export function elidedLinesPointer(id: string, stored: () => string, shown: string): string {
  const cut = elidedLineRange(stored, shown)
  return cut === null ? '' : `\n[token-goat] lines not shown: token-goat bash-output ${id} --lines ${cut.from}-${cut.to}`
}

/** Trailing compression-summary marker appended by `CompressedOutput.withMarker`. */
export function compressionMarker(filter: string, pct: number): string {
  return `\n[token-goat: ${filter} filter -${Math.round(pct)}%; disable via TOKEN_GOAT_BASH_COMPRESS]`
}

/** Combine stdout/stderr with a `---` separator when both are present. Shared by {@link ToolFilter.combineOutput} (per-tool compression) and the below-floor original-output fallback in `bash_runner.ts`, so "what the agent would have seen with no filter at all" is defined once. */
export function combineStreams(stdout: string, stderr: string): string {
  if (stderr.trim() && stdout.trim()) return `${stdout.replace(/\s+$/, '')}\n---\n${stderr.replace(/\s+$/, '')}`
  return stdout.trim() ? stdout.replace(/\s+$/, '') : stderr.replace(/\s+$/, '')
}

// --------------------------------------------------------------------------- Shared regexes ---------------------------------------------------------------------------

/** Lines that signal an error/failure worth preserving through truncation. */
export const ERROR_SIGNAL_RE =
  /error:|Error:|ERROR|FAILED|failed|fatal:|Traceback|exception:|Exception:|AssertionError|assert |panic:/i

/** Failure lines of the test runners whose verdict words ERROR_SIGNAL_RE misses: Go's `--- FAIL: TestX`, `FAIL<tab>pkg` and bare `FAIL`, and Jest's and Vitest's `FAIL path` header and `● Suite › test` heading. Case-sensitive on purpose, so prose that says "fail" in lower case is not promoted. Every part is anchored at the line start, so a long line costs one scan, not one per start position. */
export const TEST_FAILURE_LINE_RE = /^\s*(?:--- FAIL:|FAIL(?:\s|$)|● )/

/** Compiler-warning diagnostics worth keeping when long output is truncated. */
const COMPILER_WARNING_RE = /\bwarning(?:\s+[a-z]+\d+)?\s*:/i

/** The first severity word of a compiler diagnostic, so a warning line is told from an error line by its own word and not by an `error` in an option (`-Werror`) or a file name (`error.c`). */
const DIAGNOSTIC_SEVERITY_RE = /\b(warning|error)(?:\s+[a-z]+\d+)?\s*:/i

/** A resource-table row whose status column reads as anything other than healthy, which is the row the command was almost certainly run to find. Deliberately drawn from the state vocabularies the callers of {@link truncateTableRows} actually print (kubectl pod/node phases and container waiting reasons, AWS resource and instance states, and helm 3's release statuses) rather than from {@link ERROR_SIGNAL_RE}, whose `failed`/`error` substring matching hits a resource merely *named* `error-handler` and would have promoted a healthy row on its name alone. Word-bounded for the same reason. The trailing lowercase entries are helm's: helm 3's release.Status values are lowercase strings that `helm list` prints verbatim, so the capitalised kubectl and CloudFormation entries above matched none of them. They are spelled out one by one rather than by making the whole pattern case-insensitive, because `/i` would additionally promote a kubectl or aws row on a lowercase `error`, `pending` or `terminating` anywhere in a name, namespace or image tag, and would still reach none of helm's statuses that the capitalised entries do not already spell, since the overlap is exactly `failed` and `unknown`. */
export const TABLE_ROW_ANOMALY_RE =
  /\b(?:CrashLoopBackOff|ImagePullBackOff|ErrImagePull|CreateContainerError|CreateContainerConfigError|InvalidImageName|RunContainerError|OOMKilled|Evicted|Terminating|ContainerCreating|PodInitializing|NotReady|SchedulingDisabled|Unschedulable|Pending|Failed|Error|Unknown|Unhealthy|DEGRADED|UNAVAILABLE|STOPPED|STOPPING|TERMINATED|TERMINATING|FAILED|ROLLBACK_COMPLETE|ROLLBACK_FAILED|CREATE_FAILED|UPDATE_FAILED|DELETE_FAILED|pending-install|pending-upgrade|pending-rollback|uninstalling)\b|(?<![\w-])(?:failed|unknown)(?![\w-])/

/** ISO-8601 / datetime / HH:MM:SS line-prefix used by CI logs and kubectl. */
export const TIMESTAMP_PREFIX_RE =
  /^\[?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?Z?\]?\s*|^\d{2}:\d{2}:\d{2}(?:[.,]\d+)?\s+/

/** A single token that is a shell redirect (`>`, `2>`, `>>`, `<`, `&>`, ...). */
export const REDIRECT_TOKEN_RE = /^(\d*)(>>?|<<?).*$|^&>$|^>&.*$/

/** Replace the contents of single- and double-quoted spans in `cmd` with `x` filler, dropping the quote characters themselves, and each backslash escape outside quotes with `xx`, so control-operator detection on the raw string doesn't false-positive on a literal `&`, `|`, `;`, etc. inside a quoted argument. The result is shorter than `cmd` by the quote characters it drops, so an index into it is not an index into `cmd`. Malformed/unterminated quotes mask through to the end of the string rather than throwing. */
export function maskQuotedSpans(cmd: string): string {
  let out = ''
  let i = 0
  const n = cmd.length
  while (i < n) {
    const ch = cmd[i]
    if (ch === '\\') {
      out += i + 1 < n ? 'xx' : 'x'
      i += 2
      continue
    }
    if (ch === "'") {
      i += 1
      const end = cmd.indexOf("'", i)
      const stop = end === -1 ? n : end
      out += 'x'.repeat(stop - i)
      i = end === -1 ? n : end + 1
      continue
    }
    if (ch === '"') {
      i += 1
      const start = i
      while (i < n && cmd[i] !== '"') {
        i += cmd[i] === '\\' && i + 1 < n ? 2 : 1
      }
      out += 'x'.repeat(i - start)
      if (i < n) i += 1
      continue
    }
    out += ch
    i += 1
  }
  return out
}

/** True when `cmd` contains an embedded newline, or an unquoted bare `&` (the background operator) that is not part of `&&`. Used to gate the bash-compress single-command wrapper: a backgrounded or newline-separated compound command must never be rewritten into `token-goat compress -c '<cmd>'`, since `spawnSync`'s piped stdio blocks on the backgrounded grandchild's inherited stdout until it exits or the wrapper times out, turning a fire-and-forget dev server into a hang. */
export function hasBareBackgroundOrNewline(cmd: string): boolean {
  return cmd.includes('\n') || cmd.includes('\r') || hasBareBackground(cmd)
}

// The background half alone, for a wrapper that runs the command's output through untouched and so has no single-command filter to protect: a newline is harmless to it, a detached job still hangs it.
export function hasBareBackground(cmd: string): boolean {
  const masked = maskQuotedSpans(cmd)
  for (let i = 0; i < masked.length; i++) {
    if (masked[i] !== '&') continue
    // Consume the second half of `&&` so neither character reads as a background operator.
    if (masked[i + 1] === '&') {
      i++
      continue
    }
    if (masked[i - 1] === '&') continue
    if (isRedirectAmpersand(masked, i)) continue
    return true
  }
  return false
}

/** True when the `&` at `index` duplicates a file descriptor rather than detaching the job: `2>&1`, `>&2` and `0<&3` put it against a preceding `<`/`>`, and `cmd &> log` against a following `>`. Bash requires that adjacency, so no whitespace is skipped on either side. Exported because `splitShellSegments` needs the same answer and used to reach it by a different route. It treats a bare `&` as a segment separator, so `rg -n pat src >&2 | tail -20` sheared into `['rg -n pat src >', '2', 'tail -20']` and the `2` remnant read as an unknown pipeline stage; three callers in `hooks_bash_commands.ts` compensated by deleting the literal strings ` 2>&1` and ` 2>/dev/null` from the command first, which covered the one spelling each had met and left `>&2`, `1>&2` and `&>` shearing. Those strips stay -- they also keep the two halves of a redirect out of separate segments for callers that walk them -- but the splitter and this gate now decide what counts as a background `&` the same way, once. */
export function isRedirectAmpersand(cmd: string, index: number): boolean {
  const before = cmd[index - 1]
  return before === '<' || before === '>' || cmd[index + 1] === '>'
}

/** True when any of `ops` appears in `cmd` OUTSIDE a quoted span. The compound-command gates used plain `cmd.includes('|')`, which cannot tell a shell pipeline from a quoted regex alternation: `grep -E 'foo|bar' src/` is a single command, but the naive check disqualified it from compression entirely. Reuses `maskQuotedSpans` -- the same masking `hasBareBackgroundOrNewline` already applies one line above those gates -- rather than adding a second masking implementation that could drift from it. Deliberately NOT for `$(` or a backtick: double quotes do not suppress command substitution, so masking double-quoted spans would wave through `echo "$(rm -rf /)"`. Those two operators keep their unmasked substring check. */
export function hasUnquotedOperator(cmd: string, ops: readonly string[]): boolean {
  const masked = maskQuotedSpans(cmd)
  return ops.some((op) => masked.includes(op))
}

const BYTES_ELIDED_MARKER_RE = /\n\.\.\. \[\d+ bytes elided by token-goat\]$/

/** The trailing lines {@link capBytes} and {@link capTokens} append in token-goat's own voice, as one anchored pattern. Both spellings, repeated, at the very end and nowhere else. */
const OWN_TRAILING_NOTICE_RE =
  /(?:\n(?:\[token-goat: output capped at ~\d+ tokens\]|\.\.\. \[\d+ bytes elided by token-goat\]))+$/

/** Split a filtered body into the bytes the command produced and the notices token-goat appended to the end of them. A caller that fences its output needs this. The fence's contract is that everything inside it came from somewhere else, and a cap notice is not from somewhere else -- it is token-goat explaining what it just did. Left inside, it makes our own voice indistinguishable from a forgery of it, which is the ambiguity the fence exists to remove; the marker neutraliser in `injection_scan.ts` makes that visible by escaping it, and an escaped notice of our own is the symptom, not the disease. Exempting the notice from that escape would be worse than either: the string is not a secret, so anything an attacker's output prints would inherit the same exemption. Nothing positional is lost by moving it out. Both cappers truncate the tail, so the point they are describing is the end of the body, which the closing tag already marks. */
export function splitOwnTrailingNotices(text: string): { body: string; notices: string } {
  const m = OWN_TRAILING_NOTICE_RE.exec(text)
  return m ? { body: text.slice(0, m.index), notices: m[0] } : { body: text, notices: '' }
}
const DIGITS_RE = /\d+/g
// C0/C1 control chars except tab (09), newline (0A), carriage return (0D).
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g

// --------------------------------------------------------------------------- Byte helpers (UTF-8, matching Python's .encode('utf-8')) ---------------------------------------------------------------------------

function utf8Len(s: string): number {
  return Buffer.byteLength(s, 'utf8')
}

// --------------------------------------------------------------------------- Encoding + normalisation ---------------------------------------------------------------------------

/** Strip null bytes so they never break regex matchers or line splitters. */
export function safeDecode(text: string): string {
  return text.indexOf('\x00') === -1 ? text : text.split('\x00').join('')
}

/** True when argv's command separates records with NUL: git -z, rg -0/--null, grep -Z/--null, grep -z/--null-data, find -print0. */
export function asksForNulOutput(argv: string[]): boolean {
  const stem = pathStem(argv[0] ?? '').toLowerCase()
  const args = argv.slice(1)
  if (stem === 'git') return args.includes('-z')
  if (stem === 'rg') return args.some((a) => a === '-0' || a === '--null')
  if (stem === 'grep') return args.some((a) => a === '--null' || a === '--null-data' || (/^-[a-zA-Z]+$/.test(a) && (a.includes('Z') || a.includes('z'))))
  if (stem === 'find') return args.includes('-print0')
  return false
}

/** Turn each NUL into a newline so the records a NUL-separated command wrote stay on separate lines. */
export function nulSeparatorsToNewlines(text: string): string {
  return text.split('\x00').join('\n')
}

/** Remove non-printable C0/C1 control chars, preserving tab/newline. */
export function sanitizeControlChars(text: string): string {
  return text.replace(CONTROL_CHAR_RE, '')
}

/** Collapse `\r`-overwrite progress lines to their final rendered state. Keeps only the segment after the last `\r` within each line. A line whose only `\r` is its own trailing character (e.g. curl on Windows emits `\r\n` per verbose line, and the preceding CRLF→LF pass only ever consumes one `\r` of a `\r\r\n` run, leaving a lone trailing `\r`) is real content with leftover line-ending debris, not a terminal overwrite — strip that single trailing `\r` first so it isn't mistaken for an overwrite marker that wipes the whole line to empty. */
export function stripProgress(text: string): string {
  if (!text.includes('\r')) return text
  return text
    .split('\n')
    .map((line) => {
      const trimmed = line.endsWith('\r') ? line.slice(0, -1) : line
      return trimmed.includes('\r') ? trimmed.slice(trimmed.lastIndexOf('\r') + 1) : trimmed
    })
    .join('\n')
}

/** Universal pre-filter pipeline: CRLF→LF, progress collapse, ANSI strip, control-char sanitise. Idempotent. Every filter runs its input through this before per-tool logic. */
export function normalise(text: string, opts: { skipProgress?: boolean } = {}): string {
  if (!text) return ''
  let t = text.replace(/\r\n/g, '\n')
  if (!opts.skipProgress) t = stripProgress(t)
  t = stripAnsiEscapes(t)
  return sanitizeControlChars(t)
}

// --------------------------------------------------------------------------- High-entropy token detection (UUID / SHA / JWT / API key) ---------------------------------------------------------------------------

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i
const LONG_HEX_RE = /\b[0-9a-f]{32,}\b/i
const JWT_RE = /\b[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/

/** Heuristic: does the line carry a high-entropy token (UUID, 32+ hex run, JWT, or a long mixed-class base64/alnum secret)? Such lines are emitted verbatim by `dedupeConsecutive(entropyBypass)` so unique IDs are never collapsed. */
export function hasHighEntropyToken(line: string): boolean {
  if (UUID_RE.test(line) || LONG_HEX_RE.test(line) || JWT_RE.test(line)) return true
  // Long token mixing upper, lower, and digits — base64-ish secrets/keys.
  for (const tok of line.split(/[\s"'`,;:()[\]{}<>]+/)) {
    if (tok.length < 24) continue
    if (/[a-z]/.test(tok) && /[A-Z]/.test(tok) && /[0-9]/.test(tok) && /^[A-Za-z0-9+/=_-]+$/.test(tok)) {
      return true
    }
  }
  return false
}

// --------------------------------------------------------------------------- Run-length dedupe ---------------------------------------------------------------------------

/** Collapse runs of identical consecutive lines to `line  (×N)`. Runs shorter than `minRun` are emitted verbatim (never adds spurious `(×1)`). With `entropyBypass`, lines carrying high-entropy tokens are always emitted intact. */
export function dedupeConsecutive(
  lines: Iterable<string>,
  opts: { minRun?: number; fmt?: (line: string, count: number) => string; entropyBypass?: boolean } = {},
): string[] {
  const minRun = opts.minRun ?? 2
  const fmt = opts.fmt ?? ((line: string, count: number) => `${line}  (×${count})`)
  const entropyBypass = opts.entropyBypass ?? false
  const out: string[] = []
  let prev: string | null = null
  let count = 0
  const flush = (): void => {
    if (prev === null) return
    // A run of blank lines is squeezed to one blank line: `fmt` would render it as a free-standing `  (×2)` line with nothing for the counter to describe.
    if (count >= minRun) out.push(prev.trim() === '' ? '' : fmt(prev, count))
    else for (let i = 0; i < count; i++) out.push(prev)
  }
  for (const line of lines) {
    if (entropyBypass && hasHighEntropyToken(line)) {
      flush()
      prev = null
      count = 0
      out.push(line)
      continue
    }
    if (line === prev || (prev !== null && prev.trim() === '' && line.trim() === '')) {
      count += 1
      continue
    }
    flush()
    prev = line
    count = 1
  }
  flush()
  return out
}

/** Collapse repeated lines in text without allocating the intermediate array that `text.split('\n')` would create. */
export function dedupeConsecutiveText(
  text: string,
  opts: { minRun?: number; fmt?: (line: string, count: number) => string; entropyBypass?: boolean } = {},
): string {
  // Single-line output cannot contain a repeated run. Keep the common case allocation-free while preserving the explicit minRun=1 behavior.
  if ((opts.minRun ?? 2) > 1 && text.indexOf('\n') === -1) return text

  function* lines(): IterableIterator<string> {
    let start = 0
    while (start <= text.length) {
      const newline = text.indexOf('\n', start)
      if (newline === -1) {
        yield text.slice(start)
        return
      }
      yield text.slice(start, newline)
      start = newline + 1
    }
  }
  return dedupeConsecutive(lines(), opts).join('\n')
}

/** Collapse runs of lines that are identical after normalising digit runs to a placeholder — e.g. repeated diff line numbers or per-item counters that differ only in their numeric component. */
export function dedupeNumericRuns(
  lines: Iterable<string>,
  opts: { minRun?: number } = {},
): string[] {
  const minRun = opts.minRun ?? 2
  const arr = Array.from(lines)
  const out: string[] = []
  let i = 0
  while (i < arr.length) {
    const key = arr[i]!.replace(DIGITS_RE, '#')
    let j = i + 1
    while (j < arr.length && arr[j]!.replace(DIGITS_RE, '#') === key) j += 1
    const run = j - i
    if (run >= minRun) {
      out.push(arr[i]!)
      out.push(`... [${run - 1} similar lines collapsed by token-goat]`)
    } else {
      for (let k = i; k < j; k++) out.push(arr[k]!)
    }
    i = j
  }
  return out
}

// --------------------------------------------------------------------------- Line / byte / token capping ---------------------------------------------------------------------------

/** Cap `lines` at `maxLines` by keeping head + tail with an omission marker. Favours the tail (where summaries/failures live) via `headRatio`. The marker is one extra line, so output length is `maxLines + 1` by design. */
export function truncateMiddle(
  lines: string[],
  maxLines: number,
  opts: { headRatio?: number; markerFmt?: (n: number) => string } = {},
): string[] {
  if (lines.length <= maxLines) return lines
  const headRatio = opts.headRatio ?? 0.4
  const markerFmt = opts.markerFmt ?? ((n: number) => `... [${n} lines elided by token-goat]`)
  const headKeep = Math.max(1, Math.floor(maxLines * headRatio))
  const tailKeep = Math.max(1, maxLines - headKeep)
  const elided = lines.length - headKeep - tailKeep
  return [...lines.slice(0, headKeep), markerFmt(elided), ...lines.slice(lines.length - tailKeep)]
}

/** Cap at `maxLines` while preserving error traces and compiler warnings from the middle. */
export function truncateMiddleSmart(
  lines: string[],
  maxLines: number,
  opts: {
    headKeep?: number
    tailKeep?: number
    errorContext?: number
    maxErrorLines?: number
    markerFmt?: (n: number) => string
    /** A further line-anchored pattern that marks a line as a signal, for a tool whose failure line carries no error word (bun's `(fail) name`). */
    extraSignal?: RegExp
    /** Share of the budget kept from the head when no line is a signal, as in {@link truncateMiddle}. */
    headRatio?: number
  } = {},
): string[] {
  if (lines.length <= maxLines) return lines
  const headKeep = opts.headKeep ?? 10
  const tailKeep = opts.tailKeep ?? 10
  const errorContext = opts.errorContext ?? 2
  const maxErrorLines = opts.maxErrorLines ?? 10
  const markerFmt = opts.markerFmt ?? ((n: number) => `--- ${n} lines omitted ---`)

  // Errors and warnings are collected apart: errors take the signal slots first and warnings fill the slots left, so a single compiler error is not pushed out by a long run of warnings.
  const realErrorIndices: number[] = []
  const warningIndices: number[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (COMPILER_WARNING_RE.test(line) && DIAGNOSTIC_SEVERITY_RE.exec(line)?.[1]?.toLowerCase() === 'warning') warningIndices.push(i)
    else if (ERROR_SIGNAL_RE.test(line) || TEST_FAILURE_LINE_RE.test(line) || COMPILER_WARNING_RE.test(line) || opts.extraSignal?.test(line) === true) realErrorIndices.push(i)
  }
  const pickBothEnds = (indices: number[], slots: number): number[] =>
    indices.length <= slots
      ? indices
      : slots <= 0
        ? []
        : [...indices.slice(0, Math.ceil(slots / 2)), ...indices.slice(indices.length - Math.floor(slots / 2))]
  const errorIndices = [...realErrorIndices, ...warningIndices].sort((a, b) => a - b)
  // truncateMiddle adds one note to the lines it keeps, so it gets one line less to stay inside the budget.
  if (errorIndices.length === 0) return truncateMiddle(lines, Math.max(1, maxLines - 1), { markerFmt, ...(opts.headRatio === undefined ? {} : { headRatio: opts.headRatio }) })

  const total = lines.length
  const room = Math.max(0, maxLines - 2)
  const effHead = Math.min(headKeep, Math.floor(total / 4), Math.ceil(room / 2))
  const effTail = Math.min(tailKeep, Math.floor(total / 4), Math.floor(room / 2))

  // Error signals are drawn from both ends rather than taking the first `maxErrorLines`. Which end carries the real fault depends on the tool: a compiler's first error is usually the root cause and everything after it a cascade, while a test runner's failure block and verdict sit at the very end. Measured on a 2,407,245-byte `npm test` of this repository, the vitest filter kept 60,720 lines holding 139 error signals; the first ten fell between lines 379 and 3,813, so the actual failing test at line 60,685 -- and the five signals after it -- received no context at all, and the delivered output said a test had failed without saying which. Splitting the budget keeps both ends reachable without ranking one convention above the other.
  const chosenReal = pickBothEnds(realErrorIndices, maxErrorLines)
  const chosenErrors = [...chosenReal, ...pickBothEnds(warningIndices, maxErrorLines - chosenReal.length)].sort((a, b) => a - b)

  // The output costs its kept lines plus one omission note per run of omitted lines, and the budget counts the notes.
  const keep = new Uint8Array(total)
  let cost = 1
  const tryAdd = (i: number): boolean => {
    if (keep[i]) return true
    const left = i === 0 || keep[i - 1] === 1
    const right = i === total - 1 || keep[i + 1] === 1
    const delta = left && right ? 0 : left || right ? 1 : 2
    if (cost + delta > maxLines) return false
    keep[i] = 1
    cost += delta
    return true
  }
  for (let i = 0; i < effHead; i++) tryAdd(i)
  for (let i = total - effTail; i < total; i++) tryAdd(i)
  // Context is gathered in signal order and stopped at the budget, rather than gathered wholesale and then sliced. Slicing a set sorted by line index keeps its lowest indices, which would have re-imposed the exact head bias the selection above exists to remove: whenever the context lines outrun the budget, the first thing dropped is the late-file signal deliberately taken from the tail. The visit order alternates front and back, and walks the back signals from the very end inwards, so a budget too small for all of them still spends on both ends and spends the last of it nearest the point a run stopped.
  const half = Math.ceil(chosenErrors.length / 2)
  const front = chosenErrors.slice(0, half)
  const back = chosenErrors.slice(half).reverse()
  const visitOrder: number[] = []
  for (let k = 0; k < Math.max(front.length, back.length); k++) {
    if (k < front.length) visitOrder.push(front[k]!)
    if (k < back.length) visitOrder.push(back[k]!)
  }

  outer: for (const ei of visitOrder) {
    for (let d = 0; d <= errorContext; d++) {
      for (const ci of d ? [ei - d, ei + d] : [ei]) {
        if (ci < 0 || ci >= total || ci < effHead || ci >= total - effTail) continue
        if (!tryAdd(ci) && d === 0) break outer
      }
    }
  }

  // Budget the error context left unused goes to the tail first (the last run of omitted lines is pulled in from its lower edge), then to the head (the first run from its upper edge), then to the runs between, last to first.
  const runs: Array<[number, number]> = []
  for (let i = 0; i < total; i++) {
    if (keep[i]) continue
    let j = i
    while (j + 1 < total && !keep[j + 1]) j++
    runs.push([i, j])
    i = j
  }
  const last = runs.length - 1
  const pullOrder = [last, 0, ...Array.from({ length: Math.max(0, last - 1) }, (_, k) => last - 1 - k)]
  for (const r of runs.length > 1 ? pullOrder : [0]) {
    const [from, to] = runs[r]!
    for (let k = 0; k <= to - from; k++) if (!tryAdd(r === 0 && last > 0 ? from + k : to - k)) break
  }

  const result: string[] = []
  for (let i = 0; i < total; i++) {
    if (keep[i]) {
      result.push(lines[i]!)
      continue
    }
    let j = i
    while (j + 1 < total && !keep[j + 1]) j++
    result.push(markerFmt(j - i + 1))
    i = j
  }
  return result
}

/** Truncate `text` to `maxBytes` UTF-8 bytes, cutting at a line boundary when one exists in budget and never splitting a multibyte code point. Appends a bytes-elided marker. */
export function capBytes(text: string, maxBytes: number): string {
  const encoded = Buffer.from(text, 'utf8')
  if (encoded.length <= maxBytes) return text
  // Sized against the largest count this can ever print, so the exact figure below is never wider than the space reserved for it and the result cannot overshoot `maxBytes`.
  const widestMarker = `\n... [${encoded.length} bytes elided by token-goat]`
  const budget = maxBytes - Buffer.byteLength(widestMarker, 'utf8')
  if (budget <= 0) return widestMarker.trim()
  // Both ends, not a head trim. This runs as step 9 of {@link ToolFilter.apply}, after step 8 has already made a deliberate head-and-tail selection, so a head trim here deleted exactly the tail the step before it chose to keep. On a failing 2.4MB test run that meant the summary and the failure block were selected and then dropped one step later. `capBytes` is also the last thing every filter passes through and the only cap `misc.ts` applies at all, so the class landed on every family at once. See {@link clampKeepingEnds}.
  const kept = clampKeepingEnds(text, budget) ?? text
  // Measured against what actually survived rather than against `maxBytes`: the both-ends clamp spends some of its budget on its own elision marker, so a count derived from the cap alone would understate the loss and report less discarded than really was.
  return `${kept}\n... [${encoded.length - Buffer.byteLength(kept, 'utf8')} bytes elided by token-goat]`
}

/** Truncate `text` to approximately `maxTokens` tokens, measured on the ANSI-stripped string so escape sequences don't trip the cap early. */
export function capTokens(text: string, maxTokens: number): string {
  // Stripping ANSI can only shorten the text, so avoid scanning common under-budget output.
  if (text.length / 3.5 <= maxTokens) return text
  const clean = stripAnsiEscapes(text)
  if (clean.length / 3.5 <= maxTokens) return text
  const maxBytes = Math.floor(maxTokens * 3.5)
  // Both ends, not the first `maxBytes`: every caller passes command output, whose verdict sits at the end. `bash_runner` applies this to the delivered body of any filter once context pressure sets a budget, so a head-only cut here threw away the very tail the pre-filter clamp preserves, and a 1,071,063-byte run capped to 2,000 tokens came back holding its first 57 lines and nothing else. See {@link clampKeepingEnds}.
  let truncated = clampKeepingEnds(clean, maxBytes) ?? clean
  // Only a notice in the trailing run means already capped; the same words earlier are the body's own text.
  const trailingNotices = splitOwnTrailingNotices(truncated).notices
  if (!trailingNotices.split('\n').some((line) => TOKEN_CAP_NOTICE_LINE_RE.test(line))) {
    truncated = truncated.replace(BYTES_ELIDED_MARKER_RE, '')
    truncated += `\n[token-goat: output capped at ~${maxTokens} tokens]`
  }
  return truncated
}

// --------------------------------------------------------------------------- Line-shaping utilities shared across filters ---------------------------------------------------------------------------

/** Head lines + count marker + tail lines when `lines` exceeds `head + tail`; otherwise the lines joined unchanged. `noun` is singular so the marker agrees with a count of one; pass `plural` when it is not `noun` + "s". */
export function headTailCompress(lines: string[], head: number, tail: number, noun = 'item', plural = `${noun}s`): string {
  const total = lines.length
  if (total <= head + tail) return lines.join('\n')
  const elided = total - head - tail
  return [...lines.slice(0, head), `... [${countNoun(elided, `more ${noun}`, `more ${plural}`)} elided by token-goat]`, ...lines.slice(total - tail)].join(
    '\n',
  )
}

/** {@link headTailCompress} that also keeps the first `maxErrors` lines of the cut middle that ERROR_SIGNAL_RE matches, in their order, between the head and the tail. A log is read to find its error line, and the middle is where it sits as often as at either end. The marker counts what was left out and says how many error lines came back; with no error line in the middle the output is the same as headTailCompress. */
export function headTailKeepErrors(lines: string[], head: number, tail: number, noun = 'item', maxErrors = 20, plural = `${noun}s`): string {
  const total = lines.length
  if (total <= head + tail) return lines.join('\n')
  const middle = lines.slice(head, total - tail)
  const errors = middle.filter((l) => ERROR_SIGNAL_RE.test(l))
  const keptErrors = errors.slice(0, maxErrors)
  const elided = middle.length - keptErrors.length
  const errorNote = keptErrors.length ? `; ${keptErrors.length} of ${countNoun(errors.length, 'error line')} from that part kept below` : ''
  const marker = elided > 0 ? [`... [${countNoun(elided, `more ${noun}`, `more ${plural}`)} elided by token-goat${errorNote}]`] : []
  return [...lines.slice(0, head), ...marker, ...keptErrors, ...lines.slice(total - tail)].join('\n')
}

/** Truncate a `--output table`/`kubectl get`-shaped result (header + N rows) to its first `maxRows` non-empty lines, appending an elision marker whose `hint` names the tool-specific flag(s) that actually narrow the row count. Shared by cloud_providers.ts's AWS table truncation and containers.ts's kubectl table truncation, which each used to carry their own copy of this exact loop -- one of those copies once carried a hint borrowed verbatim from the other tool (kubectl's `--selector`/`-l` shown to AWS CLI users, who have no such flag), with nothing structural preventing a hint from drifting onto the wrong tool's copy again. One shared implementation with a required, per-call-site `hint` argument makes that mismatch impossible to reintroduce silently. */
export function truncateTableRows(text: string, maxRows: number, hint: string): string {
  // A listing of several resource kinds (`kubectl get pods,deployments`) is several tables split by blank lines, each with its own header; cutting them as one table would count the second header as a row and miss its READY column.
  const blocks: string[][] = []
  let current: string[] = []
  for (const line of text.split('\n')) {
    if (line.trim()) current.push(line)
    else if (current.length) { blocks.push(current); current = [] }
  }
  if (current.length) blocks.push(current)
  if (blocks.length <= 1) return cutTableBlock(text, maxRows, hint)
  const cut = blocks.map((b) => cutTableBlock(b.join('\n'), maxRows, hint))
  return cut.some((c, i) => c !== blocks[i]!.join('\n')) ? cut.join('\n\n') : text
}

/** Never fewer than this many unhealthy rows are shown, whatever the row budget, so a broken rollout is listed whole. */
const MIN_UNHEALTHY_ROWS_SHOWN = 30

/** True when the row's READY cell reads `a/b` with a < b and the row does not say Completed. Only the column the header names READY is read, so a `0/1` under COMPLETIONS or any other header stays a plain row. */
function notReadyByReadyColumn(row: string, readyIdx: number): boolean {
  if (readyIdx < 0) return false
  const m = /^(\d+)\/(\d+)$/.exec(row.trim().split(/\s+/)[readyIdx] ?? '')
  if (!m || Number(m[1]) >= Number(m[2])) return false
  return !/\bCompleted\b/.test(row)
}

function cutTableBlock(text: string, maxRows: number, hint: string): string {
  const lines = text.split('\n')
  const nonEmpty = lines.filter((l) => l.trim())
  if (nonEmpty.length <= maxRows + 1) return text
  const header = nonEmpty[0] as string
  const rows = nonEmpty.slice(1)
  const readyIdx = header.trim().split(/\s+/).indexOf('READY')
  const isAnomaly = (row: string): boolean => TABLE_ROW_ANOMALY_RE.test(row) || notReadyByReadyColumn(row, readyIdx)
  const totalAnomalies = rows.filter(isAnomaly).length
  const anomalyCap = Math.max(maxRows, MIN_UNHEALTHY_ROWS_SHOWN)
  // Position is not what makes a row worth keeping. Nobody runs `kubectl get pods` or `aws ... --output table` to read the first ten rows: they run it to find the one that is not healthy, and which line that is depends on the order the API happened to return, not on anything the reader chose. Keeping the head alone therefore dropped the answer whenever the unhealthy resource sorted past the budget. Rows carrying a not-healthy signal are taken first, the remainder is filled from the top, and the survivors are re-emitted in their original order so the table still reads as a table.
  const wanted = new Set<number>()
  for (let i = 0; i < rows.length && wanted.size < anomalyCap; i++) {
    if (isAnomaly(rows[i] as string)) wanted.add(i)
  }
  const anomalies = wanted.size
  for (let i = 0; i < rows.length && wanted.size < maxRows; i++) wanted.add(i)
  const kept = [...wanted].sort((a, b) => a - b)
  const elided = rows.length - kept.length
  if (elided === 0) return text
  const unhealthyNote = totalAnomalies > anomalies
    ? `${countNoun(totalAnomalies, 'row')} not ready, ${anomalies} of them kept for a not-ready status`
    : `${countNoun(anomalies, 'row')} kept for a not-ready status`
  const note = anomalies
    ? `[token-goat: ${countNoun(elided, 'more row')}; ${unhealthyNote}, the rest from the top; ${hint}]`
    : `[token-goat: ${countNoun(elided, 'more row')}; ${hint}]`
  return `${[header, ...kept.map((i) => rows[i] as string)].join('\n')}\n${note}`
}

/** Keep only the first `keep` lines matching `pattern`; drop the rest with a count. */
export function trimRepeatedPrefix(lines: string[], pattern: RegExp, keep: number): string[] {
  const out: string[] = []
  let matched = 0
  let dropped = 0
  for (const line of lines) {
    if (pattern.test(line)) {
      matched += 1
      if (matched <= keep) out.push(line)
      else dropped += 1
    } else {
      out.push(line)
    }
  }
  if (dropped) out.push(`[token-goat: +${countNoun(dropped, 'more line')} matching ${pattern.source}]`)
  return out
}

/** Strip common ISO-8601 / datetime / HH:MM:SS timestamp prefixes from each line. */
export function stripTimestamps(lines: string[]): string[] {
  return lines.map((ln) => ln.replace(TIMESTAMP_PREFIX_RE, ''))
}

/** The short flags of a log command that take a value, so a `t` after one of them in the same word (`-ntest`) is part of the value and not the timestamps flag. */
const _SHORT_VALUE_FLAGS = new Set(['n', 'c', 'l', 's', 'o'])

/** True when the command asks for a time on each line: `--timestamps` (or `--timestamps=true`), or a short flag word that holds a `t` (`-t`, `-ft`, `-tf`) before any flag that takes a value. Words after a bare `--` are arguments, never flags. */
export function asksForTimestamps(argv: string[]): boolean {
  for (const word of argv.slice(1)) {
    if (word === '--') return false
    if (word.startsWith('--')) {
      if (word === '--timestamps' || /^--timestamps=(?:true|1|yes)$/i.test(word)) return true
      continue
    }
    if (!/^-[A-Za-z]+/.test(word)) continue
    for (const letter of word.slice(1)) {
      if (letter === 't') return true
      if (_SHORT_VALUE_FLAGS.has(letter) || !/[A-Za-z]/.test(letter)) break
    }
  }
  return false
}

/** Split `text` into blocks demarcated by lines matching `blockRe` (the match is the first line of each block). Leading content before the first match is the first block. */
export function splitBlocks(text: string, blockRe: RegExp): string[] {
  const blocks: string[] = []
  let current: string[] = []
  for (const line of text.split('\n')) {
    if (blockRe.test(line)) {
      if (current.length) blocks.push(current.join('\n'))
      current = [line]
    } else {
      current.push(line)
    }
  }
  if (current.length) blocks.push(current.join('\n'))
  return blocks
}

/** Append `msg` to `notes` when `value` is truthy. */
export function maybeNote(notes: string[], value: unknown, msg: string): void {
  if (value) notes.push(msg)
}

/** Collapse 3+ consecutive blank lines to a single blank line. */
export function squeezeBlankLines(text: string): string {
  return text.replace(/\n\s*\n\s*\n+/g, '\n\n')
}

/** Combined output when a command failed (non-zero exit) and produced stderr; `null` otherwise (signalling the caller to continue normal compression). */
export function preserveStderrOnError(stdout: string, stderr: string, exitCode: number): string | null {
  if (exitCode !== 0 && stderr.trim()) {
    return stdout.trim() ? `${stdout.replace(/\s+$/, '')}\n---\n${stderr.replace(/\s+$/, '')}` : stderr
  }
  return null
}

// --------------------------------------------------------------------------- Command prefix stripping + argv parsing ---------------------------------------------------------------------------

const PASSTHROUGH_PREFIXES = new Set([
  'sudo', 'doas', 'time', 'nice', 'ionice', 'nohup', 'exec', 'env', 'stdbuf', 'unbuffer', 'script',
])

const PYTHON_LAUNCHERS: ReadonlySet<string> = new Set(['python', 'python3', 'py'])

const TWO_TOKEN_PREFIXES: Record<string, ReadonlySet<string>> = {
  python: new Set(['-m']),
  python3: new Set(['-m']),
  py: new Set(['-m']),
  // `tool` is deliberately absent: `uv tool install/upgrade/uninstall/update <bin>` produces uv's own package-management output (handled by UvFilter.matches()'s own `tool` branch on the unstripped argv) -- it must not be consumed here. `uv tool run <bin>` is the one `tool` subcommand that really does execute `<bin>` and stream its output; it gets a dedicated 3-token strip below.
  uv: new Set(['run']),
  uvx: new Set(),
  poetry: new Set(['run']),
  rye: new Set(['run']),
  pdm: new Set(['run']),
  pipenv: new Set(['run']),
  npx: new Set(),
  // `bunx` is bun's package runner and `bun x` its alias (bun docs/pm/bunx.mdx); no other `bun` subcommand launches a tool.
  bunx: new Set(),
  bun: new Set(['x']),
  pnpm: new Set(['exec', 'dlx']),
  yarn: new Set(['exec', 'dlx']),
  bundle: new Set(['exec']),
  hatch: new Set(['run']),
  // `tox` is deliberately absent: `tox -e py312`'s `-e py312` is an environment selector, not a launcher token, so argv[2] (`py312`) is never a real binary. ToxFilter matches on the unstripped `tox` stem directly (see misc.ts).
}

/** Return the final path segment (basename), normalising backslashes. */
export function pathName(p: string): string {
  const norm = p.replace(/\\/g, '/')
  const idx = norm.lastIndexOf('/')
  return idx >= 0 ? norm.slice(idx + 1) : norm
}

/** Path stem: basename with its last extension removed (`py.test` → `py`). */
export function pathStem(p: string): string {
  const name = pathName(p)
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(0, dot) : name
}

/** gh global flags that consume a separate next-token value (e.g. `gh -R owner/repo pr list`) -- without this, positionalArgs() lets the value token survive and shifts subcommand routing. */
export const GH_GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set(['-R', '--repo', '--hostname'])

/** Positional arguments only (drop `-x` / `--xyz` flags). Optionally accepts `valueFlags`, the set of long flags (e.g. `--profile`) that take a SEPARATE next-token value rather than a `--flag=value` or a no-value boolean form -- without it, that value token (which itself doesn't start with `-`) survives the filter and shifts every real positional after it by one. This matters for callers (AwsCliFilter's `s3 cp`/`cloudformation describe-stack-events` subcommand routing, say) that key off `positionals[0]`/`positionals[1]`: a real-world `aws --profile prod s3 cp ...` invocation -- global flags placed before the subcommand are valid AWS CLI syntax, not a rare edge case -- silently misrouted to the generic JSON/table fallback instead of the dedicated S3-transfer compressor, with no error, just a permanently over-verbose upload/download log. Omitted (the default), this behaves exactly as before. */
export function positionalArgs(args: string[], valueFlags?: ReadonlySet<string>): string[] {
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string
    if (a.startsWith('-')) {
      if (valueFlags?.has(a) === true && i + 1 < args.length) i++
      continue
    }
    out.push(a)
  }
  return out
}

// `-i` is deliberately absent: for the passthrough wrappers this set gates (sudo, env, ...), `-i` takes no value (`sudo -i`, `env -i`), so treating it as value-taking would consume the real binary token as its "value".
const SHORT_FLAGS_WITH_VALUE = new Set(['-n', '-c', '-u', '-e'])
// sudo(8) reads -n without a value (nice does not); sudo.ws/docs/man/sudo.man, 2026-12-24.
const SUDO_SHORT_FLAGS_WITH_VALUE = new Set(['-u', '-g', '-h', '-p', '-C', '-D', '-R', '-T', '-U', '-r', '-t'])
// env(1) also takes a value for -C DIR, which the shared set does not know (env 8.32 --help).
const WRAPPER_SHORT_FLAGS_WITH_VALUE = new Map<string, Set<string>>([
  ['sudo', SUDO_SHORT_FLAGS_WITH_VALUE],
  ['env', new Set([...SHORT_FLAGS_WITH_VALUE, '-C'])],
])

/** How many places a note that says where dropped findings were lists before it counts the rest. */
export const MAX_DROPPED_PLACES = 10

/** `a.ts:3, b.ts:9, and 4 more`: the first ten places as given, then the number of the rest, so a count in a note stays true to what is listed. */
export function formatPlaces(places: readonly string[]): string {
  const shown = places.slice(0, MAX_DROPPED_PLACES).join(', ')
  const rest = places.length - MAX_DROPPED_PLACES
  return rest > 0 ? `${shown}, and ${rest} more` : shown
}

/** Whether the words are all the interpreter's own options: a script path or `-m` ends them, so a later `-c` or `-m` is the script's or module's argument (`python -m pytest -c setup.cfg`), and only `-X` and `-W` take a separate value. Shared by the PowerShell inline-code rewrite and the module-run unwrap. */
export function interpreterOptionsOnly(preFlags: string): boolean {
  const words = preFlags.split(/\s+/).filter((w) => w !== '')
  for (let i = 0; i < words.length; i++) {
    const w = words[i] as string
    if (!/^-[A-Za-z0-9.]+$/.test(w) || w.startsWith('-m')) return false
    if (w === '-X' || w === '-W') i++
  }
  return true
}

/** Strip pass-through wrappers (sudo/env/nice/...) and resolve multi-token launchers (`python -m pytest`, `uv run pytest`, `npx jest`) to the real binary. Returns a new argv whose first element is the resolved binary. */
export function stripPrefixes(argv: string[]): string[] {
  if (argv.length === 0) return []
  let out = [...argv]
  // Strip leading env assignments and pass-through prefixes to a fixpoint: each can reveal more of the other (e.g. `env FOO=bar cmd` has an assignment after the wrapper, `FOO=bar sudo cmd` has a wrapper after the assignment), so alternate both passes until neither strips anything.
  for (;;) {
    const before = out.length
    // Strip leading env assignments (FOO=bar BAZ=qux cmd ...).
    while (out.length && out[0]!.includes('=') && !out[0]!.startsWith('-')) {
      const head = out[0]!.split('=', 1)[0]!
      if (head && (/[A-Za-z]/.test(head[0]!) || head[0] === '_') && /^[A-Za-z0-9_]+$/.test(head)) out.shift()
      else break
    }
    // Strip pass-through prefixes plus their short flags.
    while (out.length) {
      const wrapper = pathStem(out[0]!).toLowerCase()
      if (!PASSTHROUGH_PREFIXES.has(wrapper)) break
      out.shift()
      const valueFlags = WRAPPER_SHORT_FLAGS_WITH_VALUE.get(wrapper) ?? SHORT_FLAGS_WITH_VALUE
      while (out.length && out[0]!.startsWith('-')) {
        const flag = out.shift() as string
        if (valueFlags.has(flag) && out.length) out.shift()
      }
    }
    if (out.length === before) break
  }
  if (out.length === 0) return out
  // `uv tool run <bin>` (the long form of `uvx <bin>`) really does execute <bin> and stream its output — the real binary sits one token further out than `uv run <bin>`, so it needs its own 3-token strip rather than the generic two-token launcher table below (which deliberately excludes `tool`; see TWO_TOKEN_PREFIXES).
  if (pathStem(out[0]!).toLowerCase() === 'uv' && out[1] === 'tool' && out[2] === 'run' && out.length > 3) {
    return skipLauncherOptions(out.slice(3))
  }
  // Resolve two-token launchers (python -m pytest → pytest).
  const stem = pathStem(out[0]!).toLowerCase()
  // `python -P -m pytest`, `py -3.11 -m pytest`: drop the interpreter's own options so the module flag is second. An option this does not know (or `-c`, whose next word is code) leaves the argv as it was.
  if (PYTHON_LAUNCHERS.has(stem) && out.length > 3 && out[1] !== '-m') {
    const at = out.indexOf('-m', 2)
    const pre = at > 0 ? out.slice(1, at) : []
    if (at > 0 && !pre.includes('-c') && interpreterOptionsOnly(pre.join(' '))) out = [out[0]!, ...out.slice(at)]
  }
  const triggers = TWO_TOKEN_PREFIXES[stem]
  if (triggers !== undefined && out.length >= 2) {
    const nextTok = out[1]!
    if (triggers.size === 0 || triggers.has(nextTok)) {
      const consume = triggers.size === 0 ? 1 : 2
      if (out.length > consume) out = skipLauncherOptions(out.slice(consume))
    }
  }
  return out
}

/** Launcher flags that take their value as the next token, so skipping the flag must skip the value with it. Everything absent here is assumed value-less, which is the safe direction: an unrecognised `--flag value` leaves `value` at the front, no filter claims it, and the command falls back to generic -- where it already was. Consuming a token too many is the direction that hurts, because `npx --package vitest jest` would then match vitest's filter against jest's output. */
const LAUNCHER_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-p', '--package', '-c', '--call', '--userconfig', '--cache', '--shell', '--node-arg', '--npm',
  '--with', '--with-requirements', '--with-editable', '--python', '--directory', '--project', '--extra', '--group', '--index-url', '--index', '--find-links', '--constraint', '--override',
  '--filter', '--dir', '--workspace-root', '--shell-mode',
])

/** Drop the launcher's own options from the front of an already-resolved argv, so the real binary lands at index 0. `npx vitest run` resolved to `vitest` and matched its filter; `npx --yes vitest run` resolved to `--yes` and matched nothing, falling the most common scripted spelling of a test run back to generic compression. Same for `npx -y`, `uv run --no-sync pytest` and `pnpm exec --silent eslint .`. Only the *leading* run is skipped: a filter reads the flags belonging to the binary itself, so `positionalArgs` -- which drops flags wherever they appear -- is the wrong tool here even though it looks like the same job. */
function skipLauncherOptions(args: string[]): string[] {
  let i = 0
  while (i < args.length && args[i]!.startsWith('-') && args[i] !== '--') {
    const flag = args[i]!
    i++
    if (LAUNCHER_VALUE_FLAGS.has(flag) && i < args.length) i++
  }
  // `--` ends option parsing for every launcher in TWO_TOKEN_PREFIXES; the binary is the token after it.
  if (i < args.length && args[i] === '--') i++
  return i < args.length ? args.slice(i) : args
}

// --------------------------------------------------------------------------- Package-manager run-script resolution ---------------------------------------------------------------------------
//
// `npm test` / `npm run build` / `yarn lint` / `pnpm run build` / `bun run build` invoke a package.json script alias that never appears in the command string, so `selectFilter` dispatching on `argv[0]` (`npm`) can only ever land on the generic package-manager filter -- it has no way to see that `scripts.test` is `vitest run`. This resolves the script to the argv it actually executes so dispatch can match the specific filter (vitest, eslint, ...) instead, the same way `python -m pytest` resolves to `pytest` above.

/** Package-manager binaries whose subcommands can name a package.json script. */
const PACKAGE_MANAGER_SCRIPT_STEMS = new Set(['npm', 'pnpm', 'yarn', 'bun'])

/** Bound on `scripts.a` → `scripts.b` → ... chains, so a self-referencing script (`"test": "npm run test"`) terminates instead of looping forever. */
const MAX_SCRIPT_RESOLUTION_DEPTH = 5

/** A script body containing a shell control operator isn't one dispatchable command (`"test": "vitest run && eslint ."`) -- resolving to the first segment would silently discard the rest, so such scripts decline to resolve and fall through to the generic package-manager filter, which still compresses the *whole* combined output faithfully. */
const COMPOUND_SCRIPT_RE = /&&|\|\||[|;]|`|\$\(/

interface PackageJsonScriptsCacheEntry {
  mtimeMs: number
  scripts: Record<string, string>
}

/** Cache of `package.json` path → (mtime, parsed `scripts`), so the hot dispatch path re-reads a given package.json only when it changes on disk, not on every Bash call. */
const packageJsonScriptsCache = new Map<string, PackageJsonScriptsCacheEntry>()

/** Parse `candidate`'s `scripts` map, using the mtime-gated cache. Returns `{}` (and caches that) on any read/parse failure or a missing/malformed `scripts` field -- callers treat an empty map the same as "no script found" rather than a hard error. */
function loadPackageScripts(candidate: string, stat: fs.Stats): Record<string, string> {
  const cached = packageJsonScriptsCache.get(candidate)
  if (cached && cached.mtimeMs === stat.mtimeMs) return cached.scripts
  let scripts: Record<string, string> = {}
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(candidate, 'utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const raw = (parsed as Record<string, unknown>)['scripts']
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) scripts = raw as Record<string, string>
    }
  } catch {
    // Unreadable or malformed JSON -- cached as empty so the hot path doesn't re-parse a known-broken file on every call until it changes.
  }
  packageJsonScriptsCache.set(candidate, { mtimeMs: stat.mtimeMs, scripts })
  return scripts
}

/** Find the nearest ancestor `package.json` starting at `startDir` (the command's own working directory, NOT the repo root -- a monorepo subpackage's scripts must win over the root's) and return its `scripts` map, or `null` when none exists up to the filesystem root. */
function findNearestPackageScripts(startDir: string): Record<string, string> | null {
  let dir = startDir
  for (;;) {
    const candidate = path.join(dir, 'package.json')
    try {
      const stat = fs.statSync(candidate)
      if (stat.isFile()) return loadPackageScripts(candidate, stat)
    } catch {
      // No package.json at this level -- walk up.
    }
    const parent = path.dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

/** Yarn's own subcommands, classic and berry. A bare `yarn <name>` runs the built-in when the name is one of these, whatever the package.json says, so the scripts map must not be consulted for them. `test`, `build`, `start` and `lint` are deliberately absent: none is a yarn built-in, and `yarn test` is yarn's documented shorthand for `yarn run test`. Provenance: FORMAT-DERIVED from yarn's published command list (classic 1.x plus berry's additions), not from any matcher here. */
const YARN_BUILTIN_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'access', 'add', 'audit', 'autoclean', 'bin', 'cache', 'check', 'config', 'create', 'dedupe', 'dlx',
  'exec', 'explain', 'generate-lock-entry', 'global', 'help', 'import', 'info', 'init', 'install',
  'licenses', 'link', 'list', 'login', 'logout', 'node', 'npm', 'outdated', 'owner', 'pack', 'patch',
  'plugin', 'policies', 'rebuild', 'remove', 'set', 'stage', 'tag', 'team', 'unlink', 'unplug', 'up',
  'upgrade', 'upgrade-interactive', 'version', 'versions', 'why', 'workspace', 'workspaces',
])

/** Extract the script name a package-manager invocation names, or `null` when `args` isn't a run-script form this resolver handles (bare subcommands like `npm install`, `npm ci`, `npm ls` are deliberately left alone -- see the module doc comment). */
function scriptNameFromArgs(stem: string, args: string[]): string | null {
  const [a0, a1] = args
  if (a0 === undefined) return null
  switch (stem) {
    case 'npm':
    case 'pnpm':
      // `npm test`/`npm t` and `pnpm test`/`pnpm t` are package-manager shorthands for the `test` script even without an explicit `run`.
      if (a0 === 'test' || a0 === 't') return 'test'
      if ((a0 === 'run' || a0 === 'run-script') && a1 !== undefined) return a1
      return null
    case 'bun':
      // Bare `bun test` is bun's own built-in test runner, not a script alias -- only the explicit `bun run <script>` form names a package.json script.
      if (a0 === 'run' && a1 !== undefined) return a1
      return null
    case 'yarn':
      // Yarn's classic CLI runs a script by bare name (`yarn lint`) as well as via `run`. A bare first token that is also a yarn built-in must be refused here rather than looked up: the lookup was assumed to decline on its own by missing the scripts map, and it does not miss when a script of that name exists. `"install": "husky install"` and a `"version"` release script are both ordinary entries, and with either present `yarn install` resolved to the script's argv -- so yarn's own dependency-install output was handed to husky's filter.
      if (a0 === 'run' && a1 !== undefined) return a1
      if (!a0.startsWith('-') && !YARN_BUILTIN_SUBCOMMANDS.has(a0)) return a0
      return null
    default:
      return null
  }
}

/** Resolve `npm test` / `npm run <script>` / `yarn <script>` / `pnpm run <script>` / `bun run <script>` to the argv of the command the script actually executes, by reading the nearest ancestor `package.json`'s `scripts` map (relative to `cwd`, the command's own working directory). Returns `null` -- meaning "fall through to ordinary dispatch on the unresolved argv" -- for anything this can't safely resolve: not a package-manager invocation at all, not a run-script form, no ancestor `package.json`, an unreadable/malformed one, the named script missing, or a script body that isn't a single dispatchable command (compound `&&`/`||`/`;`/ pipe scripts, or a chain exceeding {@link MAX_SCRIPT_RESOLUTION_DEPTH} hops). Never throws. */
export function resolvePackageManagerScript(argv: string[], cwd: string): string[] | null {
  try {
    let current = argv
    let resolvedAny = false
    for (let depth = 0; depth < MAX_SCRIPT_RESOLUTION_DEPTH; depth++) {
      if (current.length === 0) break
      const stem = pathStem(current[0]!).toLowerCase()
      if (!PACKAGE_MANAGER_SCRIPT_STEMS.has(stem)) break
      const scriptName = scriptNameFromArgs(stem, current.slice(1))
      if (scriptName === null) break
      const scripts = findNearestPackageScripts(cwd)
      if (scripts === null) break
      const scriptCmd = scripts[scriptName]
      if (typeof scriptCmd !== 'string' || !scriptCmd.trim()) break
      if (COMPOUND_SCRIPT_RE.test(scriptCmd)) break
      let nextArgv: string[]
      try {
        nextArgv = shlexSplit(scriptCmd)
      } catch {
        break
      }
      if (nextArgv.length === 0) break
      current = nextArgv
      resolvedAny = true
    }
    return resolvedAny ? current : null
  } catch {
    // Must never throw or block dispatch -- fall through to the unresolved argv.
    return null
  }
}

// --------------------------------------------------------------------------- Minimal POSIX-ish shlex split (for command detection) ---------------------------------------------------------------------------

/** Split a command line into tokens, honouring single quotes, double quotes, and backslash escapes — enough for dispatch (binary + subcommand detection). Throws on an unterminated quote, matching Python's `shlex.split`. */
export function shlexSplit(cmd: string): string[] {
  const tokens: string[] = []
  let cur = ''
  let has = false
  let i = 0
  const n = cmd.length
  while (i < n) {
    const ch = cmd[i]
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      if (has) {
        tokens.push(cur)
        cur = ''
        has = false
      }
      i += 1
      continue
    }
    has = true
    if (ch === '\\') {
      if (i + 1 < n) {
        cur += cmd[i + 1]
        i += 2
      } else {
        i += 1
      }
      continue
    }
    if (ch === "'") {
      i += 1
      const end = cmd.indexOf("'", i)
      if (end === -1) throw new Error('No closing quotation')
      cur += cmd.slice(i, end)
      i = end + 1
      continue
    }
    if (ch === '"') {
      i += 1
      let buf = ''
      while (i < n && cmd[i] !== '"') {
        if (cmd[i] === '\\' && i + 1 < n && (cmd[i + 1] === '"' || cmd[i + 1] === '\\')) {
          buf += cmd[i + 1]
          i += 2
        } else {
          buf += cmd[i]
          i += 1
        }
      }
      if (i >= n) throw new Error('No closing quotation')
      cur += buf
      i += 1
      continue
    }
    cur += ch
    i += 1
  }
  if (has) tokens.push(cur)
  return tokens
}

// --------------------------------------------------------------------------- Fallback compression pipelines (shared by apply() and structural filters) ---------------------------------------------------------------------------

/** Fewest chars a cut must drop before {@link capLongLines} writes its marker; a smaller overflow is cheaper left in place. */
const CLIP_MIN_OVERFLOW = 64

/** Truncate individual lines exceeding `maxChars` with an inline marker. */
export function capLongLines(lines: string[], maxChars = FALLBACK_MAX_LINE_CHARS): string[] {
  return lines.map((line) => {
    if (line.length <= maxChars) return line
    // A line the grep clip already shortened still exceeds a smaller cap, and cutting it again would append a second marker whose count is measured against the first marker's text rather than against the original line: two elision notices on one line, the second one wrong. One clip per line, whoever made it.
    if (ELIDED_MARKER_RE.test(line)) return line
    // The input clip at step 2b runs four times wider than this cap, so its lines arrive here still over it and have to be cut again. Its marker records what it already dropped; carry that figure into this one, or the notice reports only what this cut removed from an already-shortened line -- a 10,000-char line came out saying 3,030 chars elided when 9,000 were gone. Only when the whole marker falls beyond the cut: otherwise part of it survives into the kept text and its characters would be counted on both sides.
    const priorClip = CLIPPED_MARKER_RE.exec(line)
    let cut = maxChars
    // Never split a surrogate pair: `maxChars` counts UTF-16 code units, so a cut landing between a high surrogate and its low surrogate (e.g. inside an emoji) leaves a lone surrogate that serializes as U+FFFD on UTF-8 output. Back off by one code unit so the pair stays whole.
    const high = line.charCodeAt(cut - 1)
    const low = line.charCodeAt(cut)
    if (high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff) cut -= 1
    // The marker costs 21 bytes plus the digits of its count, so a clip that drops fewer than CLIP_MIN_OVERFLOW chars grows the line while losing content: emit it whole. Measured before the carried count is added, since that figure describes what an earlier clip already dropped, not what this cut saves.
    if (line.length - cut <= CLIP_MIN_OVERFLOW) return line
    const carried = priorClip !== null && priorClip.index >= cut ? Number(priorClip[1]) - priorClip[0].length : 0
    return `${line.slice(0, cut)}  … [${line.length - cut + carried} chars elided]`
  })
}

// Per-line char cap for grep/rg output that passes through uncompressed. 1000, not FALLBACK_MAX_LINE_CHARS' 400: measured over 4,664 real transcripts (32,720 unmarked grep/rg-headed Bash results, 42.8 MB), 2.89 MB sits beyond 1000 chars across 1,872 results (5.7%), versus 6.9 MB beyond 400. The 400 tier starts clipping ordinary long source lines, whereas past 1000 chars is effectively minified-bundle / base64 territory, where the characters flanking the match carry nothing a reader can use.
export const GREP_MAX_LINE_CHARS = 1000

/** Max chars of the leading `path:lineno:` field kept verbatim when a line is clipped around a late match, so a clip never costs the reader the filename. */
const _GREP_PREFIX_BUDGET = 160

// grep's leading `path:lineno:` field (or `path-lineno-` for a context line), tolerating a Windows drive-letter colon. The second alternative is the bare `lineno:` form grep emits when it was given a single explicit file, which would otherwise lose its line number to the elided head.
const _GREP_LINE_PREFIX_RE = /^(?:(?:[A-Za-z]:)?[^:\n]{0,200}?[:-]\d+[:-]|\d+[:-])/

// Flags after which the pattern can no longer be located by a plain substring scan: multiple/file-sourced patterns (-e/-f), case folding (-i/-y/-S), inverted matching (-v), NUL-delimited records (-z), and rg's multiline mode (-U).
const _GREP_BAIL_SHORT = new Set(['e', 'f', 'i', 'v', 'y', 'z', 'S', 'U'])
const _GREP_BAIL_LONG = new Set([
  '--regexp', '--file', '--ignore-case', '--invert-match', '--null-data', '--smart-case', '--multiline',
])
// Short flags that consume the following token as their value, so it is not the pattern.
const _GREP_VALUE_SHORT = new Set(['A', 'B', 'C', 'm', 'd', 'D'])
// rg-only value-taking short flags. Kept off the shared set because `-r` is plain recursion for grep but `--replace` for rg.
const _GREP_RG_VALUE_SHORT = new Set(['g', 't', 'T', 'M', 'j', 'r', 'E'])
const _GREP_VALUE_LONG = new Set([
  '--max-count', '--context', '--after-context', '--before-context', '--include', '--exclude',
  '--exclude-dir', '--glob', '--iglob', '--type', '--type-not', '--binary-files', '--devices',
  '--directories', '--color', '--colour', '--replace', '--max-columns', '--threads', '--sort',
  '--sortr', '--pre', '--engine',
])
const _GREP_REGEX_META_RE = /[\\^$.|?*+()[\]{}]/

/** Recover the literal search string from a grep/rg/git-grep argv, or null when it cannot be recovered as a plain substring (regex metacharacters without -F, a case-folding or inverting flag, `-e`/`-f`, or a pattern under 3 chars). Callers must treat null as "do not touch the line". */
export function grepLiteralPattern(argv: string[]): string | null {
  if (!argv.length) return null
  const stem = pathStem(argv[0] ?? '').toLowerCase()
  let rest = argv.slice(1)
  let isRg = stem === 'rg'
  if (stem === 'git') {
    const gi = rest.indexOf('grep')
    if (gi < 0) return null
    rest = rest.slice(gi + 1)
    isRg = false
  }
  let fixed = false
  let endOfFlags = false
  let pattern: string | null = null
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i]!
    if (!endOfFlags && tok === '--') {
      endOfFlags = true
      continue
    }
    if (!endOfFlags && tok.startsWith('--')) {
      const eq = tok.indexOf('=')
      const name = eq >= 0 ? tok.slice(0, eq) : tok
      if (_GREP_BAIL_LONG.has(name)) return null
      if (name === '--fixed-strings') fixed = true
      else if (eq < 0 && _GREP_VALUE_LONG.has(name)) i++
      continue
    }
    if (!endOfFlags && tok.length > 1 && tok.startsWith('-')) {
      const letters = tok.slice(1)
      for (let k = 0; k < letters.length; k++) {
        const ch = letters[k]!
        if (_GREP_BAIL_SHORT.has(ch)) return null
        if (ch === 'F') fixed = true
        if (_GREP_VALUE_SHORT.has(ch) || (isRg && _GREP_RG_VALUE_SHORT.has(ch))) {
          // A trailing value flag (`-C 3`) eats the next token; an attached value (`-C3`) eats the rest of the cluster.
          if (k === letters.length - 1) i++
          break
        }
      }
      continue
    }
    pattern = tok
    break
  }
  if (pattern === null || pattern.length < 3 || pattern.includes('\n')) return null
  if (!fixed && _GREP_REGEX_META_RE.test(pattern)) return null
  return pattern
}

/** A grep-family argv (binary and git subcommand already removed) split into the words that are not flags. `operands` holds those before a `--`, `paths` those after it (null without one), and `patternByFlag` is set when `-e`/`--regexp`/`-f`/`--file` supplied the pattern, so no operand is it. The value of a flag that takes one is stepped over, using the same sets {@link grepLiteralPattern} reads. */
export function splitGrepArgs(rest: string[], isRg: boolean): { operands: string[]; paths: string[] | null; patternByFlag: boolean } {
  const operands: string[] = []
  let paths: string[] | null = null
  let patternByFlag = false
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i]!
    if (paths !== null) {
      paths.push(tok)
      continue
    }
    if (tok === '--') {
      paths = []
      continue
    }
    if (tok.startsWith('--')) {
      const eq = tok.indexOf('=')
      const name = eq >= 0 ? tok.slice(0, eq) : tok
      if (name === '--regexp' || name === '--file') {
        patternByFlag = true
        if (eq < 0) i++
      } else if (eq < 0 && _GREP_VALUE_LONG.has(name)) i++
      continue
    }
    if (tok.length > 1 && tok.startsWith('-')) {
      const letters = tok.slice(1)
      for (let k = 0; k < letters.length; k++) {
        const ch = letters[k]!
        const byFlag = ch === 'e' || ch === 'f'
        if (byFlag || _GREP_VALUE_SHORT.has(ch) || (isRg && _GREP_RG_VALUE_SHORT.has(ch))) {
          if (byFlag) patternByFlag = true
          // A trailing value flag (`-C 3`) eats the next token; an attached value (`-C3`) eats the rest of the cluster.
          if (k === letters.length - 1) i++
          break
        }
      }
      continue
    }
    operands.push(tok)
  }
  return { operands, paths, patternByFlag }
}

const _GREP_HIT_BAIL_SHORT = new Set(['f', 'v', 'z', 'U'])
const _GREP_HIT_BAIL_LONG = new Set(['--file', '--invert-match', '--null-data', '--multiline'])
const _GREP_EXTENDED_STEMS = new Set(['rg', 'ag', 'ack', 'ug', 'egrep'])

/** Build a matcher for the places a search can hit, for the argv shapes {@link grepLiteralPattern} gives up on: several alternatives (`a|b` in extended mode, `a\|b` in basic mode, repeated `-e`), and a case-folded search (`-i`, `-y`, or `-S` with an all-lowercase pattern). Each alternative must itself be a plain string of 3 or more chars; any regex syntax inside one, or a flag that changes what a hit is (`-f`, `-v`, `-z`, `-U`), gives null, so a caller leaves the line alone rather than centre a cut on a guess. */
export function grepHitMatcher(argv: string[]): RegExp | null {
  if (!argv.length) return null
  const stem = pathStem(argv[0] ?? '').toLowerCase()
  let rest = argv.slice(1)
  let isRg = stem === 'rg'
  let extended = _GREP_EXTENDED_STEMS.has(stem)
  if (stem === 'git') {
    const gi = rest.indexOf('grep')
    if (gi < 0) return null
    rest = rest.slice(gi + 1)
    isRg = false
  }
  let fixed = false
  let ignoreCase = false
  let smartCase = false
  let endOfFlags = false
  const patterns: string[] = []
  let operand: string | null = null
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i]!
    if (!endOfFlags && tok === '--') {
      endOfFlags = true
      continue
    }
    if (!endOfFlags && tok.startsWith('--')) {
      const eq = tok.indexOf('=')
      const name = eq >= 0 ? tok.slice(0, eq) : tok
      if (_GREP_HIT_BAIL_LONG.has(name)) return null
      if (name === '--regexp') {
        const v = eq >= 0 ? tok.slice(eq + 1) : rest[++i]
        if (v === undefined) return null
        patterns.push(v)
      } else if (name === '--fixed-strings') fixed = true
      else if (name === '--ignore-case') ignoreCase = true
      else if (name === '--smart-case') smartCase = true
      else if (name === '--extended-regexp' || name === '--perl-regexp') extended = true
      else if (eq < 0 && _GREP_VALUE_LONG.has(name)) i++
      continue
    }
    if (!endOfFlags && tok.length > 1 && tok.startsWith('-')) {
      const letters = tok.slice(1)
      for (let k = 0; k < letters.length; k++) {
        const ch = letters[k]!
        if (_GREP_HIT_BAIL_SHORT.has(ch)) return null
        if (ch === 'e') {
          const v = k < letters.length - 1 ? letters.slice(k + 1) : rest[++i]
          if (v === undefined) return null
          patterns.push(v)
          break
        }
        if (ch === 'F') fixed = true
        else if (ch === 'i' || ch === 'y') ignoreCase = true
        else if (ch === 'S') smartCase = true
        else if ((ch === 'E' && !isRg) || ch === 'P') extended = true
        if (_GREP_VALUE_SHORT.has(ch) || (isRg && _GREP_RG_VALUE_SHORT.has(ch))) {
          if (k === letters.length - 1) i++
          break
        }
      }
      continue
    }
    operand = tok
    break
  }
  if (!patterns.length) {
    if (operand === null) return null
    patterns.push(operand)
  }
  const words: string[] = []
  for (const p of patterns) {
    if (p.includes('\n')) return null
    const parts = fixed ? [p] : p.split(extended ? '|' : '\\|')
    for (const part of parts) {
      if (part.length < 3) return null
      if (!fixed && _GREP_REGEX_META_RE.test(part)) return null
      words.push(part)
    }
  }
  const fold = ignoreCase || (smartCase && !words.some((w) => w !== w.toLowerCase()))
  return new RegExp(words.map(escapeRegExp).join('|'), fold ? 'gi' : 'g')
}

// Back off one UTF-16 code unit when `idx` would split a surrogate pair, so a cut never leaves a lone surrogate that serialises as U+FFFD.
function _safeCut(line: string, idx: number): number {
  if (idx <= 0 || idx >= line.length) return idx
  const high = line.charCodeAt(idx - 1)
  const low = line.charCodeAt(idx)
  return high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff ? idx - 1 : idx
}

/** Cut a line that holds no match (a context neighbour) to `maxChars`, marking the elided count and never splitting a surrogate pair. A line within the limit is returned whole. */
export function clipPlainLine(line: string, maxChars = GREP_MAX_LINE_CHARS): string {
  if (line.length <= maxChars) return line
  const cut = _safeCut(line, maxChars)
  return `${line.slice(0, cut)}  … [${line.length - cut} chars elided]`
}

/** Clip one over-long grep result line to a window centred on `pattern`, keeping the `path:lineno:` prefix and marking every elided run with its char count. Returns the line untouched when the match cannot be located, when the window would be too small to be useful, or when the markers would cost more than they remove. */
export function clipLongMatchLine(line: string, pattern: string | RegExp, maxChars = GREP_MAX_LINE_CHARS): string {
  if (line.length <= maxChars) return line
  const pm = _GREP_LINE_PREFIX_RE.exec(line)
  const prefixEnd = pm && pm[0].length <= _GREP_PREFIX_BUDGET ? pm[0].length : 0
  const find = (from: number): { idx: number; len: number } => {
    if (typeof pattern === 'string') return { idx: line.indexOf(pattern, from), len: pattern.length }
    pattern.lastIndex = from
    const m = pattern.exec(line)
    return m ? { idx: m.index, len: m[0].length } : { idx: -1, len: 0 }
  }
  let hit = find(prefixEnd)
  if (hit.idx < 0) hit = find(0)
  const idx = hit.idx
  const hitLen = hit.len
  // Match not locatable on this line: leave it whole rather than trim blind. A clip that drops the answer spends the bytes and destroys the result.
  if (idx < 0) return line
  const matchEnd = idx + hitLen
  let clipped: string
  if (matchEnd <= maxChars) {
    const cut = _safeCut(line, maxChars)
    clipped = `${line.slice(0, cut)}  … [${line.length - cut} chars elided]`
  } else {
    const budget = maxChars - prefixEnd
    if (budget < hitLen + 40) return line
    let start = Math.max(prefixEnd, idx - Math.floor((budget - hitLen) / 2))
    let stop = start + budget
    if (stop > line.length) {
      stop = line.length
      start = Math.max(prefixEnd, stop - budget)
    }
    start = _safeCut(line, start)
    stop = _safeCut(line, stop)
    // Safety net: any window that does not fully contain the match is not shippable.
    if (start > idx || stop < matchEnd) return line
    const before = start - prefixEnd
    const after = line.length - stop
    clipped =
      line.slice(0, prefixEnd) +
      (before > 0 ? `… [${before} chars elided] …` : '') +
      line.slice(start, stop) +
      (after > 0 ? `  … [${after} chars elided]` : '')
  }
  // Book only what is actually emitted: a clip whose markers cost more than the chars they replace ships the original untouched.
  return clipped.length < line.length ? clipped : line
}

/** Apply {@link clipLongMatchLine} to every line of grep/rg output, using the literal pattern recovered from `argv`. Returns `text` by identity when nothing was clipped. */
export function clipGrepLines(text: string, argv: string[], maxChars = GREP_MAX_LINE_CHARS): string {
  if (text.length <= maxChars) return text
  const pattern = grepLiteralPattern(argv) ?? grepHitMatcher(argv)
  if (pattern === null) return text
  let changed = false
  const out = text.split('\n').map((line) => {
    const clipped = clipLongMatchLine(line, pattern, maxChars)
    if (clipped !== line) changed = true
    return clipped
  })
  return changed ? out.join('\n') : text
}

/** Head/tail-truncated dump used when a filter cannot run (over budget / raised). */
export function fallbackTruncate(stdout: string, stderr: string, maxLines: number): string {
  const half = Math.floor(maxLines / 2)
  const outLines = truncateMiddle(capLongLines(dedupeConsecutive(stdout.split('\n'))), half)
  const errLines = truncateMiddle(capLongLines(dedupeConsecutive(stderr.split('\n'))), half)
  if (stderr) return `${outLines.join('\n')}\n---\n${errLines.join('\n')}`
  return outLines.join('\n')
}

/** Dedupe consecutive lines in each stream when normalisation alone sufficed. */
export function compressBashOutput(stdout: string, stderr: string): string {
  let body = dedupeConsecutiveText(stdout, { entropyBypass: true })
  if (stderr.trim()) {
    const err = dedupeConsecutiveText(stderr, { entropyBypass: true })
    body = `${body.replace(/\s+$/, '')}\n---\n${err.replace(/\s+$/, '')}`
  }
  return body
}

/** Dedupe + squeeze blank lines on combined text (git/cargo/ruby fallback). */
export function dedupeCombinedOutput(text: string): string {
  return squeezeBlankLines(dedupeConsecutiveText(text))
}

/** Numeric-run dedupe + middle truncation for structured test/diff output. */
export function compressTestOutput(lines: string[], maxLines = 300): string {
  const deduped = dedupeNumericRuns(lines, { minRun: 5 })
  return truncateMiddle(deduped, maxLines).join('\n')
}

/** UTF-8 byte length of a string (matches Python `len(s.encode('utf-8'))`). */
export function byteLength(s: string): number {
  return utf8Len(s)
}

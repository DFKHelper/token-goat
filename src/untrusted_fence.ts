/** The single decision point for "should this text be fenced, and under what notice". Every surface that emits third-party text routes through here so the rule lives in one place. It previously lived, restated, in eight separate call sites -- and all eight got it wrong the same way: each gated the fence on `scanForInjectionPatterns` returning a hit, so any payload the eight deliberately-narrow patterns miss was emitted bare. That is the shape CLAUDE.arch.md's Security Boundaries prohibits: a fence gated on a detector re-prices the payload, because a miss then costs the whole protection rather than just the label. The rule, stated once: - `injection.enabled === false` is the documented one-line opt-out for the whole subsystem, so it returns the text untouched. That is a user's explicit configuration, not a heuristic -- the invariant is "not gated on a detector", not "not gated on anything". It also stays the escape hatch for a downstream consumer that cannot handle fence tags. - Otherwise the text is fenced, always. The scan runs only to decide whether the notice names matched pattern(s) and whether an `injection_detected` stat is recorded. - An unreadable config must not cost the fence: it falls back to enabled, with no scan. Failing open on the security action is the wrong direction, and this mirrors `fenceOcrText`, the one site in the codebase that already had this shape before the rest were brought into line. */
import { loadConfig } from './config.js'
import {
  fenceUntrustedContent,
  scanForInjectionPatterns,
  UNTRUSTED_FILE_TAG,
  UNTRUSTED_GITHUB_TAG,
  UNTRUSTED_HTML_TAG,
  UNTRUSTED_OCR_TAG,
  UNTRUSTED_TOOL_TAG,
  UNTRUSTED_WEB_TAG,
} from './injection_scan.js'
import type { FenceSpan } from './injection_scan.js'
import { displaySafeText } from './paths.js'
import { redactOrWithhold } from './redact_or_withhold.js'
import { recordStat } from './stats.js'

const FENCE_TAGS = [UNTRUSTED_WEB_TAG, UNTRUSTED_FILE_TAG, UNTRUSTED_OCR_TAG, UNTRUSTED_TOOL_TAG, UNTRUSTED_GITHUB_TAG, UNTRUSTED_HTML_TAG]

/** `kept` is text a length cut ended; when the cut landed inside a data fence of any tag, the fence is closed so what follows it never reads as part of the data. A close tag the cut split in half is dropped first so the fence ends on one whole tag. Text with no open fence comes back unchanged. */
export function closeCutFence(kept: string): string {
  let tag: string | undefined
  let tagAt = -1
  for (const t of FENCE_TAGS) {
    const at = kept.lastIndexOf(`<${t}>`)
    if (at > tagAt && !kept.includes(`\n</${t}>`, at)) { tag = t; tagAt = at }
  }
  if (tag === undefined) return kept
  const close = `\n</${tag}>`
  let body = kept
  for (let n = close.length - 1; n > 0; n--) {
    if (body.endsWith(close.slice(0, n))) { body = body.slice(0, -n); break }
  }
  return body + close
}

/** Whether the injection subsystem is on. False only when the user set `injection.enabled=false`. */
export function injectionFencingEnabled(): boolean {
  try {
    return loadConfig().injection.enabled
  } catch {
    // An unreadable config must not silently disable a security boundary.
    return true
  }
}

/** Scan `text` for the stat/notice, then fence it under `tag` regardless of the result. Returns `text` unchanged only when the subsystem is switched off. */
export function fenceUntrusted(text: string, tag: string): string {
  if (!injectionFencingEnabled()) return text
  return fenceUntrustedContent(text, scanAndRecord(text), tag)
}

/** {@link fenceUntrusted} for a body whose spans alternate between token-goat's own narration and third-party bytes -- the interleaved shape an elision produces, which has no cut point that puts our voice outside the tag. Same opt-out and same unconditional fence. Only the untrusted spans are scanned, so a notice token-goat wrote can never be what names a pattern in the fence's own preamble. */
export function fenceUntrustedSpans(spans: readonly FenceSpan[], tag: string): string {
  const joined = spans.map((s) => s.text).join('')
  if (!injectionFencingEnabled()) return joined
  return fenceUntrustedContent(spans, scanAndRecord(spans.filter((s) => s.own !== true).map((s) => s.text).join('')), tag)
}

/** {@link fenceUntrusted} for a caller that already ran {@link scanAndRecord} and must not scan the same text twice -- the hook handlers, which need the matches in hand to pick a return shape before they know which string they are fencing. Same opt-out, same unconditional fence. */
export function fenceWithMatches(text: string, matches: readonly string[], tag?: string): string {
  if (!injectionFencingEnabled()) return text
  return tag === undefined
    ? fenceUntrustedContent(text, matches)
    : fenceUntrustedContent(text, matches, tag)
}

/** The scan half on its own, for the hook handlers that need the matches before choosing a return shape (pass through, redact-only, or fence). Returns `[]` when the subsystem is switched off, so a caller that gates its own fence on {@link injectionFencingEnabled} sees no matches either way. */
export function scanAndRecord(text: string): string[] {
  if (!injectionFencingEnabled()) return []
  let matches: string[]
  try {
    matches = scanForInjectionPatterns(text)
  } catch {
    matches = []
  }
  if (matches.length > 0) recordStat('injection_detected', 0, 0, undefined, matches.join(','))
  return matches
}

/** Text from a file the user named rather than wrote (a document, a spreadsheet, an archive member, a database row), redacted and then fenced under the file tag. A path given on the command line says where the bytes are, not who wrote them. */
export function fenceFileText(text: string): string {
  return fenceUntrusted(redactOrWithhold(text, false), UNTRUSTED_FILE_TAG)
}

/** `text` fenced under `tag` when the scan flags it, else `text` as given: the per-field gate a `--json` envelope uses, since a fence around a whole envelope would stop it being JSON. The caller redacts first when its text was not redacted upstream. */
export function fenceIfScanMatched(text: string, tag: string): string {
  const matches = scanAndRecord(text)
  if (matches.length === 0) return text
  return fenceUntrustedContent(text, matches, tag)
}

/** One string of a `--json` envelope from a source the user named rather than wrote: redacted, then fenced under `tag` only when the scan flags it, and escaped for display when it does not. */
export function fenceFieldIfMatched(text: string, tag: string): string {
  const redacted = redactOrWithhold(text, false, true)
  const fenced = fenceIfScanMatched(redacted, tag)
  return fenced === redacted ? displaySafeText(redacted) : fenced
}

/** {@link fenceFieldIfMatched} under the file tag, in the one-argument shape {@link fenceJsonStrings} takes. */
export function fenceFileFieldIfMatched(text: string): string {
  return fenceFieldIfMatched(text, UNTRUSTED_FILE_TAG)
}

/** `value` with every string in it, keys included, passed through `field`: the per-field form of a fence for a `--json` envelope, which a fence around the whole would stop being JSON. A fence cannot wrap a key in place, so a flagged key's fenced form is the key, its notice escaped by `displaySafeJson` as token-goat's markers are in every key. */
export function fenceJsonStrings(value: unknown, field: (text: string) => string): unknown {
  if (typeof value === 'string') return field(value)
  if (Array.isArray(value)) return value.map((v) => fenceJsonStrings(v, field))
  if (value === null || typeof value !== 'object') return value
  // A value that serializes itself (a Date) is left to do so, as displaySafeJson leaves it.
  if (typeof (value as { toJSON?: unknown }).toJSON === 'function') return value
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [field(k), fenceJsonStrings(v, field)]))
}

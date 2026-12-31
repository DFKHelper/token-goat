import { loadConfig, withSettingsRead } from './config.js'
import { scanForInjectionPatterns, UNTRUSTED_FILE_TAG } from './injection_scan.js'
import { estimateTokens, trimToBudget } from './overflow_guard.js'
import { GUARD_UNITS_PER_TOKEN, guardUnits } from './token_estimate.js'
import { LargeInteger, parseJsonKeepingLargeIntegers } from './jsonc_text.js'
import { displaySafeJson, displaySafeText } from './paths.js'
import { redactOrWithhold, WITHHELD_PLACEHOLDER } from './redact_or_withhold.js'
import { keyMarkerState, redactSecrets } from './secret_redact.js'
import { fenceFileFieldIfMatched, fenceUntrusted, fenceWithMatches } from './untrusted_fence.js'

/** {@link guardText}, then a fence under `tag` around what the cap kept, with the cap's marker below the closing tag. The cap keeps leading lines only, so fencing first lets it cut the closing tag off and leaves token-goat's marker inside the fence. */
export function guardThenFence(text: string, command: string, tag: string): string {
  const cfg = loadConfig()
  if (!cfg.overflow_guard.enabled) return fenceUntrusted(text, tag)
  const budget = cfg.overflow_guard.max_tokens
  // The fence's tags, its notice and the escapes it writes into the body come out of the same max_tokens as the body, so the cap is re-run with what the assembled output overshot held back, until it fits. A fixed margin would not do: the escapes grow with how many markers the body carries.
  let capped = trimToBudget(text, budget, command)
  let reserve = 0
  for (let pass = 0; pass < 8; pass++) {
    const excess = estimateTokens(fenceThenMarker(capped, text, (body) => fenceWithMatches(body, scanUnrecorded(body), tag))) - budget
    if (excess <= 0) break
    reserve += excess
    capped = trimToBudget(text, budget, command, { reserveTokens: reserve })
  }
  return fenceThenMarker(capped, text, (body) => fenceUntrusted(body, tag))
}

/** `capped` fenced by `fence`, with the cap's marker line, when the cap cut anything, below the closing tag rather than inside the fence. */
function fenceThenMarker(capped: string, text: string, fence: (body: string) => string): string {
  if (capped === text) return fence(text)
  const markerAt = capped.lastIndexOf('\n')
  return `${fence(capped.slice(0, markerAt))}\n${capped.slice(markerAt + 1)}`
}

/** The pattern names a fence's notice would carry for `text`, without booking the injection_detected stat: {@link guardThenFence} measures candidate outputs it does not print, and only the one it prints should count. */
function scanUnrecorded(text: string): string[] {
  try {
    return scanForInjectionPatterns(text)
  } catch {
    return []
  }
}

/** {@link guardThenFence} for text the user named rather than wrote, redacted before the cap can cut a secret short of its pattern: capping unredacted text first can leave a fragment the redactor no longer recognises. */
export function guardRedactAndFence(text: string, command: string, tag: string): string {
  return guardThenFence(redactOrWithhold(text, false), command, tag)
}

export { WITHHELD_PLACEHOLDER }

/** The text of an indexed file a read command is about to print, with secret-shaped values replaced and every line break kept, so the `-n` numbering and line ranges a reader quotes still point at the same lines. The index stores file text whole and answers from any project, so a stored body is as unvetted as the file it was cut from. */
export function redactReadText(text: string, labels: readonly string[] = []): string {
  return redactOrWithhold(text, true, false, labels)
}

/** {@link redactReadText} for a list of lines, redacted as the one text they came from so a block spanning several of them (a PEM key) is seen whole, and returned with the same number of elements. */
export function redactReadLines(lines: readonly string[]): string[] {
  if (lines.some((line) => line.includes('\n'))) return lines.map((line) => redactReadText(line))
  const redacted = redactReadText(lines.join('\n')).split('\n')
  return redacted.length === lines.length ? redacted : lines.map((line) => redactReadText(line))
}

const DIFF_FILE_HEADER_RE = /^diff --git /
const DIFF_HUNK_HEADER_RE = /^@@+ /

/** A unified diff (or one hunk, or a hunk quoted under a comment) with the lines of each hunk redacted as a text of their own, so a private-key marker with its other half outside the hunk hides that hunk only and never a later one. File header and hunk header lines are redacted one line at a time and stay readable; every line break is kept. */
export function redactDiffHunks(diff: string): string {
  const lines = diff.split('\n')
  const out: string[] = []
  // The body lines of each hunk of the file section being read; a hunk is redacted with its siblings so a key spread over several hunks is hidden whole.
  let section: Array<{ header: string; body: string[] }> = []
  const flush = (): void => {
    const redacted = redactCutPieces(section.map((h) => h.body.join('\n')))
    section.forEach((h, i) => {
      out.push(h.header)
      if (h.body.length > 0) out.push(...(redacted[i] as string).split('\n'))
    })
    section = []
  }
  for (const line of lines) {
    if (DIFF_FILE_HEADER_RE.test(line)) {
      flush()
      out.push(redactSecrets(line).text)
    } else if (DIFF_HUNK_HEADER_RE.test(line)) {
      section.push({ header: redactSecrets(line).text, body: [] })
    } else if (section.length > 0) {
      section[section.length - 1]!.body.push(line)
    } else {
      out.push(redactSecrets(line).text)
    }
  }
  flush()
  return out.join('\n')
}

const KEY_BLOCK_PLACEHOLDER = '[REDACTED:private_key_block]'

/** The pieces of one text that a reader prints apart (the hunks of one file, the pages of one pdf), each redacted as a text of its own, so a lone marker hides its own piece only. A piece that leaves a key open with a later piece holding the matching end also hides every piece between them, which hold key body and no marker. */
export function redactCutPieces(pieces: readonly string[]): string[] {
  const states = pieces.map(keyMarkerState)
  const hidden = new Set<number>()
  for (let i = 0; i < pieces.length; i++) {
    if (!states[i]!.opens) continue
    let j = i + 1
    while (j < pieces.length && !states[j]!.closes && !states[j]!.opens) j++
    if (j < pieces.length && states[j]!.closes) for (let k = i + 1; k < j; k++) hidden.add(k)
  }
  return pieces.map((piece, i) => (hidden.has(i) ? piece.split('\n').map((l) => (l === '' ? l : KEY_BLOCK_PLACEHOLDER)).join('\n') : redactReadText(piece)))
}

/** Hunks of one file, each starting at its `@@` line: header lines one at a time, bodies as the pieces of one text. */
export function redactHunkSet(hunks: readonly string[]): string[] {
  const split = hunks.map((h) => {
    const lines = h.split('\n')
    return { head: redactSecrets(lines[0] ?? '').text, body: lines.slice(1).join('\n'), hasBody: lines.length > 1 }
  })
  const bodies = redactCutPieces(split.map((h) => h.body))
  return split.map((h, i) => (h.hasBody ? `${h.head}\n${bodies[i]}` : h.head))
}

const KEY_BEGIN_LINE = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY[A-Z0-9 ]{0,10}-----/
const KEY_END_LINE = /-----END [A-Z0-9 ]{0,40}PRIVATE KEY[A-Z0-9 ]{0,10}-----/
const NEW_SIDE_HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/

/** The 1-based first and last line of each private-key block in `text`, from a BEGIN line to its END line; a BEGIN line with no END after it (a truncated key) counts as a block of that line and the unbroken run of key-shaped lines right below it, so a changed body line is hidden while a stray marker in prose still hides only its own hunk. */
export function privateKeyBlockLines(text: string): Array<[number, number]> {
  if (!text.includes('PRIVATE KEY')) return []
  const blocks: Array<[number, number]> = []
  let open = 0
  const lines = text.split('\n')
  lines.forEach((line, i) => {
    if (open === 0 && KEY_BEGIN_LINE.test(line)) open = i + 1
    if (open !== 0 && KEY_END_LINE.test(line)) {
      blocks.push([open, i + 1])
      open = 0
    }
  })
  if (open !== 0) {
    let last = open
    while (last < lines.length && BODY_SHAPED_LINE.test(lines[last] as string)) last++
    blocks.push([open, last])
  }
  return blocks
}

/** `diffText` (a zero-context diff of one file) with each removed line of a hunk that touches a key block of the file's new text, and each added line inside a block, replaced by a placeholder, hunk headers kept; text with no such line comes back unchanged. A deletion hunk counts when the lines it removed lay between two lines of a block. */
export function hideKeyBlockHunks(diffText: string, blocks: ReadonlyArray<readonly [number, number]>): string {
  if (blocks.length === 0) return diffText
  const lines = diffText.split('\n')
  let inHunk = false
  let touched = false
  let newLine = 0
  let hidAny = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string
    if (line.startsWith('diff --git ')) {
      inHunk = false
      continue
    }
    const m = NEW_SIDE_HUNK_HEADER.exec(line)
    if (m !== null) {
      const start = parseInt(m[1] as string, 10)
      const count = m[2] === undefined ? 1 : parseInt(m[2], 10)
      inHunk = true
      newLine = start
      touched = blocks.some(([first, last]) => (count === 0 ? first <= start && start < last : start <= last && start + count - 1 >= first))
      continue
    }
    if (!inHunk) continue
    const lead = line[0]
    if (lead === '+') {
      if (blocks.some(([first, last]) => first <= newLine && newLine <= last)) {
        lines[i] = KEY_BLOCK_PLACEHOLDER
        hidAny = true
      }
      newLine++
    } else if (lead === '-') {
      if (touched) {
        lines[i] = KEY_BLOCK_PLACEHOLDER
        hidAny = true
      }
    } else if (lead === ' ') {
      newLine++
    }
  }
  return hidAny ? lines.join('\n') : diffText
}

/** A line that is nothing but base64 text, however a file carries it: indented, ending in a carriage return, or as a quoted string with its escape, comma or joining plus sign. */
const BODY_SHAPED_LINE = /^[\s'"`]*([A-Za-z0-9+/]{4,}={0,2})(?:\\[rn]){0,2}['"`]?(?:\s*\+)?[\s,;)]*$/
const DIFF_FILE_HEADER = /^(?:\+\+\+|---) /

function bodyShaped(line: string): boolean {
  if ((line[0] !== '+' && line[0] !== '-') || DIFF_FILE_HEADER.test(line)) return false
  const body = BODY_SHAPED_LINE.exec(line.slice(1))?.[1]
  return body !== undefined && body.length % 4 === 0
}

/** True when a changed line of `diffText` could be a lone line of a key body: only base64 characters in a whole number of 4-character groups, apart from what BODY_SHAPED_LINE allows around them. */
export function hasBodyShapedChange(diffText: string): boolean {
  return diffText.split('\n').some(bodyShaped)
}

/** `diffText` with every changed line that could be a lone line of a key body replaced by a placeholder: the answer when the file's own text could not be read. */
export function hideBodyShapedLines(diffText: string): string {
  return diffText.split('\n').map((line) => (bodyShaped(line) ? KEY_BLOCK_PLACEHOLDER : line)).join('\n')
}

/** The keys of a `--json` payload whose array of strings is consecutive lines of one file, so a block spanning several elements has to be redacted across them rather than one element at a time. */
const LINE_ARRAY_KEYS: ReadonlySet<string> = new Set(['lines'])

/** One string leaf of a `--json` payload, or the value a command prints for a key the user named, redacted under the key it sits at: the key-anchored patterns (`api_key`, `password`, `Authorization`) read a name and then a value, and a leaf alone carries only the value. The key is put back as a `key: ` prefix for the match and taken off again; when the key itself was rewritten the leaf is redacted bare. */
export function redactKeyedValue(key: string, leaf: string): string {
  if (key === '') return redactReadText(leaf)
  const prefix = `${key}: `
  const redacted = redactReadText(prefix + leaf)
  // The unquoted key pattern needs four characters before a space, so a phrase opening with a short word is matched again with its spaces joined.
  if (redacted === prefix + leaf && /\s/.test(leaf)) {
    const joined = redactReadText(prefix + leaf.replace(/\s+/g, '_'))
    if (joined.startsWith(`${prefix}[REDACTED:`)) return joined.slice(prefix.length).match(LEADING_PLACEHOLDER)?.[0] ?? joined.slice(prefix.length)
  }
  if (!redacted.startsWith(prefix)) return redactReadText(leaf)
  const value = redacted.slice(prefix.length)
  // The key-anchored match hides one word; the leaf is exactly the value, so a placeholder that opens it covers the rest of it too.
  const opening = LEADING_PLACEHOLDER.exec(value)?.[0]
  // Under a key no rule names, a placeholder that opens the leaf came from the token itself, so only the token is hidden.
  if (opening !== undefined && !leaf.startsWith('[REDACTED:') && redactReadText(`${prefix}plainword`) === `${prefix}plainword`) return redactReadText(leaf)
  return opening !== undefined && value.length > opening.length && !leaf.startsWith('[REDACTED:') ? opening : value
}

const LEADING_PLACEHOLDER = /^\[REDACTED:[A-Za-z0-9_]+\]/

/** The key when a plain word written under it is hidden, so what sits below it is hidden as that key; empty for a key no rule names. */
export function secretKeyOrEmpty(key: string): string {
  if (key === '') return ''
  let secret = SECRET_KEY_MEMO.get(key)
  if (secret === undefined) {
    secret = redactReadText(`${key}: plainword`) !== `${key}: plainword`
    if (SECRET_KEY_MEMO.size >= 256) SECRET_KEY_MEMO.clear()
    SECRET_KEY_MEMO.set(key, secret)
  }
  return secret ? key : ''
}

/** Answers of {@link secretKeyOrEmpty} by key, so a list of many objects under one key asks once; cleared at 256 keys. */
const SECRET_KEY_MEMO = new Map<string, boolean>()

/** A leaf hidden under its own key, or under the secret key `outer` it sits below when its own key hides nothing. */
export function redactKeyedValueUnder(key: string, outer: string, leaf: string): string {
  const own = redactKeyedValue(key, leaf)
  return outer !== '' && outer !== key && own === leaf ? redactKeyedValue(outer, leaf) : own
}

/** A `--json` value with every string leaf redacted on its own, the way {@link redactReadText} redacts text, so a secret is matched as the characters the file holds rather than as the JSON escaping of them, a placeholder never lands unquoted in the document and the elements of a list never merge. Numbers, booleans, null and keys are left as they are. */
function redactJsonLeaves(value: unknown, key: string, outer = ''): unknown {
  if (typeof value === 'string') return redactKeyedValueUnder(key, outer, value)
  if (Array.isArray(value)) {
    if (LINE_ARRAY_KEYS.has(key) && value.every((v) => typeof v === 'string')) return redactReadLines(value as string[])
    return value.map((v) => redactJsonLeaves(v, key, outer))
  }
  if (value instanceof LargeInteger) {
    // The digits the file wrote go through the key-anchored redaction a string leaf gets; the number is kept only when nothing matched.
    const digits = JSON.stringify(value)
    const hidden = redactKeyedValueUnder(key, outer, digits)
    return hidden === digits ? value : hidden
  }
  // An object under a secret key hides every leaf below it as that key, whatever its own child keys are called.
  if (value !== null && typeof value === 'object') {
    const below = outer || secretKeyOrEmpty(key)
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactJsonLeaves(v, k, below)]))
  }
  return value
}

/** {@link displaySafeJson} for a read command's `--json` payload, with each string leaf redacted by {@link redactJsonLeaves} before it is indented. Redacting the serialized text instead missed a secret inside a JSON file that the payload carries as an escaped string, because the escaped quote broke the patterns' lookbehind, and it collapsed a multi-line block to one placeholder so a `lines` list lost elements. */
export function redactReadJson(value: unknown, indent = 2, key = ''): string {
  return JSON.stringify(redactReadTree(value, key), null, indent)
}

/** The tree {@link redactReadJson} serializes, for a caller that wraps it in an envelope of its own. `key` names the property the value sits at, so a bare string a command prints for a queried key is redacted as the file spells that key; the document keys inside it are used as they are. */
export function redactReadTree(value: unknown, key = ''): unknown {
  const text: string | undefined = displaySafeJson(value, 0)
  if (text === undefined) return value
  return redactJsonLeaves(parseJsonKeepingLargeIntegers(text), key)
}

/** {@link guardRedactAndFence} under the file tag, for a document, a spreadsheet, an archive member or a database row. */
export function guardAndFenceFileText(text: string, command: string): string {
  return guardRedactAndFence(text, command, UNTRUSTED_FILE_TAG)
}

/** The text a `--json` listing prints, with its `key` list held to the cap by dropping trailing whole items, so it stays valid JSON. `render` is the caller's own serializer (fence, escape, indent), and the cap is measured on what it returns, so the printed text is what is held to the budget, not an estimate of it; a cut result carries `truncated` and `totalCount`, and an uncut one is rendered unchanged. */
export function capListField<K extends string, T extends Record<K, unknown[]>>(obj: T, key: K, render: (o: T & { truncated?: true; totalCount?: number }, field: (text: string) => string) => string): string {
  const cfg = loadConfig()
  if (!cfg.overflow_guard.enabled) return render(obj, fenceFileFieldIfMatched)
  const budget = cfg.overflow_guard.max_tokens * GUARD_UNITS_PER_TOKEN
  const items = obj[key]
  // Every render that only sizes a candidate scans without booking the injection_detected stat; the one returned is rendered again with the booking field, so a flagged name counts once.
  if (guardUnits(render(obj, measureFileField)) <= budget || items.length <= 1) return render(obj, fenceFileFieldIfMatched)
  const cut = (kept: number, field: (text: string) => string): string => render({ ...obj, [key]: items.slice(0, kept), truncated: true, totalCount: items.length }, field)
  let lo = 1
  let hi = items.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (guardUnits(cut(mid, measureFileField)) <= budget) lo = mid
    else hi = mid - 1
  }
  return cut(lo, fenceFileFieldIfMatched)
}

/** {@link fenceFileFieldIfMatched} without the `injection_detected` stat, for sizing a candidate output that is not the one printed. */
function measureFileField(text: string): string {
  const redacted = redactOrWithhold(text, false, true)
  const fenced = fenceWithMatches(redacted, scanUnrecorded(redacted), UNTRUSTED_FILE_TAG)
  return fenced === redacted ? displaySafeText(redacted) : fenced
}

/** `result` with each cell hidden by the column it sits under, so a plain value in a `password` column is hidden as the key-anchored patterns hide it for json-query; the header and the counts are unchanged. */
export function redactResultByColumn<T extends { header: string[]; rows: string[][] }>(result: T): T {
  return withSettingsRead(() => ({
    ...result,
    rows: maskRowsTheCapCanKeep(
      result.rows,
      (row) => row.map((cell, i) => redactKeyedValue(result.header[i] ?? '', cell)),
      (row) => row.map(() => WITHHELD_PLACEHOLDER),
      (row) => row.reduce((sum, cell) => sum + cell.length + 1, 1),
    ).rows,
  }))
}

/** Tokens added to the cap before {@link maskRowsTheCapCanKeep} stops masking rows, covering the marker and fence the cap sets aside. */
const CAP_ROW_SLACK_TOKENS = 128

/** `rows` with `mask` applied to the leading rows the output cap can keep and `withhold` to the rest, so a long result does not pay for masking rows that are cut. The cap prices a character at no less than 3 of the 9 units in a token, so a row that starts past that many masked characters is never printed: it keeps its place in the count as a withheld row, and a secret in it is never shown. `size` is a lower bound of a masked row's printed characters. With the cap off every row is masked. */
export function maskRowsTheCapCanKeep<R>(rows: readonly R[], mask: (row: R) => R, withhold: (row: R) => R, size: (masked: R) => number): { rows: R[]; masked: number } {
  const cfg = loadConfig()
  const printable = cfg.overflow_guard.enabled ? (cfg.overflow_guard.max_tokens + CAP_ROW_SLACK_TOKENS) * 3 : Number.POSITIVE_INFINITY
  let used = 0
  let maskedCount = 0
  const out = rows.map((row) => {
    if (used > printable) return withhold(row)
    const masked = mask(row)
    used += size(masked)
    maskedCount++
    return masked
  })
  return { rows: out, masked: maskedCount }
}

/** {@link fenceFileFieldIfMatched} for a cell of a result whose rows past the cap were withheld: the placeholder is already safe text, so it is kept as it is instead of being masked and scanned again for every row that is cut. */
export function fenceResultCell(cell: string): string {
  return cell === WITHHELD_PLACEHOLDER ? cell : fenceFileFieldIfMatched(cell)
}

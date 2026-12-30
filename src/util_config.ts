/** Configuration file manipulation, hook stripping, and delimited block helpers. */

import { readFileSync } from 'node:fs'
import * as path from 'node:path'

import { removeCreatedBackups } from './bridges/created_configs.js'
import { assertWriteInScope } from './bridges/project_scope_guard.js'
import { decodeSource, detectSourceEncoding, encodeSource, stripBom } from './encoding.js'
import { echoedValue } from './hint_suggestion_guard.js'
import { atomicWriteBytes, atomicWriteText, ensureDirSync } from './util.js'
import { backupFile } from './backup_files.js'

/** One hook entry as stored in a harness's `[[hooks.<Event>]]`/`hooks.<event>[]` config shape -- the minimal fields {@link stripOwnHooksFromMap} needs. */
export interface HookEntryLike {
  /** Absent on a hook that runs no command (Claude Code's `prompt`, `agent`, `http` and `mcp_tool` types), and anything at all in a hand-edited file, so read it through {@link commandHookFields}. */
  readonly command?: unknown
  /** Exec-form argv, when the harness's hook schema supports it (Claude Code >= 2.1.139). Absent for a string-form entry. */
  readonly args?: unknown
}

/** The `command` and `args` of a hook entry that runs a command, or undefined for one that does not: Claude Code's `prompt`, `agent`, `http` and `mcp_tool` hooks carry no `command`, and a hand-edited entry may hold anything. */
export function commandHookFields(h: HookEntryLike | null | undefined): { command: string; args: readonly string[] | undefined } | undefined {
  if (typeof h?.command !== 'string') return undefined
  const args = Array.isArray(h.args) && h.args.every((a) => typeof a === 'string') ? (h.args as readonly string[]) : undefined
  return { command: h.command, args }
}

/** True when `h` runs a command `isOurs` claims; an entry with no command is never token-goat's. */
export function isOwnHookEntry(h: HookEntryLike | null | undefined, isOurs: (command: string, args?: readonly string[]) => boolean): boolean {
  const fields = commandHookFields(h)
  return fields !== undefined && isOurs(fields.command, fields.args)
}

/** One matcher group under a hook event key -- the minimal fields {@link stripOwnHooksFromMap} needs. Generic over the hook-entry type so each bridge's own richer interface (with its harness-specific extra fields) is preserved through the spread in the returned groups. */
export interface MatcherGroupLike<H extends HookEntryLike> {
  readonly hooks?: readonly H[]
}

/** {@link MatcherGroupLike} plus the optional `matcher` field {@link stripStaleGroupHooks} needs. */
export interface MatcherGroupWithMatcher<H extends HookEntryLike> extends MatcherGroupLike<H> {
  readonly matcher?: string
}

/** False for a matcher group that is not an object (a hand-edited file can hold null or a scalar); such a group is user data to keep untouched. */
function isGroupObject<G>(group: G | null | undefined): group is G {
  return typeof group === 'object' && group !== null
}

/** The hook entries of a matcher group, or none when `hooks` is not an array (a hand-edited file can hold anything). */
function groupHooks<H extends HookEntryLike>(group: MatcherGroupLike<H>): readonly H[] {
  return Array.isArray(group.hooks) ? (group.hooks as readonly H[]) : []
}

/** Shared by codex_install.ts's `uninstallCodex` and gemini_install.ts's `uninstallGemini` (both harnesses use the same `Record<eventKey, matcherGroup[]>` hooks shape): strip token-goat's own hook entries out of `hooks`, mutating it in place. A matcher group survives if it still has non-token-goat hooks left, OR if it started with zero hooks (an empty group is user data token-goat never wrote, so it's preserved rather than treated as "fully stripped"). An event key whose every group was removed entirely is deleted. Returns true if at least one hook entry was actually removed, so callers can skip writing the file back when nothing changed. `onRemoved`, when given, is told the `command` and `args` of each entry that went, so a caller can tell a plain token-goat entry from one a user added to. */
export function stripOwnHooksFromMap<H extends HookEntryLike, G extends MatcherGroupLike<H>>(
  hooks: Record<string, G[] | undefined>,
  isOurs: (command: string, args?: readonly string[]) => boolean,
  onRemoved?: (command: string, args?: readonly string[]) => void,
): boolean {
  let removed = false
  for (const eventKey of Object.keys(hooks)) {
    const groups = hooks[eventKey]
    if (groups === undefined || !Array.isArray(groups)) continue
    const kept: G[] = []
    for (const group of groups) {
      if (!isGroupObject(group)) {
        kept.push(group)
        continue
      }
      const existing = groupHooks<H>(group)
      const keptHooks = existing.filter((h) => {
        const isOur = isOwnHookEntry(h, isOurs)
        if (isOur) {
          removed = true
          const fields = commandHookFields(h)
          if (fields !== undefined) onRemoved?.(fields.command, fields.args)
        }
        return !isOur
      })
      if (keptHooks.length > 0) {
        kept.push({ ...group, hooks: keptHooks })
      } else if (existing.length === 0) {
        kept.push(group)
      }
    }
    if (kept.length > 0) {
      hooks[eventKey] = kept
    } else {
      delete hooks[eventKey]
    }
  }
  return removed
}

/** Shared by codex_install.ts, gemini_install.ts, and qwen_install.ts's install functions: given one hook event's existing matcher groups, strip out any stale token-goat hook entry (legacy bare command, or a same-shape command whose baked entry path is no longer current) so a re-install upgrades in place instead of leaving a dead duplicate. */
export function stripStaleGroupHooks<H extends HookEntryLike, G extends MatcherGroupWithMatcher<H>>(
  groups: readonly G[],
  isOurs: (command: string, args?: readonly string[]) => boolean,
  matcherFilter?: { readonly matcher: string | undefined },
): G[] {
  const list: readonly G[] = Array.isArray(groups) ? groups : []
  const next: G[] = []
  for (const group of list) {
    if (!isGroupObject(group) || (matcherFilter !== undefined && group.matcher !== matcherFilter.matcher)) {
      next.push(group)
      continue
    }
    const existing = groupHooks<H>(group)
    const keptHooks = existing.filter((h) => !isOwnHookEntry(h, isOurs))
    if (keptHooks.length > 0) {
      next.push({ ...group, hooks: keptHooks })
    } else if (existing.length === 0) {
      next.push(group)
    }
  }
  return next
}

/** The line ending a text file uses: CRLF when it carries any CRLF, otherwise LF (an empty file is LF). */
function detectEol(text: string): '\r\n' | '\n' {
  return text.includes('\r\n') ? '\r\n' : '\n'
}

/** The start offsets of the lines whose content, less trailing whitespace, is exactly `marker`. */
function wholeLineStarts(text: string, marker: string): number[] {
  const starts: number[] = []
  let start = 0
  while (start <= text.length) {
    const newline = text.indexOf('\n', start)
    const end = newline === -1 ? text.length : newline
    if (text.slice(start, end).trimEnd() === marker) starts.push(start)
    if (newline === -1) break
    start = newline + 1
  }
  return starts
}

/** The block a begin and end marker enclose, as offsets (`end` exclusive). Markers match whole lines only. Each end marker pairs with the nearest begin marker above it; an end marker with no begin above it is stray and skipped. */
function findDelimitedSpan(text: string, beginMarker: string, endMarker: string): { begin: number; end: number } | undefined {
  const begins = wholeLineStarts(text, beginMarker)
  for (const endLine of wholeLineStarts(text, endMarker)) {
    let begin: number | undefined
    for (const candidate of begins) if (candidate < endLine) begin = candidate
    if (begin !== undefined) return { begin, end: endLine + endMarker.length }
  }
  return undefined
}

/** Shared by install.ts's `stripClaudeMdBlock` and codex_install.ts's `stripAgentsBlock`: remove a delimited block (everything from `beginMarker` through the end of `endMarker`, inclusive) from the file at `p`. Returns false without writing when the file can't be read or the markers aren't found in order. Collapses the surrounding whitespace so removing the block doesn't leave a run of blank lines behind. */
export function stripDelimitedBlock(p: string, beginMarker: string, endMarker: string, keepBackups = false): boolean {
  const user = readUserText(p)
  if (user === undefined) return false
  const existing = user.text

  const span = findDelimitedSpan(existing, beginMarker, endMarker)
  if (span === undefined) return false

  const before = existing.slice(0, span.begin).replace(/\s+$/, '')
  const after = existing.slice(span.end).replace(/^\s+/, '')

  let next: string
  const eol = detectEol(existing)
  if (before.length > 0 && after.length > 0) {
    next = `${before}${eol}${eol}${after}`
  } else if (before.length > 0) {
    next = `${before}${eol}`
  } else {
    next = after
  }

  const bytes = user.encode(next)
  backupFile(p, { flush: true })
  atomicWriteBytes(p, bytes, { flush: true })
  if (!keepBackups) removeCreatedBackups(p)
  return true
}

/** Shared by install.ts's `writeClaudeMdBlock` and codex_install.ts's `writeAgentsBlock`: insert or update a delimited block in the file at `p`. */
export function upsertDelimitedBlock(p: string, beginMarker: string, endMarker: string, blockText: string): boolean {
  assertWriteInScope(p)
  const user = readUserText(p)
  if (user === undefined) throw unreadable(p)
  const existing = user.text
  const eol = detectEol(existing)
  const block = eol === '\n' ? blockText : blockText.replace(/\r?\n/g, eol)

  const span = findDelimitedSpan(existing, beginMarker, endMarker)

  if (span !== undefined) {
    const before = existing.slice(0, span.begin)
    const after = existing.slice(span.end)
    const current = existing.slice(span.begin, span.end)
    if (current === block) return false
    const edited = user.encode(`${before}${block}${after}`)
    ensureDirSync(path.dirname(p))
    backupFile(p, { flush: true })
    atomicWriteBytes(p, edited, { flush: true })
    return true
  }

  const trimmed = existing.replace(/\s+$/, '')
  const next = trimmed.length > 0 ? `${trimmed}${eol}${eol}${block}${eol}` : `${block}${eol}`
  const bytes = user.encode(next)
  ensureDirSync(path.dirname(p))
  backupFile(p, { flush: true })
  atomicWriteBytes(p, bytes, { flush: true })
  return true
}

/** Shared by install.ts, the Gemini, OpenClaw, Antigravity and JetBrains installers: persist a settings object as pretty-printed JSON, backing up the prior file first and creating `p`'s parent directory if needed. A file that already exists keeps its line ending, indent unit and trailing-newline habit; a new file gets two spaces, LF and a trailing newline. */
export function writeJsonSettings(p: string, settings: unknown): void {
  ensureDirSync(path.dirname(p))
  const user = readUserText(p)
  if (user === undefined) throw unreadable(p)
  const existing = user.text
  const eol = detectEol(existing)
  const body = JSON.stringify(settings, null, detectJsonIndent(existing)).replace(/\n/g, eol)
  const bytes = user.encode(existing.length > 0 && !existing.endsWith('\n') ? body : `${body}${eol}`)
  backupFile(p, { flush: true })
  atomicWriteBytes(p, bytes, { flush: true })
}

/** A user file decoded for an edit: `text` is edited, and `encode` writes it back in the file's encoding. */
interface UserText {
  readonly text: string
  readonly encode: (text: string) => Buffer
}

/** Windows-1252 characters for bytes 0x80-0x9f; the five undefined bytes map to their C1 control code points. */
const WINDOWS_1252_HIGH =
  '\u20ac\u0081\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\u008d\u017d\u008f' +
  '\u0090\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\u009d\u017e\u0178'

/** The UTF-8 text of `body`, or undefined when its bytes are not valid UTF-8 (a round trip must reproduce them). */
function utf8TextOf(body: Buffer): string | undefined {
  const text = body.toString('utf8')
  return Buffer.from(text, 'utf8').equals(body) ? text : undefined
}

/** Decodes Windows-1252 bytes to text, one character per byte. */
function decodeWindows1252(buf: Buffer): string {
  const text = buf.toString('latin1')
  return text.replace(/[\u0080-\u009f]/g, (ch) => WINDOWS_1252_HIGH.charAt(ch.charCodeAt(0) - 0x80))
}

/** Windows-1252 bytes for `text`; a character outside the code page throws rather than being substituted. */
function encodeWindows1252(text: string): Buffer {
  const bytes: number[] = []
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0
    if (cp < 0x80 || (cp >= 0xa0 && cp <= 0xff)) {
      bytes.push(cp)
      continue
    }
    const index = WINDOWS_1252_HIGH.indexOf(ch)
    if (index < 0) {
      throw new RangeError(`U+${cp.toString(16).toUpperCase()} is not in Windows-1252`)
    }
    bytes.push(0x80 + index)
  }
  return Buffer.from(bytes)
}

/** Decodes a user file for an edit that writes it back in its own encoding. Undefined means refuse the file. */
function decodeUserText(buf: Buffer): UserText | undefined {
  const encoding = detectSourceEncoding(buf)
  // Callers pass text read as UTF-8, which keeps a leading U+FEFF; stripBom drops it so the file gets one mark.
  if (encoding === 'utf8' || encoding === 'utf8-bom') {
    // NUL bytes with no mark mean BOM-less UTF-16 or binary data, which cannot be edited as text.
    if (buf.includes(0)) return undefined
    const text = utf8TextOf(encoding === 'utf8-bom' ? buf.subarray(3) : buf)
    if (text !== undefined) return { text, encode: (t) => encodeSource(stripBom(t), encoding) }
    // Bytes that are not valid UTF-8 are Windows-1252, the code page of Windows text files.
    return { text: decodeWindows1252(buf), encode: (t) => encodeWindows1252(stripBom(t)) }
  }
  // A UTF-16 or UTF-32 file must come back byte for byte, or editing its text would corrupt it.
  const text = decodeSource(buf)
  const encode = (t: string): Buffer => encodeSource(stripBom(t), encoding)
  return encode(text).equals(buf) ? { text, encode } : undefined
}

/** The user file as text in its own encoding; a missing file reads as empty UTF-8, undefined means refuse it. */
function readUserText(p: string): UserText | undefined {
  let bytes: Buffer
  try {
    bytes = readFileSync(p)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return undefined
    return { text: '', encode: (t) => Buffer.from(t, 'utf8') }
  }
  return decodeUserText(bytes)
}

function unreadable(p: string, code?: string): Error {
  const cause = code === undefined ? '' : ` (${code})`
  return new Error(`${echoedValue(p)} is unreadable as text, so it was left as it is${cause}. Fix the file and try again.`)
}

/** {@link atomicWriteBytes} for a user-owned config file: keeps its encoding and byte-order mark. */
export function writeConfigText(p: string, next: string): void {
  const user = readUserText(p)
  if (user === undefined) throw unreadable(p)
  atomicWriteBytes(p, user.encode(next), { flush: true })
}

/** The text of a user config file's bytes in their own encoding (UTF-8, with or without its byte-order mark, or Windows-1252); undefined when they are not text. */
export function userConfigText(buf: Buffer): string | undefined {
  return decodeUserText(buf)?.text
}

/** The user config file as text in its own encoding, or '' when it is absent; throws when it cannot be edited as text. */
export function readUserConfigFile(p: string): string {
  const user = readUserText(p)
  if (user === undefined) throw unreadable(p)
  return user.text
}

/** The indent unit an existing pretty-printed JSON file uses (a tab, or its first indented line's run of spaces), or two spaces when it has none to copy. */
function detectJsonIndent(text: string): string {
  const lead = /^([ \t]+)\S/m.exec(text)?.[1]
  if (lead === undefined) return '  '
  return lead.startsWith('\t') ? '\t' : lead.slice(0, 10)
}

/** Shared by bridges/grok_install.ts and bridges/copilot_cli_install.ts: write `content` to `p` only if it differs from what's already there (or the file doesn't exist), optionally backing up the prior file first. Returns whether a write happened. */
export function writeIfDifferent(p: string, content: string, backup = false): boolean {
  let existing: string | undefined
  try {
    existing = readFileSync(p, 'utf8')
  } catch (err) {
    // An absent file is a first write; any other read error must not be mistaken for absence and overwritten.
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw unreadable(p, (err as NodeJS.ErrnoException).code)
    existing = undefined
  }
  if (existing === content) return false
  if (backup) backupFile(p, { flush: true })
  ensureDirSync(path.dirname(p))
  atomicWriteText(p, content, { flush: true })
  return true
}

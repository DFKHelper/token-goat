/** Named brief for a subagent spawn: when the prompt tells the agent to read one absolute .md or .txt file, the file's text is appended to the spawn prompt so the agent does not spend a Read on it. Every condition must hold for a file, or it is not added and nothing is said. The read gate, the host's permission answer for a Read (on Copilot CLI and Codex that answer is not read, see hostWouldReadWithoutAsking), and the secret scan all run before any text is taken; the file is read with one bounded read from one open handle. */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { redactIfDotenv } from './dotenv_redact.js'
import { guardAndFenceFileText } from './fence_cap.js'
import { echoedValue } from './hint_suggestion_guard.js'
import { neutralizeSpokenMarkers } from './injection_scan.js'
import { isCappedOutput } from './overflow_guard.js'
import { isInsideRoot } from './project.js'
import { assertReadAllowed } from './read_deny.js'
import { WITHHELD_PLACEHOLDER } from './redact_or_withhold.js'
import { redactSecrets } from './secret_redact.js'
import { neutralRewriteVerdict, type RewriteRequest } from './rewrite_permission.js'

/** Total text the named files may add to one spawn prompt, in bytes. */
export const NAMED_BRIEF_CAP_BYTES = 16 * 1024

/** How many named files one spawn prompt may bring: the first two that pass every check, in order. */
const NAMED_BRIEF_MAX_FILES = 2

// limit: named paths checked per prompt, bounding the file-system probes; revisit-when: a real prompt names more than 8 files to read
const NAMED_BRIEF_MAX_PATHS = 8

const BEGIN_MARK = '<<<token-goat file begin>>>'
const END_MARK = '<<<token-goat file end>>>'
const DEFANGED_BEGIN_MARK = '&lt;&lt;&lt;token-goat file begin&gt;&gt;&gt;'
const DEFANGED_END_MARK = '&lt;&lt;&lt;token-goat file end&gt;&gt;&gt;'

/** A prompt names a file only as `read|open|follow <absolute path>`, optionally after `the <word>` (with an `at`/`from` before the path) or `file:`, and with quotes or backticks around the path. */
const NAMED_PATH_RE = /(?:^|[\s(:])(read|open|follow)\s+(?:(?:the|this)\s+(?:\w+\s+)?(?:(?:at|from)\s+)?|(?:this\s+)?file:\s*)?[`'"[*]{0,2}((?:[A-Za-z]:[\\/]|\/)[^\s`'"<>|]{1,500}?\.(?:md|txt))(?=[`'"\])*]{0,3}(?:[\s).,;:!?]|$))/gi
// The wrapper run after a named path (closing backtick, quote, bracket or bold), which a sentence break may follow.
const CLOSING_WRAP_RE = /^[`'"\])*]{0,3}/

/** A negation word in the clause of a named path, before the verb (`do not, under any circumstance, read <path>`) means the prompt does not ask for the file. */
const NEGATION_RE = /\b(?:not|never|avoid|without|instead\s+of|dont|cannot|can\s+not|refrain\s+from|no\s+reading\s+of|no\s+(?:circumstances?|need)|skip|ignore)\b|n't\b/gi

/** A negated read or open in the sentence after the path's own clause break; the object must be this file (`it`, `this file`, its name), so `do not read anything else` does not count. */
const NEGATED_READ_OF_THIS_FILE_RE = /(?:\b(?:not|never|avoid|without|dont|cannot|can\s+not|refrain\s+from)\b|n't\b)(?:\s+(?:be|been|being|to|at|all|ever)\b){0,2}\s+(?:read|reading|open|opening|view|viewing|load|loading|fetch|fetching|look\s+at|consult)\b/i

/** A sentence that makes this file the subject of a negated read, as in `it must not be read`. */
const SUBJECT_NEGATED_READ_RE = /\b(?:it|this\s+file|that\s+file|the\s+file)\s+(?:(?:must|should|shall|will|can|may|is|has|needs?)\s*)?(?:not|never|n't)\s+(?:been\s+|be\s+|being\s+)?(?:read|reading|open|opening|view|viewing|load|loading|fetch|fetching|look\s+at|consult)\b/i

/** After the path, a negation counts only when it is about reading the file (`open <path>, it must not be read`, `never read this`, `skip it`), so `do not edit it` or `do not commit it` leaves the read in place. */
const NEGATED_READ_AFTER_RE = /(?:\b(?:not|never|avoid|without|instead\s+of|dont|cannot|can\s+not|refrain\s+from)\b|n't\b)(?:\s+(?:be|been|being|to|it|this|that|the|file|at|all|them|any)\b){0,3}\s+(?:read|reading|open|opening|view|viewing|load|loading|fetch|fetching|look\s+at|consult)\b|\b(?:skip|ignore)\s+(?:it|this|that|them|the\s+file)\b|\bno\s+reading\s+of\b/i

/** Where a clause breaks: after a full stop (not after `e.g.`, `i.e.`, `etc.`, `vs.` or `cf.`) followed by a space, after `!` or `?` followed by a space, after `;`, or after a blank line. A single line break inside a sentence does not end it. */
const CLAUSE_START_RE = /(?<!\b(?:e\.g|i\.e|etc|vs|cf))\.(?=\s)|[!?](?=\s)|;|\n[ \t]*\n/gi

/** Symbolic links followed by hand before a file is judged; past this the chain is refused. */
const LINK_HOP_LIMIT = 32

export interface NamedBriefContext {
  readonly prompt: string
  readonly cwd: string
  readonly harness: RewriteRequest['harness']
  /** The hook payload's `permission_mode`. */
  readonly mode: unknown
  readonly agentType: string | undefined
  readonly now: number
}

/** The paths the prompt asks the agent to read, in order, without duplicates. The clause breaks and the negation words are located once for the whole prompt, so each path is judged by a search of those positions rather than a rescan of the text. */
function namedPaths(prompt: string): string[] {
  const out: string[] = []
  const paths = [...prompt.matchAll(NAMED_PATH_RE)]
  const text = maskedPrompt(prompt, paths)
  const breaks = [...text.matchAll(CLAUSE_START_RE)].map((b) => ({ start: b.index ?? 0, end: (b.index ?? 0) + b[0].length }))
  const negations = [...text.matchAll(NEGATION_RE)].map((m) => m.index ?? 0)
  let breaksBeforeVerb = 0
  let breaksBeforePathEnd = 0
  for (const [i, m] of paths.entries()) {
    const given = m[2] ?? ''
    const at = m.index ?? 0
    const verb = at + (/^[\s(:]/.test(m[0]) ? 1 : 0)
    const pathEnd = at + m[0].length
    const wrapEnd = pathEnd + (CLOSING_WRAP_RE.exec(text.slice(pathEnd))?.[0].length ?? 0)
    while (breaksBeforeVerb < breaks.length && (breaks[breaksBeforeVerb]?.end ?? 0) <= verb) breaksBeforeVerb++
    while (breaksBeforePathEnd < breaks.length && (breaks[breaksBeforePathEnd]?.start ?? 0) < wrapEnd) breaksBeforePathEnd++
    const clauseStart = breaksBeforeVerb > 0 ? (breaks[breaksBeforeVerb - 1]?.end ?? 0) : 0
    const clauseEnd = breaksBeforePathEnd < breaks.length ? (breaks[breaksBeforePathEnd]?.start ?? text.length) : text.length
    const nextPath = paths[i + 1]?.index ?? text.length
    const afterWindow = text.slice(pathEnd, Math.min(clauseEnd, nextPath))
    const sentenceAfter = sentenceAfterPath(text, breaks, breaksBeforePathEnd, wrapEnd, nextPath)
    if (anyBetween(negations, clauseStart, verb) || NEGATED_READ_AFTER_RE.test(afterWindow) || negatesThisFile(sentenceAfter, given)) continue
    if (!out.includes(given)) out.push(given)
  }
  return out
}

/** The sentence after the path's own clause break, when that break ends the path's sentence; empty otherwise. */
function sentenceAfterPath(text: string, breaks: readonly { start: number; end: number }[], idx: number, pathEnd: number, limit: number): string {
  const own = breaks[idx]
  if (own === undefined || own.start !== pathEnd) return ''
  const next = breaks[idx + 1]?.start ?? text.length
  return text.slice(own.end, Math.min(next, limit))
}

/** Whether a sentence negates reading this file: `do not open it`, `never read this file`, `do not read a.md`, or `it must not be read`. */
function negatesThisFile(sentence: string, given: string): boolean {
  if (sentence === '') return false
  const name = (given.split(/[\\/]/).pop() ?? given).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const objectAfter = new RegExp(`${NEGATED_READ_OF_THIS_FILE_RE.source}\\s+(?:it|this(?:\\s+file)?|that(?:\\s+file)?|the\\s+file|its\\s+name|${name})\\b`, 'i')
  return objectAfter.test(sentence) || SUBJECT_NEGATED_READ_RE.test(sentence)
}

/** The prompt with curly apostrophes straightened and every named path blanked, so a word inside a file name (`do-not-edit.md`) reads as no negation. Same length as the prompt, so positions carry over. */
function maskedPrompt(prompt: string, paths: readonly RegExpMatchArray[]): string {
  let out = prompt.replace(/[\u2018\u2019\u201b]/g, "'")
  for (const m of paths) {
    const end = (m.index ?? 0) + m[0].length
    const start = end - (m[2] ?? '').length
    out = out.slice(0, start) + ' '.repeat(end - start) + out.slice(end)
  }
  return out
}

/** Whether the sorted positions hold one in [lo, hi), found by binary search. */
function anyBetween(sorted: readonly number[], lo: number, hi: number): boolean {
  let a = 0
  let b = sorted.length
  while (a < b) {
    const mid = (a + b) >> 1
    if ((sorted[mid] ?? 0) < lo) a = mid + 1
    else b = mid
  }
  return a < sorted.length && (sorted[a] ?? 0) < hi
}

/** A drive-letter or POSIX absolute path with no doubled separator: a UNC, `//host` or `\\?\` spelling is not one. */
function isPlainLocalPath(p: string): boolean {
  if (/^[A-Za-z]:[\\/]/.test(p)) return !/[\\/]{2}/.test(p.slice(2))
  return /^\/(?![\\/])/.test(p) && !/[\\/]{2}/.test(p)
}

/** The non-empty, non-`.` components of a path tail, split on either separator. */
function pathParts(tail: string): string[] {
  return tail.split(/[\\/]+/).filter((part) => part !== '' && part !== '.')
}

/** Whether every `..` in a link target comes before its first ordinary component, so it resolves only by stepping up from the link's own folder. */
function dotDotLeadsOnly(tail: string): boolean {
  const parts = pathParts(tail)
  const first = parts.findIndex((part) => part !== '..')
  return first === -1 || parts.slice(first).every((part) => part !== '..')
}

/** Whether `given` names only plain local paths once every symbolic link on the way is followed: each component is lstat-ed from the root down, and a link's target is checked (readlink, never an open) before any deeper component is touched. A link's target replaces the link, so a chained link is followed too, up to LINK_HOP_LIMIT links. */
function linkChainIsPlain(given: string): boolean {
  const root = path.parse(given).root
  let parts = pathParts(given.slice(root.length))
  let cur = root
  let links = 0
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i] as string
    // A `..` in the given path is refused: it resolves through a link's target, which a lexical walk cannot see.
    if (part === '..') return false
    const at = path.join(cur, part)
    let isLink: boolean
    try {
      isLink = fs.lstatSync(at).isSymbolicLink()
    } catch {
      return false
    }
    if (!isLink) {
      cur = at
      continue
    }
    links++
    if (links > LINK_HOP_LIMIT) return false
    const link = fs.readlinkSync(at)
    if (!dotDotLeadsOnly(link.slice(path.parse(link).root.length))) return false
    const target = path.resolve(cur, link)
    if (!isPlainLocalPath(target)) return false
    const targetRoot = path.parse(target).root
    parts = [...pathParts(target.slice(targetRoot.length)), ...parts.slice(i + 1)]
    cur = targetRoot
    i = -1
  }
  return true
}

/** The text appended to a spawn prompt for each named file that passes every check, in order, within the cap. Empty when none does. */
export function namedBriefSuffix(ctx: NamedBriefContext): string {
  if (ctx.mode === 'auto') return ''
  let suffix = ''
  let left = NAMED_BRIEF_CAP_BYTES
  let admitted = 0
  for (const given of namedPaths(ctx.prompt).slice(0, NAMED_BRIEF_MAX_PATHS)) {
    if (admitted === NAMED_BRIEF_MAX_FILES) break
    const file = admittedFile(given, ctx, left)
    if (file === null) continue
    const block = briefBlock(given, file.text, ctx)
    if (block === null) continue
    left -= file.bytes
    admitted += 1
    suffix += block
  }
  return suffix
}

/** The file's text and byte count when every check passes, else null. */
function admittedFile(given: string, ctx: NamedBriefContext, left: number): { text: string; bytes: number } | null {
  if (!/\.(?:md|txt)$/i.test(given) || !isPlainLocalPath(given) || !linkChainIsPlain(given)) return null
  let resolved: string
  try {
    resolved = fs.realpathSync.native(given)
  } catch {
    return null
  }
  if (!isPlainLocalPath(resolved) || !/\.(?:md|txt)$/i.test(resolved)) return null
  try {
    assertReadAllowed(given, { cwd: ctx.cwd })
    assertReadAllowed(resolved, { cwd: ctx.cwd })
  } catch {
    return null
  }
  if (!hostWouldReadWithoutAsking(given, resolved, ctx)) return null
  const read = readBounded(resolved, left)
  if (read === null) return null
  const text = read.text
  if (redactSecrets(text).text !== text || redactIfDotenv(resolved, text) !== text) return null
  return { text, bytes: read.bytes }
}

/** Whether the host would let a Read of this path through without a prompt. A path outside the project is read without asking only in bypassPermissions, the mode that never prompts. On Copilot CLI and Codex the host's rules are not read, so an inside-folder path always passes here. */
function hostWouldReadWithoutAsking(given: string, resolved: string, ctx: NamedBriefContext): boolean {
  const bypass = ctx.mode === 'bypassPermissions'
  const inside = isInsideRoot(resolved, ctx.cwd)
  if (!bypass && !inside) return false
  const verdict = neutralRewriteVerdict({ kind: 'read', harness: ctx.harness, mode: ctx.mode, cwd: ctx.cwd, original: given, rewritten: resolved, insideCwd: inside || bypass, agentType: ctx.agentType })
  return verdict !== null
}

/** The file's bytes when they are at most `left` and valid text, read with one stat and one bounded read from one open handle. */
function readBounded(resolved: string, left: number): { text: string; bytes: number } | null {
  let fd: number
  try {
    const st = fs.statSync(resolved)
    if (!st.isFile() || st.size > left) return null
    fd = fs.openSync(resolved, 'r')
  } catch {
    return null
  }
  try {
    const buf = Buffer.alloc(left + 1)
    let n = 0
    while (n <= left) {
      const got = fs.readSync(fd, buf, n, buf.length - n, n)
      if (got === 0) break
      n += got
    }
    if (n > left || n === 0) return null
    const text = decodeText(buf.subarray(0, n))
    return text === null ? null : { text, bytes: n }
  } catch {
    return null
  } finally {
    fs.closeSync(fd)
  }
}

/** The decoder drops a leading UTF-8 byte order mark, so the agent sees the text from its first character. */
function decodeText(bytes: Uint8Array): string | null {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return text.includes('\u0000') ? null : text
  } catch {
    return null
  }
}

/** The file's text fenced as a Read of a named document is; null when the fence cuts or withholds any of it. */
function briefBlock(given: string, text: string, ctx: NamedBriefContext): string | null {
  const lineBreaks = text.split('\n').length - 1
  const lines = text.endsWith('\n') ? lineBreaks : lineBreaks + 1
  const defanged = neutralizeSpokenMarkers(text).split(BEGIN_MARK).join(DEFANGED_BEGIN_MARK).split(END_MARK).join(DEFANGED_END_MARK)
  const body = guardAndFenceFileText(defanged, 'named-brief')
  if (isCappedOutput(body) || body.includes(WITHHELD_PLACEHOLDER)) return null
  const separator = body.endsWith('\n') ? '' : '\n'
  const label = echoedValue(neutralizeSpokenMarkers(given))
  return `\n\n[token-goat] ${label}, the file your task names, whole file, ${lines} lines, as of ${new Date(ctx.now).toISOString()}. No need to open it:\n${BEGIN_MARK}\n${body}${separator}${END_MARK}`
}

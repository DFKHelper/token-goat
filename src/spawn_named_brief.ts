/** Named brief for a subagent spawn: when the prompt tells the agent to read one absolute .md or .txt file, the file's text is appended to the spawn prompt so the agent does not spend a Read on it. Every condition must hold for a file, or it is not added and nothing is said. The read gate, the host's own permission answer for a Read, and the secret scan all run before any text is taken; the file is read with one bounded read from one open handle. */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { redactIfDotenv } from './dotenv_redact.js'
import { echoedValue } from './hint_suggestion_guard.js'
import { neutralizeSpokenMarkers } from './injection_scan.js'
import { isInsideRoot } from './project.js'
import { assertReadAllowed } from './read_deny.js'
import { redactSecrets } from './secret_redact.js'
import { neutralRewriteVerdict, type RewriteRequest } from './rewrite_permission.js'

/** Total text the named files may add to one spawn prompt, in bytes. */
export const NAMED_BRIEF_CAP_BYTES = 16 * 1024

/** How many named files one spawn prompt may bring: the first two it names, in order. */
const NAMED_BRIEF_MAX_FILES = 2

const BEGIN_MARK = '<<<token-goat file begin>>>'
const END_MARK = '<<<token-goat file end>>>'
const DEFANGED_BEGIN_MARK = '&lt;&lt;&lt;token-goat file begin&gt;&gt;&gt;'
const DEFANGED_END_MARK = '&lt;&lt;&lt;token-goat file end&gt;&gt;&gt;'

/** A prompt names a file only as `read|open|follow <absolute path>`, optionally after `the <word>` (with an `at`/`from` before the path) or `file:`, and with quotes or backticks around the path. */
const NAMED_PATH_RE = /(?:^|[\s(:])(read|open|follow)\s+(?:(?:the|this)\s+(?:\w+\s+)?(?:(?:at|from)\s+)?|(?:this\s+)?file:\s*)?[`'"]?((?:[A-Za-z]:[\\/]|\/)[^\s`'"<>|]{1,500}?\.(?:md|txt))(?=[`'"]?(?:[\s).,;:!?]|$))/gi

/** A negation anywhere in the clause before a verb (`do not, under any circumstance, read <path>`) means the prompt does not ask for the file. */
const NEGATION_RE = /\b(?:not|never|avoid|without|instead\s+of)\b|n't\b/i

/** Where a clause starts: after a full stop, `!`, `?` or `;` followed by a space, or after a blank line. A single line break inside a sentence does not end it. */
const CLAUSE_START_RE = /[.;!?](?=\s)|;|\n[ \t]*\n/g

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

/** The paths the prompt asks the agent to read, in order, without duplicates. */
function namedPaths(prompt: string): string[] {
  const out: string[] = []
  for (const m of prompt.matchAll(NAMED_PATH_RE)) {
    const given = m[2] ?? ''
    const leadLength = /^[\s(:]/.test(m[0]) ? 1 : 0
    if (negatedClause(prompt.slice(0, (m.index ?? 0) + leadLength))) continue
    if (!out.includes(given)) out.push(given)
  }
  return out
}

/** Whether the clause that ends at a verb negates it: a negation word sits between the clause's start and the verb. */
function negatedClause(before: string): boolean {
  let start = 0
  for (const b of before.matchAll(CLAUSE_START_RE)) start = (b.index ?? 0) + b[0].length
  return NEGATION_RE.test(before.slice(start))
}

/** A drive-letter or POSIX absolute path with no doubled separator: a UNC, `//host` or `\\?\` spelling is not one. */
function isPlainLocalPath(p: string): boolean {
  if (/^[A-Za-z]:[\\/]/.test(p)) return !/[\\/]{2}/.test(p.slice(2))
  return /^\/(?![\\/])/.test(p) && !/[\\/]{2}/.test(p)
}

/** Whether every hop of a symbolic-link chain from `given` is a plain local path, read by readlink and never by opening a target. */
function linkChainIsPlain(given: string): boolean {
  let cur = given
  for (let hop = 0; hop < LINK_HOP_LIMIT; hop++) {
    let isLink: boolean
    try {
      isLink = fs.lstatSync(cur).isSymbolicLink()
    } catch {
      return false
    }
    if (!isLink) return true
    const target = path.resolve(path.dirname(cur), fs.readlinkSync(cur))
    if (!isPlainLocalPath(target)) return false
    cur = target
  }
  return false
}

/** The text appended to a spawn prompt for each named file that passes every check, in order, within the cap. Empty when none does. */
export function namedBriefSuffix(ctx: NamedBriefContext): string {
  if (ctx.mode === 'auto') return ''
  let suffix = ''
  let left = NAMED_BRIEF_CAP_BYTES
  for (const given of namedPaths(ctx.prompt).slice(0, NAMED_BRIEF_MAX_FILES)) {
    const file = admittedFile(given, ctx, left)
    if (file === null) continue
    left -= file.bytes
    suffix += briefBlock(given, file.text, ctx)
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

/** Whether the host would let a Read of this path through without a prompt. A path outside the project is read without asking only in bypassPermissions, the mode that never prompts. */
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

/** The file's text as the agent sees it: spoken markers escaped, and the block's own marks defanged so the text cannot close the block early. */
function briefBlock(given: string, text: string, ctx: NamedBriefContext): string {
  const lineBreaks = text.split('\n').length - 1
  const lines = text.endsWith('\n') ? lineBreaks : lineBreaks + 1
  const body = neutralizeSpokenMarkers(text).split(BEGIN_MARK).join(DEFANGED_BEGIN_MARK).split(END_MARK).join(DEFANGED_END_MARK)
  const separator = body.endsWith('\n') ? '' : '\n'
  const label = echoedValue(neutralizeSpokenMarkers(given))
  return `\n\n[token-goat] ${label}, the file your task names, whole file, ${lines} lines, as of ${new Date(ctx.now).toISOString()}. No need to open it:\n${BEGIN_MARK}\n${body}${separator}${END_MARK}`
}

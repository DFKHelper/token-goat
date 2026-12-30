/** What a shell command line writes, for the post-shell hook that keeps the index fresh. It finds the files PowerShell's own write cmdlets and .NET file writers name on the command line, and whether a segment could write files at all. The redirects and substitutions of a segment are read here too, because a read-only program with a `>` or a `$(...)` in it writes. A command that writes through some other program (`python -c`, a build step, a script) names nothing here, so the caller asks the worker to reconcile the project instead of guessing at every interpreter. It also holds the pass that queues what a working-tree rewrite that never moves HEAD wrote (`enqueueNonHeadMovingRewrites`, `git restore`, the in-place shell writes, the formatters) and the same pass for a failed call; hooks_bash_commands.ts and hooks_tool_failure.ts load this module on use, since the hook entry's eager set is size-guarded (tests/guards/dist_chunks_deduped.test.ts). */

import * as fs from 'node:fs'
import * as path from 'node:path'

import { splitShellSegments } from './bash_extractors.js'
import { dataDir } from './constants.js'
import { reconcileRequestPathFor } from './dirty_queue.js'
import { repositoryDir } from './git_hint.js'
import { GIT_PREFIX_RE_SRC, gitRepoRootOrNull, headMovingSegments, hookGitRead, isHeadMovingGitCommand, tokenGoatInvocation } from './hooks_bash_commands.js'
import { enqueueDirtyPathSafe, enqueueDirtyPathsSafe, requestReconcileSafe } from './hooks_index.js'
import { GIT_OPTIONS_WITH_VALUE, parsePorcelainZ, safeShlexSplit, skipEnvAssignments, skipGitLeadingOptions } from './git_porcelain.js'
import { resolveIndexPath } from './paths.js'
import { isNoisePath } from './compact.js'
import { isInsideRoot } from './path_containment.js'
import { findProject, isUnderSystemTemp } from './project.js'
import { recordFileEdit } from './session.js'
import type { GitResult } from './util.js'
import { redactSecrets } from './secret_redact.js'
import { appendWorkerErrorLog } from './worker_lifecycle.js'

/** Files a command wrote or created (`written`) and files it deleted or moved away (`removed`), as typed on the command line: relative to the directory the command ran in, unresolved. */
export interface ShellWriteTargets {
  written: string[]
  removed: string[]
}

type WriteKind = 'set' | 'copy' | 'move' | 'rename' | 'remove'

/** The PowerShell write cmdlets and their built-in aliases, lowercased, by what they do to their path. */
const CMDLET_KINDS: ReadonlyMap<string, WriteKind> = new Map([
  ['set-content', 'set'], ['sc', 'set'], ['add-content', 'set'], ['ac', 'set'], ['out-file', 'set'], ['new-item', 'set'], ['ni', 'set'],
  ['copy-item', 'copy'], ['cp', 'copy'], ['copy', 'copy'], ['cpi', 'copy'],
  ['move-item', 'move'], ['mv', 'move'], ['move', 'move'], ['mi', 'move'],
  ['rename-item', 'rename'], ['ren', 'rename'], ['rni', 'rename'],
  ['remove-item', 'remove'], ['rm', 'remove'], ['del', 'remove'], ['erase', 'remove'], ['ri', 'remove'], ['rmdir', 'remove'],
])

/** Parameter names (lowercased, without the dash) that take the path being written, matched by unambiguous prefix as PowerShell does. */
const PATH_PARAMS = ['path', 'filepath', 'literalpath']
const DEST_PARAMS = ['destination']
const NEWNAME_PARAMS = ['newname']
const NAME_PARAMS = ['name']
/** Parameters that take a value this extractor must step over rather than read as a path. */
const OTHER_VALUE_PARAMS = ['value', 'encoding', 'itemtype', 'type', 'width', 'inputobject', 'filter', 'include', 'exclude', 'stream', 'credential', 'relativepath']

/** One command-line word: its text with the quotes removed, whether any quote held it, and whether a comma outside quotes makes it a list PowerShell reads as several values. */
interface PsWord {
  text: string
  quoted: boolean
  unquotedComma: boolean
}

/** Split `text` on whitespace the way PowerShell reads a command line: single and double quotes group, a doubled single quote inside single quotes is one quote, and a backslash is an ordinary character, so a Windows path keeps its separators. */
function psWords(text: string): PsWord[] {
  const out: PsWord[] = []
  let cur = ''
  let quote: string | null = null
  let started = false
  let quoted = false
  let comma = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (quote !== null) {
      if (ch !== quote) cur += ch
      else if (text[i + 1] === quote) {
        cur += quote
        i++
      } else quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      started = true
      quoted = true
      continue
    }
    if (/\s/.test(ch)) {
      if (started) out.push({ text: cur, quoted, unquotedComma: comma })
      cur = ''
      started = false
      quoted = false
      comma = false
      continue
    }
    if (ch === ',') comma = true
    cur += ch
    started = true
  }
  if (started) out.push({ text: cur, quoted, unquotedComma: comma })
  return out
}

/** The text of each word {@link psWords} reads from `text`. */
function psTokens(text: string): string[] {
  return psWords(text).map((w) => w.text)
}

/** True when `name` (a parameter written without its dash, any case) is a prefix of one of `full`, which is how PowerShell resolves an abbreviated parameter. */
function paramIs(name: string, full: readonly string[]): boolean {
  const lower = name.toLowerCase()
  return lower.length > 0 && full.some((f) => f.startsWith(lower))
}

/** A path token this extractor can trust to name one file: no variable, subexpression, wildcard or splat, which only the shell could resolve. */
function isStaticPath(token: string): boolean {
  return token !== '' && !/[$()@*?[\]{}`]/.test(token)
}

/** A path token that names one file by itself: {@link isStaticPath} and no leading `~`, which the shell expands to the home directory. */
function isConcretePath(token: string): boolean {
  return isStaticPath(token) && !token.startsWith('~')
}

interface CmdletArgs {
  path: PsWord | null
  destination: PsWord | null
  newName: PsWord | null
  name: PsWord | null
  positional: PsWord[]
  directory: boolean
}

/** Read one cmdlet's arguments (the words after its name): the named path parameters, and the positional values in order. A long option (`--recursive`) is an option, never a path. */
function readCmdletArgs(args: readonly PsWord[]): CmdletArgs {
  const result: CmdletArgs = { path: null, destination: null, newName: null, name: null, positional: [], directory: false }
  for (let i = 0; i < args.length; i++) {
    const word = args[i]!
    const token = word.text
    if (!/^--?[A-Za-z]/.test(token)) {
      result.positional.push(word)
      continue
    }
    const colon = token.indexOf(':')
    const param = (colon > 0 ? token.slice(1, colon) : token.slice(1)).toLowerCase()
    const inline = colon > 0 ? { ...word, text: token.slice(colon + 1) } : null
    const next = (): PsWord | null => inline ?? (i + 1 < args.length ? args[++i]! : null)
    if (paramIs(param, PATH_PARAMS)) result.path = next()
    else if (paramIs(param, DEST_PARAMS)) result.destination = next()
    else if (paramIs(param, NEWNAME_PARAMS)) result.newName = next()
    else if (paramIs(param, NAME_PARAMS)) result.name = next()
    else if (paramIs(param, OTHER_VALUE_PARAMS)) {
      const value = next()
      if (param.startsWith('it') && value !== null && /^dir/i.test(value.text)) result.directory = true
    }
  }
  return result
}

/** A switch that makes a copy take a folder with what it holds: `-r`, `-R`, `-a`, `-rf`, `--recursive`, `--archive`, `-Recurse` and its abbreviations (not `-Force`, `-Path`). */
const RECURSIVE_COPY_FLAG_RE = /^(?:-[fviInpuPLTdt]*[raR][fviInpuPLTdtraR]*|-rec(?:u(?:r(?:s(?:e)?)?)?)?|--recursive|--archive)$/i

/** The text of a cmdlet argument that names one file: a concrete path, and not a comma list PowerShell reads as several names. A null here leaves the call unnamed, so the caller asks for a reconcile. */
function oneFile(word: PsWord | null): string | null {
  return word !== null && !word.unquotedComma && isConcretePath(word.text) ? word.text : null
}

/** The folder named by a GNU `-t DIR` or `--target-directory[=]DIR` option of `cp` and `mv` and the words left once the option is taken out, `'unknown'` for an option whose separate value would be read as a path (`-S SUFFIX`, `--suffix SUFFIX`, a `-t` with no folder after it), or null when the call has none of these. */
function splitTargetDirectory(args: readonly PsWord[]): { dir: PsWord; rest: PsWord[] } | 'unknown' | null {
  let dir: PsWord | null = null
  const rest: PsWord[] = []
  for (let i = 0; i < args.length; i++) {
    const word = args[i]!
    const text = word.text
    const eq = text.indexOf('=')
    const longName = text.startsWith('--') ? (eq < 0 ? text : text.slice(0, eq)).slice(2).toLowerCase() : ''
    if (text === '-S' || text === '--suffix') return 'unknown'
    if (text === '-t' || (eq < 0 && longName.length >= 6 && 'target-directory'.startsWith(longName))) {
      const value = args[++i]
      if (value === undefined) return 'unknown'
      dir = value
    } else if (eq > 0 && longName.length >= 6 && 'target-directory'.startsWith(longName)) dir = { ...word, text: text.slice(eq + 1) }
    else rest.push(word)
  }
  return dir === null ? null : { dir, rest }
}

/** The files `cp` or `mv` with a target folder writes: each source's own name inside the folder, and for a move each source as removed. Nothing when a name is not one file or the call holds a folder copied whole. */
function targetDirectoryTargets(kind: WriteKind, dir: PsWord, rest: readonly PsWord[], into: ShellWriteTargets): void {
  const target = oneFile(dir)
  const a = readCmdletArgs(rest)
  const sources = [...(a.path === null ? [] : [a.path]), ...a.positional]
  if (target === null || a.destination !== null || sources.length === 0) return
  if (kind === 'copy' && rest.some((w) => RECURSIVE_COPY_FLAG_RE.test(w.text))) return
  const names = sources.map(oneFile)
  if (names.some((n) => n === null)) return
  for (const n of names as string[]) {
    into.written.push(path.join(target, path.basename(n)))
    if (kind === 'move') into.removed.push(n)
  }
}

/** The files one PowerShell cmdlet call writes, from its words (the cmdlet name first); nothing when a path is not statically known. */
function cmdletTargets(kind: WriteKind, args: readonly PsWord[], into: ShellWriteTargets): void {
  if (kind === 'copy' || kind === 'move') {
    const split = splitTargetDirectory(args)
    if (split === 'unknown') return
    if (split !== null) {
      targetDirectoryTargets(kind, split.dir, split.rest, into)
      return
    }
  }
  const a = readCmdletArgs(args)
  // Names left over (`mv a b dir/`, `rm a b`) or a folder copied whole name files this extractor cannot list, so it names nothing and the caller asks for the project check.
  if (kind === 'copy' || kind === 'move' || kind === 'remove') {
    const used = (a.path === null ? 1 : 0) + (kind !== 'remove' && a.destination === null ? 1 : 0)
    if (a.positional.length > used) return
    if (kind === 'copy' && args.some((w) => RECURSIVE_COPY_FLAG_RE.test(w.text))) return
  }
  const first = oneFile(a.path ?? a.positional[0] ?? null)
  const second = a.positional[a.path === null ? 1 : 0] ?? null
  if (kind === 'set') {
    if (a.directory || first === null) return
    if (a.name !== null) {
      const name = oneFile(a.name)
      if (name !== null) into.written.push(path.join(first, name))
    } else into.written.push(first)
    return
  }
  if (kind === 'remove') {
    if (first !== null) into.removed.push(first)
    return
  }
  if (kind === 'rename') {
    const newName = oneFile(a.newName ?? second)
    if (first === null || newName === null) return
    into.removed.push(first)
    into.written.push(path.join(path.dirname(first), newName))
    return
  }
  const dest = oneFile(a.destination ?? second)
  if (first === null || dest === null) return
  // A destination that is a directory receives the source's own name, which only the disk can tell; the caller's isFile filter drops a path that is not a file, and the join below covers the common typed spelling.
  into.written.push(dest, path.join(dest, path.basename(first)))
  if (kind === 'move') into.removed.push(first)
}

/** The .NET static file writers PowerShell scripts call, with the argument holding the path. */
const DOTNET_WRITE_RE = /\[(?:System\.)?IO\.File\]::(?:WriteAllText|WriteAllLines|WriteAllBytes|AppendAllText|AppendAllLines|Create|CreateText|AppendText)\(\s*(?:'([^']+)'|"([^"$]+)")/gi
const DOTNET_DELETE_RE = /\[(?:System\.)?IO\.File\]::Delete\(\s*(?:'([^']+)'|"([^"$]+)")/gi

/** The tokens of `segment` past its leading `NAME=value` assignments, quoted values included (`FOO="a b" git restore x`), or null when it is not tokenizable. */
function tokensPastEnvAssignments(segment: string): string[] | null {
  const all = safeShlexSplit(segment)
  return all === null ? null : all.slice(skipEnvAssignments(all))
}

/** The program a segment launches, lowercased and without `.exe`, directory kept: `./cat` and `C:/tools/cat.exe` are some other program than the `cat` on the path, so they are not the read-only one. */
function headOf(tokens: readonly string[]): string {
  return (tokens[0] ?? '').replace(/\.exe$/i, '').toLowerCase()
}

/** The shell a segment launches by its bare name, directory dropped, for recognising `powershell` and `pwsh` wherever they are installed. */
function shellNameOf(tokens: readonly string[]): string {
  return headOf(tokens).replace(/^.*[/\\]/, '')
}

/** How deep a `powershell -Command "..."` inside another is read; past it the segment is opaque and counts as a possible writer. */
const MAX_WRAPPER_DEPTH = 3

const SINGLE_QUOTE = "'"

/** The POSIX shells whose `-c <script>` runs the script as a command line of its own. */
const POSIX_SHELLS: ReadonlySet<string> = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'ash'])

/** The script of a `bash -c '<script>'` segment (also `sh`, `zsh`, `dash`, `ksh`, `ash`; `-lc`, `-ec` and a leading `NAME=value` allowed), read the way a POSIX shell reads its quotes, or null when the segment is not one or its quoting cannot be read (the segment then stands for itself and is judged as an unknown program). */
function posixWrapperBody(segment: string): string | null {
  const tokens = safeShlexSplit(segment)
  if (tokens === null) return null
  let at = 0
  while (at < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[at]!)) at++
  if (!POSIX_SHELLS.has(shellNameOf(tokens.slice(at)))) return null
  // Options come first; the first word that is not one is a script file (`bash run.sh -c x` runs run.sh), and `-o`, `-O`, `--rcfile` and `--init-file` take a value word.
  for (let k = at + 1; k < tokens.length; k++) {
    const t = tokens[k]!
    if (/^-[A-Za-z]+$/.test(t) && t.includes('c')) return tokens[k + 1] ?? null
    if (!/^[-+]./.test(t) || t === '--') return null
    if (/^[-+][oO]$/.test(t) || t === '--rcfile' || t === '--init-file') k++
  }
  return null
}

/** The script of a `powershell`/`pwsh -Command` segment whose script changes directory, or null: only then does the wrapper hide where the git write inside it lands, which the other PowerShell scripts do not. */
function powershellDirChangeBody(segment: string): string | null {
  const body = wrapperBody(segment)
  return body !== null && DIR_CHANGE_RE.test(body) ? body : null
}

/** `cmd` with each `bash -c '<script>'` segment (see {@link posixWrapperBody}) and each `pwsh -Command "<script>"` segment that changes directory (see {@link powershellDirChangeBody}) replaced by its script, repeated up to {@link MAX_WRAPPER_DEPTH} levels, so the script is read as the bare command would be: its `sed -i` names its file, a `cd` inside it moves what follows. Segments join with `;`, which the analysis treats like any other separator. A command with no such wrapper comes back unchanged. */
type ShellKind = 'posix' | 'powershell'

function inlineWrappedShellScripts(cmd: string, shell: ShellKind = 'posix'): string {
  let current = cmd
  for (let depth = 0; depth < MAX_WRAPPER_DEPTH; depth++) {
    const segments = splitShellSegments(current, shell)
    const bodies = segments.map((segment) => posixWrapperBody(segment) ?? powershellDirChangeBody(segment))
    if (bodies.every((body) => body === null)) return current
    current = segments.map((segment, i) => bodies[i] ?? segment).join(' ; ')
  }
  return current
}

/** The body of a `powershell`/`pwsh -Command` segment, or null when the segment is not one. */
function wrapperBody(segment: string): string | null {
  const words = psWords(segment)
  const tokens = words.map((w) => w.text)
  const name = shellNameOf(tokens)
  if (name !== 'powershell' && name !== 'pwsh') return null
  const flag = tokens.findIndex((t) => /^-c(?:ommand)?$/i.test(t))
  if (flag < 0) return null
  const rest = words.slice(flag + 1)
  // One word is the whole script in quotes. Several are the script written bare, where psTokens dropped the quotes that grouped a word holding spaces, and joining without them split a path like `my file.txt` into two words.
  return rest.length === 1 ? rest[0]!.text : rest.map((w) => (w.text === '' || w.quoted || /\s/.test(w.text) ? SINGLE_QUOTE + w.text.split(SINGLE_QUOTE).join(SINGLE_QUOTE + SINGLE_QUOTE) + SINGLE_QUOTE : w.text)).join(' ')
}

/** The bodies of the outermost `{ ... }` script blocks in `segment` that sit outside quotes, for a segment with a cmdlet in it (a brace in `rg '{x}'` or `awk '{print}'` is not a PowerShell block). */
function scriptBlocks(segment: string): string[] {
  if (!/(?:^|\s)(?:%|\?|[A-Za-z]+-[A-Za-z]+)(?=\s|$)/.test(segment)) return []
  const blocks: string[] = []
  let quote: string | null = null
  let depth = 0
  let start = 0
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!
    if (quote !== null) {
      if (ch === quote) quote = null
    } else if (ch === '"' || ch === "'") quote = ch
    else if (ch === '{') {
      if (depth++ === 0) start = i + 1
    } else if (ch === '}' && depth > 0 && --depth === 0) blocks.push(segment.slice(start, i))
  }
  return blocks
}

/** The command a script-block segment launches: an assignment (`$o = npm run gen`) stands for its right-hand side, a bare variable expression (`$_.Length`) launches nothing and gives null, and any other segment is judged as it stands. */
function valueSegment(segment: string): string | null {
  const text = segment.trimStart()
  if (!text.startsWith('$')) return segment
  const assigned = /^\$[\w:.{}]+\s*(?:[-+*/%]|\?\?)?=([\s\S]*)$/.exec(text)
  const value = assigned?.[1]?.trim() ?? ''
  return value !== '' ? value : null
}

/** The segments to judge for `segment`: a `-Command` wrapper stands for the segments of its body, and a script block's own segments are judged beside the segment holding it (an assignment by its right-hand side, a bare variable expression not at all). `opaque` is set when the nesting ran past {@link MAX_WRAPPER_DEPTH}. */
function judgedSegments(segment: string, depth = 0, shell: ShellKind = 'posix'): { segments: string[]; opaque: boolean } {
  const body = wrapperBody(segment)
  if (body !== null) {
    if (depth >= MAX_WRAPPER_DEPTH) return { segments: [], opaque: true }
    const out = { segments: [] as string[], opaque: false }
    for (const inner of splitShellSegments(body, shell)) {
      const sub = judgedSegments(inner, depth + 1, shell)
      out.segments.push(...sub.segments)
      out.opaque ||= sub.opaque
    }
    return out
  }
  const segments = [segment]
  for (const block of scriptBlocks(segment)) {
    for (const inner of splitShellSegments(block, shell)) {
      const value = valueSegment(inner)
      if (value !== null) segments.push(value)
    }
  }
  return { segments, opaque: false }
}

/** The files a PowerShell write cmdlet or .NET file writer in `segment` names, a `powershell -Command "..."` wrapper looked into one level. */
export function extractPowerShellWriteTargets(segment: string): ShellWriteTargets {
  const into: ShellWriteTargets = { written: [], removed: [] }
  const scan = (text: string): void => {
    const words = psWords(text)
    words.forEach((word, i) => {
      const kind = CMDLET_KINDS.get(word.text.toLowerCase())
      if (kind !== undefined) cmdletTargets(kind, words.slice(i + 1), into)
    })
    for (const m of text.matchAll(DOTNET_WRITE_RE)) into.written.push(m[1] ?? m[2]!)
    for (const m of text.matchAll(DOTNET_DELETE_RE)) into.removed.push(m[1] ?? m[2]!)
  }
  const body = wrapperBody(segment)
  if (body !== null) {
    scan(body)
    return into
  }
  scan(segment)
  return into
}

/** What {@link scanShellSyntax} found in a segment. */
export interface ShellSyntax {
  /** The target word of each file redirect, quotes removed, `''` when no word follows. File-descriptor duplications (`2>&1`, `>&2`, `>&-`) and the null devices name no file and are left out. */
  redirects: string[]
  /** The text inside each `$(...)`, backtick pair, `<(...)`, `>(...)` and bare `(...)` group (PowerShell's `(cmd)` and `@(cmd)` run their contents too), outside single quotes. */
  substitutions: string[]
  /** True when a quote, backtick or parenthesis is left open or closed without an opener. */
  unparseable: boolean
}

const NULL_DEVICE_RE = /^(?:\/dev\/null|nul|\$null)$/i

/** The index of the `)` closing the `(` at `open`, or -1. Quotes hide parentheses, `$(` nests, and a backslash-escaped parenthesis is a plain character. */
function matchParen(text: string, open: number): number {
  let quote = ''
  for (let i = open + 1; i < text.length; i++) {
    const ch = text[i]!
    if (quote === "'") {
      if (ch === "'") quote = ''
      continue
    }
    if (ch === '$' && text[i + 1] === '(') {
      const inner = matchParen(text, i + 1)
      if (inner < 0) return -1
      i = inner
      continue
    }
    if (quote === '"') {
      if (ch === '"') quote = ''
      continue
    }
    if (ch === "'" || ch === '"') quote = ch
    else if (ch === '\\' && (text[i + 1] === '(' || text[i + 1] === ')')) i++
    else if (ch === '(') {
      const inner = matchParen(text, i)
      if (inner < 0) return -1
      i = inner
    } else if (ch === ')') return i
  }
  return -1
}

/** The word starting at `from` the way a redirect target reads it: up to unquoted whitespace or `| & < > ;`, a `$(...)` kept whole. In a POSIX shell a backslash before a space or tab keeps it in the word; in PowerShell the backslash is an ordinary character; with no shell given such a word is `ambiguous`, since the two readings name different files. Returns the raw text and the index after it, or null when a quote or substitution is left open. */
function readTargetWord(text: string, from: number, shell?: ShellKind): { raw: string; end: number; ambiguous: boolean } | null {
  let quote = ''
  let ambiguous = false
  let i = from
  for (; i < text.length; i++) {
    const ch = text[i]!
    if (quote !== '') {
      if (ch === quote) quote = ''
      else if (quote === '"' && ch === '$' && text[i + 1] === '(') {
        const close = matchParen(text, i + 1)
        if (close < 0) return null
        i = close
      }
      continue
    }
    if (ch === '\\' && shell !== 'powershell' && (text[i + 1] === ' ' || text[i + 1] === '\t')) {
      if (shell === undefined) ambiguous = true
      i++
      continue
    }
    if (ch === "'" || ch === '"') quote = ch
    else if (ch === '$' && text[i + 1] === '(') {
      const close = matchParen(text, i + 1)
      if (close < 0) return null
      i = close
    } else if (/[\s|&<>;]/.test(ch)) break
  }
  return quote === '' ? { raw: text.slice(from, i), end: i, ambiguous } : null
}

/** Scan `text` for its redirects and substitutions. Single quotes hide everything; double quotes hide redirects and process substitutions but not `$(...)` or backticks, as in both shells. A backslash escapes only a parenthesis, because PowerShell reads it as an ordinary character and a path such as `"C:\dir\"` must still close its quote. */
export function scanShellSyntax(text: string, shell?: ShellKind): ShellSyntax {
  const out: ShellSyntax = { redirects: [], substitutions: [], unparseable: false }
  let quote = ''
  let i = 0
  while (i < text.length) {
    const ch = text[i]!
    if (quote === "'") {
      if (ch === "'") quote = ''
      i++
      continue
    }
    if (ch === '`') {
      const end = text.indexOf('`', i + 1)
      if (end < 0) {
        out.unparseable = true
        return out
      }
      out.substitutions.push(text.slice(i + 1, end))
      i = end + 1
      continue
    }
    if (ch === '$' && text[i + 1] === '(') {
      const close = matchParen(text, i + 1)
      if (close < 0) {
        out.unparseable = true
        return out
      }
      const inner = text.slice(i + 2, close)
      if (inner.startsWith('(') && inner.endsWith(')')) {
        const arithmetic = scanShellSyntax(inner.slice(1, -1), shell)
        out.substitutions.push(...arithmetic.substitutions)
        out.unparseable ||= arithmetic.unparseable
      } else out.substitutions.push(inner)
      i = close + 1
      continue
    }
    if (quote === '"') {
      if (ch === '"') quote = ''
      i++
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      i++
      continue
    }
    if (ch === '\\' && (text[i + 1] === '(' || text[i + 1] === ')')) {
      i += 2
      continue
    }
    if (ch === '(' || ((ch === '<' || ch === '>') && text[i + 1] === '(')) {
      const open = ch === '(' ? i : i + 1
      const close = matchParen(text, open)
      if (close < 0) {
        out.unparseable = true
        return out
      }
      out.substitutions.push(text.slice(open + 1, close))
      i = close + 1
      continue
    }
    if (ch === ')') {
      out.unparseable = true
      return out
    }
    if (ch === '>') {
      let j = i + 1
      while (text[j] === '>') j++
      if (text[j] === '&') {
        const dup = /^(?:\d+|-)(?=[\s|&;<>)]|$)/.exec(text.slice(j + 1))
        if (dup !== null) {
          i = j + 1 + dup[0].length
          continue
        }
        j++
      } else if (text[j] === '|') j++
      while (text[j] === ' ' || text[j] === '\t') j++
      const word = readTargetWord(text, j, shell)
      if (word === null) {
        out.unparseable = true
        return out
      }
      // An escaped space read with no shell named is no file name this extractor can trust: it goes down as an unnamed target, which asks for a sweep.
      const unquoted = word.raw.replace(/["']/g, '')
      const target = word.ambiguous ? '' : shell === 'posix' ? unquoted.replace(/\\([ \t])/g, '$1') : unquoted
      if (!NULL_DEVICE_RE.test(target)) out.redirects.push(target)
      i = j
      continue
    }
    i++
  }
  if (quote !== '') out.unparseable = true
  return out
}

/** Files one segment redirects output to, wherever the redirect sits (`a>b`, `&> f`, `*> f`, `>>`), when the target is a path this extractor can trust to name one file. `2>&1`-style fd duplications and the null devices name no file, and a target the shell must expand is left to {@link syntaxMayWrite}. */
function extractRedirectTargets(segment: string, shell?: ShellKind): string[] {
  return scanShellSyntax(segment, shell).redirects.filter(isConcretePath)
}

/** A recursive switch on a remove: `-r`, `-R`, `-rf`, `-fr`, `--recursive`, `-Recurse` and its abbreviations (not `-Force`, which merely contains an r). */
const RECURSIVE_FLAG_RE = /\s(?:-(?:[fviId]*r[fviId]*|rec(?:u(?:r(?:s(?:e)?)?)?)?)|--recursive)(?=[\s:=]|$)/i

/** True when a request for `projectDir` already waits in the reconcile-request file, so a burst of shell calls leaves one line per directory instead of one per call. A claim renames the file away, so a request made after a sweep began is recorded again. */
function reconcileAlreadyPending(projectDir: string): boolean {
  try {
    const line = JSON.stringify(projectDir)
    return fs.readFileSync(reconcileRequestPathFor(dataDir()), 'utf8').split('\n').some((l) => l.trim() === line)
  } catch {
    return false
  }
}

/** A move or rename command word (`mv`, `Move-Item`, `Rename-Item` and their aliases) anywhere in a segment. */
const MOVE_WORD_RE = /(?:^|[\s;|&('"])(?:move-item|mv|move|mi|rename-item|ren|rni)(?=[\s'")]|$)/i

/** True when the destinations a move named hold a folder on disk and no file: a folder moved or renamed (`mv src/Acme.Core src/Acme.Domain`) leaves the files below it indexed under the old name, whatever dots its name holds, and no path typed on the command line names them. A file moved into a folder names its own file, which is found there. */
function movedAFolder(destinations: readonly string[], runDir: string): boolean {
  let folder = false
  for (const dest of destinations) {
    try {
      const stat = fs.statSync(resolveIndexPath(dest, runDir))
      if (stat.isFile()) return false
      if (stat.isDirectory()) folder = true
    } catch {
      // A name that is not there is neither a folder nor a file.
    }
  }
  return folder
}

/** Queue what a shell command wrote: each file its PowerShell write cmdlets and .NET writers name goes to `enqueue` (`written` to reindex, `removed` for a file that is gone), and a segment that may have written files it does not name asks the worker to reconcile `runDir`'s project, once while that request is pending. `handled` holds the segments another extractor already named files for, or that are token-goat's own command, which queues its own writes. */
export function enqueueShellWrites(cmd: string, runDir: string, handled: ReadonlySet<string>, enqueue: { written: (absPath: string) => void; removed: (absPath: string) => void }, shell: ShellKind = 'posix'): string[] {
  const written = new Set<string>()
  const aimedRepos = new Set<string>()
  const removed = new Set<string>()
  let unnamed = false
  const judged: string[] = []
  for (const top of splitShellSegments(cmd, shell)) {
    const expanded = judgedSegments(top, 0, shell)
    if (expanded.opaque) unnamed = true
    judged.push(...expanded.segments)
  }
  for (const segment of judged) {
    // A git segment aimed at another repository names that repository's files, so its words are never read as cmdlets of this one (`git -C ../b rm f` is not a `Remove-Item f`); the repositories it can change come back for the caller to reconcile.
    const target = gitRunTarget(segment, runDir)
    const aimed = gitAimedElsewhere(target, runDir)
    if (aimed && !handled.has(segment) && gitVerbMayWrite(target.argv)) for (const repo of target.repos) aimedRepos.add(repo)
    const found = aimed ? { written: [], removed: [] } : extractPowerShellWriteTargets(segment)
    for (const f of found.written) written.add(resolveIndexPath(f, runDir))
    for (const f of found.removed) removed.add(resolveIndexPath(f, runDir))
    // A redirect says where the output went, not what the program behind it wrote: a target this extractor can name is queued here, and the segment still goes through the may-write checks below.
    for (const f of extractRedirectTargets(segment, shell)) written.add(resolveIndexPath(f, runDir))
    // A segment that names its files is trusted only when it is the write cmdlet itself: `docker cp a b` holds the token `cp` in an argument and still writes somewhere unnamed.
    const named = namesItsFiles(segment, found)
    if (syntaxMayWrite(segment, 0, false, shell) || (!handled.has(segment) && !named && !aimed && headMayWrite(segment)) || (aimed && !target.known && !handled.has(segment) && gitVerbMayWrite(target.argv))) unnamed = true
    // The drain prunes only the exact path it is given, so a deleted directory leaves its children indexed until the sweep's deletion pass stats their rows: a recursive remove, or a target with no extension (already gone, so a directory cannot be told from a file), asks for that sweep.
    if (found.removed.length > 0 && (RECURSIVE_FLAG_RE.test(segment) || found.removed.some((f) => path.extname(f) === ''))) unnamed = true
    // A move or rename whose destination is a folder on disk moved files no typed path names, however the folder's name ends.
    if (!unnamed && found.removed.length > 0 && found.written.length > 0 && MOVE_WORD_RE.test(segment) && movedAFolder(found.written, runDir)) unnamed = true
  }
  written.forEach(enqueue.written)
  removed.forEach(enqueue.removed)
  if (unnamed && !reconcileAlreadyPending(runDir)) requestReconcileSafe(runDir)
  return [...aimedRepos]
}

/** Programs whose only effect is to read or report; anything not listed may write files. */
const READ_ONLY_HEADS: ReadonlySet<string> = new Set([
  'ls', 'dir', 'cat', 'type', 'head', 'tail', 'wc', 'grep', 'egrep', 'fgrep', 'rg', 'fd', 'find', 'pwd', 'echo', 'cd', 'pushd', 'popd', 'which', 'where', 'whereis', 'tree', 'stat', 'file', 'du', 'df', 'diff', 'cmp', 'less', 'more', 'true', 'false', 'date', 'whoami', 'basename', 'dirname', 'realpath', 'readlink', 'test', 'cls', 'clear', 'sleep', 'printf',
  'get-content', 'gc', 'get-childitem', 'gci', 'get-item', 'gi', 'get-location', 'gl', 'select-string', 'sls', 'test-path', 'resolve-path', 'get-command', 'gcm', 'get-process', 'write-output', 'write-host', 'measure-object', 'select-object', 'select', 'where-object', 'foreach-object', '%', '?', 'sort-object', 'start-sleep', 'get-date', 'get-help', 'get-filehash',
  'sort', 'uniq', 'cut', 'tr', 'jq', 'nl',
])

/** The filters in {@link READ_ONLY_HEADS} that write a file only through an option, a second operand or a redirect, which {@link headMayWrite} checks. */
const FILTER_HEADS: ReadonlySet<string> = new Set(['sort', 'uniq', 'cut', 'tr', 'jq', 'nl'])

/** `git` subcommands that never change the working tree or the index's files. */
const READ_ONLY_GIT = new Set(['status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'ls-tree', 'grep', 'blame', 'describe', 'shortlog', 'cat-file', 'name-rev', 'merge-base', 'rev-list', 'diff-tree', 'show-ref', 'for-each-ref'])

/** A write hiding inside an otherwise read-only program: a write cmdlet in a script block, `find -delete`, `git diff --output`. */
const WRITE_MARK_RE = /Set-Content|Add-Content|Out-File|New-Item|Copy-Item|Move-Item|Rename-Item|Remove-Item|Clear-Content|WriteAll|AppendAll|\.Delete\(|\s-(?:delete|exec|execdir|ok|okdir|fprint\w*|fls)\b|--output\b/i

/** Flags that make an otherwise read-only program write or run a command, by program: `tree -o file`, `fd -x/-X/--exec/--exec-batch`, `rg --pre cmd`. A flag is only a writer for its own program (`rg -o` and `ls -x` are reads). */
const WRITE_FLAG_BY_HEAD: ReadonlyMap<string, RegExp> = new Map([
  ['tree', /\s-[A-Za-z]*o(?=\s|$)|\s--output\b/],
  ['fd', /\s(?:-[A-Za-z]*[xX]|--exec|--exec-batch)(?=[\s=]|$)/],
  ['fdfind', /\s(?:-[A-Za-z]*[xX]|--exec|--exec-batch)(?=[\s=]|$)/],
  ['rg', /\s--pre(?=[\s=]|$)/],
  // `sort -o FILE` (also in a cluster, `-uo FILE`, `-oFILE`) and `--output` in any abbreviation write FILE; `--compress-program` (`--co` and longer) runs another program.
  ['sort', /\s(?:-[A-Za-z]*o|--o[a-z]*|--co[a-z-]*)/],
])

/** The subcommand of a `git` invocation, past its global options. */
function gitSubcommand(tokens: readonly string[]): string | null {
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i]!
    if (t === '-C' || t === '-c' || t === '--git-dir' || t === '--work-tree') i++
    else if (!t.startsWith('-')) return t
  }
  return null
}

/** True unless `segment` is a program known only to read, with no redirect to an unnamed target and no substitution that may write: the check a post-shell hook makes to decide a command may have changed files it could not name. A redirect to a static path is not counted here, since the hook queues that file itself. */
export function segmentMayWriteFiles(segment: string): boolean {
  return headMayWrite(segment) || syntaxMayWrite(segment)
}

/** True when `segment` is itself a PowerShell write cmdlet or .NET writer and `found` holds the files it names, so a reconcile for what it did not name is not needed. */
function namesItsFiles(segment: string, found: ShellWriteTargets): boolean {
  if (found.written.length === 0 && found.removed.length === 0) return false
  const text = segment.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, '').trimStart()
  return text.startsWith('[') || CMDLET_KINDS.has(headOf(psTokens(text)))
}

/** True when `segment` writes through its own syntax whatever its head is: a redirect to a target no static path names, any redirect inside a substitution, a substitution that runs something that may write, or text the scan cannot parse. A redirect to a static path is not this: the caller queues that path. `depth` counts substitutions nested in substitutions, past which the segment is opaque. */
function syntaxMayWrite(segment: string, depth = 0, insideSubstitution = false, shell?: ShellKind): boolean {
  const syntax = scanShellSyntax(segment, shell)
  if (syntax.unparseable) return true
  if (syntax.redirects.some((target) => insideSubstitution || !isConcretePath(target))) return true
  if (syntax.substitutions.length > 0 && depth >= MAX_WRAPPER_DEPTH) return true
  return syntax.substitutions.some((inner) => splitShellSegments(inner).some((part) => headMayWrite(part) || syntaxMayWrite(part, depth + 1, true, shell)))
}

/** True when the stash arguments `args` ask for help: `-h` or `--help` as the first argument after `stash`, or as the first argument after its subcommand (`stash push -h`). Anywhere later it is an option's value, a message or a pathspec, so the form is judged as a write. */
function gitStashAsksHelp(args: readonly string[]): boolean {
  const isHelp = (t: string | undefined): boolean => t === '-h' || t === '--help'
  if (isHelp(args[0])) return true
  return args[0] !== undefined && !args[0].startsWith('-') && isHelp(args[1])
}

/** True for the `git stash` forms that only list, show or print help: `list`, `show`, or a help request ({@link gitStashAsksHelp}). Every other stash form (`push`, `pop`, `apply`, `drop`, `branch`, bare `stash`) can write. */
function gitStashReadsOnly(tokens: string[]): boolean {
  const args = tokens.slice(tokens.indexOf('stash') + 1)
  return args[0] === 'list' || args[0] === 'show' || gitStashAsksHelp(args)
}

/** Git config keys (lowercased) that make git run a program or shell command: an external diff, a pager, an editor, an ssh or proxy command, a credential helper, a filter or merge driver, a difftool, a remote's upload or receive command or remote helper. A `-c` or `--config-env` key matching one reconciles, as does any key whose value starts with `!` (see {@link isProgramConfigKey}); any other key names no program (`user.*`, `color.*`, `core.autocrlf`, `diff.algorithm`, `log.*`) and is read as safe. */
const GIT_PROGRAM_CONFIG_KEYS: readonly RegExp[] = [
  /^diff\.external$/, /^diff\..+\.(?:command|textconv)$/, /^core\.(?:pager|fsmonitor|hookspath|sshcommand|editor|askpass|gitproxy)$/,
  /^pager\./, /^sequence\.editor$/, /^filter\./, /^merge\..+\.driver$/, /^credential\.(?:.+\.)?helper$/,
  /^gpg\.(?:.+\.)?program$/, /^uploadpack\.packobjectshook$/, /^protocol\.ext\.allow$/, /^interactive\.difffilter$/,
  /^(?:difftool|mergetool|browser)\..+\.cmd$/, /^trailer\..+\.command$/, /^remote\..+\.(?:uploadpack|receivepack|vcs)$/,
]

/** A pager assignment that runs `cat`, which writes nothing: `PAGER=cat git log` is how a read is kept from paging, and no other value is taken as harmless. */
const PLAIN_PAGER_ENV_RE = /(?:^|\s)(?:GIT_PAGER|PAGER)=(?:cat|'cat'|"cat")(?=\s|$)/g

/** Environment prefixes that make git run a program (an external diff, pager, editor, ssh or askpass command, a proxy) or take config from the environment, so a `git` segment naming one reconciles. */
const GIT_PROGRAM_ENV_RE = /(?:^|\s)(?:GIT_EXTERNAL_DIFF|GIT_PAGER|PAGER|GIT_EDITOR|GIT_SEQUENCE_EDITOR|GIT_SSH|GIT_SSH_COMMAND|GIT_ASKPASS|GIT_PROXY_COMMAND|GIT_CONFIG_PARAMETERS|GIT_CONFIG_COUNT|GIT_CONFIG_KEY_\d+|GIT_CONFIG_VALUE_\d+)=/

/** The `ext::` transport runs a command for a URL, so any segment naming one reconciles. */
const GIT_EXT_TRANSPORT_RE = /ext::/i

/** True when a `-c <name>=<value>` or `--config-env <name>=<envvar>` value names a key in {@link GIT_PROGRAM_CONFIG_KEYS}. */
function isProgramConfigKey(assignment: string): boolean {
  const eq = assignment.indexOf('=')
  const key = (eq < 0 ? assignment : assignment.slice(0, eq)).toLowerCase()
  if (eq >= 0 && assignment.slice(eq + 1).startsWith('!')) return true
  if (key.startsWith('alias.')) return false
  return GIT_PROGRAM_CONFIG_KEYS.some((re) => re.test(key))
}

/** True when a leading `-c` or `--config-env` option of a `git` invocation sets a program key (see {@link isProgramConfigKey}), so git may run that program while it works. */
function gitRunsProgramByConfig(tokens: readonly string[]): boolean {
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i]!
    let assignment: string | undefined
    if (t === '-c' || t === '--config-env') assignment = tokens[++i]
    else if (t.startsWith('--config-env=')) assignment = t.slice('--config-env='.length)
    else if (GIT_OPTIONS_WITH_VALUE.has(t)) i++
    else if (!t.startsWith('-')) break
    if (assignment !== undefined && isProgramConfigKey(assignment)) return true
  }
  return false
}

/** The shortest `--` abbreviation git reads as `--open-files-in-pager`: `--o` also starts `--only-matching` and `--or`. */
const MIN_PAGER_ABBREVIATION = 4

/** True when the `git grep` arguments `args` (after `grep`, before any `--` pathspec) ask git to open the matched files in a program: `-O`, `-O<cmd>`, a short cluster holding `O`, or `--open-files-in-pager[=<cmd>]` (an editor by default, which can write them). */
function gitGrepOpensPager(args: readonly string[]): boolean {
  const end = args.indexOf('--')
  return (end < 0 ? args : args.slice(0, end)).some((t) => /^-[A-Za-z]*O/.test(t) || optionIs(t, ['--open-files-in-pager'], MIN_PAGER_ABBREVIATION))
}

/** True when a `git` segment makes git run a program it names, so the program may write any file: a command-valued `-c` or env key (see {@link gitRunsProgramByConfig}), an `ext::` transport, or a command option of its subcommand (`--upload-pack`, `--receive-pack` and `--exec`, `-x` on rebase; `-u` on clone and ls-remote). The reconcile for it covers the repository it runs in and its `-C` target. */
function gitRunsCommand(segment: string): boolean {
  const tokens = psTokens(segment.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+)+/, ''))
  if (headOf(tokens) !== 'git') return false
  if (gitRunsProgramByConfig(tokens) || GIT_PROGRAM_ENV_RE.test(segment.replace(PLAIN_PAGER_ENV_RE, ' ')) || GIT_EXT_TRANSPORT_RE.test(segment)) return true
  const sub = gitSubcommand(tokens)
  if (sub === null) return false
  const args = tokens.slice(tokens.indexOf(sub) + 1)
  if (args.some((t) => optionIs(t, ['--upload-pack', '--receive-pack', '--exec'], MIN_LONG_ABBREVIATION))) return true
  // `rebase -x <cmd>` is `--exec`; no other rebase short option starts with `x`.
  if (sub === 'rebase' && args.some((t) => t.startsWith('-x'))) return true
  if (sub === 'grep' && gitGrepOpensPager(args)) return true
  return (sub === 'clone' || sub === 'ls-remote') && args.some((t) => /^-[A-Za-z]+$/.test(t) && t.includes('u'))
}

/** True when the head of `segment` is not a program known only to read, or carries a flag that makes one write. Redirects and substitutions are {@link syntaxMayWrite}'s. */
function headMayWrite(segment: string): boolean {
  const tokens = psTokens(segment.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, ''))
  const head = headOf(tokens)
  if (head === '') return false
  if (WRITE_MARK_RE.test(segment) || WRITE_FLAG_BY_HEAD.get(head)?.test(segment) === true) return true
  if (head === 'git') return gitRunsCommand(segment) || gitVerbMayWrite(tokens)
  if (FILTER_HEADS.has(head) && (scanShellSyntax(segment).redirects.length > 0 || (head === 'uniq' && uniqNamesOutputFile(tokens)))) return true
  return !READ_ONLY_HEADS.has(head)
}

/** True when `uniq` is given a second operand, which it writes (`uniq INPUT OUTPUT`). Any word that does not start with a dash counts, an option's value included, since a wrongly counted word only asks for a sweep. */
function uniqNamesOutputFile(tokens: readonly string[]): boolean {
  return tokens.slice(1).filter((t) => t === '-' || !t.startsWith('-')).length >= 2
}

/** True when the git command in `tokens` (from `git` on) is not one that only reads: a subcommand outside {@link READ_ONLY_GIT}, a `stash` form that can write, or none found. */
function gitVerbMayWrite(tokens: string[]): boolean {
  const sub = gitSubcommand(tokens)
  if (sub === 'stash') return !gitStashReadsOnly(tokens)
  if (sub === 'grep') return gitGrepOpensPager(tokens.slice(tokens.indexOf(sub) + 1))
  return sub === null || !READ_ONLY_GIT.has(sub)
}

/** True when a git segment's target is not simply the run directory's own repository: a `-C`, `--git-dir`, `--work-tree` or environment target, or one the hook cannot resolve. Its words are then names relative to that target (`git -C ../b rm f` removes b's `f`), never files of the run directory. */
function gitAimedElsewhere(target: GitRunTarget, runDir: string): boolean {
  return target.git && (!target.known || target.repos.length !== 1 || target.repos[0] !== path.resolve(runDir))
}

/** Matches `git restore`, which rewrites paths without moving HEAD. */
const GIT_RESTORE_RE = new RegExp(String.raw`${GIT_PREFIX_RE_SRC}restore\b`, 'i')

/** A `git restore` command line, its arguments captured: the shape {@link restoreOptions} and {@link extractGitRestorePathspecs} read, reaching restore past the same prefix as {@link GIT_RESTORE_RE}. */
const GIT_RESTORE_ARGS_RE = new RegExp(String.raw`${GIT_PREFIX_RE_SRC}restore\b(.*)$`, 'i')

/** The options of a `git restore` segment: the tokens before its `--`, so a pathspec after the separator is never read as a flag. */
function restoreOptions(segment: string): string[] {
  const m = GIT_RESTORE_ARGS_RE.exec(segment)
  if (m === null) return []
  const tokens = safeShlexSplit(m[1] ?? '') ?? []
  const dashDash = tokens.indexOf('--')
  return dashDash === -1 ? tokens : tokens.slice(0, dashDash)
}

/** The shortest `--` abbreviation git reads as an option: `--x`. */
const MIN_LONG_ABBREVIATION = 3

/** The shortest `--` abbreviation read as `--staged`: `--s` also starts `--source`, so only `--st` or longer is taken as it. */
const MIN_STAGED_ABBREVIATION = 4

/** True when `token` is one of `flags` as git reads it: the exact spelling, or a `--` abbreviation of at least `minLength` characters that a flag starts with (git accepts `--har` for `--hard`). */
function optionIs(token: string, flags: readonly string[], minLength: number): boolean {
  const name = token.split('=')[0]!
  return flags.some((flag) => name === flag || (name.startsWith('--') && name.length >= minLength && flag.startsWith(name)))
}

/** True when `options` carries `longName` (or an abbreviation of it at least `minLength` long), or a short-option cluster holding `letter` (`-S`, `-SW`). */
function hasRestoreFlag(options: readonly string[], letter: string, longName: string, minLength: number): boolean {
  return options.some((t) => optionIs(t, [longName], minLength) || (/^-[A-Za-z]+$/.test(t) && t.includes(letter)))
}

/** `git restore --staged <file>` only rewrites the index, leaving working-tree content untouched; a worktree flag (`--worktree`, `-W`, or a cluster holding W, or an abbreviation of `--worktree`) makes it rewrite the working tree as well. */
function restoreIsStagedOnly(segment: string): boolean {
  const options = restoreOptions(segment)
  return hasRestoreFlag(options, 'S', '--staged', MIN_STAGED_ABBREVIATION) && !hasRestoreFlag(options, 'W', '--worktree', MIN_LONG_ABBREVIATION)
}

/** The `git stash` subcommands that rewrite the working tree: `pop` and `apply` put changes back, `branch` checks out a branch and applies the stash onto it, and `push` or `save` put files back to their committed content, as a bare `git stash` or one taking only options does. `list`, `show`, `drop`, `clear`, `create` and `store` touch no file. */
const GIT_STASH_REWRITE_SUBCOMMANDS = new Set(['pop', 'apply', 'branch', 'push', 'save'])

/** The directory whose working tree a `git stash` segment rewrites, or null when the segment is not one that rewrites it. Environment assignments ahead of `git` and git's own leading options are skipped, and each `-C <path>` moves the directory as git does, relative to the one before it (an empty path leaves it unchanged). `-h` or `--help` as the first argument after `stash` or its subcommand prints usage and touches nothing. */
function gitStashRewriteDir(segment: string, runDir: string): string | null {
  const tokens = safeShlexSplit(segment)
  if (tokens === null) return null
  let i = skipEnvAssignments(tokens)
  const head = tokens[i]
  if (head === undefined || path.basename(head.replace(/\\/g, '/')).replace(/\.exe$/i, '').toLowerCase() !== 'git') return null
  const leading = skipGitLeadingOptions(tokens, i + 1, runDir)
  const dir = leading.dir
  i = leading.index
  if (tokens[i] !== 'stash') return null
  const rest = tokens.slice(i + 1)
  if (gitStashAsksHelp(rest)) return null
  const sub = rest[0]
  return sub === undefined || sub.startsWith('-') || GIT_STASH_REWRITE_SUBCOMMANDS.has(sub) ? dir : null
}

/** Matches working-tree rewriters whose changed paths are determined by patch contents. */
const PATCH_APPLY_SEGMENT_RE = /^\s*(?:\S*[/\\])?(?:git\s+apply|patch)\b/i

/** Matches patch inspection flags without writes (`--check`, `--stat`, `--dry-run`, etc.). */
const PATCH_APPLY_INSPECT_ONLY_RE = /(?:^|\s)--(?:check|stat|numstat|summary|dry-run)(?:\s|=|$)/i

/** True for a formatter run that rewrites files in place. The file set can come from a glob, a config-driven include list, or `.` -- not parseable from the command line -- so these join the status-sweep fallback rather than growing a second, weaker path-guessing mechanism. */
function isFormatterWriteSegment(segment: string): boolean {
  return /(?:^|\s|[/\\])(?:prettier|eslint)\b/i.test(segment) && /(?:^|\s)--(?:write|fix)(?:\s|$)/i.test(segment)
}


/** True when `token` is the leading command of the segment, allowing for a path prefix (`/usr/bin/sed`). */
function segmentCommandIs(segment: string, name: string): boolean {
  return new RegExp('^\\s*(?:\\S*[/\\\\])?' + name + '(?:\\.exe)?\\b', 'i').test(segment)
}

/** The parts of a `sed` command line that decide which files it edits in place. */
type SedArgv = { inPlace: boolean; scriptGiven: boolean; operands: string[] }

/** Reads `sed` options as GNU getopt does, so a value is never taken for the script or a file. */
function parseSedArgv(args: readonly string[]): SedArgv {
  // 'value' takes the next entry; 'optional' only after `=`; `follow-symlinks` makes `--f` ambiguous.
  const longs = new Map<string, 'flag' | 'value' | 'optional'>([
    ['expression', 'value'],
    ['file', 'value'],
    ['line-length', 'value'],
    ['in-place', 'optional'],
    ['follow-symlinks', 'flag'],
  ])
  const out: SedArgv = { inPlace: false, scriptGiven: false, operands: [] }
  let optionsEnded = false
  for (let i = 0; i < args.length; i++) {
    const t = args[i]!
    if (optionsEnded || t === '-' || !t.startsWith('-')) {
      out.operands.push(t)
    } else if (t === '--') {
      optionsEnded = true
    } else if (t.startsWith('--')) {
      const eq = t.indexOf('=')
      const typed = eq === -1 ? t.slice(2) : t.slice(2, eq)
      const matches = Array.from(longs.keys()).filter((key) => key.startsWith(typed))
      const name = longs.has(typed) || matches.length !== 1 ? typed : matches[0]!
      if (name === 'expression' || name === 'file') out.scriptGiven = true
      if (name === 'in-place') out.inPlace = true
      if (longs.get(name) === 'value' && eq === -1) i++
    } else {
      for (let j = 1; j < t.length; j++) {
        const c = t[j]!
        if (c === 'i') {
          out.inPlace = true
          // BSD takes `-i ''` with a separate empty suffix; GNU reads only an attached suffix.
          if (j === t.length - 1 && args[i + 1] === '') i++
          break
        }
        if (c === 'e' || c === 'f' || c === 'l') {
          if (c !== 'l') out.scriptGiven = true
          // The rest of the token is the value, or the next entry when nothing follows the letter.
          if (j === t.length - 1) i++
          break
        }
      }
    }
  }
  return out
}

/** Files `sed -i` edits in place; `[]` for any other segment. Listed even if sed exits non-zero. */
function extractSedInPlaceFiles(segment: string): string[] {
  if (!segmentCommandIs(segment, 'sed')) return []
  const tokens = safeShlexSplit(segment)
  if (tokens === null) return []
  const argv = parseSedArgv(tokens.slice(1))
  if (!argv.inPlace) return []
  // Without -e or -f the first operand is the script; the operands after it are the files.
  return argv.scriptGiven ? argv.operands : argv.operands.slice(1)
}

/** Files written by `tee [-a] <file>...`, or `[]` when this segment is not a tee. */
function extractTeeFiles(segment: string): string[] {
  if (!segmentCommandIs(segment, 'tee')) return []
  const tokens = safeShlexSplit(segment)
  if (tokens === null) return []
  return tokens.slice(1).filter((t) => t.length > 0 && !t.startsWith('-'))
}

/** Pathspecs named on a `git restore` command line: everything after `--`, or every non-option token once `-s`/`--source`'s separate value is skipped. */
function extractGitRestorePathspecs(cmd: string): string[] {
  const m = GIT_RESTORE_ARGS_RE.exec(cmd)
  if (m === null) return []
  const tokens = safeShlexSplit(m[1] ?? '')
  if (tokens === null) return []
  const dashDash = tokens.indexOf('--')
  if (dashDash !== -1) return tokens.slice(dashDash + 1)
  const specs: string[] = []
  let skipNext = false
  for (const t of tokens) {
    if (skipNext) {
      skipNext = false
      continue
    }
    if (t === '-s' || t === '--source') {
      skipNext = true
      continue
    }
    if (t.startsWith('-')) continue
    specs.push(t)
  }
  return specs
}

/** A git read that ran past the hook's 5 s budget names no files, which would leave the index on the pre-rewrite content with nothing in any log; the worker can sweep the project without that budget, so hand it the project and record that. A git that never started (a spawn error: a missing git, or a working directory that is gone) is unfinished too and gets the request, since a missing git is an unknown answer and the worker, which resolves git on its own, may still sweep; a nonzero exit is git saying this is not a repository, which has nothing to reconcile. */
function reconcileIfGitTimedOut(result: GitResult, gitDir: string, what: string, gitCommand: string): void {
  if (!result.unfinished) return
  const recorded = requestReconcileSafe(gitDir)
  appendWorkerErrorLog(dataDir(), `${new Date().toISOString()} post-bash ${what} in ${gitDir}: ${gitCommand} did not answer in time (${redactSecrets(result.stderr).text.trim().slice(0, 200)}); ${recorded ? 'asked the worker to reconcile the project' : 'could not record a reconcile request, so the index may stay stale until the next index run'}\n`)
}

/** Expand `git restore` pathspecs (which may be `.`, a directory, or a glob) into the concrete tracked files git itself matches, repo-root-relative. */
async function expandGitPathspecs(specs: string[], gitDir: string): Promise<string[]> {
  if (specs.length === 0) return []
  // `-z` names each path as written; without it a non-ASCII name comes back octal-quoted and names no file.
  const listed = await hookGitRead(gitDir, ['ls-files', '-z', '--full-name', '--', ...specs])
  reconcileIfGitTimedOut(listed, gitDir, 'git restore', 'git ls-files')
  if (listed.exitCode !== 0) return []
  const repoRoot = await gitRepoRootOrNull(gitDir)
  if (repoRoot === null) {
    requestReconcileSafe(gitDir)
    return []
  }
  return listed.stdout
    .split('\x00')
    .filter((rel) => rel.length > 0)
    .map((rel) => resolveIndexPath(rel, repoRoot))
}

/** The most paths one status sweep enqueues; past it the worker's reconcile, requested on every sweep, finds the rest of the tracked files. */
export const STATUS_SWEEP_CAP = 2000

/** Every path git currently reports as changed or untracked, plus the source of each rename, absolute. The fallback for rewrites whose file set is not on the command line (stash, patch application, formatter runs). Read with `-z`, which names each path as written: plain porcelain octal-quotes a non-ASCII name and joins a rename as `old -> new`, which a name holding ` -> ` makes ambiguous. Untracked files are listed one by one, since plain porcelain folds a new directory into `dir/`, which names no file the index can take. A file the rewrite put back to its committed content is on no listing at all, so every sweep also asks the worker to reconcile the project. */
async function workingTreeStatusPaths(gitDir: string): Promise<string[]> {
  const status = await hookGitRead(gitDir, ['status', '--porcelain', '-z', '--untracked-files=all'])
  reconcileIfGitTimedOut(status, gitDir, 'status sweep', 'git status')
  const stamp = `${new Date().toISOString()} post-bash status sweep in ${gitDir}`
  if (status.exitCode !== 0) return []
  const recorded = requestReconcileSafe(gitDir)
  const repoRoot = await gitRepoRootOrNull(gitDir)
  if (repoRoot === null) return []
  const entries = parsePorcelainZ(status.stdout)
  // Untracked paths first: the worker's reconcile finds every tracked file this cap leaves out, but it never lists a new untracked file, so the sweep is the only thing that queues one.
  const rels = [...entries.filter((e) => e.untracked === true), ...entries.filter((e) => e.untracked !== true)].flatMap((e) => (e.origPath === undefined ? [e.path] : [e.path, e.origPath]))
  if (!recorded && rels.length <= STATUS_SWEEP_CAP) {
    appendWorkerErrorLog(dataDir(), `${stamp}: could not record a reconcile request, so a file this sweep could not see may stay stale until the next index run\n`)
  }
  if (rels.length > STATUS_SWEEP_CAP) {
    const untrackedDropped = Math.max(0, entries.filter((e) => e.untracked === true).length - STATUS_SWEEP_CAP)
    appendWorkerErrorLog(dataDir(), `${stamp}: git listed ${rels.length} paths, so only the first ${STATUS_SWEEP_CAP} were queued, untracked ones first; ${untrackedDropped > 0 ? `${untrackedDropped} untracked ${untrackedDropped === 1 ? 'file was' : 'files were'} left out, which no reconcile finds, and ` : ''}${recorded ? 'asked the worker to reconcile the project for the rest of the tracked files' : 'could not record a reconcile request, so the index may stay stale until the next index run'}\n`)
  }
  return rels.slice(0, STATUS_SWEEP_CAP).map((rel) => resolveIndexPath(rel, repoRoot))
}

/** Enqueue one rewritten path, filtering the shapes that must never reach the queue: a discard sink, a directory, and anything not actually on disk (a redirect whose target never materialized, or a path parsed out of a command that ran somewhere else). A path under the OS temp dir is refused by enqueueDirtyPathSafe itself, for this detector and the git-mutation one alike. */
function enqueueRewrittenPath(absPath: string): void {
  if (isRewrittenFile(absPath)) enqueueDirtyPathSafe(absPath, { alreadyResolved: true })
}

/** True for a path {@link enqueueRewrittenPath} queues: a file on disk that is no discard sink. */
function isRewrittenFile(absPath: string): boolean {
  if (/(?:^|[/\\])(?:NUL|nul)$/.test(absPath) || absPath.replace(/\\/g, '/').endsWith('/dev/null')) return false
  try {
    return fs.statSync(absPath).isFile()
  } catch {
    return false
  }
}

/** Queue the files among `absPaths` that {@link enqueueRewrittenPath} would queue, in one append: a restore of a whole folder names every tracked file, and an append each costs a queue write and a worker check each. */
function enqueueRewrittenPaths(absPaths: readonly string[]): void {
  const files = absPaths.filter(isRewrittenFile)
  if (files.length > 0) enqueueDirtyPathsSafe(files, { alreadyResolved: true })
}

/** Record a file a shell command wrote as a session edit, so the Stop note and the manifest see it: only a file on disk inside the run folder's project, never one in the OS temp folder or under a build output (`dist/`, `node_modules/`, caches). Best effort: a failed lookup records nothing. */
function recordShellEdit(absPath: string, runDir: string): void {
  try {
    if (!fs.statSync(absPath).isFile() || isUnderSystemTemp(absPath)) return
    const root = findProject(runDir)?.root
    if (root === undefined || !isInsideRoot(absPath, root)) return
    // Judged below the root: the folders above it say where the user keeps the project, not what the file is.
    if (!isNoisePath(`/${path.relative(root, absPath)}`)) recordFileEdit(absPath)
  } catch {
    return
  }
}

/** Options that make `checkout`, `switch` or `reset` discard working-tree changes, or pick hunks to discard (`-p`, `--patch`), which no commit diff lists. */
const WORKTREE_DISCARD_FLAGS: readonly string[] = ['-f', '--force', '--hard', '--merge', '--discard-changes', '-p', '--patch']

/** The `git` subcommands that rewrite working-tree files when they name a path or a discard flag. */
const WORKTREE_GIT_SUBCOMMANDS = new Set(['checkout', 'switch', 'reset'])

/** True when `segment` is a `git` command that may rewrite working-tree files a commit diff cannot list: `restore` unless it is staged-only, and `checkout`, `switch` or `reset` that names a path (`--`, a name on disk under `runDir`, or any name that is not a local branch) or discards changes (`-f`, `--hard`), and `merge --no-commit` or `--squash` and `cherry-pick -n` or `--no-commit`, which leave HEAD in place. Such a command asks for a reconcile whatever its exit code. */
export function gitMayRewriteWorktree(segment: string, runDir: string): boolean {
  const tokens = tokensPastEnvAssignments(segment)
  if (tokens === null || headOf(tokens) !== 'git') return false
  const sub = gitSubcommand(tokens)
  if (sub === 'restore') return !restoreIsStagedOnly(segment)
  const args = sub === null ? [] : tokens.slice(tokens.indexOf(sub) + 1)
  if (sub !== null && SEQUENCER_SUBCOMMANDS.has(sub) && args.some((t) => optionIs(t, SEQUENCER_STOP_FLAGS, MIN_LONG_ABBREVIATION))) return true
  if (sub !== null && SEQUENCER_CONTINUE_SUBCOMMANDS.has(sub) && args.some((t) => optionIs(t, ['--continue'], MIN_LONG_ABBREVIATION))) return true
  if ((sub === 'cherry-pick' || sub === 'revert') && namesSeveralCommits(args)) return true
  if (sub === 'rebase' && rebaseNamesBranch(args)) return true
  if (sub === 'merge' || sub === 'cherry-pick' || sub === 'pull') return noCommitRewritesWorktree(sub, args)
  if (sub === null || !WORKTREE_GIT_SUBCOMMANDS.has(sub)) return false
  if (args.includes('--') || args.some((t) => optionIs(t, WORKTREE_DISCARD_FLAGS, MIN_LONG_ABBREVIATION))) return true
  // A name that is not on disk is either a branch (HEAD moves, and the head-moving diff covers it) or a tracked file deleted from disk, which checkout restores without moving HEAD. Only a local branch is told apart here, from the ref files, so no git process is spawned; any other name reconciles.
  return args.some((t) => !t.startsWith('-') && (fs.existsSync(resolveIndexPath(t, runDir)) || !localBranchExists(runDir, t)))
}

/** The sequencer subcommands whose `--abort`, `--skip` or `--quit` resets the worktree or drops a step with no commit diff to list. */
const SEQUENCER_SUBCOMMANDS = new Set(['merge', 'cherry-pick', 'revert', 'rebase', 'am'])

const SEQUENCER_STOP_FLAGS: readonly string[] = ['--abort', '--skip', '--quit']

/** The sequencer subcommands whose `--continue` finishes a step that HEAD@{1} may not cover: a rebase replays several commits, and the reflog diff sees only the last one. */
const SEQUENCER_CONTINUE_SUBCOMMANDS = new Set(['rebase', 'cherry-pick', 'revert'])

/** True when a cherry-pick or revert names more than one revision, a range (`a..b`, `a...b`, `^x`) or `--stdin`, so it replays commits that HEAD@{1} does not cover. A `-m` value counts as a revision, the cheap direction. */
function namesSeveralCommits(args: readonly string[]): boolean {
  if (args.some((t) => t.includes('..') || t.startsWith('^') || optionIs(t, ['--stdin'], MIN_LONG_ABBREVIATION))) return true
  return args.filter((t) => !t.startsWith('-')).length >= 2
}

/** The options of `git rebase` that take their value as the next argument, so that value is not a positional. */
const REBASE_OPTIONS_WITH_VALUE = new Set(['--onto', '--strategy', '-s', '--strategy-option', '-X', '--exec', '-x'])

/** True when a rebase names a branch, which git checks out before it replays anything: two positionals (`<upstream> <branch>`), or `--root` with one. The reflog diff then misses the files that checkout changed. A value an option takes is never read as a positional; a value missed the other way only over-counts, the cheap direction. */
function rebaseNamesBranch(args: readonly string[]): boolean {
  let positionals = 0
  let root = false
  for (let i = 0; i < args.length; i++) {
    const t = args[i]!
    if (t === '--') {
      positionals += args.length - i - 1
      break
    }
    if (optionIs(t, ['--root'], MIN_LONG_ABBREVIATION)) root = true
    else if (REBASE_OPTIONS_WITH_VALUE.has(t)) i++
    else if (!t.startsWith('-')) positionals++
  }
  return positionals >= 2 || (root && positionals >= 1)
}

/** `merge` or `pull` with `--no-commit` or `--squash`, and `cherry-pick -n` or `--no-commit`, rewrite the worktree and index without moving HEAD, so no head-moving diff lists the files they change. A short-option cluster holding `n` counts too for cherry-pick, the cheap direction. */
function noCommitRewritesWorktree(sub: 'merge' | 'cherry-pick' | 'pull', args: readonly string[]): boolean {
  if (sub !== 'cherry-pick') return args.some((t) => optionIs(t, ['--no-commit', '--squash'], MIN_LONG_ABBREVIATION))
  return args.some((t) => optionIs(t, ['--no-commit'], MIN_LONG_ABBREVIATION) || (/^-[A-Za-z]+$/.test(t) && t.includes('n')))
}

/** True when `name` is a local branch of the repository above `runDir`: a loose ref file, or a line of packed-refs. A `.git` file (a linked worktree) or no repository above `runDir` answers false, so the caller reconciles, the cheap direction. */
function localBranchExists(runDir: string, name: string): boolean {
  if (name === '' || name.includes('..')) return false
  for (let dir = path.resolve(runDir); ; dir = path.dirname(dir)) {
    const gitDir = path.join(dir, '.git')
    if (fs.existsSync(gitDir)) {
      if (!fs.statSync(gitDir).isDirectory()) return false
      if (fs.existsSync(path.join(gitDir, 'refs', 'heads', name))) return true
      const packed = path.join(gitDir, 'packed-refs')
      return fs.existsSync(packed) && fs.readFileSync(packed, 'utf8').split('\n').some((line) => line.endsWith(` refs/heads/${name}`))
    }
    if (path.dirname(dir) === dir) return false
  }
}

/** Where a command's writes land: `runDir`, the directory its leading `cd` leaves the shell in, and `startDir`, where it began. `cdTrusted` is false when that leading `cd` names a directory the text cannot resolve (`cd $X`, `cd -`, `cd ~`): then no write is named, and `startDir` is reconciled instead. */
export interface WriteScope {
  readonly runDir: string
  readonly startDir: string
  readonly cdTrusted: boolean
}

/** The `cd`-family commands that move the directory later writes run in, by name and alias. */
const DIR_CHANGE_HEADS: ReadonlySet<string> = new Set(['cd', 'chdir', 'sl', 'pushd', 'popd', 'pushl', 'popl', 'set-location', 'push-location', 'pop-location'])

/** A directory-change word in command position: after the start, a separator, or a quote or bracket. A quoted `"cd"` in an argument also matches; that only splits the text earlier, which names fewer files and requests more reconciles. */
const DIR_CHANGE_RE = new RegExp(`(?:^|[\\s(){}&|;"'\`])(?:${[...DIR_CHANGE_HEADS].join('|')})(?=[\\s;|&(){}"'\`]|$)`, 'i')

/** Split `cmd` where its text stops resolving against the run directory: at the first top-level segment holding a directory change, since the leading `cd` was consumed before the text got here. Returns the text before that segment, and from it on. */
function splitAtDirChange(cmd: string, shell: ShellKind = 'posix'): { head: string; tail: string } {
  const tops = splitShellSegments(cmd, shell)
  const k = tops.findIndex((segment) => DIR_CHANGE_RE.test(segment))
  if (k < 0) return { head: cmd, tail: '' }
  let at = 0
  for (let i = 0; i < k; i++) at = cmd.indexOf(tops[i]!, at) + tops[i]!.length
  at = cmd.indexOf(tops[k]!, at)
  return { head: cmd.slice(0, at), tail: cmd.slice(at) }
}

/** True when a segment may change a file: a program that may write (see {@link segmentMayWriteFiles}), or any redirect, named target or not. */
export function segmentMayChangeFiles(segment: string): boolean {
  return segmentMayWriteFiles(segment) || scanShellSyntax(segment).redirects.length > 0
}

/** True when the text after a directory change may change a file. A directory-change segment is no write itself, but its redirect or substitution can create one (`cd sub 2> a.txt`), so it is checked for those. */
function tailMayChangeFiles(tail: string, shell: ShellKind = 'posix'): boolean {
  return splitShellSegments(tail, shell).some((segment) => (DIR_CHANGE_HEADS.has(headOf(psTokens(segment))) ? redirectsMayWrite(segment) : segmentMayChangeFiles(segment)))
}

/** The directories to reconcile for the text after a directory change: `runDir` and `startDir`, each directory a concrete `cd`, `pushd`, `Set-Location` or `sl` in it moves to (resolved from the one before), and each repository a `git` segment in it names, resolved from the directory the shell is then in. A target the text cannot resolve (`-`, `~`, a variable) moves nothing here, which `runDir` and `startDir` already cover as far as they go. */
function tailReconcileDirs(tail: string, runDir: string, startDir: string, shell: ShellKind = 'posix'): string[] {
  const dirs = [runDir, startDir]
  let dir = path.resolve(runDir)
  for (const segment of splitShellSegments(tail, shell)) {
    const tokens = psTokens(segment)
    if (DIR_CHANGE_HEADS.has(headOf(tokens))) {
      const target = tokens.slice(1).find((t) => !t.startsWith('-'))
      if (target !== undefined && isConcretePath(target)) {
        dir = path.resolve(dir, target.replace(/\\/g, '/'))
        dirs.push(dir)
      }
      continue
    }
    const run = gitRunTarget(segment, dir)
    if (run.git) dirs.push(...run.repos)
  }
  return dirs
}

/** True when a segment's redirects or substitutions may write a file, named or not: the syntax of a segment whose program is a directory change. */
function redirectsMayWrite(segment: string): boolean {
  return scanShellSyntax(segment).redirects.length > 0 || syntaxMayWrite(segment)
}

/** Where a `git` segment's work tree and repositories are, read from git's own options and environment: each `-C <path>` moves the directory as git does, then `--work-tree` (or `GIT_WORK_TREE`) names the work tree, which defaults to that directory, and `--git-dir` (or `GIT_DIR`) names a repository whose top is its parent when it ends in `.git`; without `--git-dir` git finds the repository from that directory. `repos` lists each repository the segment can change, the work tree first. `known` is false when a value is not a plain path (a variable, glob, `~` or substitution) or the git dir is not a `.git` directory, so the caller reconciles `runDir` as well. A segment that is not git answers `runDir`, known. Backslashes read as separators, so a PowerShell `..\b` names `../b`. */
export interface GitRunTarget {
  worktree: string
  repos: string[]
  known: boolean
  /** True when the segment runs git, behind any wrapper words (`time`, `sudo`, `env`, ...) and assignments. */
  git: boolean
  /** The words from `git` on, wrappers and assignments dropped; empty when the segment is not git. */
  argv: string[]
}

/** A git option value the hook cannot resolve on its own. */
const UNRESOLVED_VALUE_RE = /[$`*?[{~]/

/** The words that run the command after them, with the options of each that take their value as the next word (`nice -n 5`, `sudo -u root`, `env -u NAME`). */
const GIT_WRAPPER_VALUE_FLAGS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['command', new Set<string>()],
  ['builtin', new Set<string>()],
  ['nohup', new Set<string>()],
  ['exec', new Set(['-a'])],
  ['time', new Set(['-f', '-o', '--format', '--output'])],
  ['nice', new Set(['-n', '--adjustment'])],
  ['sudo', new Set(['-u', '-g', '-h', '-p', '-C', '-r', '-t', '-U', '-D', '-R'])],
  ['doas', new Set(['-u', '-C'])],
  ['env', new Set(['-u', '--unset', '-C', '--chdir'])],
])

/** Where a wrapper chain ends: the index of the program it runs, the directory an `env -C` moved it to (null when none), and `opaque` when the chain cannot be read (`env -S`, an unresolved `-C`) or runs nothing (`command -v git`). */
function skipGitWrappers(tokens: readonly string[], from: number, base: string): { at: number; dir: string; opaque: boolean } {
  let i = from
  let dir = base
  for (; i < tokens.length; i++) {
    const word = path.basename(tokens[i]!).replace(/\.exe$/i, '').toLowerCase()
    const valueFlags = GIT_WRAPPER_VALUE_FLAGS.get(word)
    if (valueFlags === undefined) {
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!)) continue
      break
    }
    while (i + 1 < tokens.length && tokens[i + 1]!.startsWith('-')) {
      const flag = tokens[++i]!
      const eq = flag.indexOf('=')
      const name = flag.startsWith('--') && eq > 0 ? flag.slice(0, eq) : flag
      if ((word === 'command' && /^-[vV]/.test(flag)) || (word === 'env' && /^(?:-S|--split-string)/.test(flag))) return { at: i, dir, opaque: true }
      if (word === 'env' && /^(?:-C|--chdir)/.test(flag)) {
        const value = eq > 0 && name !== flag ? flag.slice(eq + 1) : tokens[++i]
        if (value === undefined || UNRESOLVED_VALUE_RE.test(value)) return { at: i, dir, opaque: true }
        dir = path.resolve(dir, value)
      } else if (valueFlags.has(name) && name === flag) i++
    }
  }
  return { at: i, dir, opaque: false }
}

export function gitRunTarget(segment: string, runDir: string): GitRunTarget {
  const base = path.resolve(runDir)
  const unknown: GitRunTarget = { worktree: base, repos: [base], known: false, git: false, argv: [] }
  const tokens = safeShlexSplit(segment.replace(/\\/g, '/'))
  if (tokens === null) return unknown
  let gitDirValue: string | undefined
  let workTreeValue: string | undefined
  const notGit: GitRunTarget = { worktree: base, repos: [base], known: true, git: false, argv: [] }
  const assign = (word: string): void => {
    if (word.startsWith('GIT_DIR=')) gitDirValue = word.slice('GIT_DIR='.length)
    else if (word.startsWith('GIT_WORK_TREE=')) workTreeValue = word.slice('GIT_WORK_TREE='.length)
  }
  let i = 0
  for (; i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!); i++) assign(tokens[i]!)
  const wrapped = skipGitWrappers(tokens, i, base)
  for (let j = i; j < wrapped.at && j < tokens.length; j++) if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[j]!)) assign(tokens[j]!)
  i = wrapped.at
  const isGitWord = (t: string): boolean => path.basename(t).replace(/\.exe$/i, '').toLowerCase() === 'git'
  if (wrapped.opaque) {
    const at = tokens.findIndex((t, k) => k >= i && isGitWord(t))
    return at < 0 ? notGit : { ...unknown, git: true, argv: tokens.slice(at) }
  }
  const program = tokens[i]
  if (program === undefined || !isGitWord(program)) return notGit
  const argv = tokens.slice(i)
  const unknownGit: GitRunTarget = { ...unknown, git: true, argv }
  let dir = wrapped.dir
  for (i++; i < tokens.length && tokens[i]!.startsWith('-'); i++) {
    const t = tokens[i]!
    const eq = t.indexOf('=')
    const name = t.startsWith('--') && eq > 0 ? t.slice(0, eq) : t
    if (t === '-C') {
      const value = tokens[++i]
      if (value === undefined || UNRESOLVED_VALUE_RE.test(value)) return unknownGit
      if (value !== '') dir = path.resolve(dir, value)
    } else if (name === '--git-dir' || name === '--work-tree') {
      const value = eq > 0 && name !== t ? t.slice(eq + 1) : tokens[++i]
      if (value === undefined) return unknownGit
      if (name === '--git-dir') gitDirValue = value
      else workTreeValue = value
    } else if (GIT_OPTIONS_WITH_VALUE.has(t)) i++
  }
  if ([gitDirValue, workTreeValue].some((value) => value !== undefined && UNRESOLVED_VALUE_RE.test(value))) return unknownGit
  const worktree = workTreeValue === undefined ? dir : path.resolve(dir, workTreeValue)
  const repos = [worktree]
  if (gitDirValue === undefined) repos.push(dir)
  else {
    const gitDirPath = path.resolve(dir, gitDirValue)
    if (path.basename(gitDirPath) !== '.git') return { worktree, repos: [...new Set([...repos, base])], known: false, git: true, argv }
    repos.push(path.dirname(gitDirPath))
  }
  return { worktree, repos: [...new Set(repos)], known: true, git: true, argv }
}

/** True when a git segment rewrites files the reflog diff cannot list exactly, so the diff must not run for it and the reconcile covers it: a rebase that names a branch (git checks that branch out before it replays anything), or a merge, pull or cherry-pick that stops before committing (HEAD stays put, so the diff's base is an older move). */
export function reflogDiffMisses(segment: string): boolean {
  if (gitRunsCommand(segment)) return true
  const tokens = tokensPastEnvAssignments(segment)
  if (tokens === null || headOf(tokens) !== 'git') return false
  const sub = gitSubcommand(tokens)
  if (sub === null) return false
  const args = tokens.slice(tokens.indexOf(sub) + 1)
  if (sub === 'rebase') return rebaseNamesBranch(args)
  if (sub === 'merge' || sub === 'pull' || sub === 'cherry-pick') return noCommitRewritesWorktree(sub, args)
  return false
}

/** The files git leaves in its folder while a merge, cherry-pick, revert or rebase waits for the user. */
const GIT_OPERATION_MARKERS = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply'] as const

/** True when one of git's in-progress markers exists in the git folder of `dir` (found through the `.git` file of a linked worktree too), read from disk with no git process. False when no repository folder is found or none of them exists. */
export function gitOperationInProgress(dir: string): boolean {
  const gitDir = repositoryDir(dir)
  if (gitDir === null) return false
  return GIT_OPERATION_MARKERS.some((name) => fs.existsSync(path.join(gitDir, name)))
}

/** The repository a reconcile request for `dir` names: `runDir` itself when `dir` is it (the spelling every existing request uses), else the top-level git reports for `dir` (or `dir`), with forward slashes so one repository has one spelling whichever source named it. */
export async function reconcileRootOf(dir: string, runDir: string): Promise<string> {
  if (path.resolve(dir) === path.resolve(runDir)) return runDir
  return ((await gitRepoRootOrNull(dir)) ?? dir).replace(/\\/g, '/')
}

/** Ask for a reconcile of `dir` unless a request for it already waits, so the passes of one command leave one line per repository. */
export function requestReconcileOnce(dir: string): void {
  if (!reconcileAlreadyPending(dir)) requestReconcileSafe(dir)
}

/** Request the reconciles a head-moving git command needs, one per repository root, and report whether the reflog diff of `runDir` may run. Each segment that ran in `runDir` with a known target is the narrow case the diff lists (unless {@link reflogDiffMisses}); any other segment reconciles every repository it can change. A segment after a directory change ran wherever the cd left the shell, so `runDir` and `startDir` both reconcile. Returns false when no segment ran in `runDir` as a narrow head move. */
export async function reconcileHeadMoves(cmd: string, runDir: string, startDir: string, shell: 'posix' | 'powershell' = 'posix'): Promise<boolean> {
  const { head, tail } = splitAtDirChange(cmd, shell)
  const base = path.resolve(runDir)
  const dirs = new Set<string>()
  if (headMovingSegments(cmd, shell).length >= 2) dirs.add(runDir)
  let narrow = 0
  let exact = true
  for (const segment of headMovingSegments(head, shell)) {
    const target = gitRunTarget(segment, runDir)
    const isNarrow = !target.known || (target.repos.length === 1 && target.repos[0] === base)
    if (!isNarrow) {
      for (const repo of target.repos) dirs.add(repo)
      continue
    }
    if (!target.known) dirs.add(runDir)
    narrow++
    if (reflogDiffMisses(segment)) {
      exact = false
      dirs.add(runDir)
    }
  }
  // A merge, cherry-pick, revert or rebase that stopped on a conflict, or one whose exit code never reached the hook (a `|| git status`, a pipe, a host that sends no code), left HEAD where it was: the reflog diff would name an older move and miss the merged files, so the reconcile covers it.
  if (narrow > 0 && exact && gitOperationInProgress(runDir)) {
    exact = false
    dirs.add(runDir)
  }
  if (headMovingSegments(tail, shell).length > 0) for (const dir of tailReconcileDirs(tail, runDir, startDir, shell)) dirs.add(dir)
  const roots = new Set<string>()
  for (const dir of dirs) roots.add(await reconcileRootOf(dir, runDir))
  for (const root of roots) requestReconcileOnce(root)
  return narrow > 0 && exact
}

/** Enqueue every file rewritten by a working-tree mutation that does NOT move HEAD, so the index does not silently keep serving pre-mutation symbols. The sibling {@link isHeadMovingGitCommand} block covers the reflog-diffable git commands. This covers the rest: `git restore` and `git stash pop|apply` (git, but HEAD never moves, so no reflog base exists) and the plain shell in-place writes that never touch git at all -- `sed -i`, `>`/`>>` redirection, `tee`, `git apply`, `patch`, `prettier --write`, `eslint --fix`. None of these go through Claude Code's Edit tool, so none of them reached `queue/dirty.txt` before. `exitCode` is the command's exit status when the harness reports one, and a non-zero one drops the named files (a failed `sed -i` or `git restore` changed nothing) but keeps the shell-write pass and the sweeps. Paths that ARE on the command line are taken from it; the rest fall back to the working-tree status sweep rather than a second guessing mechanism. Every path resolves against `runDir`, the directory the command ran in, which a stripped `cd sub && ...` prefix moves: there `sed -i ... f`, a redirect into `f` and `git restore f` all name `sub/f`, and resolved from anywhere else each names a file that is not on disk and silently enqueues nothing. */
export async function enqueueNonHeadMovingRewrites(command: string, scope: WriteScope, exitCode?: number | null, shell: ShellKind = 'posix'): Promise<void> {
  const cmd = inlineWrappedShellScripts(command, shell)
  if (!scope.cdTrusted) {
    if (splitShellSegments(cmd, shell).some((segment) => segmentMayChangeFiles(segment)) && !reconcileAlreadyPending(scope.startDir)) requestReconcileSafe(scope.startDir)
    return
  }
  const { runDir } = scope
  const { head, tail } = splitAtDirChange(cmd, shell)
  const atRunDir = (f: string): string => resolveIndexPath(f, runDir)
  const paths: string[] = []
  const edits: string[] = []
  // Each directory whose working tree needs a status sweep: the run directory for a patch or formatter, or wherever `git -C` pointed a stash.
  const sweepDirs = new Set<string>()
  // Segments whose files this pass named or swept, or that another pass owns, which the shell-write pass leaves alone.
  const handled = new Set<string>()
  // Each directory whose repository needs a reconcile: a segment that can rewrite files it does not name, or a command that writes and failed, names the repositories its `git -C` / `--git-dir` / env prefix points at.
  const reconcileDirs = new Set<string>()
  const failed = Boolean(exitCode)
  // The head-moving block ran on the command as typed, so a head move found only inside a `bash -c` script was never given its reflog diff and is left to the reconcile.
  const headMovers = new Set(headMovingSegments(command, shell))
  for (const segment of splitShellSegments(head, shell)) {
    const target = gitRunTarget(segment, runDir)
    let swept = false
    if (PATCH_APPLY_SEGMENT_RE.test(segment) && !PATCH_APPLY_INSPECT_ONLY_RE.test(segment)) { sweepDirs.add(runDir); swept = true }
    if (isFormatterWriteSegment(segment)) { sweepDirs.add(runDir); swept = true }
    const stashDir = gitStashRewriteDir(segment, runDir)
    if (stashDir !== null) { sweepDirs.add(stashDir); swept = true }
    // A named file is queued whatever the exit code: a `sed -i` that fails on one of its files has already edited the others.
    const named: string[] = [...extractSedInPlaceFiles(segment), ...extractTeeFiles(segment)]
    const concrete = named.filter(isConcretePath)
    for (const f of concrete) { paths.push(atRunDir(f)); edits.push(atRunDir(f)) }
    let namesEveryFile = named.length > 0 && concrete.length === named.length
    const restores = GIT_RESTORE_RE.test(segment) && !restoreIsStagedOnly(segment)
    if (GIT_RESTORE_RE.test(segment)) {
      if (!restores) namesEveryFile = true
      else {
        const specs = extractGitRestorePathspecs(segment)
        // A glob, a variable or a `~` names nothing this hook can resolve, so that restore stays unhandled and the reconcile covers it.
        namesEveryFile = target.known && specs.length > 0 && specs.every((spec) => spec === '.' || isConcretePath(spec))
        if (namesEveryFile) {
          paths.push(...(await expandGitPathspecs(specs, target.worktree)))
          // `ls-files` lists only what the index holds, so a file `--source` brought back that the index lacks is found by its literal name instead; `.` names nothing literally.
          for (const spec of specs) if (spec !== '.' && !spec.startsWith(':')) paths.push(resolveIndexPath(spec, target.worktree))
        }
      }
    }
    const writesFiles = swept || named.length > 0 || restores || isHeadMovingGitCommand(segment)
    if (gitMayRewriteWorktree(segment, target.known ? target.worktree : runDir) || (failed && writesFiles) || gitRunsCommand(segment)) {
      for (const repo of target.repos) reconcileDirs.add(repo)
      if (!target.known) reconcileDirs.add(runDir)
    }
    if (swept || namesEveryFile || tokenGoatInvocation(segment) !== null || (isHeadMovingGitCommand(segment) && headMovers.has(segment))) handled.add(segment)
  }
  // Loaded on use: the hook entry's eager set is size-guarded (tests/guards/dist_chunks_deduped.test.ts), and this pass is the part of it that grows with the shells it knows.
  if (tailMayChangeFiles(tail, shell)) for (const dir of tailReconcileDirs(tail, runDir, scope.startDir, shell)) reconcileDirs.add(dir)
  for (const repo of enqueueShellWrites(head, runDir, handled, { written: (absPath) => { enqueueRewrittenPath(absPath); edits.push(absPath) }, removed: enqueueSweptPath }, shell)) reconcileDirs.add(repo)
  const rewritten = [...new Set(paths)]
  // Past the cap the reconcile asked for here finds the files left out.
  if (rewritten.length > STATUS_SWEEP_CAP) reconcileDirs.add(runDir)
  const reconcileRoots = new Set<string>()
  for (const dir of reconcileDirs) reconcileRoots.add(await reconcileRootOf(dir, runDir))
  for (const root of reconcileRoots) requestReconcileOnce(root)
  enqueueRewrittenPaths(rewritten.slice(0, STATUS_SWEEP_CAP))
  // Only the files the command named as written count as the session's edits; a `git restore` or `git checkout` puts back text the model may never have seen, so its paths are queued above and recorded nowhere.
  for (const p of new Set(edits)) recordShellEdit(p, runDir)
  // A sweep also runs after a non-zero exit: a formatter or patch that fails part-way has already written files, and every sweep asks the worker to reconcile the project.
  for (const dir of sweepDirs) enqueueSweptPaths(await workingTreeStatusPaths(dir))
}

/** Enqueue a path the status sweep listed: a file to reindex, or a path that is no longer on disk (deleted, or the source of a rename) so the drain drops its rows. Anything else, such as a submodule directory, names nothing the index holds. */
function enqueueSweptPath(absPath: string): void {
  if (isSweptPath(absPath)) enqueueDirtyPathSafe(absPath, { alreadyResolved: true })
}

/** True for a path the status sweep queues: a file, or a path that is gone. */
function isSweptPath(absPath: string): boolean {
  try {
    return fs.statSync(absPath).isFile()
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    return code === 'ENOENT' || code === 'ENOTDIR'
  }
}

/** Queue the paths among `absPaths` that {@link enqueueSweptPath} would queue, in one append. */
function enqueueSweptPaths(absPaths: readonly string[]): void {
  const kept = absPaths.filter(isSweptPath)
  if (kept.length > 0) enqueueDirtyPathsSafe(kept, { alreadyResolved: true })
}


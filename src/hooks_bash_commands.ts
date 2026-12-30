/** Shell command parsing, git mutation detection, pipeline filtering, and syntax validation. Extracted from hooks_bash.ts to isolate pure shell-command inspection and git working-tree mutation tracking from hook I/O delivery and caching. */

import * as fs from 'node:fs'
import { homedir } from 'node:os'
import * as path from 'node:path'

import { displaySafeText, normalizePath, resolveIndexPath } from './paths.js'
import { shortFingerprint } from './fingerprint.js'
import { runGitAsyncLazy } from './util.js'
import { safeShlexSplit } from './git_porcelain.js'
import type { GitResult } from './util.js'
import {
  detectFromCommand,
  filterByName,
  hasUnquotedOperator,
  hasBareBackgroundOrNewline,
  maskQuotedSpans,
  shlexSplit,
  type ToolFilter,
} from './tool_filters/index.js'
import { isTestRunnerCommand, isBuildCommand } from './hints/lang_patterns.js'
import { RECALL_COMMAND } from './recall_index.js'
import {
  splitShellSegments,
  extractCatFile,
  extractHeadFile,
  extractTailFile,
  extractLineRangeRead,
  extractLineRangeReadsCompound,
  isTscCommand,
  stripLeadingAssignments,
  CHANGES_WHAT_RUNS_NAMES,
} from './bash_extractors.js'
import type { HookEvent } from './hook_registry.js'
import type { WriteScope } from './shell_writes.js'

export const CD_PREFIX_RE = /^(?:cd\s+(?:"[^"]*"|'[^']*'|\S+)[ \t]*(?:&&|;|\r?\n)\s*)+/

// The location heads of a PowerShell line: `cd`, `sl` and `Set-Location`. A `;` or newline head runs in every PowerShell; a `&&` head fails there with or without a wrapper.
export const PWSH_LOCATION_PREFIX_RE = /^(?:(?:cd|sl|Set-Location)\s+(?:"[^"]*"|'[^']*'|\S+)[ \t]*(?:&&|;|\r?\n)\s*)+/i

/** `rawCmd` without its leading PowerShell location head, or `rawCmd` itself when it has none. */
export function stripPwshLocationHead(rawCmd: string): string {
  return rawCmd.replace(PWSH_LOCATION_PREFIX_RE, '').trim() || rawCmd
}

// A value that expands to nothing but itself: bare word characters, or a quote holding no `$`, backtick or backslash. Anything else (`$(cmd)`, `$VAR`, a backtick) can run or read something, so it is not peeled.
const EXPORT_VALUE = String.raw`(?:[\w./:@%+,=-]*|"[^"$\`\\\r\n]*"|'[^'\r\n]*')`
// A name that changes what runs (see CHANGES_WHAT_RUNS) is not a plain export either: `export PATH=/tmp/x; cat f` runs another `cat`.
const EXPORT_NAME = String.raw`(?!(?:${CHANGES_WHAT_RUNS_NAMES})=)[A-Za-z_]\w*`
const EXPORT_PREFIX_RE = new RegExp(String.raw`^(?:export[ \t]+${EXPORT_NAME}=${EXPORT_VALUE}(?:[ \t]+${EXPORT_NAME}=${EXPORT_VALUE})*[ \t]*(?:&&|;|\r?\n)\s*)+`)

/** Strip one or more leading `export NAME=value` statements (several names per statement, `;`, `&&` or a newline between statements) whose values are plain, so `export X=0; token-goat read f` is matched as the `token-goat read f` it runs. A value that substitutes or expands anything is left, and so is the whole command. */
export function stripExportPrefix(cmd: string): string {
  const stripped = cmd.replace(EXPORT_PREFIX_RE, '')
  return stripped.trim() || cmd
}

/** Strip one or more leading `cd <dir>` prefixes so interceptors match the actual command. */
export function stripCdPrefix(cmd: string): string {
  // Handles: `cd /path && CMD`, `cd "path with spaces" && CMD`, `cd 'path'; CMD`, and `cd /path` on its own line above CMD.
  const stripped = cmd.replace(CD_PREFIX_RE, '')
  return stripped.trim() || cmd
}

/** `cmd` inside a subshell group that wraps the whole of it, so `( cat x )` is matched as the `cat x` it runs. Only a group that opens the command and whose own closing paren ends it: `(a) && b`, `( a ); b`, `$( a )` and arithmetic `(( … ))` stay as written. Parens inside quotes do not count toward the balance. */
export function stripSubshellGroup(cmd: string): string {
  const t = cmd.trim()
  if (!t.startsWith('(') || t.startsWith('((') || !t.endsWith(')')) return cmd
  const masked = maskQuotedSpans(t)
  let depth = 0
  for (let i = 0; i < masked.length; i++) {
    if (masked[i] === '(') depth++
    else if (masked[i] === ')' && --depth === 0) return i === masked.length - 1 ? t.slice(1, -1).trim() || cmd : cmd
  }
  return cmd
}

/** `rawCmd` past a subshell group wrapping all of it and past its leading plain exports: where a `cd <dir>` prefix is looked for, by the extractors here and by the pre hook's own check. Both go through this, so the order stripCommandPrefix peels in cannot drift from the order the cd directories are read in. */
export function stripGroupAndExports(rawCmd: string): string {
  return stripExportPrefix(stripSubshellGroup(rawCmd))
}

/** The command the extractors match: `rawCmd` out of a subshell group wrapping all of it, past its plain `export NAME=value` statements and `cd <dir> &&` prefixes and then its leading environment assignments, so `( cd src && FOO=1 cat x )` is read as `cat x`. Whatever runs, or is suggested to run, is built from `rawCmd`, which keeps all three, and a compression opt-out is read from `rawCmd` for the same reason: `TOKEN_GOAT_BASH_COMPRESS=0` is one of the assignments this drops. */
export function stripCommandPrefix(rawCmd: string): string {
  return stripLeadingAssignments(stripExportPrefix(stripCdPrefix(stripGroupAndExports(rawCmd))))
}

/** Drops a trailing 2>&1 or whitespace-preceded 2>/dev/null before the gate reads the command. */
export function stripTrailingStderrRedirect(cmd: string): string {
  const stripped = cmd.replace(/\s*2>&1\s*$/, '').replace(/(?<=\s)2>\s*\/dev\/null\s*$/, '')
  return stripped.trim() || cmd
}

/** Assignment words a command may lead with (`FOO=1 BAR="a b" cmd`). */
const LEADING_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/
/** A first word that names a path, a drive or a script file, so the head is a script and its text stays out. */
const SCRIPT_WORD = /^(?:\.{1,2}[\\/]|[/~]|[a-z]:)|\.(?:sh|ps1|bat|cmd|py|m?js|ts)$/i
const SAFE_HEAD = /^[a-z][a-z-]{1,15}$/
/** Tool names that carry a digit, dot, underscore or plus and so fail SAFE_HEAD; one sorted list. */
const KNOWN_HEADS = new Set('7z c++ clang++ g++ k9s pip3 python3 s3cmd'.split(' '))
/** A head starting with one of these looks like a pasted credential, so it files as other. */
const SECRET_HEAD = /^(?:sk-|gh[pos]|xox|akia|glpat|eyj)/

/** The index past the quote, backtick or `$(` span starting at `at`; an unterminated span runs to the end. */
export function spanEnd(cmd: string, at: number): number {
  const n = cmd.length
  const open = cmd[at]
  if (open === "'") {
    const close = cmd.indexOf("'", at + 1)
    return close < 0 ? n : close + 1
  }
  if (open === '"' || open === '`') {
    let j = at + 1
    while (j < n && cmd[j] !== open) j += cmd[j] === '\\' ? 2 : 1
    return Math.min(j + 1, n)
  }
  let depth = 0
  for (let j = at + 1; j < n; ) {
    const c = cmd[j]
    if (c === '\\') j += 2
    else if (c === "'" || c === '"' || c === '`') j = spanEnd(cmd, j)
    else {
      if (c === '(') depth++
      else if (c === ')' && --depth === 0) return j + 1
      j++
    }
  }
  return n
}

/** Splits on unquoted, unescaped whitespace outside `$(...)` and backticks; a backslash keeps its next char. */
function shellWords(cmd: string): string[] {
  const words: string[] = []
  const n = cmd.length
  for (let i = 0; i < n; ) {
    if (/\s/.test(cmd[i]!)) {
      i++
      continue
    }
    const start = i
    let end = i
    while (i < n && !/\s/.test(cmd[i]!)) {
      const c = cmd[i]
      // A lone trailing backslash escapes nothing and belongs to no word.
      if (c === '\\' && i + 1 >= n) {
        i = n
        break
      }
      if (c === '\\') i += 2
      else if (c === '"' || c === "'" || c === '`' || (c === '$' && cmd[i + 1] === '(')) i = spanEnd(cmd, i)
      else i++
      end = Math.min(i, n)
    }
    if (end > start) words.push(cmd.slice(start, end))
  }
  return words
}

/** What a wrapper skips: `flag` words, `pair` flags and their `value`, one `lead` operand, `NAME=value`. */
interface Wrapper { flag?: RegExp; pair?: RegExp; value: RegExp; lead?: RegExp; assign?: boolean }
const PLAIN_NAME = /^[A-Za-z_][\w-]*$/
const WRAPPERS = new Map<string, Wrapper>([
  ['env', { flag: /^-i$/, pair: /^-u$/, value: PLAIN_NAME, assign: true }],
  ['sudo', { flag: /^-[EHnSbk]$/, pair: /^-u$/, value: PLAIN_NAME }],
  ['time', { flag: /^-p$/, value: PLAIN_NAME }],
  ['command', { flag: /^-p$/, value: PLAIN_NAME }],
  ['nohup', { value: PLAIN_NAME }],
  ['nice', { pair: /^-n$/, value: /^-?\d+$/ }],
  [
    'timeout',
    {
      flag: /^--(?:foreground|preserve-status)$/,
      pair: /^-[ks]$/,
      value: /^\w+$/,
      lead: /^\d+(?:\.\d+)?[smhd]?$/,
    },
  ],
])

/** One word as a head: a bare lowercase tool name (`.exe` dropped), `script` for a path, else `other`. */
function wordHead(first: string): string {
  // A substitution can print any head, so a head word holding one is unknowable.
  if (first.includes('$(') || first.includes('`')) return 'other'
  if (SCRIPT_WORD.test(first)) return 'script'
  const basename = first.slice(Math.max(first.lastIndexOf('/'), first.lastIndexOf('\\')) + 1)
  const head = basename.toLowerCase().replace(/\.exe$/, '')
  if (SECRET_HEAD.test(head)) return 'other'
  return KNOWN_HEADS.has(head) || SAFE_HEAD.test(head) ? head : 'other'
}

/** The head at `words[at]`; a wrapper (two levels at most) is looked through past the words it takes only. */
function headAt(words: string[], at: number, level: number): string {
  const first = words[at]
  if (first === undefined || first === '') return 'other'
  const head = wordHead(first)
  const wrapper = WRAPPERS.get(head)
  if (wrapper === undefined || level >= 2) return head
  let leadDone = wrapper.lead === undefined
  let i = at + 1
  for (; i < words.length; i++) {
    const word = words[i] ?? ''
    if (wrapper.assign === true && LEADING_ASSIGNMENT.test(word) && /^[^=]*=[\w.:,@%+/-]*$/.test(word)) continue
    if (wrapper.flag?.test(word)) continue
    if (wrapper.pair?.test(word)) {
      if (!wrapper.value.test(words[++i] ?? '')) return head
      continue
    }
    if (!leadDone && wrapper.lead?.test(word)) leadDone = true
    else break
  }
  if (!leadDone || i >= words.length) return head
  const tool = headAt(words, i, level + 1)
  return tool === 'other' || tool === 'script' || WRAPPERS.has(tool) ? head : tool
}

/** Lowercase basename of the first word past leading assignments and known wrappers, or `script` / `other`. */
export function commandHead(cmd: string): string {
  const words = shellWords(cmd)
  let index = 0
  while (index < words.length && LEADING_ASSIGNMENT.test(words[index] ?? '')) index++
  return headAt(words, index, 0)
}

export function hasTestRunScopeOrBudget(cmd: string): boolean {
  const hasTimeout = /(?:^|\s)(?:timeout(?:\.exe)?\s+\S+|--(?:test)?timeout(?:=|\s)\S+)/i.test(cmd)
  const hasSelector = /(?:\s::\S+|\s(?:-k|-t|-run|--(?:testNamePattern|last-failed|test|project))(?:=|\s)|\b(?:tests?|spec)\S*\.(?:[cm]?[jt]sx?|py|go|rs)\b|(?:^|\s)\.\/\S+)/i.test(cmd)
  return hasTimeout || hasSelector
}

export function isDirectTestRunnerCommand(cmd: string): boolean {
  return /^(?:pytest|(?:npx\s+)?(?:jest|vitest)|go\s+test|cargo\s+test)\b/i.test(cmd)
}

/** Extracts each `cd <dir>` target from a leading `cd <dir> && cd <dir2> && ...` prefix, in the order stripCdPrefix consumes them. Used to resolve a relative filePath extracted from the remaining command against the directory the shell would actually land in — not this hook's own cwd — before that path is embedded in a suggested follow-up command. */
function extractCdPrefixDirs(rawCmd: string, pwsh = true): string[] {
  // Must stay in step with CD_PREFIX_RE: this names the directories that one consumes, and a prefix stripped there but not extracted here resolves the file against the hook's own cwd instead of the directory the shell actually landed in. A `cd` inside a subshell group wrapping the whole command still moves the directory the rest of the group runs in.
  const grouped = stripGroupAndExports(rawCmd)
  const prefixMatch = grouped.match(CD_PREFIX_RE) ?? (pwsh ? grouped.match(PWSH_LOCATION_PREFIX_RE) : null)
  if (prefixMatch === null) return []
  const dirs: string[] = []
  const segmentPattern = /(?:cd|sl|Set-Location)\s+(?:"([^"]*)"|'([^']*)'|(\S+))[ \t]*(?:&&|;|\r?\n)/gi
  let match: RegExpExecArray | null
  while ((match = segmentPattern.exec(prefixMatch[0])) !== null) {
    const dir = match[1] ?? match[2] ?? (match[3] === undefined ? undefined : expandHomePrefix(match[3]))
    if (dir !== undefined) dirs.push(dir)
  }
  return dirs
}

/** An unquoted `cd` target as the shell reads it: a leading `~` alone or before `/` is the home directory. Only the unquoted word is passed here, since bash takes a quoted `~` literally. `~user` and a variable are left as written: the first names another account's home, which the hook has no portable way to look up, and the second whatever the shell's environment holds when the command runs, which the hook cannot see. */
function expandHomePrefix(word: string): string {
  return word === '~' || word.startsWith('~/') ? path.join(homedir(), word.slice(1)) : word
}

/** Resolves filePath against the directory a stripped `cd DIR && ...` prefix leaves the shell in (each cd resolved in turn — relative ones against the previous directory, starting from cwd — mirroring real shell semantics), so a hint naming filePath is resolvable from the hook's actual cwd rather than silently relative to a directory the model never navigated to. Falls back to filePath unchanged if the prefix can't be parsed into at least one directory. */
export function resolveCdHintPath(rawCmd: string, filePath: string, cwd: string): string {
  if (extractCdPrefixDirs(rawCmd).length === 0) return filePath
  return resolveIndexPath(filePath, cdPrefixCwd(rawCmd, cwd))
}

/** The directory a leading `cd DIR` prefix leaves the shell in, or `cwd` when there is none, with an unquoted leading `~` read as the home directory (see expandHomePrefix). Split out of resolveCdHintPath because a caller building a cache key needs the resolution unconditionally, where one building a path to display wants the original text back when there was no prefix to account for. */
export function cdPrefixCwd(rawCmd: string, cwd: string, pwsh = true): string {
  let dir = cwd
  for (const target of extractCdPrefixDirs(rawCmd, pwsh)) dir = resolveIndexPath(target, dir)
  return dir
}

/** The directory `rawCmd` runs in: where its leading `cd DIR` prefix (also `Set-Location DIR` or `sl DIR` unless `pwsh` is false, as for a Bash call, where `sl` is a program) leaves the shell, else `cwd` as given. A null `cwd` stays null when there is no prefix, so an event that reports no directory keys a command exactly as it always has. */
export function commandRunDir(rawCmd: string, cwd: string | null, pwsh = true): string | null {
  return cwd === null && extractCdPrefixDirs(rawCmd, pwsh).length === 0 ? null : cdPrefixCwd(rawCmd, cwd ?? process.cwd(), pwsh)
}

/** True when every `cd` in the leading prefix of `rawCmd` names a directory the text alone resolves. `cd -`, `cd ~`, `cd $X` and `cd $(...)` leave the run directory unknown, so a write after one cannot be named against it. The test mirrors shell_writes.ts's isConcretePath, which this module cannot import eagerly. */
export function leadingCdTrusted(rawCmd: string): boolean {
  const prefixMatch = stripGroupAndExports(rawCmd).match(CD_PREFIX_RE)
  if (prefixMatch === null) return true
  const segmentPattern = /cd\s+(?:"([^"]*)"|'([^']*)'|(\S+))[ \t]*(?:&&|;|\r?\n)/g
  for (const match of prefixMatch[0].matchAll(segmentPattern)) {
    const dir = match[1] ?? match[2] ?? match[3] ?? ''
    if (dir === '' || dir.startsWith('-') || dir.startsWith('~') || /[$()@*?[\]{}`]/.test(dir)) return false
  }
  return true
}

/** The write scope of `rawCmd` for {@link enqueueNonHeadMovingRewrites}: `runDir` where its leading `cd` leaves the shell, `startDir` where the command began. A leading `cd` to a directory that does not exist fails and leaves the shell in `startDir`, so the scope is untrusted. */
export function writeScopeFor(rawCmd: string, runDir: string, startDir: string): WriteScope {
  return { runDir, startDir, cdTrusted: leadingCdTrusted(rawCmd) && leadingCdTargetsExist(rawCmd, startDir) }
}

/** True when every directory the leading `cd` prefix of `rawCmd` names is an existing directory, each resolved against the one before it from `startCwd`. A missing one fails, so the shell stays where it was and a later write lands there, not where the text resolves it. */
function leadingCdTargetsExist(rawCmd: string, startCwd: string): boolean {
  let dir = startCwd
  for (const target of extractCdPrefixDirs(rawCmd)) {
    dir = resolveIndexPath(target, dir)
    if (!isExistingDirectory(dir)) return false
  }
  return true
}

/** True when `p` names a directory on disk; a path that cannot be stat'ed is not one. */
function isExistingDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

/** The session key a cached Bash result is recorded and looked up under: the command without its output pipeline, scoped to the directory it ran in, so one command run in two directories is two entries. Both hooks build it here, which keeps the post hook's write on exactly the key the pre hook reads. */
export function bashRecallKey(cmd: string, runDir: string | null, env = ''): string {
  const piped = stripOutputPipeline(cmd)
  // The leading assignments are part of the key but never printed: only the digest leaves, so a value that is a secret stays out of every hint.
  const base = env === '' ? piped : `${env}\x01${piped}`
  return shortFingerprint(runDir === null ? base : `${normalizePath(runDir)}\x00${base}`)
}

const ENV_ASSIGNMENT_RE = /(?:^|[\s;&])(?:export[ \t]+)?([A-Za-z_]\w*)=("[^"]*"|'[^']*'|[^\s;&]*)/g

/** What `whole` loses to `rest`: the text before it when `rest` is the end of `whole`, else an empty string. */
function peeledHead(whole: string, rest: string): string {
  return rest !== whole && whole.endsWith(rest) ? whole.slice(0, whole.length - rest.length) : ''
}

/** The variables `stripCommandPrefix` drops from `rawCmd` (its leading `export NAME=value` statements and `NAME=value` words), or an empty string when it drops none: they change what the command does, so the recall key carries them. One `NAME=<digest of value>` per variable, sorted by name with the last value of a name winning, so the order of different variables does not matter and a secret value never appears in clear; words such as `env -u X` that are not assignments follow as written. */
export function leadingEnvAssignments(rawCmd: string): string {
  const grouped = stripSubshellGroup(rawCmd)
  const afterExports = stripExportPrefix(grouped)
  const afterCd = stripCdPrefix(afterExports)
  const afterSecondExports = stripExportPrefix(afterCd)
  const afterAssignments = stripLeadingAssignments(afterSecondExports)
  const heads = [peeledHead(grouped, afterExports), peeledHead(afterCd, afterSecondExports), peeledHead(afterSecondExports, afterAssignments)]
  const values = new Map<string, string>()
  const others: string[] = []
  for (const head of heads) {
    for (const m of head.matchAll(ENV_ASSIGNMENT_RE)) values.set(m[1] ?? '', (m[2] ?? '').replace(/^(["'])(.*)\1$/s, '$2'))
    const rest = head.replace(ENV_ASSIGNMENT_RE, ' ').replace(/\b(?:export)\b|[;&]+/g, ' ').trim().replace(/\s+/g, ' ')
    if (rest !== '') others.push(rest)
  }
  const parts = [...values.keys()].sort().map((variable) => [variable, shortFingerprint(values.get(variable) ?? '')].join('='))
  return [...parts, ...others].join(' ')
}

/** A Bash call as its output is cached: `rawCmd` is the command reported with any `token-goat compress` wrapper unwrapped, `cmd` that command past its subshell group, cd prefix and leading assignments, and `runDir` the directory it ran in, reached from the directory the call started in. The post hook stores a call's output under `cmd` and `runDir`, and the waste report looks a transcript's call up through this same function, so the two agree on every wrapped, cd-prefixed or assignment-prefixed spelling. */
export function resolveBashCall(reported: string, startCwd: string | null, pwsh = false): { rawCmd: string; cmd: string; runDir: string | null; env: string } {
  const rawCmd = unwrapCompressCommand(reported) ?? reported
  const headless = pwsh ? stripPwshLocationHead(rawCmd) : rawCmd
  return { rawCmd, cmd: stripCommandPrefix(headless), runDir: commandRunDir(rawCmd, startCwd, pwsh), env: leadingEnvAssignments(headless) }
}

/** Strips a command's downstream pipeline and trailing redirections, returning the base command. Used to key the bash-output cache so that the same build/test command run with different downstream filters (`| tail -40` vs `| grep ERROR`) or redirects (`2>&1`) shares a single cache entry — mirroring how curl GET commands are keyed on their URL. Splits on the first top-level pipe operator (`|`), ignoring `|` inside single or double quotes and the `||` logical-OR operator, then removes trailing stream redirections (`2>&1`, `>/dev/null`, `2> file`, `&> file`, etc.). */
export function stripOutputPipeline(cmd: string): string {
  return peelTrailingRedirects(cmd.slice(0, firstTopLevelPipe(cmd))).base
}

/** `base` is `command` without its trailing stream redirections (possibly chained), honoring quotes; `quiet` is true when one of them sent stderr to a file or to the null device, so the error text never reached the output. A stream merge (`2>&1`) is not quiet. */
function peelTrailingRedirects(command: string): { base: string; quiet: boolean } {
  let base = command
  let quiet = false
  // Mask quoted content with same-length spaces so the redirect regex cannot match characters inside a string literal (e.g. 'pytest -k "value > 0"'). String length is preserved, so slicing back to newMasked.length is exact.
  let prev: string
  do {
    prev = base
    const masked = base
      .replace(/"((?:[^"\\]|\\.)*)"/g, (_m, inner: string) => '"' + ' '.repeat(inner.length) + '"')
      .replace(/'([^']*)'/g, (_m, inner: string) => "'" + ' '.repeat(inner.length) + "'")
    // Only a stderr redirection or a stream merge leaves the printed output alone; a stdout redirect to a file (`> f`, `>> f`, `&> f`) makes a different command.
    const newMasked = masked.replace(/\s*(?:[0-9]*>&[0-9]+|([2-9]>>?\s*(?:"[^"]*"|'[^']*'|[^\s|]+)))\s*$/, (_m, toFile: string | undefined) => {
      if (toFile !== undefined) quiet = true
      return ''
    })
    if (newMasked.length < masked.length) {
      base = base.slice(0, newMasked.length)
    }
  } while (base !== prev)
  return { base: base.trim(), quiet }
}

/** True when a run of `cmd` sent its stderr to a file or to the null device, so its output holds no error text. */
function hidesStderr(cmd: string): boolean {
  return peelTrailingRedirects(cmd.slice(0, firstTopLevelPipe(cmd))).quiet
}

/** The index of the first top-level pipe operator in `cmd`, ignoring a `|` inside single or double quotes and the `||` logical-OR operator, or `cmd.length` when there is none. */
function firstTopLevelPipe(cmd: string): number {
  let inSingle = false
  let inDouble = false
  let cut = cmd.length
  let backslashes = 0
  let substitutionDepth = 0
  let inBacktick = false
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]
    // Inside single quotes a backslash is a plain character, not an escape.
    if (ch === '\\' && !inSingle) {
      backslashes++
      continue
    }
    // A quote is escaped only when preceded by an odd number of consecutive backslashes (\" is escaped, \\" is a literal backslash then a real quote).
    const escaped = backslashes % 2 === 1
    backslashes = 0
    if (ch === "'" && !inDouble) {
      if (!escaped) inSingle = !inSingle
    } else if (ch === '"' && !inSingle) {
      if (!escaped) inDouble = !inDouble
    } else if (inSingle) {
      continue
    } else if (ch === '`' && !escaped) {
      inBacktick = !inBacktick
    } else if (ch === '$' && cmd[i + 1] === '(' && !escaped) {
      substitutionDepth++
      i++
    } else if (ch === ')' && substitutionDepth > 0) {
      substitutionDepth--
    } else if (ch === '|' && !inDouble && substitutionDepth === 0 && !inBacktick) {
      if (cmd[i + 1] === '|') {
        i++ // skip the `||` logical-OR operator; keep scanning
        continue
      }
      cut = i // first real pipe operator — base command ends here
      break
    }
  }
  return cut
}

// A cache entry keyed on the base command (stripOutputPipeline) or a curl URL is intentionally shared across different downstream pipes/redirects on the same underlying command — see stripOutputPipeline's docstring. But the stored *content* is whatever that one run's pipe produced, so a differently-piped recall (`| jq '.a'` vs `| jq '.b'`) can silently serve the wrong value. Rather than break the intentional sharing (and the tests that pin it), surface the command that actually produced the cached content whenever it differs from the one being run now, so the caller can judge whether the recall still covers what they need.
export function pipelineDivergenceNote(cmd: string, entryCommand: string): string {
  if (entryCommand === cmd) return ''
  const preview = entryCommand.length > 60 ? entryCommand.slice(0, 57).trimEnd() + '...' : entryCommand
  return ' (cached from a differently-piped run, `' + displaySafeText(preview) + '` — verify it covers what you need before trusting it)'
}

type OutputSlice = { kind: 'none' } | { kind: 'head'; n: number } | { kind: 'tail'; n: number } | { kind: 'sed'; from: number; to: number } | { kind: 'unknown' }

/** The line window a command's trailing output pipeline keeps: nothing past the base command is `none`, a lone `head -N`, `tail -N` or `sed -n A,Bp` is that window, and any other pipeline (a grep, a second pipe, an option this does not read) is `unknown`. */
function outputSlice(cmd: string): OutputSlice {
  const pipe = firstTopLevelPipe(cmd)
  if (pipe >= cmd.length) return { kind: 'none' }
  const tail = cmd.slice(pipe + 1).replace(/\s*[0-9]*>&[0-9]+\s*$/, '').trim()
  const head = /^head\s+(?:-n\s*|-)(\d+)$/.exec(tail)
  if (head?.[1] !== undefined) return { kind: 'head', n: Number(head[1]) }
  const last = /^tail\s+(?:-n\s*|-)(\d+)$/.exec(tail)
  if (last?.[1] !== undefined) return { kind: 'tail', n: Number(last[1]) }
  const sed = /^sed\s+-n\s+'?(\d+),(\d+)p'?$/.exec(tail)
  if (sed?.[1] !== undefined && sed[2] !== undefined) return { kind: 'sed', from: Number(sed[1]), to: Number(sed[2]) }
  return { kind: 'unknown' }
}

/** Whether the output cached for `cachedCommand` can contain what `cmd` would print: an unsliced cached run holds every window, a head or sed window holds a window inside it, and a tail holds only the identical tail (its line numbers are unknown). An output pipeline on either side that outputSlice cannot read is treated as not covering, since a recall hint that points at a cache lacking the lines costs more than the re-run it was meant to save. A run whose stderr went to a file or to the null device holds no error text, so it never covers a run that shows stderr; the other order stays covered, since that record holds more. */
export function cachedRunCoversCommand(cachedCommand: string, cmd: string): boolean {
  if (hidesStderr(cachedCommand) && !hidesStderr(cmd)) return false
  const cached = outputSlice(cachedCommand)
  const wanted = outputSlice(cmd)
  if (cached.kind === 'unknown' || wanted.kind === 'unknown') return false
  if (cached.kind === 'none') return true
  if (wanted.kind === 'none') return false
  if (cached.kind === 'tail') return wanted.kind === 'tail' && wanted.n === cached.n
  const cachedFrom = cached.kind === 'head' ? 1 : cached.from
  const cachedTo = cached.kind === 'head' ? cached.n : cached.to
  if (wanted.kind === 'tail') return false
  const wantedFrom = wanted.kind === 'head' ? 1 : wanted.from
  const wantedTo = wanted.kind === 'head' ? wanted.n : wanted.to
  return cachedFrom <= wantedFrom && wantedTo <= cachedTo
}

/** Extract the command string from a Bash tool_input. */
export function extractCommand(event: HookEvent): string | undefined {
  const cmd = event.toolInput['command']
  return typeof cmd === 'string' && cmd.trim() !== '' ? cmd.trim() : undefined
}

/** Matches git subcommands that can move HEAD and rewrite working-tree file content. */
/** The leading `NAME=value` words a git command may carry (`FOO=1 BAR="x y" git ...`), the shape skipEnvAssignments reads on tokens. The git patterns take it as a prefix: stripCommandPrefix declines to peel an assignment that changes what runs (`PATH=`, `LD_*`), and such a command still runs git. A value's first character picks its one alternative (quote group, unclosed quote, bare), so an assignment parses one way and a non-matching command costs linear time. */
const LEADING_ENV_ASSIGNMENTS = String.raw`(?:[A-Za-z_]\w*=(?:(?:"[^"]*"|'[^']*'|"(?![^"]*")|'(?![^']*')|[^\s"'])\S*)?\s+)*`
/** A git option's value, bare or quoted; its first character picks its one alternative, as for an assignment's value, so a quoted value has one parse. */
const GIT_OPTION_VALUE = String.raw`(?:"[^"]*"|'[^']*'|"(?![^"]*")|'(?![^']*')|[^\s"'])\S*`
/** The text before a git subcommand: leading `NAME=value` assignments, then git's global options (`-C <path>`, `-c <name>=<value>`, `--git-dir`, `--work-tree`, other flags), values bare or quoted, so `git -C ../b checkout other` and `GIT_DIR=... git checkout other` read as the checkout they run. Exported for the git patterns in shell_writes.ts. */
export const GIT_PREFIX_RE_SRC = String.raw`^\s*${LEADING_ENV_ASSIGNMENTS}git(?:\s+(?:-[Cc]\s+${GIT_OPTION_VALUE}|--git-dir(?:=|\s+)${GIT_OPTION_VALUE}|--work-tree(?:=|\s+)${GIT_OPTION_VALUE}|--(?!(?:git-dir|work-tree)(?:=|\s))[A-Za-z][\w-]*|-(?![Cc]\s)[A-Za-z][\w-]*))*\s+`
const HEAD_MOVING_GIT_RE = new RegExp(`${GIT_PREFIX_RE_SRC}(?:checkout|switch|pull|merge|rebase|reset|cherry-pick|stash\\s+branch)(?![\\w-])`, 'i')
const PATH_SCOPED_CHECKOUT_RE = new RegExp(`${GIT_PREFIX_RE_SRC}checkout\\s+(?:\\S.*?\\s)?--\\s+\\S`, 'i')

export function isHeadMovingGitCommand(cmd: string): boolean {
  if (!HEAD_MOVING_GIT_RE.test(cmd)) return false
  if (PATH_SCOPED_CHECKOUT_RE.test(cmd)) return false
  return true
}

/** The shell a Bash-hook call's command runs in: PowerShell for the PowerShell tool and, on Windows, Codex and Copilot CLI (whose bridges name the tool Bash); POSIX otherwise. */
export function shellOfEvent(event: { raw: Record<string, unknown> }): 'posix' | 'powershell' {
  const harness = event.raw['_tg_harness']
  const ps = /^powershell$/i.test(String(event.raw['tool_name'])) || (process.platform === 'win32' && (harness === 'codex' || harness === 'copilot_cli'))
  return ps ? 'powershell' : 'posix'
}

/** The segments of a compound command that are head-moving git commands, so `echo hi && git checkout other` is judged by its checkout segment as a bare `git checkout other` is. */
export function headMovingSegments(cmd: string, shell: 'posix' | 'powershell' = 'posix'): string[] {
  return splitShellSegments(cmd, shell).filter((segment) => isHeadMovingGitCommand(segment))
}

/** Subcommands where ORIG_HEAD survives multi-step operations (merge/rebase/pull). */
export const ORIG_HEAD_ELIGIBLE_GIT_RE = new RegExp(`${GIT_PREFIX_RE_SRC}(?:pull|merge|rebase)\\b`, 'i')

/** Matches the HEAD reflog message a real merge/rebase/pull leaves behind. */
export const ORIG_HEAD_REFLOG_MSG_RE = /^(merge\s|rebase\s\(|pull\s)/i

/** A git read run in `gitDir` under the hook's 5 s budget, off the event loop so a resident hook server keeps answering other callers while git runs. */
export function hookGitRead(gitDir: string, args: string[]): Promise<GitResult> {
  return runGitAsyncLazy(args, { cwd: gitDir, timeoutMs: 5000 })
}

/** The repository top-level for `gitDir`, or null when git could not name one (not a repository, or the read failed or timed out), so a caller that must not guess can tell that apart from a root that is `gitDir` itself. `git diff`/`status --porcelain`/`ls-files --full-name` all report paths relative to this, never to the invoking directory, so a monorepo subpackage cwd must not be used as the resolution base. */
export async function gitRepoRootOrNull(gitDir: string): Promise<string | null> {
  const toplevel = await hookGitRead(gitDir, ['rev-parse', '--show-toplevel'])
  return toplevel.exitCode === 0 && toplevel.stdout.trim() !== '' ? toplevel.stdout.trim() : null
}

/** Enqueue every file rewritten by a working-tree mutation that does NOT move HEAD (`git restore`, `git stash pop|apply`, the plain shell in-place writes, the formatters), so the index does not keep serving pre-mutation symbols. Loaded on use: the hook entry's eager set is size-guarded (tests/guards/dist_chunks_deduped.test.ts). See shell_writes.ts. */
export async function enqueueNonHeadMovingRewrites(cmd: string, scope: WriteScope, exitCode?: number | null, shell: 'posix' | 'powershell' = 'posix'): Promise<void> {
  await (await import('./shell_writes.js')).enqueueNonHeadMovingRewrites(cmd, scope, exitCode, shell)
}

/** Request the reconciles a head-moving git command needs, one per repository root, and report whether the reflog diff of `runDir` may stand in for it. Loaded on use, like {@link enqueueNonHeadMovingRewrites}. See shell_writes.ts. */
export async function reconcileHeadMoves(cmd: string, runDir: string, startDir: string, shell: 'posix' | 'powershell' = 'posix'): Promise<boolean> {
  return (await import('./shell_writes.js')).reconcileHeadMoves(cmd, runDir, startDir, shell)
}

export const PIPELINE_PASSTHROUGH_HEADS = new Set(['head', 'tail', 'cat', 'tee', 'less', 'more'])

const CI_FILTER_NAMES = /^(?:generic-ci|jest|vitest|node-test|pytest|go_test|cargo_test|cargo|go|make|cmake|gradle|maven|dotnet|turbo|nx|lerna|webpack|eslint|ruff|clippy|flake8|mypy|prettier|tsc)$/

function isCiBuildTestSegment(cleaned: string, cwd: string | null): boolean {
  if (isTestRunnerCommand(cleaned) || isBuildCommand(cleaned) || isTscCommand(cleaned)) return true
  if (/^\s*(npm|pnpm|yarn|bun)\s+(run\s+)?(test|build|lint|typecheck|check|ci|guards)\b/i.test(cleaned)) return true
  if (/^\s*(cargo|go|dotnet|make|gradle|mvn|pytest|vitest|jest|eslint|ruff)\b/i.test(cleaned)) return true
  const detected = detectFromCommand(cleaned, cwd ?? undefined)
  if (detected !== null && CI_FILTER_NAMES.test(detected.filter.name)) return true
  return false
}

// limit: quoted producer side fails closed revisit-when: a real head pipeline needs quotes limit: head -n above 1000 lines still elides revisit-when: a reported head -n over 1000 is elided
const HEAD_BOUNDED_MAX_LINES = 1000

/** Lines a final `| head -n N` stage lets through, up to the limit (-n N, -N, --lines=N); else null. A grep or rg producer may hold closed quotes with no `$`, backtick or backslash in them; any other quoted producer gives null. */
export function headBoundedPipelineLines(cmd: string): number | null {
  const bare = cmd.replace(/ 2>(?:&1|\/dev\/null)(?= |$)/g, '')
  // A closed quote holding no `$`, backtick or backslash is masked to one plain letter so a pipe inside it is not a pipe; it is allowed only for grep and rg.
  let masked = ''
  for (let i = 0; i < bare.length; i++) {
    const ch = bare.charAt(i)
    if (ch !== "'" && ch !== '"') {
      masked += ch
      continue
    }
    const close = bare.indexOf(ch, i + 1)
    if (close === -1 || /[$`\\\n\r]/.test(bare.slice(i + 1, close))) return null
    masked += 'q'
    i = close
  }
  if (masked !== bare && !/^\s*(?:grep|rg)\s/.test(bare)) return null
  const match = /^[^|&;<>()$`'"\\\n\r#]*\|\s*head\s+(?:-n\s*|--lines=|-)([1-9][0-9]*)\s*$/.exec(masked)
  if (match === null) return null
  const lines = Number(match[1])
  return lines <= HEAD_BOUNDED_MAX_LINES ? lines : null
}

export function pipelineShapeFilter(cmd: string, cwd: string | null): { filter: ToolFilter; argv: string[] } | null {
  if (hasUnquotedOperator(cmd, ['&&', '||', ';'])) {
    // For compound command chains (e.g. `npm run build && npm run typecheck`), route recognized build/test/lint commands to generic-ci.
    const forSplit = cmd.replace(/\s2>(?:&1|\/dev\/null)/g, '')
    if (hasBareBackgroundOrNewline(forSplit)) return null
    const segments = splitShellSegments(forSplit)
    if (segments.length >= 2) {
      let recognizedCiCount = 0
      for (const segment of segments) {
        const cleaned = stripOutputPipeline(segment.trim())
        if (cleaned.length === 0) continue
        if (isCiBuildTestSegment(cleaned, cwd)) {
          recognizedCiCount++
        }
      }
      if (recognizedCiCount > 0) {
        const ci = filterByName('generic-ci')
        // A chain of several commands has no single argv to speak for it, so this branch keeps the empty one the caller used to pass unconditionally. generic-ci reads none.
        return ci === null ? null : { filter: ci, argv: [] }
      }
    }
    return null
  }
  // splitShellSegments breaks on a bare `&`, so an fd duplication shears mid-token: `npx vitest run 2>&1 | tail -40` would arrive as ['npx vitest run 2>', '1', 'tail -40'] and the `1` remnant would read as an unknown stage, falling the single most common test-run spelling back to generic. Strip the redirect first, exactly as extractLineRangeReadsCompound already does for the same splitter. Only the segment walk uses this: stripOutputPipeline below parses the unsplit command and removes trailing redirections itself.
  const forSplit = cmd.replace(/\s2>(?:&1|\/dev\/null)/g, '')
  // The line above checks three separators; splitShellSegments recognizes five, and the two it adds are a bare `&` and a newline. That gap let `a | head -20\nb` past the mixture guard while the splitter still saw the trailing command as a pass-through stage, so the first command's family filter ran over a second, unrelated command's bytes -- the exact over-collapse this function exists to refuse, and invisible because dropping the wanted lines improves the ratio. The check is asked about the same string the splitter parses, after the redirect strip rather than before it, so a legitimate `2>&1` is not read as the bare `&` it contains.
  if (hasBareBackgroundOrNewline(forSplit)) return null
  const segments = splitShellSegments(forSplit)
  if (segments.length < 2) return null
  for (const segment of segments.slice(1)) {
    const head = safeShlexSplit(segment)?.[0]
    if (head === undefined) return null
    // Compare on the bare binary name so an absolute or ./-relative spelling of `head` still reads as a pass-through.
    if (!PIPELINE_PASSTHROUGH_HEADS.has(head.replace(/^.*[/\\]/, ''))) return null
  }
  // The first stage with its trailing redirections removed. detectFromCommand refuses anything carrying an unquoted operator, so it has to be asked about that stage alone rather than the whole pipeline.
  const detected = detectFromCommand(stripOutputPipeline(cmd), cwd ?? undefined)
  // The argv travels with the filter rather than being recomputed (or, as it was, dropped for an empty array at the call site). Every argv-reading behaviour in every filter was dead on this path: grep's single-file attribution saw no file to attribute to, so `rg -n pat one-file.ts | cat` reported "0 file(s)" and discarded all 38 matching lines, and grep's files-only/count-only passthrough, its match-window clipping, and the subcommand and target extraction in the cargo/gh/make filters were all reading an empty argv too. This is the same drift dispatchArgv exists to prevent one layer up, so the value is carried, never re-derived.
  return detected === null ? null : { filter: detected.filter, argv: detected.argv }
}

/** The words of the first pipeline stage of `cmd` when that stage is a `token-goat bash-output|web-output|mcp-output` recall, whatever its flags, otherwise null. `tg` counts as `token-goat`: package.json installs both names for the same program. */
function recallStageTokens(cmd: string): string[] | null {
  const forSplit = cmd.replace(/\s2>(?:&1|\/dev\/null)/g, '')
  if (hasBareBackgroundOrNewline(forSplit)) return null
  const first = splitShellSegments(forSplit)[0]
  if (first === undefined) return null
  const args = tokenGoatInvocation(stripOutputPipeline(first))
  if (args === null) return null
  return Object.values(RECALL_COMMAND).includes(args[0] ?? '') ? ['token-goat', ...args] : null
}

/** The arguments after the program when `segment` launches token-goat itself, otherwise null: bare `token-goat` or `tg`, `node`/`node.exe` running a script whose basename is token-goat.mjs or token-goat.core.mjs (the form this repo's dogfood protocol prescribes), or `npx [-y|--yes] token-goat[@version]`. Any other node script is not token-goat. */
export function tokenGoatInvocation(segment: string): string[] | null {
  const tokens = safeShlexSplit(segment)
  if (tokens === null || tokens.length === 0) return null
  const base = (t: string): string => t.replace(/^.*[/\\]/, '').replace(/\.exe$/i, '').toLowerCase()
  const head = base(tokens[0] ?? '')
  if (head === 'token-goat' || head === 'tg') return tokens.slice(1)
  if (head === 'node') {
    const script = tokens[1]
    return script !== undefined && /(?:^|[/\\:])token-goat(?:\.core)?\.mjs$/i.test(script) ? tokens.slice(2) : null
  }
  if (head === 'npx') {
    let i = 1
    while (tokens[i] === '-y' || tokens[i] === '--yes') i++
    return /^token-goat(?:@\S+)?$/.test(tokens[i] ?? '') ? tokens.slice(i + 1) : null
  }
  return null
}

/** True when the first pipeline stage of `cmd` launches token-goat itself (bare, `tg`, the node bundle or npx), so its output is already the narrow form and no generic pass should rewrite or clip it. */
export function isTokenGoatOwnCommand(cmd: string): boolean {
  const forSplit = cmd.replace(/\s2>(?:&1|\/dev\/null)/g, '')
  if (hasBareBackgroundOrNewline(forSplit)) return false
  const segments = splitShellSegments(forSplit)
  const first = segments[0]
  if (first === undefined) return false
  if (tokenGoatInvocation(stripOutputPipeline(first)) !== null) return true
  // One own segment among only plain companions (`cd d && token-goat read f`) is still our own command; any other neighbour is compressed as before.
  const plain = (s: string): boolean => !/[>`$]/.test(s) && /^\s*(?:(?:date|echo|cd|pwd|true)(?:\s|$)|[A-Za-z_]\w*=\S*\s*$)/.test(s)
  return segments.some((s) => tokenGoatInvocation(stripOutputPipeline(s)) !== null) && segments.every((s) => plain(s) || tokenGoatInvocation(stripOutputPipeline(s)) !== null)
}

/** True when the first pipeline stage of `cmd` recalls a cached output, with or without `--full`, `--grep`, `--section`, `--head` or `--tail`. What it prints is text the model asked to have back, so withholding any of it behind a recall pointer names the very id the model just recalled and the text never arrives. */
export function isRecallCommand(cmd: string): boolean {
  return recallStageTokens(cmd) !== null
}

/** True when the first pipeline stage of `cmd` is a `token-goat bash-output|web-output|mcp-output <id> --full` recall. That command's output is already the model's own earlier full delivery, so it must never be recompressed into a new, smaller pointer -- e.g. `token-goat bash-output <id> --full | head -300` capping a 16,959-byte recall down to a fresh 7,468-byte one. */
export function isFullRecallCommand(cmd: string): boolean {
  return recallStageTokens(cmd)?.includes('--full') === true
}

/** The file read by a pure file read, or null when `cmd` is not one. */
export function pureFileReadPath(cmd: string, shell?: string): string | null {
  const single = extractCatFile(cmd, shell)?.filePath ?? extractHeadFile(cmd)?.filePath ?? extractTailFile(cmd)?.filePath ?? extractLineRangeRead(cmd)?.filePath
  if (single !== undefined) return single
  return singleFileCompoundReadPath(cmd)
}

/** The one file a compound read covers, or null when it covers none or several. Paging a file is normally written as several ranges of it in one command with an `echo` between them, which is one read of one file however many segments it takes; a command touching two files has no single per-file record to be filed under, and merging them under either would let a read of one answer for the other. */
function singleFileCompoundReadPath(cmd: string): string | null {
  const reads = extractLineRangeReadsCompound(cmd)
  if (reads === null || reads.length !== 1) return null
  return reads[0]?.filePath ?? null
}

/** The file line number each delivered line carries, or null when the command alone does not say. */
export function deliveredLineNumbers(cmd: string, lineCount: number, shell?: string): Array<number | null> | null {
  const ranged = extractLineRangeRead(cmd)
  if (ranged !== null) {
    const nums: number[] = []
    // A typed end line past the output (`sed -n '50,999999999p'`) must not cost one number per typed line: no more rows are read than the output has.
    for (const [lo, hi] of ranged.ranges) for (let n = lo; n <= hi && nums.length < lineCount; n++) nums.push(n)
    if (nums.length === 0) return null
    while (nums.length < lineCount) nums.push((nums[nums.length - 1] ?? 0) + 1)
    return nums
  }
  if (extractCatFile(cmd, shell) !== null || extractHeadFile(cmd) !== null) return Array.from({ length: lineCount }, (_, i) => i + 1)
  // A compound read interleaves its ranges with whatever the segments between them printed, and an `echo` can emit any number of lines, so no row can be tied to a file line with certainty. The notice falls back to a count, and the search, which is on text alone, is unaffected.
  if (singleFileCompoundReadPath(cmd) !== null) return Array.from({ length: lineCount }, () => null)
  return null
}

const WHOLE_FILE_DUMP_RE = /^(?:(?:cat|type|Get-Content|gc)|(?:head|tail)[ \t]+-n[ \t]+\d+)[ \t]+(?:"([A-Za-z0-9._\-/\\:+@ ]+)"|'([A-Za-z0-9._\-/\\:+@ ]+)'|([A-Za-z0-9._\-/\\:+@]+))(?:[ \t]+2>(?:&1|\/dev\/null))?[ \t]*$/i

/** True when `cmd` has the shape of a bare whole-file dump AND names the file {@link pureFileReadPath} already extracted from it. */
export function isWholeFileDump(cmd: string, extractedPath: string, shell?: string): boolean {
  const m = WHOLE_FILE_DUMP_RE.exec(cmd)
  if (shell === 'posix' && /^(?:type|gc)[ \t]/i.test(cmd)) return false
  if (m === null) return false
  const shaped = m[1] ?? m[2] ?? m[3]
  return shaped !== undefined && shaped === extractedPath
}

/** Unwrap a `token-goat compress -c "<cmd>"` wrapper command to find the underlying command being executed. Used by the post-hook to key the bash output cache on the original command — identical to the hash the pre-hook computed before the rewrite. Returns null for any non-wrapper command. */
export function unwrapCompressCommand(executed: string): string | null {
  const t = executed.trim()
  // The leading `cd DIR &&` run stays outside the wrapper, so it goes back in front of the command the wrapper ran.
  const head = (t.match(CD_PREFIX_RE) ?? t.match(PWSH_LOCATION_PREFIX_RE))?.[0] ?? ''
  const wrapper = t.slice(head.length)
  if (!/^(?:token-goat|tg)\s+compress\b/.test(wrapper)) return null
  let argv: string[]
  try {
    argv = shlexSplit(wrapper)
  } catch {
    return null
  }
  for (let i = 0; i + 1 < argv.length; i++) {
    const tok = argv[i]
    const next = argv[i + 1]
    if (tok === '-c' || tok === '--cmd') return next === undefined ? null : head + next
    if (tok === '--cmd-b64') {
      try {
        return head + Buffer.from(next ?? '', 'base64').toString('utf8')
      } catch {
        return null
      }
    }
  }
  return null
}

/** Detect unbalanced shell quoting or unterminated heredocs in a bash command. Returns a human-readable reason string if a clear syntax error is found, or null if the command appears syntactically valid. Conservative approach: only flags unambiguous errors. Better to miss a false negative (let a broken command run and fail naturally) than to false-positive on valid constructs like `git commit -m "don't do that"` (single quote in double quotes). */
export function detectUnbalancedShellSyntax(cmd: string): string | null {
  let inSingle = false
  let inDouble = false
  let i = 0
  // Open groups: 'dq' is a `$(` begun inside double quotes, which resumes them at its `)`
  const substStack: Array<'dq' | 'paren' | 'case'> = []

  // State machine: track whether we're inside single or double quotes
  while (i < cmd.length) {
    const ch = cmd[i]

    if (inSingle) {
      // Inside single quotes: only ' can toggle the state (no escaping possible)
      if (ch === "'") {
        inSingle = false
      }
      i++
      continue
    }

    if (inDouble) {
      // Inside double quotes: " toggles unless it's escaped with \
      if (ch === '\\' && i + 1 < cmd.length) {
        // Skip the next character (it's escaped)
        i += 2
        continue
      }
      // A `$(` inside double quotes starts a substitution whose body is shell text, with its own quotes
      if (ch === '$' && cmd[i + 1] === '(' && cmd[i + 2] !== '(') {
        substStack.push('dq')
        inDouble = false
        i += 2
        continue
      }
      if (ch === '"') {
        inDouble = false
      }
      i++
      continue
    }

    // Bare code (outside quotes)

    // Backslash-escapes the next character (real bash semantics outside a string): a `\"` or `\'` here is a literal character, not a quote open — skip both without toggling any quote state.
    if (ch === '\\' && i + 1 < cmd.length) {
      i += 2
      continue
    }

    // Arithmetic expansion `$(( ... ))`: skip the whole span as opaque (tracking nested parens) so a shift operator like `<<`/`>>` inside it is never mistaken for a heredoc redirect.
    if (ch === '$' && cmd[i + 1] === '(' && cmd[i + 2] === '(') {
      let depth = 2
      let j = i + 3
      while (j < cmd.length && depth > 0) {
        if (cmd[j] === '(') depth++
        else if (cmd[j] === ')') depth--
        j++
      }
      i = j
      continue
    }

    // `case ... in` opens a clause list that `esac` closes, and inside it a `)` ends a pattern rather than the group around it. Only a keyword in command position counts, so `echo case` is an argument.
    const atCommandStart = (): boolean => {
      let j = i - 1
      while (j >= 0 && (cmd[j] === ' ' || cmd[j] === '\t')) j--
      return j < 0 || '(;&|\n{'.includes(cmd[j] ?? '')
    }
    const wordAt = (kw: string): boolean => cmd.startsWith(kw, i) && !/\w/.test(cmd[i - 1] ?? '') && !/\w/.test(cmd[i + kw.length] ?? '')
    if (wordAt('case') && atCommandStart()) {
      substStack.push('case')
      i += 4
      continue
    }
    if (wordAt('esac') && atCommandStart() && substStack[substStack.length - 1] === 'case') {
      substStack.pop()
      i += 4
      continue
    }

    // `$(` and `(` open a group; each `)` closes the innermost, resuming double quotes when it is a 'dq' one
    if (ch === '$' && cmd[i + 1] === '(') {
      substStack.push('paren')
      i += 2
      continue
    }
    if (ch === '(') {
      substStack.push('paren')
      i++
      continue
    }
    if (ch === ')') {
      if (substStack[substStack.length - 1] === 'case') {
        i++
        continue
      }
      if (substStack.pop() === 'dq') inDouble = true
      i++
      continue
    }

    // ANSI-C quoting `$'...'`: unlike a plain `'...'` string, a backslash here escapes the next character, so `$'it\'s'` is one complete string, not an opening quote followed by stray text. Reading it with the plain-single-quote rule below closed the string at the escaped apostrophe, left the real closing quote to open a second string that never closed, and reported "an unclosed single quote" on a command that was perfectly valid -- telling the model to abandon it for the Write tool. Skipped as one opaque span, like `$(( ... ))` above.
    if (ch === '$' && cmd[i + 1] === "'") {
      let j = i + 2
      let closed = false
      while (j < cmd.length) {
        if (cmd[j] === '\\') {
          j += 2
          continue
        }
        if (cmd[j] === "'") {
          j++
          closed = true
          break
        }
        j++
      }
      // A `$'` that never closes is still a genuinely unclosed single quote, and is reported as one rather than silently swallowed.
      if (!closed) {
        inSingle = true
        break
      }
      i = j
      continue
    }

    // A `#` that starts a word (preceded by whitespace, or at the very start of the command) opens a real shell comment running to end of line — quote-like characters in it (e.g. an apostrophe in "don't") are literal text, not shell syntax.
    if (ch === '#' && (i === 0 || /[\s;&|(]/.test(cmd[i - 1] ?? ''))) {
      const nl = cmd.indexOf('\n', i)
      i = nl === -1 ? cmd.length : nl + 1
      continue
    }

    if (ch === "'") {
      inSingle = true
      i++
      continue
    }

    if (ch === '"') {
      inDouble = true
      i++
      continue
    }

    // Check for heredoc syntax: <<[-~]?WORD or <<[-~]?'WORD' or <<[-~]?"WORD"
    if (ch === '<' && i + 1 < cmd.length && cmd[i + 1] === '<') {
      // Check for here-string (<<<) and skip it as bare code
      if (i + 2 < cmd.length && cmd[i + 2] === '<') {
        i += 3
        continue
      }
      let j = i + 2
      // Optional - or ~ modifier for indented heredoc
      let hasIndentModifier = false
      if (j < cmd.length && (cmd[j] === '-' || cmd[j] === '~')) {
        hasIndentModifier = true
        j++
      }
      // Skip whitespace
      while (j < cmd.length && cmd[j] === ' ') {
        j++
      }
      if (j < cmd.length) {
        // Check for optional quotes around the delimiter
        let delimStart = j
        if (cmd[j] === '"' || cmd[j] === "'") {
          delimStart = j + 1
          // Find closing quote
          const quoteChar = cmd[j]
          let delimEnd = delimStart
          while (delimEnd < cmd.length && cmd[delimEnd] !== quoteChar) {
            delimEnd++
          }
          if (delimEnd >= cmd.length) {
            // Unclosed quote in heredoc opener — that's already a syntax error
            return 'an unclosed quote in a heredoc opener'
          }
          j = delimEnd + 1
        } else {
          // Unquoted delimiter: continue until space, newline, or special char
          let delimEnd = delimStart
          while (delimEnd < cmd.length && /\w/.test(cmd.charAt(delimEnd))) {
            delimEnd++
          }
          j = delimEnd
        }
        // Extract the delimiter word
        const delimiter = cmd.slice(delimStart, j).replace(/["']/g, '')
        if (delimiter) {
          // Scan line-by-line from the end of the opener to find the terminator, tracking exact offsets so a match lets us skip the whole heredoc body. The body is literal shell text, not shell syntax — a stray apostrophe in prose like "it's" must not be rescanned as a quote delimiter.
          let scanPos = j
          let terminatorEnd = -1
          while (scanPos <= cmd.length) {
            const nl = cmd.indexOf('\n', scanPos)
            const lineEnd = nl === -1 ? cmd.length : nl
            let line = cmd.slice(scanPos, lineEnd)
            // Strip trailing backslash-r (CRLF line ending) to match closing delimiter
            if (line.endsWith('\r')) {
              line = line.slice(0, -1)
            }
            const isMatch = hasIndentModifier ? line.trim() === delimiter : line === delimiter
            if (isMatch) {
              terminatorEnd = nl === -1 ? cmd.length : nl + 1
              break
            }
            if (nl === -1) break
            scanPos = nl + 1
          }
          if (terminatorEnd === -1) {
            return `an unterminated heredoc (${delimiter} never appears on its own line)`
          }
          // Skip past the entire heredoc body before resuming the scan.
          i = terminatorEnd
          continue
        }
      }
    }

    i++
  }

  // Final check: unbalanced quotes
  if (inSingle) {
    return 'an unclosed single quote'
  }
  if (inDouble || substStack.includes('dq')) {
    return 'an unclosed double quote'
  }

  return null
}

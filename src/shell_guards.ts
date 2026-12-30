/** The shell and commit-message safety checks of the Bash pre-hook, kept apart from write_guards.ts so a Bash hook does not load the Write/Edit content guards. */

import { fingerprintContent } from './fingerprint.js'
import { spanEnd } from './hooks_bash_commands.js'
import { markHintShown, wasHintShown } from './session.js'
import { isRoot } from './unbounded_walk_root.js'

export function guardKey(kind: string, file: string, text: string): string {
  return 'write_blind_drop:' + kind + ':' + fingerprintContent(file + '\0' + text)
}

/** True when this identical text was refused once already: the retry of a prose model-name refusal passes. */
export function mentionRetryPasses(kind: string, target: string, text: string): boolean {
  const key = guardKey(kind, target, text)
  if (wasHintShown(key)) return true
  markHintShown(key)
  return false
}

export function positionAtOffset(content: string, offset: number): { line: number; column: number } {
  const before = content.slice(0, Math.max(0, Math.min(offset, content.length)))
  const lines = before.split(/\r\n|\r|\n/)
  return { line: lines.length, column: lines[lines.length - 1]!.length + 1 }
}

export interface SafetyViolation {
  rule: string
  line: number
  column: number
  token: string
  message: string
  /** Set when an identical retry may pass: a model name in prose, never an attribution trailer. */
  retryPasses?: boolean
}

const MODEL_IDENTIFIER = /\b(?:gpt-(?:\d+(?:\.\d+)?|[a-z0-9]+)(?:-[a-z0-9.]+)*|claude-(?:\d+(?:\.\d+)?|[a-z][a-z0-9]*)(?:-[a-z0-9.]+)*|gemini-\d+(?:\.\d+)?(?:-[a-z0-9.]+)*|grok-\d+(?:\.\d+)?(?:-[a-z0-9.]+)*|kimi-[a-z0-9]+(?:-[a-z0-9.]+)*|llama-\d+(?:\.\d+)?(?:-[a-z0-9.]+)*|mistral-[a-z0-9]+(?:-[a-z0-9.]+)*|qwen-\d+(?:\.\d+)?(?:-[a-z0-9.]+)*|deepseek-(?:r|v)?\d+(?:\.\d+)?(?:-[a-z0-9.]+)*|hydrafusion(?:-[a-z0-9.]+)*|mai-code-[a-z0-9.]+)\b/i
const GIT_COMMIT_INVOCATION = /\bgit(?:\.exe)?(?:(?:\s+-[cC]\s+\S+)|(?:\s+--[a-z-]+(?:=\S+)?))*\s+commit\b/i
const GIT_MESSAGE_ARGUMENT = /(?:^|\s)(-[a-z]*m|--message|--trailer)(?:=|\s*)(?:"((?:\\.|[^"])*)"|'((?:\\.|[^'])*)'|([^\s;&|]+))/gi
const GIT_MESSAGE_FROM_STDIN = /(?:^|\s)(?:-F\s*|--file(?:=|\s+))-(?=\s|$|<)/
const HEREDOC_OPENER = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/
const ATTRIBUTION_TRAILER = /^\s*(?:co-authored-by|claude-session)\s*:/i
const DANGEROUS_SHELL_PATTERNS: ReadonlyArray<{
  rule: string
  token: string
  message: string
} & ({ pattern: RegExp; confirm?: (match: RegExpExecArray) => boolean } | { find: (text: string) => number | null })> = [
  {
    rule: 'remote-shell-pipeline',
    find: remoteShellPipelineIndex,
    token: 'downloaded content | shell',
    message: 'Piping downloaded content directly into a shell, or reading it into one through a process substitution, is blocked. Download it to a file, read the file, then run it.',
  },
  {
    rule: 'root-recursive-delete',
    pattern: /\b(?:sudo\s+)?rm\s+(?<options>(?:-\S*\s+)+)(?:["']?(?:\/+\*?|\$\{?HOME\}?(?:\/+\*?)?)(?:["']\/*\*?)?|~(?:\/+\*?)?)(?=["']*(?:[\s`;&|)]|$))/gi,
    confirm: (match) => recursiveForceOptions(match.groups?.['options'] ?? '') && !isPrintedOnly(match.input, match.index),
    token: 'rm -rf /',
    message: 'Recursive deletion of a filesystem root is blocked.',
  },
  {
    rule: 'root-recursive-delete',
    find: rootDeleteOperandIndex,
    token: 'rm -rf <folder> /',
    message: 'Recursive deletion of a filesystem root or the home folder is blocked, whichever place it stands among the folders the delete names.',
  },
  {
    rule: 'destructive-git-reset',
    find: destructiveGitResetIndex,
    token: 'git reset --hard',
    message: 'git reset --hard can discard uncommitted changes and is blocked.',
  },
  {
    rule: 'destructive-git-clean',
    find: destructiveGitCleanIndex,
    token: 'git clean -fdx',
    message: 'git clean -fdx can permanently remove untracked files and is blocked.',
  },
]

/** Downloaders: their quoted arguments are addresses, headers and bodies, never a script the line runs. */
const DOWNLOAD_COMMANDS = new Set(['curl', 'wget', 'iwr', 'invoke-webrequest', 'irm', 'invoke-restmethod'])

/** Shells a download must not reach. */
const DOWNLOAD_SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'pwsh', 'powershell', 'iex', 'invoke-expression'])

const DOWNLOADER_WORD = /\b(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)\b/i

/** Words and wrapper steps the download scanners resolve in one call; {@link shellScanWork} reads it so a test can show the work grows with the line and no faster. */
let scanWork = 0

/** A command word as a name: its last path part, lower-cased, without `.exe`. */
function commandName(text: string): string {
  return (text.split(/[\\/]/).pop() ?? text).toLowerCase().replace(/\.exe$/, '')
}

/** A word without the quote marks, closing brackets and backticks that cling to its ends, as in `sh -c 'curl x | sh'` or `"$(curl x | sh)"`. */
function bareWord(word: string): string {
  const clings = (c: string): boolean => c === '"' || c === "'" || c === '`' || c === ')' || c === '}'
  let start = 0
  let end = word.length
  while (start < end && clings(word[start]!)) start++
  while (end > start && clings(word[end - 1]!)) end--
  return word.slice(start, end)
}

function plainWords(text: string): ShellWord[] {
  const words = text.split(/\s+/).map(bareWord).filter((word) => word !== '').map((word) => ({ text: word, quoted: false }))
  scanWork += words.length
  return words
}

/** The command word of plain words, past leading assignments and wrapper options (`sudo -u root`, `env`, `timeout 5`): its name and where the words after it start. A null name means a wrapper option is unknown, so the caller must fail closed. */
function resolveCommandWord(words: ShellWord[]): { name: string | null; restFrom: number } {
  let from = 0
  for (;;) {
    scanWork++
    let i = from
    while (i < words.length && ASSIGNMENT.test(words[i]!.text)) i++
    const word = words[i]
    if (word === undefined) return { name: '', restFrom: words.length }
    const name = commandName(word.text)
    const grammar = WRAPPER_GRAMMARS.get(name)
    if (grammar === undefined) return { name, restFrom: i + 1 }
    const next = skipWrapperArguments(words, i + 1, grammar)
    if (next === null) return { name: null, restFrom: i + 1 }
    from = next
  }
}

/** True when the command a pipe feeds is a shell, directly or behind wrappers; an unknown wrapper option fails closed on any shell word after it. */
function pipeFeedsShell(tail: string): boolean {
  const words = plainWords(tail)
  const { name, restFrom } = resolveCommandWord(words)
  if (name !== null) return DOWNLOAD_SHELLS.has(name)
  return words.slice(restFrom).some((word) => DOWNLOAD_SHELLS.has(commandName(word.text)))
}

/** A single bar after a downloader, within one `;` or newline segment, whose next command is a shell. `||` is the or operator, and `|&` is a pipe. Returns the downloader's offset. */
function pipeIntoShellIn(text: string, from: number, to: number): number | null {
  const found = DOWNLOADER_WORD.exec(text.slice(from, to))
  if (found === null) return null
  let i = from + found.index
  while (i < to) {
    if (text[i] === '|' && text[i - 1] !== '|' && text[i + 1] !== '|') {
      const start = text[i + 1] === '&' ? i + 2 : i + 1
      let end = start
      while (end < to && text[end] !== '|' && text[end] !== '&') end++
      if (pipeFeedsShell(text.slice(start, end))) return from + found.index
      i = end
    } else {
      i++
    }
  }
  return null
}

/** True when the words before a `<(` are a shell, or `source` / `.`, that reads its script from it: only options come between. */
function shellTakesScript(prefix: string): boolean {
  const words = plainWords(prefix)
  while (words.length > 0 && words[words.length - 1]!.text === '<') words.pop()
  const { name, restFrom } = resolveCommandWord(words)
  const rest = words.slice(restFrom)
  if (name === null) return rest.some((word) => DOWNLOAD_SHELLS.has(commandName(word.text)))
  return (DOWNLOAD_SHELLS.has(name) || name === 'source' || name === '.') && rest.every((word) => word.text.startsWith('-'))
}

/** True when the process substitution that opens at `start` begins with a downloader. */
function downloadStartsAt(text: string, start: number): boolean {
  let end = start
  while (end < text.length && ')(|;&\n\r'.indexOf(text[end]!) === -1) end++
  const { name } = resolveCommandWord(plainWords(text.slice(start, end)))
  return name !== null && DOWNLOAD_COMMANDS.has(name)
}

/** A shell that reads a download through a process substitution (`bash <(curl …)`, `source <(curl …)`, `bash < <(curl …)`): the words before each `<(` start at the last separator or the previous `<(`, so no character is scanned twice. Returns its offset. */
function shellReadsDownloadIndex(text: string): number | null {
  let segment = 0
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    if (c === '<' && text[i + 1] === '(') {
      if (downloadStartsAt(text, i + 2) && shellTakesScript(text.slice(segment, i))) return i
      segment = i + 2
      i++
    } else if (c === '(' || c === ')' || c === ';' || c === '|' || c === '\n' || c === '\r' || (c === '&' && text[i - 1] !== '>' && text[i - 1] !== '<')) {
      segment = i + 1
    }
  }
  return null
}

/** The offset of a download piped into a shell, or read by one through a process substitution; null when neither is there. */
function remoteShellPipelineIndex(text: string): number | null {
  let from = 0
  while (from <= text.length) {
    let to = from
    while (to < text.length && text[to] !== ';' && text[to] !== '\r' && text[to] !== '\n') to++
    const hit = pipeIntoShellIn(text, from, to)
    if (hit !== null) return hit
    from = to + 1
  }
  return shellReadsDownloadIndex(text)
}

/** How many words and wrapper steps the download scanners resolved for a line; test use only. */
export function shellScanWork(command: string): number {
  scanWork = 0
  findShellSafetyViolation(command)
  return scanWork
}

export function safetyViolation(
  rule: string,
  message: string,
  content: string,
  offset: number,
  token: string,
): SafetyViolation {
  return { rule, ...positionAtOffset(content, offset), token, message }
}

const TRAILER_KEY = /^[ \t]*(?:co-authored-by|claude-session)[ \t]*:/gim

// Only a trailer's value can name a model: its key (`Claude-Session`) is blanked to spaces of the same length, so offsets still point into the message.
function firstModelIdentifier(message: string): RegExpExecArray | null {
  return MODEL_IDENTIFIER.exec(message.replace(TRAILER_KEY, (key) => ' '.repeat(key.length)))
}

/** A model name on an attribution trailer line of text, as an offset into text; null when no trailer names one. */
function trailerModelIn(text: string): { index: number; token: string } | null {
  for (const line of text.matchAll(/[^\r\n]+/g)) {
    if (!ATTRIBUTION_TRAILER.test(line[0])) continue
    const model = firstModelIdentifier(line[0])
    if (model !== null) return { index: (line.index ?? 0) + (model.index ?? 0), token: model[0] }
  }
  return null
}

/** The model mention a commit message reports: a model on any attribution trailer line wins over the first prose mention. */
export function commitMentionIn(text: string, isTrailerArgument: boolean): { index: number; token: string; trailer: boolean } | null {
  if (isTrailerArgument) {
    const model = firstModelIdentifier(text)
    return model === null ? null : { index: model.index ?? 0, token: model[0], trailer: true }
  }
  const trailer = trailerModelIn(text)
  if (trailer !== null) return { ...trailer, trailer: true }
  const prose = firstModelIdentifier(text)
  return prose === null ? null : { index: prose.index ?? 0, token: prose[0], trailer: false }
}

/** A model name on an attribution trailer is refused on every retry; in prose it is refused once, then an identical retry passes. */
export function commitModelViolation(text: string, offset: number, token: string, trailer: boolean): SafetyViolation {
  if (trailer) {
    return safetyViolation('model-name-in-commit', 'Git commit messages must not name a model on an attribution trailer; this refusal stands on every retry.', text, offset, token)
  }
  return {
    ...safetyViolation('model-name-in-commit', 'Git commit messages must not mention model identifiers; an identical retry of this text passes.', text, offset, token),
    retryPasses: true,
  }
}


/** The text `-F -` reads from stdin: its heredoc body up to the delimiter, or all of args when no heredoc is named (fail closed). */
function stdinMessageIn(args: string): { text: string; start: number } {
  const opener = HEREDOC_OPENER.exec(args)
  if (opener === null) return { text: args, start: 0 }
  const newline = args.indexOf('\n', (opener.index ?? 0) + opener[0].length)
  if (newline < 0) return { text: '', start: args.length }
  const delimiter = opener[2] ?? ''
  for (let lineStart = newline + 1; lineStart <= args.length;) {
    const next = args.indexOf('\n', lineStart)
    const lineEnd = next < 0 ? args.length : next
    if (args.slice(lineStart, lineEnd).trim() === delimiter) return { text: args.slice(newline + 1, lineStart), start: newline + 1 }
    if (next < 0) break
    lineStart = next + 1
  }
  return { text: args.slice(newline + 1), start: newline + 1 }
}

/** Every git commit invocation in a line, each judged on its own arguments. */
const GIT_COMMIT_INVOCATIONS = new RegExp(GIT_COMMIT_INVOCATION.source, 'gi')

/** Find a model identifier in an explicit `git commit` message: -m/--message/--trailer arguments, or the stdin message of -F -. */
export function findCommitMessageViolation(command: string): SafetyViolation | null {
  let prose: SafetyViolation | null = null
  for (const invocation of command.matchAll(GIT_COMMIT_INVOCATIONS)) {
    const found = commitMessageViolationAt(command, (invocation.index ?? 0) + invocation[0].length)
    if (found === null) continue
    if (found.trailer) return found.violation
    prose ??= found.violation
  }
  return prose
}

/** Where a comment that starts at `at` ends: the newline (left for the caller to read as a separator) or the end of the text. */
function commentEnd(text: string, at: number): number {
  const newline = text.indexOf('\n', at)
  return newline < 0 ? text.length : newline
}

/** One git command's own arguments: up to the first unquoted separator, or the whole tail after a heredoc. */
function ownSimpleCommandArgs(rest: string): string {
  if (HEREDOC_OPENER.test(rest)) return rest
  for (let i = 0; i < rest.length; i++) {
    const c = rest.charAt(i)
    if (c === '#' && /[ \t]/.test(rest.charAt(i - 1))) i = commentEnd(rest, i) - 1
    else if (c === '"' || c === "'" || c === '`' || (c === '$' && rest.charAt(i + 1) === '(')) i = spanEnd(rest, i) - 1
    else if (';&|()\n'.includes(c)) return rest.slice(0, i)
  }
  return rest
}

/** The first model identifier in one git commit's message arguments, and whether it is a trailer. */
function commitMessageViolationAt(command: string, argsStart: number): { violation: SafetyViolation; trailer: boolean } | null {
  const args = ownSimpleCommandArgs(command.slice(argsStart))
  const messages: Array<{ text: string; start: number; trailerOption: boolean }> = []
  for (const match of args.matchAll(GIT_MESSAGE_ARGUMENT)) {
    const message = match[2] ?? match[3] ?? match[4]
    if (message === undefined) continue
    const messageStart = match[0].indexOf(message)
    messages.push({ text: message, start: (match.index ?? 0) + Math.max(0, messageStart), trailerOption: (match[1] ?? '').toLowerCase() === '--trailer' })
  }
  if (GIT_MESSAGE_FROM_STDIN.test(args)) messages.push({ ...stdinMessageIn(args), trailerOption: false })
  let prose: { violation: SafetyViolation; trailer: boolean } | null = null
  for (const message of messages) {
    const mention = commitMentionIn(message.text, message.trailerOption)
    if (mention === null) continue
    const offset = argsStart + message.start + mention.index
    if (mention.trailer) return { violation: commitModelViolation(command, offset, mention.token, true), trailer: true }
    if (prose === null) prose = { violation: commitModelViolation(command, offset, mention.token, false), trailer: false }
  }
  return prose
}

/** Commands that print or search their quoted arguments and never run them. */
const DATA_ARGUMENT_COMMANDS = new Set(['rg', 'grep', 'egrep', 'fgrep', 'echo', 'printf', 'cat'])

/** PowerShell searches; a script block or a PowerShell runner can follow in a pipeline without a command word this scanner reads, so their quoted pattern counts as data only when nothing follows on the line. */
const POWERSHELL_SEARCH_COMMANDS = new Set(['select-string', 'sls'])

/** Shells, eval-like words and interpreters that run the text a quoted argument carries. */
const RUNNING_WORDS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'pwsh', 'powershell', 'cmd', 'xargs', 'python', 'python3', 'node', 'perl', 'ruby', 'php', 'ssh', 'ash', 'mksh', 'busybox', 'csh', 'tcsh', 'nu', 'deno', 'bun', 'tclsh', 'osascript', 'wsl', 'su', 'sudo', 'doas', 'env', 'nohup', 'timeout', 'nice', 'docker', 'podman', 'kubectl'])

/** Words that may precede a command word without being one (`while read …; do $c; done`). */
const SHELL_KEYWORDS = new Set(['do', 'then', 'else', 'elif', 'if', 'while', 'until', 'time', '!', 'exec', 'builtin', 'command'])

/** Builtins that change the shell itself, so a quoted argument on the same line may be run by a function they define. */
const SHELL_STATE_WORDS = new Set(['.', 'source', 'eval', 'exec'])

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/

/** How a simple command's effective command word runs: `shell` changes the shell or runs a variable or quoted word, `running` starts a child that runs its quoted arguments, `data` only prints or searches them. */
type CommandKind = 'running' | 'shell' | 'data' | 'last-data' | 'download' | 'other'

/** One word of a simple command: its unquoted text, and whether any part of it is quoted. */
interface ShellWord {
  text: string
  quoted: boolean
}

/** A quoted span of a line: its offsets, and whether it holds a substitution that runs. */
interface QuotedSpan {
  start: number
  end: number
  substitutes: boolean
}

/** A simple command of a line: its words and its quoted spans. */
interface SimpleCommand {
  words: ShellWord[]
  spans: QuotedSpan[]
}

/** A wrapper's option grammar: a `flag` takes no value and a `value` takes one; any other option fails closed. */
interface WrapperGrammar {
  short: Record<string, 'flag' | 'value'>
  long: Record<string, 'flag' | 'value'>
  /** Positional words before the command, such as timeout's DURATION. */
  leading: number
  /** True for `nice -N`, where a digit-only option is a niceness. */
  legacyNumber: boolean
  /** True when NAME=VALUE words may precede the command, as with env. */
  assignments: boolean
}

function wrapper(grammar: Partial<WrapperGrammar>): WrapperGrammar {
  return { short: {}, long: {}, leading: 0, legacyNumber: false, assignments: false, ...grammar }
}

/** Wrappers that run their command word; each option grammar lets the command word be found. */
const WRAPPER_GRAMMARS = new Map<string, WrapperGrammar>([
  ['sudo', wrapper({ short: { n: 'flag', E: 'flag', H: 'flag', b: 'flag', k: 'flag', K: 'flag', S: 'flag', A: 'flag', P: 'flag', u: 'value', g: 'value', p: 'value', C: 'value', D: 'value', r: 'value', t: 'value', U: 'value', T: 'value' }, long: { 'non-interactive': 'flag', stdin: 'flag', 'set-home': 'flag', 'preserve-groups': 'flag', askpass: 'flag', background: 'flag', user: 'value', group: 'value', chdir: 'value', prompt: 'value', role: 'value', type: 'value', 'other-user': 'value', 'close-from': 'value', 'command-timeout': 'value' } })],
  ['doas', wrapper({ short: { n: 'flag', u: 'value', C: 'value' } })],
  ['env', wrapper({ short: { i: 'flag', '0': 'flag', v: 'flag', u: 'value', C: 'value' }, long: { 'ignore-environment': 'flag', null: 'flag', debug: 'flag', unset: 'value', chdir: 'value', 'block-signal': 'flag', 'default-signal': 'flag', 'ignore-signal': 'flag', 'list-signal-handling': 'flag' }, assignments: true })],
  ['timeout', wrapper({ short: { v: 'flag', k: 'value', s: 'value' }, long: { 'preserve-status': 'flag', foreground: 'flag', verbose: 'flag', 'kill-after': 'value', signal: 'value' }, leading: 1 })],
  ['nice', wrapper({ short: { n: 'value' }, long: { adjustment: 'value' }, legacyNumber: true })],
  ['nohup', wrapper({})],
])

/** Index of the command word after a wrapper's options, or null when an option is unknown or a value is missing. */
function skipWrapperArguments(words: ShellWord[], start: number, grammar: WrapperGrammar): number | null {
  let i = start
  while (i < words.length) {
    const word = words[i]!
    if (word.quoted) return null
    const text = word.text
    if (text === '--') {
      i++
      break
    }
    if (text.startsWith('--')) {
      const kind = grammar.long[text.slice(2).split('=')[0]!]
      if (kind === undefined) return null
      i += kind === 'value' && !text.includes('=') ? 2 : 1
    } else if (grammar.legacyNumber && /^-\d+$/.test(text)) {
      i++
    } else if (text === '-') {
      return null
    } else if (text.startsWith('-')) {
      let step = 1
      for (let j = 1; j < text.length; j++) {
        const kind = grammar.short[text[j]!]
        if (kind === undefined) return null
        if (kind === 'value') {
          if (j === text.length - 1) step = 2
          break
        }
      }
      i += step
    } else if (grammar.assignments && ASSIGNMENT.test(text)) {
      i++
    } else {
      break
    }
  }
  const command = i + grammar.leading
  return command <= words.length ? command : null
}

/** Drop redirections (`>`, `2>`, `<file`) and the target word of a bare operator, so they never read as the command. */
function dropRedirections(words: ShellWord[]): ShellWord[] {
  const kept: ShellWord[] = []
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!
    const match = word.quoted ? null : /^\d*[<>]+/.exec(word.text)
    if (match === null) {
      kept.push(word)
    } else if (match[0].length === word.text.length) {
      i++
    }
  }
  return kept
}

/** Classify a simple command by the word that runs it, skipping keywords, assignments, redirections and wrapper options. */
function classifyCommand(words: ShellWord[]): CommandKind {
  const args = dropRedirections(words)
  let i = 0
  while (i < args.length && !args[i]!.quoted && (SHELL_KEYWORDS.has(args[i]!.text) || ASSIGNMENT.test(args[i]!.text))) i++
  const word = args[i]
  if (word === undefined) return 'other'
  if (word.quoted || word.text.startsWith('$')) return 'shell'
  if (/[\\/]/.test(word.text)) return 'running'
  const name = word.text.toLowerCase().replace(/\.exe$/, '')
  const grammar = WRAPPER_GRAMMARS.get(name)
  if (grammar !== undefined) {
    const next = skipWrapperArguments(args, i + 1, grammar)
    return next === null ? 'running' : classifyCommand(args.slice(next))
  }
  if (SHELL_STATE_WORDS.has(name)) return 'shell'
  if (RUNNING_WORDS.has(name)) return 'running'
  const rest = args.slice(i + 1)
  if (name === 'token-goat') return rest[0]?.quoted === true ? 'other' : rest[0]?.text === 'grep' ? 'data' : rest[0]?.text === 'compress' ? 'running' : 'other'
  if (name === 'git') return gitSearchKind(rest)
  if (POWERSHELL_SEARCH_COMMANDS.has(name)) return 'last-data'
  if (DOWNLOAD_COMMANDS.has(name)) return 'download'
  return DATA_ARGUMENT_COMMANDS.has(name) ? 'data' : 'other'
}

/** Git config keys known to name no program, compared in lower case because the first and last part of a key are case-insensitive; any other key may name a program, a hook folder or another config file. */
const HARMLESS_CONFIG_KEY = /^(?:user\.(?:name|email)|color\.[a-z.]+|core\.(?:quotepath|autocrlf|safecrlf)|commit\.gpgsign|i18n\.[a-z.]+|advice\.[a-z.]+|init\.defaultbranch)$/

/** True when `-c <key>[=<value>]` leaves the commit message as data: a harmless key, and for `commit.gpgsign` only a false value. */
function harmlessConfig(setting: string): boolean {
  const eq = setting.indexOf('=')
  const key = (eq < 0 ? setting : setting.slice(0, eq)).toLowerCase()
  if (!HARMLESS_CONFIG_KEY.test(key)) return false
  return key !== 'commit.gpgsign' || (eq >= 0 && /^(?:false|no|off|0)$/i.test(setting.slice(eq + 1)))
}

/** `git grep`, `git log` and `git commit` search or store their text and never run it, unless an option names a program (`-O<pager>`, `--open-files-in-pager`) or an option before the subcommand (`-c alias.grep=!cmd`) changes what the subcommand is; `-C <dir>` and an unquoted `-c <k=v>` may precede it, and `-c` keeps grep and log out. */
function gitSearchKind(rest: ShellWord[]): CommandKind {
  let i = 0
  let cfg = false
  let sub = rest[0]
  while (sub !== undefined && !sub.quoted && (sub.text === '-C' || (sub.text === '-c' && rest[i + 1]?.quoted === false && (cfg = true)))) sub = rest[(i += 2)]
  if (sub === undefined || sub.quoted || !(cfg ? sub.text === 'commit' : /^(commit|grep|log)$/.test(sub.text))) return 'other'
  // Only a known-harmless key keeps the message as data: any other key may name a program (the editor reads the stored message as a file to open).
  if (rest.slice(0, i).some((word, k) => rest[k - 1]?.text === '-c' && !harmlessConfig(word.text))) return 'other'
  return rest.some((word) => /^-(?:O|-open)/.test(word.text)) ? 'other' : 'data'
}

function extendWord(word: ShellWord | null, text: string, quoted: boolean): ShellWord {
  return { text: (word?.text ?? '') + text, quoted: (word?.quoted ?? false) || quoted }
}

/** Split a line into simple commands at `;`, `&`, `|`, parentheses and newlines, keeping each quoted span whole. */
function simpleCommands(command: string): SimpleCommand[] {
  const commands: SimpleCommand[] = []
  let words: ShellWord[] = []
  let spans: QuotedSpan[] = []
  let word: ShellWord | null = null
  let i = 0
  while (i < command.length) {
    const c = command[i]!
    if (c === ';' || c === '&' || c === '|' || c === '(' || c === ')' || c === '\n') {
      if (word !== null) words.push(word)
      word = null
      commands.push({ words, spans })
      words = []
      spans = []
      i++
    } else if (c === '#' && word === null) {
      i = commentEnd(command, i)
    } else if (/\s/.test(c)) {
      if (word !== null) words.push(word)
      word = null
      i++
    } else if (c === '\\') {
      word = extendWord(word, command.slice(i, i + 2), false)
      i += 2
    } else if (c === "'" || c === '"' || c === '`') {
      const end = spanEnd(command, i)
      const span = command.slice(i, end)
      spans.push({ start: i, end, substitutes: span.includes('$(') || span.includes('`') })
      word = extendWord(word, '', true)
      i = end
    } else {
      word = extendWord(word, c, false)
      i++
    }
  }
  if (word !== null) words.push(word)
  commands.push({ words, spans })
  return commands
}

/** True when a later simple command runs a child or a substitution that could carry this command's quoted text. */
function runsLater(commands: SimpleCommand[], kinds: CommandKind[], k: number): boolean {
  return commands.some((simple, j) => j > k && (kinds[j] === 'running' || simple.spans.some((span) => span.substitutes)))
}

/** A whole command that is one `cat` or `tee` given a quoted heredoc and nothing else: groups are the opener line, the dash, the quote and the delimiter. */
const WRITTEN_HEREDOC_OPENER = /^\s*(?:sudo )?(?:cat|tee)\b[^\n;|&`$()<]*<<(-?)[ \t]*(['"])(\w+)\2[^\n;|&`$()<]*\n/
/** Files a shell or git reads and runs later, so text written into one is not only written. */
const RUN_LATER_FILE = /\/hooks\/|\.husky|\.(?:bash_?|zsh_?|z)?(?:rc|profile|login|logout)\b|\.zshenv|\.envrc|rc\.local|\/etc\/(?:profile|environment|cron)|crontab|\.config\/fish|\.xinitrc|\.xprofile/i

/** The text with the body of a written heredoc blanked; the text itself when the body is not only written. The body ends at the first line that is the delimiter alone (after leading tabs with a dash), and a line closing it in any reading of the shell (trailing blanks or a carriage return) counts, so a word after it stays visible. */
function withWrittenHeredocBlanked(text: string): string {
  const opener = WRITTEN_HEREDOC_OPENER.exec(text)
  if (opener === null || RUN_LATER_FILE.test(opener[0])) return text
  const delimiter = opener[3]!
  const lines = text.slice(opener[0].length).split('\n')
  const closesAt = lines.findIndex((line) => (opener[1] === '-' ? line.replace(/^\t+/, '') : line).replace(/[ \t\r]+$/, '') === delimiter)
  if (closesAt < 0 || lines.slice(closesAt + 1).some((line) => line.trim() !== '')) return text
  return opener[0] + lines.slice(0, closesAt).map((line) => line.replace(/./g, ' ')).join('\n') + (closesAt > 0 ? '\n' : '') + lines.slice(closesAt).join('\n')
}

const MAX_COMMIT_HEREDOCS = 16
const COMMIT_MESSAGE_HEREDOC = /"\$\(\s*cat[ \t]+<<(-?)[ \t]*(['"])(\w+)\2[ \t]*\r?\n/g
const COMMIT_STDIN_HEREDOC = /(?<=[ \t])<<(-?)[ \t]*(['"])(\w+)\2[ \t]*\r?\n/g

/** True when the words are `git [-C dir] [-c key=value] commit ...` and the git rules hold the message to be data. */
function isGitCommit(words: ShellWord[]): boolean {
  const args = dropRedirections(words)
  if (args[0]?.quoted !== false || args[0].text !== 'git' || classifyCommand(args) !== 'data') return false
  let i = 1
  while ((args[i]?.text === '-C' || args[i]?.text === '-c') && args[i]!.quoted === false) i += 2
  return args[i]?.quoted === false && args[i]!.text === 'commit'
}

/** True when the text before a heredoc ends a `git commit` at its message flag (`-m`, `--message`) or at `-F -` / `--file=-`, so the heredoc is the message itself. */
function commitTakesHeredocText(before: string, form: 'message' | 'stdin'): boolean {
  const words = simpleCommands(before).at(-1)?.words ?? []
  const last = words.at(-1)
  if (last === undefined || last.quoted || !isGitCommit(words)) return false
  if (form === 'message') return /^(?:-[A-Za-z]*m|--message)$/.test(last.text)
  const previous = words.at(-2)
  return last.text === '--file=-' || (last.text === '-' && previous?.quoted === false && (previous.text === '-F' || previous.text === '--file'))
}

/** Blanks the body of a quoted heredoc that is a git commit message, given as `-m "$(cat <<'EOF' ... EOF` and a line with `)"`, or as stdin of `-F -`. Anything after the closing word, and any pipe or substitution after it, keeps the text whole. */
function withCommitHeredocBlanked(text: string): string {
  if (!text.includes('<<')) return text
  const spans: Array<[number, number]> = []
  let seen = 0
  for (const form of ['message', 'stdin'] as const) {
    for (const opener of text.matchAll(form === 'message' ? COMMIT_MESSAGE_HEREDOC : COMMIT_STDIN_HEREDOC)) {
      if (++seen > MAX_COMMIT_HEREDOCS) return text
      const at = opener.index ?? 0
      const bodyStart = at + opener[0].length
      const lines = text.slice(bodyStart).split('\n')
      const closesAt = lines.findIndex((line) => (opener[1] === '-' ? line.replace(/^\t+/, '') : line).replace(/[ \t\r]+$/, '') === opener[3])
      if (closesAt < 0) continue
      const bodyEnd = bodyStart + lines.slice(0, closesAt).join('\n').length
      const rest = text.slice(bodyEnd + (closesAt > 0 ? 1 : 0) + lines[closesAt]!.length)
      const closing = form === 'message' ? /^\r?\n[ \t]*\)"/.exec(rest)?.[0] : ''
      if (closing === undefined || /[|`]|\$\((?!\s*cat[ \t]+<<)|[<>]\(/.test(rest.slice(closing.length))) continue
      if (commitTakesHeredocText(text.slice(0, at), form)) spans.push([bodyStart, bodyEnd])
    }
  }
  const view = text.split('')
  for (const [from, to] of spans) for (let p = from; p < to; p++) if (view[p] !== '\n') view[p] = ' '
  return view.join('')
}

/** Blanks quoted arguments of data-only commands to spaces (same length) so rules scan what the shell runs. */
function commandWithDataQuotesBlanked(text: string): string {
  // The body of a quoted heredoc that nothing else on the line reads is written, never run; so is a commit message given as a quoted heredoc.
  const command = withCommitHeredocBlanked(withWrittenHeredocBlanked(text))
  // --pre and --pager name a program to run, and a process substitution runs its inner text, so the command stays whole.
  if (command.includes('--pre') || command.includes('--pager') || /[<>]\(/.test(command)) return command
  const commands = simpleCommands(command)
  const kinds = commands.map((simple) => classifyCommand(simple.words))
  // A shell-state builtin or a variable command can define a function that runs a data command's quoted argument.
  if (kinds.includes('shell')) return command
  const view = command.split('')
  for (const [k, simple] of commands.entries()) {
    if (kinds[k] !== 'data' && kinds[k] !== 'last-data' && kinds[k] !== 'download') continue
    // A downloader's quoted arguments are never run by anything later: what a later shell reads is the download itself.
    if (kinds[k] !== 'download' && (runsLater(commands, kinds, k) || (kinds[k] === 'last-data' && commands.some((later, j) => j > k && later.words.length > 0)))) continue
    for (const span of simple.spans) {
      if (span.substitutes) continue
      for (let p = span.start; p < span.end; p++) view[p] = ' '
    }
  }
  return view.join('')
}

/** True when the option words before an rm target ask for both recursion and force, in one word (-rf) or split (-r -f, --recursive --force). */
function recursiveForceOptions(options: string): boolean {
  const words = options.trim().split(/\s+/)
  const letters = words.filter((word) => /^-[^-]/.test(word)).join('').toLowerCase()
  const recursive = letters.includes('r') || words.includes('--recursive')
  const force = letters.includes('f') || words.includes('--force')
  return recursive && force
}

/** Commands that only print their arguments. */
const PRINTING_COMMANDS = new Set(['echo', 'printf'])

/** An output redirect that writes nowhere a later command could run it from: to /dev/null or to another descriptor. */
const HARMLESS_REDIRECT = /\d*>>?\s*(?:&\d+|\/dev\/null(?![\w./-]))/g

/** A line that pipes, substitutes or redirects into a file nothing: what a printing command prints is not run by anything on it. */
function lineIsInert(text: string): boolean {
  if (/[|`]/.test(text) || text.includes('$(') || text.includes('<(') || text.includes('>(')) return false
  return !text.replace(HARMLESS_REDIRECT, '').includes('>')
}

/** True when the word at `at` is an argument of echo or printf on a line that pipes, substitutes and redirects into a file nothing. */
function isPrintedOnly(text: string, at: number): boolean {
  if (!lineIsInert(text)) return false
  let from = 0
  for (let i = at - 1; i >= 0; i--) {
    const c = text[i]!
    if (c === ';' || c === '&' || c === '|' || c === '(' || c === ')' || c === '`' || c === '\n' || c === '\r') {
      from = i + 1
      break
    }
  }
  const first = text.slice(from, at).trim().split(/\s+/)[0] ?? ''
  return first !== '' && PRINTING_COMMANDS.has(commandName(first))
}

/** True for a character after which an unquoted `#` starts a comment: a blank, a line end or a command separator, never `,`, `{` or `}`, which end a word in the scan but not in the shell. */
function startsComment(before: string | undefined): boolean {
  return before === undefined || before === ' ' || before === '\t' || before === '\n' || before === '\r' || before === ';' || before === '&' || before === '|' || before === '(' || before === ')'
}

/** A word of a delete line with its quote marks removed; `quoted` is set when any part of it was quoted, and `at` is where it starts in the line. */
interface DeleteWord {
  text: string
  quoted: boolean
  at: number
}

const BRACE_OPEN = '\u0001'
const BRACE_COMMA = '\u0002'
const BRACE_CLOSE = '\u0003'
const MAX_BRACE_WORDS = 64
const BRACE_BREAKS = new Set([' ', '\t', '\n', '\r', ';', '|', '&', '(', ')', '`', '<', '>', '"', "'", '\\', '$'])

/** Pairs each `{` with its `}` in one pass; a blank, a quote, a separator or a `$` between them breaks the pair, so a pair spans one word of plain text. */
function bracePairs(text: string): Map<number, number> {
  const pairs = new Map<number, number>()
  let open: number[] = []
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    if (c === '{') open.push(i)
    else if (c === '}') {
      const from = open.pop()
      if (from !== undefined) pairs.set(from, i)
    } else if (BRACE_BREAKS.has(c)) open = []
  }
  return pairs
}

/** The items of a `{x..y}` range, an empty list when the text is no range, or null when it holds more than the cap; a character range lists every character between its ends. */
function braceRange(inner: string): string[] | null | undefined {
  const m = /^(-?\d+)\.\.(-?\d+)(?:\.\.(-?\d+))?$/.exec(inner) ?? /^([^.])\.\.([^.])(?:\.\.(-?\d+))?$/u.exec(inner)
  if (m === null) return undefined
  const numeric = /^-?\d/.test(m[1]!) && /^-?\d/.test(m[2]!)
  const from = numeric ? Number(m[1]) : m[1]!.codePointAt(0)!
  const to = numeric ? Number(m[2]) : m[2]!.codePointAt(0)!
  const step = Math.abs(Number(m[3] ?? 1)) || 1
  if (Math.abs(to - from) / step + 1 > MAX_BRACE_WORDS) return null
  const items: string[] = []
  for (let v = from; from <= to ? v <= to : v >= to; v += from <= to ? step : -step) items.push(numeric ? String(v) : String.fromCodePoint(v))
  return items
}

/** The words a word with brace lists stands for (lists are marked with control characters), or null when it stands for more than the cap; a list of one item stands for that item. */
function expandBraceWord(text: string): string[] | null {
  if (text.split(BRACE_OPEN).length - 1 > MAX_BRACE_WORDS) return null
  const out: string[] = []
  const walk = (t: string): boolean => {
    const open = t.indexOf(BRACE_OPEN)
    if (open < 0) {
      out.push(t)
      return out.length <= MAX_BRACE_WORDS
    }
    let depth = 0
    let close = -1
    const alts: string[] = []
    let from = open + 1
    for (let i = open; i < t.length && close < 0; i++) {
      const c = t[i]
      if (c === BRACE_OPEN) depth++
      else if (c === BRACE_CLOSE && --depth === 0) close = i
      else if (c === BRACE_COMMA && depth === 1) {
        alts.push(t.slice(from, i))
        from = i + 1
      }
    }
    if (close < 0) return false
    alts.push(t.slice(from, close))
    const range = alts.length === 1 ? braceRange(alts[0]!) : undefined
    if (range === null) return false
    return (range ?? alts).every((alt) => walk(t.slice(0, open) + alt + t.slice(close + 1)))
  }
  return walk(text) ? out : null
}

/** Adds the words of a word with brace lists to a command; a list past the cap stands for the root, and a list directly under a root, or one of absolute items before a bare `/`, keeps the text beside it as a word. */
function pushBraceWords(words: DeleteWord[], word: string, quoted: boolean, at: number): void {
  const add = (text: string): number => words.push({ text, quoted, at })
  const expanded = expandBraceWord(word)
  if (expanded === null) {
    add('/')
    return
  }
  expanded.forEach(add)
  const prefix = word.slice(0, word.indexOf(BRACE_OPEN))
  if (prefix !== '') add(prefix)
  else if (expanded.some((item) => /^[\\/]/.test(item))) add(word.slice(word.lastIndexOf(BRACE_CLOSE) + 1))
}

/** True for `-r`, `-rec`, `-Recurse` and `-Recurse:$true`: a PowerShell option name may be cut to any prefix that is still unique. */
function isPowerShellRecurse(option: string): boolean {
  const colon = option.indexOf(':')
  const name = (colon === -1 ? option : option.slice(0, colon)).toLowerCase()
  return name.length >= 2 && '-recurse'.startsWith(name)
}

/** True when a word is a redirect (`>out`, `2>&1`); `target` is set when the redirect target is the next word (`>`, `2>>`). */
function redirectOf(word: DeleteWord): { redirect: boolean; target: boolean } {
  if (word.quoted) return { redirect: false, target: false }
  let i = 0
  while (i < word.text.length && word.text[i]! >= '0' && word.text[i]! <= '9') i++
  if (word.text[i] !== '<' && word.text[i] !== '>') return { redirect: false, target: false }
  while (i < word.text.length && (word.text[i] === '<' || word.text[i] === '>' || word.text[i] === '&' || word.text[i] === '|')) i++
  return { redirect: true, target: i >= word.text.length }
}

/** True when a delete operand names a filesystem root or the home folder, bare or with a trailing `/*`. An unquoted `~` is the only quote-sensitive spelling: `"~"` is a folder of that name. */
function deleteOperandIsRoot(word: DeleteWord): boolean {
  if (word.quoted && word.text.startsWith('~')) return false
  const last = word.text.length - 1
  const star = last > 0 && word.text[last] === '*' && (word.text[last - 1] === '/' || word.text[last - 1] === '\\')
  const body = star ? word.text.slice(0, last) : word.text
  // A pattern such as `~/*.log` or `/*.log` names the files that match it, the same line the single-operand rule above draws.
  return !/[*?[]/.test(body) && isRoot(body)
}

/** Offset of the delete word when the command's words are an `rm` or `Remove-Item` that recurses and names a root or the home folder anywhere among its operands: after `--`, before or after the options, in a comma list. */
function rootDeleteIn(words: readonly DeleteWord[], lineIsInert: boolean): number | null {
  const printing = lineIsInert && words.length > 0 && PRINTING_COMMANDS.has(commandName(words[0]!.text))
  for (let k = 0; k < words.length; k++) {
    const name = commandName(words[k]!.text)
    const powerShell = name === 'remove-item' || name === 'ri'
    if (name !== 'rm' && !powerShell) continue
    // `rm` as an argument of echo or printf is printed, not run, when nothing on the line pipes it onward or substitutes it.
    if (printing && k > 0) continue
    const options: string[] = []
    const operands: DeleteWord[] = []
    let endOfOptions = false
    let skipTarget = false
    for (let j = k + 1; j < words.length; j++) {
      const word = words[j]!
      if (skipTarget) {
        skipTarget = false
        continue
      }
      const redirect = redirectOf(word)
      if (redirect.redirect) {
        skipTarget = redirect.target
        continue
      }
      if (!endOfOptions && word.text.length > 1 && word.text.startsWith('-')) {
        if (word.text === '--') endOfOptions = true
        else options.push(word.text)
      } else {
        operands.push(word)
      }
    }
    const recursive = powerShell ? options.some(isPowerShellRecurse) : recursiveForceOptions(options.join(' '))
    return recursive && operands.some(deleteOperandIsRoot) ? words[k]!.at : null
  }
  return null
}

/** Reads the line once into commands and words the way the shell splits them (quotes group and are dropped; `;`, `&`, `|`, parentheses, backticks and newlines end a command; blanks, commas and braces end a word, except inside `${...}` and a brace list that is one word, which stands for the paths it expands to), and returns the offset of the first delete that names a root or the home folder among any of its operands. */
function rootDeleteOperandIndex(text: string): number | null {
  let words: DeleteWord[] = []
  const inert = lineIsInert(text)
  let word = ''
  let start = -1
  let quoted = false
  let quote = ''
  let pairs: Map<number, number> | null = null
  const endWord = (): void => {
    if (start >= 0) {
      if (word.includes(BRACE_OPEN)) pushBraceWords(words, word, quoted, start)
      else words.push({ text: word, quoted, at: start })
      scanWork++
    }
    word = ''
    start = -1
    quoted = false
  }
  for (let i = 0; i <= text.length; i++) {
    const c = i < text.length ? text[i]! : '\n'
    if (quote !== '' && i < text.length) {
      if (c === quote) quote = ''
      else word += c
      continue
    }
    quote = ''
    const braceEnd = c === '{' ? (pairs ??= bracePairs(text)).get(i) : undefined
    if (braceEnd !== undefined) {
      // A brace list that is one word is kept whole, its braces and commas marked, and judged by the paths it expands to.
      if (start < 0) start = i
      word += text.slice(i, braceEnd + 1).replace(/[{},]/g, (ch) => (ch === '{' ? BRACE_OPEN : ch === '}' ? BRACE_CLOSE : BRACE_COMMA))
      i = braceEnd
    } else if (c === '"' || c === "'") {
      if (start < 0) start = i
      quote = c
      quoted = true
    } else if (c === '$' && text[i + 1] === '{') {
      if (start < 0) start = i
      const close = text.indexOf('}', i)
      const end = close === -1 ? text.length : close + 1
      word += text.slice(i, end)
      i = end - 1
    } else if (c === '\\' && (text[i + 1] === '\n' || (text[i + 1] === '\r' && text[i + 2] === '\n'))) {
      // A backslash before a line end joins the next line; one that ends a word stays in it, so `C:\` and a line end is still a root.
      if (start >= 0) {
        word += c
        endWord()
      }
      i += text[i + 1] === '\r' ? 2 : 1
    } else if (c === '`' && (text[i + 1] === '\n' || (text[i + 1] === '\r' && text[i + 2] === '\n'))) {
      // PowerShell continues a line with a backtick before the line end; the lines stay one command.
      endWord()
      i += text[i + 1] === '\r' ? 2 : 1
    } else if (c === '#' && start < 0 && startsComment(text[i - 1])) {
      // Text after an unquoted # that starts a word is a comment up to the line end.
      while (i + 1 < text.length && text[i + 1] !== '\n' && text[i + 1] !== '\r') i++
    } else if (c === ';' || c === '|' || c === '(' || c === ')' || c === '`' || c === '\n' || c === '\r' || (c === '&' && text[i - 1] !== '>' && text[i - 1] !== '<' && text[i + 1] !== '>')) {
      endWord()
      const hit = rootDeleteIn(words, inert)
      if (hit !== null) return hit
      words = []
    } else if (c === ' ' || c === '\t' || c === ',' || c === '{' || c === '}') {
      endWord()
    } else {
      if (start < 0) start = i
      word += c
    }
  }
  return null
}

/** Git options that take the next word as their value when written without `=`. */
const GIT_GLOBAL_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix', '--attr-source'])

/** The next word of a git command from an offset, read as the shell splits it (quotes group, no quote marks kept); null at a command separator, a `#` comment or the end. */
function nextGitWord(text: string, from: number): { word: string; end: number } | null {
  let i = from
  while (i < text.length && (text[i] === ' ' || text[i] === '\t' || text[i] === '\r')) i++
  if (text[i] === '#' && i > from) return null
  let word = ''
  const start = i
  while (i < text.length) {
    const c = text[i]!
    if (c === '"' || c === "'") {
      // A quote groups its text only when it closes before the command ends; a stray one (the line sits inside a quoted script) is dropped.
      const close = quoteCloses(text, i + 1, c)
      if (close >= 0) {
        word += text.slice(i + 1, close)
        i = close
      }
    } else if (c === ' ' || c === '\t' || c === '\r') break
    else if (isGitSeparator(c)) break
    else word += c
    i++
  }
  scanWork++
  if (i === start) return null
  return { word, end: i }
}

function isGitSeparator(c: string): boolean {
  return c === ';' || c === '&' || c === '|' || c === ')' || c === '\n' || c === '`'
}

/** Offset of the quote that closes the one opened just before `from`, or -1 when the command ends (a separator or redirect) first. */
function quoteCloses(text: string, from: number, quote: string): number {
  for (let i = from; i < text.length; i++) {
    const c = text[i]!
    if (c === quote) return i
    if (isGitSeparator(c) || c === '<' || c === '>') return -1
  }
  return -1
}

/** Reads one git command from just after its `git` word: true when it is `subcommand` and its options, read anywhere before a lone `--`, make it destructive. `end` is where the scan stopped. */
function gitCommandDestroys(text: string, from: number, subcommand: 'reset' | 'clean'): { hit: boolean; end: number } {
  let pos = from
  let next = nextGitWord(text, pos)
  // Global options come before the subcommand; `-C <dir>` and `-c <k=v>` take the next word.
  while (next !== null && next.word.startsWith('-')) {
    pos = next.end
    if (GIT_GLOBAL_VALUE_OPTIONS.has(next.word)) {
      const value = nextGitWord(text, pos)
      if (value === null) return { hit: false, end: pos }
      pos = value.end
    }
    next = nextGitWord(text, pos)
  }
  if (next === null) return { hit: false, end: pos }
  pos = next.end
  if (next.word.toLowerCase() !== subcommand) return { hit: false, end: pos }
  const valueLetter = subcommand === 'reset' ? 'U' : 'e'
  const valueLong = subcommand === 'reset' ? ['--unified', '--inter-hunk-context', '--pathspec-from-file'] : ['--exclude']
  let letters = ''
  let hard = false
  let dryRun = false
  let paths = false
  for (let option = nextGitWord(text, pos); option !== null; option = nextGitWord(text, pos)) {
    pos = option.end
    const word = option.word
    if (paths) continue
    if (word === '--') {
      paths = true
    } else if (word.startsWith('--')) {
      const name = word.split('=')[0]!.toLowerCase()
      if (subcommand === 'reset' && /^--ha(?:r(?:d)?)?$/.test(name)) hard = true
      if (subcommand === 'clean' && /^--f(?:o(?:r(?:c(?:e)?)?)?)?$/.test(name)) letters += 'f'
      if (subcommand === 'clean' && name === '--dry-run') dryRun = true
      if (valueLong.includes(name) && !word.includes('=')) {
        const value = nextGitWord(text, pos)
        if (value !== null) pos = value.end
      }
    } else if (word.length > 1 && word.startsWith('-')) {
      for (let k = 1; k < word.length; k++) {
        if (word[k] === valueLetter) {
          if (k === word.length - 1) {
            const value = nextGitWord(text, pos)
            if (value !== null) pos = value.end
          }
          break
        }
        letters += word[k]!.toLowerCase()
      }
    }
  }
  if (subcommand === 'reset') return { hit: hard, end: pos }
  dryRun = dryRun || letters.includes('n')
  return { hit: !dryRun && letters.includes('f') && letters.includes('d') && letters.includes('x'), end: pos }
}

/** Offset of the first git command on the line that is `subcommand` with destructive options, wherever the options stand among the revision and other options. */
function destructiveGitIndex(text: string, subcommand: 'reset' | 'clean'): number | null {
  const gitWord = /\bgit(?:\.exe)?(?=\s)/gi
  for (let found = gitWord.exec(text); found !== null; found = gitWord.exec(text)) {
    const scanned = gitCommandDestroys(text, found.index + found[0].length, subcommand)
    if (scanned.hit) return found.index
    // The next candidate starts after the words this scan read, so the work stays linear in the line.
    if (scanned.end > gitWord.lastIndex) gitWord.lastIndex = scanned.end
  }
  return null
}

function destructiveGitResetIndex(text: string): number | null {
  return destructiveGitIndex(text, 'reset')
}

function destructiveGitCleanIndex(text: string): number | null {
  return destructiveGitIndex(text, 'clean')
}

/** Return the first high-confidence shell or commit-message safety violation. */
export function findShellSafetyViolation(command: string): SafetyViolation | null {
  // Quoted text of a search, a print or a download is data for every rule; a script handed to a shell stays whole.
  const text = commandWithDataQuotesBlanked(command)
  for (const rule of DANGEROUS_SHELL_PATTERNS) {
    if ('find' in rule) {
      const at = rule.find(text)
      if (at !== null) return safetyViolation(rule.rule, rule.message, command, at, rule.token)
      continue
    }
    rule.pattern.lastIndex = 0
    let match = rule.pattern.exec(text)
    // A rule with a confirm check is global, so a later match is tried when the first one fails it.
    while (match !== null && rule.confirm !== undefined && !rule.confirm(match)) match = rule.pattern.exec(text)
    if (match !== null) {
      return safetyViolation(rule.rule, rule.message, command, match.index ?? 0, rule.token)
    }
  }
  return findCommitMessageViolation(command)
}


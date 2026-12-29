/** The shell and commit-message safety checks of the Bash pre-hook, kept apart from write_guards.ts so a Bash hook does not load the Write/Edit content guards. */

import { fingerprintContent } from './fingerprint.js'
import { spanEnd } from './hooks_bash_commands.js'
import { markHintShown, wasHintShown } from './session.js'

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
  pattern: RegExp
  confirm?: (match: RegExpExecArray) => boolean
  token: string
  message: string
}> = [
  {
    rule: 'remote-shell-pipeline',
    pattern: /\b(?:curl|wget|iwr|invoke-webrequest)\b[^\r\n;]*?\|\s*(?:sudo\s+)?(?:sh|bash|zsh|dash|pwsh|powershell|iex|invoke-expression)\b/i,
    token: 'downloaded content | shell',
    message: 'Piping downloaded content directly into a shell is blocked.',
  },
  {
    rule: 'root-recursive-delete',
    pattern: /\b(?:sudo\s+)?rm\s+(?<options>(?:-\S*\s+)+)(?:["']?(?:\/+\*?|\$\{?HOME\}?(?:\/+\*?)?)(?:["']\/*\*?)?|~(?:\/+\*?)?)(?=["']*(?:[\s`;&|)]|$))/gi,
    confirm: (match) => recursiveForceOptions(match.groups?.['options'] ?? ''),
    token: 'rm -rf /',
    message: 'Recursive deletion of a filesystem root is blocked.',
  },
  {
    rule: 'destructive-git-reset',
    pattern: /\bgit(?:\.exe)?(?:\s+-[cC]\s+\S+)*\s+reset\s+--hard(?=[\s"'`;&|)]|$)/i,
    token: 'git reset --hard',
    message: 'git reset --hard can discard uncommitted changes and is blocked.',
  },
  {
    rule: 'destructive-git-clean',
    pattern: /\bgit(?:\.exe)?(?:\s+-[cC]\s+\S+)*\s+clean\s+(?=[^\s]*f)(?=[^\s]*d)(?=[^\s]*x)-[^\s]+(?:\s|$)/i,
    token: 'git clean -fdx',
    message: 'git clean -fdx can permanently remove untracked files and is blocked.',
  },
]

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

/** One git command's own arguments: up to the first unquoted separator, or the whole tail after a heredoc. */
function ownSimpleCommandArgs(rest: string): string {
  if (HEREDOC_OPENER.test(rest)) return rest
  for (let i = 0; i < rest.length; i++) {
    const c = rest.charAt(i)
    if (c === '"' || c === "'" || c === '`' || (c === '$' && rest.charAt(i + 1) === '(')) i = spanEnd(rest, i) - 1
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
const RUNNING_WORDS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'pwsh', 'powershell', 'cmd', 'xargs', 'eval', 'source', 'python', 'python3', 'node', 'perl', 'ruby', 'php', 'ssh', 'ash', 'mksh', 'busybox', 'csh', 'tcsh', 'nu', 'deno', 'bun', 'tclsh', 'osascript', 'wsl', 'su', 'sudo', 'doas', 'env', 'nohup', 'timeout', 'nice', 'docker', 'podman', 'kubectl'])

/** Words that may precede a command word without being one (`while read …; do $c; done`). */
const SHELL_KEYWORDS = new Set(['do', 'then', 'else', 'elif', 'if', 'while', 'until', 'time', '!', 'exec', 'builtin', 'command'])

/** Builtins that change the shell itself, so a quoted argument on the same line may be run by a function they define. */
const SHELL_STATE_WORDS = new Set(['.', 'source', 'eval', 'exec'])

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/

/** How a simple command's effective command word runs: `shell` changes the shell or runs a variable or quoted word, `running` starts a child that runs its quoted arguments, `data` only prints or searches them. */
type CommandKind = 'running' | 'shell' | 'data' | 'last-data' | 'other'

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
  return DATA_ARGUMENT_COMMANDS.has(name) ? 'data' : 'other'
}

/** `git grep` and `git log` search their pattern and never run it, unless an option names a program (`-O<pager>`, `--open-files-in-pager`) or an option before the subcommand (`-c alias.grep=!cmd`) changes what the subcommand is. */
function gitSearchKind(rest: ShellWord[]): CommandKind {
  const sub = rest[0]
  if (sub === undefined || sub.quoted || (sub.text !== 'grep' && sub.text !== 'log')) return 'other'
  return rest.some((word) => word.text.startsWith('-O') || word.text.startsWith('--open')) ? 'other' : 'data'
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

/** Blanks quoted arguments of data-only commands to spaces (same length) so rules scan what the shell runs. */
function commandWithDataQuotesBlanked(command: string): string {
  // --pre and --pager name a program to run, and a process substitution runs its inner text, so the command stays whole.
  if (command.includes('--pre') || command.includes('--pager') || /[<>]\(/.test(command)) return command
  const commands = simpleCommands(command)
  const kinds = commands.map((simple) => classifyCommand(simple.words))
  // A shell-state builtin or a variable command can define a function that runs a data command's quoted argument.
  if (kinds.includes('shell')) return command
  const view = command.split('')
  for (const [k, simple] of commands.entries()) {
    if (kinds[k] !== 'data' && kinds[k] !== 'last-data') continue
    if (runsLater(commands, kinds, k) || (kinds[k] === 'last-data' && commands.some((later, j) => j > k && later.words.length > 0))) continue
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

/** Return the first high-confidence shell or commit-message safety violation. */
export function findShellSafetyViolation(command: string): SafetyViolation | null {
  for (const rule of DANGEROUS_SHELL_PATTERNS) {
    const text = rule.rule === 'destructive-git-reset' || rule.rule === 'root-recursive-delete' ? commandWithDataQuotesBlanked(command) : command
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


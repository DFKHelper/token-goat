/** Decides whether a PreToolUse input rewrite may ship, and whether it may carry Claude Code's `permissionDecision: "allow"`, so that rewriting a tool call never changes the permission outcome the user's own rules give the ORIGINAL call. Claude Code evaluates its permission rules against a hook's `updatedInput`, not the input the model wrote (claude.exe 2.1.289: the PreToolUse result's `updatedInput` replaces the input before `canUseTool` runs, and an `allow` logs "Hook approved tool use ..., bypassing permission prompt"), so a `token-goat compress -c '<cmd>'` wrapper or a shrunk image's temp path is what a `Bash(curl *)` or `Read(./private/**)` rule gets matched against. Answering every rewrite with `allow`, as serializeOutput once did, therefore skipped the user's prompt for any wrapped command and let deny and ask rules miss. Every rewriteInput producer routes through {@link permissionNeutralRewrite}: it returns null (do not rewrite) whenever a deny or ask rule could match the original call, or the settings cannot be read; `approve` only when the original call is provably auto-allowed anyway and no auto-mode classifier would have reviewed it (a trusted allow rule matching a simple command, Claude Code's built-in read-only commands, a Read inside the working directory); otherwise a rewrite with no decision, which Claude Code runs through its normal permission flow. In auto and bypassPermissions a rewrite must never add a prompt, so there it is approved or skipped, never deferred: auto mode skips every rewrite, and bypassPermissions approves one only when claude_hidden_rules.ts finds no rule source the hook cannot read (a host's canUseTool, --disallowedTools, a skill's disallowed-tools, a PermissionRequest hook adding session rules). Losing a compression is fine; bypassing a user's rule is not, so every doubt resolves to null. On Copilot CLI, opencode and Grok, whose shell rules no hook can read, a shell rewrite never ships. Settings sources and precedence are from https://code.claude.com/docs/en/settings, https://code.claude.com/docs/en/managed-settings and https://code.claude.com/docs/en/permissions. Node built-ins plus the config-dir accessor, paths.ts's share check, path_containment.ts's containment and case fold, nested_worktrees.ts's common git dir, util.ts's runGit and types only, all already on every hook's path, so every hook can import it without dragging a subsystem onto the hook's eager path; Codex's rules parser lives in codex_rules.ts, imported dynamically by loadCodexRules, and the hidden-source check in claude_hidden_rules.ts, imported dynamically by loadHiddenRuleCheck. */

import { execFile, spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { detectHarness } from './bridges/registry.js'
import type { HarnessName } from './bridges/types.js'
import { claudeConfigDir } from './claude_config_dir.js'
import { stripBom } from './encoding.js'
import { checkoutRoots } from './nested_worktrees.js'
import { hookBudgetMs } from './hook_budget.js'
import { foldPathForContainment, isInsideRoot } from './path_containment.js'
import { isUncOrDevicePath } from './paths.js'
import type * as HiddenRules from './claude_hidden_rules.js'
import type { HookOutput } from './types.js'
import { runGit } from './util.js'
import { windowsSystem32Exe } from './windows_system32.js'

/** What is being rewritten: a shell command wrapped to run under `token-goat compress` (`shell-wrap`), a shell search replaced by a read-only token-goat query (`shell-query`), a Read pointed at a shrunk copy (`read`), or a subagent prompt with a briefing appended (`agent`). */
export type RewriteKind = 'shell-wrap' | 'shell-query' | 'read' | 'agent'

/** `skip`: do not rewrite. `rewrite`: rewrite with no permission decision. `approve`: rewrite and answer `allow`, because the original call would have run without a prompt anyway. */
export type RewriteVerdict = 'skip' | 'rewrite' | 'approve'

/** One permission rule as written in a settings file. `tool` is undefined for a rule that does not parse, which a deny or ask list treats as matching everything. `trustedAllow` says whether an allow rule may prove a call auto-allowed: true only for a source Claude Code is known to apply. */
export interface PermissionRule {
  readonly raw: string
  readonly tool: string | undefined
  readonly content: string | undefined
  readonly trustedAllow: boolean
  /** The settings file (or registry key) the rule was read from, where the caller knows it. */
  readonly source?: string
}

/** The merged rules of every settings source, deny and ask from every file that could apply, allow only from files Claude Code reads for this working directory. */
export interface PermissionSnapshot {
  readonly allow: readonly PermissionRule[]
  readonly deny: readonly PermissionRule[]
  readonly ask: readonly PermissionRule[]
  readonly blockReadsOutside: boolean
  /** Whether any settings file registers a PermissionRequest hook, whose answers can add session rules no file shows. */
  readonly permissionHooks: boolean
}

/** One parsed settings document and the role it plays. `managedGroup` names the managed delivery mechanism it came from, since Claude Code applies only one of those unless told to merge. */
export interface SettingsDoc {
  readonly role: 'managed' | 'user' | 'project' | 'local' | 'ancestor'
  readonly json: Record<string, unknown>
  readonly managedGroup?: string
  /** The file or registry key the document was read from. */
  readonly file?: string
  /** For a local file: false when it is tracked by git or its `.claude` directory is a symlink, the two cases Claude Code does not trust its allow rules in. */
  readonly localTrusted?: boolean | (() => boolean)
}

export interface RewriteRequest {
  readonly kind: RewriteKind
  readonly harness: HarnessName
  /** The hook payload's `permission_mode`. */
  readonly mode: unknown
  readonly cwd: string
  /** The command or file path the model wrote. */
  readonly original: string
  /** The command or file path the rewrite substitutes. */
  readonly rewritten: string
  /** For a Read: whether the original path is inside the working directory, where Claude Code reads without a prompt. */
  readonly insideCwd?: boolean
  /** The hook payload's `agent_type`: the subagent the call came from, whose definition may remove tools by pattern. */
  readonly agentType?: string | undefined
  /** For a shell call: whether Claude Code's PowerShell tool made it. That tool is judged against `PowerShell(...)` rules, which Claude Code never applies to a Bash call (https://code.claude.com/docs/en/permissions.md, PowerShell section); absent means the Bash tool. */
  readonly ps?: boolean
}

/** The payload's `agent_type`, which Claude Code sends from inside a subagent and on the main thread of a session started with `--agent`. */
export function agentTypeOf(raw: Record<string, unknown>): string | undefined {
  const agentType = raw['agent_type']
  return typeof agentType === 'string' ? agentType : undefined
}

const KNOWN_MODES: ReadonlySet<string> = new Set(['default', 'plan', 'acceptEdits', 'auto', 'dontAsk', 'bypassPermissions'])

// Claude Code's built-in read-only commands, which run without a prompt in every mode (https://code.claude.com/docs/en/permissions#read-only-commands). `find` and `git` are handled apart: both have write-capable forms.
const READ_ONLY_PLAIN: ReadonlySet<string> = new Set(['ls', 'cat', 'echo', 'pwd', 'head', 'tail', 'grep', 'wc', 'which', 'diff', 'stat', 'du'])
const READ_ONLY_FIRST_WORDS: ReadonlySet<string> = new Set([...READ_ONLY_PLAIN, 'find', 'git', 'cd'])
const GIT_READ_SUBCOMMANDS: ReadonlySet<string> = new Set(['status', 'diff', 'log', 'show'])
const GIT_READ_FLAG = /^(?:-s|--short|-b|--branch|--porcelain(?:=v[12])?|--stat|--shortstat|--numstat|--name-only|--name-status|--cached|--staged|-p|--patch|--no-patch|--oneline|--graph|--decorate|--all|--no-color|--summary|-n\d*|-\d+|--max-count=\d+|--format=\S*|--pretty=\S*|--)$/
const FIND_WRITE_FLAGS: ReadonlySet<string> = new Set(['-exec', '-execdir', '-ok', '-okdir', '-delete', '-fprint', '-fprint0', '-fprintf', '-fls'])
// Wrappers Claude Code strips before matching, exec wrappers no prefix rule approves, and shells or launchers that run their argument as a command: a command starting with any of them is never proven allowed here.
const UNPROVABLE_FIRST_WORDS: ReadonlySet<string> = new Set(['timeout', 'time', 'nice', 'nohup', 'stdbuf', 'command', 'builtin', 'noglob', 'xargs', 'watch', 'setsid', 'ionice', 'flock', 'env', 'sudo', 'doas', 'exec', 'eval', 'source', '.', 'sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'pwsh', 'powershell', 'cmd', 'cmd.exe', 'nocorrect'])
// Paths Claude Code's safety check guards even under an allow rule or bypassPermissions (https://code.claude.com/docs/en/permission-modes): a command naming one is never rewritten, since the wrapper would hide the path from that check.
const PROTECTED_PATH_FRAGMENTS: readonly string[] = ['.git', '.config/git', '.vscode', '.idea', '.husky', '.cargo', '.devcontainer', '.yarn', '.mvn', '.claude', '.bashrc', '.zshrc', '.profile', '.envrc', '.npmrc', '.pnp.', 'bunfig.toml', '.bazelrc', '.pre-commit-config.yaml', 'lefthook.yml', '.mcp.json']
// rm and rmdir on a critical path prompt in every mode, whatever a hook answers, including inside `bash -c` and `$()`: never hidden inside a wrapper.
const RM_WORD = /(?:^|[^a-z0-9_.-])(?:rm|rmdir)(?:[^a-z0-9_-]|$)/
/** Whether text names rm or rmdir or a path Claude Code protects: the two checks decideShell makes on a command as typed, for a caller that must make them on what the shell will run once its quoting is removed. */
export function namesRmOrProtectedPath(text: string): boolean {
  const lowered = text.toLowerCase()
  return RM_WORD.test(lowered) || PROTECTED_PATH_FRAGMENTS.some((p) => lowered.includes(p))
}
const INTERPRETER_WORDS: ReadonlySet<string> = new Set(['python', 'python3', 'py', 'node', 'deno', 'bun', 'perl', 'ruby', 'php', 'lua', 'awk', 'gawk', 'busybox', 'ssh'])
/** Whether a command is plain words with no operator, expansion, glob, brace or escape, and none of them a shell, launcher or interpreter (path prefix and .exe ignored): quoted text holding a shell metacharacter (a bare word cannot, so any such word was quoted) is code a launcher such as `git -c 'alias.x=!{r,}m x'` or `sed '1e ...'` may run, and the lexical checks cannot read it. */
export function isSimpleCommand(command: string): boolean {
  const words = simpleWords(command)
  return words !== null && !words.some((w) => /[{}[\]*?~!#|;&<>()^]/.test(w)) && !words.some((w, i) => { const base = (w.split('/').pop() ?? w).toLowerCase().replace(/\.exe$/, ''); return (base !== '.' || i === 0) && (UNPROVABLE_FIRST_WORDS.has(base) || INTERPRETER_WORDS.has(base)) })
}
const FILE_RULE_TOOLS: readonly string[] = ['read', 'edit', 'write', 'multiedit', 'notebookedit']
const BASH_COMMAND_CEILING = 10_000

/** A mode string Claude Code documents, `default` when the payload carries none, null for anything else. */
function normalizedMode(mode: unknown): string | null {
  if (mode === undefined || mode === null || mode === '') return 'default'
  return typeof mode === 'string' && KNOWN_MODES.has(mode) ? mode : null
}

/** Split `Tool(content)` the way a settings file writes a rule. */
export function parseRule(raw: unknown, trustedAllow: boolean, source?: string): PermissionRule {
  const src = source === undefined ? {} : { source }
  if (typeof raw !== 'string') {
    return { raw: String(raw), tool: undefined, content: undefined, trustedAllow: false, ...src }
  }
  const m = /^([A-Za-z0-9_*.-]+)(?:\(([\s\S]*)\))?$/.exec(raw.trim())
  if (m === null) return { raw, tool: undefined, content: undefined, trustedAllow: false, ...src }
  return { raw, tool: m[1], content: m[2], trustedAllow, ...src }
}

/** Whether `text` matches `pattern` whole, where `*` stands for any run of characters and everything else is literal. A settings file is not token-goat's to trust, so this walks the two strings with one backtrack point rather than compiling the pattern into a regex: its cost is bounded by the product of the lengths, never exponential. */
function wildcardMatches(pattern: string, text: string): boolean {
  let p = 0
  let t = 0
  let star = -1
  let resume = 0
  while (t < text.length) {
    if (p < pattern.length && pattern[p] !== '*' && pattern[p] === text[t]) {
      p++
      t++
    } else if (p < pattern.length && pattern[p] === '*') {
      star = p++
      resume = t
    } else if (star >= 0) {
      p = star + 1
      t = ++resume
    } else {
      return false
    }
  }
  while (p < pattern.length && pattern[p] === '*') p++
  return p === pattern.length
}

/** Whether a rule's tool name names one of `names` (lowercase), honoring a `*` in the rule's tool name and Claude Code's case-insensitive matching for deny and ask. */
export function ruleToolIs(rule: PermissionRule, names: readonly string[]): boolean {
  if (rule.tool === undefined) return false
  const tool = rule.tool.toLowerCase()
  return names.some((n) => wildcardMatches(tool, n))
}

/** The texts a rule's literal pieces are searched in: lowercased, quotes dropped, once with each backslash read as a separator and once with it dropped, since a shell drops an escaping backslash and a Windows path uses it as a separator. */
export function haystacks(parts: readonly string[]): string[] {
  const base = parts.join('\n').toLowerCase().replace(/["']/g, '')
  return [base.split('\\').join('/'), base.split('\\').join('')]
}

/** The spelling Claude Code also checks a path rule against: the path resolved against `cwd` through every symlink, Windows junction and 8.3 short name (https://code.claude.com/docs/en/permissions#symlinks: a deny rule applies when either the requested path or the file it resolves to matches). A path that does not exist yet is spelled through its nearest existing ancestor's real path; empty when the real spelling is the one already written. */
function realSpellings(p: string, cwd: string): string[] {
  const abs = path.resolve(cwd, p)
  // Never touch a network share or device path: resolving one connects to the host, and Windows hands it the user's credentials.
  if (isUncOrDevicePath(p) || isUncOrDevicePath(abs)) return []
  let existing = abs
  for (let depth = 0; depth < 64; depth++) {
    try {
      const real = path.join(fs.realpathSync.native(existing), path.relative(existing, abs))
      const same = process.platform === 'win32' ? real.toLowerCase() === abs.toLowerCase() : real === abs
      return same ? [] : [real]
    } catch {
      // Not there yet (a redirection target, a directory a command will create): spell it through its parent.
    }
    const parent = path.dirname(existing)
    if (parent === existing) break
    existing = parent
  }
  return []
}

/** The words of a shell command that could name a file, for {@link realSpellings}: split at whitespace, quotes and shell operators, flags dropped, capped so a long command costs a bounded number of filesystem calls. */
export function shellPathWords(command: string): string[] {
  return command.split(/[\s;&|<>()=,'"`]+/).filter((w) => w !== '' && !w.startsWith('-')).slice(0, 64)
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[a-z0-9]/.test(ch)
}

/** One literal piece of a Bash rule's content, and whether a `*` touches its left or right end, where Claude Code's glob lets the match run on into a word. */
export interface RulePiece {
  readonly text: string
  readonly openLeft: boolean
  readonly openRight: boolean
}

/** Whether `piece` occurs in `text` with no letter or digit beside it on any side a `*` does not touch. */
export function containsPiece(text: string, piece: RulePiece): boolean {
  let at = text.indexOf(piece.text)
  while (at >= 0) {
    if ((piece.openLeft || !isWordChar(text[at - 1])) && (piece.openRight || !isWordChar(text[at + piece.text.length]))) return true
    at = text.indexOf(piece.text, at + 1)
  }
  return false
}

/** Whether a Bash rule could match a command these haystacks were built from: every literal piece of its content appears, bounded as a word except where a `*` touches it (`curl*` covers `curlie`). Over-matching is the safe direction, so a rule with no literal piece matches everything. */
function bashRuleMayMatch(rule: PermissionRule, hays: readonly string[]): boolean {
  if (rule.content === undefined) return true
  const pieces: RulePiece[] = []
  for (const token of rule.content.replace(/:\*\s*$/, ' ').split(/\s+/)) {
    const bits = token.split('*')
    bits.forEach((bit, i) => {
      const text = bit.replace(/["'\\]/g, '').toLowerCase()
      if (text !== '') pieces.push({ text, openLeft: i > 0, openRight: i < bits.length - 1 })
    })
  }
  if (pieces.length === 0) return true
  return pieces.every((p) => hays.some((h) => containsPiece(h, p)))
}

/** Whether a Read/Edit path rule could match a path named in these haystacks: the literal pieces of its last non-wildcard path segment all appear. A pattern using braces, brackets or backslashes is assumed to match. */
function pathRuleMayMatch(rule: PermissionRule, hays: readonly string[]): boolean {
  const content = rule.content
  if (content === undefined) return true
  if (/[{}[\]\\]/.test(content)) return true
  const segments = content.replace(/^(?:\/\/|~\/|\.\/|\/)/, '').split('/')
  for (let i = segments.length - 1; i >= 0; i--) {
    const pieces = (segments[i] ?? '').split(/[*?]+/).filter((p) => p !== '').map((p) => p.toLowerCase())
    if (pieces.length > 0) return pieces.every((p) => hays.some((h) => h.includes(p)))
  }
  return true
}

/** Claude Code's Bash rule glob against a whole simple command: `*` stands for any text, and a trailing ` *` or legacy `:*` also matches the bare command. Case-sensitive, as an allow match must be no looser than Claude Code's own. */
function bashGlobMatches(content: string, command: string): boolean {
  if (!content.endsWith(':*') && !content.endsWith(' *')) return wildcardMatches(content, command)
  const prefix = content.slice(0, -2)
  return wildcardMatches(prefix, command) || wildcardMatches(`${prefix} *`, command) || wildcardMatches(`${prefix}\t*`, command)
}

/** The words of a command with no shell operators, expansions, globs or escapes: single-quoted text, double-quoted text free of `$`, backticks, backslashes and `!`, and bare words from a conservative character set. Null for anything else. */
function simpleWords(command: string): string[] | null {
  const words: string[] = []
  let current = ''
  let inWord = false
  for (let i = 0; i < command.length; i++) {
    const ch = command[i] as string
    if (ch === ' ' || ch === '\t') {
      if (inWord) words.push(current)
      current = ''
      inWord = false
      continue
    }
    inWord = true
    if (ch === "'" || ch === '"') {
      const close = command.indexOf(ch, i + 1)
      if (close < 0) return null
      const quoted = command.slice(i + 1, close)
      if (ch === '"' && /[$`\\!]/.test(quoted)) return null
      current += quoted
      i = close
      continue
    }
    if (!/[A-Za-z0-9_./:=@%+,-]/.test(ch)) return null
    current += ch
  }
  if (inWord) words.push(current)
  return words.length > 0 ? words : null
}

/** Whether Claude Code would run this command with no prompt whatever the mode: a simple command that a trusted allow rule matches, or one of its built-in read-only commands in a form with no write-capable flag. */
function provenAllowed(snapshot: PermissionSnapshot, command: string): boolean {
  if (command.length > BASH_COMMAND_CEILING) return false
  const words = simpleWords(command)
  if (words === null) return false
  const first = words[0] as string
  if (first.includes('=') || UNPROVABLE_FIRST_WORDS.has(first)) return false
  if (first === 'find' && words.some((w) => FIND_WRITE_FLAGS.has(w))) return false
  if (READ_ONLY_PLAIN.has(first)) return true
  if (first === 'git' && GIT_READ_SUBCOMMANDS.has(words[1] ?? '') && words.slice(2).every((w) => !w.startsWith('-') || GIT_READ_FLAG.test(w))) return true
  // The trust answer can start git, so it is read last, only for a Bash rule whose text matches.
  return snapshot.allow.some((r) => r.tool === 'Bash' && (r.content === undefined || bashGlobMatches(r.content, command)) && r.trustedAllow)
}

/** Whether every subcommand of a possibly compound command starts with a word from Claude Code's read-only set, so the original may well have run with no prompt and the wrapper would add one. */
function allSubcommandsReadOnly(command: string): boolean {
  const parts = command.split(/&&|\|\||[;|\n]/).map((p) => p.trim()).filter((p) => p !== '')
  if (parts.length === 0) return false
  return parts.every((p) => {
    const first = /^\S+/.exec(p.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*/, ''))?.[0] ?? ''
    return READ_ONLY_FIRST_WORDS.has(first.replace(/["']/g, ''))
  })
}

function decideShell(snapshot: PermissionSnapshot, req: RewriteRequest, mode: string): RewriteVerdict {
  if (snapshot.blockReadsOutside) return 'skip'
  const original = req.original.trim()
  const lowered = original.toLowerCase()
  if (RM_WORD.test(lowered)) return 'skip'
  if (PROTECTED_PATH_FRAGMENTS.some((p) => lowered.includes(p))) return 'skip'
  // A symlink, junction or short name in a path the command names hides the real spelling a rule or the protected-path check is written for: Claude Code checks both spellings, the wrapper shows it neither.
  const linked = shellPathWords(original).flatMap((w) => realSpellings(w, req.cwd).map((real) => ({ real, lexical: path.resolve(req.cwd, w) })))
  if (linked.some(({ real, lexical }) => PROTECTED_PATH_FRAGMENTS.some((p) => haystacks([real])[0]?.includes(p) === true && haystacks([lexical])[0]?.includes(p) !== true))) return 'skip'
  const hays = haystacks([req.cwd, original, req.rewritten])
  const realHays = haystacks(linked.map(({ real }) => real))
  const expands = /[$`\\]/.test(original)
  const pathExpands = /[$`~*?[]/.test(original)
  for (const rule of [...snapshot.deny, ...snapshot.ask]) {
    // Claude Code matches a PowerShell rule after canonicalizing cmdlet aliases (`PowerShell(Remove-Item *)` also stops `rm`, `del` and `ri`) and after parsing the script's AST, which a search of the text cannot follow: any such rule leaves the call alone.
    if (rule.tool === undefined || (req.ps && ruleToolIs(rule, ['powershell']))) return 'skip'
    if (ruleToolIs(rule, ['bash'])) {
      if (expands || bashRuleMayMatch(rule, hays)) return 'skip'
    } else if (ruleToolIs(rule, FILE_RULE_TOOLS)) {
      // Read and Edit rules also apply to file commands in Bash (`cat`, `sed`, `tee`, redirections), which the wrapper would hide.
      if (pathExpands || pathRuleMayMatch(rule, hays) || (linked.length > 0 && pathRuleMayMatch(rule, realHays))) return 'skip'
    }
  }
  // bypassPermissions runs the original with no prompt, so allow rules decide nothing there: decideRewrite turns this into an allow or a skip.
  if (mode === 'bypassPermissions') return 'rewrite'
  // plan mode runs the auto-mode classifier by default, which reviews even read-only commands: an allow there would skip the review, so the wrapper is left to it. provenAllowed reads Bash allow rules and Bash's read-only commands, which decide nothing for a PowerShell call.
  if (mode !== 'plan' && !req.ps && provenAllowed(snapshot, original)) return 'approve'
  // dontAsk turns a prompt into a denial, so an unproven wrapper could refuse a call a rule we cannot see allowed.
  if (mode === 'dontAsk') return 'skip'
  const allowHays = req.kind === 'shell-wrap' ? hays : haystacks([original])
  for (const rule of snapshot.allow) {
    if (!ruleToolIs(rule, req.ps ? ['bash', 'powershell'] : ['bash'])) continue
    // An exact rule naming this very wrapper is the user approving it ("don't ask again" saves one): Claude Code applies it to the wrapper itself.
    if (req.kind === 'shell-wrap' && rule.content !== undefined && !rule.content.includes('*') && rule.content === req.rewritten) continue
    // A wildcard rule covering the wrapper would auto-run a command the user never allowed; one covering the original means the wrapper would add a prompt it never had.
    if (bashRuleMayMatch(rule, allowHays)) return 'skip'
  }
  if (allSubcommandsReadOnly(original)) return 'skip'
  return 'rewrite'
}

/** Whether a deny or ask rule could refuse or prompt for a read of a path named in these haystacks: a Read rule whose path could match, or a rule this module could not parse. */
function readRuleMayCover(snapshot: PermissionSnapshot, hays: readonly string[]): boolean {
  for (const rule of [...snapshot.deny, ...snapshot.ask]) {
    if (rule.tool === undefined) return true
    if (ruleToolIs(rule, ['read']) && pathRuleMayMatch(rule, hays)) return true
  }
  return false
}

function decideRead(snapshot: PermissionSnapshot, req: RewriteRequest): RewriteVerdict {
  if (snapshot.blockReadsOutside) return 'skip'
  // The real spellings too: a junction or short name in the original would otherwise hide the directory a rule names, while the copy's temp path carries none of it.
  if (readRuleMayCover(snapshot, haystacks([req.original, req.rewritten, ...realSpellings(req.original, req.cwd), ...realSpellings(req.rewritten, req.cwd)]))) return 'skip'
  if (req.harness !== 'claudecode') return 'rewrite'
  // The temp copy is outside the working directory, so Claude Code would prompt for it: approved only for an original it reads with no prompt.
  return req.insideCwd === true ? 'approve' : 'skip'
}

function decideAgent(snapshot: PermissionSnapshot): RewriteVerdict {
  for (const rule of [...snapshot.deny, ...snapshot.ask]) {
    if (rule.tool === undefined) return 'skip'
    // Agent rules match the subagent type, which the rewrite leaves alone; a rule with a pattern this module cannot read is assumed to look further.
    if (ruleToolIs(rule, ['agent', 'task']) && rule.content !== undefined && /[:*]/.test(rule.content)) return 'skip'
  }
  return 'rewrite'
}

/** Whether an entry point names a host other than the terminal CLI: a value that is set and is not cli or sdk-cli. */
function isOtherHostEntry(entrypoint: string | undefined): boolean {
  return entrypoint !== undefined && entrypoint !== '' && !/^(sdk-)?cli$/.test(entrypoint)
}

let unseenRules: ReturnType<typeof HiddenRules.hiddenRules> | undefined
let primeAhead = false

/** The pure decision, given the merged settings (null when any source could not be read). In auto and bypassPermissions no rewrite may ever add a prompt, so a verdict there is only `skip` or `approve`: auto mode always skips, since its classifier reviews the call a hook allow would wave through and a deferred wrapper is a call it may stop to ask about; bypassPermissions approves a rewrite only when no rule source the hook cannot read could apply (`hidden`, which is true until loadHiddenRuleCheck has run), and skips otherwise; every other mode withholds an `approve` when a PermissionRequest hook or `hidden` (asked for the files only) says a skill or plugin could add a rule, and on Claude Code also when `lineRules` says the claude command line could (a CLI session that names a flag not known to be harmless or whose command line cannot be read), leaving a host's session to the files alone; until the check is loaded every session counts but one whose CLAUDE_CODE_ENTRYPOINT names a host other than the terminal CLI, as the loaded check does, so an unset entry point takes the strict path either way. */
export function decideRewrite(snapshot: PermissionSnapshot | null, req: RewriteRequest, hidden: (req: RewriteRequest, filesOnly: boolean) => boolean = (r, filesOnly) => unseenRules?.hidden(r.cwd, r.agentType, filesOnly) ?? true, lineRules: (req: RewriteRequest) => boolean = () => unseenRules?.lineRules() ?? !isOtherHostEntry(process.env['CLAUDE_CODE_ENTRYPOINT'])): RewriteVerdict {
  if (snapshot === null) return 'skip'
  const mode = req.harness === 'claudecode' ? normalizedMode(req.mode) : 'default'
  if (mode === null || mode === 'auto') return 'skip'
  let verdict: RewriteVerdict
  switch (req.kind) {
    case 'shell-wrap':
    case 'shell-query':
      verdict = decideShell(snapshot, req, mode)
      break
    case 'read':
      verdict = decideRead(snapshot, req)
      break
    case 'agent':
      verdict = decideAgent(snapshot)
  }
  if (verdict === 'skip') return verdict
  // Any other mode approves too (a proven allow, a read in the working directory), and the rules in no settings file are the same ones: the claude command line adds some (--disallowedTools, --settings), and a skill's `disallowed-tools` or a PermissionRequest hook adds others. A call they could refuse is left to Claude Code to judge as it stands. The command line is asked of the terminal CLI only, and the files of Claude Code and VS Code alike.
  if (mode !== 'bypassPermissions') return verdict === 'approve' && ((req.harness === 'claudecode' && lineRules(req)) || snapshot.permissionHooks || hidden(req, true)) ? 'skip' : verdict
  return snapshot.permissionHooks || hidden(req, false) ? 'skip' : 'approve'
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

/** Merge parsed settings documents into one snapshot. Throws on a malformed `permissions` block, which the caller turns into a skip. */
export function snapshotFromDocs(docs: readonly SettingsDoc[]): PermissionSnapshot {
  const allow: PermissionRule[] = []
  const deny: PermissionRule[] = []
  const ask: PermissionRule[] = []
  let blockReadsOutside = false
  const managedGroups = new Set(docs.filter((d) => d.role === 'managed').map((d) => d.managedGroup ?? 'managed'))
  const managedOnly = docs.some((d) => d.role === 'managed' && d.json['allowManagedPermissionRulesOnly'] !== undefined && d.json['allowManagedPermissionRulesOnly'] !== false)
  let permissionHooks = false
  for (const doc of docs) {
    if (asObject(doc.json['hooks'])?.['PermissionRequest'] !== undefined) permissionHooks = true
    const permissions = doc.json['permissions']
    if (permissions === undefined) continue
    const perms = asObject(permissions)
    if (perms === null) throw new Error(`${doc.file ?? 'a settings file'}: permissions is not an object`)
    const block = perms['blockReadsOutsideWorkingDirectories']
    if (block !== undefined && block !== false) blockReadsOutside = true
    let trusted: boolean
    switch (doc.role) {
      case 'managed':
        // Claude Code applies one managed source unless told to merge, so a managed allow proves nothing when several are present.
        trusted = managedGroups.size === 1
        break
      case 'user':
        trusted = !managedOnly
        break
      case 'local':
        trusted = !managedOnly && (doc.localTrusted === true || typeof doc.localTrusted === 'function')
        break
      default:
        trusted = false
    }
    for (const [key, list] of [['allow', allow], ['deny', deny], ['ask', ask]] as const) {
      const entries = perms[key]
      if (entries === undefined) continue
      if (!Array.isArray(entries)) {
        throw new Error(`${doc.file ?? 'a settings file'}: permissions.${key} is not an array`)
      }
      // An ancestor directory's settings are not ones Claude Code applies to this session, so only their restrictions count.
      if (key === 'allow' && doc.role === 'ancestor') continue
      for (const entry of entries) {
        const rule = parseRule(entry, key === 'allow' && trusted, doc.file)
        // A trust that is a function is asked on the first read of an allow rule, so a snapshot nobody reads one from never asks git.
        if (typeof doc.localTrusted === 'function' && rule.trustedAllow) Object.defineProperty(rule, 'trustedAllow', { enumerable: true, get: doc.localTrusted })
        list.push(rule)
      }
    }
  }
  return { allow, deny, ask, blockReadsOutside, permissionHooks }
}

/** Test isolation only: tests/setup/isolate-home.ts puts a predicate under this global symbol so a unit test reads neither this machine's managed policy nor the developer's own `.claude` files above its fixture. It is given a file path, or `registry:<key>` for a Windows policy key. A global symbol rather than a module variable so a test's vi.resetModules() keeps it; the shipped CLI never sets it. */
const SOURCE_FILTER_SLOT = Symbol.for('token-goat.permission-source-filter')

export function sourceAllowed(source: string): boolean {
  const filter = (globalThis as unknown as Record<symbol, unknown>)[SOURCE_FILTER_SLOT]
  return typeof filter !== 'function' || (filter as (source: string) => unknown)(source) === true
}

/** A source file and its identity (size and mtime, or `missing`) at the moment it was read. */
export type SourceStamp = readonly [file: string, stamp: string]
let stampLog: SourceStamp[] | null = null

function stampOf(file: string): string {
  try {
    const st = fs.statSync(file)
    return `${st.size}:${st.mtimeMs}`
  } catch {
    return 'missing'
  }
}

/** Whether every stamped source still has the identity it was read with; a missing file is its own state. */
export function stampsCurrent(stamps: readonly SourceStamp[]): boolean {
  return stamps.every(([file, stamp]) => stampOf(file) === stamp)
}

/** What {@link recordingSourceStamps} returns: the value or the error `fn` threw, and each source's stamp. */
export interface StampedRun<T> {
  readonly value: T | undefined
  readonly error: unknown
  readonly stamps: SourceStamp[]
}

/** Runs `fn` and returns its value with the stamp of each settings source it read, taken before the read. */
export function recordingSourceStamps<T>(fn: () => T): StampedRun<T> {
  const prev = stampLog
  const mine: SourceStamp[] = []
  stampLog = mine
  try {
    return { value: fn(), error: undefined, stamps: mine }
  } catch (error) {
    return { value: undefined, error, stamps: mine }
  } finally {
    stampLog = prev
  }
}

/** A file's text, or the names in a directory: undefined when it does not exist or a test's source filter hides it, throws when it exists but cannot be read. */
export function readIfExists(file: string, list: true): string[] | undefined
export function readIfExists(file: string): string | undefined
export function readIfExists(file: string, list?: true): string | string[] | undefined {
  if (!sourceAllowed(file)) return undefined
  stampLog?.push([file, stampOf(file)])
  try {
    return list === true ? fs.readdirSync(file) : fs.readFileSync(file, 'utf8')
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined
    throw err
  }
}

/** Parse one settings file: undefined when it does not exist, throws when it exists but cannot be read or is not a JSON object. */
function readSettingsFile(file: string): Record<string, unknown> | undefined {
  const text = readIfExists(file)
  if (text === undefined) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(stripBom(text))
  } catch (err) {
    throw new Error(`${file} is not valid JSON`, { cause: err })
  }
  const json = asObject(parsed)
  if (json === null) throw new Error(`${file} is not a JSON object`)
  return json
}

// reg exits 1 for a missing key and for one it may not read, and words both by locale; a key is absent when reg gives the English not-found message, or else only when it repeats the message a key that cannot exist gives (asked once, lazily), and that key sits under HKLM where a user cannot create it, so no deny-read ACL planted on a sentinel can make a denied policy key read as absent. Nothing is saved, as a file the user can write could hide a deny. reg is run by absolute path from the validated Windows folder, so neither PATH nor the working directory can stand in; with no reg.exe there the spawn fails and the policy is unreadable.
const REG_ABSENT = 'ERROR: The system was unable to find the specified registry key or value.'
const REG_SENTINEL = 'HKLM\\SOFTWARE\\TokenGoatNoSuchKey'
const REG_OPTS = { encoding: 'utf8', windowsHide: true, timeout: 5000 } as const
const regArgs = (key: string): string[] => ['query', key, '/v', 'Settings']
type RegResult = { readonly status: number | null; readonly stdout: string; readonly stderr: string }
const NOT_READ_IN_TIME = 'the permission settings were not read in time'
/** Throws once an epoch-ms deadline has passed: the expiry every permission read reports. */
function checkDeadlineAt(deadlineAt: number | undefined): void {
  if (deadlineAt !== undefined && Date.now() > deadlineAt) {
    throw new Error(NOT_READ_IN_TIME)
  }
}
/** One reg query, refused once the deadline or a hook's budget is spent, and waiting no longer than the time left. */
function regQuery(key: string, deadlineAt?: number): RegResult {
  checkDeadlineAt(deadlineAt)
  const budget = hookBudgetMs()
  if (budget !== undefined && budget <= 0) throw new Error(NOT_READ_IN_TIME)
  const left = deadlineAt === undefined ? REG_OPTS.timeout : Math.max(1, deadlineAt - Date.now())
  const timeout = Math.min(REG_OPTS.timeout, left, budget ?? REG_OPTS.timeout)
  return spawnSync(windowsSystem32Exe('reg.exe'), regArgs(key), { ...REG_OPTS, timeout, killSignal: 'SIGKILL' })
}
/** The same query without blocking the event loop, for the resident hook server's refresh: a timeout, a spawn failure or an oversized answer has no exit code, so it reads as unreadable just as the synchronous query's null status does. */
function regQueryAsync(key: string): Promise<RegResult> {
  return new Promise((resolve) => {
    execFile(windowsSystem32Exe('reg.exe'), regArgs(key), REG_OPTS, (err, stdout, stderr) => {
      const status = err === null ? 0 : typeof err.code === 'number' && err.killed !== true ? err.code : null
      resolve({ status, stdout, stderr })
    })
  })
}
const sentinelMessage = (res: RegResult): string => (res.status === 1 ? res.stderr.trim() : '')
/** One key's `Settings` value from its reg answer: undefined when provably absent, throws when it cannot be read as a JSON object; `missing` gives the sentinel's message, asked only when needed. */
function registrySettings(key: string, res: RegResult, missing: () => string): Record<string, unknown> | undefined {
  if (res.status === 1) {
    if (res.stderr.trim() === REG_ABSENT) return undefined
    const none = missing()
    if (none !== '' && res.stderr.trim() === none) return undefined
  }
  let json: Record<string, unknown> | null = null
  if (res.status === 0 && !res.stdout.includes('\ufffd')) {
    try {
      json = asObject(JSON.parse(/^\s*Settings\s+REG_(?:EXPAND_)?SZ\s(.*)$/m.exec(res.stdout)?.[1]?.trim() ?? 'null'))
    } catch {
      throw new Error(`unreadable ${key}`)
    }
  }
  if (json === null) throw new Error(`unreadable ${key}`)
  return json
}
/** The `Settings` value of each Windows policy key, in order: undefined when provably absent, throws when it cannot be read as a JSON object. */
function readRegistrySettings(keys: string[], deadlineAt?: number): (Record<string, unknown> | undefined)[] {
  let missing: string | undefined
  const sentinel = (): string => (missing ??= sentinelMessage(regQuery(REG_SENTINEL, deadlineAt)))
  return keys.map((key) => registrySettings(key, regQuery(key, deadlineAt), sentinel))
}
/** {@link readRegistrySettings} with every key asked at once and the sentinel asked only when some answer needs it; rejects where that throws. */
async function readRegistrySettingsAsync(keys: string[]): Promise<(Record<string, unknown> | undefined)[]> {
  const answers = await Promise.all(keys.map(regQueryAsync))
  const needsSentinel = answers.some((res) => res.status === 1 && res.stderr.trim() !== REG_ABSENT)
  const missing = needsSentinel ? sentinelMessage(await regQueryAsync(REG_SENTINEL)) : ''
  return keys.map((key, i) => registrySettings(key, answers[i] as RegResult, () => missing))
}
const policyKeys = (): string[] => ['HKLM', 'HKCU'].map((h) => `${h}\\SOFTWARE\\Policies\\ClaudeCode`).filter((k) => sourceAllowed(`registry:${k}`))

function managedFileDocs(dir: string, group: string, out: SettingsDoc[]): void {
  const mainFile = path.join(dir, 'managed-settings.json')
  const main = readSettingsFile(mainFile)
  if (main !== undefined) out.push({ role: 'managed', json: main, managedGroup: group, file: mainFile })
  const names = readIfExists(path.join(dir, 'managed-settings.d'), true) ?? []
  for (const name of names.filter((n) => n.endsWith('.json') && !n.startsWith('.')).sort()) {
    const dropIn = path.join(dir, 'managed-settings.d', name)
    const json = readSettingsFile(dropIn)
    if (json !== undefined) out.push({ role: 'managed', json, managedGroup: group, file: dropIn })
  }
}

/** The directories Claude Code reads managed settings, and managed skills under `.claude`, from on this platform. */
export function managedDirs(): string[] {
  if (process.platform === 'darwin') return ['/Library/Application Support/ClaudeCode']
  if (process.platform !== 'win32') return ['/etc/claude-code']
  const dirs = new Map<string, string>()
  for (const base of [process.env['ProgramFiles'], 'C:\\Program Files']) {
    if (base !== undefined && base !== '') dirs.set(path.join(base, 'ClaudeCode').toLowerCase(), path.join(base, 'ClaudeCode'))
  }
  return [...dirs.values()]
}

/** Every managed settings source on this machine (https://code.claude.com/docs/en/managed-settings#where-each-mechanism-stores-the-policy), plus the server-managed cache. */
function managedDocs(
  registry?: { readonly keys: string[]; readonly values: (Record<string, unknown> | undefined)[] },
  deadlineAt?: number,
): SettingsDoc[] {
  const out: SettingsDoc[] = []
  for (const dir of managedDirs()) managedFileDocs(dir, 'file', out)
  if (process.platform === 'win32') {
    const keys = registry?.keys ?? policyKeys()
    const values = registry?.values ?? readRegistrySettings(keys, deadlineAt)
    values.forEach((json, i) => {
      if (json !== undefined) {
        const managedGroup = (keys[i] as string).slice(0, 4).toLowerCase()
        out.push({ role: 'managed', json, managedGroup, file: `registry:${keys[i] as string}` })
      }
    })
  } else if (process.platform === 'darwin') {
    for (const plist of ['/Library/Managed Preferences/com.anthropic.claudecode.plist', path.join('/Library/Managed Preferences', os.userInfo().username, 'com.anthropic.claudecode.plist')]) {
      if (!sourceAllowed(plist) || !fs.existsSync(plist)) continue
      const res = spawnSync('plutil', ['-convert', 'json', '-o', '-', plist], { encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL' })
      if (res.error !== undefined || res.status !== 0) throw new Error(`unreadable ${plist}`)
      const json = asObject(JSON.parse(res.stdout))
      if (json === null) throw new Error(`${plist} is not a dictionary`)
      out.push({ role: 'managed', json, managedGroup: 'plist', file: plist })
    }
  }
  const remoteFile = path.join(claudeConfigDir(), 'remote-settings.json')
  const remote = readSettingsFile(remoteFile)
  if (remote !== undefined && Object.keys(remote).length > 0) {
    out.push({ role: 'managed', json: remote, managedGroup: 'remote', file: remoteFile })
  }
  return out
}

const MANAGED_CACHE_MS = 30_000
const MANAGED_REFRESH_MS = 20_000
const MANAGED_IDLE_MS = 300_000
interface ManagedCache {
  readonly at: number
  readonly docs: SettingsDoc[]
  readonly stamps: SourceStamp[]
}
let managedCache: ManagedCache | undefined

/** The managed sources with the stamp of each file read; a read failure is thrown as managedDocs throws it. */
function stampedManagedDocs(registry?: Parameters<typeof managedDocs>[0], deadlineAt?: number): ManagedCache {
  const run = recordingSourceStamps(() => managedDocs(registry, deadlineAt))
  if (run.error !== undefined) throw run.error
  return { at: Date.now(), docs: run.value as SettingsDoc[], stamps: run.stamps }
}
let managedRefresh: ReturnType<typeof setInterval> | undefined
let managedGeneration = 0
let managedUsedAt = 0

/** Keep the managed sources fresh off the event loop. Called by the resident hook server, whose cache would otherwise expire every 30 s and make the next handler wait on reg.exe; the registry is re-read in the background every 20 s while snapshots are being taken, and a read that fails or comes back unreadable leaves the cache to age out to the synchronous read, which decides as before. Windows only, where that cost is. */
export function primeManagedPolicyAhead(): void {
  if (process.platform !== 'win32' || managedRefresh !== undefined) return
  managedUsedAt = Date.now()
  const refresh = (): void => {
    if (Date.now() - managedUsedAt > MANAGED_IDLE_MS) return
    const generation = managedGeneration
    const at = Date.now()
    const keys = policyKeys()
    readRegistrySettingsAsync(keys)
      .then((values) => {
        if (generation !== managedGeneration || (managedCache !== undefined && managedCache.at > at)) return
        managedCache = { ...stampedManagedDocs({ keys, values }), at }
      })
      .catch(() => undefined)
  }
  managedRefresh = setInterval(refresh, MANAGED_REFRESH_MS)
  managedRefresh.unref()
  refresh()
}

/** Drop the cached managed sources, any background refresh of them and the loaded hidden-rule check, for a test that changes them. */
export function resetPermissionSourceCache(): void {
  managedCache = undefined
  if (managedRefresh !== undefined) clearInterval(managedRefresh)
  managedRefresh = undefined
  managedGeneration++
  unseenRules = undefined
}

/** Whether Claude Code trusts the allow rules of this `settings.local.json`: not when the file is tracked by git or its `.claude` directory is a symlink. Any doubt reads as untrusted. */
function localFileTrusted(file: string): boolean {
  try {
    if (fs.lstatSync(path.dirname(file)).isSymbolicLink()) return false
  } catch {
    return false
  }
  const res = runGit(['ls-files', '--error-unmatch', path.basename(file)], { cwd: path.dirname(file), timeoutMs: 5000 })
  // Only 1 (untracked inside a repository) proves it; 128 also covers a repository git refuses (safe.directory) and a downloaded tree with no repository at all, -1 is git missing or timed out.
  return res.exitCode === 1
}

function samePath(a: string, b: string): boolean {
  return foldPathForContainment(a) === foldPathForContainment(b)
}

/** The root of the git checkout holding `dir`, resolved through a linked worktree to the main checkout, where Claude Code keeps local settings; undefined outside a repository. */
function gitMainRoot(dir: string): string | undefined {
  return checkoutRoots(dir)?.main
}

/** Every directory from `dir` up to the filesystem root. */
export function selfAndAncestors(dir: string): string[] {
  const out: string[] = []
  let d = dir
  for (let depth = 0; depth < 64; depth++) {
    out.push(d)
    const parent = path.dirname(d)
    if (parent === d) break
    d = parent
  }
  return out
}

/** Read every settings source Claude Code could apply to a session in `cwd` whose project is `projectDir` (Claude Code's `CLAUDE_PROJECT_DIR`, where the session started). Null when any of them exists but cannot be read, or the session's cwd has left its project, so the caller skips the rewrite. */
export function loadPermissionSnapshot(cwd: string, projectDir: string | undefined = process.env['CLAUDE_PROJECT_DIR']): PermissionSnapshot | null {
  try {
    return loadPermissionSnapshotOrThrow(cwd, projectDir)
  } catch {
    return null
  }
}

/** {@link loadPermissionSnapshot}, but an unreadable source (or a cwd outside the project) throws. */
export function loadPermissionSnapshotOrThrow(
  cwd: string,
  projectDir: string | undefined = process.env['CLAUDE_PROJECT_DIR'],
  options: {
    readonly outsideProject?: 'throw' | 'project-only'
    readonly sources?: 'every' | 'host-loaded'
    /** Epoch ms after which the walk stops and throws, so a hook on a stalled disk can still answer in time. */
    readonly deadlineAt?: number | undefined
  } = {},
): PermissionSnapshot {
  const checkDeadline = (): void => checkDeadlineAt(options.deadlineAt)
  checkDeadline()
  const here = path.resolve(cwd)
  const project = projectDir !== undefined && path.isAbsolute(projectDir) ? path.resolve(projectDir) : undefined
  const outside = project !== undefined && !isInsideRoot(here, project)
  // Project settings load from where the session started, so a cwd outside it may have unseen rules.
  if (outside && options.outsideProject !== 'project-only') {
    throw new Error(`the working directory ${here} is outside the project ${project}`)
  }
  const start = project ?? here
  checkDeadline()
  const mainRoot = gitMainRoot(start)
  checkDeadline()
  // settings.local.json comes from the start dir on Windows, else the main checkout root; allows need both.
  const localAgrees = process.platform === 'win32' || mainRoot === undefined || samePath(mainRoot, start)
  const localDir = samePath(here, start) && localAgrees ? start : undefined
  const now = Date.now()
  managedUsedAt = now
  const aged = managedCache === undefined || now - managedCache.at > MANAGED_CACHE_MS
  if (managedCache === undefined || aged || !stampsCurrent(managedCache.stamps)) {
    managedCache = { ...stampedManagedDocs(undefined, options.deadlineAt), at: now }
  }
  stampLog?.push(...managedCache.stamps)
  const docs: SettingsDoc[] = [...managedCache.docs]
  const user = readSettingsFile(path.join(claudeConfigDir(), 'settings.json'))
  if (user !== undefined) {
    docs.push({ role: 'user', json: user, file: path.join(claudeConfigDir(), 'settings.json') })
  }
  const userLocalFile = path.join(claudeConfigDir(), 'settings.local.json')
  // With no known project dir the session may have started in any ancestor, so each one's settings count.
  const hostLoaded = options.sources === 'host-loaded' && project !== undefined
  // A file the host does not load is not even parsed, so a malformed one cannot refuse a read.
  const userLocal = hostLoaded ? undefined : readSettingsFile(userLocalFile)
  if (userLocal !== undefined) {
    docs.push({ role: 'ancestor', json: userLocal, file: userLocalFile })
  }
  // Deny and ask rules count from the cwd, the project and the main checkout, and each of their ancestors.
  const seen = new Set<string>()
  const roots = [...(outside ? [] : [here]), start, ...(mainRoot === undefined ? [] : [mainRoot])]
  // host-loaded: only the project root and main checkout; Claude Code loads no settings from other ancestors.
  const hostDirs = [start, ...(mainRoot === undefined ? [] : [mainRoot])]
  const dirs = hostLoaded ? hostDirs : roots.flatMap(selfAndAncestors)
  for (const dir of dirs) {
    checkDeadline()
    const key = process.platform === 'win32' ? dir.toLowerCase() : dir
    if (seen.has(key)) continue
    seen.add(key)
    const projectFile = path.join(dir, '.claude', 'settings.json')
    const projectSettings = readSettingsFile(projectFile)
    if (projectSettings !== undefined) {
      const role = samePath(dir, start) ? 'project' : 'ancestor'
      docs.push({ role, json: projectSettings, file: projectFile })
    }
    const localFile = path.join(dir, '.claude', 'settings.local.json')
    const local = readSettingsFile(localFile)
    if (local !== undefined) {
      const perms = asObject(local['permissions'])
      const hasAllow = Array.isArray(perms?.['allow']) && (perms['allow'] as unknown[]).length > 0
      if (localDir !== undefined && samePath(dir, localDir)) {
        let answer: boolean | undefined
        const localTrusted = (): boolean => (answer ??= hasAllow && localFileTrusted(localFile))
        docs.push({ role: 'local', json: local, localTrusted, file: localFile })
      } else {
        docs.push({ role: 'ancestor', json: local, file: localFile })
      }
    }
  }
  return snapshotFromDocs(docs)
}

let codexDecide: ((req: RewriteRequest) => RewriteVerdict) | undefined

/** Load Codex's rules check (codex_rules.ts) for a Codex Bash hook; a dynamic import so its parser stays off every other hook's eager path. */
export async function loadCodexRules(): Promise<void> {
  if (codexDecide !== undefined) return
  const { decideCodex } = await import('./codex_rules.js')
  const helpers = { containsPiece, haystacks, readIfExists, selfAndAncestors, sourceAllowed }
  codexDecide = (req) => decideCodex(req, helpers)
}

/** Load the check for Claude Code rule sources no settings file shows (claude_hidden_rules.ts); a dynamic import with this module's helpers injected, so it stays off every hook's eager path. */
export async function loadHiddenRuleCheck(): Promise<void> {
  unseenRules ??= (await import('./claude_hidden_rules.js')).hiddenRules({ configDir: claudeConfigDir, managedDirs, runGit, selfAndAncestors, sourceAllowed })
  if (primeAhead) await unseenRules.prime(process.env)
}

/** From now on read the claude process's command line before a bypassPermissions handler runs rather than inside it. Called by the resident hook server, whose event loop would otherwise stop for that read (about a second on Windows) and which keeps the answer for every later call of the session; a one-shot hook process does not, since it would pay the read on every call whether or not it rewrites anything. */
export function primeHiddenRulesAhead(): void {
  primeAhead = true
}

/** Wrap a PreToolUse handler that may rewrite its call so that, on a Claude Code or VS Code call in any mode but auto (an absent mode counts, as it decides like default), the hidden rule check is loaded (and in the hook server, the claude process read) before it runs: until then decideRewrite skips every rewrite there. No other harness reads Claude Code's rules, so for them nothing is loaded; a load that fails leaves the check unloaded, which skips, and the handler still runs. */
export function loadingHiddenRuleCheck<E extends { readonly raw: Record<string, unknown> }, R>(handler: (event: E) => R | Promise<R>): (event: E) => R | Promise<R> {
  return (event) => {
    if ((unseenRules !== undefined && !primeAhead) || event.raw['permission_mode'] === 'auto') return handler(event)
    const harness = detectHarness()
    if (harness !== 'claudecode' && harness !== 'vscode') return handler(event)
    return loadHiddenRuleCheck().then(() => handler(event), () => handler(event))
  }
}

/** Harnesses whose shell permission rules no hook can read, so a wrapped command would be matched against rules token-goat never saw: Copilot CLI takes `--allow-tool`/`--deny-tool` on its command line and runs its hooks from compiled code whose order against them is undocumented; opencode merges permission rules from an organization account and a well-known URL, and its check for directories outside the project reads the paths the wrapper hides; Grok runs Claude Code's hook settings and applies `updatedInput` before its own policy and prompt see the call. */
const UNSEEN_SHELL_RULES: ReadonlySet<HarnessName> = new Set<HarnessName>(['copilot_cli', 'opencode', 'grok'])

/** The rewriteInput output for `updatedInput`, or null when the rewrite must not ship. Claude Code's own settings are read only on the harnesses that read them (Claude Code, and VS Code, which also loads `.claude` settings); a Codex shell rewrite is checked against Codex's rules files; a shell rewrite on a harness in {@link UNSEEN_SHELL_RULES} never ships; every other harness gets the rewrite with no decision, and its serializer decides what it needs. */
export function permissionNeutralRewrite(updatedInput: Record<string, unknown>, req: RewriteRequest): HookOutput | null {
  const verdict = neutralRewriteVerdict(req)
  if (verdict === null) return null
  return { hookType: 'rewriteInput', updatedInput, approve: verdict === 'approve' }
}

/** The verdict {@link permissionNeutralRewrite} would act on, or null when the rewrite must not ship. Exported so a caller can ask whether the host would allow a call without emitting a rewrite. */
export function neutralRewriteVerdict(req: RewriteRequest): RewriteVerdict | null {
  if (UNSEEN_SHELL_RULES.has(req.harness) && (req.kind === 'shell-wrap' || req.kind === 'shell-query')) return null
  // Only Claude Code and VS Code answer for a read. Copilot CLI and Codex keep no readable deny list for a file read, so their verdict is 'rewrite' and assertReadAllowed alone judges the read. Codex's rules match commands only, and until loadCodexRules has run its check cannot, so an unchecked Codex shell rewrite is skipped.
  const codexShell = req.harness === 'codex' && (req.kind === 'shell-wrap' || req.kind === 'shell-query')
  const verdict = req.harness === 'claudecode' || req.harness === 'vscode' ? decideRewrite(loadPermissionSnapshot(req.cwd), req) : codexShell ? (codexDecide?.(req) ?? 'skip') : 'rewrite'
  return verdict === 'skip' ? null : verdict
}

/** Whether a hint naming a token-goat command that reads these paths must be held back on Claude Code or VS Code, which loads its settings: that command reads the file with no Read rule applying, so the hint would lead around a deny, or past an ask, Claude Code raises for the call it replaces. True for a Read deny or ask rule that could cover a path or the shell `command` naming it, an unreadable settings source, blocked reads outside the working directory, or a command whose `$`, `~` or glob names files no hook can see while any Read rule exists; a path the caller must not touch (`declined`) is matched as written, never resolved on disk. */
export function readHintCrossesRule(harness: HarnessName, cwd: string, paths: readonly string[], command = '', declined?: (p: string) => boolean): boolean {
  if (harness !== 'claudecode' && harness !== 'vscode') return false
  const snapshot = loadPermissionSnapshot(cwd)
  if (snapshot === null || snapshot.blockReadsOutside) return true
  if (/[$`~*?[]/.test(command) && [...snapshot.deny, ...snapshot.ask].some((rule) => rule.tool === undefined || ruleToolIs(rule, ['read']))) return true
  return readRuleMayCover(snapshot, haystacks([command, ...paths.map((p) => path.resolve(cwd, p)), ...paths.filter((p) => declined?.(p) !== true).flatMap((p) => realSpellings(p, cwd))]))
}

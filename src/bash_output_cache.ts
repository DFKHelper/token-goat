/** Bash-output cache with cross-process disk persistence. Ports the bash-output dedup concept from `session.py` / `bash_cache.py` (mark_bash_run / lookup_bash_entry): a command's full stdout is kept so a later identical command can be served from cache, and so surgical re-reads (`token-goat bash-output <id>`) can extract a slice without re-running it. A per-process `id -> entry` map fronts a content-addressed disk store (`~/.token-goat/bash_outputs/<id>.json`). The hooks run as a fresh process per tool call, so the disk layer is what lets a value cached by the post_tool_use hook be recalled by a later pre_tool_use process and by the session-less CLI. The in-memory map is cleared between tests via {@link registerReset}; the disk store is pruned by age/count on each write. */

import { lstatSync, readdirSync, readFileSync, statSync } from 'fs'
import * as os from 'node:os'
import { AsyncLocalStorage } from 'node:async_hooks'
import { isAbsolute, join, relative, resolve } from 'path'
import { readBranchWithoutSpawn, repositoryDir } from './git_hint.js'
import { normalizePath } from './paths.js'
import { shortFingerprint } from './fingerprint.js'
import { parsePorcelainZ, safeShlexSplit, skipEnvAssignments, skipGitLeadingOptions } from './git_porcelain.js'
import { registerReset } from './reset.js'
import { runGit } from './util.js'
import { storeBlob, loadBlob, isBlobStale, POINTER_FILE_PREFIX, RECORD_STRUCTURAL } from './disk_cache.js'
import { isBuildCommand, isDevServerCommand, isTestRunnerCommand } from './hints/lang_patterns.js'
import { indexRecallEntry } from './recall_index.js'
import { maskCredentialFlagValues, redactSecrets } from './secret_redact.js'

/** Bound for the git calls of the state fingerprint: a stuck git must not hold the hook server, and a timeout reads as an unknown state. */
const GIT_STATE_TIMEOUT_MS = 5000

/** The git fingerprint of a repository whose state a killed git could not read: it names no state, so an entry stored under it is never served as fresh and a recall that meets it is stale (null stays for "not a repository", where nothing can change). */
const GIT_STATE_UNKNOWN = 'unknown'

/** Subdir under the token-goat home where bash-output blobs live. */
export const BASH_OUTPUT_SUBDIR = 'bash_outputs'

/** Folder of the run records, apart from the bash outputs so a record never takes one of their places under the file limit. */
export const BGRUN_RECORD_SUBDIR = 'bgrun_records'

/** The `command` of the bookkeeping blob markMcpServerWrite stores in this subdir: it holds no output, so no listing may offer it. */
export const MCP_WRITE_MARKER_COMMAND = 'mcp-write-marker'

/** Whether a blob value read from the bash-output subdir is the MCP write marker rather than stored output. */
export function isMcpWriteMarker(value: unknown): boolean {
  return typeof value === 'object' && value !== null && (value as Record<string, unknown>)['command'] === MCP_WRITE_MARKER_COMMAND
}

/** A stored bash command invocation and its captured output. */
export interface BashOutputEntry {
  /** Stable id (16-hex SHA prefix of the normalized command). */
  readonly id: string
  /** The command string as run. */
  readonly command: string
  /** Captured stdout/combined output. */
  readonly output: string
  /** Process exit code. */
  readonly exitCode: number
  /** Unix-ms timestamp the entry was stored. */
  readonly storedAt: number
  /** Byte length of `output` (UTF-8). */
  readonly sizeBytes: number
  /** Optional fingerprints for validation on cache recall. */
  readonly fingerprints?: { git?: string; dir?: string; lockfile?: string; file?: string }
  /** True when the host sent no exit status, so `exitCode` is a stand-in and `output` may be only the last poll of a longer run. */
  readonly exitUnknown?: true
}

// id -> entry.
let _byId = new Map<string, BashOutputEntry>()


const COMMAND_PATTERNS: Record<string, RegExp> = {
  gitMutable: /^\s*git\s+(diff|status)\b/i,
  gitDiff: /^\s*git\s+diff\b/i,
  gitDiffScoped: /\s--\s+\S/,
  dirListing: /^\s*(?:ls|eza|exa|dir|Get-ChildItem|gci)\b/i,
  depList: /^\s*(?:npm\s+(?:--?[a-zA-Z0-9_-]+(?:\s+|=))*(?:ls|list)\b|pip\s+(?:--?[a-zA-Z0-9_-]+(?:\s+|=))*(?:list|freeze)\b|uv\s+pip\s+(?:--?[a-zA-Z0-9_-]+(?:\s+|=))*(?:list|freeze)\b|pnpm\s+(?:--?[a-zA-Z0-9_-]+(?:\s+|=))*(?:list|ls)\b|yarn\s+(?:--?[a-zA-Z0-9_-]+(?:\s+|=))*(?:list)\b|cargo\s+(?:--?[a-zA-Z0-9_-]+(?:\s+|=))*tree\b|bundle\s+(?:--?[a-zA-Z0-9_-]+(?:\s+|=))*(?:list|show)\b|composer\s+(?:--?[a-zA-Z0-9_-]+(?:\s+|=))*show\b)/i,
  npmInstall: /^\s*npm\s+(?:--?[a-zA-Z0-9_-]+(?:\s+|=))*(?:install|ci)\b/i,
  npmAudit: /^\s*npm\s+(?:--?[a-zA-Z0-9_-]+(?:\s+|=))*audit\b(?!.*(?:--fix|fix)\b)/i,
  npmOutdated: /^\s*npm\s+(?:--?[a-zA-Z0-9_-]+(?:\s+|=))*outdated\b/i,
  envProbe: /^\s*(?:node\s+(?:-v|--version)|npm\s+(?:-v|--version)|python3?\s+(?:(?:-V)\b|--?version)|git\s+--version|uv\s+--version|go\s+version|rustc\s+--version|cargo\s+--version|java\s+--version|ruby\s+--version|gem\s+--version|php\s+--version|which\b|where\b)/i,
  npx: /^(?!.*\b(?:install|add|remove|uninstall|i|rm|update|upgrade|set|get|publish|link|ci|audit|shrinkwrap|dedupe|prune|rebuild)\b)\s*npx\s+(?:--?yes\s+)?/i,
  gitPush: /^\s*git\s+push\b/i,
  lintCommand: /^\s*(?:(?:npx\s+)?eslint|(?:uv\s+run\s+)?ruff)\b/i,
  npmRunScript: /^\s*npm\s+run(?:-script)?\b/i,
  sourceStateTool: /^\s*(?:(?:npx\s+)?prettier\b|node\s+(?:\.\/)?scripts\/|(?:token-goat|tg)\s+(?:--cwd\s+\S+\s+)?(?:outline|section|symbol)\b)/i,
  catCommand: /^\s*cat\b/i,
}

const DEP_LOCKFILES: Record<string, string[]> = {
  npm: ['package-lock.json', 'yarn.lock'],
  pip: ['requirements.txt'],
  uv: ['uv.lock', 'requirements.txt'],
  pnpm: ['pnpm-lock.yaml'],
  yarn: ['yarn.lock'],
  cargo: ['Cargo.lock'],
  bundle: ['Gemfile.lock'],
  composer: ['composer.lock'],
}

/** Git's leading options (`-C <path>`, `-c k=v`, `--git-dir=...`) sit between `git` and the subcommand, and environment assignments (`FOO=1 git ...`) sit before `git`, so the git-keyed types match their subcommand word here instead of the literal `git <sub>` prefix. `operand` is the token right after the subcommand. `runDir` is only used for the directory result; the classifiers pass `''`. Null when the command is not a literal `git` invocation or does not tokenize. */
function parseGitInvocation(cmd: string, runDir: string): { subcommand: string | undefined; operand: string | undefined; dir: string } | null {
  const tokens = safeShlexSplit(cmd)
  if (tokens === null) return null
  const head = skipEnvAssignments(tokens)
  if (!/^git$/i.test(tokens[head] ?? '')) return null
  const { index, dir } = skipGitLeadingOptions(tokens, head + 1, runDir)
  return { subcommand: tokens[index], operand: tokens[index + 1], dir }
}

/** The subcommand word each git-keyed type matches once git's leading options are skipped. A type absent here, or a command that does not tokenize, falls back to its COMMAND_PATTERNS regex. */
const GIT_SUBCOMMAND_PATTERNS: Partial<Record<keyof typeof COMMAND_PATTERNS, RegExp>> = {
  gitMutable: /^(?:diff|status)\b/i,
  gitDiff: /^diff\b/i,
  gitPush: /^push\b/i,
}

export function isCommandOfType(cmd: string, type: keyof typeof COMMAND_PATTERNS): boolean {
  const subcommandPattern = GIT_SUBCOMMAND_PATTERNS[type]
  if (subcommandPattern) {
    const invocation = parseGitInvocation(cmd, '')
    if (invocation) return subcommandPattern.test(invocation.subcommand ?? '')
  }
  const pattern = COMMAND_PATTERNS[type]
  return pattern?.test(cmd) ?? false
}

/** The directory a git-state fingerprint is read from for `cmd` run in `cwd`: the repository a leading `git -C <path>` names, else `cwd`. */
function gitRunDirOf(cmd: string, cwd: string): string {
  return parseGitInvocation(cmd, cwd)?.dir ?? cwd
}

// Backward-compat aliases for predicate functions
export const isGitMutableCommand = (cmd: string) => isCommandOfType(cmd, 'gitMutable')
export const isDirListingCommand = (cmd: string) => isCommandOfType(cmd, 'dirListing')
export const isEnvProbeCommand = (cmd: string) => isCommandOfType(cmd, 'envProbe')
export const isDepListCommand = (cmd: string) => isCommandOfType(cmd, 'depList')
export const isNpmInstallCommand = (cmd: string) => isCommandOfType(cmd, 'npmInstall')
export const isNpmAuditCommand = (cmd: string) => isCommandOfType(cmd, 'npmAudit')
export const isNpmOutdatedCommand = (cmd: string) => isCommandOfType(cmd, 'npmOutdated')
export const isNpxCommand = (cmd: string) => isCommandOfType(cmd, 'npx')
export const isGitPushCommand = (cmd: string) => isCommandOfType(cmd, 'gitPush')
export const isLintCommand = (cmd: string) => isCommandOfType(cmd, 'lintCommand')
export const isNpmRunScriptCommand = (cmd: string) => isCommandOfType(cmd, 'npmRunScript')
export const isCatCommand = (cmd: string) => isCommandOfType(cmd, 'catCommand')

/** A `git status` or `git diff --stat` scoped to a specific path (`... -- <path>`) is byte-identical on every rerun until either HEAD changes or the working tree changes — exactly the condition the `gitMutable` fingerprint (HEAD sha, `git status --porcelain`, and the stat of each path it lists, see gitStateFingerprintSync below) already invalidates on. `git diff` without `--stat` is excluded: a full unified diff can legitimately grow/shrink in ways a byte-exact recall would misrepresent as unchanged, so only the compact `--stat` summary form is considered cacheable here. Plain `git status` (no `--stat` flag exists for it) is always eligible once scoped. */
export function isScopedGitStatusOrDiffStatCommand(cmd: string): boolean {
  if (!isCommandOfType(cmd, 'gitMutable')) return false
  if (!isCommandOfType(cmd, 'gitDiffScoped')) return false
  if (isCommandOfType(cmd, 'gitDiff') && !/--stat\b/.test(cmd)) return false
  return true
}

/** Most changed paths whose stat {@link statusPathStats} folds in; past this the status listing alone stands for the rest, so a tree with a huge unignored folder costs a bounded number of stat calls per check. */
const STATUS_STAT_CAP = 2000

/** `path:mtimeMs:size` (or `path:-` once gone) for each path a `git status --porcelain -z` listing names, resolved against the repository root since porcelain paths always are. The listing says which files differ from HEAD, not what they hold now: a second edit to an already-modified file, or a new file beside another in an untracked folder, leaves it byte-identical. A rename's original path is not stat'd: it is gone, and the listing already names it. */
function statusPathStats(root: string, porcelainZ: string): string {
  const out: string[] = []
  for (const { path: rel } of parsePorcelainZ(porcelainZ).slice(0, STATUS_STAT_CAP)) {
    const st = statSync(resolve(root, rel), { throwIfNoEntry: false })
    out.push(st ? `${rel}:${st.mtimeMs}:${st.size}` : `${rel}:-`)
  }
  return out.join('\x00')
}

/** Words that end one command and start the next in a tokenized line; a word that merely ends in `;` is split at it. */
const COMMAND_SEPARATORS = new Set(['&&', '||', ';', '|', '&'])

/** The folder a refs directory's loose refs are shared from: a linked worktree's `commondir` file names it, relative to its own git directory. */
function commonGitDir(gitDir: string): string {
  try {
    return resolve(gitDir, readFileSync(resolve(gitDir, 'commondir'), 'utf8').split(/\r?\n/, 1)[0]?.trim() || '.')
  } catch {
    return gitDir
  }
}

/** Whether `name` could be a branch, tag or remote ref of the repository at `gitDir`, read from the ref files and packed-refs with no process. A packed-refs over 8 MB, or one that cannot be read for a reason other than being absent, counts as naming it: the caller then treats the word as a ref. Compared without case, as a case-insensitive disk would. */
function mightNameARef(gitDir: string, name: string): boolean {
  const common = commonGitDir(gitDir)
  const rivals = [`refs/${name}`, `refs/heads/${name}`, `refs/tags/${name}`, `refs/remotes/${name}`]
  for (const base of new Set([gitDir, common])) {
    if (rivals.some((r) => statSync(resolve(base, r), { throwIfNoEntry: false }) !== undefined)) return true
  }
  try {
    const packed = resolve(common, 'packed-refs')
    if (statSync(packed).size > 8e6) return true
    const held = `${readFileSync(packed, 'utf8').toLowerCase()}\n`
    return rivals.some((r) => held.includes(` ${r.toLowerCase()}\n`))
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ENOENT'
  }
}

/** Whether `word`, an operand of `git diff` run in `dir`, is only a path: it exists on disk below `dir`, is no range, revision expression, object id or pseudo-ref, and names no branch or tag. Read from the disk and ref files with no process; false (unknown) whenever it cannot be told. */
function isPlainPathOperand(word: string, dir: string): boolean {
  if (/[~^:@?*[{]|\.\./.test(word) || /^[0-9a-f]{4,64}$/i.test(word) || /^[A-Z][A-Z_]*$/.test(word) || [...word].some((c) => c.charCodeAt(0) < 32)) return false
  const abs = resolve(dir, word)
  const rel = relative(dir, abs)
  if (rel.startsWith('..') || isAbsolute(rel) || statSync(abs, { throwIfNoEntry: false }) === undefined) return false
  const gitDir = repositoryDir(dir)
  return gitDir !== null && !mightNameARef(gitDir, word)
}

/** True for a `git diff` that reads state the fingerprint below cannot see: the index (`--cached`, `--staged`) or a ref other than HEAD (a commit range, a branch, `--no-index` operands). The fingerprint holds HEAD's sha, the status listing and the stat of listed paths, so one more staged hunk of a file already in both states leaves it as it was; such a result is stored under the unknown mark and never called unchanged. Every command of a compound line counts, with `cd <dir>` and `git -C <dir>` moving the folder an operand is read in. An operand that is a path (see {@link isPlainPathOperand}) is not a ref, so `git diff src/a.ts` keeps its fingerprint; with no `cwd` it cannot be told from a ref and reads as one. A plain `git diff`, `git diff HEAD` and `git status` keep their fingerprint. */
function readsStateOutsideFingerprint(command: string, cwd: string | null): boolean {
  const tokens = safeShlexSplit(command)
  if (tokens === null) return false
  const commands: string[][] = [[]]
  for (const raw of tokens) {
    const ends = raw.length > 1 && raw.endsWith(';')
    const word = ends ? raw.slice(0, -1) : raw
    if (COMMAND_SEPARATORS.has(word)) commands.push([])
    else commands[commands.length - 1]!.push(word)
    if (ends && !COMMAND_SEPARATORS.has(word)) commands.push([])
  }
  let dir: string | null = cwd
  for (const words of commands) {
    const head = skipEnvAssignments(words)
    const first = words[head] ?? ''
    if (/^(?:cd|pushd)$/i.test(first)) {
      const target = words[head + 1]
      dir = dir !== null && target !== undefined && !target.startsWith('-') ? resolve(dir, target) : null
      continue
    }
    if (!/^git$/i.test(first)) continue
    const { index, dir: gitDir } = skipGitLeadingOptions(words, head + 1, dir ?? '')
    if (words[index]?.toLowerCase() !== 'diff') continue
    for (const word of words.slice(index + 1)) {
      if (word === '--') break
      if (word === '--cached' || word === '--staged') return true
      if (word.startsWith('-') || word === 'HEAD') continue
      if (dir === null || !isPlainPathOperand(word, gitDir)) return true
    }
  }
  return false
}

const SLOW_GIT_DIRS_MAX = 64
// Folder -> performance.now() until which its git is not asked again, five minutes (this process only).
const slowGit = new Map<string, number>()

function holdSlowGit(cwd: string): string {
  slowGit.set(cwd, performance.now() + 300_000)
  if (slowGit.size > SLOW_GIT_DIRS_MAX) slowGit.delete(slowGit.keys().next().value as string)
  return GIT_STATE_UNKNOWN
}

/** Fingerprint HEAD plus uncommitted working-tree state: HEAD sha, `git status --porcelain` with every untracked file listed by name, and the mtime and size of each listed path (see {@link statusPathStats}). HEAD sha alone only changes on a commit, so a plain edit to a tracked file -- never staged -- would otherwise leave the fingerprint unchanged and a cached git-diff/-status (or test/lint) result would keep being served as fresh after the tree it was computed against had already changed. Deliberately does NOT fold in `.git/index`'s mtime: `git status` can itself refresh the index's on-disk stat cache as a side effect (with no porcelain-visible change), so reading the index mtime around a `status` call is racy and would self-invalidate on the very next check even though nothing real changed. `git status --porcelain`'s output is the stable, logical signal and already a superset of what the index mtime covered. */
function readGitStateFingerprintSync(cwd: string): string | null {
  if ((slowGit.get(cwd) ?? 0) > performance.now()) return GIT_STATE_UNKNOWN
  try {
    const headResult = runGit(['rev-parse', '--show-toplevel', 'HEAD'], { cwd, timeoutMs: GIT_STATE_TIMEOUT_MS })
    if (headResult.unfinished) return holdSlowGit(cwd)
    if (headResult.exitCode !== 0) return null
    const [root = '', headSha = ''] = headResult.stdout.trim().split(/\r?\n/)

    const statusResult = runGit(['status', '--porcelain', '-z', '--untracked-files=all'], { cwd, timeoutMs: GIT_STATE_TIMEOUT_MS })
    if (statusResult.unfinished) return holdSlowGit(cwd)
    if (statusResult.exitCode !== 0) return GIT_STATE_UNKNOWN
    const statusHash = shortFingerprint(`${statusResult.stdout}\x00${statusPathStats(root, statusResult.stdout)}`)

    // The first line of `git status` names the branch, and a new branch at the same commit leaves HEAD's sha and the listing as they were.
    const key = `${headSha}\x00${statusHash}\x00${readBranchWithoutSpawn(cwd) ?? ''}`
    return shortFingerprint(key)
  } catch {
    return null
  }
}

// One git-state read per directory for each Bash post request; outside a request every call reads.
const requestGitState = new AsyncLocalStorage<Map<string, string | null>>()

// The shell of the Bash post request being served, which the command hash folds backslashes for; outside a request it is unknown.
const requestShell = new AsyncLocalStorage<CommandShell | undefined>()

/** Runs one Bash post request so its git-state reads share one answer per directory. */
export function withRequestGitState<T>(request: () => T, shell?: CommandShell, exitStatusUnknown = false, runStartedMs?: number): T {
  return requestRunStartedMs.run(runStartedMs, () => requestExitUnknown.run(exitStatusUnknown, () => requestShell.run(shell, () => requestGitState.run(new Map(), request))))
}

// Set when the host gave the Bash post request being served no exit status, so what it stored may be the tail of a longer run.
const requestExitUnknown = new AsyncLocalStorage<boolean>()

// When the call being served started (hook receive time minus the host's reported duration); unset where the host reports none.
const requestRunStartedMs = new AsyncLocalStorage<number | undefined>()

/** Whether HEAD or its reflog in the git folder of `dir` changed after `startedMs`: a branch switch, commit or reset happened during the run, so the git state read now is not the one the run saw. Two stats and no git process; an unreadable folder answers false, which is today's behaviour. */
function gitMovedSince(dir: string, startedMs: number): boolean {
  const gitDir = repositoryDir(dir)
  if (gitDir === null) return false
  for (const name of ['HEAD', join('logs', 'HEAD')]) {
    try {
      if (statSync(join(gitDir, name)).mtimeMs > startedMs) return true
    } catch {
      // A missing reflog is a repository that never moved HEAD, not a change.
    }
  }
  return false
}

/** The git state of `dir` for a result being stored: the unknown mark when git moved during the run being served, else {@link gitStateFingerprintSync}. */
function runGitState(dir: string): string | null {
  const startedMs = requestRunStartedMs.getStore()
  if (startedMs !== undefined && gitMovedSince(dir, startedMs)) return GIT_STATE_UNKNOWN
  return gitStateFingerprintSync(dir)
}

function gitStateFingerprintSync(cwd: string): string | null {
  const memo = requestGitState.getStore()
  if (memo === undefined) return readGitStateFingerprintSync(cwd)
  if (!memo.has(cwd)) memo.set(cwd, readGitStateFingerprintSync(cwd))
  return memo.get(cwd) ?? null
}

/** Directories at/under this many entries are fingerprinted by their entry-name listing (exact, immune to the same-mtime-tick race a fast successive write/rm inside the dir can trigger); larger directories fall back to mtime to avoid a full readdir on every staleness check. */
const DIR_FINGERPRINT_LISTING_CAP_ENTRIES = 10_000

/** A listing that shows size and time is fingerprinted by each entry's size and time too, up to this many entries; a larger folder reads as unknown. */
const DETAILED_LISTING_CAP_ENTRIES = 2000

function detailedEntry(dir: string, name: string): string {
  try {
    const s = lstatSync(join(dir, name))
    return `${name}\x01${s.size}\x01${s.mtimeMs}`
  } catch {
    return name
  }
}

function dirStateFingerprintSync(path: string, detailed = false): string | null {
  try {
    const stat = statSync(path)
    if (!stat.isDirectory()) return null
    const entries = readdirSync(path)
    if (detailed) return entries.length > DETAILED_LISTING_CAP_ENTRIES ? null : shortFingerprint(entries.slice().sort().map((name) => detailedEntry(path, name)).join('\x00'))
    if (entries.length <= DIR_FINGERPRINT_LISTING_CAP_ENTRIES) {
      return shortFingerprint(entries.slice().sort().join('\x00'))
    }
    return shortFingerprint(stat.mtimeMs.toString())
  } catch {
    return null
  }
}

/** Files at/under this size are fingerprinted by content hash (exact, immune to the same-mtime-tick/same-size race a fast successive write can trigger); larger files fall back to mtime+size to avoid a full read on every staleness check. */
const FILE_FINGERPRINT_CONTENT_CAP_BYTES = 2 * 1024 * 1024

function fileStateFingerprintSync(path: string): string | null {
  try {
    const stat = statSync(path)
    if (!stat.isFile()) return null
    if (stat.size <= FILE_FINGERPRINT_CONTENT_CAP_BYTES) {
      return shortFingerprint(readFileSync(path))
    }
    return shortFingerprint(`${stat.mtimeMs}\x00${stat.size}`)
  } catch {
    return null
  }
}

function depLockfileFingerprintSync(cmd: string, cwd: string | null): string | null {
  if (!cwd) return null
  const stripped = cmd.trim()
  const firstToken = stripped.split(/\s+/)[0]?.toLowerCase() || ''
  if (!firstToken) return null
  const candidates = firstToken === 'uv' ? DEP_LOCKFILES['uv'] : DEP_LOCKFILES[firstToken]
  if (!candidates) return null

  for (const lockfile of candidates) {
    try {
      const content = readFileSync(resolve(cwd, lockfile))
      return shortFingerprint(content)
    } catch {
      continue
    }
  }
  return null
}

/** Async wrapper kept for existing callers/tests that `await` this. */
export async function depLockfileFingerprint(cmd: string, cwd: string | null): Promise<string | null> {
  return depLockfileFingerprintSync(cmd, cwd)
}

/** The shell a command ran in, where the caller knows it: only a PowerShell or cmd command reads a backslash as a path separator, so only those fold it to a slash in the cache key, and an unknown shell folds nothing. */
export type CommandShell = 'ps' | 'cmd' | 'posix'

/** Normalize a command string into a stable cache-key form: collapse whitespace runs to a single space, convert backslashes to forward slashes, strip a leading `./` and a trailing `/` from path-like tokens. Quote-aware: whitespace-collapsing and backslash normalization are only applied to characters outside a single- or double-quoted span, tracked character-by-character (same approach as `isInsideStringLiteral` in text_commands.ts / pack.ts). Applying them inside quotes would mangle quoted argument content -- e.g. `echo "a   b"` and `echo "a b"` are genuinely different commands but would otherwise collapse to the same normalized string, and a quoted regex containing a literal backslash would have it silently rewritten to a slash -- both causing distinct commands to collide on the same cache key. */
export function normalizeCommandForCacheKey(cmd: string, shell?: CommandShell): string {
  const trimmed = cmd.trim()
  const tokens: string[] = []
  let current = ''
  let quoteChar: string | null = null

  const flush = () => {
    if (current.length > 0) {
      tokens.push(current)
      current = ''
    }
  }

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!
    if (quoteChar !== null) {
      // Inside an open quote: copy verbatim, including whitespace and backslashes.
      current += ch
      if (ch === quoteChar) quoteChar = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quoteChar = ch
      current += ch
      continue
    }
    if (/\s/.test(ch)) {
      flush()
      continue
    }
    current += ch === '\\' && (shell === 'ps' || shell === 'cmd') ? '/' : ch
  }
  flush()

  const normalized_tokens = tokens.map(token => {
    if (token.startsWith('-') || ['&&', '||', '|', '>', '>>', ';', '&'].includes(token)) {
      return token
    }
    if (token.startsWith('./') && !token.startsWith('../')) {
      token = token.slice(2)
    }
    if (token.endsWith('/') && token !== '/') {
      token = token.slice(0, -1)
    }
    return token || '.'
  })
  return normalized_tokens.join(' ')
}

/** Return the stable hash for a command: 16-hex-char SHA-256 prefix of the normalized command with cwd scoping. The async {@link commandHash} below is the long-standing public name and stays; this is the same body, exposed synchronously for callers that must finish the write before their (very short-lived) hook process exits. Every fingerprint helper it reaches for is already a `*Sync` one, so nothing is lost by dropping the promise. */
export function commandHashSync(command: string, cwd: string | null = null, gitState: () => string | null = () => (cwd ? gitStateFingerprintSync(gitRunDirOf(command, cwd)) : null)): string {
  const normalized = normalizeCommandForCacheKey(command, requestShell.getStore())
  let key = cwd ? `${normalizePath(cwd)}\x00${normalized}` : normalized

  if (cwd && isGitMutableCommand(command)) {
    const fp = readsStateOutsideFingerprint(command, cwd) ? GIT_STATE_UNKNOWN : gitState()
    if (fp) key = `${key}\x00git:${fp}`
  }

  if (cwd && isDirListingCommand(command)) {
    const fp = listingFingerprint(command, cwd)
    if (fp) key = `${key}\x00dir:${fp}`
  }

  if (isDepListCommand(command)) {
    const fp = depLockfileFingerprintSync(command, cwd)
    if (fp) key = `${key}\x00lockfile:${fp}`
  }

  // npm audit/outdated output depends on the resolved lockfile exactly like npm install does (both isNpmAuditCommand and isNpmOutdatedCommand's patterns existed with zero call sites until this wiring), so a cached result must key-scope on it too -- otherwise `npm install` adding a vulnerable package would never invalidate a previously cached `npm audit` result.
  if (cwd && (isNpmInstallCommand(command) || isNpmAuditCommand(command) || isNpmOutdatedCommand(command))) {
    const fp = depLockfileFingerprintSync(command, cwd)
    if (fp) key = `${key}\x00npm-install:${fp}`
  }

  return shortFingerprint(key)
}

/** Promise-returning alias for {@link commandHashSync}, kept for existing callers. */
export function commandHash(command: string, cwd: string | null = null): Promise<string> {
  return Promise.resolve(commandHashSync(command, cwd))
}

/** Blob id for one invocation's output: {@link commandHashSync} folded together with the output bytes. The command hash alone collapses every run of one command in one cwd onto a single id, so a later run with different output overwrote the body an already-emitted `bash-output <id> --full` notice described and that notice silently started resolving to text it never named. Folding the output in gives each distinct body its own id, so an older notice keeps resolving to the body it described; {@link storeBashOutputSync} still leaves the command hash resolvable as a lookup key for callers that only know the command. */
export function bashOutputIdSync(command: string, output: string, cwd: string | null = null): string {
  return outputIdFromCommandHash(commandHashSync(command, cwd), output)
}

/** The id {@link bashOutputIdSync} derives, for a caller that already holds the command hash. */
function outputIdFromCommandHash(commandKey: string, output: string): string {
  return shortFingerprint(`${commandKey}\x00${output}`)
}

/** Whether `command`'s output depends on the working-tree state the git fingerprint records: git-mutable and push commands, test runners, linters, builds, dev servers, `npm run <script>`, prettier and `node scripts/<file>` of the project. */
function dependsOnSourceState(command: string): boolean {
  return isGitMutableCommand(command) || readsStateOutsideFingerprint(command, null) || isGitPushCommand(command) || isTestRunnerCommand(command) || isLintCommand(command) || isBuildCommand(command) || isDevServerCommand(command) || isNpmRunScriptCommand(command) || isCommandOfType(command, 'sourceStateTool')
}

/** Compute current git/dir/lockfile/file state fingerprints for `command` run in `cwd`. Stored on a {@link BashOutputEntry} at write time (`storeBashOutput`) and recomputed at cache-recall time ({@link isBashEntryStale}) so a cached entry whose underlying source state has since changed is not served as if it were still fresh. - `git`: git-mutable commands (`git diff`/`git status`), `git push`, and any command whose output depends on the whole working tree -- test runners (the {@link isTestRunnerCommand} the failing-test advisory in hooks_bash_post.ts stores a run under, bare `npm test`/`yarn test`/`pnpm test` included), linters (eslint/ruff), the dev servers and bundlers the monitoring list recalls ({@link isDevServerCommand}), and `npm run <script>` -- since {@link gitStateFingerprintSync} already captures staged/unstaged/untracked changes anywhere in the tree. - `dir`: directory-listing commands, scoped to the listed directory's entry-name listing. - `lockfile`: dependency-list/install/audit/outdated commands, scoped to the resolved lockfile's content. - `file`: `cat <file>`, scoped to that one file's mtime + size. */
export function computeBashFingerprints(command: string, cwd: string | null, gitState: () => string | null = () => (cwd ? gitStateFingerprintSync(gitRunDirOf(command, cwd)) : null)): { git?: string; dir?: string; lockfile?: string; file?: string } | undefined {
  const fingerprints: { git?: string; dir?: string; lockfile?: string; file?: string } = {}

  if (cwd && dependsOnSourceState(command)) {
    const fp = readsStateOutsideFingerprint(command, cwd) ? GIT_STATE_UNKNOWN : gitState()
    if (fp) fingerprints.git = fp
  }

  if (cwd && isDirListingCommand(command)) {
    const fp = listingFingerprint(command, cwd)
    if (fp) fingerprints.dir = fp
  }

  if (isDepListCommand(command) || (cwd && (isNpmInstallCommand(command) || isNpmAuditCommand(command) || isNpmOutdatedCommand(command)))) {
    const fp = depLockfileFingerprintSync(command, cwd)
    if (fp) fingerprints.lockfile = fp
  }

  if (cwd && isCatCommand(command)) {
    const fp = operandsFingerprint(commandOperands(command), cwd, fileStateFingerprintSync)
    if (fp) fingerprints.file = fp
  }

  return Object.keys(fingerprints).length > 0 ? fingerprints : undefined
}

/** True when `entry`'s stored fingerprints no longer match the current git/dir/lockfile state for `command` run in `cwd` — i.e. the underlying source changed since the output was cached, so it must not be recalled as fresh. An entry with no stored fingerprints is stale only when `command` depends on source state (a build run outside git records no fingerprint, so nothing proves it fresh); a command that depends on nothing it fingerprints is never considered stale. */
export function isBashEntryStale(entry: BashOutputEntry, command: string, cwd: string | null): boolean {
  const stored = entry.fingerprints
  if (!stored) return dependsOnSourceState(command)
  if (stored.git === GIT_STATE_UNKNOWN || stored.dir === OPERAND_STATE_UNKNOWN || stored.file === OPERAND_STATE_UNKNOWN) return true
  const current = computeBashFingerprints(command, cwd)
  if (stored.git !== undefined && stored.git !== current?.git) return true
  if (stored.dir !== undefined && stored.dir !== current?.dir) return true
  if (stored.lockfile !== undefined && stored.lockfile !== current?.lockfile) return true
  if (stored.file !== undefined && stored.file !== current?.file) return true
  return false
}

/** Split a command string into argv-like tokens, quote-aware: whitespace inside a single- or double-quoted span does not split a token, and the surrounding quote characters are stripped from the result. Used by {@link commandOperands} so a quoted path with a space (e.g. `cat "release notes.txt"`) resolves to the real path instead of a garbage partial token like `"release`. */
function tokenizeShellArgs(cmd: string): string[] {
  const trimmed = cmd.trim()
  const tokens: string[] = []
  let current = ''
  let quoteChar: string | null = null
  let hasToken = false

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!
    if (quoteChar !== null) {
      if (ch === quoteChar) {
        quoteChar = null
      } else {
        current += ch
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quoteChar = ch
      hasToken = true
      continue
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current)
        current = ''
        hasToken = false
      }
      continue
    }
    current += ch
    hasToken = true
  }
  if (hasToken) tokens.push(current)
  return tokens
}

/** The fingerprint of an operand set no single path stands for: nothing proves it fresh, so a recall that meets it is stale. */
const OPERAND_STATE_UNKNOWN = 'unknown'

/** The non-flag words after the command word, up to the first shell operator. */
function commandOperands(cmd: string): string[] {
  const out: string[] = []
  for (const token of tokenizeShellArgs(cmd).slice(1)) {
    if (/^[|&;<>]|^[0-9]*>/.test(token)) break
    if (!token.startsWith('-')) out.push(token)
  }
  return out
}

/** The path an operand names for a POSIX shell (home folder, a Git Bash drive spelling), or null when a variable, substitution, glob or another user's home keeps it from being read off the text. */
function resolveOperand(token: string, cwd: string): string | null {
  const home = /^(?:~|\$HOME|\$\{HOME\})(?=[\\/]|$)/.exec(token)
  const rest = home ? token.slice(home[0].length) : token
  if (/[$`*?[{]/.test(rest) || (!home && rest.startsWith('~'))) return null
  if (home) return resolve(os.homedir() + rest)
  const drive = process.platform === 'win32' ? /^\/([a-zA-Z])(?=\/|$)/.exec(rest) : null
  return resolve(cwd, drive ? `${drive[1]!.toUpperCase()}:${rest.slice(2)}` : rest)
}

/** One fingerprint over every operand, or the unknown marker when any one has none. `read` fingerprints one resolved path. */
function operandsFingerprint(operands: string[], cwd: string, read: (path: string) => string | null): string | null {
  if (operands.length === 0) return null
  const parts: string[] = []
  for (const operand of operands) {
    const path = resolveOperand(operand, cwd)
    const fp = path === null ? null : read(path)
    if (fp === null) return OPERAND_STATE_UNKNOWN
    parts.push(fp)
  }
  return parts.length === 1 ? parts[0]! : shortFingerprint(parts.join('\x00'))
}

/** The fingerprint of what a listing command lists: every folder operand, or `cwd` with none, by entry names, or by size and time too when the listing shows them (any `ls` flag, and the other listers). */
function listingFingerprint(cmd: string, cwd: string): string | null {
  const tokens = tokenizeShellArgs(cmd)
  const detailed = !/^ls$/i.test(tokens[0] ?? '') || tokens.slice(1).some((t) => t.startsWith('-'))
  const operands = commandOperands(cmd)
  return operandsFingerprint(operands.length > 0 ? operands : ['.'], cwd, (path) => (statSync(path, { throwIfNoEntry: false })?.isFile() ? fileStateFingerprintSync(path) : dirStateFingerprintSync(path, detailed)))
}

/** A line that looks like it reports a problem: generic error/failure/warning marker, not tied to any specific test-runner or linter's output format. */
const ISSUE_LINE_PATTERN = /\b(?:error|fail(?:ed|ure)?|warning)\b/i

/** A generic, structural summary of the difference between a repeat command's cached prior output and its fresh output — folds a large rerun diff (test runner, linter, build tool, ...) into a short delta instead of repeating the full new output. Comparison is exact-line-match only; there is no tool-specific parsing of any particular runner's summary format. When the prior output contains at least one line matching a generic error/failure/warning marker ({@link ISSUE_LINE_PATTERN}), reports how many of those exact lines are no longer present verbatim in the new output ("resolved") against how many such lines remain in the new output. This is a conservative approximation — it counts exact line matches, not causally "the same issue" — but requires no knowledge of any specific tool's format. Otherwise (no issue-shaped lines to track) falls back to a plain line-count delta. Returns null when the two outputs are byte-identical (nothing to summarize). */
export function summarizeOutputDelta(oldOutput: string, newOutput: string): string | null {
  if (oldOutput === newOutput) return null
  const oldLines = oldOutput.split('\n')
  const newLines = newOutput.split('\n')
  const oldIssueLines = oldLines.filter((l) => ISSUE_LINE_PATTERN.test(l))
  if (oldIssueLines.length > 0) {
    const newIssueLines = newLines.filter((l) => ISSUE_LINE_PATTERN.test(l))
    const priorTotal = oldIssueLines.length
    // Multiset (count-aware) matching, not a Set membership check: a Set collapses repeated identical issue lines (e.g. the same "error: foo.ts:10 unexpected token" reported N times by a linter across N files) into one entry, so `.has(l)` reports true as long as ANY one instance survives -- silently undercounting `resolved` (every duplicate instance that actually disappeared gets counted as "still present" just because a sibling duplicate remains) whenever a repeat command's issue output contains any duplicate line. Consuming one available count per old-line match, rather than checking Set membership, correctly credits each individually-resolved duplicate instance.
    const availableCounts = new Map<string, number>()
    for (const l of newIssueLines) availableCounts.set(l, (availableCounts.get(l) ?? 0) + 1)
    let resolved = 0
    for (const l of oldIssueLines) {
      const avail = availableCounts.get(l) ?? 0
      if (avail > 0) {
        availableCounts.set(l, avail - 1)
      } else {
        resolved++
      }
    }
    const remaining = newIssueLines.length
    return `[token-goat: delta] ${resolved} of ${priorTotal} prior issues resolved; remaining: ${remaining}`
  }
  return `[token-goat: delta] output changed: ${oldLines.length} -> ${newLines.length} lines`
}

/** Store a command's `output` and `exitCode`, returning its id, or null when the copy was not stored. The id is {@link bashOutputIdSync}, which folds the output into the command hash, so re-running the same command with different output stores a new entry beside the old one rather than overwriting it -- a recall pointer already handed to the model keeps resolving to the body it described. A redirect blob at the plain {@link commandHash} is refreshed to point at the newest entry, so callers that know only the command (cross-run delta folding, `token-goat waste`) still resolve the latest through {@link getBashOutput}. */
export function storeBashOutputSync(command: string, output: string, exitCode: number, cwd: string | null = null): string | null {
  const { id, persisted } = storeBashOutputResultSync(command, output, exitCode, cwd)
  return persisted ? id : null
}

/** The blob id a command's pointer is stored under: the command hash behind the pointer prefix, so the folder prune counts pointers apart from outputs. Versions before the prefix stored the pointer under the bare command hash, which {@link getBashOutput} still reads. */
export function bashPointerId(commandKey: string): string {
  return `${POINTER_FILE_PREFIX}${commandKey}`
}

/** Whether `id` is the name of a pointer file, which no reader may address as an output. */
export function isBashPointerId(id: string): boolean {
  return id.startsWith(POINTER_FILE_PREFIX)
}

/** The storeBashOutputSync body; `persisted` is false when storeBlob refused it, so `id` cannot recall. */
export function storeBashOutputResultSync(command: string, output: string, exitCode: number, cwd: string | null = null): { id: string; persisted: boolean } {
  // The git state costs two git spawns and is the same for the command hash and the fingerprints below, so it is read once, and only if one of them asks for it.
  let gitState: { value: string | null } | null = null
  const gitStateOnce = (): string | null => (gitState ??= { value: cwd ? runGitState(gitRunDirOf(command, cwd)) : null }).value
  const commandKey = commandHashSync(command, cwd, gitStateOnce)
  const id = outputIdFromCommandHash(commandKey, output)
  const fingerprints = computeBashFingerprints(command, cwd, gitStateOnce)
  // Redact once and reuse everywhere -- storeBlob() applies its own defense-in-depth redaction pass to the JSON it writes to disk, but the in-memory _byId cache and the recall index write below both bypassed that pass entirely (served/indexed raw output), leaking secrets via same-process reads and `token-goat recall`/FTS search. Redacting here keeps disk, in-memory, and the recall index all consistent.
  const redactedOutput = redactSecrets(output).text
  // The command line itself can carry a secret too (e.g. `curl -H "Authorization: Bearer sk-ant-..."`), not just its output. storeBlob()'s whole-JSON redaction pass would strip it from the on-disk blob's `command` field, but the in-memory `entry.command` below and the recall index write both bypassed that pass entirely for the command text specifically -- only the output half of this same fix was ever applied. Redacting here closes that gap the same way the output redaction above already did.
  const redactedCommand = redactSecrets(maskCredentialFlagValues(command)).text
  const entry: BashOutputEntry = {
    id,
    command: redactedCommand,
    output: redactedOutput,
    exitCode,
    storedAt: Date.now(),
    sizeBytes: Buffer.byteLength(redactedOutput, 'utf-8'),
    ...(fingerprints ? { fingerprints } : {}),
    ...(requestExitUnknown.getStore() === true ? { exitUnknown: true } : {}),
  }
  // Persist first, as storeWebOutput does: a refused write leaves no in-memory or recall-index entry behind.
  const persisted = storeBlob(BASH_OUTPUT_SUBDIR, id, entry, { structural: RECORD_STRUCTURAL })
  if (!persisted) return { id, persisted }
  _byId.set(id, entry)
  _byId.set(commandKey, entry)
  // The redirect carries no body of its own, so refreshing it costs a few dozen bytes and never displaces a cached output under the subdir's byte budget; it skips its own prune because the output's store just pruned the folder.
  if (commandKey !== id) storeBlob(BASH_OUTPUT_SUBDIR, bashPointerId(commandKey), { latestId: id } satisfies BashOutputRedirect, { skipPrune: true, structural: RECORD_STRUCTURAL })
  // Keep the cross-cache recall index (`token-goat recall`) current -- see recall_index.ts.
  indexRecallEntry('bash', id, redactedCommand, `${redactedCommand}\n${redactedOutput}`, entry.storedAt)
  return { id, persisted }
}

/** A blob that names the newest entry for one command hash instead of holding a body itself. See {@link storeBashOutputSync}. */
interface BashOutputRedirect {
  latestId: string
}

/** The redirect target in an untrusted parsed-JSON blob, or null when the blob is not a redirect. */
function coerceBashRedirect(raw: unknown): string | null {
  if (raw === null || typeof raw !== 'object') return null
  const latest = (raw as Record<string, unknown>)['latestId']
  return typeof latest === 'string' && latest.length > 0 ? latest : null
}

/** Promise-returning alias for {@link storeBashOutputSync}, kept for existing callers. Resolves to null when the copy was not stored, so no caller can print an id recall would not find. */
export function storeBashOutput(command: string, output: string, exitCode: number, cwd: string | null = null): Promise<string | null> {
  return Promise.resolve(storeBashOutputSync(command, output, exitCode, cwd))
}

/** Coerce an untrusted parsed-JSON value into a {@link BashOutputEntry}, or null when any required field is missing or the wrong type. */
function coerceBashEntry(raw: unknown): BashOutputEntry | null {
  if (raw === null || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  if (
    typeof o['id'] !== 'string' ||
    typeof o['command'] !== 'string' ||
    typeof o['output'] !== 'string' ||
    typeof o['exitCode'] !== 'number' ||
    typeof o['storedAt'] !== 'number' ||
    typeof o['sizeBytes'] !== 'number'
  ) {
    return null
  }
  const entry: BashOutputEntry = {
    id: o['id'],
    command: o['command'],
    output: o['output'],
    exitCode: o['exitCode'],
    storedAt: o['storedAt'],
    sizeBytes: o['sizeBytes'],
    ...(o['exitUnknown'] === true ? { exitUnknown: true as const } : {}),
  }
  const rawFingerprints = o['fingerprints']
  if (rawFingerprints !== null && typeof rawFingerprints === 'object') {
    const f = rawFingerprints as Record<string, unknown>
    const fingerprints: { git?: string; dir?: string; lockfile?: string; file?: string } = {}
    if (typeof f['git'] === 'string') fingerprints.git = f['git']
    if (typeof f['dir'] === 'string') fingerprints.dir = f['dir']
    if (typeof f['lockfile'] === 'string') fingerprints.lockfile = f['lockfile']
    if (typeof f['file'] === 'string') fingerprints.file = f['file']
    if (Object.keys(fingerprints).length > 0) return { ...entry, fingerprints }
  }
  return entry
}

/** Return the entry for `id`, or null if not present. Falls back to the disk store on an in-memory miss so a value cached by an earlier hook process (or run) resolves; a disk hit is cached in-process. Returns null if the disk entry is older than DEFAULT_MAX_AGE_MS (stale cache) -- pruneBlobs only evicts stale entries when a *new* value is stored to the same subdir, so a quiet period with no new bash-cache writes would otherwise leave an arbitrarily old entry servable, matching the read-time TTL check web_cache.ts's getWebOutput already applies. */
export function getBashOutput(id: string): BashOutputEntry | null {
  const hit = _byId.get(id)
  if (hit !== undefined) return hit
  if (isBashPointerId(id)) return null

  if (isBlobStale(BASH_OUTPUT_SUBDIR, id) || isBlobStale(BASH_OUTPUT_SUBDIR, bashPointerId(id))) return null

  // The pointer by its own name first, then the bare command hash an older version wrote it under.
  const raw = loadBlob(BASH_OUTPUT_SUBDIR, bashPointerId(id)) ?? loadBlob(BASH_OUTPUT_SUBDIR, id)
  // A redirect stands where a command hash used to address the body directly, so a caller holding only the command still reaches the newest entry. Followed exactly once, never as a chain: only storeBashOutputSync writes redirects and it always points them at a content-addressed id, which holds an entry.
  const target = coerceBashRedirect(raw)
  if (target !== null) {
    if (isBlobStale(BASH_OUTPUT_SUBDIR, target)) return null
    const latest = coerceBashEntry(loadBlob(BASH_OUTPUT_SUBDIR, target))
    if (latest === null) return null
    _byId.set(target, latest)
    _byId.set(id, latest)
    return latest
  }

  const entry = coerceBashEntry(raw)
  if (entry === null) return null
  _byId.set(id, entry)
  return entry
}

registerReset(() => {
  _byId = new Map()

}, { perRequest: true })
registerReset(() => slowGit.clear())

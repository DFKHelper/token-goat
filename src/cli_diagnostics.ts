/** Diagnostic, inspection, packaging, and budgeting command handlers. Implements token-goat coverage-report-gaps, conflicts, screenshot, pack, tokens, budget, and failures. */

import * as fs from 'node:fs'
import * as path from 'node:path'

import { CliError, formatCommandError, out, err, requireInt, requirePositiveInt, requireNonNegativeInt } from './cli.js'
import { displaySafeJson, displaySafePath, displaySafeText } from './paths.js'
import { runScreenshot } from './read_commands.js'
import { runCoverageReportGaps } from './read_inspect.js'
import { runConflicts } from './read_git.js'
import { collectFiles, collectFromStdin, formatPack, NOT_A_FILE_REASON, scanSecrets, estimateBudget, formatBudgetText, type BudgetResult, type PackResult } from './pack.js'
import { estimateTokens } from './overflow_guard.js'
import { countNoun, foldPath } from './util.js'
import { SKIP_DIRS } from './baseline.js'
import { loadConfig } from './config.js'
import {
  extractFailures,
  getFailureCount,
  type FailureResult,
  formatFailuresJson,
  formatFailuresText,
  failureSignatures,
  computeFailureDelta,
  formatFailureDeltaJson,
  formatFailureDeltaText,
} from './failures.js'
import { findProject } from './project.js'
import { sourceLines } from './source_lines.js'
import { DEFAULT_FAILURES_STATE_KEY, loadFailureSnapshot, saveFailureSnapshot } from './failures_state.js'
import { DEFAULT_TIMEOUT_SECONDS, run } from './bash_runner.js'
import { redactReadText } from './fence_cap.js'
import { redactSecrets } from './secret_redact.js'
import { decodeSource } from './encoding.js'
import { quoteCmdWord, quotePosixShellWord } from './process_util.js'
import { wrappedShell } from './shell.js'
import { assertReadAllowed } from './read_deny.js'

export function cmdCoverageReportGaps(file: string, opts: { file?: string; json?: boolean }): void {
  process.exitCode = runCoverageReportGaps({
    file,
    ...(opts.file !== undefined ? { fileFilter: opts.file } : {}),
    ...(opts.json === true ? { json: true } : {}),
  })
}

export function cmdConflicts(targetPath: string | undefined, opts: { json?: boolean; summary?: boolean; context?: string }): void {
  process.exitCode = runConflicts({
    ...(targetPath !== undefined ? { path: targetPath } : {}),
    ...(opts.json === true ? { json: true } : {}),
    ...(opts.summary === true ? { summary: true } : {}),
    ...(opts.context !== undefined ? { context: parseInt(opts.context, 10) } : {}),
  })
}

export async function cmdScreenshot(
  url: string,
  destPath: string,
  opts: { executablePath?: string; width?: string; height?: string; fullPage?: boolean },
): Promise<void> {
  out(await runScreenshot(url, destPath, opts))
}

/** The folded path segments of a glob pattern, for telling a skip folder the pattern names from one it only sweeps over. */
function patternSegments(pattern: string): Set<string> {
  return new Set(pattern.split(/[\\/{},]/).map((seg) => foldPath(seg)))
}

/** True when a glob hit runs through a folder the indexer skips (installed packages, build output, version-control metadata) that the pattern did not name itself. The last segment counts only when it is a folder on disk, so a plain file called `build` is kept. */
function hitsSkippedTree(root: string, hit: string, named: ReadonlySet<string>): boolean {
  const segs = hit.split(/[\\/]/)
  for (let i = 0; i < segs.length; i++) {
    const folded = foldPath(segs[i] ?? '')
    if (!SKIP_DIRS.has(folded) || named.has(folded)) continue
    if (i < segs.length - 1) return true
    try {
      if (fs.statSync(path.resolve(root, hit)).isDirectory()) return true
    } catch {
      return true
    }
  }
  return false
}

/** The sentence for a pattern whose every hit was left out because it lies in a skipped folder: what was left out, one such folder by name, and how to include it. `dropped` is the list {@link expandGlobs} fills. */
export function skippedFolderNotice(dropped: readonly string[]): string {
  const first = dropped[0] ?? ''
  const folder = first.split(/[\\/]/).find((seg) => SKIP_DIRS.has(foldPath(seg))) ?? 'node_modules'
  const count = dropped.length === 1 ? '1 match was' : `${dropped.length} matches were`
  return `${count} left out as installed packages or build output (for example ${displaySafeText(folder)}); naming the folder in the pattern includes it, as in ${displaySafeText(folder)}/**`
}

/** Expand a list of literal paths and/or glob patterns relative to `root`. Patterns that don't contain glob metacharacters (*, ?, {) are kept as-is. Absolute paths are preserved; relative matches are resolved to absolute paths. `globFnOverride` exists only for unit tests that need to exercise glob branching (e.g. the large-match-set path below) without writing real files to disk; production callers never pass it, so the real `fs.globSync` is always used. */
export function expandGlobs(
  root: string,
  patterns: string[],
  globFnOverride?: (pattern: string, opts: { cwd: string }) => string[],
  dropped?: string[],
): string[] {
  const out: string[] = []
  const globFn =
    globFnOverride ??
    ((fs as unknown as Record<string, unknown>)['globSync'] as
      | ((pattern: string, opts: { cwd: string }) => string[])
      | undefined)
  for (const p of patterns) {
    if (globFn !== undefined && (p.includes('*') || p.includes('?') || p.includes('{'))) {
      try {
        const hits = globFn(p, { cwd: root })
        // Plain loop instead of out.push(...array): spreading a large glob match set (e.g. `**/*` on a big project) as call arguments blows the engine's call-stack limit well within realistic file counts (RangeError: Maximum call stack size exceeded), which this function's own try/catch then silently swallows as "not a valid glob, fall through to literal path" -- turning a huge, legitimate match set into zero matched files instead of throwing or reporting the real count.
        const named = patternSegments(p)
        for (const h of hits) {
          if (hitsSkippedTree(root, h, named)) {
            dropped?.push(h)
            continue
          }
          out.push(path.isAbsolute(h) ? h : path.join(root, h))
        }
        continue
      } catch {
        // fall through to literal path
      }
    }
    out.push(path.isAbsolute(p) ? p : path.join(root, p))
  }
  return out
}

/** Reads .tokengoatignore from the project root and returns its non-blank, non-comment lines as glob patterns. Returns undefined if the file doesn't exist. */
export function readIgnoreFile(root: string): string[] | undefined {
  const ignorePath = path.join(root, '.tokengoatignore')
  let raw: string
  try {
    raw = decodeSource(fs.readFileSync(ignorePath))
  } catch {
    return undefined
  }
  const patterns = sourceLines(raw)
    .map((ln) => ln.trim())
    .filter((ln) => ln.length > 0 && !ln.startsWith('#'))
  return patterns.length > 0 ? patterns : undefined
}

const MAX_SKIPPED_LINES = 20

/** The pack result as it will be printed: each file's content redacted on its own, the path escaped, and the line and token counts taken from the printed text so the header describes what the reader gets. */
function redactPackResult(result: PackResult): PackResult {
  const files = result.files.map((file) => {
    const content = redactReadText(file.content)
    const lines = content === '' ? 0 : sourceLines(content).length - (content.endsWith('\n') || content.endsWith('\r') ? 1 : 0)
    return { ...file, rel_path: displaySafePath(redactSecrets(file.rel_path).text), content, lines, tokens: estimateTokens(content) }
  })
  return {
    ...result,
    skipped: result.skipped.map((entry) => displaySafeText(redactSecrets(entry).text)),
    files,
    total_lines: files.reduce((sum, file) => sum + file.lines, 0),
    total_tokens: files.reduce((sum, file) => sum + file.tokens, 0),
  }
}

// `markdown` stays accepted: it was the long name of the default style before the value was checked.
const PACK_FORMATS: readonly string[] = ['md', 'markdown', 'xml', 'text']

/** `p` with the links on its existing part followed and the missing tail kept as typed, so a file named through a link to its folder and the same file found under the real path compare equal; a file not written yet still gets a key. */
function realKey(p: string): string {
  const missing: string[] = []
  let at = path.resolve(p)
  for (;;) {
    try {
      return foldPath(path.join(fs.realpathSync.native(at), ...missing))
    } catch {
      const parent = path.dirname(at)
      if (parent === at) return foldPath(path.resolve(p))
      missing.unshift(path.basename(at))
      at = parent
    }
  }
}

export function cmdPack(
  patterns: string[] | undefined,
  opts: {
    format?: string
    lineNumbers?: boolean
    instructionFile?: string
    output?: string
    ignore?: boolean
    stripComments?: boolean
    scanSecrets?: boolean
    budget?: string
  },
): void {
  const root = process.cwd()
  if (opts.format !== undefined && !PACK_FORMATS.includes(opts.format)) {
    throw new CliError(`unknown --format ${JSON.stringify(displaySafeText(opts.format))}; use one of: md, xml, text`)
  }
  const style = opts.format === 'xml' ? 'xml' : opts.format === 'text' ? 'plain' : 'markdown'
  const ignorePatterns = opts.ignore !== false ? readIgnoreFile(root) : undefined
  const collectOpts = {
    ...(opts.stripComments === true ? { do_strip_comments: true as const } : {}),
    ...(ignorePatterns !== undefined ? { ignore_patterns: ignorePatterns } : {}),
  }
  const patternList = patterns ?? []
  // Per pattern: the flattened result equals expandGlobs over the list; a miss can then be named.
  const perPattern = patternList.map((pattern) => {
    const dropped: string[] = []
    return { pattern, files: expandGlobs(root, [pattern], undefined, dropped), dropped }
  })
  // The file --output writes is never its own input: a second pack over `**/*.md` would otherwise take the first run's bundle in.
  const outputKey = opts.output !== undefined ? realKey(path.resolve(root, opts.output)) : undefined
  const expandedList = perPattern
    .flatMap((entry) => entry.files)
    .filter((file) => outputKey === undefined || realKey(path.resolve(root, file)) !== outputKey)
  // A literal path expands to itself whether or not it exists, so "matched" is judged on disk, before anything is written.
  if (patternList.length > 0 && !expandedList.some((file) => fs.existsSync(file))) {
    const droppedAll = perPattern.flatMap((entry) => entry.dropped)
    throw new CliError(droppedAll.length > 0 ? `no files left to pack: ${skippedFolderNotice(droppedAll)}` : `no files matched: ${patternList.join(' ')}`)
  }
  for (const entry of perPattern) {
    // A literal path expands to itself whether or not it exists, so the check is made on disk.
    if (!entry.files.some((file) => fs.existsSync(file))) {
      const why = entry.dropped.length > 0 ? `: ${skippedFolderNotice(entry.dropped)}` : ''
      err(formatCommandError(`pack: no file matched ${displaySafeText(entry.pattern)}${why}; skipped`))
    }
  }
  const budgetN = opts.budget !== undefined ? requireInt('--budget', opts.budget) : undefined
  const boundedOpts = budgetN !== undefined ? { ...collectOpts, budget_tokens: budgetN } : collectOpts
  const result =
    expandedList.length > 0
      ? collectFiles(root, expandedList, boundedOpts)
      : collectFromStdin(root, boundedOpts)
  if (budgetN !== undefined && result.total_tokens > budgetN) {
    err(formatCommandError(`pack: token count exceeds budget ${budgetN} (stopped reading once it passed ${budgetN})`))
    process.exitCode = 3
    return
  }
  if (opts.scanSecrets === true) {
    const hits = scanSecrets(result.files)
    if (hits.length > 0) {
      for (const hit of hits) {
        // rel_path is a repository path. kind is a SECRET_PATTERNS key, so escaping it is a no-op today: it is escaped anyway so that making that table configurable later cannot reopen this line.
        err(formatCommandError(`secret in ${displaySafePath(hit.rel_path)}:${hit.line}: ${displaySafeText(hit.kind)}`))
      }
      process.exitCode = 2
      return
    }
  }
  let instruction: string | undefined
  if (opts.instructionFile !== undefined) {
    assertReadAllowed(opts.instructionFile)
    instruction = fs.readFileSync(opts.instructionFile, 'utf8')
  }
  if (style !== 'markdown') {
    // The markdown form names skipped files in its own output; xml and plain say nothing, so stderr does.
    for (const skipped of result.skipped.slice(0, MAX_SKIPPED_LINES)) err(formatCommandError(`pack: skipped ${displaySafeText(skipped)}`))
    if (result.skipped.length > MAX_SKIPPED_LINES) err(formatCommandError(`pack: ${result.skipped.length - MAX_SKIPPED_LINES} more skipped`))
  } else {
    // The markdown form lists only three skipped names, so a path that is not a file is always named here as well.
    const notFiles = result.skipped.filter((entry) => entry.endsWith(`(${NOT_A_FILE_REASON})`))
    for (const skipped of notFiles.slice(0, MAX_SKIPPED_LINES)) err(formatCommandError(`pack: skipped ${displaySafeText(skipped)}`))
    if (notFiles.length > MAX_SKIPPED_LINES) err(formatCommandError(`pack: ${countNoun(notFiles.length - MAX_SKIPPED_LINES, 'more path')} skipped as not regular files`))
  }
  if (result.files.length === 0 && result.skipped.some((entry) => entry.endsWith(`(${NOT_A_FILE_REASON})`))) {
    // Nothing was packed, so a bundle written now would replace the file --output names with an empty one.
    throw new CliError('no file was packed: every named path was skipped')
  }
  // Each file and the instruction text are redacted alone: redactReadText treats its input as ONE cut text, so a lone key marker quoted in one file would hide every file after (or before) it in a joined bundle.
  const printable = redactPackResult(result)
  const formatted = formatPack(printable, style, {
    ...(opts.lineNumbers === true ? { line_numbers: true } : {}),
    ...(instruction !== undefined ? { instruction: redactReadText(instruction) } : {}),
  })
  if (opts.output !== undefined) {
    fs.writeFileSync(opts.output, formatted, 'utf8')
  } else {
    out(formatted)
  }
}

/** Measures `files` for `tokens` and `budget`: a file under `root` is measured as before, a readable regular file elsewhere is measured with its own folder as the root (named by its full path), and every path that cannot be measured is listed in `skipped` with the reason, here and on stderr. Read rules, the size ceiling and the symlink check still apply per file. `pack` does not use this: it stays confined to the project. */
function measureFiles(root: string, files: string[]): BudgetResult {
  const merged: BudgetResult = { entries: [], skipped: [], total_lines: 0, total_tokens: 0 }
  const rootResolved = path.resolve(root)
  const inside = new Set<string>()
  const outside = new Set<string>()
  for (const file of files) {
    const p = path.resolve(file)
    let isFile = false
    try {
      isFile = fs.statSync(p).isFile()
    } catch {
      // absent or unreadable: named in skipped below
    }
    const rel = path.relative(rootResolved, p)
    if (!isFile) merged.skipped.push(`${p.replace(/\\/g, '/')} (not found or not a regular file)`)
    else if (rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)) inside.add(p)
    else outside.add(p)
  }
  const parts: BudgetResult[] = []
  if (inside.size > 0 || outside.size === 0) parts.push(estimateBudget(root, [...inside]))
  for (const p of outside) {
    const display = p.replace(/\\/g, '/')
    const base = path.basename(p)
    const one = estimateBudget(path.dirname(p), [p])
    // The file's own folder is the root, so its rows name it by basename; the full path says where it is.
    parts.push({
      ...one,
      entries: one.entries.map((e) => ({ ...e, rel_path: display })),
      skipped: one.skipped.map((s) => (s.startsWith(base) ? display + s.slice(base.length) : s)),
    })
  }
  for (const part of parts) {
    for (const e of part.entries) merged.entries.push(e)
    for (const s of part.skipped) merged.skipped.push(s)
    merged.total_lines += part.total_lines
    merged.total_tokens += part.total_tokens
  }
  merged.entries.sort((a, b) => b.tokens - a.tokens)
  if (merged.skipped.length > 0) err(`[tg] ${countNoun(merged.skipped.length, 'file')} skipped: ${displaySafeText(merged.skipped.join('; '))}`)
  return merged
}

export function cmdTokens(
  patterns: string[] | undefined,
  opts: { tree?: boolean; top?: string; asc?: boolean; json?: boolean },
): void {
  const root = process.cwd()
  const dropped: string[] = []
  const result = measureFiles(root, expandGlobs(root, patterns ?? [], undefined, dropped))
  let entries = [...result.entries]
  if (opts.asc === true) entries.reverse()
  const eligibleCount = entries.length
  const allEntries = entries
  if (opts.top !== undefined) entries = entries.slice(0, requireNonNegativeInt('--top', opts.top))
  const truncated = entries.length < eligibleCount
  if (opts.json === true) {
    // `total_tokens`/`total_lines` have always described the whole matched set, not the rows in `entries`. That is fine on a complete result and actively misleading on a capped one: three entries printed beside a total spanning hundreds of files reads as three files that sum to it. The added fields say which of the two the reader is looking at.
    out(displaySafeJson({ entries, ...(result.skipped.length > 0 ? { skipped: result.skipped } : {}), truncated, totalCount: eligibleCount, total_tokens: result.total_tokens, total_lines: result.total_lines }))
    return
  }
  if (opts.tree === true) {
    const dirs = new Map<string, typeof entries>()
    for (const e of entries) {
      const dir = path.dirname(e.rel_path)
      if (!dirs.has(dir)) dirs.set(dir, [])
      dirs.get(dir)!.push(e)
    }
    // A directory total covers every matched file in it, not only the rows --top lets through.
    const dirTotals = new Map<string, number>()
    for (const e of allEntries) {
      const dir = path.dirname(e.rel_path)
      dirTotals.set(dir, (dirTotals.get(dir) ?? 0) + e.tokens)
    }
    const lines: string[] = []
    for (const [dir, dirEntries] of dirs) {
      const dirTokens = dirTotals.get(dir) ?? 0
      const pct = result.total_tokens > 0 ? Math.round((dirTokens / result.total_tokens) * 100) : 0
      lines.push(`${displaySafeText(dir)}/ (${dirTokens} tokens, ${pct}%)`)
      for (const e of dirEntries) {
        lines.push(`  ${displaySafeText(path.basename(e.rel_path)).padEnd(30)}  ${String(e.tokens).padStart(8)} tokens`)
      }
    }
    if (truncated) lines.push(`...and ${countNoun(eligibleCount - entries.length, 'file')} not shown (raise --top to see them).`)
    out(lines.join('\n'))
    return
  }
  if (entries.length === 0) {
    out(dropped.length > 0 ? `No files left: ${skippedFolderNotice(dropped)}.` : 'No files matched.')
    return
  }
  // Reduce instead of Math.max(...array): spreading a large project's file list as call arguments blows the engine's call-stack limit (RangeError) well within realistic file counts -- mirrors the same fix in pack.ts's formatBudgetText.
  const colW = entries.reduce((max, e) => Math.max(max, displaySafeText(e.rel_path).length), 4)
  const lines = [
    `${'File'.padEnd(colW)}  ${'~Tokens'.padStart(8)}  ${'Lines'.padStart(6)}`,
    `${'-'.repeat(colW)}  ${'-'.repeat(8)}  ${'-'.repeat(6)}`,
  ]
  for (const e of entries) {
    lines.push(`${displaySafeText(e.rel_path).padEnd(colW)}  ${String(e.tokens).padStart(8)}  ${String(e.lines).padStart(6)}`)
  }
  if (truncated) {
    lines.push(`...and ${eligibleCount - entries.length} more (raise --top to see them).`)
  }
  out(lines.join('\n'))
}

export function cmdBudget(
  patterns: string[],
  opts: { context?: string; json?: boolean },
): void {
  const root = process.cwd()
  const dropped: string[] = []
  const result = measureFiles(root, expandGlobs(root, patterns, undefined, dropped))
  // Falls back to the configured context.model_window_tokens (in thousands, matching --context's own units) so the % line shows up without requiring --context on every call.
  const contextK = opts.context !== undefined
    ? requirePositiveInt('--context', opts.context)
    : Math.round(loadConfig().context.model_window_tokens / 1000)
  if (opts.json === true) {
    out(displaySafeJson({ ...result, context_tokens: contextK * 1000, percent_of_context: Math.round((result.total_tokens / (contextK * 1000)) * 100) }))
  } else {
    const noneLeft = result.entries.length === 0 && result.skipped.length === 0 && dropped.length > 0
    out(noneLeft ? `No files left: ${skippedFolderNotice(dropped)}.` : formatBudgetText(result, contextK))
  }
}

// A passing run still counts: a pass count, a runner's own summary or a bare PASS/ok line is a result; anything else is not.
const PASS_RESULT = /\b\d+\s+(?:passed|passing|tests? passed)\b|\btest result: ok\b|\bRan \d+ tests?\b|\b\d+ tests?, 0 failures\b|\ball tests passed\b|\b\d+ examples?, 0 failures\b|\bTests run: \d+, Failures: 0, Errors: 0\b|\b\d+ runs?, \d+ assertions?, 0 failures, 0 errors\b|\bExecuted \d+ tests?, with 0 failures\b|^(?:ok|PASS)\b/im

// A failing summary line of any runner: a run holding one is never a pass, whatever passing lines sit beside it.
const FAIL_RESULT = /\bFailures: [1-9]\d*\b|\bErrors: [1-9]\d*\b|\b[1-9]\d* (?:failures?|errors?|failed)\b|\btest result: FAILED\b|\bBUILD FAILURE\b|\bFAILED \((?:failures|errors)=|\boccurred outside of examples\b|^FAIL\b/im

function holdsTestResult(text: string, result: FailureResult): boolean {
  if (getFailureCount(result) > 0 || result.statsLine !== '') return true
  return PASS_RESULT.test(text) && !FAIL_RESULT.test(text)
}

export function cmdFailures(
  src: string | undefined,
  opts: { runner?: string; json?: boolean; delta?: boolean; key?: string },
): void {
  if (src !== undefined) assertReadAllowed(src)
  const text = decodeSource(src !== undefined ? fs.readFileSync(src) : fs.readFileSync(0))
  const result = extractFailures(text, opts.runner !== undefined ? { runner: opts.runner } : {})

  if (opts.delta !== true) {
    out(opts.json === true ? formatFailuresJson(result) : formatFailuresText(result))
    return
  }

  if (!holdsTestResult(text, result)) {
    throw new CliError('no test result in the input; the saved baseline was kept')
  }

  // --delta needs a project identity to scope the persisted baseline to (see failures_state.ts's module doc for why project hash + an explicit --key, not a (sessionId, bash_id) pair, is the right key here).
  const project = findProject(process.cwd())
  if (project === null) {
    throw new Error('token-goat failures --delta requires a project root (git repo, package.json, etc.) from cwd to scope the saved baseline')
  }
  const key = opts.key ?? DEFAULT_FAILURES_STATE_KEY
  const signatures = failureSignatures(result)
  const prior = loadFailureSnapshot(project.hash, key)
  const delta = computeFailureDelta(prior?.signatures ?? null, signatures)
  // Printed first: a print that fails leaves the old baseline for the next run, and a delta the reader never saw is not one to replace it with.
  out(opts.json === true ? formatFailureDeltaJson(delta, result.runner) : formatFailureDeltaText(delta, result.runner))
  saveFailureSnapshot(project.hash, key, { signatures, runner: result.runner, storedAt: Date.now() })
}

/** Exit status for every outcome that is not a pass: a failing, timed-out, killed or unstartable command. */
export const GATE_FAIL_EXIT = 2

/** Lines of wrapped output printed when no test-runner failure format parses. */
export const GATE_TAIL_LINES = 20

/** Named filter that leaves the output unchanged, so the failure parser reads what the command printed. */
const GATE_FILTER = 'passthrough'

export interface GateOptions {
  /** Wall-clock limit for the wrapped command, in seconds; the runner kills the whole tree on expiry. */
  timeout?: number
}

/** An argument the shell `gate` would run under cannot carry whole; the message is the one line printed. */
export class GateArgumentRefused extends Error {}

/** Words needing no quoting under cmd.exe: no `%`, `=`, `,` or `;`, which it expands or reads as separators. */
const CMD_PLAIN_WORD = /^[A-Za-z0-9_@+:./\\-]+$/

/** Quotes for `shell`: one word as a shell line, several as argv. Throws GateArgumentRefused for cmd.exe. */
export function gateCommandLine(
  words: readonly string[],
  shell: string | boolean = wrappedShell(),
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (words.length <= 1) return words[0] ?? ''
  if (platform === 'win32' && shell === true) {
    return words.map((w) => {
      if (CMD_PLAIN_WORD.test(w)) return w
      const quoted = quoteCmdWord(w, env)
      if (quoted === null)
        throw new GateArgumentRefused(
          'gate: no Git Bash was found, and cmd.exe cannot pass an argument with a defined %NAME%, a line ' +
          'break or a stray ' +
          'metacharacter whole; install Git for Windows or give one quoted command line',
        )
      return quoted
    }).join(' ')
  }
  let prefix = true
  return words.map((w) => {
    const assignment = prefix ? POSIX_ASSIGNMENT.exec(w) : null
    if (assignment === null) prefix = false
    return assignment === null ? quotePosixWord(w) : `${assignment[1]}=${quotePosixWord(assignment[2] ?? '')}`
  }).join(' ')
}

/** A leading `NAME=value` word: NAME a shell identifier, so the shell reads an environment assignment. */
const POSIX_ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/

/** One word as the POSIX shell reads it: bare when plain, else wrapped whole in single quotes. */
function quotePosixWord(w: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(w) ? w : quotePosixShellWord(w)
}

/** Run argv words after `gate --`: exit 2 with one line, running nothing, when the shell cannot carry them. */
export async function runGateArgv(
  words: readonly string[],
  shell: string | boolean = wrappedShell(),
  platform: NodeJS.Platform = process.platform,
): Promise<number> {
  let line: string
  try {
    line = gateCommandLine(words, shell, platform)
  } catch (e) {
    if (!(e instanceof GateArgumentRefused)) throw e
    process.stderr.write(`${displaySafeText(e.message)}\n`)
    return GATE_FAIL_EXIT
  }
  return runGate(line)
}

/** Run `command` and return the gate verdict: 0 when it exits 0, GATE_FAIL_EXIT for any other outcome. */
export async function runGate(command: string, options: GateOptions = {}): Promise<number> {
  if (command.trim() === '') {
    process.stderr.write('usage: token-goat gate -- <command>\n')
    return GATE_FAIL_EXIT
  }
  const captured: string[] = []
  const capture = (chunk: string): void => {
    captured.push(chunk)
  }
  let code: number
  try {
    code = await run(command, {
      filterName: GATE_FILTER,
      timeout: options.timeout ?? DEFAULT_TIMEOUT_SECONDS,
      writeStdout: capture,
      writeStderr: capture,
      endTreeAfterExit: true,
    })
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    process.stderr.write(`gate: could not run the command (${displaySafeText(redactSecrets(message).text)})\n`)
    return GATE_FAIL_EXIT
  }
  if (code === 0) return 0
  // One redaction feeds both the failing test name and the output tail.
  process.stderr.write(failureReport(code, redactSecrets(captured.join('')).text))
  return GATE_FAIL_EXIT
}

/** Stderr lines for a failed run: the first failing test if the output parses, else exit code and tail. */
function failureReport(code: number, output: string): string {
  const [first] = extractFailures(output).blocks
  if (first !== undefined) {
    return `gate: failed (exit ${code}); first failing test: ${displaySafeText(first.name)}\n`
  }
  const tail = output.trimEnd().split('\n').slice(-GATE_TAIL_LINES)
  return `gate: failed (exit ${code}); last ${tail.length} lines of output:\n${tail.join('\n')}\n`
}

/** Read-only: edits no file, runs no program, changes no config, note, memory or index. Unsure: not listed. */
export const READ_ONLY_COMMANDS: readonly string[] = [
  'csv-profile', 'csv-query', 'html-outline', 'html-query', 'json-outline', 'json-query', 'permissions suggest',
  'version', 'wait', 'xml-outline', 'xml-query', 'yaml-outline', 'yaml-query', 'zip-list', 'zip-read',
]

/** Not read-only: a write, a program run, a network fetch, a config or note change, or an unverified read. */
export const NOT_READ_ONLY_COMMANDS: readonly string[] = [
  'arch', 'baseline', 'bash-history', 'bash-output', 'bridges-status', 'brief', 'budget', 'call-chain',
  'callers', 'capabilities', 'commands', 'compact-hint', 'context-for', 'cost', 'coverage-gaps',
  'coverage-report-gaps', 'dead', 'deps', 'describe', 'docx-outline', 'docx-tables', 'docx-text', 'exports',
  'failures', 'find', 'grep', 'history', 'hot', 'ignores', 'image-diff', 'image-meta', 'impact', 'imports',
  'listing-size', 'locate', 'lockdeps', 'logfold',
  'manifest-sweep', 'map', 'mcp-history', 'mcp-output', 'mcp-status', 'note-get', 'note-list', 'openapi-op',
  'openapi-outline', 'outline', 'peek', 'pdf-meta', 'pdf-outline', 'permissions', 'pptx-notes', 'pptx-outline',
  'pptx-slide', 'pptx-text', 'read', 'recall', 'recent', 'refs', 'resume', 'scope', 'search', 'section',
  'semantic', 'session-outline', 'session-schema', 'session-slice', 'session-summary', 'similar', 'skeleton',
  'skill-body', 'skill-diff', 'skill-history', 'skill-list', 'skill-section', 'stats', 'statusline', 'symbol',
  'test-for', 'todo', 'trace', 'transcript', 'transcript-outline', 'types', 'web-history', 'web-output',
  'xlsx-columns', 'xlsx-head',
  'xlsx-query', 'xlsx-range', 'xlsx-sheets', 'tokens',
  'affected', 'answer', 'ask', 'audit', 'blame', 'bench', 'bootstrap-audit', 'cache-audit', 'changed',
  'clean-cache', 'compact-doc', 'compress', 'compress-text', 'config', 'context-stats', 'diff',
  'dep-docs', 'doctor',
  'fetch-image', 'gate', 'gdrive-sections', 'handoff-create', 'handoff-resolve', 'hint-stats',
  'hook', 'hook-server', 'image-slice', 'image-text', 'importers', 'index', 'insert-section', 'install', 'log',
  'mcp-audit', 'mcp-serve', 'memory', 'note', 'note-add', 'pack', 'pdf-extract', 'pdf-locate', 'php-lint',
  'pr-slice', 'project', 'prune-cache', 'reclaim-index', 'reconcile', 'replace', 'retrieve', 'screenshot',
  'session-audit', 'sharepoint-resolve', 'skill-compact', 'skill-size', 'sqlite-query', 'sqlite-schema',
  'sqlite-tables', 'uninstall', 'upgrade', 'video-chapters', 'waste', 'worker', 'write-file',
  'conflicts', 'html-lint',
  'worker start', 'worker stop', 'worker status', 'hook-server run', 'hook-server status', 'hook-server stop',
  'config-get',
]

/** Never listed: each writes, runs a program or changes settings, whatever the tables above say. */
export const WRITE_CAPABLE_COMMANDS: readonly string[] = [
  'index', 'install', 'uninstall', 'upgrade', 'doctor', 'gate', 'compress', 'pack', 'memory', 'config',
  'note', 'project', 'write-file', 'replace', 'insert-section', 'clean-cache', 'prune-cache',
  'reclaim-index', 'hook',
]

/** Names among `registered` in neither table: each is a command added without a read-only decision. */
export function unclassifiedCommands(registered: readonly string[]): string[] {
  const known = new Set([...READ_ONLY_COMMANDS, ...NOT_READ_ONLY_COMMANDS])
  return registered.filter((name) => !known.has(name))
}

/** Settings fragment: one space-wildcard Bash allow rule per read-only command. */
export function permissionSuggestionJson(): string {
  const allow = [...READ_ONLY_COMMANDS].sort().map((name) => `Bash(token-goat ${name} *)`)
  return `${JSON.stringify({ permissions: { allow } }, null, 2)}\n`
}

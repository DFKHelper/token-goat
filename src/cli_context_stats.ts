/** CLI handler for ``token-goat context-stats``. Inspects the CLAUDE.md and MEMORY.md files that Claude Code loads for the current project and reports estimated token usage.  The ``--fix`` flag delegates to memory_prune to drop stale entries; ``--json`` emits machine- readable output. */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { claudeConfigDir } from './claude_config_dir.js'
import { confirmAndApply } from './confirm_apply.js'
import { displaySafeText, displaySafeJson } from './paths.js'
import { pruneIndex } from './memory_prune.js'
import { resolveProjectRoot } from './project.js'
import { countNoun } from './util.js'

// ---- helpers ----------------------------------------------------------------

/** Estimate tokens for a file (bytes / 4, matching Python cli_context_stats._tok). */
export function tok(filePath: string): number {
  try {
    const size = fs.statSync(filePath).size
    return Math.floor(size / 4)
  } catch {
    return 0
  }
}

/** Return CLAUDE.md files that Claude Code will load for the given project root. Claude Code loads the global ~/.claude/CLAUDE.md plus every CLAUDE.md found walking up the directory tree from the project root. */
export function findClaudeMdFiles(projectRoot: string, homeDir = os.homedir()): string[] {
  const found: string[] = []
  const seen = new Set<string>()

  let current = path.resolve(projectRoot)
  while (true) {
    const candidate = path.join(current, 'CLAUDE.md')
    if (!seen.has(candidate) && fs.existsSync(candidate)) {
      found.push(candidate)
      seen.add(candidate)
    }
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }

  const globalMd = path.join(claudeConfigDir(homeDir), 'CLAUDE.md')
  if (!seen.has(globalMd) && fs.existsSync(globalMd)) {
    found.push(globalMd)
  }

  return found
}

/** Return the MEMORY.md path for the given project root by scanning ~/.claude/projects/, or null if none is found. */
export function findMemoryMd(
  projectRoot: string,
  homeDir = os.homedir(),
  alternateRoots: readonly string[] = [],
): string | null {
  try {
    const projectsDir = path.join(claudeConfigDir(homeDir), 'projects')
    if (!fs.existsSync(projectsDir)) return null

    const rootStr = path.resolve(projectRoot)
    // One directory has several valid spellings and Claude Code named its projects dir after whichever one it saw, so checking a single spelling silently misses a MEMORY.md that is really on disk. Two transforms cause this in practice, and canonicalize() (src/project.ts) applies both: macOS /var is a symlink to /private/var, and Windows 8.3 short names like RUNNER~1 expand to their long form. That means callers can arrive here holding EITHER spelling -- resolveProjectRoot canonicalizes, while a raw --project argument does not -- so try the caller's form, the realpath form, and any alternate the caller still had before normalizing.
    const candidateRoots = [rootStr]
    try {
      const realRoot = fs.realpathSync.native(rootStr)
      if (realRoot !== rootStr) candidateRoots.push(realRoot)
    } catch {
      // Root may not exist yet; the caller's spelling is then the only one we can check.
    }
    for (const alternate of alternateRoots) {
      const resolved = path.resolve(alternate)
      if (!candidateRoots.includes(resolved)) candidateRoots.push(resolved)
    }
    for (const root of candidateRoots) {
      // Real Claude Code project-dir naming convention: every non-alphanumeric char in the resolved path becomes '-', with no leading/trailing trim. A UNC root like \\server\share\proj starts with two backslashes, so its slug genuinely starts with two dashes -- trimming them (as this used to) points at a directory Claude Code never created and findMemoryMd silently misses it.
      const expectedSlug = root.replace(/[^A-Za-z0-9]/g, '-')
      const candidate = path.join(projectsDir, expectedSlug, 'memory', 'MEMORY.md')
      if (fs.existsSync(candidate)) return candidate
    }

    return null
  } catch {
    return null
  }
}

// ---- output -----------------------------------------------------------------

interface ContextStatsRow {
  label: string
  tokens: number
  path: string
}

interface ContextStatsResult {
  claude_md_rows: ContextStatsRow[]
  claude_md_total: number
  memory_md_path: string | null
  memory_md_tokens: number
  total_tokens: number
}

export function buildStats(
  projectRoot: string,
  homeDir = os.homedir(),
  alternateRoots: readonly string[] = [],
): ContextStatsResult {
  const claudeMds = findClaudeMdFiles(projectRoot, homeDir)
  const claudeMdRows: ContextStatsRow[] = []
  let claudeMdTotal = 0

  for (const p of claudeMds) {
    const t = tok(p)
    claudeMdTotal += t
    const parentDir = path.basename(path.dirname(p))
    const label =
      parentDir === '.claude'
        ? '~/.claude/CLAUDE.md'
        : (() => {
            try {
              return path.relative(projectRoot, p)
            } catch {
              return p
            }
          })()
    claudeMdRows.push({ label, tokens: t, path: p })
  }

  const memPath = findMemoryMd(projectRoot, homeDir, alternateRoots)
  const memTok = memPath !== null ? tok(memPath) : 0
  const total = claudeMdTotal + memTok

  return {
    claude_md_rows: claudeMdRows,
    claude_md_total: claudeMdTotal,
    memory_md_path: memPath,
    memory_md_tokens: memTok,
    total_tokens: total,
  }
}

// ---- public entry point -----------------------------------------------------

export interface ContextStatsOptions {
  /** Apply automatic fixes (prune stale memory entries). */
  fix?: boolean
  /** Emit JSON instead of human-readable output. */
  json?: boolean
  /** Project root to analyse (defaults to cwd). */
  project?: string
  /** Apply --fix without prompting (non-interactive / scripted use), matching `memory --fix`'s --yes. */
  yes?: boolean
  /** Transcript path or session id to measure in place of this project's current session (tests pass a fixture here; the CLI has no flag). */
  session?: string
}

/** What `--fix` did to MEMORY.md; the counts are set only when it pruned. */
export interface ContextFixReport {
  status: 'no-memory' | 'clean' | 'pruned' | 'skipped'
  removed_dead: number
  removed_dup: number
  kept: number
  tokens_saved: number
  dry_run: boolean
}

async function applyFix(memPath: string | null, opts: ContextStatsOptions): Promise<ContextFixReport> {
  const none = { removed_dead: 0, removed_dup: 0, kept: 0, tokens_saved: 0, dry_run: false }
  if (memPath === null) return { status: 'no-memory', ...none }
  const pruneResult = pruneIndex(path.dirname(memPath), { dryRun: true })
  if (!pruneResult.changed || pruneResult.after === undefined) return { status: 'clean', ...none }
  // JSON mode hides the diff preview and keeps stdout one document, so it never asks a question: without --yes nothing is written.
  if (opts.json === true && opts.yes !== true) return { status: 'skipped', ...none, dry_run: true }
  const applyResult = await confirmAndApply(
    [{ path: memPath, before: pruneResult.before ?? '', after: pruneResult.after, label: 'MEMORY.md' }],
    { ...(opts.yes === true ? { yes: true } : {}), ...(opts.json === true ? { write: () => {} } : {}) },
  )
  if (applyResult.failed.length > 0) process.exitCode = 1
  if (applyResult.applied.length === 0) return { status: 'skipped', ...none, dry_run: applyResult.dryRun }
  return {
    status: 'pruned',
    removed_dead: pruneResult.removedDead.length,
    removed_dup: pruneResult.removedDup.length,
    kept: pruneResult.kept,
    tokens_saved: pruneResult.tokensSaved,
    dry_run: false,
  }
}

function printFixReport(fix: ContextFixReport): void {
  if (fix.status === 'no-memory') {
    process.stdout.write('[--fix] No MEMORY.md found; nothing to prune.\n')
  } else if (fix.status === 'clean') {
    process.stdout.write('[--fix] MEMORY.md already clean; nothing to prune.\n')
  } else if (fix.status === 'pruned') {
    process.stdout.write('[--fix] Pruned MEMORY.md\n')
    process.stdout.write(`  removed ${countNoun(fix.removed_dead, 'dead-link entry', 'dead-link entries')}\n`)
    process.stdout.write(`  removed ${countNoun(fix.removed_dup, 'duplicate entry', 'duplicate entries')}\n`)
    process.stdout.write(`  kept ${countNoun(fix.kept, 'entry', 'entries')}\n`)
    process.stdout.write(`  ${fix.tokens_saved} tok saved\n`)
  } else {
    process.stdout.write(
      `[--fix] ${fix.dry_run ? 'Dry run' : 'Skipped'} -- MEMORY.md not written. Re-run with --yes to apply without prompting.\n`,
    )
  }
}

/** Run the ``token-goat context-stats`` command. */
export async function runContextStats(opts: ContextStatsOptions = {}): Promise<void> {
  const projectRoot = resolveProjectRoot(opts.project !== undefined ? { project: opts.project } : {})
  let result = buildStats(projectRoot)

  if (opts.json === true) {
    const fix = opts.fix === true ? await applyFix(result.memory_md_path, opts) : null
    if (fix !== null) result = buildStats(projectRoot)
    const session_start = await sessionStartFor(projectRoot, result, opts.session)
    process.stdout.write(displaySafeJson(fix === null ? { ...result, session_start } : { ...result, session_start, fix }) + '\n')
    return
  }

  process.stdout.write(`\n# token-goat context-stats\n`)
  process.stdout.write(`Project: ${projectRoot}\n\n`)

  if (result.claude_md_rows.length === 0) {
    process.stdout.write('No CLAUDE.md files found.\n')
  } else {
    process.stdout.write('## CLAUDE.md files\n')
    for (const row of result.claude_md_rows) {
      // `row.label` is a project-relative CLAUDE.md path, so the repository picks its spelling.
      process.stdout.write(`  ${row.tokens.toString().padStart(6)} tok  ${displaySafeText(row.label)}\n`)
    }
    process.stdout.write(
      `  ${'─'.repeat(6)}     total\n  ${result.claude_md_total.toString().padStart(6)} tok\n\n`,
    )
  }

  if (result.memory_md_path !== null) {
    process.stdout.write('## MEMORY.md\n')
    process.stdout.write(`  ${result.memory_md_tokens.toString().padStart(6)} tok  ${displaySafeText(result.memory_md_path)}\n\n`)
  } else {
    process.stdout.write('## MEMORY.md\n  (not found)\n\n')
  }

  process.stdout.write(`## Total estimated context overhead\n`)
  process.stdout.write(`  ${result.total_tokens.toString().padStart(6)} tok\n\n`)

  const { renderSessionStart } = await import('./session_start_size.js')
  process.stdout.write(`${renderSessionStart(await sessionStartFor(projectRoot, result, opts.session))}\n\n`)

  if (opts.fix === true) printFixReport(await applyFix(result.memory_md_path, opts))
}

/** The session's start (listings, host-measured prompt sizes) with the part not itemised by name: the measured start less CLAUDE.md, MEMORY.md and the listings. */
async function sessionStartFor(projectRoot: string, result: ContextStatsResult, session: string | undefined) {
  // Loaded late: a static import would close a dependency cycle through the session readers.
  const { measureSessionStart, notItemisedTokens } = await import('./session_start_size.js')
  const start = await measureSessionStart(projectRoot, session)
  return { ...start, not_itemised_tokens: notItemisedTokens(start, result.claude_md_total + result.memory_md_tokens) }
}

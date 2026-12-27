/** session_start hook: re-inject a short command-routing reminder every time a session starts, resumes, or restarts after compaction. install.ts's `buildClaudeMdBlock()` writes a one-time static routing block into ~/.claude/CLAUDE.md at install time, and `token-goat install` also drops a SKILL.md -- but neither is reinforced again during a session. Over a long session that one-time prose competes against a strong base-training prior toward the Read/Grep tools with zero reinforcement, and the reactive PreToolUse hints (hooks_read.ts etc.) only fire after the model has already reached for the wrong tool. This hook re-surfaces the highest-leverage commands at every SessionStart source Claude Code fires (startup, resume, clear, compact). On the one source that follows a compaction it also carries the resume packet -- see {@link postCompactRecovery}, which is why the handler is async. Kept deliberately short (a handful of commands, not the full CLAUDE.md block) since it costs tokens on every session start. Project-aware when cheap: if the cwd resolves to an indexed project, names a concrete symbol count instead of generic boilerplate. Gated on `hints.session_start_reminder` (default true). Fails soft -- any error inside the handler returns `pass`, never blocks session start. */

import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import { registerHook, sessionStateKey } from './hook_registry.js'
import type { HookEvent } from './hook_registry.js'
import type { HookOutput } from './types.js'
import { passOutput, contextOutput, getCwd } from './hooks_common.js'
import { loadConfig } from './config.js'
import { configPath, dataDir, globalDbPath, VERSION } from './constants.js'
import { checkSymbolBodySize } from './symbol_body_probe.js'
import { buildDeltaCapsule } from './evidence_cache.js'
import { ENV_KEYS } from './constants.js'
import { envBool, envInt } from './env.js'
import * as path from 'node:path'
import { getDirtyPaths, requestReconcileSafe } from './hooks_index.js'
import { countNoun, ensureDirSync, extractErrorMessage } from './util.js'
import { claimFirstSavingsReceipt, recordStat } from './stats.js'
import { detectHarness } from './bridges/registry.js'
import { projectNotesFor } from './project_memory.js'
import { buildReminder } from './session_reminder.js'
import { recordSessionStartBegun, recordSessionStartSettled } from './session_start_owed.js'
import { resolveIndexPath } from './paths.js'
import { clearListingSlow, listingKnownSlow, markListingSlow, sweptRecently } from './reconcile_stamp.js'
import { registerReset } from './reset.js'
import { requestProjectMapIfStale } from './project_map_briefing.js'

const SESSION_START_CORE_CACHE_TTL_MS = 60_000
// Each write reads at most this many folder entries, so a start stays bounded and a backlog drains.
const SESSION_START_SWEEP_MAX_ENTRIES = 64
// Own names only: a 32-hex key, then .json or a torn .json.<pid>.tmp write.
const SESSION_START_CACHE_FILE = /^[0-9a-f]{32}\.json(?:\.\d+\.tmp)?$/

function isSessionStartWorkerLane(event: HookEvent): boolean {
  if (event.agentId !== undefined && event.agentId.trim() !== '') return true
  if (typeof event.raw['agent_id'] === 'string' && event.raw['agent_id'].trim() !== '') return true
  if (process.env['TOKEN_GOAT_WORKER_LANE'] === '1' || process.env['COPILOT_SUBAGENT'] === '1') return true
  const agentName = (process.env['CLAUDE_AGENT_NAME'] ?? '').trim()
  return agentName !== '' && agentName !== 'orchestrator' && agentName !== 'orchestrator-main'
}

function statSignature(filePath: string): string {
  try {
    const st = fs.statSync(filePath)
    if (!st.isFile()) return 'nonfile'
    return `${String(st.size)}:${String(Math.trunc(st.mtimeMs))}`
  } catch {
    return 'absent'
  }
}

function sessionStartCacheDir(): string {
  return path.join(dataDir(), 'cache', 'session-start')
}

function sessionStartCacheKey(cwd: string | undefined, indexed: boolean): string {
  const payload = JSON.stringify({
    v: 1,
    version: VERSION,
    cwd: cwd ?? '',
    indexed,
    offline: envBool('TOKEN_GOAT_OFFLINE', false),
    db: statSignature(globalDbPath()),
    cfg: statSignature(configPath()),
    upd: statSignature(path.join(dataDir(), 'update_check.json')),
  })
  return createHash('sha256').update(payload).digest('hex').slice(0, 32)
}

function readSessionStartCoreCache(key: string): string | undefined {
  try {
    const raw = fs.readFileSync(path.join(sessionStartCacheDir(), `${key}.json`), 'utf8')
    const parsed = JSON.parse(raw) as { v?: unknown; createdAt?: unknown; core?: unknown }
    if (
      parsed.v !== 1 ||
      typeof parsed.createdAt !== 'number' ||
      !Number.isFinite(parsed.createdAt) ||
      typeof parsed.core !== 'string' ||
      Date.now() - parsed.createdAt >= SESSION_START_CORE_CACHE_TTL_MS
    ) {
      return undefined
    }
    return parsed.core
  } catch {
    return undefined
  }
}

// Removes only this cache's own files past the expiry; future-dated, linked and foreign entries stay.
function sweepSessionStartCacheDir(dir: string, nowMs: number): void {
  let handle: fs.Dir | undefined
  try {
    handle = fs.opendirSync(dir)
    for (let looked = 0; looked < SESSION_START_SWEEP_MAX_ENTRIES; looked++) {
      const entry = handle.readSync()
      if (entry === null) break
      if (!SESSION_START_CACHE_FILE.test(entry.name) || !entry.isFile()) continue
      const file = path.join(dir, entry.name)
      try {
        if (nowMs - fs.statSync(file).mtimeMs >= SESSION_START_CORE_CACHE_TTL_MS) fs.unlinkSync(file)
      } catch {
        // removed or held by another writer: a later sweep retries it
      }
    }
  } catch {
    // fail-open: an unreadable folder only means no sweep on this write
  } finally {
    handle?.closeSync()
  }
}

function writeSessionStartCoreCache(key: string, core: string): void {
  try {
    const dir = sessionStartCacheDir()
    ensureDirSync(dir)
    sweepSessionStartCacheDir(dir, Date.now())
    const target = path.join(dir, `${key}.json`)
    const tmp = `${target}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, createdAt: Date.now(), core }), { mode: 0o600 })
    fs.renameSync(tmp, target)
  } catch {
    // fail-open
  }
}

export function resetSessionStartCache(): void {
  try {
    fs.rmSync(sessionStartCacheDir(), { recursive: true, force: true })
  } catch {
    // best-effort cleanup
  }
}

registerReset(resetSessionStartCache)

/** How long the hook waits for `git ls-files` before it hands the sweep to the worker (the listing sits outside the sweep budget). */
export const SESSION_START_LISTING_DEADLINE_MS = 300

// Kept out of constants.ts: that file feeds the parser fingerprint, and an env key name changes no extraction.
const RECONCILE_LISTING_DEADLINE_ENV = 'TOKEN_GOAT_RECONCILE_LISTING_DEADLINE_MS'

/** Sweep the project for index drift and enqueue whatever no longer matches disk. Returns a one-line note when drift was found, or null when the index is already correct -- which is the overwhelmingly common case, and stays silent so the session-start context does not grow a line that says nothing. Only runs against an already-indexed project: on an unindexed one every tracked file is legitimately absent from the index, so the sweep would report the entire repository as drift and enqueue it, which is `token-goat index .`'s job and not a hook's. Never throws. Its caller is a session-start hook, and a sweep that failed is a missed repair, not a reason to degrade the reminder the hook exists to deliver. */
async function reconcileNote(cwd: string, indexed: boolean): Promise<string | null> {
  if (!indexed) return null
  if (!envBool(ENV_KEYS.RECONCILE, true)) return null
  try {
    // A complete sweep within the reuse window already covered the project.
    const projectRoot = resolveIndexPath('.', cwd)
    // A sweep inside the reuse window stamped the project as covered when it QUEUED drift, not when the worker applied it. Silence is right only once the queue holds nothing for this project; otherwise the index still disagrees with disk, and the note has to say so.
    if (sweptRecently(projectRoot)) {
      const pending = getDirtyPaths().filter((p) => {
        const rel = path.relative(projectRoot, resolveIndexPath(p, cwd))
        return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
      }).length
      if (pending === 0) return null
      return `token-goat: reindexing ${countNoun(pending, 'file')} queued by an earlier session start. Symbol lookups may be briefly stale.`
    }
    // A listing that missed the deadline in the last hour goes straight to the worker; if the request cannot be recorded the hook lists for itself.
    if (listingKnownSlow(projectRoot) && requestReconcileSafe(cwd)) return 'token-goat: index drift check is running in the background worker (git was slow listing the project files). Symbol lookups may be briefly stale.'
    // Loaded only when a sweep is due, so the common start that a recent sweep covers never parses the reconcile module.
    const { DEFAULT_RECONCILE_BUDGET_MS, isReconcileClean, reconcileProject, uncheckedClauses } = await import('./reconcile.js')
    const budgetMs = envInt(ENV_KEYS.RECONCILE_BUDGET_MS, DEFAULT_RECONCILE_BUDGET_MS, 0, 60_000)
    const result = reconcileProject({ cwd, budgetMs, listingTimeoutMs: envInt(RECONCILE_LISTING_DEADLINE_ENV, SESSION_START_LISTING_DEADLINE_MS, 1, 60_000) })
    // A missed deadline is late, not dropped: the worker sweeps it.
    const handedToWorker = result.gitTimedOut && requestReconcileSafe(cwd)
    if (result.gitTimedOut) markListingSlow(projectRoot)
    else clearListingSlow(projectRoot)
    // isReconcileClean only looks at changed/added/removed, all three of which come back empty when the sweep never reached the files that would have populated them -- a budget-exhausted pass over a large project can find zero drift purely because it ran out of time before it got past the first few tracked files, not because the rest of the project agrees with the index. Gating the early return on isReconcileClean alone reported that as silence, the same "confident wrong answer over a partial scan" runReconcile's CLI text output already refuses to give (see its own "clean or not" comment) -- this note must refuse it too. A listing git did not finish is the same partial scan: no new file could be found, so an empty drift set is not silence.
    if (isReconcileClean(result) && !result.budgetExhausted && !result.gitTimedOut) return null
    // The breakdown is only worth its bytes when there is more than one kind of drift: with a single kind it restates the total it sits beside, and this line is paid for on every session start that finds anything. Files reindexed only because an upgrade changed the parser or the chunker never changed on disk, so calling them "changed outside this session" tells the model to distrust every file it has already read; they get their own clause.
    const upgraded = result.parserStale + result.embedStale
    const edited = result.changed.length - upgraded
    const parts: string[] = []
    if (edited > 0) parts.push(`${edited} changed`)
    if (result.added.length > 0) parts.push(`${result.added.length} new`)
    if (result.removed.length > 0) parts.push(`${result.removed.length} removed`)
    const breakdown = parts.length > 1 ? ` (${parts.join(', ')})` : ''
    // The truncation is disclosed rather than smoothed over: a budget-limited sweep found the drift it had time to find, and a caller reading "3 files drifted" as "3 files drifted in total" would be reading a floor as a total.
    const truncated =
      (result.budgetExhausted ? ` (sweep stopped at its time budget with ${uncheckedClauses(result).join(' and ')}, so there may be more)` : '') +
      (result.gitTimedOut ? ` (git did not answer in time listing the project files, so new files could not be found${handedToWorker ? '; the background worker is finishing the check' : ''})` : '')
    const total = result.changed.length + result.added.length + result.removed.length
    if (total === 0) {
      // budgetExhausted with nothing found yet: say the sweep was incomplete instead of nothing at all.
      return `token-goat: index drift check${truncated} found nothing in the part it had time to scan. Symbol lookups may be briefly stale.`
    }
    const drifted = total - upgraded
    const clauses: string[] = []
    if (drifted > 0) clauses.push(`${countNoun(drifted, 'file')} that changed outside this session${breakdown}`)
    if (upgraded > 0) clauses.push(`${countNoun(upgraded, 'file')} unchanged on disk but indexed by an older version of token-goat`)
    // Said from what the queue took, not from what the sweep found: the queue refuses every path under the OS temp dir, and a note promising a reindex there told the model its stale lookups would heal on their own.
    const unqueued = total - result.enqueued
    if (unqueued > 0) {
      const refused = unqueued < total ? `${unqueued} of them` : total === 1 ? 'it' : 'they'
      return `token-goat: found ${clauses.join(' and ')}${truncated}, but ${refused} could not be queued for reindexing, so symbol lookups may stay stale until token-goat index runs here.`
    }
    return `token-goat: reindexing ${clauses.join(' and ')}${truncated}. Symbol lookups may be briefly stale.`
  } catch (e) {
    recordStat('reconcile_note_failed', 0, 0, undefined, extractErrorMessage(e))
    return null
  }
}

/** session_start handler: inject the reminder as context, gated on hints.session_start_reminder. */
/** The resume packet, injected automatically when this SessionStart is the one that follows a compaction. `token-goat resume <session>` built exactly this and was never called by anything: a user had to know the command existed, know their session id, and think to run it at the one moment they have just lost the context that would have reminded them. Claude Code fires SessionStart with `source: "compact"` immediately after a compaction, which is that moment, so the packet is emitted there instead of waiting to be asked for. It is not a second copy of the compaction manifest. The manifest goes to the model that writes the summary and names files; this names the skills the session loaded, the last bash commands, the fetched URLs and the uncommitted diff -- state the summarizer was never given and could not have preserved. Imported dynamically so the other four SessionStart sources (startup, resume, clear, fork) keep the cold start this module's header describes: `resume.ts` pulls in the skill cache, the bash-output cache and a `git diff` spawn, none of which belong on a plain session start. Gated on `compact_assist.enabled` -- the key that governs whether token-goat assists compaction at all -- and fails soft, since a missing session blob is the normal case for a session that compacted before token-goat was installed. */
async function postCompactRecovery(event: HookEvent): Promise<string | null> {
  if (event.raw['source'] !== 'compact' || event.sessionId === undefined) return null
  if (!loadConfig().compact_assist.enabled) return null
  try {
    const { buildResumePacket } = await import('./resume.js')
    // A subagent's own state, never the whole session's: its edit list would read as work the subagent did.
    return await buildResumePacket(sessionStateKey(event))
  } catch {
    return null
  }
}

export async function sessionStartHandler(event: HookEvent): Promise<HookOutput> {
  // Stamped begun first and settled last, so a settled marker on disk always means this run reached its end.
  recordSessionStartBegun(event)
  const output = withSavingsReceipt(await sessionStartOutput(event))
  recordSessionStartSettled(event, { finishedAtMs: Date.now(), deadlineEpoch: shimDeadlineEpoch() })
  return output
}

/** The shim's deadline as epoch milliseconds, from the env var `runBoundedSessionStart` sets; null when absent or not a positive finite number. */
function shimDeadlineEpoch(): number | null {
  const raw = process.env['TG_SESSION_START_DEADLINE_EPOCH']
  if (raw === undefined || raw.trim() === '') return null
  const value = Number(raw)
  return Number.isFinite(value) && value > 0 ? value : null
}

/** The words of the one-time savings receipt. */
export function savingsReceiptText(tokens: number): string {
  return `token-goat has saved about ${tokens.toLocaleString('en-US')} tokens so far. Run \`token-goat stats\` for the detail.`
}

/** Attach the one-time savings receipt to a session-start output, the first time there is anything to report. Claude Code only: there it travels as a `notice`, which the user sees and the model never does (see HookOutput's `notice`). Other harnesses have no channel that stays out of the model's context, so the claim is not made there either, and the receipt waits for a Claude Code session. */
export function withSavingsReceipt(output: HookOutput, homeDir?: string): HookOutput {
  if (output.hookType !== 'pass' && output.hookType !== 'context') return output
  // Uncached, as relay.ts serializes with: a long-lived host that memoized another harness must not spend the one-time claim on an answer that will drop the notice.
  if (detectHarness() !== 'claudecode') return output
  const saved = claimFirstSavingsReceipt(undefined, homeDir)
  return saved === null ? output : { ...output, notice: savingsReceiptText(saved) }
}

/** What a session-start output run is asked to leave out. `skipRecovery` is for the deferred run on the first tool call, where the pre-compact queue already covers a compaction. */
export interface SessionStartOutputOptions {
  skipRecovery?: boolean
}

export async function sessionStartOutput(event: HookEvent, options: SessionStartOutputOptions = {}): Promise<HookOutput> {
  // Recovery is resolved before the reminder gate and appended after it, because the two answer different questions: `hints.session_start_reminder` turns off a routing reminder an experienced user does not need, and it must not also turn off the restoration of state that has just been compacted away. A user who silenced the reminder still gets the packet, alone.
  const recovery = options.skipRecovery === true ? null : await postCompactRecovery(event)
  const cwd = getCwd(event)
  // Resolved outside the reminder gate for the same reason as the packet: notes are findings the session recorded on purpose, not routing advice a user opts out of. Loaded here rather than imported: the anchor resolver reads the index, and this module is on the eager path of every hook, not just this one.
  const { anchorStatus } = await import('./note_anchor.js')
  const tail = [projectNotesFor(cwd, anchorStatus), recovery].filter((part): part is string => part !== null).join('\n\n')
  const tailOnly = (): HookOutput => (tail === '' ? passOutput() : contextOutput(tail))
  try {
    // The switch drops the reminder text only: the project-map request, the drift sweep, the capsule and the update notices still run.
    const reminderOn = loadConfig().hints.session_start_reminder
    // Computed once and passed to both the reminder and the drift sweep: a second lookup could disagree with the first if an index finished between them. Loaded here rather than imported, like note_anchor.js above, to keep it off the eager path of every other hook.
    const { isIndexedRoot } = await import('./indexed_roots.js')
    const indexed = isIndexedRoot(cwd)
    // Asks the worker for the saved project map when it is missing or stale, so a later spawn finds it ready; nothing is built here.
    if (cwd !== undefined && indexed) requestProjectMapIfStale(dataDir(), path.resolve(cwd))
    const workerLane = isSessionStartWorkerLane(event)
    let context = reminderOn ? buildReminder(indexed) : ''
    let drift: string | null = null
    if (cwd !== undefined) {
      // Runs before the capsule so a drifted file is already queued while the rest of the hook finishes: the worker picks it up on its next 2 s drain rather than on the next command. Worker lanes skip the git/index drift sweep because the parent session owns repository reconciliation.
      if (!workerLane) {
        drift = await reconcileNote(cwd, indexed)
        if (drift !== null) context += `\n\n${drift}`
      }
      const capsule = buildDeltaCapsule(cwd)
      if (capsule !== null) context += `\n\n${capsule}`
    }
    if (!workerLane) {
      const cacheKey = drift === null ? sessionStartCacheKey(cwd, indexed) : undefined
      const cachedCore = cacheKey === undefined ? undefined : readSessionStartCoreCache(cacheKey)
      if (cachedCore !== undefined) {
        context += cachedCore
      } else {
        let coreChecks = ''
        try {
          const dbHealth = checkSymbolBodySize(globalDbPath())
          if (dbHealth.status === 'warn') {
            coreChecks += ` token-goat: ${dbHealth.message}`
          }
        } catch {
          // dodgy DB health check must never block the base reminder
        }
        try {
          const { currentUpgradeDecision, getCachedUpdateStatus, updateAdvice } = await import('./cli_upgrade.js')
          const update = getCachedUpdateStatus()
          const advice = update === null ? null : updateAdvice(currentUpgradeDecision(update))
          if (update?.latest && advice !== null) {
            coreChecks += `\n[token-goat update available: v${update.current} -> v${update.latest}. ${advice}]`
          }
        } catch {
          // non-fatal
        }
        try {
          const { staleBuildNote } = await import('./build_stamp.js')
          const stale = staleBuildNote()
          if (stale !== null) coreChecks += `\n${stale}`
        } catch {
          // non-fatal
        }
        if (cacheKey !== undefined) {
          writeSessionStartCoreCache(cacheKey, coreChecks)
        }
        context += coreChecks
      }
    }
    if (tail !== '') context += `\n\n${tail}`
    if (!reminderOn) context = context.trim()
    return context === '' ? passOutput() : contextOutput(context)
  } catch {
    return tailOnly()
  }
}

registerHook('session_start', sessionStartHandler)

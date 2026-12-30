/** Cache and history commands: bash-history, web-history, clean-cache, prune-cache, cache-audit. D2 appends session / cost commands to this file. */

import { pruneCacheRecallRows } from './recall_index.js'
import { blobFileProblem, collectNewestBlobs, listBlobs, pruneBlobs, sweepLimitsFor, tokenGoatHome, DEFAULT_MAX_COUNT, DEFAULT_MAX_AGE_MS } from './disk_cache.js'
import { pruneShrinkCacheDir, shrinkCacheDirIn } from './shrink_temp_copies.js'
import { BASH_OUTPUT_SUBDIR, BGRUN_RECORD_SUBDIR, isMcpWriteMarker } from './bash_output_cache.js'
import { WEB_OUTPUT_SUBDIR } from './web_cache.js'
import { SESSIONS_SUBDIR, AGENT_SALT_MARKER, AGENT_SALT_SEPARATOR, sessionFileStem } from './session_store.js'
import { pruneSkillOutputs, SKILLS_OUTPUT_SUBDIR } from './skill_cache.js'
import { isInstalled } from './install.js'
import { commandForEntry } from './entry_command.js'
import { cleanupStaleDownloads } from './webfetch.js'
import { buildResumePacket } from './resume.js'
import { getContextPressure, estimateTokens, eventCount, findLatestSessionId, resolveSavedSession, loadSessionCache, getEffectiveAutoTriggerWindow, measurePromptTokens } from './compact.js'
import { buildManifest } from './manifest.js'
import { loadSessionState } from './session_store.js'
import { resolveSessionTranscript } from './session_read.js'
import { runStats } from './cli_stats.js'
import { buildProjectMap, formatProjectMap, formatMemSuggestions, findMemSuggestionCandidates } from './baseline.js'
import { pad, requireNonNegativeStrictInt, countNoun, safeSlice } from './util.js'
import { loadConfig } from './config.js'
import { envBool } from './env.js'
import { displaySafeText, displaySafeJson } from './paths.js'
import { redactReadJson } from './fence_cap.js'
import { emitErr } from './emit.js'
import { CliError } from './command_error.js'
import { echoedValue } from './hint_suggestion_guard.js'

/** Cap a listing to `limit` rows and say so on stderr when rows were dropped. These listings serialize a bare JSON array under `--json`, so there is nowhere in-band to put a `truncated` flag without breaking every pipeline that consumes the array. stderr is the only channel left. A pipeline that discards stderr still cannot see the notice -- that residual risk is real, and named rather than hidden. What is not acceptable is disclosure on neither channel, which is what all three listings did: `--limit 10` against 200 cached entries printed ten rows that were byte-identical to a complete answer. Shared rather than written out three times because the three callers are the same listing with a different row shape, and a notice that exists in two of them is the failure this fixes. */
function capAndNote<T>(rows: readonly T[], limit: number, partial = false): T[] {
  const shown = rows.slice(0, limit)
  if (shown.length < rows.length) {
    // A partial list came from a walk that stopped one row past the limit, so no total is known.
    emitErr(partial
      ? `Showing ${shown.length} entries; more are cached (raise --limit to see the rest).`
      : `Showing ${shown.length} of ${rows.length} entries (raise --limit to see the rest).`)
  }
  return shown
}

/** Parses a `--limit` option to a positive int, defaulting to `dflt` when unset. Shared by cmdBashHistory/cmdWebHistory/cmdMcpHistory, which all validate --limit the same way. `--limit 0` is rejected rather than accepted-and-sliced-to-empty: each caller's zero-results branch prints an absolute claim ("No bash output entries cached.") that a silently-empty `.slice(0, 0)` result would make even when entries genuinely exist -- indistinguishable from a real empty cache. Same false-clean failure mode as runFind's own --limit validation (read_commands.ts) and graph_commands.ts's --top validation. */
function parseLimitOpt(cmdName: string, limitStr: string | undefined, dflt = 30): number {
  if (limitStr === undefined) return dflt
  let n: number
  try {
    n = requireNonNegativeStrictInt('--limit', limitStr)
  } catch {
    throw new CliError(`${cmdName}: --limit must be a positive number, got: ${echoedValue(limitStr)}`)
  }
  if (n === 0) {
    throw new CliError(`${cmdName}: --limit must be a positive number, got: ${echoedValue(limitStr)}`)
  }
  return n
}

// Confirmed storage subdirs operated on by clean-cache and prune-cache.
const CACHE_SUBDIRS = [BASH_OUTPUT_SUBDIR, BGRUN_RECORD_SUBDIR, WEB_OUTPUT_SUBDIR, SESSIONS_SUBDIR, SKILLS_OUTPUT_SUBDIR] as const

// skills entries are plain .txt/.meta files, not disk_cache.ts's JSON blob envelope, so they need skill_cache.ts's own eviction pass instead of the generic pruneBlobs. Sessions are never cut by count (see SWEEPABLE_CACHE_SUBDIRS): a blob is a live conversation's read-dedup state. An explicit count applies to the output folders only; without one the output folders use the worker sweep's limits, count and bytes both.
function pruneSubdir(sub: string, maxCount: number | undefined, maxAgeMs: number): number {
  if (sub === SKILLS_OUTPUT_SUBDIR) return pruneSkillOutputs(maxCount ?? DEFAULT_MAX_COUNT, maxAgeMs)
  const limits = sweepLimitsFor(sub)
  if (!limits.countCapped || maxCount === undefined) return pruneBlobs(sub, limits.maxCount, maxAgeMs, limits.maxBytes)
  return pruneBlobs(sub, maxCount, maxAgeMs)
}

const SESSIONS_KEPT_NOTE = 'kept: sessions are never cut by count, only by age'

function printRemoved(removed: Record<string, number>, total: number): void {
  for (const [sub, n] of Object.entries(removed)) {
    process.stdout.write(`${sub}: removed ${n}${sub === SESSIONS_SUBDIR ? ` (${SESSIONS_KEPT_NOTE})` : ''}\n`)
  }
  process.stdout.write(`total: ${total} removed\n`)
}

// Cache-feature env vars: any value envBool reads as false (the parse config.ts applies to the same keys) disables the named feature.
const CACHE_ENV_GATES: Array<{ key: string; what: string }> = [
  { key: 'TOKEN_GOAT_BASH_COMPRESS', what: 'bash output compression (output is still cached for bash-output and recall)' },
  { key: 'TOKEN_GOAT_COMPACT_ASSIST', what: 'compact-assist manifest injection' },
  { key: 'TOKEN_GOAT_INJECTION_ENABLED', what: 'context injection in hooks' },
]

const INDEXING_SKIP_KB_SANITY_FLOOR = 5



/** List session blobs, excluding agent-salted subagent blobs (see {@link AGENT_SALT_MARKER}) and sorted newest-first. Mirrors compact.ts's `findLatestSessionId` filter: a subagent's blob is often the newest file on disk, so an unfiltered "most recent" pick can surface a narrow subagent-scoped ledger where callers expect the genuine parent session. */
function listParentSessionBlobs(): Array<{ id: string; mtime: number; value: unknown }> {
  return listBlobs(SESSIONS_SUBDIR)
    .filter((b) => !b.id.includes(AGENT_SALT_MARKER))
    .sort((a, b) => b.mtime - a.mtime)
}

/** Newest parent session blob's id and its `files` array, normalized against a malformed or missing shape — shared by cmdSessionSummary and cmdCost, which both need exactly this. Returns null when no parent session blob exists at all (callers render their own "no session" message). */
function getNewestSessionFiles(): { id: string; sessionCount: number; filesArr: Array<Record<string, unknown>> } | null {
  const blobs = listParentSessionBlobs()
  if (blobs.length === 0) return null
  const newest = blobs[0]!
  const raw = (typeof newest.value === 'object' && newest.value !== null) ? (newest.value as Record<string, unknown>) : {}
  const filesArr = Array.isArray(raw['files']) ? (raw['files'] as Array<Record<string, unknown>>) : []
  return { id: newest.id, sessionCount: blobs.length, filesArr }
}

// ── bash-history ─────────────────────────────────────────────────────────────

function emitHistoryOutput<T extends { storedAt: number }>(
  allItems: T[],
  limit: number,
  json: boolean | undefined,
  emptyMessage: string,
  printTable: (items: T[]) => void,
  partial = false,
): void {
  const sorted = allItems.sort((a, b) => b.storedAt - a.storedAt)
  const items = capAndNote(sorted, limit, partial)
  if (json === true) {
    process.stdout.write(displaySafeJson(items) + '\n')
    return
  }
  if (items.length === 0) {
    process.stdout.write(emptyMessage)
    return
  }
  printTable(items)
}

export function cmdBashHistory(opts: { limit?: string; json?: boolean }): void {
  const limit = parseLimitOpt('bash-history', opts.limit)
  // Newest file first, one row past the limit so a remainder is known without loading the rest of the folder.
  const allItems = collectNewestBlobs(BASH_OUTPUT_SUBDIR, limit + 1, ({ id, mtime, value }) => {
    if (isMcpWriteMarker(value)) return null
    if (typeof value !== 'object') return null
    const v = value as Record<string, unknown>
    // The subdir also holds the command-hash redirect blobs storeBashOutputSync writes (a bare `latestId`, no body): they name no command and would list as blank, zero-byte, exit -1 rows beside the entry they point at.
    if (typeof v['command'] !== 'string') return null
    return {
      id,
      command: v['command'],
      storedAt: typeof v['storedAt'] === 'number' ? v['storedAt'] : mtime,
      exitCode: typeof v['exitCode'] === 'number' ? v['exitCode'] : -1,
      sizeBytes: typeof v['sizeBytes'] === 'number' ? v['sizeBytes'] : 0,
    }
  })
  emitHistoryOutput(allItems, limit, opts.json, 'No bash output entries cached.\n', (items) => {
    process.stdout.write(`${pad('id', 18)}  ${pad('bytes', 8)}  ${pad('exit', 4)}  command\n`)
    for (const item of items) {
      // A multi-line command (heredoc, chained script) embeds literal newlines/tabs into item.command; printed raw, each embedded line would break this fixed-width table's one-row-per-entry structure. Same defect class already fixed in mcp_compress.ts's cellText and resume.ts's bash-command line. displaySafeText subsumes the old `[\t\r\n]+ -> ' '` flattening: it escapes those same characters (as `\n`, `\r`, `\t`) so a multi-line command still cannot break this table's one-row-per-entry structure, and it additionally neutralizes the `[tg]` and `[token-goat` spellings, which the strip alone left verbatim.
      const flatCommand = displaySafeText(item.command)
      const preview = flatCommand.length > 80 ? safeSlice(flatCommand, 77) + '...' : flatCommand
      process.stdout.write(`${pad(displaySafeText(item.id), 18)}  ${pad(String(item.sizeBytes), 8)}  ${pad(String(item.exitCode), 4)}  ${preview}\n`)
    }
  }, true)
}

// ── web-history ───────────────────────────────────────────────────────────────

// Web blobs are stored as { url, content } — no status or storedAt field; mtime used for ordering.
export function cmdWebHistory(opts: { limit?: string; json?: boolean }): void {
  const limit = parseLimitOpt('web-history', opts.limit)
  const blobs = listBlobs(WEB_OUTPUT_SUBDIR)
  const allItems = blobs
    .map(({ id, mtime, value }) => {
      if (typeof value !== 'object' || value === null) return null
      const v = value as Record<string, unknown>
      return {
        id,
        url: typeof v['url'] === 'string' ? v['url'] : '',
        bytes: typeof v['content'] === 'string' ? Buffer.byteLength(v['content'], 'utf8') : 0,
        storedAt: mtime,
      }
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)
  emitHistoryOutput(allItems, limit, opts.json, 'No web output entries cached.\n', (items) => {
    process.stdout.write(`${pad('id', 18)}  ${pad('bytes', 8)}  url\n`)
    for (const item of items) {
      process.stdout.write(`${pad(displaySafeText(item.id), 18)}  ${pad(String(item.bytes), 8)}  ${displaySafeText(item.url)}\n`)
    }
  })
}

// ── mcp-history ───────────────────────────────────────────────────────────────

// MCP results share BASH_OUTPUT_SUBDIR with plain bash-output entries (see mcp_cache.ts's storeMcpOutput), distinguished only by the `mcp_` id prefix it mints; this listing filters bash-history's underlying blob set down to just those. `command` is stored as `mcp:<toolName> <input preview>` (see mcp_cache.ts's mcpInputPreview) — split off the `mcp:` marker and first space to recover the tool name for its own column instead of the raw label.
export function cmdMcpHistory(opts: { limit?: string; json?: boolean }): void {
  const limit = parseLimitOpt('mcp-history', opts.limit)
  // A call-key pointer at the newest answer (a bare `latestId`, no command) names no tool and would list as a blank zero-byte row beside the entry it points at.
  const blobs = listBlobs(BASH_OUTPUT_SUBDIR).filter((b) => b.id.startsWith('mcp_') && !isMcpWriteMarker(b.value) && typeof (b.value as Record<string, unknown> | null)?.['command'] === 'string')
  const allItems = blobs
    .map(({ id, mtime, value }) => {
      if (typeof value !== 'object' || value === null) return null
      const v = value as Record<string, unknown>
      const command = typeof v['command'] === 'string' ? v['command'] : ''
      const toolName = command.startsWith('mcp:') ? command.slice(4).split(' ')[0] || '' : ''
      return {
        id,
        toolName,
        storedAt: typeof v['storedAt'] === 'number' ? v['storedAt'] : mtime,
        sizeBytes: typeof v['sizeBytes'] === 'number' ? v['sizeBytes'] : 0,
      }
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)
  emitHistoryOutput(allItems, limit, opts.json, 'No mcp output entries cached.\n', (items) => {
    process.stdout.write(`${pad('id', 18)}  ${pad('bytes', 8)}  tool\n`)
    for (const item of items) {
      process.stdout.write(`${pad(displaySafeText(item.id), 18)}  ${pad(String(item.sizeBytes), 8)}  ${displaySafeText(item.toolName)}\n`)
    }
  })
}

// ── clean-cache ───────────────────────────────────────────────────────────────

export function cmdCleanCache(opts: { json?: boolean }): void {
  const removed: Record<string, number> = {}
  let total = 0
  for (const sub of CACHE_SUBDIRS) {
    const n = pruneSubdir(sub, undefined, DEFAULT_MAX_AGE_MS)
    removed[sub] = n
    total += n
  }
  const shrunk = pruneShrinkCacheDir(shrinkCacheDirIn(tokenGoatHome()))
  removed['image_shrink_cache'] = shrunk
  total += shrunk
  // web_cache (webfetch's own download cache, distinct from the WEB_OUTPUT_SUBDIR entries pruned above) can accumulate orphaned .tmp files left behind by a process killed mid-download -- cleanupStaleDownloads existed, fully tested, with zero production callers until this wiring.
  const staleDownloads = cleanupStaleDownloads()
  removed['web_cache_tmp'] = staleDownloads
  total += staleDownloads
  if (opts.json === true) {
    process.stdout.write(displaySafeJson({ removed, total, sessions: SESSIONS_KEPT_NOTE }) + '\n')
    return
  }
  printRemoved(removed, total)
}

// ── prune-cache ───────────────────────────────────────────────────────────────

/** prune-cache lets the caller specify eviction bounds; clean-cache uses the defaults. */
export function cmdPruneCache(opts: { maxCount?: string; maxAgeHours?: string; json?: boolean }): void {
  let maxCount: number | undefined
  let maxAgeMs = DEFAULT_MAX_AGE_MS

  if (opts.maxCount !== undefined) {
    try {
      maxCount = requireNonNegativeStrictInt('--maxCount', opts.maxCount)
    } catch {
      throw new Error(`--maxCount must be a valid integer, got ${echoedValue(opts.maxCount)}`)
    }
  }

  if (opts.maxAgeHours !== undefined) {
    // The whole text must be digits with an optional fraction: parseFloat read `7d` as 7 and `-5` was clamped to 0, so an unclear age deleted what the user meant to keep.
    const age = opts.maxAgeHours.trim()
    if (!/^\d+(?:\.\d+)?$/.test(age)) {
      throw new Error(`--maxAgeHours must be a valid number of hours, zero or more (for example 24 or 0.5), got ${echoedValue(opts.maxAgeHours)}`)
    }
    maxAgeMs = Number(age) * 3600 * 1000
  }

  const removed: Record<string, number> = {}
  let total = 0
  for (const sub of CACHE_SUBDIRS) {
    const n = pruneSubdir(sub, maxCount, maxAgeMs)
    removed[sub] = n
    total += n
  }
  const shrunk = pruneShrinkCacheDir(shrinkCacheDirIn(tokenGoatHome()), Date.now(), maxAgeMs)
  removed['image_shrink_cache'] = shrunk
  total += shrunk
  // The recall index keeps text past its file; an age limit given here applies to that text too, so `--max-age-hours 0` leaves none.
  pruneCacheRecallRows(maxAgeMs)
  // clean-cache (cmdCleanCache above) sweeps orphaned .tmp download files left behind by a process killed mid-download (see cleanupStaleDownloads in webfetch.ts); prune-cache is documented as "clean-cache but with caller-specified eviction bounds", so it must sweep the same web_cache_tmp files -- cleanupStaleDownloads takes no bounds of its own (it always removes every .tmp file, unconditionally), so there's nothing maxCount/maxAgeHours could even apply to here. Regression: this call was added to cmdCleanCache (30e16aee) but never mirrored onto this sibling command, so `token-goat prune-cache` silently left those files behind while `token-goat clean-cache` swept them.
  const staleDownloads = cleanupStaleDownloads()
  removed['web_cache_tmp'] = staleDownloads
  total += staleDownloads
  if (opts.json === true) {
    process.stdout.write(displaySafeJson({ removed, total, maxCount: maxCount ?? null, maxAgeMs, sessions: SESSIONS_KEPT_NOTE }) + '\n')
    return
  }
  printRemoved(removed, total)
}

// ── cache-audit ───────────────────────────────────────────────────────────────

interface AuditFinding {
  check: string
  ok: boolean
  detail: string
}

/** Check settings.json hook installation and env-var gates; report what was checked and what was found. */
export function cmdCacheAudit(opts: { json?: boolean }): void {
  const findings: AuditFinding[] = []
  // Hooks at either scope are enough, so a scope that lacks them is an issue only when the other lacks them too, and then it is the user scope that carries it.
  const userInstalled = isInstalled('user')
  const projOk = isInstalled('project')
  findings.push({
    check: 'hooks:user',
    ok: userInstalled || projOk,
    detail: userInstalled
      ? 'token-goat hooks installed at user scope (~/.claude/settings.json)'
      : projOk
        ? 'hooks not installed at user scope (optional — project scope has them)'
        : 'hooks not installed at user scope — run: ' + commandForEntry('token-goat install'),
  })
  findings.push({
    check: 'hooks:project',
    ok: true,
    detail: projOk
      ? 'token-goat hooks installed at project scope (./.claude/settings.json)'
      : 'hooks not installed at project scope (optional — user scope is sufficient)',
  })
  for (const { key, what } of CACHE_ENV_GATES) {
    const val = process.env[key]
    const disabled = !envBool(key, true)
    findings.push({
      check: `env:${key}`,
      ok: !disabled,
      detail: disabled ? `${key}=${val} — disables ${what}` : val === undefined ? `${key} unset (feature enabled by default)` : `${key}=${val} (feature enabled)`,
    })
  }
  // A large_file_skip_kb this small silently guts indexing project-wide (nearly every real source file exceeds a few KB, so `token-goat index` would skip almost everything with no error -- exactly what happened when this session's own config.toml was accidentally corrupted to large_file_skip_kb=1, and no existing check surfaced it). 5 KB is well below any file size a legitimate skip-most-large-files config would plausibly choose.
  const skipKb = loadConfig().indexing.large_file_skip_kb
  const skipKbOk = skipKb >= INDEXING_SKIP_KB_SANITY_FLOOR
  findings.push({
    check: 'indexing:large_file_skip_kb',
    ok: skipKbOk,
    detail: skipKbOk
      ? `large_file_skip_kb=${skipKb} (indexing not crippled by an unreasonably small skip threshold)`
      : `large_file_skip_kb=${skipKb} is suspiciously small — most real source files will be skipped from indexing. Reset with: token-goat config set indexing.large_file_skip_kb 2048`,
  })
  const issueCount = findings.filter((f) => !f.ok).length
  if (opts.json === true) {
    process.stdout.write(displaySafeJson({ findings, issueCount }) + '\n')
    return
  }
  for (const f of findings) {
    const mark = f.ok ? 'ok  ' : 'WARN'
    process.stdout.write(`[${mark}] ${displaySafeText(f.check)}: ${displaySafeText(f.detail)}\n`)
  }
  process.stdout.write(issueCount === 0 ? 'cache-audit: no issues found\n' : `cache-audit: ${countNoun(issueCount, 'issue')} found\n`)
}

// ── resume ────────────────────────────────────────────────────────────────────

/** Print a recovery context packet for the given session id. Throws if no session blob found. */
export async function cmdResume(opts: { sessionId: string; json?: boolean }): Promise<void> {
  const packet = await buildResumePacket(opts.sessionId)
  if (packet === null) {
    const problem = opts.sessionId.includes(AGENT_SALT_SEPARATOR) ? null : blobFileProblem(SESSIONS_SUBDIR, sessionFileStem(opts.sessionId))
    if (problem !== null) {
      throw new Error(`the session file for ${echoedValue(opts.sessionId)} exists but ${problem === 'unreadable' ? 'cannot be read' : 'cannot be parsed'}, so no resume packet can be built — check the file's permissions and content in the sessions folder of the data directory`)
    }
    const recent = listParentSessionBlobs().slice(0, 5)
    const known = recent.length === 0
      ? 'no sessions are saved'
      : `recent sessions, newest first: ${recent.map((b) => `${echoedValue(b.id)} (${new Date(b.mtime).toISOString()})`).join(', ')}`
    throw new Error(`no session blob found for ${echoedValue(opts.sessionId)} — ${known}`)
  }
  if (opts.json === true) {
    process.stdout.write(displaySafeJson({ sessionId: opts.sessionId, packet }) + '\n')
    return
  }
  process.stdout.write(packet + (packet.endsWith('\n') ? '' : '\n'))
}

// ── compact-hint ──────────────────────────────────────────────────────────────

/** Show compact manifest info and context pressure. The manifest is built by the same `manifest.ts` builder the pre_compact hook emits, from session state hydrated off disk for this process. It used to be built by a second, unrelated builder in compact.ts, so the token figure printed here sized text the hook would never produce: a reader checking what the next compaction would carry learned nothing about what it actually carries, and the two builders drifted with nothing to notice. */
export function cmdCompactHint(opts: { sessionId?: string; trigger?: string; json?: boolean }): void {
  const sessionId = opts.sessionId ?? findLatestSessionId()
  const cache = sessionId !== null ? loadSessionCache(sessionId) : null
  const transcriptPath = sessionId !== null ? resolveSessionTranscript(sessionId) : null
  const pressure = getContextPressure(cache ?? undefined, transcriptPath ?? undefined)
  let manifest = ''
  let events = 0
  if (sessionId !== null && cache !== null) {
    // The hook runs with this state already hydrated by relay; a CLI process has to load it itself before the builder can see anything.
    loadSessionState(sessionId)
    manifest = buildManifest(sessionId, process.cwd(), transcriptPath ?? undefined)
    events = eventCount(cache)
  }
  const manifestTokens = estimateTokens(manifest)
  const pct = (pressure.fillFraction * 100).toFixed(1)
  if (opts.json === true) {
    const out: Record<string, unknown> = { tier: pressure.tier, fillFraction: pressure.fillFraction, pct: Number(pct), manifestTokens, eventCount: events }
    if (sessionId !== null) out['sessionId'] = sessionId
    if (opts.trigger !== undefined) out['trigger'] = opts.trigger
    process.stdout.write(displaySafeJson(out) + '\n')
    return
  }
  process.stdout.write(`Compact hint — context: ${pressure.tier} (${pct}% full)\n`)
  if (sessionId !== null) process.stdout.write(`Session: ${sessionId}\n`)
  process.stdout.write(`Manifest: ${manifestTokens} tokens, ${countNoun(events, 'event')}\n`)
  if (opts.trigger === 'auto') {
    const limit = Math.round(getEffectiveAutoTriggerWindow(transcriptPath !== null ? measurePromptTokens(transcriptPath) : null))
    const remaining = Math.max(0, Math.round(limit - pressure.fillFraction * limit))
    process.stdout.write(`Auto-compact at ${limit.toLocaleString()} tokens; ~${remaining.toLocaleString()} remaining\n`)
  }
}

// ── session-summary ───────────────────────────────────────────────────────────

/** One-screen summary of the latest cached session: file counts, top files, session id. */
export function cmdSessionSummary(opts: { json?: boolean }): void {
  const session = getNewestSessionFiles()
  if (session === null) {
    if (opts.json === true) {
      process.stdout.write(displaySafeJson({ sessionCount: 0, message: 'no session blobs found' }) + '\n')
      return
    }
    process.stdout.write('No session blobs found.\n')
    return
  }
  const { id, sessionCount, filesArr } = session
  const filesEdited = filesArr.filter((f) => f['wasEdited'] === true).length
  const filesRead = filesArr.filter((f) => f['wasEdited'] !== true).length
  const topFiles = [...filesArr]
    .sort((a, b) => (typeof b['readCount'] === 'number' ? b['readCount'] : 0) - (typeof a['readCount'] === 'number' ? a['readCount'] : 0))
    .slice(0, 5)
    .map((f) => (typeof f['path'] === 'string' ? f['path'] : ''))
    .filter(Boolean)
  if (opts.json === true) {
    process.stdout.write(displaySafeJson({ sessionId: id, sessionCount, filesRead, filesEdited, topFiles }) + '\n')
    return
  }
  process.stdout.write(`Session: ${id}\n`)
  process.stdout.write(`Sessions cached: ${sessionCount}\n`)
  process.stdout.write(`Files read: ${filesRead}, edited: ${filesEdited}\n`)
  if (topFiles.length > 0) {
    process.stdout.write('Top files:\n')
    for (const f of topFiles) process.stdout.write(`  ${displaySafeText(f)}\n`)
  }
}

// ── cost ──────────────────────────────────────────────────────────────────────

/** Tokens-saved / cost breakdown. Thin framing over runStats from cli_stats.ts. */
export function cmdCost(opts: { session?: boolean; json?: boolean }): void {
  if (opts.session === true) {
    const session = resolveSavedSession(process.env['CLAUDE_CODE_SESSION_ID'])
    if (session === null) {
      if (opts.json === true) {
        process.stdout.write(displaySafeJson({ session: true, message: 'no session blobs found' }) + '\n')
        return
      }
      process.stdout.write('No session data found.\n')
      return
    }
    const { id, files: filesArr } = session
    const totalFiles = filesArr.length
    const totalReads = filesArr.reduce((sum, f) => sum + f.readCount, 0)
    const totalBytes = filesArr.reduce((sum, f) => sum + f.sizeBytes, 0)
    if (opts.json === true) {
      process.stdout.write(displaySafeJson({ session: true, sessionId: id, totalFiles, totalReads, totalBytes }) + '\n')
      return
    }
    process.stdout.write(session.scope === 'most-recent-session' ? `Session: ${displaySafeText(id)} (most recent session, not necessarily this one)\n` : `Session: ${displaySafeText(id)}\n`)
    process.stdout.write(`Files touched: ${totalFiles}, total reads: ${totalReads}, bytes scanned: ${totalBytes}\n`)
    return
  }
  runStats(opts.json === true ? { json: true } : {})
}

// ── baseline ──────────────────────────────────────────────────────────────────

/** Emit the project baseline map. --subagent = terser compact variant. */
export function cmdBaseline(opts: { subagent?: boolean; json?: boolean; suggestMem?: boolean }): void {
  const map = buildProjectMap(process.cwd(), { compact: opts.subagent === true, emitsJson: opts.json === true })
  const suggestMem = opts.suggestMem === true
  if (opts.json === true) {
    const jsonOut: Record<string, unknown> = { ...map }
    if (suggestMem) jsonOut['memSuggestions'] = findMemSuggestionCandidates(process.cwd())
    process.stdout.write(redactReadJson(jsonOut) + String.fromCharCode(10))
    return
  }
  let out = formatProjectMap(map, map.compact)
  if (suggestMem) {
    const suggestions = formatMemSuggestions(process.cwd())
    if (suggestions !== '') out = out + String.fromCharCode(10) + suggestions
  }
  process.stdout.write(out + String.fromCharCode(10))
}

/** Session, corpus audit, memory, and output recall command handlers. Implements token-goat session-audit, session-outline, session-slice, context-stats, bootstrap-audit, memory, waste, mcp-audit, recall, statusline, and hint-stats. */

import * as fs from 'node:fs'

import { CliError, out, requireNonNegativeInt, requirePositiveInt } from './cli.js'
import { displaySafeJson } from './paths.js'
import { UNTRUSTED_TOOL_TAG } from './injection_scan.js'
import { redactSecrets, redactSerializedJson } from './secret_redact.js'
import { fenceUntrusted } from './untrusted_fence.js'
import { auditSessionCorpus } from './session_audit.js'
import { formatSessionAudit } from './session_audit_report.js'
import {
  buildSessionOutline,
  formatSessionOutline,
  formatSessionSlice,
  parseTurnRange,
  resolveReadableSessionTranscript,
  sliceSessionTurns,
} from './session_read.js'
import {
  recordStat,
  savedTokensFromBytes,
} from './stats.js'
import { cappedSourceBytesSaved } from './util.js'
import { runContextStats } from './cli_context_stats.js'
import { runBootstrapAudit } from './cli_bootstrap_audit.js'
import { runMemoryCommand } from './cli_memory.js'
import { runWasteCommand } from './cli_waste.js'
import { runMcpAuditCommand } from './cli_mcp_audit.js'
import { runRecallCommand } from './cli_recall.js'
import { isRecallCacheType, type RecallCacheType } from './recall_index.js'
import { runStatuslineCommand } from './cli_statusline.js'
import { runHintStatsCommand } from './cli_hint_stats.js'
import { HINT_CATEGORIES, isHintCategory } from './hint_stats.js'
import { findLatestSessionId } from './compact.js'
import { echoedValue } from './hint_suggestion_guard.js'

export function cmdContextStats(opts: { project?: string; json?: boolean; fix?: boolean; yes?: boolean } = {}): Promise<void> {
  return runContextStats(opts)
}

export function cmdBootstrapAudit(opts: {
  project?: string
  home?: string
  followLinks?: boolean
  json?: boolean
  top?: string
  warnTokens?: string
  failTokens?: string
  warnBytes?: string
  failBytes?: string
} = {}): Promise<void> {
  return runBootstrapAudit({
    ...(opts.project === undefined ? {} : { project: opts.project }),
    ...(opts.home === undefined ? {} : { home: opts.home }),
    ...(opts.followLinks === undefined ? {} : { followLinks: opts.followLinks }),
    ...(opts.json === undefined ? {} : { json: opts.json }),
    ...(opts.top === undefined ? {} : { top: Number(opts.top) }),
    ...(opts.warnTokens === undefined ? {} : { warnTokens: Number(opts.warnTokens) }),
    ...(opts.failTokens === undefined ? {} : { failTokens: Number(opts.failTokens) }),
    ...(opts.warnBytes === undefined ? {} : { warnBytes: Number(opts.warnBytes) }),
    ...(opts.failBytes === undefined ? {} : { failBytes: Number(opts.failBytes) }),
  })
}

export function cmdMemory(opts: { project?: string; analyze?: boolean; fix?: boolean; yes?: boolean } = {}): Promise<void> {
  return runMemoryCommand(opts)
}

export function cmdWaste(opts: { project?: string; transcript?: string; json?: boolean; top?: string; copilot?: boolean } = {}): Promise<void> {
  return runWasteCommand({
    ...(opts.project !== undefined ? { project: opts.project } : {}),
    ...(opts.transcript !== undefined ? { transcript: opts.transcript } : {}),
    ...(opts.json === true ? { json: true } : {}),
    ...(opts.top !== undefined ? { top: requireNonNegativeInt('--top', opts.top) } : {}),
    ...(opts.copilot === true ? { copilot: true } : {}),
  })
}

export async function cmdAudit(opts: { project?: string; transcript?: string; json?: boolean } = {}): Promise<void> {
  const { runAuditCommand } = await import('./cli_audit.js')
  return runAuditCommand({
    ...(opts.project !== undefined ? { project: opts.project } : {}),
    ...(opts.transcript !== undefined ? { transcript: opts.transcript } : {}),
    ...(opts.json === true ? { json: true } : {}),
  })
}

export async function cmdSessionAudit(opts: { dir?: string; json?: boolean; windowDays?: number; toolErrors?: boolean } = {}): Promise<void> {
  let summary
  try {
    summary = await auditSessionCorpus({ ...(opts.dir !== undefined ? { dir: opts.dir } : {}), ...(opts.windowDays !== undefined ? { windowDays: opts.windowDays } : {}) })
  } catch (err) {
    throw new CliError(err instanceof Error ? err.message : String(err))
  }
  if (opts.toolErrors === true) {
    const { formatToolErrorCensus } = await import('./tool_error_census.js')
    out(opts.json === true ? displaySafeJson({ filesScanned: summary.filesScanned, windowDays: summary.windowDays, ...summary.toolErrors }, 0) : formatToolErrorCensus(summary.toolErrors, summary))
    return
  }
  out(opts.json === true ? displaySafeJson(summary, 0) : formatSessionAudit(summary))
}

export async function cmdListingSize(sessionIdOrPath: string | undefined, opts: { project?: string; json?: boolean; top?: string } = {}): Promise<void> {
  const top = opts.top !== undefined ? requireNonNegativeInt('--top', opts.top) : 10
  const transcriptPath = resolveReadableSessionTranscript(
    sessionIdOrPath,
    opts.project !== undefined ? { project: opts.project } : {},
  )
  if (transcriptPath === null) {
    throw new CliError(
      sessionIdOrPath !== undefined
        ? `no session transcript found for ${echoedValue(sessionIdOrPath)}`
        : 'no session transcript found for the current project; pass a session id or path explicitly',
    )
  }
  const { measureListings, renderListingReport } = await import('./listing_size.js')
  const report = await measureListings(transcriptPath)
  out(opts.json === true ? displaySafeJson(report, 0) : renderListingReport(report, top))
}

export async function cmdSessionOutline(sessionIdOrPath: string | undefined, opts: { project?: string; json?: boolean } = {}): Promise<void> {
  const transcriptPath = resolveReadableSessionTranscript(
    sessionIdOrPath,
    opts.project !== undefined ? { project: opts.project } : {},
  )
  if (transcriptPath === null) {
    throw new CliError(
      sessionIdOrPath !== undefined
        ? `no session transcript found for ${echoedValue(sessionIdOrPath)}`
        : 'no session transcript found for the current project; pass a session id or path explicitly',
    )
  }
  const turns = await buildSessionOutline(transcriptPath)
  const text = opts.json === true
    ? redactSerializedJson(displaySafeJson({ transcriptPath, turns }, 0)).text
    : `Transcript: ${transcriptPath}\n${fenceUntrusted(redactSecrets(formatSessionOutline(turns), undefined, { keepLineCount: true }).text, UNTRUSTED_TOOL_TAG)}`
  out(text)
  const fullSourceBytes = sessionTranscriptSize(transcriptPath)
  const bytesSaved = cappedSourceBytesSaved(fullSourceBytes, Buffer.byteLength(text, 'utf8'))
  recordStat('session_outline', bytesSaved, savedTokensFromBytes(bytesSaved))
}

/** Best-effort on-disk size of a session transcript file; 0 if it can't be stat'd (never blocks stat recording). */
export function sessionTranscriptSize(transcriptPath: string): number {
  try {
    return fs.statSync(transcriptPath).size
  } catch {
    return 0
  }
}

export async function cmdSessionSlice(
  sessionIdOrPath: string | undefined,
  opts: { project?: string; range: string; json?: boolean },
): Promise<void> {
  const transcriptPath = resolveReadableSessionTranscript(
    sessionIdOrPath,
    opts.project !== undefined ? { project: opts.project } : {},
  )
  if (transcriptPath === null) {
    throw new CliError(
      sessionIdOrPath !== undefined
        ? `no session transcript found for ${echoedValue(sessionIdOrPath)}`
        : 'no session transcript found for the current project; pass a session id or path explicitly',
    )
  }
  const { start, end } = parseTurnRange(opts.range)
  const turns = await sliceSessionTurns(transcriptPath, start, end)
  // A replayed turn holds whatever a tool once printed: hide secrets in it and fence it as bash-output does.
  const text = opts.json === true
    ? redactSerializedJson(displaySafeJson({ transcriptPath, turns }, 0)).text
    : fenceUntrusted(redactSecrets(formatSessionSlice(turns), undefined, { keepLineCount: true }).text, UNTRUSTED_TOOL_TAG)
  out(text)
  const fullSourceBytes = sessionTranscriptSize(transcriptPath)
  const bytesSaved = cappedSourceBytesSaved(fullSourceBytes, Buffer.byteLength(text, 'utf8'))
  recordStat('session_slice', bytesSaved, savedTokensFromBytes(bytesSaved))
}

export function cmdMcpAudit(opts: { project?: string; json?: boolean } = {}): Promise<void> {
  return runMcpAuditCommand({
    ...(opts.project !== undefined ? { project: opts.project } : {}),
    ...(opts.json === true ? { json: true } : {}),
  })
}

export function cmdRecall(query: string | undefined, opts: { type?: string; limit?: string; json?: boolean } = {}): void {
  let type: RecallCacheType | undefined
  if (opts.type !== undefined) {
    if (!isRecallCacheType(opts.type)) {
      throw new CliError(`--type must be one of: bash, web, mcp (got: ${opts.type})`)
    }
    type = opts.type
  }
  runRecallCommand(query, {
    ...(type !== undefined ? { type } : {}),
    ...(opts.limit !== undefined ? { limit: requirePositiveInt('--limit', opts.limit) } : {}),
    ...(opts.json === true ? { json: true } : {}),
  })
}

export function cmdStatusline(opts: { json?: boolean } = {}): Promise<void> {
  return runStatuslineCommand({ ...(opts.json === true ? { json: true } : {}) })
}

export function cmdHintStats(opts: { json?: boolean; reset?: boolean; markEffective?: string; markIneffective?: string; sessionId?: string } = {}): void {
  // Checked before anything else, so a rejected combination never reaches a write.
  if (opts.sessionId !== undefined) {
    const mutating = [opts.reset === true ? '--reset' : null, opts.markEffective !== undefined ? '--mark-effective' : null, opts.markIneffective !== undefined ? '--mark-ineffective' : null].filter((f) => f !== null)
    if (mutating.length > 0) {
      throw new CliError(`--session-id cannot be combined with ${mutating.join(', ')}: those change cross-session state (every session's emissions and marks), not one session's view`)
    }
  }
  const session = opts.sessionId === undefined ? undefined : resolveHintStatsSession(opts.sessionId)
  if (opts.markEffective !== undefined && !isHintCategory(opts.markEffective)) {
    throw new CliError(`--mark-effective must be one of: ${HINT_CATEGORIES.join(', ')} (got: ${opts.markEffective})`)
  }
  if (opts.markIneffective !== undefined && !isHintCategory(opts.markIneffective)) {
    throw new CliError(`--mark-ineffective must be one of: ${HINT_CATEGORIES.join(', ')} (got: ${opts.markIneffective})`)
  }
  runHintStatsCommand({
    ...(opts.json === true ? { json: true } : {}),
    ...(opts.reset === true ? { reset: true } : {}),
    ...(opts.markEffective !== undefined && isHintCategory(opts.markEffective) ? { markEffective: opts.markEffective } : {}),
    ...(opts.markIneffective !== undefined && isHintCategory(opts.markIneffective) ? { markIneffective: opts.markIneffective } : {}),
    ...(session !== undefined ? { sessionId: session } : {}),
  })
}

// `latest` goes through the same resolver `compact-hint` uses when given no --session-id (the newest parent session state on disk); anything else is taken as a literal session id.
function resolveHintStatsSession(arg: string): string {
  const trimmed = arg.trim()
  if (trimmed === '') throw new CliError('--session-id needs a session id, or `latest` for the most recent session')
  if (trimmed !== 'latest') return trimmed
  const latest = findLatestSessionId()
  if (latest === null) throw new CliError('--session-id latest: no session state found on disk; pass a session id explicitly')
  return latest
}

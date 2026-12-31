/** The start of a session as `token-goat context-stats` shows it: the listings the session carries (estimated from bytes), and the prompt size the host measured in its own transcript (Claude Code usage, Copilot CLI token accounting). A transcript past SESSION_READ_CAP_BYTES is read from its last bytes only. Reports sizes and counts, never transcript text. */

import * as fs from 'node:fs'
import * as readline from 'node:readline'

import { buildCopilotWasteReport, findProjectSession, isCopilotTranscript } from './copilot_waste.js'
import { KNOWN_HARNESS_NAMES, detectHarness } from './bridges/registry.js'
import { applyListingAttachment, newState, summarize } from './listing_size.js'
import { ReadDeniedError, assertReadAllowed } from './read_deny.js'
import { resolveSessionTranscript } from './session_read.js'

/** A transcript or event log past this many bytes is read from its last SESSION_READ_CAP_BYTES, or not read at all. */
export const SESSION_READ_CAP_BYTES = 32 * 1024 * 1024

/** The one line that names what the start holds beyond the parts we can name. */
export const NOT_ITEMISED_LABEL = 'not itemised (system prompt, tool definitions)'

/** The same line when the window starts at a compaction: the first request then also carries the summary and the first message. */
export const NOT_ITEMISED_AFTER_COMPACTION_LABEL = 'not itemised (system prompt, tool definitions, compaction summary, first message)'

/** Substrings that let the scan skip every line that cannot carry a listing, a deferred-tool delta, a window start or a usage object. */
const SCAN_HINTS = ['_listing', 'deferred_tools_delta', 'compact_boundary', '"usage"']
const PROMPT_KEYS = ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']

export interface EstimatedPart {
  count: number
  /** Bytes / 4, the same estimate listing-size prints. */
  tokens: number
}

export interface SessionStart {
  /** The host whose session was read, or null when no session was read. */
  host: 'claude-code' | 'copilot-cli' | null
  /** Why a host-measured number is missing; null when none is missing for a reason. */
  note: string | null
  /** Bytes of the transcript or event log, or null when none was found. */
  transcript_bytes: number | null
  /** True when only the last SESSION_READ_CAP_BYTES of the transcript were read. */
  tail_only: boolean
  /** Estimates from bytes; null when this host does not expose the listing. */
  skills: EstimatedPart | null
  agents: EstimatedPart | null
  deferred_tools: EstimatedPart | null
  /** Measured by the host: the prompt size of the first request after the last window start. */
  first_request_tokens: number | null
  /** True when the window starts at a compaction (Claude Code only). */
  after_compaction: boolean
  /** Measured by the host: the prompt size of the last request (Copilot CLI: its last shutdown). */
  now_tokens: number | null
  /** Requests in the last window whose usage was read (Claude Code only). */
  requests_in_window: number | null
  /** Measured by the host: the tool definitions Copilot CLI counts; null when no host source exists. */
  tool_definitions_tokens: number | null
  /** The measured start less the parts we can name; computed by the caller, null when the start is not measured. */
  not_itemised_tokens: number | null
}

interface ClaudeScan {
  skills: ReturnType<typeof summarize>
  agents: ReturnType<typeof summarize>
  deferred: Map<string, number>
  firstRequest: number | null
  nowRequest: number | null
  requests: number
  sawUsage: boolean
  /** True when a compaction boundary was read, so the first request after it is the window start. */
  boundarySeen: boolean
}

/** The not-measured result for a transcript the OS will not let us read, or null for any other error (which the caller rethrows). */
function unreadable(err: unknown): SessionStart | null {
  const code = (err as NodeJS.ErrnoException).code
  if (code === 'EBUSY') return unmeasured(null, 'transcript is locked by another process')
  if (code === 'EPERM' || code === 'EACCES') return unmeasured(null, 'transcript cannot be read: permission denied')
  return null
}

function unmeasured(host: SessionStart['host'], note: string | null): SessionStart {
  return {
    host,
    note,
    transcript_bytes: null,
    tail_only: false,
    skills: null,
    agents: null,
    deferred_tools: null,
    first_request_tokens: null,
    now_tokens: null,
    requests_in_window: null,
    after_compaction: false,
    tool_definitions_tokens: null,
    not_itemised_tokens: null,
  }
}

function estimate(bytes: number, count: number): EstimatedPart {
  return { count, tokens: Math.floor(bytes / 4) }
}

/** The prompt-side token count of one usage record, or null when it carries none of PROMPT_KEYS: unmeasured, not zero. */
function promptTokens(usage: Record<string, unknown>): number | null {
  const counted = PROMPT_KEYS.filter((k) => typeof usage[k] === 'number')
  return counted.length === 0 ? null : counted.reduce((n, k) => n + (usage[k] as number), 0)
}

/** One pass over a Claude Code transcript from `start`: listings as they stand at the end, deferred tool names, and usage from the last window start. */
async function scanClaudeTranscript(file: string, start: number): Promise<ClaudeScan> {
  const skills = newState()
  const agents = newState()
  const deferred = new Map<string, number>()
  let firstRequest: number | null = null
  let nowRequest: number | null = null
  let requestIds = new Set<string>()
  let sawUsage = false
  let boundarySeen = false
  const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8', start }), crlfDelay: Infinity })
  for await (const line of rl) {
    if (!SCAN_HINTS.some((hint) => line.includes(hint))) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    if (parsed === null || typeof parsed !== 'object') continue
    const record = parsed as Record<string, unknown>
    const attachment = record['attachment']
    if (attachment !== null && typeof attachment === 'object') {
      const att = attachment as Record<string, unknown>
      if (att['type'] === 'deferred_tools_delta') {
        for (const n of Array.isArray(att['addedNames']) ? att['addedNames'] : []) if (typeof n === 'string') deferred.set(n, Buffer.byteLength(n, 'utf8'))
        for (const n of Array.isArray(att['removedNames']) ? att['removedNames'] : []) if (typeof n === 'string') deferred.delete(n)
      } else {
        applyListingAttachment(att, skills, agents)
      }
    }
    // A compaction starts a new window: its first request is the start the next window is measured from.
    if (record['type'] === 'system' && record['subtype'] === 'compact_boundary') {
      boundarySeen = true
      firstRequest = null
      requestIds = new Set<string>()
    }
    const message = record['message']
    if (message === null || typeof message !== 'object') continue
    const usage = (message as Record<string, unknown>)['usage']
    if (usage === null || typeof usage !== 'object') continue
    const prompt = promptTokens(usage as Record<string, unknown>)
    // A usage record with no token count says nothing about the window, so it is skipped rather than counted as zero.
    if (prompt === null) continue
    sawUsage = true
    nowRequest = prompt
    if (firstRequest === null) firstRequest = prompt
    const id = (message as Record<string, unknown>)['id']
    if (typeof id === 'string') requestIds.add(id)
  }
  return { skills: summarize(skills), agents: summarize(agents), deferred, firstRequest, nowRequest, requests: requestIds.size, sawUsage, boundarySeen }
}

function measureCopilotSession(eventsPath: string, bytes: number): SessionStart {
  if (bytes > SESSION_READ_CAP_BYTES) return { ...unmeasured('copilot-cli', 'event log over 32 MB, not read'), transcript_bytes: bytes }
  const tokens = buildCopilotWasteReport(eventsPath).tokens
  if (tokens === null) return { ...unmeasured('copilot-cli', 'no shutdown event in the session yet'), transcript_bytes: bytes }
  return {
    ...unmeasured('copilot-cli', null),
    transcript_bytes: bytes,
    now_tokens: tokens.currentTokens,
    tool_definitions_tokens: tokens.toolDefinitionsTokens,
  }
}

/** The session start for `projectRoot`: `session` (an id or transcript path) when given, else the session this host runs in. Never throws for a missing or denied transcript. */
export async function measureSessionStart(projectRoot: string, session?: string): Promise<SessionStart> {
  // A plain terminal reports 'generic'; only a harness we know to have another transcript format is refused.
  const harness = detectHarness()
  if (KNOWN_HARNESS_NAMES.has(harness) && harness !== 'claudecode' && harness !== 'copilot_cli' && harness !== 'generic') {
    return unmeasured(null, 'not measured on this host')
  }
  const target = session ?? findProjectSession(projectRoot)?.path
  let transcript: string | null
  try {
    transcript = target === undefined ? null : resolveSessionTranscript(target, { project: projectRoot })
    if (transcript !== null) assertReadAllowed(transcript, { cwd: projectRoot, projectDir: projectRoot })
  } catch (err) {
    if (err instanceof ReadDeniedError) return unmeasured('claude-code', 'transcript denied by a read rule')
    const refused = unreadable(err)
    if (refused !== null) return refused
    throw err
  }
  if (transcript === null) return unmeasured(null, 'no session transcript found')
  let bytes: number
  try {
    bytes = fs.statSync(transcript).size
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return unmeasured(null, 'transcript vanished before it was measured')
    const refused = unreadable(err)
    if (refused !== null) return refused
    throw err
  }
  if (isCopilotTranscript(transcript)) {
    try {
      return measureCopilotSession(transcript, bytes)
    } catch (err) {
      const refused = unreadable(err)
      if (refused !== null) return refused
      throw err
    }
  }
  const tail = bytes > SESSION_READ_CAP_BYTES
  let scan: ClaudeScan
  try {
    scan = await scanClaudeTranscript(transcript, tail ? bytes - SESSION_READ_CAP_BYTES : 0)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return unmeasured(null, 'transcript vanished before it was measured')
    const refused = unreadable(err)
    if (refused !== null) return refused
    throw err
  }
  // Past the cap, a window start read from before the tail is unknown: only a compaction in the tail fixes it.
  const windowStartKnown = !tail || scan.boundarySeen
  const firstRequest = windowStartKnown ? scan.firstRequest : null
  const note = !windowStartKnown
    ? 'window start is before the last 32 MB'
    : firstRequest !== null ? null : scan.sawUsage ? 'no usage record after the last compaction' : tail ? 'no usage record in the last 32 MB' : 'no usage record in the transcript'
  return {
    host: 'claude-code',
    note,
    transcript_bytes: bytes,
    tail_only: tail,
    skills: estimate(scan.skills.bytes, scan.skills.entries.length),
    agents: estimate(scan.agents.bytes, scan.agents.entries.length),
    deferred_tools: estimate([...scan.deferred.values()].reduce((n, b) => n + b, 0), scan.deferred.size),
    first_request_tokens: firstRequest,
    now_tokens: scan.nowRequest,
    requests_in_window: firstRequest === null ? null : scan.requests,
    after_compaction: scan.boundarySeen,
    tool_definitions_tokens: null,
    not_itemised_tokens: null,
  }
}

/** The measured start less the parts we can name (CLAUDE.md, MEMORY.md, the listings); null when the start is not measured. */
export function notItemisedTokens(start: SessionStart, namedInstructionTokens: number): number | null {
  if (start.first_request_tokens === null) return null
  const named = namedInstructionTokens + (start.skills?.tokens ?? 0) + (start.agents?.tokens ?? 0) + (start.deferred_tools?.tokens ?? 0)
  return start.first_request_tokens - named
}

function notMeasured(start: SessionStart): string {
  return `not measured (${start.note ?? 'no host count in the session'})`
}

/** Human lines for the session start; sizes and counts only. */
export function renderSessionStart(start: SessionStart): string {
  const lines = ['## Session start']
  if (start.host === null) return `${NOT_ITEMISED_LABEL}: ${notMeasured(start)}`
  const readLine = start.tail_only
    ? `last 32 MB of a ${Math.round((start.transcript_bytes ?? 0) / 1024 / 1024)} MB transcript`
    : `${Math.round((start.transcript_bytes ?? 0) / 1024)} KB transcript`
  lines.push(`host: ${start.host === 'claude-code' ? 'Claude Code' : 'Copilot CLI'}, read: ${readLine}`)
  if (start.host === 'claude-code') {
    lines.push('Measured by the host (usage in the transcript; prompt = input + cache write + cache read):')
    lines.push(`  first request after the last window start: ${start.first_request_tokens === null ? notMeasured(start) : `${start.first_request_tokens} tok`}`)
    lines.push(`  now (last of ${start.requests_in_window ?? 0} requests in the window): ${start.now_tokens === null ? 'not in the transcript' : `${start.now_tokens} tok`}`)
    lines.push('Estimated from bytes (bytes / 4):')
    lines.push(`  ${start.skills?.tokens ?? 0} tok  skills listing, ${start.skills?.count ?? 0} listed`)
    lines.push(`  ${start.agents?.tokens ?? 0} tok  agents listing, ${start.agents?.count ?? 0} listed`)
    lines.push(`  ${start.deferred_tools?.tokens ?? 0} tok  deferred tools, ${start.deferred_tools?.count ?? 0} named`)
  } else {
    lines.push('  skills, agents, deferred tools: not measured on this host')
    lines.push('Measured by the host (token counts in events.jsonl):')
    lines.push(`  now (currentTokens at its last shutdown): ${start.now_tokens === null ? notMeasured(start) : `${start.now_tokens} tok`}`)
    lines.push('  first request after the last window start: not measured on this host')
  }
  if (start.tool_definitions_tokens !== null) lines.push(`  ${start.tool_definitions_tokens} tok  tool definitions (host count)`)
  lines.push(`${start.after_compaction ? NOT_ITEMISED_AFTER_COMPACTION_LABEL : NOT_ITEMISED_LABEL}: ${notItemisedText(start)}`)
  return lines.join('\n')
}

/** The not-itemised amount for the render; a negative estimate says the estimates exceed the measure, never a minus sign. */
function notItemisedText(start: SessionStart): string {
  const tokens = start.not_itemised_tokens
  if (tokens === null) return notMeasured(start)
  if (tokens < 0) return `estimates exceed the measured size by ${-tokens} tok`
  return `${tokens} tok`
}

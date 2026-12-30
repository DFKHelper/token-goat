/** Session spend-ledger: parses a Claude Code session transcript (JSONL) and attributes token cost per tool call, per tool name, and per file, then flags a few concrete waste signals. Backs `token-goat waste`. Transcript format (Claude Code, not otherwise documented in this repo -- confirmed empirically against real transcripts under `~/.claude/projects/<slug>/*.jsonl`): one JSON object per line. Assistant lines have `message.content` containing `{ type: 'tool_use', id, name, input }` blocks; the corresponding result arrives in a later `user`-role line as a `{ type: 'tool_result', tool_use_id, content }` block, where `content` is either a plain string or an array of `{ type: 'text', text }` blocks. Line order in the file is chronological. */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { StringDecoder } from 'node:string_decoder'

import { projectTranscriptsDir } from './claude_config_dir.js'
import { estimateTokens } from './overflow_guard.js'
import { commandHash, getBashOutput, normalizeCommandForCacheKey, withRequestGitState, type CommandShell } from './bash_output_cache.js'
import { resolveBashCall } from './hooks_bash_commands.js'
import { realSpelling } from './paths.js'
import { redactOrWithhold } from './redact_or_withhold.js'
import {
  accumulateResidentLine,
  createResidentContextStats,
  summarizeResidentContext,
  type ResidentContextStats,
  type ResidentContextSummary,
} from './resident_context.js'

// ---- transcript discovery ----------------------------------------------------

/** Return the most-recently-modified `*.jsonl` transcript for `projectRoot`, or null if none exist. */
export function findLatestTranscript(projectRoot: string): string | null {
  const dir = projectTranscriptsDir(projectRoot)
  let entries: string[]
  try {
    entries = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl'))
  } catch {
    return null
  }
  let best: { file: string; mtimeMs: number } | null = null
  for (const name of entries) {
    const full = path.join(dir, name)
    let stat: fs.Stats
    try {
      stat = fs.statSync(full)
    } catch {
      continue
    }
    if (best === null || stat.mtimeMs > best.mtimeMs) best = { file: full, mtimeMs: stat.mtimeMs }
  }
  return best?.file ?? null
}

// ---- parsing ------------------------------------------------------------------

export interface ParsedToolCall {
  /** Position in the transcript, in encounter order (0-based). */
  seq: number
  id: string
  name: string
  input: unknown
  /** Best-effort file path for Read/Edit/Write/NotebookEdit calls. */
  filePath: string | null
  /** Best-effort shell command for Bash calls. */
  command: string | null
  /** Short human-readable description of the input (file path, command, pattern, ...). */
  summary: string
  /** Working directory recorded on the transcript line this call appeared on, if present. */
  cwd: string | null
}

export interface ParsedTranscript {
  calls: ParsedToolCall[]
  resultTextById: Map<string, string>
  /** Per-assistant-turn estimated token total of that turn's own `type:'text'` content blocks (one entry per assistant message that had at least one text block; a pure tool_use message with no text contributes no entry at all, so `assistantTurns.length` counts turns that actually said something, not every assistant message -- this is the count `assistantOutputCost` uses for its resend multiplier, so it deliberately excludes silent tool-only turns). */
  assistantTurns: number[]
  /** Harness-injected context counted off the same pass. These lines carry no `message`, so the tool-call parser below skips them entirely -- which is exactly why this class of cost went unreported until now. See resident_context.ts. */
  resident: ResidentContextStats
  /** Non-blank lines the file held. */
  transcriptLines: number
  /** Of those, the lines that failed JSON.parse (a truncated write, a corrupt tail) and so contributed nothing to the calls above. */
  unparseableLines: number
}

export function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? ''
  } catch {
    return ''
  }
}

const FILE_PATH_TOOLS = new Set(['Read', 'Edit', 'Write', 'NotebookEdit', 'MultiEdit'])

function extractFilePath(name: string, input: unknown): string | null {
  if (!FILE_PATH_TOOLS.has(name)) return null
  if (input === null || typeof input !== 'object') return null
  const o = input as Record<string, unknown>
  const fp = o['file_path']
  if (typeof fp === 'string') return fp
  // NotebookEdit's real wire field is `notebook_path`, not `file_path` (mirrors hooks_common.ts's getFilePath fallback) -- without this, every NotebookEdit call's filePath came back null, so tokensByFile silently dropped its token cost from the per-file breakdown instead of attributing it, the same class of gap already fixed for MultiEdit above.
  const notebookPath = o['notebook_path']
  return typeof notebookPath === 'string' ? notebookPath : null
}

function extractCommand(name: string, input: unknown): string | null {
  if (name !== 'Bash' && name !== 'PowerShell') return null
  if (input === null || typeof input !== 'object') return null
  const cmd = (input as Record<string, unknown>)['command']
  return typeof cmd === 'string' ? cmd : null
}

function summarizeInput(name: string, input: unknown, filePath: string | null, command: string | null): string {
  // Masked before the cut, so a secret the cut would split is still seen whole by the redactor.
  const cut = (text: string): string => {
    const masked = redactOrWithhold(text, true)
    return masked.length > 100 ? `${masked.slice(0, 100)}…` : masked
  }
  if (filePath !== null) return cut(filePath)
  if (command !== null) return cut(command)
  if (input === null || typeof input !== 'object') return ''
  const o = input as Record<string, unknown>
  for (const key of ['pattern', 'query', 'path', 'description', 'prompt']) {
    const v = o[key]
    if (typeof v === 'string') return cut(v)
  }
  return cut(safeStringify(input))
}

/** Flatten a `tool_result` block's `content` (string or array of `{type:'text',text}` blocks) to plain text. */
export function extractResultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((b) => {
        if (b !== null && typeof b === 'object' && (b as Record<string, unknown>)['type'] === 'text') {
          const t = (b as Record<string, unknown>)['text']
          return typeof t === 'string' ? t : ''
        }
        return ''
      })
      .join('\n')
  }
  return ''
}

/** Read a text file's lines without ever holding the whole file as one string. A JSONL transcript is read line by line anyway, but reading it whole first puts a ceiling on it that has nothing to do with memory: V8 refuses any string past about 512 MB, and readFileSync throws there rather than returning a short read, so every command that parses a transcript died outright on a long session -- `Cannot create a string longer than 0x1fffffe8 characters`, against a real 570 MB transcript, on exactly the sessions an audit is most worth running against. The decoder carries a partial multi-byte character across the chunk boundary, which a plain buffer-to-string per chunk would corrupt. */
export function* readFileLines(filePath: string): Generator<string> {
  const fd = fs.openSync(filePath, 'r')
  try {
    const buf = Buffer.allocUnsafe(1 << 20)
    const decoder = new StringDecoder('utf8')
    let carry = ''
    for (;;) {
      const bytes = fs.readSync(fd, buf, 0, buf.length, null)
      if (bytes === 0) break
      const lines = (carry + decoder.write(buf.subarray(0, bytes))).split('\n')
      carry = lines.pop() ?? ''
      for (const line of lines) yield line
    }
    carry += decoder.end()
    if (carry !== '') yield carry
  } finally {
    fs.closeSync(fd)
  }
}

/** Parse a transcript JSONL file into ordered tool calls plus a map of tool_use id -> result text. */
export function parseTranscript(transcriptPath: string): ParsedTranscript {
  const calls: ParsedToolCall[] = []
  const resultTextById = new Map<string, string>()
  const assistantTurns: number[] = []
  const seenCallIds = new Set<string>()
  const resident = createResidentContextStats()
  let seq = 0
  let transcriptLines = 0
  let unparseableLines = 0

  for (const line of readFileLines(transcriptPath)) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    transcriptLines += 1
    let obj: unknown
    try {
      obj = JSON.parse(trimmed)
    } catch {
      // Counted, not dropped: the report prints how many lines it could not read, so a total over a partly read transcript is never presented as the whole.
      unparseableLines += 1
      continue
    }
    if (obj === null || typeof obj !== 'object') continue
    const o = obj as Record<string, unknown>
    // Before the `message` gate below, not after: attachment and compaction-boundary lines have no `message` at all, so anything placed after that early-continue would never see one.
    accumulateResidentLine(resident, o, trimmed.length)
    // Claude Code repeats assistant messages in `api-request-blob` lines: they are copies, never new calls or turns.
    if (o['type'] === 'api-request-blob') continue
    const message = o['message']
    if (message === null || typeof message !== 'object') continue
    const messageObj = message as Record<string, unknown>
    const content = messageObj['content']
    if (!Array.isArray(content)) continue
    const role = typeof messageObj['role'] === 'string' ? messageObj['role'] : null
    const cwd = typeof o['cwd'] === 'string' ? (o['cwd'] as string) : null

    // Assistant-authored text blocks in this message, if any -- accumulated across the whole message and pushed once below, not per-block, since a turn's cost is what gets resent as one unit on every later request.
    let turnTextTokens = 0
    let sawTextBlock = false

    for (const block of content) {
      if (block === null || typeof block !== 'object') continue
      const b = block as Record<string, unknown>

      if (b['type'] === 'tool_use' && typeof b['id'] === 'string' && typeof b['name'] === 'string') {
        // A call is counted by its tool-use id, so a copy on a line type this build does not know is still one call.
        if (seenCallIds.has(b['id'])) continue
        seenCallIds.add(b['id'])
        const name = b['name']
        const input = b['input']
        const filePath = extractFilePath(name, input)
        const command = extractCommand(name, input)
        calls.push({
          seq: seq++,
          id: b['id'],
          name,
          input,
          filePath,
          command,
          summary: summarizeInput(name, input, filePath, command),
          cwd,
        })
      } else if (b['type'] === 'tool_result' && typeof b['tool_use_id'] === 'string') {
        const id = b['tool_use_id']
        if (!resultTextById.has(id)) {
          resultTextById.set(id, extractResultText(b['content']))
        }
      } else if (role === 'assistant' && b['type'] === 'text' && typeof b['text'] === 'string') {
        // Deliberately NOT counting tool_use blocks here: their cost is already attributed via the tool-result ledger above (costPerCall/tokensByTool/tokensByFile), so summing them again here would double-count the same tokens under a different label.
        sawTextBlock = true
        turnTextTokens += estimateTokens(b['text'])
      }
    }

    if (role === 'assistant' && sawTextBlock) assistantTurns.push(turnTextTokens)
  }

  return { calls, resultTextById, assistantTurns, resident, transcriptLines, unparseableLines }
}

// ---- cost attribution -----------------------------------------------------

export interface ToolCallCost extends ParsedToolCall {
  tokens: number
}

/** Attach an estimated token cost (via {@link estimateTokens}) to every parsed call: the result the tool returned plus the input the model wrote for the call. */
export function costPerCall(parsed: ParsedTranscript): ToolCallCost[] {
  return parsed.calls.map((c) => ({
    ...c,
    tokens: estimateTokens(parsed.resultTextById.get(c.id) ?? '') + estimateTokens(safeStringify(c.input)),
  }))
}

export interface TokensByKey {
  key: string
  tokens: number
}

function aggregateSortedDesc(pairs: Iterable<[string, number]>): TokensByKey[] {
  return [...pairs].map(([key, tokens]) => ({ key, tokens })).sort((a, b) => b.tokens - a.tokens)
}

/** Total tokens per tool name (Read, Bash, Grep, ...). */
export function tokensByTool(costs: ToolCallCost[]): TokensByKey[] {
  const m = new Map<string, number>()
  for (const c of costs) m.set(c.name, (m.get(c.name) ?? 0) + c.tokens)
  return aggregateSortedDesc(m)
}

/** Total tokens per file path, for Read/Edit/Write/NotebookEdit calls only. */
export function tokensByFile(costs: ToolCallCost[]): TokensByKey[] {
  const m = new Map<string, number>()
  for (const c of costs) {
    if (c.filePath === null) continue
    const shown = redactOrWithhold(c.filePath, true)
    m.set(shown, (m.get(shown) ?? 0) + c.tokens)
  }
  return aggregateSortedDesc(m)
}

/** The `n` most expensive individual tool calls, by result tokens. */
export function topExpensiveCalls(costs: ToolCallCost[], n: number): ToolCallCost[] {
  return [...costs].sort((a, b) => b.tokens - a.tokens).slice(0, n)
}

// ---- waste signals ----------------------------------------------------------

export interface NeverTouchedFile {
  filePath: string
  tokens: number
}

/** The spellings a later command may use for a read path, searched in the call input's JSON text: as recorded (JSON-escaped), with forward slashes, with doubled backslashes (a Windows separator in JSON text), relative to the folder the read ran in in each of those, and, for a drive path, with the drive letter in either case and in the Git Bash form /c/... */
function pathSpellings(filePath: string, cwd: string | null): string[] {
  const bases = new Set<string>([filePath.replace(/\\/g, '/')])
  const drive = /^([A-Za-z]):\/(.*)$/s.exec(filePath.replace(/\\/g, '/'))
  if (drive !== null) {
    const letter = drive[1] ?? ''
    const rest = drive[2] ?? ''
    for (const l of [letter.toLowerCase(), letter.toUpperCase()]) {
      bases.add(`${l}:/${rest}`)
      bases.add(`/${l}/${rest}`)
    }
  }
  if (cwd !== null) {
    const rel = path.relative(realSpelling(cwd), realSpelling(filePath)).replace(/\\/g, '/')
    if (rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)) bases.add(rel)
  }
  const forms = new Set<string>([JSON.stringify(filePath).slice(1, -1)])
  for (const base of bases) {
    forms.add(base)
    if (!base.startsWith('/')) forms.add(base.replace(/\//g, '\\\\'))
  }
  return [...forms]
}

/** True when the text in front of position `at` is a lone `./` or `.\` (doubled in JSON text), not the tail of `../` or of a longer name. */
function afterBareDotSlash(text: string, at: number): boolean {
  const sepLen = text[at - 1] === '/' ? 1 : text.slice(at - 2, at) === '\\\\' ? 2 : 0
  if (sepLen === 0 || text[at - sepLen - 1] !== '.') return false
  const beforeDot = at - sepLen - 2 < 0 ? '' : (text[at - sepLen - 2] as string)
  return beforeDot === '' || !/[A-Za-z0-9_./\\-]/.test(beforeDot)
}

/** True when `form` appears in `text` as a whole path: not glued to a longer name before it (extra.ts, lib/src/a.ts, ../src/a.ts) or after it (a.tsx). A leading ./ or .\ (doubled in JSON text) on its own is the same folder, so it does not count as glued. */
function mentionsWholePath(text: string, form: string): boolean {
  const word = /[A-Za-z0-9_./\\-]/
  for (let at = text.indexOf(form); at !== -1; at = text.indexOf(form, at + 1)) {
    const before = at === 0 ? '' : (text[at - 1] as string)
    const after = text[at + form.length] ?? ''
    if (before !== '' && word.test(before) && !afterBareDotSlash(text, at)) continue
    if (after !== '' && /[A-Za-z0-9_-]/.test(after)) continue
    return true
  }
  return false
}

/** Files read via Read whose path is never referenced again afterward: no later Read/Edit/Write/NotebookEdit of the same path, and no later tool_use whose input mentions the path anywhere (e.g. a Grep scoped to it, or a Bash command operating on it). Aggregated per file across all of that file's Read calls, anchored at the *first* Read of the file -- a second Read of the same path is itself a "referenced again" event, so it must count as touching the file rather than reset the window. */
export function neverTouchedAgain(costs: ToolCallCost[]): NeverTouchedFile[] {
  const readsByFile = new Map<string, ToolCallCost[]>()
  for (const c of costs) {
    if (c.name !== 'Read' || c.filePath === null) continue
    const arr = readsByFile.get(c.filePath) ?? []
    arr.push(c)
    readsByFile.set(c.filePath, arr)
  }

  // Each call's input is serialized once for the whole run, not once per file read.
  const inputTexts = readsByFile.size > 0 ? costs.map((c) => safeStringify(c.input)) : []
  const out: NeverTouchedFile[] = []
  for (const [filePath, reads] of readsByFile) {
    const firstSeq = Math.min(...reads.map((r) => r.seq))
    // The input is searched as JSON text, where a backslash of a Windows path is doubled and a quote escaped, so the path is searched in that form.
    const forms = pathSpellings(filePath, reads[0]?.cwd ?? null)
    const touchedLater = costs.some((c, i) => {
      if (c.seq <= firstSeq) return false
      if (c.filePath === filePath) return true
      const text = inputTexts[i] as string
      return forms.some((f) => mentionsWholePath(text, f))
    })
    if (!touchedLater) {
      out.push({ filePath: redactOrWithhold(filePath, true), tokens: reads.reduce((n, r) => n + r.tokens, 0) })
    }
  }
  return out.sort((a, b) => b.tokens - a.tokens)
}

export interface RepeatedBashCommand {
  /** Normalized command (see `normalizeCommandForCacheKey`). */
  normalized: string
  count: number
  totalTokens: number
  avgTokens: number
}

/** The shell a recorded call ran in, as the post hook keys it: the PowerShell tool runs PowerShell, the Bash tool a POSIX shell. */
function recordedShell(name: string): CommandShell {
  return name === 'PowerShell' ? 'ps' : 'posix'
}

/** Bash commands run 2+ times in the session (grouped by `normalizeCommandForCacheKey`) where none of the repeat runs hit token-goat's own bash-output cache (`bash_output_cache.ts`). Cache membership is checked best-effort via `commandHash` + `getBashOutput` for each occurrence under the command and directory `resolveBashCall` derives from its recorded command and cwd, the key the Bash post hook stored its output under; a lookup that throws (e.g. a transient fingerprint probe failure) is treated as a miss rather than aborting the whole report. Note this check reflects the *current* on-disk cache state, not the cache state at the time each historical command ran -- a git-mutable command (`git status`/`git diff`) in particular is fingerprinted against live repo state, so a session-old invocation will usually miss even if it was cached when it originally ran. Treat this list as "still uncached as of right now", not a perfect historical replay. */
export async function repeatedUncompressedBashCommands(costs: ToolCallCost[]): Promise<RepeatedBashCommand[]> {
  const groups = new Map<string, ToolCallCost[]>()
  for (const c of costs) {
    if ((c.name !== 'Bash' && c.name !== 'PowerShell') || c.command === null) continue
    const norm = normalizeCommandForCacheKey(c.command, recordedShell(c.name))
    const arr = groups.get(norm) ?? []
    arr.push(c)
    groups.set(norm, arr)
  }

  const out: RepeatedBashCommand[] = []
  for (const [norm, calls] of groups) {
    if (calls.length < 2) continue

    let cached = false
    for (const c of calls) {
      try {
        // Looked up under the key the post hook stored the call's output under, not the command as written: a cd prefix, leading assignments, a subshell group or a compress wrapper would otherwise hash to a key nothing is ever stored under.
        const { cmd, runDir } = resolveBashCall(c.command as string, c.cwd)
        const hash = await withRequestGitState(() => commandHash(cmd, runDir), recordedShell(c.name))
        if (getBashOutput(hash) !== null) {
          cached = true
          break
        }
      } catch {
        // Treat a failed fingerprint lookup as a cache miss; not fatal to the report.
      }
    }
    if (cached) continue

    const totalTokens = calls.reduce((n, c) => n + c.tokens, 0)
    out.push({
      // Grouped by the text as run, shown masked: a cut made later by a view then sees no secret to split.
      normalized: redactOrWithhold(norm, true),
      count: calls.length,
      totalTokens,
      avgTokens: Math.round(totalTokens / calls.length),
    })
  }
  return out.sort((a, b) => b.totalTokens - a.totalTokens)
}

// ---- assistant output cost ----------------------------------------------------

export interface AssistantOutputCost {
  /** Number of assistant text turns (see `ParsedTranscript.assistantTurns`). */
  turnCount: number
  /** Sum of every turn's tokens -- what was paid ONCE, as output, to produce this text. Real spend. */
  generatedTokens: number
  /** A cache-UNAWARE upper bound, NOT real spend: turn `i`'s tokens counted once for every LATER turn that would resend it as conversation-history input (`turnCount - 1 - i` later turns). This is a ceiling because Claude Code's prompt caching bills a repeated conversation prefix at cache-read rates -- a fraction of the full input-token price -- not the full rate this sum assumes for every resend. Presenting this number as actual cost would be a fabricated statistic; it exists to bound how bad unbounded verbosity COULD get, the same reason the Read counterfactual elsewhere in this file is capped rather than left unbounded. Callers MUST render it labeled as a ceiling/upper bound, never as spend (see cli_waste.ts). */
  resendCeilingTokens: number
}

/** Cost of the assistant's own text output, from `ParsedTranscript.assistantTurns`. See {@link AssistantOutputCost}. */
export function assistantOutputCost(assistantTurns: number[]): AssistantOutputCost {
  const turnCount = assistantTurns.length
  let generatedTokens = 0
  let resendCeilingTokens = 0
  for (let i = 0; i < turnCount; i++) {
    const tokens = assistantTurns[i] ?? 0
    generatedTokens += tokens
    resendCeilingTokens += tokens * (turnCount - 1 - i)
  }
  return { turnCount, generatedTokens, resendCeilingTokens }
}

// ---- report -------------------------------------------------------------------

export interface WasteReport {
  transcriptPath: string
  /** Null (unknown) when the transcript held lines and none of them parsed, so the total is not a measurement. When only some lines failed it is a lower bound: see {@link unparseableLines}. */
  totalTokens: number | null
  /** Non-blank lines in the transcript. */
  transcriptLines: number
  /** Lines that failed JSON.parse and are in none of the figures below. 0 for a fully parseable (or genuinely empty) transcript. */
  unparseableLines: number
  tokensByTool: TokensByKey[]
  tokensByFile: TokensByKey[]
  topCalls: Array<{ seq: number; name: string; summary: string; tokens: number }>
  neverTouchedAgain: NeverTouchedFile[]
  repeatedUncompressedBash: RepeatedBashCommand[]
  assistantOutput: AssistantOutputCost
  /** Harness-injected context: attachment classes, the current task list, repeated skill bodies, compactions. */
  residentContext: ResidentContextSummary
}

export async function buildWasteReport(transcriptPath: string, opts: { topN?: number } = {}): Promise<WasteReport> {
  const parsed = parseTranscript(transcriptPath)
  const costs = costPerCall(parsed)
  const topN = opts.topN ?? 10

  return {
    transcriptPath,
    totalTokens: parsed.transcriptLines > 0 && parsed.unparseableLines === parsed.transcriptLines ? null : costs.reduce((n, c) => n + c.tokens, 0),
    transcriptLines: parsed.transcriptLines,
    unparseableLines: parsed.unparseableLines,
    tokensByTool: tokensByTool(costs),
    tokensByFile: tokensByFile(costs),
    topCalls: topExpensiveCalls(costs, topN).map((c) => ({ seq: c.seq, name: c.name, summary: c.summary, tokens: c.tokens })),
    neverTouchedAgain: neverTouchedAgain(costs),
    repeatedUncompressedBash: await repeatedUncompressedBashCommands(costs),
    assistantOutput: assistantOutputCost(parsed.assistantTurns),
    residentContext: summarizeResidentContext(parsed.resident),
  }
}
